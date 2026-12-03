import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  CHART_TTL_MS,
  COIN_TTL_MS,
  LOG_PERIOD_MS,
  ProxyError,
  RATES_MAX_BYTES,
  RATES_TTL_MS,
  STALE_MAX_MS,
  createCoinGeckoProxy,
  mapRatesToCoinGecko,
  parseRetryAfter,
  validateRequest,
} from '../server/utils/coingecko-proxy.ts'

const T0 = Date.parse('2026-12-03T12:00:00.000Z')
const CG = 'https://cg.example.com/api/v3'
const RATES = 'https://rates.example.com/v2/rates'

const coin = (price = 0.0055) => ({
  id: 'kadena',
  market_data: { current_price: { usd: price }, price_change_percentage_24h: -2.5, market_cap: { usd: 1_850_000 } },
})

const ratesDoc = (over: Record<string, unknown> = {}) => ({
  fiat: { EUR: 0.9 },
  crypto: [
    { id: 'bitcoin', rates: { usd: 52000 }, change24h: 1, market: 1e12 },
    { id: 'kadena', provider: 'coingecko', rates: { btc: 1e-7, usd: 0.00547848 }, supply: 338e6, volume: 10882, change24h: -2.63693, change7d: 4.55, market: 1854938, rank: 2181, total_supply: 338e6, ...over },
  ],
  errors: {},
})

type Reply = { status?: number; body?: unknown; headers?: Record<string, string>; raw?: string } | Error

// A scripted fetch: `route` decides each reply, `calls` records every URL.
function harness(route: (url: string, n: number) => Reply | Promise<Reply>) {
  let clock = T0
  const calls: string[] = []
  const logs: string[] = []
  const fetchImpl = (async (input: string | URL) => {
    const url = String(input)
    calls.push(url)
    const r = await route(url, calls.filter((c) => c === url).length)
    if (r instanceof Error) throw r
    const text = r.raw ?? JSON.stringify(r.body ?? {})
    return new Response(text, { status: r.status ?? 200, headers: r.headers })
  }) as typeof fetch
  const proxy = createCoinGeckoProxy({
    baseUrl: CG,
    ratesUrl: RATES,
    fetchImpl,
    now: () => clock,
    log: (m) => logs.push(m),
  })
  const get = async (endpoint: string, params: Record<string, unknown> = {}) => proxy.get(validateRequest({ endpoint, params }, clock))
  return {
    proxy,
    get,
    calls,
    logs,
    cgCalls: () => calls.filter((c) => c.startsWith(CG)).length,
    ratesCalls: () => calls.filter((c) => c === RATES).length,
    advance: (ms: number) => { clock += ms },
  }
}

const isCg = (url: string) => url.startsWith(CG)
const CHART = { vs_currency: 'usd', days: 14, interval: 'daily' }

// ---- allowlist ----

