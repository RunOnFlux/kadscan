// Allowlist, cache and ZelCore rates fallback for the CoinGecko proxy (server/api/coingecko.post.ts).
// No Nuxt imports, so it runs unchanged under `node --test`; fetch and the clock are injectable.
//
// Layers, in order, for an allowed request:
//   1. a fresh cached copy (60 s for coins/kadena, 10 min for charts);
//   2. one upstream call per key at a time (single-flight), skipped while a 429 Retry-After backoff runs;
//   3. on an upstream failure, the last good copy if it is younger than 24 h (stale-if-error);
//   4. for coins/kadena only, a CoinGecko-shaped subset built from the ZelCore rates document.

const LOG = '[coingecko]'

export const COIN_TTL_MS = 60_000
export const CHART_TTL_MS = 10 * 60_000
export const STALE_MAX_MS = 24 * 60 * 60_000
export const MAX_ENTRIES = 200
export const LOG_PERIOD_MS = 5 * 60_000
export const DEFAULT_BACKOFF_MS = 60_000
export const MAX_BACKOFF_MS = 15 * 60_000
const UPSTREAM_TIMEOUT_MS = 10_000
const UPSTREAM_MAX_BYTES = 4 * 1024 * 1024

export const DEFAULT_RATES_URL = 'https://viprates.zelcore.io/v2/rates'
export const RATES_TTL_MS = 60_000
const RATES_TIMEOUT_MS = 5_000
export const RATES_MAX_BYTES = 512 * 1024

// Earliest timestamp a range request may ask for (2019-01-01); KDA trading started in late 2019.
const RANGE_MIN_SEC = 1_546_300_800
const RANGE_MAX_SPAN_SEC = 366 * 86_400
const RANGE_FUTURE_SLACK_SEC = 2 * 86_400

export type Endpoint = 'coins/kadena' | 'coins/kadena/market_chart' | 'coins/kadena/market_chart/range'

export type ValidRequest = {
  endpoint: Endpoint
  // Values as sent upstream, in a fixed key order; also the cache key.
  params: [string, string][]
  key: string
}

export type ProxyResult = {
  body: unknown
  // fresh: served from cache; miss: fetched now; stale: last good copy after an upstream failure;
  // fallback: built from the ZelCore rates document.
  source: 'fresh' | 'miss' | 'stale' | 'fallback'
}

// Plain fields rather than parameter properties: `node --test` strips types but cannot transform those.
export class ProxyError extends Error {
  statusCode: number
  retryAfterSec?: number
  constructor(statusCode: number, message: string, retryAfterSec?: number) {
    super(message)
    this.statusCode = statusCode
    this.retryAfterSec = retryAfterSec
  }
}

type Rec = Record<string, unknown>
const isRecord = (v: unknown): v is Rec => typeof v === 'object' && v !== null && !Array.isArray(v)
const describe = (err: unknown): string => (err instanceof Error ? err.message : String(err))

const reject = (message: string): never => {
  throw new ProxyError(400, message)
}

// Integers only, sent either as a JSON number or as a decimal string.
function intParam(name: string, value: unknown, min: number, max: number): number {
  const text = typeof value === 'number' ? String(value) : value
  if (typeof text !== 'string' || !/^\d{1,12}$/.test(text)) return reject(`Invalid ${name}`)
  const n = Number(text)
  if (!Number.isSafeInteger(n) || n < min || n > max) return reject(`${name} out of range`)
  return n
}

function checkKeys(params: Rec, required: string[], optional: string[] = []): void {
  for (const k of Object.keys(params)) {
    if (!required.includes(k) && !optional.includes(k)) reject(`Unsupported parameter: ${k.slice(0, 40)}`)
  }
  for (const k of required) {
    if (!(k in params)) reject(`Missing parameter: ${k}`)
  }
}

function vsCurrency(value: unknown): string {
  if (value !== 'usd') reject('Only vs_currency=usd is supported')
  return 'usd'
}

// Accepts exactly the endpoints and parameters the app sends (see plugins/coingecko.ts callers).
export function validateRequest(body: unknown, nowMs: number): ValidRequest {
  if (!isRecord(body)) return reject('Request body must be an object')
  const rawEndpoint = body.endpoint
  if (typeof rawEndpoint !== 'string' || !rawEndpoint) return reject('Missing endpoint in request body')
  const endpoint = rawEndpoint.replace(/^\/+/, '')
  const rawParams = body.params ?? {}
  if (!isRecord(rawParams)) return reject('params must be an object')

  let params: [string, string][]
  if (endpoint === 'coins/kadena') {
    checkKeys(rawParams, [])
    params = []
  } else if (endpoint === 'coins/kadena/market_chart') {
    checkKeys(rawParams, ['vs_currency', 'days'], ['interval'])
    const currency = vsCurrency(rawParams.vs_currency)
    const days = intParam('days', rawParams.days, 1, 365)
    params = [['vs_currency', currency], ['days', String(days)]]
    if ('interval' in rawParams) {
      if (rawParams.interval !== 'daily') reject('Only interval=daily is supported')
      params.push(['interval', 'daily'])
    }
  } else if (endpoint === 'coins/kadena/market_chart/range') {
    checkKeys(rawParams, ['vs_currency', 'from', 'to'])
    const currency = vsCurrency(rawParams.vs_currency)
    const maxSec = Math.floor(nowMs / 1000) + RANGE_FUTURE_SLACK_SEC
    const from = intParam('from', rawParams.from, RANGE_MIN_SEC, maxSec)
    const to = intParam('to', rawParams.to, RANGE_MIN_SEC, maxSec)
    if (to <= from) reject('to must be after from')
    if (to - from > RANGE_MAX_SPAN_SEC) reject('Range too long')
    params = [['vs_currency', currency], ['from', String(from)], ['to', String(to)]]
  } else {
    return reject('Unsupported endpoint')
  }
  const query = new URLSearchParams(params).toString()
  return { endpoint, params, key: query ? `${endpoint}?${query}` : endpoint }
}

