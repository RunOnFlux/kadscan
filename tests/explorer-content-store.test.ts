import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, readdir, writeFile, rm, mkdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { EMPTY_CONTENT } from '../server/utils/explorer-content.ts'
import { createExplorerContentStore, readExplorerContentConfig } from '../server/utils/explorer-content-store.ts'

const NOW = new Date('2026-12-03T12:00:00.000Z')
const URL_OK = 'https://example.com/feed?coin=kda'

const feed = (title = 'Campaign') => JSON.stringify({
  version: 1,
  campaigns: [{
    id: 'c1',
    placement: 'hero',
    coins: [],
    title,
    description: 'Description',
    imageUrl: 'https://example.com/img.png',
    targetUrl: 'https://example.com/go',
  }],
  articles: [{
    id: 'a1',
    source: 'zelcore',
    title: 'Article',
    url: 'https://example.com/post',
    publishedAt: '2026-12-01T00:00:00.000Z',
    pinned: false,
  }],
})

const okFetch = (body: string): typeof fetch => (async () => new Response(body, { status: 200 })) as typeof fetch
const failFetch: typeof fetch = (async () => { throw new Error('network down') }) as typeof fetch

const silence = (t: { mock: { method: (o: object, k: string, impl?: () => void) => { mock: { calls: unknown[] } } } }) => ({
  warn: t.mock.method(console, 'warn', () => {}),
  info: t.mock.method(console, 'info', () => {}),
})

test('invalid_config_disables_feature', (t) => {
  const { warn } = silence(t as never)
  assert.equal(readExplorerContentConfig({}), null)
  assert.equal(readExplorerContentConfig({ HOSTED_BY_FLUX: 'TRUE', EXPLORER_CONTENT_URL: URL_OK }), null)
  assert.equal(readExplorerContentConfig({ HOSTED_BY_FLUX: 'true' }), null)
  assert.equal(readExplorerContentConfig({ HOSTED_BY_FLUX: 'true', EXPLORER_CONTENT_URL: 'http://example.com/feed?coin=kda' }), null)
  assert.equal(readExplorerContentConfig({ HOSTED_BY_FLUX: 'true', EXPLORER_CONTENT_URL: 'https://example.com/feed' }), null)
  assert.equal(readExplorerContentConfig({ HOSTED_BY_FLUX: 'true', EXPLORER_CONTENT_URL: 'https://example.com/feed?coin=KDA' }), null)
  assert.equal(readExplorerContentConfig({ HOSTED_BY_FLUX: 'true', EXPLORER_CONTENT_URL: 'https://example.com/feed?coin=a/b' }), null)
  assert.equal(readExplorerContentConfig({ HOSTED_BY_FLUX: 'true', EXPLORER_CONTENT_URL: `https://example.com/feed?coin=${'a'.repeat(41)}` }), null)
  assert.equal(readExplorerContentConfig({ HOSTED_BY_FLUX: 'true', EXPLORER_CONTENT_URL: 'https://user:pw@example.com/feed?coin=kda' }), null)
  assert.equal(readExplorerContentConfig({ HOSTED_BY_FLUX: 'true', EXPLORER_CONTENT_URL: 'not a url' }), null)
  // Off without the flag: nothing is logged. Misconfigured with the flag on: logged, never the URL itself.
  assert.ok(warn.mock.calls.length >= 1)
  for (const call of warn.mock.calls as { arguments: unknown[] }[]) {
    assert.match(String(call.arguments[0]), /^\[explorer-content\]/)
    assert.ok(!call.arguments.join(' ').includes('pw@'))
  }
})

test('valid_config_is_returned', () => {
  assert.deepEqual(
    readExplorerContentConfig({ HOSTED_BY_FLUX: 'true', EXPLORER_CONTENT_URL: URL_OK, EXPLORER_CONTENT_CACHE: '/x/cache.json' }),
    { url: URL_OK, slug: 'kda', cachePath: '/x/cache.json' },
  )
  assert.deepEqual(
    readExplorerContentConfig({ HOSTED_BY_FLUX: 'true', EXPLORER_CONTENT_URL: URL_OK, EXPLORER_CONTENT_CACHE: '' }),
    { url: URL_OK, slug: 'kda', cachePath: undefined },
  )
})