test('allowlist_rejects_unknown_endpoints_and_params', () => {
  const bad: [unknown, RegExp][] = [
    [{ endpoint: 'coins/bitcoin' }, /Unsupported endpoint/],
    [{ endpoint: 'simple/price', params: { ids: 'kadena' } }, /Unsupported endpoint/],
    [{ endpoint: 'coins/kadena/../bitcoin' }, /Unsupported endpoint/],
    [{ endpoint: 'coins/kadena', params: { localization: 'false' } }, /Unsupported parameter/],
    [{ endpoint: 'coins/kadena/market_chart', params: { ...CHART, vs_currency: 'eur' } }, /vs_currency=usd/],
    [{ endpoint: 'coins/kadena/market_chart', params: { ...CHART, days: 'max' } }, /Invalid days/],
    [{ endpoint: 'coins/kadena/market_chart', params: { ...CHART, days: 4000 } }, /days out of range/],
    [{ endpoint: 'coins/kadena/market_chart', params: { ...CHART, interval: 'hourly' } }, /interval=daily/],
    [{ endpoint: 'coins/kadena/market_chart', params: { vs_currency: 'usd' } }, /Missing parameter: days/],
    [{ endpoint: 'coins/kadena/market_chart', params: { ...CHART, precision: '2' } }, /Unsupported parameter/],
    [{ endpoint: 'coins/kadena/market_chart/range', params: { vs_currency: 'usd', from: '100', to: '200' } }, /out of range/],
    [{ endpoint: 'coins/kadena/market_chart/range', params: { vs_currency: 'usd', from: '1764763200', to: '1764676800' } }, /to must be after from/],
    [{ endpoint: 'coins/kadena/market_chart/range', params: { vs_currency: 'usd', from: '1600000000', to: '1764763200' } }, /Range too long/],
    [{ endpoint: 'coins/kadena/market_chart/range', params: { vs_currency: 'usd', from: '1.5e9', to: '1764763200' } }, /Invalid from/],
    [{ endpoint: 'coins/kadena/market_chart/range', params: { vs_currency: 'usd', from: String(T0 / 1000), to: String(T0 / 1000 + 30 * 86400) } }, /to out of range/],
    [{ params: {} }, /Missing endpoint/],
    [{ endpoint: 'coins/kadena', params: 'x=1' }, /params must be an object/],
  ]
  for (const [body, msg] of bad) {
    assert.throws(() => validateRequest(body, T0), (err: unknown) => err instanceof ProxyError && err.statusCode === 400 && msg.test(err.message), JSON.stringify(body))
  }
})

test('allowlist_accepts_the_requests_the_app_sends', () => {
  assert.equal(validateRequest({ endpoint: 'coins/kadena', params: {} }, T0).key, 'coins/kadena')
  assert.equal(validateRequest({ endpoint: '/coins/kadena' }, T0).key, 'coins/kadena')
  // pages/index.vue sends days as a number; key order is normalized.
  assert.equal(
    validateRequest({ endpoint: 'coins/kadena/market_chart', params: { days: 14, interval: 'daily', vs_currency: 'usd' } }, T0).key,
    'coins/kadena/market_chart?vs_currency=usd&days=14&interval=daily',
  )
  const from = T0 / 1000 - 86400
  const r = validateRequest({ endpoint: 'coins/kadena/market_chart/range', params: { vs_currency: 'usd', from: String(from), to: String(from + 86400) } }, T0)
  assert.equal(r.key, `coins/kadena/market_chart/range?vs_currency=usd&from=${from}&to=${from + 86400}`)
})

test('rejected_request_never_reaches_upstream', async () => {
  const h = harness(() => ({ body: coin() }))
  await assert.rejects(h.get('coins/bitcoin'), (e: unknown) => e instanceof ProxyError && e.statusCode === 400)
  assert.equal(h.calls.length, 0)
})

// ---- cache ----

test('cache_hit_within_ttl_and_miss_after', async () => {
  const h = harness((url, n) => ({ body: coin(n) }))
  const a = await h.get('coins/kadena')
  assert.equal(a.source, 'miss')
  assert.deepEqual(a.body, coin(1))
  assert.equal(h.calls[0], `${CG}/coins/kadena`)

  h.advance(COIN_TTL_MS - 1)
  const b = await h.get('coins/kadena')
  assert.equal(b.source, 'fresh')
  assert.deepEqual(b.body, coin(1))
  assert.equal(h.cgCalls(), 1)

  h.advance(1)
  const c = await h.get('coins/kadena')
  assert.equal(c.source, 'miss')
  assert.deepEqual(c.body, coin(2))
  assert.equal(h.cgCalls(), 2)
})

test('charts_cache_for_ten_minutes_and_key_by_params', async () => {
  const h = harness(() => ({ body: { prices: [[1, 2]] } }))
  await h.get('coins/kadena/market_chart', CHART)
  await h.get('coins/kadena/market_chart', { interval: 'daily', vs_currency: 'usd', days: '14' })
  assert.equal(h.cgCalls(), 1, 'same params in another order and type hit the cache')
  assert.equal(h.calls[0], `${CG}/coins/kadena/market_chart?vs_currency=usd&days=14&interval=daily`)
  await h.get('coins/kadena/market_chart', { ...CHART, days: 7 })
  assert.equal(h.cgCalls(), 2, 'different params miss')
  h.advance(CHART_TTL_MS - 1)
  assert.equal((await h.get('coins/kadena/market_chart', CHART)).source, 'fresh')
  h.advance(1)
  assert.equal((await h.get('coins/kadena/market_chart', CHART)).source, 'miss')
})

