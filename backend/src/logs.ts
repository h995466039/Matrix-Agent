import fs from 'node:fs'
import path from 'node:path'
import readline from 'node:readline'

export async function readLogPage(
  filePath: string,
  offset: number,
  limit: number,
): Promise<{ lines: string[]; nextOffset: number }> {
  if (!fs.existsSync(filePath)) return { lines: [], nextOffset: offset }
  const lines: string[] = []
  let index = 0
  const input = fs.createReadStream(filePath, { encoding: 'utf8' })
  const reader = readline.createInterface({ input, crlfDelay: Infinity })
  for await (const line of reader) {
    if (index >= offset && lines.length < limit) lines.push(line)
    index += 1
    if (lines.length >= limit) break
  }
  reader.close()
  input.destroy()
  return { lines, nextOffset: offset + lines.length }
}

export class RunLogWriter {
  private readonly fileHandle: Promise<fs.promises.FileHandle>
  private queue: Promise<void> = Promise.resolve()
  private nextOffset = 0
  private closed = false
  private readonly ring: string[] = []
  private ringStart = 0
  private ringBytes = 0

  constructor(
    readonly filePath: string,
    private readonly maxRingBytes = 5 * 1024 * 1024,
  ) {
    fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 })
    this.fileHandle = fs.promises.open(filePath, 'a', 0o600)
  }

  append(line: string): number {
    if (this.closed) return this.nextOffset
    const text = line.endsWith('\r') ? line.slice(0, -1) : line
    const offset = this.nextOffset
    this.nextOffset += 1
    this.ring.push(text)
    this.ringBytes += Buffer.byteLength(text, 'utf8')
    while (
      this.ring.length > 1 &&
      (this.ring.length > 5000 || this.ringBytes > this.maxRingBytes)
    ) {
      const removed = this.ring.shift()
      if (removed !== undefined) this.ringBytes -= Buffer.byteLength(removed, 'utf8')
      this.ringStart += 1
    }
    this.queue = this.queue
      .then(async () => {
        const handle = await this.fileHandle
        await handle.write(`${text}\n`)
      })
      .catch(() => {
        // Logging must not crash execution; the original stream remains the
        // source of truth and the final artifact step reports read failures.
      })
    return offset
  }

  async flush(): Promise<void> {
    await this.queue
  }

  getRingPage(offset: number, limit: number): { lines: string[]; nextOffset: number } | null {
    if (offset < this.ringStart || offset > this.ringStart + this.ring.length) return null
    const start = offset - this.ringStart
    const lines = this.ring.slice(start, start + limit)
    return { lines, nextOffset: offset + lines.length }
  }

  get offset(): number {
    return this.nextOffset
  }

  recentLines(limit = 5000): string[] {
    return this.ring.slice(Math.max(0, this.ring.length - limit))
  }

  async readPage(offset: number, limit: number): Promise<{ lines: string[]; nextOffset: number }> {
    const ring = this.getRingPage(offset, limit)
    if (ring && ring.lines.length > 0) return ring
    await this.flush()
    return readLogPage(this.filePath, offset, limit)
  }

  async close(): Promise<void> {
    if (this.closed) return
    await this.flush()
    this.closed = true
    try {
      const handle = await this.fileHandle
      await handle.close()
    } catch {
      // Already closed.
    }
  }
}
