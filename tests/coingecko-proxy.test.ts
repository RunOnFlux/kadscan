import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  BREAKER_BASE_MS,
  BREAKER_MAX_MS,
  CHART_STALE_MAX_MS,
  CHART_TTL_MS,
  COIN_STALE_MAX_MS,
  COIN_TTL_MS,
  LOG_PERIOD_MS,
  PAST_DAY_TTL_MS,
  ProxyError,
  RATES_FAILURE_HOLD_MS,
  RATES_FROZEN_AFTER_MS,
  RATES_MAX_BYTES,
  RATES_TTL_MS,
  UPSTREAM_TIMEOUT_MS,
  breakerDelay,
  createCoinGeckoProxy,
  isUsableBody,
  mapRatesToCoinGecko,
  parseRetryAfter,
  validateRequest,
} from '../server/utils/coingecko-proxy.ts'

const T0 = Date.parse('2026-12-03T12:00:00.000Z')
const TODAY = Date.parse('2026-12-03T00:00:00.000Z') / 1000
const DAY = 86_400
const CG = 'https://cg.example.com/api/v3'
const RATES = 'https://rates.example.com/v2/rates'

const coin = (price = 0.0055) => ({
  id: 'kadena',
  market_data: { current_price: { usd: price }, price_change_percentage_24h: -2.5, market_cap: { usd: 1_850_000 } },
})
const chart = (price = 0.0055) => ({ prices: [[T0 - 1000, price], [T0, price]], market_caps: [], total_volumes: [] })

const ratesDoc = (over: Record<string, unknown> = {}) => ({
  fiat: [{ id: 'EUR' }],
  crypto: [
    { id: 'bitcoin', rates: { usd: 52000 }, change24h: 1, market: 1e12 },
    { id: 'kadena', provider: 'coingecko', rates: { btc: 1e-7, usd: 0.00547848 }, supply: 338e6, volume: 10882, change24h: -2.63693, change7d: 4.55, market: 1854938, rank: 2181, total_supply: 338e6, ...over },
  ],
  errors: {},
})
const ratesPrice = (usd: number) => ratesDoc({ rates: { btc: 1e-7, usd } })

type Reply = { status?: number; body?: unknown; headers?: Record<string, string>; raw?: string } | Error

// Removes the asOf/source fields the proxy adds, to compare with what upstream sent.
const strip = (body: Record<string, unknown>) => {
  const { asOf: _a, source: _s, ...rest } = body
  return rest
}

const flush = async () => {
  for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r))
}