test('single_flight_concurrent_misses_make_one_call', async () => {
  let release!: () => void
  const gate = new Promise<void>((r) => { release = r })
  const h = harness(async () => {
    await gate
    return { body: coin() }
  })
  const all = Promise.all(Array.from({ length: 10 }, () => h.get('coins/kadena')))
  await new Promise((r) => setImmediate(r))
  release()
  const results = await all
  assert.equal(h.cgCalls(), 1)
  for (const r of results) assert.deepEqual(r.body, coin())
})

test('single_flight_shares_failures_too', async () => {
  let release!: () => void
  const gate = new Promise<void>((r) => { release = r })
  const h = harness(async (url) => {
    if (!isCg(url)) return new Error('rates down')
    await gate
    return { status: 500 }
  })
  const all = Promise.allSettled(Array.from({ length: 5 }, () => h.get('coins/kadena/market_chart', CHART)))
  await new Promise((r) => setImmediate(r))
  release()
  const results = await all
  assert.equal(h.cgCalls(), 1)
  assert.ok(results.every((r) => r.status === 'rejected'))
})

test('size_cap_evicts_least_recently_used', async () => {
  let clock = T0
  const calls: string[] = []
  const proxy = createCoinGeckoProxy({
    baseUrl: CG,
    ratesUrl: RATES,
    maxEntries: 3,
    now: () => clock,
    log: () => {},
    fetchImpl: (async (u: string) => {
      calls.push(String(u))
      return new Response(JSON.stringify({ prices: [] }))
    }) as typeof fetch,
  })
  const req = (days: number) => validateRequest({ endpoint: 'coins/kadena/market_chart', params: { vs_currency: 'usd', days } }, clock)
  await proxy.get(req(1))
  await proxy.get(req(2))
  await proxy.get(req(3))
  assert.equal((await proxy.get(req(1))).source, 'fresh') // 1 becomes most recently used
  await proxy.get(req(4)) // evicts 2
  assert.equal(proxy.size(), 3)
  assert.equal((await proxy.get(req(1))).source, 'fresh')
  assert.equal((await proxy.get(req(3))).source, 'fresh')
  assert.equal((await proxy.get(req(2))).source, 'miss')
  assert.equal(calls.length, 5)
})

test('default_size_cap_bounds_the_cache', async () => {
  const h = harness(() => ({ body: { prices: [] } }))
  for (let d = 1; d <= 250; d++) await h.get('coins/kadena/market_chart', { vs_currency: 'usd', days: d })
  assert.equal(h.proxy.size(), 200)
})

// ---- stale-if-error ----

test('stale_if_error_serves_last_good_copy_up_to_24h', async () => {
  let fail = false
  const h = harness((url) => (fail ? { status: 502 } : { body: { prices: [[1, 1]] } }))
  await h.get('coins/kadena/market_chart', CHART)
  fail = true
  h.advance(CHART_TTL_MS)
  const s = await h.get('coins/kadena/market_chart', CHART)
  assert.equal(s.source, 'stale')
  assert.deepEqual(s.body, { prices: [[1, 1]] })
  h.advance(STALE_MAX_MS - CHART_TTL_MS - 1)
  assert.equal((await h.get('coins/kadena/market_chart', CHART)).source, 'stale')
  h.advance(1)
  await assert.rejects(h.get('coins/kadena/market_chart', CHART), (e: unknown) => e instanceof ProxyError && e.statusCode === 500)
  assert.equal(h.ratesCalls(), 0, 'charts never use the rates fallback')
})