// Retry-After is either delta-seconds or an HTTP date. Clamped to [1 s, MAX_BACKOFF_MS].
export function parseRetryAfter(header: string | null, nowMs: number): number {
  if (!header) return DEFAULT_BACKOFF_MS
  let ms: number
  if (/^\d+$/.test(header.trim())) ms = Number(header.trim()) * 1000
  else {
    const at = Date.parse(header)
    ms = Number.isFinite(at) ? at - nowMs : DEFAULT_BACKOFF_MS
  }
  return Math.min(Math.max(ms, 1000), MAX_BACKOFF_MS)
}

// Reads at most maxBytes of the body; aborts the request as soon as it goes past the cap.
async function readCapped(res: Response, controller: AbortController, maxBytes: number): Promise<string> {
  if (!res.body) throw new Error('empty response body')
  const reader = res.body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    total += value.byteLength
    if (total > maxBytes) {
      controller.abort()
      await reader.cancel().catch(() => {})
      throw new Error(`response exceeds ${maxBytes} bytes`)
    }
    chunks.push(value)
  }
  return Buffer.concat(chunks).toString('utf8')
}

class UpstreamError extends Error {
  status?: number
  retryAfter?: string | null
  constructor(message: string, status?: number, retryAfter?: string | null) {
    super(message)
    this.status = status
    this.retryAfter = retryAfter
  }
}

async function fetchJson(
  fetchImpl: typeof fetch,
  url: string,
  init: { headers?: Record<string, string>; redirect: RequestRedirect; timeoutMs: number; maxBytes: number },
): Promise<unknown> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), init.timeoutMs)
  try {
    const res = await fetchImpl(url, {
      method: 'GET',
      headers: { accept: 'application/json', ...init.headers },
      redirect: init.redirect,
      signal: controller.signal,
    })
    if (!res.ok) {
      await res.body?.cancel().catch(() => {})
      throw new UpstreamError(`HTTP status ${res.status}`, res.status, res.headers.get('retry-after'))
    }
    return JSON.parse(await readCapped(res, controller, init.maxBytes))
  } finally {
    clearTimeout(timer)
  }
}

// Logs a given kind of message at most once per period, with a count of what was suppressed.
export function createThrottledLog(now: () => number, periodMs = LOG_PERIOD_MS, sink: (msg: string) => void = console.warn) {
  const last = new Map<string, { at: number; suppressed: number }>()
  return (kind: string, message: string) => {
    const t = now()
    const seen = last.get(kind)
    if (seen && t - seen.at < periodMs) {
      seen.suppressed++
      return
    }
    const extra = seen?.suppressed ? ` (${seen.suppressed} similar suppressed)` : ''
    last.set(kind, { at: t, suppressed: 0 })
    sink(`${LOG} ${message}${extra}`)
  }
}

const finite = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null)

// Builds the part of CoinGecko's coins/kadena response that the app reads
// (composables/useSharedData.ts, composables/useAssetUsdPrices.ts). Other fields stay absent.
export function mapRatesToCoinGecko(doc: unknown): Rec | null {
  if (!isRecord(doc) || !Array.isArray(doc.crypto)) return null
  const entry = doc.crypto.find((c) => isRecord(c) && c.id === 'kadena')
  if (!isRecord(entry) || !isRecord(entry.rates)) return null
  const usd = finite(entry.rates.usd)
  if (usd === null || usd <= 0) return null
  const marketData: Rec = { current_price: { usd } }
  const change = finite(entry.change24h)
  if (change !== null) marketData.price_change_percentage_24h = change
  const market = finite(entry.market)
  if (market !== null && market > 0) marketData.market_cap = { usd: market }
  return { market_data: marketData }
}

export type ProxyOptions = {
  baseUrl: string
  headers?: Record<string, string>
  ratesUrl?: string
  fetchImpl?: typeof fetch
  now?: () => number
  log?: (msg: string) => void
  maxEntries?: number
}

type Entry = { body: unknown; at: number }

