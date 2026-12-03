// Allowlist, cache and ZelCore rates fallback for the CoinGecko proxy (server/api/coingecko.post.ts).
// No Nuxt imports, so it runs unchanged under `node --test`; fetch and the clock are injectable.
//
// Rules: never show a wrong or old price as current, and never let a slow upstream slow pages.
//
// For an allowed request, in order:
//   1. a fresh cached copy (60 s for coins/kadena, 10 min for charts, 24 h for a range day already over);
//   2. a usable older copy (up to 15 min for coins/kadena, 24 h for charts), answered at once while one
//      background refresh runs (stale-while-revalidate);
//   3. with no usable copy, one upstream call per key (single-flight, 3 s timeout), unless the circuit
//      breaker is open after a failure (30 s, doubling up to 5 min, or a longer 429 Retry-After; one
//      breaker for all endpoints, since they share a host and an API key);
//   4. for coins/kadena only, a CoinGecko-shaped subset built from the ZelCore rates document, if it is
//      not frozen (2 s timeout, started 1 s into step 3 so the total stays within 3 s);
//   5. otherwise 503.
// Every answer carries `asOf` (ISO time of the upstream data) and `source` as extra top-level fields.

const LOG = '[coingecko]'

export const COIN_TTL_MS = 60_000
export const COIN_STALE_MAX_MS = 15 * 60_000
export const CHART_TTL_MS = 10 * 60_000
export const CHART_STALE_MAX_MS = 24 * 60 * 60_000
export const PAST_DAY_TTL_MS = 24 * 60 * 60_000
export const MAX_ENTRIES = 200
export const MAX_CONCURRENT_CHART_CALLS = 4
export const LOG_PERIOD_MS = 5 * 60_000
export const BREAKER_BASE_MS = 30_000
export const BREAKER_MAX_MS = 5 * 60_000
export const DEFAULT_RETRY_AFTER_MS = 60_000
export const MAX_RETRY_AFTER_MS = 15 * 60_000
export const UPSTREAM_TIMEOUT_MS = 3_000
const UPSTREAM_MAX_BYTES = 4 * 1024 * 1024

export const DEFAULT_RATES_URL = 'https://viprates.zelcore.io/v2/rates'
export const RATES_TTL_MS = 60_000
export const RATES_TIMEOUT_MS = 2_000
export const RATES_FAILURE_HOLD_MS = 30_000
export const RATES_MAX_BYTES = 512 * 1024
// The rates document has no update time, so a Kadena price that has not changed for this long is
// treated as frozen and not served.
export const RATES_FROZEN_AFTER_MS = 60 * 60_000

const DAY_SEC = 86_400
// Earliest day a range request may ask for (2019-01-01 UTC); KDA trading started in late 2019.
const RANGE_MIN_SEC = 1_546_300_800

export type Endpoint = 'coins/kadena' | 'coins/kadena/market_chart' | 'coins/kadena/market_chart/range'

export type ValidRequest = {
  endpoint: Endpoint
  // Values as sent upstream, in a fixed key order; also the cache key.
  params: [string, string][]
  key: string
}

// fresh: cached copy within its TTL; miss: fetched now; stale: an older copy within its limit, served
// while a refresh runs or the breaker is open; fallback: built from the ZelCore rates document.
export type Source = 'fresh' | 'miss' | 'stale' | 'fallback'

export type ProxyResult = {
  // The upstream body plus `asOf` and `source`.
  body: Record<string, unknown>
  source: Source
  asOf: string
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
const positive = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v) && v > 0

const reject = (message: string): never => {
  throw new ProxyError(400, message)
}

// Integers only, sent either as a JSON number or as a decimal string.
function intParam(name: string, value: unknown): number {
  const text = typeof value === 'number' ? String(value) : value
  if (typeof text !== 'string' || !/^\d{1,12}$/.test(text)) return reject(`Invalid ${name}`)
  return Number(text)
}

// Exactly these keys, no more and no fewer. The message never repeats what the client sent.
function checkKeys(params: Rec, keys: string[]): void {
  const got = Object.keys(params)
  if (got.some((k) => !keys.includes(k))) reject('Unsupported parameter')
  for (const k of keys) {
    if (!(k in params)) reject(`Missing parameter: ${k}`)
  }
}