// A scripted fetch: `route` decides each reply, `calls` records every URL.
function harness(route: (url: string, n: number) => Reply | Promise<Reply>, maxEntries?: number) {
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
  const proxy = createCoinGeckoProxy({ baseUrl: CG, ratesUrl: RATES, fetchImpl, now: () => clock, log: (m) => logs.push(m), maxEntries })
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
const range = (from: number) => ({ vs_currency: 'usd', from: String(from), to: String(from + DAY) })
const unavailable = (e: unknown) => e instanceof ProxyError && e.statusCode === 503

// ---- allowlist (M1) ----

test('m1_allowlist_accepts_only_the_exact_requests_the_app_sends', () => {
  const R = 'coins/kadena/market_chart/range'
  const bad: [unknown, RegExp][] = [
    [{ endpoint: 'coins/bitcoin' }, /^Unsupported endpoint$/],
    [{ endpoint: 'simple/price', params: { ids: 'kadena' } }, /^Unsupported endpoint$/],
    [{ endpoint: 'coins/kadena/../bitcoin' }, /^Unsupported endpoint$/],
    [{ endpoint: 'coins/kadena', params: { localization: 'false' } }, /^Unsupported parameter$/],
    [{ endpoint: 'coins/kadena/market_chart', params: { ...CHART, vs_currency: 'eur' } }, /vs_currency=usd/],
    [{ endpoint: 'coins/kadena/market_chart', params: { ...CHART, days: 'max' } }, /Invalid days/],
    [{ endpoint: 'coins/kadena/market_chart', params: { ...CHART, days: 7 } }, /days=14/],
    [{ endpoint: 'coins/kadena/market_chart', params: { ...CHART, days: 15 } }, /days=14/],
    [{ endpoint: 'coins/kadena/market_chart', params: { ...CHART, interval: 'hourly' } }, /interval=daily/],
    [{ endpoint: 'coins/kadena/market_chart', params: { vs_currency: 'usd', days: 14 } }, /Missing parameter: interval/],
    [{ endpoint: 'coins/kadena/market_chart', params: { ...CHART, precision: '2' } }, /^Unsupported parameter$/],
    [{ endpoint: R, params: { vs_currency: 'usd', from: String(TODAY - DAY + 1), to: String(TODAY + 1) } }, /UTC midnight/],
    [{ endpoint: R, params: { vs_currency: 'usd', from: String(TODAY - DAY), to: String(TODAY + 1) } }, /one day after/],
    [{ endpoint: R, params: { vs_currency: 'usd', from: String(TODAY - 7 * DAY), to: String(TODAY) } }, /one day after/],
    [{ endpoint: R, params: range(1_546_300_800 - DAY) }, /from out of range/],
    [{ endpoint: R, params: range(TODAY + DAY) }, /from out of range/],
    [{ endpoint: R, params: { vs_currency: 'usd', from: '1.5e9', to: String(TODAY) } }, /Invalid from/],
    [{ params: {} }, /Missing endpoint/],
    [{ endpoint: 'coins/kadena', params: 'x=1' }, /params must be an object/],
  ]
  for (const [body, msg] of bad) {
    assert.throws(() => validateRequest(body, T0), (err: unknown) => err instanceof ProxyError && err.statusCode === 400 && msg.test(err.message), JSON.stringify(body))
  }
  // L3: the client's parameter name is never echoed.
  assert.throws(() => validateRequest({ endpoint: 'coins/kadena', params: { '<b>x</b>': 1 } }, T0), (e: unknown) => e instanceof Error && !e.message.includes('<b>'))

  assert.equal(validateRequest({ endpoint: 'coins/kadena', params: {} }, T0).key, 'coins/kadena')
  assert.equal(validateRequest({ endpoint: '/coins/kadena' }, T0).key, 'coins/kadena')
  // pages/index.vue sends days as a number; key order is normalized.
  assert.equal(
    validateRequest({ endpoint: 'coins/kadena/market_chart', params: { days: 14, interval: 'daily', vs_currency: 'usd' } }, T0).key,
    'coins/kadena/market_chart?vs_currency=usd&days=14&interval=daily',
  )
  for (const from of [TODAY, TODAY - DAY, 1_546_300_800]) {
    assert.equal(validateRequest({ endpoint: R, params: range(from) }, T0).key, `${R}?vs_currency=usd&from=${from}&to=${from + DAY}`)
  }
})

test('rejected_request_never_reaches_upstream', async () => {
  const h = harness(() => ({ body: coin() }))
  await assert.rejects(h.get('coins/bitcoin'), (e: unknown) => e instanceof ProxyError && e.statusCode === 400)
  assert.equal(h.calls.length, 0)
})

test('m1_coins_kadena_has_its_own_slot_never_evicted_by_charts', async () => {
  const h = harness((url) => (url.includes('market_chart') ? { body: chart() } : { body: coin() }), 3)
  await h.get('coins/kadena')
  for (let d = 1; d <= 10; d++) await h.get('coins/kadena/market_chart/range', range(TODAY - d * DAY))
  assert.equal(h.proxy.size(), 3, 'charts are capped')
  assert.equal((await h.get('coins/kadena')).source, 'fresh')
  assert.equal(h.calls.filter((c) => c === `${CG}/coins/kadena`).length, 1)
})

test('m1_past_range_days_cache_for_24h_today_for_10_min', async () => {
  const h = harness(() => ({ body: chart() }))
  await h.get('coins/kadena/market_chart/range', range(TODAY - DAY))
  await h.get('coins/kadena/market_chart/range', range(TODAY))
  h.advance(CHART_TTL_MS)
  assert.equal((await h.get('coins/kadena/market_chart/range', range(TODAY))).source, 'stale', 'today is still moving')
  h.advance(PAST_DAY_TTL_MS - CHART_TTL_MS - 1)
  assert.equal((await h.get('coins/kadena/market_chart/range', range(TODAY - DAY))).source, 'fresh', 'a past day is good for 24 h')
})

// ---- cache, single-flight ----

test('cache_hit_within_ttl_then_stale_while_revalidate', async () => {
  const h = harness((url, n) => ({ body: coin(n) }))
  const a = await h.get('coins/kadena')
  assert.equal(a.source, 'miss')
  assert.deepEqual(strip(a.body), coin(1))
  assert.equal(h.calls[0], `${CG}/coins/kadena`)

  h.advance(COIN_TTL_MS - 1)
  assert.equal((await h.get('coins/kadena')).source, 'fresh')
  assert.equal(h.cgCalls(), 1)

  h.advance(1)
  const c = await h.get('coins/kadena')
  assert.equal(c.source, 'stale', 'answered from the copy at once')
  assert.deepEqual(strip(c.body), coin(1))
  await flush()
  assert.equal(h.cgCalls(), 2, 'one background refresh')
  const d = await h.get('coins/kadena')
  assert.equal(d.source, 'fresh')
  assert.deepEqual(strip(d.body), coin(2))
})

test('charts_cache_for_ten_minutes_and_key_by_params', async () => {
  const h = harness(() => ({ body: chart() }))
  await h.get('coins/kadena/market_chart', CHART)
  await h.get('coins/kadena/market_chart', { interval: 'daily', vs_currency: 'usd', days: '14' })
  assert.equal(h.cgCalls(), 1, 'same params in another order and type hit the cache')
  assert.equal(h.calls[0], `${CG}/coins/kadena/market_chart?vs_currency=usd&days=14&interval=daily`)
  h.advance(CHART_TTL_MS - 1)
  assert.equal((await h.get('coins/kadena/market_chart', CHART)).source, 'fresh')
  h.advance(1)
  assert.equal((await h.get('coins/kadena/market_chart', CHART)).source, 'stale')
})

test('single_flight_concurrent_misses_make_one_call', async () => {
  let release!: () => void
  const gate = new Promise<void>((r) => { release = r })
  const h = harness(async (url) => {
    if (!isCg(url)) return { body: ratesDoc() }
    await gate
    return { body: coin() }
  })
  const all = Promise.all(Array.from({ length: 10 }, () => h.get('coins/kadena')))
  await flush()
  release()
  const results = await all
  assert.equal(h.cgCalls(), 1)
  for (const r of results) assert.deepEqual(strip(r.body), coin())
})

test('single_flight_shares_failures_too', async () => {
  let release!: () => void
  const gate = new Promise<void>((r) => { release = r })
  const h = harness(async () => {
    await gate
    return { status: 500 }
  })
  const all = Promise.allSettled(Array.from({ length: 5 }, () => h.get('coins/kadena/market_chart', CHART)))
  await flush()
  release()
  const results = await all
  assert.equal(h.cgCalls(), 1)
  assert.ok(results.every((r) => r.status === 'rejected'))
})

test('size_cap_evicts_least_recently_used_chart', async () => {
  const h = harness(() => ({ body: chart() }), 3)
  const day = (n: number) => range(TODAY - n * DAY)
  await h.get('coins/kadena/market_chart/range', day(1))
  await h.get('coins/kadena/market_chart/range', day(2))
  await h.get('coins/kadena/market_chart/range', day(3))
  assert.equal((await h.get('coins/kadena/market_chart/range', day(1))).source, 'fresh') // 1 becomes most recently used
  await h.get('coins/kadena/market_chart/range', day(4)) // evicts 2
  assert.equal(h.proxy.size(), 3)
  assert.equal((await h.get('coins/kadena/market_chart/range', day(1))).source, 'fresh')
  assert.equal((await h.get('coins/kadena/market_chart/range', day(3))).source, 'fresh')
  assert.equal((await h.get('coins/kadena/market_chart/range', day(2))).source, 'miss')
  assert.equal(h.cgCalls(), 5)
})

test('default_size_cap_bounds_the_cache', async () => {
  const h = harness(() => ({ body: chart() }))
  for (let d = 1; d <= 250; d++) await h.get('coins/kadena/market_chart/range', range(TODAY - d * DAY))
  assert.equal(h.proxy.size(), 200)
})

// ---- H1: never wait on a slow upstream ----

// Resolves to 'late' if `p` has not settled after `ms` of real time (setImmediate is not faked).
function realDeadline<T>(p: Promise<T>, ms: number): Promise<T | 'late'> {
  const start = performance.now()
  return Promise.race([
    p,
    new Promise<'late'>((resolve) => {
      const poll = () => (performance.now() - start > ms ? resolve('late') : setImmediate(poll))
      poll()
    }),
  ])
}

test('h1_hanging_upstream_second_request_answers_in_under_50ms', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: T0 })
  let cgCalls = 0
  let hang = true
  const fetchImpl = (async (u: string, init: RequestInit) => {
    if (!String(u).startsWith(CG)) return new Response(JSON.stringify(ratesDoc()))
    cgCalls++
    if (!hang) return new Response(JSON.stringify(String(u).includes('market_chart') ? chart() : coin()))
    return new Promise((_, rej) => init.signal!.addEventListener('abort', () => rej(init.signal!.reason)))
  }) as unknown as typeof fetch
  const proxy = createCoinGeckoProxy({ baseUrl: CG, ratesUrl: RATES, fetchImpl, log: () => {} })
  const req = (endpoint: string, params = {}) => validateRequest({ endpoint, params }, Date.now())

  // Live price, no copy: the first request waits for the 3 s timeout, then gets the fallback.
  const first = proxy.get(req('coins/kadena'))
  await flush()
  t.mock.timers.tick(3_000) // the ruled CoinGecko timeout
  const r1 = await realDeadline(first, 500)
  assert.notEqual(r1, 'late', 'the first request is answered when the 3 s timeout fires')
  assert.equal((r1 as { source: string }).source, 'fallback')
  // The breaker is open: the second request does not wait at all.
  let start = performance.now()
  const second = await realDeadline(proxy.get(req('coins/kadena')), 50)
  assert.notEqual(second, 'late')
  assert.ok(performance.now() - start < 50)
  assert.equal((second as { source: string }).source, 'fallback')
  assert.equal(cgCalls, 1)

  // Chart with an expired copy and the upstream hanging again: answered from the copy at once.
  t.mock.timers.tick(30_000) // the breaker closes
  hang = false
  const chartReq = () => req('coins/kadena/market_chart', CHART)
  assert.equal((await proxy.get(chartReq())).source, 'miss')
  hang = true
  t.mock.timers.tick(CHART_TTL_MS)
  start = performance.now()
  const third = await realDeadline(proxy.get(chartReq()), 50)
  assert.notEqual(third, 'late')
  assert.ok(performance.now() - start < 50)
  assert.equal((third as { source: string }).source, 'stale')
  // The background refresh is single-flight and gives up after the timeout.
  await realDeadline(proxy.get(chartReq()), 50)
  assert.equal(cgCalls, 3)
  t.mock.timers.tick(UPSTREAM_TIMEOUT_MS)
  await flush()
})