test('stale_if_error_also_covers_network_errors_and_bad_json', async () => {
  let mode: 'ok' | 'net' | 'json' = 'ok'
  const h = harness(() => (mode === 'ok' ? { body: coin() } : mode === 'net' ? new Error('ECONNREFUSED') : { raw: '<html>' }))
  await h.get('coins/kadena')
  h.advance(COIN_TTL_MS)
  mode = 'net'
  assert.equal((await h.get('coins/kadena')).source, 'stale')
  mode = 'json'
  assert.equal((await h.get('coins/kadena')).source, 'stale')
  assert.equal(h.ratesCalls(), 0, 'a stale copy beats the fallback')
})

test('upstream_failures_log_once_per_period', async () => {
  const h = harness((url) => (isCg(url) ? { status: 500 } : { body: ratesDoc() }))
  for (let i = 0; i < 20; i++) await h.get('coins/kadena').catch(() => {})
  const upstream = () => h.logs.filter((l) => l.includes('upstream request failed'))
  assert.equal(upstream().length, 1)
  h.advance(LOG_PERIOD_MS)
  await h.get('coins/kadena').catch(() => {})
  assert.equal(upstream().length, 2)
  assert.match(upstream()[1], /suppressed/)
})

// ---- 429 backoff ----

test('429_retry_after_backs_off_then_retries', async () => {
  let limited = true
  const h = harness((url) => {
    if (!isCg(url)) return new Error('rates down')
    return limited ? { status: 429, headers: { 'retry-after': '120' } } : { body: { prices: [] } }
  })
  await assert.rejects(h.get('coins/kadena/market_chart', CHART), (e: unknown) => e instanceof ProxyError && e.statusCode === 503 && e.retryAfterSec === 120)
  assert.equal(h.cgCalls(), 1)
  // Other keys are held back too: the limit is per client, not per URL.
  h.advance(60_000)
  await assert.rejects(h.get('coins/kadena/market_chart', { ...CHART, days: 7 }), (e: unknown) => e instanceof ProxyError && e.statusCode === 503 && e.retryAfterSec === 60)
  await assert.rejects(h.get('coins/kadena/market_chart', CHART))
  assert.equal(h.cgCalls(), 1, 'no upstream calls during backoff')
  assert.equal(h.logs.filter((l) => l.includes('rate limited')).length, 1)
  limited = false
  h.advance(60_000)
  assert.equal((await h.get('coins/kadena/market_chart', CHART)).source, 'miss')
  assert.equal(h.cgCalls(), 2)
})

test('429_backoff_serves_stale_copy', async () => {
  let limited = false
  const h = harness(() => (limited ? { status: 429 } : { body: { prices: [[2, 2]] } }))
  await h.get('coins/kadena/market_chart', CHART)
  h.advance(CHART_TTL_MS)
  limited = true
  assert.equal((await h.get('coins/kadena/market_chart', CHART)).source, 'stale')
  assert.equal((await h.get('coins/kadena/market_chart', CHART)).source, 'stale')
  assert.equal(h.cgCalls(), 2, 'default backoff applies without Retry-After')
})

test('parse_retry_after_formats_and_clamps', () => {
  assert.equal(parseRetryAfter('30', T0), 30_000)
  assert.equal(parseRetryAfter(null, T0), 60_000)
  assert.equal(parseRetryAfter('garbage', T0), 60_000)
  assert.equal(parseRetryAfter(new Date(T0 + 90_000).toUTCString(), T0), 90_000)
  assert.equal(parseRetryAfter('0', T0), 1000)
  assert.equal(parseRetryAfter('86400', T0), 15 * 60_000)
})

// ---- ZelCore rates fallback ----

test('fallback_mapping_reads_only_the_fields_callers_use', () => {
  assert.deepEqual(mapRatesToCoinGecko(ratesDoc()), {
    market_data: {
      current_price: { usd: 0.00547848 },
      price_change_percentage_24h: -2.63693,
      market_cap: { usd: 1854938 },
    },
  })
  assert.deepEqual(mapRatesToCoinGecko(ratesDoc({ change24h: null, market: 0 })), {
    market_data: { current_price: { usd: 0.00547848 } },
  })
  assert.equal(mapRatesToCoinGecko(ratesDoc({ rates: { usd: 0 } })), null)
  assert.equal(mapRatesToCoinGecko(ratesDoc({ rates: { usd: '0.5' } })), null)
  assert.equal(mapRatesToCoinGecko({ crypto: [] }), null)
  assert.equal(mapRatesToCoinGecko('nope'), null)
})

