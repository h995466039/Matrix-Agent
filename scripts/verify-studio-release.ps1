#requires -Version 5.1
<#
Read-only acceptance verifier for Matrix Agent Windows portable release packages.

Checks, without extracting or launching the application:
  - same-directory <name>.manifest.json, <name>.sha256 and <name>.zip agree
    on the archive size and SHA-256
  - archive/package naming, product name and version consistency
  - ZIP entry layout stays inside the single expected top-level folder
  - required EXE, Node, backend, frontend, CLI, matrix.cmd and portable.json
    entries exist
  - runtime data folders (data, logs, webview) and .env entries are rejected
  - the executable SHA-256 matches the manifest
  - the executable Authenticode signature is checked using a temporary copy
    of only the executable; unsigned builds are reported explicitly unless
    -RequireSignature is supplied, in which case they fail verification

This script does not modify the package artifacts, does not start any
executable, and does not read user credentials.
#>
[CmdletBinding()]
param(
    [Parameter(Mandatory = $true)]
    [string]$Zip,

    [switch]$RequireSignature
)

$ErrorActionPreference = 'Stop'

function Assert-True {
    param(
        [Parameter(Mandatory = $true)]
        [bool]$Condition,
        [Parameter(Mandatory = $true)]
        [string]$Message
    )
    if (-not $Condition) {
        throw $Message
    }
}

function Get-RequiredProperty {
    param(
        $Object,
        [Parameter(Mandatory = $true)]
        [string]$Name,
        [Parameter(Mandatory = $true)]
        [string]$Label
    )
    if ($null -eq $Object) {
        throw "$Label object is missing."
    }
    $property = $Object.PSObject.Properties[$Name]
    if ($null -eq $property) {
        throw "$Label is missing required property '$Name'."
    }
    return $property.Value
}

function Read-JsonObject {
    param(
        [Parameter(Mandatory = $true)]
        [string]$Text,
        [Parameter(Mandatory = $true)]
        [string]$Label
    )
    try {
        $parsed = ConvertFrom-Json -InputObject $Text -ErrorAction Stop
    }
    catch {
        throw "$Label is not valid JSON: $($_.Exception.Message)"
    }
    if ($parsed -isnot [System.Management.Automation.PSCustomObject]) {
        throw "$Label must contain a JSON object."
    }
    return $parsed
}

function Read-ZipEntryText {
    param(
        [Parameter(Mandatory = $true)]
        $Entry,
        [Parameter(Mandatory = $true)]
        [string]$Label
    )
    $stream = $Entry.Open()
    try {
        $reader = [System.IO.StreamReader]::new($stream, [System.Text.Encoding]::UTF8, $true)
        try {
            return $reader.ReadToEnd()
        }
        finally {
            $reader.Dispose()
        }
    }
    finally {
        $stream.Dispose()
    }
}

function Get-FileSha256 {
    param(
        [Parameter(Mandatory = $true)]
        [string]$Path
    )
    $hash = Get-FileHash -Algorithm SHA256 -LiteralPath $Path -ErrorAction Stop
    return $hash.Hash.ToLowerInvariant()
}

$exitCode = 1
$tempDir = $null
$zipArchive = $null