test('h1_breaker_skips_upstream_30s_doubling_to_5min_and_resets_on_success', async () => {
  let fail = true
  const h = harness(() => (fail ? { status: 502 } : { body: chart() }))
  const get = () => h.get('coins/kadena/market_chart', CHART)
  // Returns whether this request reached upstream.
  const probe = async () => {
    const n = h.cgCalls()
    await get().catch(() => {})
    return h.cgCalls() > n
  }
  assert.deepEqual([1, 2, 3, 4, 5, 6].map(breakerDelay), [30_000, 60_000, 120_000, 240_000, BREAKER_MAX_MS, BREAKER_MAX_MS])
  assert.equal(await probe(), true) // failure 1
  for (const hold of [30_000, 60_000, 120_000, 240_000, 300_000, 300_000]) {
    h.advance(hold - 1)
    assert.equal(await probe(), false, `held at ${hold - 1} ms`)
    h.advance(1)
    assert.equal(await probe(), true, `retried at ${hold} ms`)
  }
  fail = false
  h.advance(BREAKER_MAX_MS)
  assert.equal((await get()).source, 'miss')
  // Success resets: the next failure holds for 30 s again.
  fail = true
  h.advance(CHART_STALE_MAX_MS)
  assert.equal(await probe(), true)
  h.advance(BREAKER_BASE_MS)
  assert.equal(await probe(), true)
})