test('fallback_used_when_coingecko_fails_and_no_cache', async () => {
  const h = harness((url) => (isCg(url) ? { status: 500 } : { body: ratesDoc() }))
  const r = await h.get('coins/kadena')
  assert.equal(r.source, 'fallback')
  assert.deepEqual(r.body, mapRatesToCoinGecko(ratesDoc()))
  // The rates document is cached for 60 s; CoinGecko is still retried each time.
  await h.get('coins/kadena')
  assert.equal(h.ratesCalls(), 1)
  assert.equal(h.cgCalls(), 2)
  h.advance(RATES_TTL_MS)
  await h.get('coins/kadena')
  assert.equal(h.ratesCalls(), 2)
})

test('fallback_used_after_cache_older_than_24h', async () => {
  let fail = false
  const h = harness((url) => (isCg(url) ? (fail ? { status: 500 } : { body: coin() }) : { body: ratesDoc() }))
  await h.get('coins/kadena')
  fail = true
  h.advance(STALE_MAX_MS)
  assert.equal((await h.get('coins/kadena')).source, 'fallback')
})

test('fallback_not_used_when_fresh_cache_exists', async () => {
  let fail = false
  const h = harness((url) => (isCg(url) ? (fail ? { status: 500 } : { body: coin() }) : { body: ratesDoc() }))
  await h.get('coins/kadena')
  fail = true
  const r = await h.get('coins/kadena')
  assert.equal(r.source, 'fresh')
  assert.deepEqual(r.body, coin())
  assert.equal(h.ratesCalls(), 0)
  assert.equal(h.cgCalls(), 1)
})

test('fallback_used_during_429_backoff_without_cache', async () => {
  const h = harness((url) => (isCg(url) ? { status: 429, headers: { 'retry-after': '60' } } : { body: ratesDoc() }))
  assert.equal((await h.get('coins/kadena')).source, 'fallback')
  assert.equal((await h.get('coins/kadena')).source, 'fallback')
  assert.equal(h.cgCalls(), 1)
})

test('fallback_fetch_rules_and_failure', async () => {
  const seen: RequestInit[] = []
  const fetchImpl = (async (u: string, init: RequestInit) => {
    seen.push(init)
    if (String(u).startsWith(CG)) return new Response('', { status: 500 })
    // Valid JSON padded past the cap, so only the size limit can reject it.
    return new Response(JSON.stringify(ratesDoc()) + ' '.repeat(RATES_MAX_BYTES))
  }) as unknown as typeof fetch
  const proxy = createCoinGeckoProxy({ baseUrl: CG, ratesUrl: RATES, fetchImpl, log: () => {} })
  await assert.rejects(proxy.get(validateRequest({ endpoint: 'coins/kadena' }, Date.now())), (e: unknown) => e instanceof ProxyError && e.statusCode === 500)
  const ratesInit = seen[1]
  assert.equal(ratesInit.redirect, 'error')
  assert.ok(ratesInit.signal instanceof AbortSignal)
})

test('fallback_rejects_document_without_kadena', async () => {
  const h = harness((url) => (isCg(url) ? { status: 500 } : { body: { fiat: {}, crypto: [{ id: 'bitcoin', rates: { usd: 1 } }] } }))
  await assert.rejects(h.get('coins/kadena'), (e: unknown) => e instanceof ProxyError && e.statusCode === 500)
})

test('healthy_upstream_body_passes_through_unchanged', async () => {
  const body = { ...coin(), description: { en: 'x' }, tickers: [{ a: 1 }] }
  const h = harness(() => ({ body }))
  assert.deepEqual((await h.get('coins/kadena')).body, body)
})