test('refresh_keeps_last_good_on_failure', async (t) => {
  silence(t as never)
  let fail = false
  const fetchImpl = (async () => {
    if (fail) throw new Error('boom')
    return new Response(feed('First'), { status: 200 })
  }) as typeof fetch
  const store = createExplorerContentStore({ url: URL_OK, slug: 'kda', fetchImpl, now: () => NOW })
  await store.refresh()
  assert.equal(store.current().homeBanner?.title, 'First')
  fail = true
  await store.refresh()
  assert.equal(store.current().homeBanner?.title, 'First')
})

test('invalid_body_and_bad_status_keep_last_good', async (t) => {
  silence(t as never)
  let next: () => Response = () => new Response(feed('First'), { status: 200 })
  const store = createExplorerContentStore({ url: URL_OK, slug: 'kda', fetchImpl: (async () => next()) as typeof fetch, now: () => NOW })
  await store.refresh()
  next = () => new Response(feed('Second'), { status: 500 })
  await store.refresh()
  next = () => new Response('{"version":2}', { status: 200 })
  await store.refresh()
  next = () => new Response('x'.repeat(65537), { status: 200 })
  await store.refresh()
  assert.equal(store.current().homeBanner?.title, 'First')
})

test('oversize_body_is_aborted_while_streaming', async (t) => {
  silence(t as never)
  let pulled = 0
  const stream = new ReadableStream({
    pull(controller) {
      pulled += 1
      controller.enqueue(new Uint8Array(16384))
      if (pulled > 100) controller.close()
    },
  })
  const store = createExplorerContentStore({ url: URL_OK, slug: 'kda', fetchImpl: (async () => new Response(stream, { status: 200 })) as typeof fetch, now: () => NOW })
  await store.refresh()
  assert.ok(pulled < 20, `read ${pulled} chunks`)
  assert.deepEqual(store.current(), EMPTY_CONTENT)
})

test('fetch_failure_without_cache_serves_empty', async (t) => {
  silence(t as never)
  const store = createExplorerContentStore({ url: URL_OK, slug: 'kda', fetchImpl: failFetch, now: () => NOW })
  await store.refresh()
  assert.deepEqual(store.current(), EMPTY_CONTENT)
})

test('failure_is_logged_once_per_state_change', async (t) => {
  const { warn, info } = silence(t as never)
  let fail = true
  const fetchImpl = (async () => {
    if (fail) throw new Error('boom')
    return new Response(feed(), { status: 200 })
  }) as typeof fetch
  const store = createExplorerContentStore({ url: URL_OK, slug: 'kda', fetchImpl, now: () => NOW })
  await store.refresh()
  await store.refresh()
  await store.refresh()
  assert.equal(warn.mock.calls.length, 1)
  fail = false
  await store.refresh()
  await store.refresh()
  assert.equal(info.mock.calls.length, 1)
  assert.equal(warn.mock.calls.length, 1)
})

test('stale_snapshot_is_hidden_at_read_time', async (t) => {
  silence(t as never)
  let clock = NOW
  const store = createExplorerContentStore({ url: URL_OK, slug: 'kda', fetchImpl: okFetch(feed()), now: () => clock })
  await store.refresh()
  assert.ok(store.current().homeBanner)
  clock = new Date(NOW.getTime() + 24 * 60 * 60 * 1000 + 1000)
  assert.deepEqual(store.current(), EMPTY_CONTENT)
})

test('fetch_options', async (t) => {
  silence(t as never)
  let seen: { input: unknown; init?: RequestInit } | undefined
  const fetchImpl = (async (input: unknown, init?: RequestInit) => {
    seen = { input, init }
    return new Response(feed(), { status: 200 })
  }) as typeof fetch
  const store = createExplorerContentStore({ url: URL_OK, slug: 'kda', fetchImpl, now: () => NOW })
  await store.refresh()
  assert.equal(String(seen?.input), URL_OK)
  assert.equal(seen?.init?.redirect, 'error')
  assert.ok(seen?.init?.signal instanceof AbortSignal)
  assert.equal(new Headers(seen?.init?.headers).get('accept'), 'application/json')
})