test('h1_429_retry_after_longer_than_breaker_is_used_and_held_for_all_endpoints', async () => {
  let limited = true
  const h = harness((url) => {
    if (!isCg(url)) return new Error('rates down')
    return limited ? { status: 429, headers: { 'retry-after': '120' } } : { body: chart() }
  })
  await assert.rejects(h.get('coins/kadena/market_chart', CHART), (e: unknown) => unavailable(e) && (e as ProxyError).retryAfterSec === 120)
  h.advance(60_000)
  await assert.rejects(h.get('coins/kadena/market_chart/range', range(TODAY)), (e: unknown) => unavailable(e) && (e as ProxyError).retryAfterSec === 60)
  assert.equal(h.cgCalls(), 1, 'no upstream calls while rate limited')
  assert.equal(h.logs.filter((l) => l.includes('rate limited')).length, 1)
  limited = false
  h.advance(60_000)
  assert.equal((await h.get('coins/kadena/market_chart', CHART)).source, 'miss')
})

test('h1_client_errors_do_not_trip_the_breaker', async () => {
  const h = harness((url) => (url.includes('from=1600') ? { status: 401 } : { body: chart() }))
  const old = range(1_600_041_600)
  await assert.rejects(h.get('coins/kadena/market_chart/range', old), unavailable)
  assert.equal((await h.get('coins/kadena/market_chart/range', range(TODAY))).source, 'miss')
})