function vsCurrency(value: unknown): string {
  if (value !== 'usd') reject('Only vs_currency=usd is supported')
  return 'usd'
}

// Accepts exactly the requests the app sends:
//   coins/kadena                      composables/useSharedData.ts, composables/useAssetUsdPrices.ts
//   market_chart days=14 daily usd    pages/index.vue
//   market_chart/range one UTC day    composables/useBinance.ts (from = UTC midnight, to = from + 1 day)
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
    checkKeys(rawParams, ['vs_currency', 'days', 'interval'])
    const currency = vsCurrency(rawParams.vs_currency)
    if (intParam('days', rawParams.days) !== 14) reject('Only days=14 is supported')
    if (rawParams.interval !== 'daily') reject('Only interval=daily is supported')
    params = [['vs_currency', currency], ['days', '14'], ['interval', 'daily']]
  } else if (endpoint === 'coins/kadena/market_chart/range') {
    checkKeys(rawParams, ['vs_currency', 'from', 'to'])
    const currency = vsCurrency(rawParams.vs_currency)
    const from = intParam('from', rawParams.from)
    const to = intParam('to', rawParams.to)
    const today = Math.floor(nowMs / 1000 / DAY_SEC) * DAY_SEC
    if (from % DAY_SEC !== 0) reject('from must be a UTC midnight')
    if (from < RANGE_MIN_SEC || from > today) reject('from out of range')
    if (to !== from + DAY_SEC) reject('to must be one day after from')
    params = [['vs_currency', currency], ['from', String(from)], ['to', String(to)]]
  } else {
    return reject('Unsupported endpoint')
  }
  const query = new URLSearchParams(params).toString()
  return { endpoint, params, key: query ? `${endpoint}?${query}` : endpoint }
}

// Retry-After is either delta-seconds or an HTTP date. Clamped to [1 s, MAX_RETRY_AFTER_MS].
export function parseRetryAfter(header: string | null, nowMs: number): number {
  if (!header) return DEFAULT_RETRY_AFTER_MS
  let ms: number
  if (/^\d+$/.test(header.trim())) ms = Number(header.trim()) * 1000
  else {
    const at = Date.parse(header)
    ms = Number.isFinite(at) ? at - nowMs : DEFAULT_RETRY_AFTER_MS
  }
  return Math.min(Math.max(ms, 1000), MAX_RETRY_AFTER_MS)
}

// Delay after the n-th failure in a row: 30 s, 60 s, 120 s, 240 s, then 5 min.
export function breakerDelay(failures: number): number {
  return Math.min(BREAKER_BASE_MS * 2 ** Math.max(failures - 1, 0), BREAKER_MAX_MS)
}

