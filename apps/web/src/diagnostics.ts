const key = 'roomtone:web:diagnostics'
const retention = 7 * 24 * 60 * 60 * 1000
const events = new Set([
  'connection', 'connected', 'reconnecting', 'reconnected', 'disconnected',
  'capture', 'capture started', 'capture stopped', 'capture failed',
  'device', 'device changed', 'device lost', 'output', 'output failed',
  'media stalled', 'media resumed', 'video freeze', 'adaptation', 'recovery', 'error',
])

type Entry = {time: number; event: string}
let memory: Entry[] = []
let memoryOnly = false

function recent() {
  const now = Date.now()
  if (!memoryOnly) {
    try {
      const stored: unknown = JSON.parse(localStorage.getItem(key) ?? '[]')
      // Reconstruct entries from the allowlist even when storage was modified.
      memory = Array.isArray(stored) ? stored
        .filter(item => Number.isSafeInteger(item?.time) && events.has(item?.event))
        .map(({time, event}) => ({time, event})) : []
    } catch {
      memoryOnly = true
    }
  }
  memory = memory.filter(item => item.time > now - retention && item.time <= now)
  return memory
}

function save(entries: Entry[]) {
  memory = entries.slice(-1000)
  if (memoryOnly) return
  try {
    localStorage.setItem(key, JSON.stringify(memory))
  } catch {
    memoryOnly = true
  }
}

function snapshot() {
  const entries = recent()
  save(entries)
  return entries.map(({time, event}) => new Date(time).toISOString() + ' ' + event).join('\n')
}

export const diagnostics = {
  // Details can contain private device names, invitation URLs or error text.
  // Persist only known transition names, never arbitrary caller data.
  log(event: string, _detail?: string) {
    if (!events.has(event)) return
    const entries = recent()
    const time = Date.now()
    if (event === 'video freeze' && entries.some(item => item.event === event && time - item.time < 30000)) return
    save([...entries, {time, event}])
  },

  async copy(): Promise<void> {
    try {
      await navigator.clipboard.writeText(snapshot())
    } catch {
      throw Error('Clipboard access is unavailable. Download the logs instead.')
    }
  },

  download(): void {
    const file = new Blob([snapshot()], {type: 'text/plain;charset=utf-8'})
    const url = URL.createObjectURL(file)
    try {
      const link = document.createElement('a')
      link.href = url
      link.download = 'Roomtone-logs.txt'
      link.click()
    } finally {
      setTimeout(() => URL.revokeObjectURL(url), 1000)
    }
  },
}
