// Shared layout helpers for bundling the zero-dependency `matrix` CLI into
// desktop resources and portable Windows packages. Kept side-effect free so
// packaging scripts and tests use the exact same staged tree and launcher.
import {
  copyFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import path from 'node:path'

export const PORTABLE_CLI_LAUNCHER = 'matrix.cmd'
export const PORTABLE_CLI_DOC = 'docs/STUDIO_CLI.zh-CN.md'

const MATRIX_CMD_CONTENT = [
  '@echo off',
  'setlocal',
  '"%~dp0relay\\node\\node.exe" "%~dp0relay\\cli\\bin\\matrix.mjs" %*',
  'exit /b %ERRORLEVEL%',
  '',
].join('\r\n')

export function renderMatrixCmd() {
  return MATRIX_CMD_CONTENT
}

function requireSourceFile(file, label) {
  if (!existsSync(file) || !statSync(file).isFile()) {
    throw new Error(`${label} is missing: ${file}`)
  }
}

function copyMjsTree(sourceDir, destinationDir) {
  let copied = 0
  for (const entry of readdirSync(sourceDir, { withFileTypes: true })) {
    const source = path.join(sourceDir, entry.name)
    const destination = path.join(destinationDir, entry.name)
    if (entry.isDirectory()) {
      copied += copyMjsTree(source, destination)
    } else if (entry.isFile() && entry.name.endsWith('.mjs')) {
      mkdirSync(path.dirname(destination), { recursive: true })
      cpSync(source, destination)
      copied += 1
    }
  }
  return copied
}

// Refreshes <resourcesDir>/cli with exactly what the CLI needs at runtime:
//   cli/bin/matrix.mjs
//   cli/cli/**.mjs
//   cli/package.json (version metadata, no dependencies)
//   cli/docs/STUDIO_CLI.zh-CN.md
export function stageCliResources({ root, resourcesDir }) {
  const binSource = path.join(root, 'bin', 'matrix.mjs')
  const cliSource = path.join(root, 'cli')
  const docsSource = path.join(root, 'docs', 'STUDIO_CLI.zh-CN.md')
  const packageSource = path.join(root, 'package.json')

  requireSourceFile(binSource, 'CLI entry')
  requireSourceFile(docsSource, 'CLI documentation')
  requireSourceFile(packageSource, 'Root package manifest')
  if (!existsSync(cliSource) || !statSync(cliSource).isDirectory()) {
    throw new Error(`CLI module directory is missing: ${cliSource}`)
  }

  const rootPackage = JSON.parse(readFileSync(packageSource, 'utf8'))
  const version = typeof rootPackage.version === 'string' && rootPackage.version
    ? rootPackage.version
    : '0.0.0'

  const cliOut = path.join(resourcesDir, 'cli')
  rmSync(cliOut, { recursive: true, force: true })
  mkdirSync(path.join(cliOut, 'bin'), { recursive: true })
  copyFileSync(binSource, path.join(cliOut, 'bin', 'matrix.mjs'))

  const copiedModules = copyMjsTree(cliSource, path.join(cliOut, 'cli'))
  if (copiedModules === 0 || !existsSync(path.join(cliOut, 'cli', 'main.mjs'))) {
    throw new Error(`CLI module sources are missing: ${cliSource}`)
  }

  mkdirSync(path.join(cliOut, 'docs'), { recursive: true })
  copyFileSync(docsSource, path.join(cliOut, 'docs', 'STUDIO_CLI.zh-CN.md'))

  const stagedManifest = {
    name: 'matrix-agent-cli',
    private: true,
    version,
    bin: { matrix: 'bin/matrix.mjs' },
  }
  writeFileSync(
    path.join(cliOut, 'package.json'),
    `${JSON.stringify(stagedManifest, null, 2)}\n`,
    'utf8',
  )
  return cliOut
}

export function writeMatrixCmd(directory) {
  mkdirSync(directory, { recursive: true })
  const destination = path.join(directory, PORTABLE_CLI_LAUNCHER)
  writeFileSync(destination, renderMatrixCmd(), 'ascii')
  return destination
}

export function assertStagedCliResources(resourcesDir) {
  const expected = [
    'cli/bin/matrix.mjs',
    'cli/cli/main.mjs',
    'cli/package.json',
    'cli/docs/STUDIO_CLI.zh-CN.md',
  ]
  for (const relative of expected) {
    const file = path.join(resourcesDir, relative)
    if (!existsSync(file) || !statSync(file).isFile()) {
      throw new Error(`staged CLI resource is missing: ${relative}`)
    }
  }
}
