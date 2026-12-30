export interface MemoryUsage {
  usedBytes: number
  /** Dedicated capacity is unavailable from some OS adapter counters. */
  totalBytes: number | null
}

export interface HostResources {
  cpuPercent: number | null
  memory: MemoryUsage
  vram: MemoryUsage | null
  unifiedMemory: boolean
}
