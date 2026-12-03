// Poller, disk cache and process-wide store for the Hosted-by-Flux explorer content feed.
// Read-only toward the feed: one GET every five minutes, last good snapshot kept on failure.
// Imports between server files carry an explicit `.ts` so `node --test` can resolve them.
import { constants } from 'node:fs'
import { open, rename, rm, writeFile } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import {
  EMPTY_CONTENT,
  MAX_BODY_BYTES,
  parseFeed,
  selectContent,
  type ExplorerContent,
  type Snapshot,
} from './explorer-content.ts'

const LOG = '[explorer-content]'
const FETCH_TIMEOUT_MS = 5_000
export const POLL_INTERVAL_MS = 300_000
// The cache wraps the raw body in JSON, which can escape characters; allow generous headroom.
const MAX_CACHE_BYTES = 512 * 1024
const SLUG_PATTERN = /^[a-z0-9_-]{1,40}$/

export type ContentConfig = { url: string; slug: string; cachePath?: string }

export type ContentStore = {
  refresh(): Promise<void>
  current(): ExplorerContent
  loadCache(): Promise<void>
}

type StoreOptions = ContentConfig & {
  fetchImpl?: typeof fetch
  now?: () => Date
}

const describe = (err: unknown): string => (err instanceof Error ? err.message : String(err))

// Returns null when the feature is off or misconfigured. Never throws, never logs the URL (it may carry a token).
export function readExplorerContentConfig(env: Record<string, string | undefined>): ContentConfig | null {
  if (env.HOSTED_BY_FLUX !== 'true') return null
  const reject = (reason: string): null => {
    console.warn(`${LOG} disabled: ${reason}`)
    return null
  }
  const raw = env.EXPLORER_CONTENT_URL
  if (!raw) return reject('EXPLORER_CONTENT_URL is not set')
  let parsed: URL
  try {
    parsed = new URL(raw)
  } catch {
    return reject('EXPLORER_CONTENT_URL is not a valid URL')
  }
  if (parsed.protocol !== 'https:') return reject('EXPLORER_CONTENT_URL must use https')
  if (parsed.username || parsed.password) return reject('EXPLORER_CONTENT_URL must not contain credentials')
  const slug = parsed.searchParams.get('coin') ?? ''
  if (!SLUG_PATTERN.test(slug)) return reject('EXPLORER_CONTENT_URL needs a valid coin parameter')
  return { url: raw, slug, cachePath: env.EXPLORER_CONTENT_CACHE || undefined }
}

// Reads at most MAX_BODY_BYTES; aborts the request as soon as the body goes past the cap.
async function readCapped(res: Response, controller: AbortController): Promise<string> {
  if (!res.body) throw new Error('empty response body')
  const reader = res.body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    total += value.byteLength
    if (total > MAX_BODY_BYTES) {
      controller.abort()
      await reader.cancel().catch(() => {})
      throw new Error(`response exceeds ${MAX_BODY_BYTES} bytes`)
    }
    chunks.push(value)
  }
  const joined = new Uint8Array(total)
  let offset = 0
  for (const c of chunks) {
    joined.set(c, offset)
    offset += c.byteLength
  }
  return new TextDecoder().decode(joined)
}

// Reads a regular file of at most MAX_CACHE_BYTES. O_NONBLOCK keeps a FIFO at the path from blocking the open,
// and the size is enforced on the bytes actually read rather than on a separate stat.
async function readCacheFile(path: string): Promise<string> {
  const handle = await open(path, constants.O_RDONLY | constants.O_NONBLOCK)
  try {
    if (!(await handle.stat()).isFile()) throw new Error('cache path is not a regular file')
    const buf = Buffer.alloc(MAX_CACHE_BYTES + 1)
    const { bytesRead } = await handle.read(buf, 0, buf.length, 0)
    if (bytesRead > MAX_CACHE_BYTES) throw new Error('cache file too large')
    return buf.toString('utf8', 0, bytesRead)
  } finally {
    await handle.close()
  }
}