try {
    if (-not (Test-Path -LiteralPath $Zip -PathType Leaf)) {
        throw "ZIP archive not found: $Zip"
    }

    $zipItem = Get-Item -LiteralPath $Zip -ErrorAction Stop
    $zipPath = $zipItem.FullName
    $zipDir = [System.IO.Path]::GetDirectoryName($zipPath)
    $zipLeaf = [System.IO.Path]::GetFileName($zipPath)

    $namePattern = '^Matrix-Agent_(?<version>[0-9A-Za-z][0-9A-Za-z.+-]*)_(?<arch>x64|arm64)-portable\.zip$'
    $nameMatch = [regex]::Match($zipLeaf, $namePattern, [System.Text.RegularExpressions.RegexOptions]::IgnoreCase)
    if (-not $nameMatch.Success) {
        throw "Archive name does not match the portable release package pattern: $zipLeaf"
    }

    $version = $nameMatch.Groups['version'].Value
    $arch = $nameMatch.Groups['arch'].Value.ToLowerInvariant()
    if ($version -notmatch '^[0-9]+\.[0-9]+\.[0-9]+(?:-[0-9A-Za-z][0-9A-Za-z.-]*)?(?:\+[0-9A-Za-z][0-9A-Za-z.-]*)?$') {
        throw "Archive version in the package name is not a valid product version: $version"
    }

    $expectedProductName = 'Matrix Agent'
    $expectedFolder = "Matrix-Agent_${version}_${arch}-portable"
    if ($zipLeaf -ne "$expectedFolder.zip") {
        throw "Archive name does not match the expected portable package name: $zipLeaf"
    }

    $manifestName = "$expectedFolder.manifest.json"
    $checksumName = "$expectedFolder.sha256"
    $manifestPath = Join-Path $zipDir $manifestName
    $checksumPath = Join-Path $zipDir $checksumName

    if (-not (Test-Path -LiteralPath $manifestPath -PathType Leaf)) {
        throw "Same-directory manifest is missing: $manifestName"
    }
    if (-not (Test-Path -LiteralPath $checksumPath -PathType Leaf)) {
        throw "Same-directory checksum file is missing: $checksumName"
    }

    $zipSha256 = Get-FileSha256 -Path $zipPath
    $zipBytes = [int64]$zipItem.Length

    $manifestText = [System.IO.File]::ReadAllText($manifestPath, [System.Text.Encoding]::UTF8)
    $manifest = Read-JsonObject -Text $manifestText -Label "Manifest $manifestName"

    $manifestSchema = Get-RequiredProperty -Object $manifest -Name 'schemaVersion' -Label 'Manifest'
    $manifestProduct = Get-RequiredProperty -Object $manifest -Name 'productName' -Label 'Manifest'
    $manifestVersion = Get-RequiredProperty -Object $manifest -Name 'version' -Label 'Manifest'
    $manifestTarget = Get-RequiredProperty -Object $manifest -Name 'target' -Label 'Manifest'
    $manifestMode = Get-RequiredProperty -Object $manifest -Name 'mode' -Label 'Manifest'
    $manifestFolder = Get-RequiredProperty -Object $manifest -Name 'folder' -Label 'Manifest'
    $manifestArchive = Get-RequiredProperty -Object $manifest -Name 'archive' -Label 'Manifest'
    $manifestExecutable = Get-RequiredProperty -Object $manifest -Name 'executable' -Label 'Manifest'

    Assert-True -Condition ([string]$manifestSchema -eq '1') -Message "Manifest schemaVersion must be 1, found '$manifestSchema'."
    Assert-True -Condition ([string]$manifestProduct -ceq $expectedProductName) -Message "Manifest productName is '$manifestProduct', expected '$expectedProductName'."
    Assert-True -Condition ([string]$manifestVersion -ceq $version) -Message "Manifest version '$manifestVersion' does not match package version '$version'."
    Assert-True -Condition ([string]$manifestTarget -ceq "windows-$arch") -Message "Manifest target '$manifestTarget' does not match package target 'windows-$arch'."
    Assert-True -Condition ([string]$manifestMode -ceq 'portable') -Message "Manifest mode must be 'portable', found '$manifestMode'."
    Assert-True -Condition ([string]$manifestFolder -ceq $expectedFolder) -Message "Manifest folder '$manifestFolder' does not match '$expectedFolder'."

    $archiveFile = Get-RequiredProperty -Object $manifestArchive -Name 'file' -Label 'Manifest archive'
    $archiveBytes = Get-RequiredProperty -Object $manifestArchive -Name 'bytes' -Label 'Manifest archive'
    $archiveSha256 = Get-RequiredProperty -Object $manifestArchive -Name 'sha256' -Label 'Manifest archive'

    Assert-True -Condition ([string]$archiveFile -ceq $zipLeaf) -Message "Manifest archive.file '$archiveFile' does not match archive '$zipLeaf'."
    if ($null -eq $archiveBytes) {
        throw "Manifest archive.bytes is missing."
    }
    Assert-True -Condition ([int64]$archiveBytes -eq $zipBytes) -Message "Manifest archive.bytes ($archiveBytes) does not match ZIP size ($zipBytes)."
    $archiveShaText = [string]$archiveSha256
    if ($archiveShaText -notmatch '^[0-9A-Fa-f]{64}$') {
        throw "Manifest archive.sha256 is not a 64-character SHA-256 digest."
    }
    $archiveShaText = $archiveShaText.ToLowerInvariant()
    Assert-True -Condition ($archiveShaText -ceq $zipSha256) -Message "Manifest archive.sha256 ($archiveShaText) does not match ZIP SHA-256 ($zipSha256)."

    $checksumText = [System.IO.File]::ReadAllText($checksumPath, [System.Text.Encoding]::UTF8)
    $checksumLines = @($checksumText.Trim() -split "\r?\n" | Where-Object { $_.Trim().Length -gt 0 })
    if ($checksumLines.Count -ne 1) {
        throw "Checksum file must contain exactly one non-empty line: $checksumName"
    }
    $checksumMatch = [regex]::Match($checksumLines[0], '^([0-9A-Fa-f]{64})[ \t]+\*?(.+?)\s*$')
    if (-not $checksumMatch.Success) {
        throw "Checksum file is malformed: $checksumName"
    }
    $checksumHash = $checksumMatch.Groups[1].Value.ToLowerInvariant()
    $checksumFile = $checksumMatch.Groups[2].Value.Trim()

    Assert-True -Condition ($checksumFile -ceq $zipLeaf) -Message "Checksum file references '$checksumFile', expected '$zipLeaf'."
    Assert-True -Condition ($checksumHash -ceq $zipSha256) -Message "Checksum SHA-256 ($checksumHash) does not match ZIP SHA-256 ($zipSha256)."

    Write-Output "[PASS] Archive SHA-256 agrees across manifest, checksum and ZIP: $zipSha256"
    Write-Output "[PASS] Package identity: $expectedProductName $version (windows-$arch, portable)"
    Write-Output "[PASS] Manifest/checksum naming and archive/size checks passed."

    Add-Type -AssemblyName System.IO.Compression.FileSystem
    $zipArchive = [System.IO.Compression.ZipFile]::OpenRead($zipPath)

    $fileEntries = @{}
    $forbiddenRuntimeNames = @('data', 'logs', 'webview')

    if ($zipArchive.Entries.Count -eq 0) {
        throw "ZIP archive contains no entries."
    }

    foreach ($entry in $zipArchive.Entries) {
        $rawName = $entry.FullName
        if ([string]::IsNullOrEmpty($rawName)) {
            throw "ZIP contains an entry with an empty name."
        }
        if ($rawName.IndexOf([char]0) -ge 0) {
            throw "ZIP contains an entry name with a NUL character."
        }

        $normalized = $rawName.Replace('\', '/')
        if ($normalized.StartsWith('/') -or ($normalized -match '^[A-Za-z]:') -or $normalized.Contains('//')) {
            throw "ZIP contains an unsafe absolute or malformed entry path: $rawName"
        }

        $isDirectory = $normalized.EndsWith('/')
        if ($isDirectory) {
            $trimmed = $normalized.Substring(0, $normalized.Length - 1)
        }
        else {
            $trimmed = $normalized
        }
        $segments = @($trimmed.Split('/'))
        foreach ($segment in $segments) {
            if (($segment -eq '') -or ($segment -eq '.') -or ($segment -eq '..')) {
                throw "ZIP contains an unsafe entry path: $rawName"
            }
            if ($segment.IndexOf(':') -ge 0) {
                throw "ZIP entry contains a colon in a path segment: $rawName"
            }
        }

        if ($segments[0] -ne $expectedFolder) {
            throw "ZIP entry is outside the expected top-level folder '$expectedFolder': $rawName"
        }

        if ($segments.Count -eq 1) {
            if (-not $isDirectory) {
                throw "ZIP contains a file outside the top-level folder '$expectedFolder': $rawName"
            }
            continue
        }

        $relativeSegments = @($segments[1..($segments.Count - 1)])
        $relativePath = $relativeSegments -join '/'

        $firstRelative = $relativeSegments[0].ToLowerInvariant()
        if ($forbiddenRuntimeNames -contains $firstRelative) {
            throw "ZIP contains forbidden runtime data folder '$firstRelative': $rawName"
        }

        foreach ($segment in $segments) {
            if ($segment -match '^\.env(?:\.|$)') {
                throw "ZIP contains forbidden environment file or directory: $rawName"
            }
        }

        if ($isDirectory) {
            continue
        }
        if ($fileEntries.ContainsKey($relativePath)) {
            throw "ZIP contains duplicate file entry: $relativePath"
        }
        $fileEntries[$relativePath] = $entry
    }

    $requiredFiles = @(
        'Matrix Agent.exe',
        'portable.json',
        'matrix.cmd',
        'relay/node/node.exe',
        'relay/cli/package.json',
        'relay/cli/bin/matrix.mjs',
        'relay/cli/cli/main.mjs',
        'relay/cli/docs/STUDIO_CLI.zh-CN.md',
        'relay/backend/package.json',
        'relay/backend/dist/server.js',
        'relay/backend/scripts/start-local.mjs',
        'relay/frontend/dist/index.html'
    )
    foreach ($required in $requiredFiles) {
        if (-not $fileEntries.ContainsKey($required)) {
            throw "Missing required package file: $expectedFolder/$required"
        }
        if ([int64]$fileEntries[$required].Length -le 0) {
            throw "Required package file is empty: $expectedFolder/$required"
        }
    }

    $hasBackendModules = $false
    foreach ($key in $fileEntries.Keys) {
        if ($key.StartsWith('relay/backend/node_modules/', [System.StringComparison]::OrdinalIgnoreCase)) {
            $hasBackendModules = $true
            break
        }
    }
    if (-not $hasBackendModules) {
        throw "Missing required package directory: $expectedFolder/relay/backend/node_modules/"
    }

    $portableText = Read-ZipEntryText -Entry $fileEntries['portable.json'] -Label 'portable.json'
    $portable = Read-JsonObject -Text $portableText -Label 'portable.json'
    $portableSchema = Get-RequiredProperty -Object $portable -Name 'schemaVersion' -Label 'portable.json'
    $portableProduct = Get-RequiredProperty -Object $portable -Name 'productName' -Label 'portable.json'
    $portableVersion = Get-RequiredProperty -Object $portable -Name 'version' -Label 'portable.json'
    $portablePlatform = Get-RequiredProperty -Object $portable -Name 'platform' -Label 'portable.json'
    $portableArch = Get-RequiredProperty -Object $portable -Name 'arch' -Label 'portable.json'
    $portableFlag = Get-RequiredProperty -Object $portable -Name 'portable' -Label 'portable.json'

    Assert-True -Condition ([string]$portableSchema -eq '1') -Message "portable.json schemaVersion must be 1, found '$portableSchema'."
    Assert-True -Condition ([string]$portableProduct -ceq $expectedProductName) -Message "portable.json productName '$portableProduct' does not match '$expectedProductName'."
    Assert-True -Condition ([string]$portableVersion -ceq $version) -Message "portable.json version '$portableVersion' does not match package version '$version'."
    Assert-True -Condition ([string]$portablePlatform -ceq 'windows') -Message "portable.json platform must be 'windows', found '$portablePlatform'."
    Assert-True -Condition ([string]$portableArch -ceq $arch) -Message "portable.json arch '$portableArch' does not match package arch '$arch'."
    Assert-True -Condition (($portableFlag -is [bool]) -and $portableFlag) -Message "portable.json portable must be boolean true."

    Write-Output "[PASS] ZIP layout and required executable/runtime/backend/frontend/CLI/matrix.cmd/portable.json entries are present."
    Write-Output "[PASS] portable.json product/version/platform/portable marker matches the manifest."

    $exeRelative = 'Matrix Agent.exe'
    $exeEntry = $fileEntries[$exeRelative]
    $exeFile = Get-RequiredProperty -Object $manifestExecutable -Name 'file' -Label 'Manifest executable'
    $exeBytes = Get-RequiredProperty -Object $manifestExecutable -Name 'bytes' -Label 'Manifest executable'
    $exeSha256 = Get-RequiredProperty -Object $manifestExecutable -Name 'sha256' -Label 'Manifest executable'

    Assert-True -Condition ([string]$exeFile -ceq $exeRelative) -Message "Manifest executable.file '$exeFile' does not match '$exeRelative'."
    if ($null -eq $exeBytes) {
        throw "Manifest executable.bytes is missing."
    }
    Assert-True -Condition ([int64]$exeBytes -eq [int64]$exeEntry.Length) -Message "Manifest executable.bytes ($exeBytes) does not match ZIP entry size ($($exeEntry.Length))."
    $exeShaText = [string]$exeSha256
    if ($exeShaText -notmatch '^[0-9A-Fa-f]{64}$') {
        throw "Manifest executable.sha256 is not a 64-character SHA-256 digest."
    }
    $exeShaText = $exeShaText.ToLowerInvariant()

    $tempRoot = [System.IO.Path]::GetTempPath()
    $tempDir = Join-Path $tempRoot ("verify-studio-release-" + [System.Guid]::NewGuid().ToString('N'))
    $null = New-Item -ItemType Directory -Path $tempDir -Force -ErrorAction Stop
    $tempExePath = Join-Path $tempDir 'Matrix Agent.exe'

    $entryStream = $exeEntry.Open()
    try {
        $fileStream = [System.IO.File]::Open($tempExePath, [System.IO.FileMode]::CreateNew, [System.IO.FileAccess]::Write, [System.IO.FileShare]::None)
        try {
            $entryStream.CopyTo($fileStream)
        }
        finally {
            $fileStream.Dispose()
        }
    }
    finally {
        $entryStream.Dispose()
    }

    $actualExeSha256 = Get-FileSha256 -Path $tempExePath
    Assert-True -Condition ($actualExeSha256 -ceq $exeShaText) -Message "Executable SHA-256 ($actualExeSha256) does not match manifest executable.sha256 ($exeShaText)."
    $actualExeBytes = [int64](Get-Item -LiteralPath $tempExePath -ErrorAction Stop).Length
    Assert-True -Condition ($actualExeBytes -eq [int64]$exeBytes) -Message "Temporary executable size ($actualExeBytes) does not match manifest executable.bytes ($exeBytes)."

    Write-Output "[PASS] Executable SHA-256 matches manifest: $actualExeSha256"

    $signature = Get-AuthenticodeSignature -LiteralPath $tempExePath -ErrorAction Stop
    $signatureStatus = [string]$signature.Status
    if ($signatureStatus -eq 'Valid') {
        $signerSubject = ''
        if ($null -ne $signature.SignerCertificate) {
            $signerSubject = [string]$signature.SignerCertificate.Subject
        }
        Write-Output "[PASS] Executable Authenticode signature is Valid. Signer: $signerSubject"
    }
    elseif ($signatureStatus -eq 'NotSigned') {
        if ($RequireSignature) {
            throw "Executable is unsigned (Authenticode status: NotSigned), but -RequireSignature was specified."
        }
        Write-Output '[INFO] Executable Authenticode signature: NotSigned (unsigned).'
        Write-Output '[INFO] Unsigned executable accepted because -RequireSignature was not specified.'
    }
    else {
        $signatureMessage = ''
        if ($null -ne $signature.StatusMessage) {
            $signatureMessage = [string]$signature.StatusMessage
        }
        throw "Executable Authenticode signature is not valid (status: $signatureStatus): $signatureMessage"
    }

    Write-Output "[PASS] Release package verification succeeded: $expectedFolder.zip"
    Write-Output 'RESULT: PASS'
    $exitCode = 0
}
catch {
    Write-Output ("[FAIL] " + $_.Exception.Message)
    Write-Output 'RESULT: FAIL'
    $exitCode = 1
}
finally {
    if ($null -ne $zipArchive) {
        try {
            $zipArchive.Dispose()
        }
        catch {
            # Ignore archive dispose failures; the process is exiting anyway.
        }
    }
    if (($null -ne $tempDir) -and (Test-Path -LiteralPath $tempDir)) {
        try {
            Remove-Item -LiteralPath $tempDir -Recurse -Force -ErrorAction Stop
        }
        catch {
            Write-Output "[FAIL] Could not remove temporary executable copy directory: $tempDir"
            $exitCode = 1
        }
        if (Test-Path -LiteralPath $tempDir) {
            Write-Output "[FAIL] Temporary executable copy directory still exists: $tempDir"
            $exitCode = 1
        }
        else {
            Write-Output '[PASS] Temporary executable copy removed.'
        }
    }
}

exit $exitCode