test('upstream_failures_log_once_per_period', async () => {
  const h = harness((url) => (isCg(url) ? { status: 500 } : { body: ratesDoc() }))
  for (let i = 0; i < 5; i++) {
    await h.get('coins/kadena').catch(() => {})
    h.advance(BREAKER_MAX_MS / 5)
  }
  const upstream = () => h.logs.filter((l) => l.includes('upstream request failed'))
  assert.ok(h.cgCalls() > 1)
  assert.equal(upstream().length, 1)
  h.advance(LOG_PERIOD_MS)
  await h.get('coins/kadena').catch(() => {})
  assert.equal(upstream().length, 2)
  assert.match(upstream()[1], /suppressed/)
})

test('parse_retry_after_formats_and_clamps', () => {
  assert.equal(parseRetryAfter('30', T0), 30_000)
  assert.equal(parseRetryAfter(null, T0), 60_000)
  assert.equal(parseRetryAfter('garbage', T0), 60_000)
  assert.equal(parseRetryAfter(new Date(T0 + 90_000).toUTCString(), T0), 90_000)
  assert.equal(parseRetryAfter('0', T0), 1000)
  assert.equal(parseRetryAfter('86400', T0), 15 * 60_000)
})

// ---- H2: how old a price may be ----

test('h2_live_price_copy_served_for_at_most_15_min_then_fallback_then_503', async () => {
  let cgUp = true
  let ratesUp = true
  const h = harness((url) => {
    if (isCg(url)) return cgUp ? { body: coin(0.006) } : { status: 500 }
    return ratesUp ? { body: ratesDoc() } : { status: 500 }
  })
  const fetched = await h.get('coins/kadena')
  assert.equal(fetched.body.source, 'miss')
  assert.equal(fetched.body.asOf, new Date(T0).toISOString())
  cgUp = false
  assert.equal(COIN_STALE_MAX_MS, 15 * 60_000)
  h.advance(15 * 60_000 - 1)
  const old = await h.get('coins/kadena')
  assert.equal(old.source, 'stale')
  assert.equal(old.body.asOf, new Date(T0).toISOString(), 'asOf tells the copy is ~15 min old')
  assert.equal(h.ratesCalls(), 0, 'a young copy beats the fallback')
  h.advance(1 + BREAKER_MAX_MS)
  const fb = await h.get('coins/kadena')
  assert.equal(fb.source, 'fallback', 'past 15 min the CoinGecko copy is not served')
  assert.equal(fb.body.source, 'fallback')
  assert.deepEqual(strip(fb.body), mapRatesToCoinGecko(ratesDoc()))
  ratesUp = false
  h.advance(RATES_TTL_MS + BREAKER_MAX_MS)
  await assert.rejects(h.get('coins/kadena'), unavailable)
})

