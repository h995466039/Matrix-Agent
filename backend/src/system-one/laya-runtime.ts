import { spawn, type ChildProcess } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import { createReadStream, createWriteStream, existsSync } from 'node:fs'
import { mkdir, rename, unlink, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { createInterface } from 'node:readline'
import { DatabaseSync } from 'node:sqlite'
import { pipeline } from 'node:stream/promises'
import { setTimeout as delay } from 'node:timers/promises'
import { ManagedProcess, sanitizeChildProcessEnv, terminateProcessTree } from '../process.js'

const VERSION = '0.7.1'
const PACKAGES = ['laya[serve]==' + VERSION, 'torch==2.9.1', 'transformers==5.27.1', 'vegaml==0.20.8']
const CHECKPOINT = 'convaiinnovations/laya-multilingual'
const MODEL_SOURCES = [
  'https://modelscope.cn/models/' + CHECKPOINT + '/resolve/5ad6e84d70d70edde0d5a3241c5233d0b11cd6b8/',
  'https://huggingface.co/' + CHECKPOINT + '/resolve/main/',
]
// Only these five files make up the offline text checkpoint. Both mirrors must match.
const WEIGHTS = {
  'rl_agent_config.json': '25061739243b617ad88d1219ba6f8a9c86c5881ca28df024fa2d9b3b2fcc30c6',
  'encoder/config.json': '83f6916d13ef0f556ac461f28308dc2bffa7ebeadee8ec9e2db5812020ea5bb4',
  'tokenizer/tokenizer_config.json': '424b69444bf7b5809dc2cd2e36d0bd71b8055124dd24274d6db3c655d38205e7',
  'tokenizer/tokenizer.json': '609d8f4c067cd3950f88594c5a802616cea245823836ef5848ee4fc40aab5b6f',
  'model.safetensors': '9d628fd971b700382ac6f65920a86f149777b2e748e0c955fb3b19695aa8f204',
}

// Bootstrap uv only when absent. Release hashes from astral-sh/uv 0.11.16.
const UV: Record<string, [string, string]> = {
  'win32-arm64': ['aarch64-pc-windows-msvc', 'e4f8e70eb21f0f4efd2eeb159ab289f9a16057d59881a4475758be4ce39bc8c5'],
  'darwin-arm64': ['aarch64-apple-darwin', '2b25be1af546be330b340b0a76b99f989daa6d92678fdffb87438e661e9d88fb'],
  'darwin-x64': ['x86_64-apple-darwin', '6b91ae3de155f51bd1f5b74814821c79f016a176561f252cd9ddfb976939af2e'],
  'linux-x64': ['x86_64-unknown-linux-gnu', '74947fe2c03315cf07e82ab3acc703eddef01aba4d5232a98e4c6825ec116131'],
  'linux-arm64': ['aarch64-unknown-linux-gnu', '8c9d0f0ee98166ae6ab198747519ba6f25db29d185bd2ae5960ecebc91a5c22a'],
}

// Bind port zero in the serving process, avoiding a port discovery / rebind race.
// The dedicated stdin pipe closes on parent death, including an abrupt desktop exit.
const SERVER = `import os, sys, threading
def watch_parent():
    try:
        os.read(0, 1)
    finally:
        os._exit(0)
threading.Thread(target=watch_parent, daemon=True).start()

import laya, torch, uvicorn
from laya.serve import create_app
torch.set_num_threads(min(4, os.cpu_count() or 1))
router = laya.Router(max_loaded=1, device="cpu")
router.attach("multilingual", laya.Agent(os.path.abspath("multilingual"), device="cpu"))

# Report from the serving interpreter itself. On Windows the venv launcher can
# have a different PID and a much smaller working set than the actual model.
if sys.platform == "win32":
    import ctypes as ct
    class Counters(ct.Structure):
        _fields_ = [("size", ct.c_uint32), ("faults", ct.c_uint32),
                    ("peak", ct.c_size_t), ("working_set", ct.c_size_t),
                    ("remaining", ct.c_size_t * 6)]

def resident_bytes():
    if sys.platform == "win32":
        counters = Counters()
        if ct.windll.kernel32.K32GetProcessMemoryInfo(ct.c_void_p(-1), ct.byref(counters), ct.sizeof(counters)):
            return counters.working_set
    if sys.platform == "linux":
        with open("/proc/self/status") as status:
            for line in status:
                if line.startswith("VmRSS:"):
                    return int(line.split()[1]) * 1024

class Server(uvicorn.Server):
    async def startup(self, sockets=None):
        await super().startup(sockets)
        if self.started:
            print("LAYA_READY", self.servers[0].sockets[0].getsockname()[1], flush=True)

    async def on_tick(self, counter):
        if counter % 20 == 0:
            try:
                rss = resident_bytes()
                if rss:
                    print("LAYA_RSS", rss, flush=True)
            except Exception:
                pass  # Telemetry must never interrupt inference.
        return await super().on_tick(counter)

Server(uvicorn.Config(create_app(router), host="127.0.0.1", port=0, access_log=False)).run()
`

type Failure = 'install_disabled' | 'unsupported_platform' | 'bootstrap_failed' | 'dependency_failed'
  | 'model_failed' | 'startup_failed' | 'startup_timeout' | 'runtime_exited'
export interface LayaStatus {
  state: 'idle' | 'installing' | 'starting' | 'ready' | 'failed'
  detail: Failure | null
}
interface Endpoint { baseUrl: string; apiKey: string }
class RuntimeError extends Error {
  constructor(readonly code: Failure) { super(code) }
}

async function matches(filename: string, digest: string, signal: AbortSignal) {
  if (!existsSync(filename)) return false
  const hash = createHash('sha256')
  for await (const chunk of createReadStream(filename, { signal })) hash.update(chunk)
  const actual = hash.digest('hex')
  if (actual === digest) return true
  // Laya 0.7.1 rewrites extra_special_tokens to a mapping on first load. Allow its
  // exact LF and CRLF serializations in the cache, never in a downloaded .part file.
  return path.basename(filename) === 'tokenizer_config.json' && [
    '6c6b2d8e3c84ce0e671c129cd6b374b235d6f9863042a5836358d00a89bbb5a1',
    '2c0c4d82d4b4bc6b4ac40b2375e067a1645f78b381a9774248d47915f33d751f',
  ].includes(actual)
}

async function download(urls: string[], file: string, digest: string, signal: AbortSignal) {
  await mkdir(path.dirname(file), { recursive: true })
  const temp = file + '.part'
  for (const url of urls) {
    signal.throwIfAborted()
    try {
      const timeout = AbortSignal.any([signal, AbortSignal.timeout(15 * 60_000)])
      const response = await fetch(url, { signal: timeout })
      if (!response.ok || !response.body) {
        await response.body?.cancel()
        continue
      }
      await pipeline(response.body, createWriteStream(temp), { signal: timeout })
      if (!(await matches(temp, digest, signal))) continue
      await rename(temp, file)
      return
    } catch {
      signal.throwIfAborted()
    } finally {
      await unlink(temp).catch(() => {})
    }
  }
  throw new Error('Download failed verification')
}

// One caller's short inference deadline must not tear down a shared installation.
async function waitFor<T>(operation: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return operation
  signal.throwIfAborted()
  let cancel: () => void
  const aborted = new Promise<never>((_, reject) => {
    cancel = () => reject(signal.reason)
    signal.addEventListener('abort', cancel, { once: true })
  })
  try {
    return await Promise.race([operation, aborted])
  } finally {
    signal.removeEventListener('abort', cancel!)
  }
}

export class LayaRuntime {
  private readonly root: string
  private readonly python: string
  private readonly env: NodeJS.ProcessEnv
  private readonly canInstall: boolean
  private readonly testDisabled: boolean
  private statusValue: LayaStatus = { state: 'idle', detail: null }
  private rssBytes: number | null = null
  private child?: ChildProcess
  private lifetime?: AbortController
  private pending?: Promise<Endpoint>
  private stopping?: Promise<void>

  constructor(dataDir?: string, source = process.env) {
    const home = os.homedir() || dataDir || os.tmpdir()
    const cache = source.MATRIX_STUDIO_LAYA_CACHE?.trim() || path.join(home, '.cache', 'matrix-agent', 'laya')
    this.root = path.resolve(cache, VERSION)
    this.python = path.join(this.root, 'venv', process.platform === 'win32' ? 'Scripts/python.exe' : 'bin/python')
    const testing = process.env.NODE_TEST_CONTEXT || source.NODE_TEST_CONTEXT || source.NODE_ENV === 'test'
    this.testDisabled = Boolean(testing) && source.MATRIX_STUDIO_LAYA_TEST !== '1'
    this.canInstall = source.MATRIX_STUDIO_LAYA_AUTOINSTALL !== '0'
    this.env = sanitizeChildProcessEnv(source)
    for (const key of Object.keys(this.env)) {
      if (/^(LAYA_|PYTHON|VIRTUAL_ENV|HF_)/i.test(key)) delete this.env[key]
    }
  }

  status(): LayaStatus { return { ...this.statusValue } }

  residentBytes() { return this.statusValue.state === 'ready' ? this.rssBytes : null }

  async ensureReady(signal?: AbortSignal): Promise<Endpoint> {
    signal?.throwIfAborted()
    if (this.stopping) await waitFor(this.stopping, signal)
    signal?.throwIfAborted()
    if (!this.pending) {
      const lifetime = new AbortController()
      this.lifetime = lifetime
      this.pending = this.start(lifetime.signal).catch(error => {
        const detail = error instanceof RuntimeError ? error.code : 'bootstrap_failed'
        this.pending = undefined
        if (!lifetime.signal.aborted) this.statusValue = { state: 'failed', detail }
        throw new RuntimeError(detail)
      })
    }
    return waitFor(this.pending, signal)
  }

  close(): Promise<void> {
    if (!this.stopping) this.stopping = this.stop().finally(() => { this.stopping = undefined })
    return this.stopping
  }

  private async stop() {
    this.lifetime?.abort()
    const child = this.child
    if (child) {
      child.stdin?.end()
      if (child.exitCode === null && !child.signalCode) await terminateProcessTree(child.pid, { processGroup: false })
    }
    await this.pending?.catch(() => {})
    this.child = undefined
    this.pending = undefined
    this.statusValue = { state: 'idle', detail: null }
  }

  private async start(signal: AbortSignal): Promise<Endpoint> {
    if (this.testDisabled) throw new RuntimeError('install_disabled')
    const stamp = path.join(this.root, 'dependencies.ready')
    const installed = () => existsSync(this.python) && existsSync(stamp)
    const complete = installed() && Object.keys(WEIGHTS).every(name => existsSync(path.join(this.root, 'multilingual', name)))
    if (!complete && !this.canInstall) throw new RuntimeError('install_disabled')
    this.statusValue = { state: complete ? 'starting' : 'installing', detail: null }
    await mkdir(this.root, { recursive: true, mode: 0o700 })
    // A cache-local lock, released by the OS on crashes. Never lock the app DB.
    const lock = new DatabaseSync(path.join(this.root, 'install.sqlite'))
    try {
      for (;;) {
        signal.throwIfAborted()
        try {
          lock.exec('BEGIN IMMEDIATE')
          break
        } catch (error) {
          if ((error as { errcode?: number }).errcode !== 5) throw error
          await delay(500, undefined, { signal })
        }
      }
      if (!installed()) {
        await this.install(signal)
        await writeFile(stamp, VERSION)
      }
      for (const [name, digest] of Object.entries(WEIGHTS)) {
        const local = path.join(this.root, 'multilingual', name)
        if (await matches(local, digest, signal)) continue
        if (!this.canInstall) throw new RuntimeError('install_disabled')
        this.statusValue = { state: 'installing', detail: null }
        await download(MODEL_SOURCES.map(base => base + name), local, digest, signal)
          .catch(() => { throw new RuntimeError('model_failed') })
      }
    } finally {
      lock.close()
    }
    signal.throwIfAborted()
    this.statusValue = { state: 'starting', detail: null }
    return this.serve(signal)
  }

  private async install(signal: AbortSignal) {
    const run = async (command: string, args: string[], extraEnv?: NodeJS.ProcessEnv) => {
      signal.throwIfAborted()
      const job = new ManagedProcess({
        command, args, cwd: this.root, env: { ...this.env, ...extraEnv },
        maxLineBytes: 1024, stallTimeoutMs: 15 * 60_000,
      })
      const stop = () => { void job.cancel() }
      signal.addEventListener('abort', stop, { once: true })
      const result = await job.completion
      signal.removeEventListener('abort', stop)
      signal.throwIfAborted()
      return result.exitCode === 0
    }

    const create = ['venv', '--no-config', '--no-project', '--allow-existing', '--python', '3.12', 'venv']
    let uv = 'uv'
    const local = await run(uv, [...create, '--no-python-downloads'])
    if (!local && process.platform === 'win32' && process.arch === 'x64') {
      // The PSF NuGet package carries both CPython and pip. A clean Windows install
      // needs neither a system interpreter nor access to GitHub release assets.
      const file = path.join(this.root, 'python.nupkg')
      await download(['https://api.nuget.org/v3-flatcontainer/python/3.12.10/python.3.12.10.nupkg'], file,
        '0eb85c2dfccccf1b17352de4c397f69194035b7d37149eacc16f1147d93de3b8', signal)
      if (!await run('tar', ['-xf', file, 'tools'])) throw new RuntimeError('bootstrap_failed')
      await unlink(file)
      const python = path.join(this.root, 'tools', 'python.exe')
      if (!await run(python, ['-I', '-m', 'venv', '--without-pip', 'venv'])) throw new RuntimeError('bootstrap_failed')
      const ok = await run(python, ['-I', '-m', 'pip', '--isolated', '--python', this.python,
        'install', '--disable-pip-version-check', '--only-binary', ':all:', ...PACKAGES])
      if (!ok) throw new RuntimeError('dependency_failed')
      return
    }
    if (!local && !await run(uv, ['--version'])) {
      const platform = UV[process.platform + '-' + process.arch]
      if (!platform) throw new RuntimeError('unsupported_platform')
      const [target, hash] = platform
      const windows = process.platform === 'win32'
      const archive = 'uv-' + target + (windows ? '.zip' : '.tar.gz')
      uv = path.join(this.root, windows ? 'uv.exe' : 'uv-' + target + '/uv')
      if (!existsSync(uv)) {
        const file = path.join(this.root, archive)
        await download(['https://github.com/astral-sh/uv/releases/download/0.11.16/' + archive], file, hash, signal)
        if (!await run('tar', ['-xf', file])) throw new RuntimeError('bootstrap_failed')
        await unlink(file)
      }
    }
    if (!local && !await run(uv, [...create, '--managed-python'], {
      UV_PYTHON_INSTALL_DIR: path.join(this.root, 'python'),
      UV_PYTHON_BIN_DIR: path.join(this.root, 'bin'),
    })) throw new RuntimeError('bootstrap_failed')
    const installed = await run(uv, [
      'pip', 'install', '--no-config', '--python', this.python, '--only-binary', ':all:',
      ...(process.platform === 'linux' ? ['--torch-backend', 'cpu'] : []),
      ...PACKAGES,
    ])
    if (!installed) throw new RuntimeError('dependency_failed')
  }

  private serve(signal: AbortSignal): Promise<Endpoint> {
    const apiKey = randomBytes(32).toString('base64url')
    const child = spawn(this.python, ['-I', '-u', '-c', SERVER], {
      cwd: this.root, windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'],
      env: {
        ...this.env, HF_HUB_OFFLINE: '1', HF_HUB_DISABLE_TELEMETRY: '1',
        LAYA_API_KEY: apiKey, LAYA_VEGA_DEFAULT: '0', TOKENIZERS_PARALLELISM: 'false',
      },
    })
    this.child = child
    this.rssBytes = null
    child.stdin?.on('error', () => {}) // EPIPE during a concurrent close
    return new Promise<Endpoint>((resolve, reject) => {
      const timer = setTimeout(() => {
        reject(new RuntimeError('startup_timeout'))
        child.stdin?.end()
        void terminateProcessTree(child.pid, { processGroup: false })
      }, 90_000)
      const exited = () => {
        clearTimeout(timer)
        if (this.child !== child) return
        this.child = undefined
        if (this.statusValue.state === 'ready' && !signal.aborted) {
          this.pending = undefined
          this.statusValue = { state: 'failed', detail: 'runtime_exited' }
        }
        reject(new RuntimeError('startup_failed'))
      }
      child.once('error', exited)
      child.once('close', exited)
      createInterface({ input: child.stdout! }).on('line', line => {
        if (signal.aborted || this.child !== child) return
        const rss = Number(/^LAYA_RSS (\d+)$/.exec(line)?.[1])
        if (Number.isSafeInteger(rss) && rss > 0) this.rssBytes = rss
        const port = Number(/^LAYA_READY (\d+)$/.exec(line)?.[1])
        if (!port || port > 65535) return
        clearTimeout(timer)
        this.statusValue = { state: 'ready', detail: null }
        resolve({ baseUrl: 'http://127.0.0.1:' + port, apiKey })
      })
    })
  }
}