test('cache_round_trip', async (t) => {
  silence(t as never)
  const dir = await mkdtemp(join(tmpdir(), 'explorer-content-test-'))
  try {
    const cachePath = join(dir, 'cache.json')
    const first = createExplorerContentStore({ url: URL_OK, slug: 'kda', cachePath, fetchImpl: okFetch(feed('Cached')), now: () => NOW })
    await first.refresh()
    const saved = JSON.parse(await readFile(cachePath, 'utf8'))
    assert.equal(saved.fetchedAt, NOW.toISOString())
    assert.equal(saved.body, feed('Cached'))
    assert.equal(saved.endpoint, URL_OK)
    assert.deepEqual(await readdir(dir), ['cache.json'], 'no temp file left behind')

    const second = createExplorerContentStore({ url: URL_OK, slug: 'kda', cachePath, fetchImpl: failFetch, now: () => NOW })
    await second.loadCache()
    assert.deepEqual(second.current(), first.current())
    assert.equal(second.current().homeBanner?.title, 'Cached')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('repeated_cache_writes_succeed_and_replace_the_file', async (t) => {
  const warn = t.mock.method(console, 'warn', () => {})
  const dir = await mkdtemp(join(tmpdir(), 'explorer-content-test-'))
  try {
    const cachePath = join(dir, 'cache.json')
    let title = 'First'
    const store = createExplorerContentStore({ url: URL_OK, slug: 'kda', cachePath, fetchImpl: async () => new Response(feed(title), { status: 200 }), now: () => NOW })
    await store.refresh()
    title = 'Second'
    await store.refresh()
    title = 'Third'
    await store.refresh()
    const saved = JSON.parse(await readFile(cachePath, 'utf8'))
    assert.match(saved.body, /Third/)
    assert.deepEqual(await readdir(dir), ['cache.json'], 'no temp file left behind')
    assert.equal(warn.mock.calls.length, 0, 'no write warnings')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('cache_restores_fetched_at_so_stale_rule_applies', async (t) => {
  silence(t as never)
  const dir = await mkdtemp(join(tmpdir(), 'explorer-content-test-'))
  try {
    const cachePath = join(dir, 'cache.json')
    const old = new Date(NOW.getTime() - 25 * 60 * 60 * 1000).toISOString()
    await writeFile(cachePath, JSON.stringify({ fetchedAt: old, body: feed() }))
    const store = createExplorerContentStore({ url: URL_OK, slug: 'kda', cachePath, fetchImpl: failFetch, now: () => NOW })
    await store.loadCache()
    assert.deepEqual(store.current(), EMPTY_CONTENT)

    const recent = new Date(NOW.getTime() - 60 * 60 * 1000).toISOString()
    await writeFile(cachePath, JSON.stringify({ fetchedAt: recent, body: feed() }))
    await store.loadCache()
    assert.ok(store.current().homeBanner)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('cache_body_is_revalidated_on_load', async (t) => {
  silence(t as never)
  const dir = await mkdtemp(join(tmpdir(), 'explorer-content-test-'))
  try {
    const cachePath = join(dir, 'cache.json')
    const bad = JSON.stringify({ version: 1, campaigns: [{ id: 'c', placement: 'hero', coins: [], title: 't', description: 'd', imageUrl: 'http://example.com/i.png', targetUrl: 'https://example.com/g' }], articles: [] })
    await writeFile(cachePath, JSON.stringify({ fetchedAt: NOW.toISOString(), body: bad }))
    const store = createExplorerContentStore({ url: URL_OK, slug: 'kda', cachePath, fetchImpl: failFetch, now: () => NOW })
    await store.loadCache()
    assert.equal(store.current().homeBanner, null)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('corrupt_or_missing_cache_starts_empty_and_logs_once', async (t) => {
  const { warn, info } = silence(t as never)
  const dir = await mkdtemp(join(tmpdir(), 'explorer-content-test-'))
  try {
    const missing = createExplorerContentStore({ url: URL_OK, slug: 'kda', cachePath: join(dir, 'nope.json'), fetchImpl: failFetch, now: () => NOW })
    await missing.loadCache()
    assert.deepEqual(missing.current(), EMPTY_CONTENT)
    assert.equal(info.mock.calls.length, 1)
    assert.equal(warn.mock.calls.length, 0)

    for (const content of ['not json', '{"fetchedAt":"yesterday","body":"{}"}', '{"fetchedAt":"2026-12-03T12:00:00.000Z","body":5}', '[]']) {
      const cachePath = join(dir, 'bad.json')
      await writeFile(cachePath, content)
      const store = createExplorerContentStore({ url: URL_OK, slug: 'kda', cachePath, fetchImpl: failFetch, now: () => NOW })
      await store.loadCache()
      assert.deepEqual(store.current(), EMPTY_CONTENT)
    }
    // A missing file logs once at info level; each corrupt file warns once.
    assert.equal(warn.mock.calls.length, 4)
    assert.equal(info.mock.calls.length, 1)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('cache_write_failure_keeps_fresh_content', async (t) => {
  const { warn, info } = silence(t as never)
  const dir = await mkdtemp(join(tmpdir(), 'explorer-content-test-'))
  try {
    // The cache's parent is a regular file, so the write fails with ENOTDIR. Nothing may create directories.
    const blocker = join(dir, 'blocker')
    await writeFile(blocker, 'x')
    const cachePath = join(blocker, 'c.json')
    const store = createExplorerContentStore({ url: URL_OK, slug: 'kda', cachePath, fetchImpl: okFetch(feed()), now: () => NOW })
    await store.refresh()
    await store.refresh()
    assert.ok(store.current().homeBanner, 'fresh content is still served')
    const writeWarnings = warn.mock.calls.filter((c) => /cannot write cache/.test(String((c as { arguments: unknown[] }).arguments[0])))
    assert.equal(writeWarnings.length, 1, 'logged once, not per poll')
    assert.deepEqual(await readdir(dir), ['blocker'], 'no temp file left behind')

    // A missing parent directory is also a failed write and is not created.
    const missingDir = join(dir, 'missing')
    const second = createExplorerContentStore({ url: URL_OK, slug: 'kda', cachePath: join(missingDir, 'c.json'), fetchImpl: okFetch(feed()), now: () => NOW })
    await second.refresh()
    assert.ok(second.current().homeBanner)
    assert.deepEqual((await readdir(dir)).sort(), ['blocker'])

    // Once the directory exists, the write recovers and says so.
    await mkdir(missingDir)
    await second.refresh()
    assert.deepEqual(await readdir(missingDir), ['c.json'])
    assert.ok(info.mock.calls.some((c) => /cache writes recovered/.test(String((c as { arguments: unknown[] }).arguments[0]))))
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('cache_for_another_endpoint_is_dropped', async (t) => {
  silence(t as never)
  const dir = await mkdtemp(join(tmpdir(), 'explorer-content-test-'))
  try {
    const cachePath = join(dir, 'cache.json')
    const writer = createExplorerContentStore({ url: 'https://example.com/other?coin=kda', slug: 'kda', cachePath, fetchImpl: okFetch(feed()), now: () => NOW })
    await writer.refresh()
    const reader = createExplorerContentStore({ url: URL_OK, slug: 'kda', cachePath, fetchImpl: failFetch, now: () => NOW })
    await reader.loadCache()
    assert.deepEqual(reader.current(), EMPTY_CONTENT)
    const same = createExplorerContentStore({ url: 'https://example.com/other?coin=kda', slug: 'kda', cachePath, fetchImpl: failFetch, now: () => NOW })
    await same.loadCache()
    assert.ok(same.current().homeBanner)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('cache_path_that_is_not_a_regular_file_is_rejected', async (t) => {
  silence(t as never)
  const dir = await mkdtemp(join(tmpdir(), 'explorer-content-test-'))
  try {
    const store = createExplorerContentStore({ url: URL_OK, slug: 'kda', cachePath: dir, fetchImpl: failFetch, now: () => NOW })
    await store.loadCache()
    assert.deepEqual(store.current(), EMPTY_CONTENT)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