test('h2_charts_may_be_stale_up_to_24h', async () => {
  let fail = false
  const h = harness(() => (fail ? { status: 502 } : { body: chart() }))
  await h.get('coins/kadena/market_chart', CHART)
  fail = true
  assert.equal(CHART_STALE_MAX_MS, 24 * 60 * 60_000)
  h.advance(CHART_STALE_MAX_MS - 1)
  const s = await h.get('coins/kadena/market_chart', CHART)
  assert.equal(s.source, 'stale')
  assert.equal(s.body.asOf, new Date(T0).toISOString())
  h.advance(1 + BREAKER_MAX_MS)
  await assert.rejects(h.get('coins/kadena/market_chart', CHART), unavailable)
  assert.equal(h.ratesCalls(), 0, 'charts never use the rates fallback')
})

test('h2_body_is_upstream_body_plus_asOf_and_source', async () => {
  const lastUpdated = new Date(T0 - 30_000).toISOString()
  const body = { ...coin(), last_updated: lastUpdated, description: { en: 'x' }, tickers: [{ a: 1 }] }
  const h = harness(() => ({ body }))
  const r = await h.get('coins/kadena')
  assert.deepEqual(r.body, { ...body, asOf: lastUpdated, source: 'miss' })
  assert.equal(r.asOf, lastUpdated)
  assert.equal((await h.get('coins/kadena')).body.source, 'fresh')
})

// ---- M2: only well-formed answers are cached ----

test('m2_malformed_200_is_a_failure_and_never_replaces_the_good_copy', async () => {
  assert.equal(isUsableBody('coins/kadena', coin()), true)
  for (const bad of [{}, { error: 'x' }, { market_data: { current_price: { usd: 0 } } }, { market_data: { current_price: { usd: '1' } } }, []]) {
    assert.equal(isUsableBody('coins/kadena', bad), false, JSON.stringify(bad))
  }
  assert.equal(isUsableBody('coins/kadena/market_chart', chart()), true)
  for (const bad of [{ prices: [] }, { prices: [[1, 0]] }, { prices: [[1, 1], [2, null]] }, { prices: [[1]] }, { error: 'x' }]) {
    assert.equal(isUsableBody('coins/kadena/market_chart', bad), false, JSON.stringify(bad))
  }

  let reply: Reply = { body: chart(0.007) }
  const h = harness(() => reply)
  await h.get('coins/kadena/market_chart', CHART)
  reply = { body: { status: { error_code: 1 } } }
  h.advance(CHART_TTL_MS)
  await h.get('coins/kadena/market_chart', CHART) // stale + background refresh gets the bad body
  await flush()
  h.advance(1)
  const s = await h.get('coins/kadena/market_chart', CHART)
  assert.equal(s.source, 'stale', 'the bad body was not cached as fresh')
  assert.deepEqual(strip(s.body), chart(0.007))

  const c = harness((url) => (isCg(url) ? { body: { error: 'x' } } : { body: ratesDoc() }))
  assert.equal((await c.get('coins/kadena')).source, 'fallback')
})