export function createExplorerContentStore(opts: StoreOptions): ContentStore {
  const fetchImpl = opts.fetchImpl ?? fetch
  const now = opts.now ?? (() => new Date())
  let snapshot: Snapshot | null = null
  let feedState: 'unknown' | 'ok' | 'failing' = 'unknown'
  let cacheWriteFailing = false
  let inFlight: Promise<void> | null = null

  async function fetchBody(): Promise<string> {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS)
    try {
      const res = await fetchImpl(opts.url, {
        redirect: 'error',
        signal: controller.signal,
        headers: { accept: 'application/json' },
      })
      if (res.status !== 200) {
        await res.body?.cancel().catch(() => {})
        throw new Error(`HTTP status ${res.status}`)
      }
      return await readCapped(res, controller)
    } finally {
      clearTimeout(timer)
    }
  }

  async function writeCache(body: string, fetchedAt: string): Promise<void> {
    if (!opts.cachePath) return
    const dir = dirname(opts.cachePath)
    const temp = join(dir, `.${basename(opts.cachePath)}.${process.pid}.${Date.now()}.tmp`)
    try {
      // 'wx' refuses to follow a pre-placed symlink or reuse an existing file; a stale temp file is removed first.
      await rm(temp, { force: true })
      await writeFile(temp, JSON.stringify({ endpoint: opts.url, fetchedAt, body }), { mode: 0o600, flag: 'wx' })
      await rename(temp, opts.cachePath)
      if (cacheWriteFailing) console.info(`${LOG} cache writes recovered`)
      cacheWriteFailing = false
    } catch (err) {
      await rm(temp, { force: true }).catch(() => {})
      if (!cacheWriteFailing) console.warn(`${LOG} cannot write cache file: ${describe(err)}`)
      cacheWriteFailing = true
    }
  }

  async function doRefresh(): Promise<void> {
    let body: string
    let next: Snapshot | null
    const at = now()
    try {
      body = await fetchBody()
      next = parseFeed(body, opts.slug, at)
      if (!next) throw new Error('feed rejected by validation')
    } catch (err) {
      if (feedState !== 'failing') console.warn(`${LOG} fetch failing, keeping last good content: ${describe(err)}`)
      feedState = 'failing'
      return
    }
    snapshot = next
    if (feedState === 'failing') console.info(`${LOG} fetch recovered`)
    else if (feedState === 'unknown') console.info(`${LOG} first fetch ok`)
    feedState = 'ok'
    await writeCache(body, next.fetchedAt)
  }

  return {
    // Overlapping calls share one request.
    refresh() {
      inFlight ??= doRefresh().finally(() => {
        inFlight = null
      })
      return inFlight
    },

    current() {
      return selectContent(snapshot, now())
    },

    async loadCache() {
      if (!opts.cachePath) return
      try {
        const text = await readCacheFile(opts.cachePath)
        const saved: unknown = JSON.parse(text)
        if (typeof saved !== 'object' || saved === null) throw new Error('cache file is not an object')
        const { endpoint, fetchedAt, body } = saved as { endpoint?: unknown; fetchedAt?: unknown; body?: unknown }
        // A cache written for another endpoint is dropped. Files without the field (hand-made) are still validated below.
        if (endpoint !== undefined && endpoint !== opts.url) throw new Error('cache file belongs to a different endpoint')
        if (typeof fetchedAt !== 'string' || typeof body !== 'string') throw new Error('cache file has no fetchedAt/body')
        const fetchedMs = Date.parse(fetchedAt)
        if (Number.isNaN(fetchedMs)) throw new Error('cache fetchedAt is not a date')
        const current = now()
        // The body is re-validated; fetchedAt is restored (never "now") so the 24 h rule survives restarts.
        const parsed = parseFeed(body, opts.slug, current)
        if (!parsed) throw new Error('cached feed rejected by validation')
        const restored = Math.min(fetchedMs, current.getTime())
        if (snapshot && Date.parse(snapshot.fetchedAt) >= restored) return
        snapshot = { ...parsed, fetchedAt: new Date(restored).toISOString() }
      } catch (err) {
        if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') {
          console.info(`${LOG} no cache file yet, starting empty`)
          return
        }
        console.warn(`${LOG} ignoring cache file: ${describe(err)}`)
      }
    },
  }
}

// One store per Nitro process, shared by the plugin (writer) and the route (reader).
let active: ContentStore | null = null

export function setActiveStore(store: ContentStore | null): void {
  active = store
}

export function getExplorerContent(): ExplorerContent {
  return active ? active.current() : EMPTY_CONTENT
}