export function createCoinGeckoProxy(opts: ProxyOptions) {
  const fetchImpl = opts.fetchImpl ?? fetch
  const now = opts.now ?? Date.now
  const maxEntries = opts.maxEntries ?? MAX_ENTRIES
  const ratesUrl = opts.ratesUrl || DEFAULT_RATES_URL
  const warn = createThrottledLog(now, LOG_PERIOD_MS, opts.log)
  const baseUrl = opts.baseUrl.replace(/\/+$/, '')

  // Map iteration order is insertion order: re-inserting on access keeps the oldest-used entry first.
  const cache = new Map<string, Entry>()
  const inFlight = new Map<string, Promise<unknown>>()
  let blockedUntil = 0
  let rates: { doc: unknown; at: number } | null = null
  let ratesInFlight: Promise<unknown> | null = null

  function touch(key: string, entry: Entry): void {
    cache.delete(key)
    cache.set(key, entry)
    while (cache.size > maxEntries) {
      const oldest = cache.keys().next().value as string
      cache.delete(oldest)
    }
  }

  function fetchUpstream(req: ValidRequest): Promise<unknown> {
    const running = inFlight.get(req.key)
    if (running) return running
    const url = new URL(`${baseUrl}/${req.endpoint}`)
    if (req.params.length) url.search = new URLSearchParams(req.params).toString()
    const p = (async () => {
      try {
        const body = await fetchJson(fetchImpl, url.toString(), {
          headers: opts.headers,
          redirect: 'follow',
          timeoutMs: UPSTREAM_TIMEOUT_MS,
          maxBytes: UPSTREAM_MAX_BYTES,
        })
        touch(req.key, { body, at: now() })
        return body
      } catch (err) {
        if (err instanceof UpstreamError && err.status === 429) {
          const wait = parseRetryAfter(err.retryAfter ?? null, now())
          blockedUntil = Math.max(blockedUntil, now() + wait)
          warn('429', `rate limited by CoinGecko; backing off for ${Math.round(wait / 1000)} s`)
        }
        throw err
      } finally {
        inFlight.delete(req.key)
      }
    })()
    inFlight.set(req.key, p)
    return p
  }

  async function loadRates(): Promise<unknown> {
    if (rates && now() - rates.at < RATES_TTL_MS) return rates.doc
    if (!ratesInFlight) {
      ratesInFlight = fetchJson(fetchImpl, ratesUrl, {
        redirect: 'error',
        timeoutMs: RATES_TIMEOUT_MS,
        maxBytes: RATES_MAX_BYTES,
      })
        .then((doc) => {
          rates = { doc, at: now() }
          return doc
        })
        .finally(() => {
          ratesInFlight = null
        })
    }
    return ratesInFlight
  }

  async function fallback(): Promise<Rec | null> {
    try {
      const mapped = mapRatesToCoinGecko(await loadRates())
      if (!mapped) warn('rates-shape', 'ZelCore rates document has no usable kadena entry')
      return mapped
    } catch (err) {
      warn('rates-error', `ZelCore rates fallback failed: ${describe(err)}`)
      return null
    }
  }

  async function get(req: ValidRequest): Promise<ProxyResult> {
    const ttl = req.endpoint === 'coins/kadena' ? COIN_TTL_MS : CHART_TTL_MS
    const cached = cache.get(req.key)
    if (cached && now() - cached.at < ttl) {
      touch(req.key, cached)
      return { body: cached.body, source: 'fresh' }
    }

    let failure: string
    if (now() < blockedUntil) {
      failure = 'backing off after a 429'
    } else {
      try {
        return { body: await fetchUpstream(req), source: 'miss' }
      } catch (err) {
        failure = describe(err)
        warn(`upstream:${req.endpoint}`, `upstream request failed (${failure}); serving stale data or fallback where available`)
      }
    }

    if (cached && now() - cached.at < STALE_MAX_MS) return { body: cached.body, source: 'stale' }

    if (req.endpoint === 'coins/kadena') {
      const mapped = await fallback()
      if (mapped) return { body: mapped, source: 'fallback' }
    }

    const retryAfterSec = now() < blockedUntil ? Math.ceil((blockedUntil - now()) / 1000) : undefined
    throw new ProxyError(retryAfterSec ? 503 : 500, 'Error proxying CoinGecko request', retryAfterSec)
  }

  return { get, size: () => cache.size }
}

export type CoinGeckoProxy = ReturnType<typeof createCoinGeckoProxy>

// Picks the CoinGecko root and auth header from the private runtime config (see nuxt.config.ts).
export function coinGeckoTarget(config: { CG_URL?: unknown; CG_KEY?: unknown; CG_IS_DEMO_API_KEY?: unknown }) {
  const apiKey = typeof config.CG_KEY === 'string' ? config.CG_KEY : ''
  const isDemo = config.CG_IS_DEMO_API_KEY === 'true' || config.CG_IS_DEMO_API_KEY === true
  const configUrl = typeof config.CG_URL === 'string' ? config.CG_URL : ''
  const baseUrl = apiKey && !isDemo
    ? (configUrl || 'https://pro-api.coingecko.com/api/v3')
    : (configUrl || 'https://api.coingecko.com/api/v3')
  const headers: Record<string, string> = {}
  if (apiKey) headers[isDemo ? 'x-cg-demo-api-key' : 'x-cg-pro-api-key'] = apiKey
  return { baseUrl, headers }
}