// ---- M3: the fallback must not be frozen ----

test('m3_fallback_price_unchanged_for_over_1h_is_frozen_and_not_served', async () => {
  let usd = 0.0055
  const h = harness((url) => (isCg(url) ? { status: 500 } : { body: ratesPrice(usd) }))
  assert.equal((await h.get('coins/kadena')).source, 'fallback')
  h.advance(RATES_FROZEN_AFTER_MS)
  assert.equal((await h.get('coins/kadena')).source, 'fallback', 'exactly 1 h is still fine')
  h.advance(1)
  await assert.rejects(h.get('coins/kadena'), unavailable)
  h.advance(RATES_TTL_MS)
  await assert.rejects(h.get('coins/kadena'), unavailable)
  assert.equal(h.logs.filter((l) => l.includes('frozen')).length, 1, 'logged once')
  usd = 0.0056
  h.advance(RATES_TTL_MS)
  const r = await h.get('coins/kadena')
  assert.equal(r.source, 'fallback')
  assert.equal((r.body.market_data as { current_price: { usd: number } }).current_price.usd, 0.0056)
})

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

test('fallback_rates_cached_60s_and_failures_held_30s', async () => {
  let ratesUp = false
  const h = harness((url) => (isCg(url) ? { status: 500 } : ratesUp ? { body: ratesDoc() } : { status: 500 }))
  await assert.rejects(h.get('coins/kadena'), unavailable)
  assert.equal(h.ratesCalls(), 1)
  ratesUp = true
  h.advance(RATES_FAILURE_HOLD_MS - 1)
  await assert.rejects(h.get('coins/kadena'), unavailable)
  assert.equal(h.ratesCalls(), 1, 'rates failure is held')
  h.advance(1)
  assert.equal((await h.get('coins/kadena')).source, 'fallback')
  assert.equal(h.ratesCalls(), 2)
  h.advance(RATES_TTL_MS - 1)
  await h.get('coins/kadena')
  assert.equal(h.ratesCalls(), 2, 'rates document cached for 60 s')
})

test('fallback_fetch_rules_and_size_cap', async () => {
  const seen: RequestInit[] = []
  const fetchImpl = (async (u: string, init: RequestInit) => {
    seen.push(init)
    if (String(u).startsWith(CG)) return new Response('', { status: 500 })
    // Valid JSON padded past the cap, so only the size limit can reject it.
    return new Response(JSON.stringify(ratesDoc()) + ' '.repeat(RATES_MAX_BYTES))
  }) as unknown as typeof fetch
  const proxy = createCoinGeckoProxy({ baseUrl: CG, ratesUrl: RATES, fetchImpl, log: () => {} })
  await assert.rejects(proxy.get(validateRequest({ endpoint: 'coins/kadena' }, Date.now())), unavailable)
  const ratesInit = seen.find((s) => s.redirect === 'error')
  assert.equal(seen.length, 2)
  assert.ok(ratesInit, 'rates fetched with redirect: error')
  assert.ok(ratesInit!.signal instanceof AbortSignal)
})

test('fallback_rejects_document_without_kadena', async () => {
  const h = harness((url) => (isCg(url) ? { status: 500 } : { body: { fiat: [], crypto: [{ id: 'bitcoin', rates: { usd: 1 } }] } }))
  await assert.rejects(h.get('coins/kadena'), unavailable)
})