// What may be cached and served. Anything else counts as an upstream failure.
export function isUsableBody(endpoint: Endpoint, body: unknown): boolean {
  if (!isRecord(body)) return false
  if (endpoint === 'coins/kadena') {
    const md = body.market_data
    return isRecord(md) && isRecord(md.current_price) && positive(md.current_price.usd)
  }
  const prices = body.prices
  return Array.isArray(prices) && prices.length > 0
    && prices.every((p) => Array.isArray(p) && p.length >= 2 && positive(p[0]) && positive(p[1]))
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
  const timer = setTimeout(() => controller.abort(new Error(`timed out after ${init.timeoutMs} ms`)), init.timeoutMs)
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

// at: when the copy was fetched (drives TTLs); asOf: ISO time of the upstream data.
type Entry = { body: Rec; at: number; asOf: string }

export function createCoinGeckoProxy(opts: ProxyOptions) {
  const fetchImpl = opts.fetchImpl ?? fetch
  const now = opts.now ?? Date.now
  const maxEntries = opts.maxEntries ?? MAX_ENTRIES
  const ratesUrl = opts.ratesUrl || DEFAULT_RATES_URL
  const sink = opts.log ?? console.warn
  const warn = createThrottledLog(now, LOG_PERIOD_MS, sink)
  const baseUrl = opts.baseUrl.replace(/\/+$/, '')

  // coins/kadena has its own slot, so chart traffic can never evict it.
  let coin: Entry | null = null
  // Charts: Map iteration order is insertion order; re-inserting on access keeps the oldest-used first.
  const charts = new Map<string, Entry>()
  const inFlight = new Map<string, Promise<Entry>>()
  let chartCalls = 0

  // One circuit breaker for the CoinGecko host: a hang or outage affects every endpoint alike.
  const breaker = { until: 0, failures: 0 }

  let rates: { doc: unknown; at: number } | null = null
  let ratesInFlight: Promise<unknown> | null = null
  let ratesFailedUntil = 0
  // Frozen-price check: the Kadena price last seen in the rates document, and since when.
  let ratesPrice: { usd: number; since: number } | null = null
  let frozenLogged = false

  const getEntry = (req: ValidRequest): Entry | null => {
    if (req.endpoint === 'coins/kadena') return coin
    const e = charts.get(req.key)
    if (!e) return null
    charts.delete(req.key)
    charts.set(req.key, e)
    return e
  }

  const setEntry = (req: ValidRequest, e: Entry): void => {
    if (req.endpoint === 'coins/kadena') {
      coin = e
      return
    }
    charts.delete(req.key)
    charts.set(req.key, e)
    while (charts.size > maxEntries) charts.delete(charts.keys().next().value as string)
  }


  function ttl(req: ValidRequest, e: Entry): number {
    if (req.endpoint === 'coins/kadena') return COIN_TTL_MS
    if (req.endpoint === 'coins/kadena/market_chart/range') {
      // A day that was already over when fetched never changes.
      const to = Number(req.params[2][1]) * 1000
      if (to <= e.at) return PAST_DAY_TTL_MS
    }
    return CHART_TTL_MS
  }

  const staleMax = (req: ValidRequest): number => (req.endpoint === 'coins/kadena' ? COIN_STALE_MAX_MS : CHART_STALE_MAX_MS)

  function dataTime(req: ValidRequest, body: Rec, fetchedAt: number): string {
    // CoinGecko stamps coins/kadena with last_updated; use it when it is sane, else the fetch time.
    if (req.endpoint === 'coins/kadena' && typeof body.last_updated === 'string') {
      const t = Date.parse(body.last_updated)
      if (Number.isFinite(t) && t <= fetchedAt + 60_000) return new Date(t).toISOString()
    }
    return new Date(fetchedAt).toISOString()
  }

  function recordFailure(req: ValidRequest, err: unknown): void {
    const status = err instanceof UpstreamError ? err.status : undefined
    // A 4xx other than 429 is an answer about this request (for example a range CoinGecko will not
    // serve on a free key), not a sign that CoinGecko is down; it is not cached and does not trip.
    if (status && status >= 400 && status < 500 && status !== 429) return
    breaker.failures++
    let hold = breakerDelay(breaker.failures)
    if (status === 429) {
      hold = Math.max(hold, parseRetryAfter(err instanceof UpstreamError ? err.retryAfter ?? null : null, now()))
      warn('429', `rate limited by CoinGecko; backing off for ${Math.round(hold / 1000)} s`)
    }
    breaker.until = Math.max(breaker.until, now() + hold)
    warn(`upstream:${req.endpoint}`, `upstream request failed (${describe(err)}); skipping CoinGecko for ${Math.round(hold / 1000)} s`)
  }

  function fetchUpstream(req: ValidRequest): Promise<Entry> {
    const running = inFlight.get(req.key)
    if (running) return running
    const isChart = req.endpoint !== 'coins/kadena'
    if (isChart && chartCalls >= MAX_CONCURRENT_CHART_CALLS) return Promise.reject(new Error('too many concurrent chart calls'))
    const url = new URL(`${baseUrl}/${req.endpoint}`)
    if (req.params.length) url.search = new URLSearchParams(req.params).toString()
    if (isChart) chartCalls++
    const p = (async () => {
      try {
        const body = await fetchJson(fetchImpl, url.toString(), {
          headers: opts.headers,
          redirect: 'follow',
          timeoutMs: UPSTREAM_TIMEOUT_MS,
          maxBytes: UPSTREAM_MAX_BYTES,
        })
        if (!isUsableBody(req.endpoint, body)) throw new Error('unexpected response shape')
        const at = now()
        const entry: Entry = { body: body as Rec, at, asOf: dataTime(req, body as Rec, at) }
        setEntry(req, entry)
        breaker.failures = 0
        breaker.until = 0
        return entry
      } catch (err) {
        recordFailure(req, err)
        throw err
      } finally {
        inFlight.delete(req.key)
        if (isChart) chartCalls--
      }
    })()
    inFlight.set(req.key, p)
    return p
  }

  function loadRates(): Promise<unknown> {
    if (rates && now() - rates.at < RATES_TTL_MS) return Promise.resolve(rates.doc)
    if (now() < ratesFailedUntil) return Promise.reject(new Error('rates fetch failed recently'))
    if (!ratesInFlight) {
      ratesInFlight = fetchJson(fetchImpl, ratesUrl, {
        redirect: 'error',
        timeoutMs: RATES_TIMEOUT_MS,
        maxBytes: RATES_MAX_BYTES,
      })
        .then((doc) => {
          rates = { doc, at: now() }
          const usd = (mapRatesToCoinGecko(doc)?.market_data as { current_price: { usd: number } } | undefined)?.current_price.usd
          if (usd !== undefined && usd !== ratesPrice?.usd) {
            ratesPrice = { usd, since: now() }
            frozenLogged = false
          }
          return doc
        })
        .catch((err) => {
          ratesFailedUntil = now() + RATES_FAILURE_HOLD_MS
          throw err
        })
        .finally(() => {
          ratesInFlight = null
        })
    }
    return ratesInFlight
  }

  async function fallback(): Promise<ProxyResult | null> {
    try {
      const doc = await loadRates()
      const mapped = mapRatesToCoinGecko(doc)
      if (!mapped || !rates) {
        warn('rates-shape', 'ZelCore rates document has no usable kadena entry')
        return null
      }
      const usd = (mapped.market_data as { current_price: { usd: number } }).current_price.usd
      if (ratesPrice && usd === ratesPrice.usd && now() - ratesPrice.since > RATES_FROZEN_AFTER_MS) {
        if (!frozenLogged) {
          frozenLogged = true
          sink(`${LOG} ZelCore rates kadena price unchanged for over 1 h; treating it as frozen and not serving it`)
        }
        return null
      }
      return result(mapped, 'fallback', new Date(rates.at).toISOString())
    } catch (err) {
      warn('rates-error', `ZelCore rates fallback failed: ${describe(err)}`)
      return null
    }
  }

  const result = (body: Rec, source: Source, asOf: string): ProxyResult => ({ body: { ...body, asOf, source }, source, asOf })

  async function get(req: ValidRequest): Promise<ProxyResult> {
    const t = now()
    const entry = getEntry(req)
    const age = entry ? t - entry.at : Infinity
    if (entry && age < ttl(req, entry)) return result(entry.body, 'fresh', entry.asOf)

    const blocked = t < breaker.until
    if (entry && age < staleMax(req)) {
      // Answer now; refresh in the background (single-flight), unless the breaker is open.
      if (!blocked) fetchUpstream(req).catch(() => {})
      return result(entry.body, 'stale', entry.asOf)
    }

    // No usable copy. For the live price, start the fallback once CoinGecko has had a second, so a
    // hanging CoinGecko plus a hanging rates host still answer within the CoinGecko timeout.
    const isCoin = req.endpoint === 'coins/kadena'
    let pendingFallback: Promise<ProxyResult | null> | null = null
    const startFallback = () => (pendingFallback ??= fallback())
    if (!blocked) {
      const timer = isCoin ? setTimeout(startFallback, UPSTREAM_TIMEOUT_MS - RATES_TIMEOUT_MS) : undefined
      try {
        const fetched = await fetchUpstream(req)
        return result(fetched.body, 'miss', fetched.asOf)
      } catch {
        // already recorded and logged
      } finally {
        clearTimeout(timer)
      }
    }
    if (isCoin) {
      const fb = await startFallback()
      if (fb) return fb
    }

    const retryAfterSec = now() < breaker.until ? Math.ceil((breaker.until - now()) / 1000) : undefined
    throw new ProxyError(503, 'CoinGecko data unavailable', retryAfterSec)
  }

  return { get, size: () => charts.size }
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
