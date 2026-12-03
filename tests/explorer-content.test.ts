import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  EMPTY_CONTENT,
  parseFeed,
  selectContent,
} from '../server/utils/explorer-content.ts'

const NOW = new Date('2026-12-03T12:00:00.000Z')

const campaign = (over: Record<string, unknown> = {}) => ({
  id: 'c1',
  placement: 'hero',
  coins: [],
  title: 'Campaign',
  description: 'Description',
  imageUrl: 'https://example.com/img.png',
  targetUrl: 'https://example.com/go',
  ...over,
})

const article = (over: Record<string, unknown> = {}) => ({
  id: 'a1',
  source: 'zelcore',
  title: 'Article',
  url: 'https://example.com/post',
  thumbnailUrl: 'https://example.com/t.png',
  publishedAt: '2026-12-01T00:00:00.000Z',
  pinned: false,
  ...over,
})

const feed = (campaigns: unknown[] = [], articles: unknown[] = [], over: Record<string, unknown> = {}) =>
  JSON.stringify({ version: 1, generatedAt: NOW.toISOString(), campaigns, articles, ...over })

const parse = (campaigns: unknown[] = [], articles: unknown[] = [], slug = 'kda') =>
  parseFeed(feed(campaigns, articles), slug, NOW)

test('accepts_valid_feed', () => {
  const snap = parse(
    [campaign({ id: 'c1' }), campaign({ id: 'c2', placement: 'sidebar' })],
    [1, 2, 3, 4].map((n) => article({ id: `a${n}` })),
  )
  assert.ok(snap)
  assert.equal(snap.campaigns.length, 2)
  assert.equal(snap.articles.length, 4)
  assert.equal(snap.fetchedAt, NOW.toISOString())
})

test('rejects_bad_top_level', () => {
  assert.equal(parseFeed('{', 'kda', NOW), null)
  assert.equal(parseFeed(feed([], [], { version: 2 }), 'kda', NOW), null)
  assert.equal(parseFeed('[]', 'kda', NOW), null)
  assert.equal(parseFeed(feed([], [], { campaigns: 'x' }), 'kda', NOW), null)
  const big = feed([], [], { pad: 'x'.repeat(65536) })
  assert.ok(big.length > 65536)
  assert.equal(parseFeed(big, 'kda', NOW), null)
})

test('drops_bad_items_keeps_good', () => {
  const snap = parse(
    [
      campaign({ id: 'good' }),
      campaign({ id: 'http-image', imageUrl: 'http://example.com/i.png' }),
      campaign({ id: 'creds', targetUrl: 'https://user:pw@example.com/x' }),
      campaign({ id: 'no-title', title: '' }),
      campaign({ id: 'bad-placement', placement: 'footer' }),
      campaign({ id: 'bad-date', startsAt: 'not-a-date' }),
    ],
    [
      article({ id: 'good' }),
      article({ id: 'js', url: 'javascript:x' }),
      article({ id: 'no-title', title: undefined }),
      article({ id: 'bad-source', source: 'other' }),
      article({ id: 'bad-thumb', thumbnailUrl: 'http://example.com/t.png' }),
      article({ id: 'bad-date', publishedAt: 'yesterday' }),
    ],
  )
  assert.ok(snap)
  assert.deepEqual(snap.campaigns.map((c) => c.id), ['good'])
  assert.deepEqual(snap.articles.map((a) => a.id), ['good'])
})

test('caps_counts', () => {
  const snap = parse(
    Array.from({ length: 10 }, (_, i) => campaign({ id: `c${i}` })),
    Array.from({ length: 9 }, (_, i) => article({ id: `a${i}` })),
  )
  assert.ok(snap)
  assert.equal(snap.campaigns.length, 8)
  assert.equal(snap.articles.length, 6)
})

test('drops_campaign_for_other_coin', () => {
  const snap = parse([
    campaign({ id: 'btc', coins: ['btc'] }),
    campaign({ id: 'all', coins: [] }),
    campaign({ id: 'kda', coins: ['BTC', 'KDA'] }),
  ])
  assert.ok(snap)
  assert.deepEqual(snap.campaigns.map((c) => c.id), ['all', 'kda'])
})

test('article_order_pinned_then_newest', () => {
  const snap = parse([], [
    article({ id: 'old', publishedAt: '2026-11-01T00:00:00.000Z' }),
    article({ id: 'undated', publishedAt: undefined }),
    article({ id: 'new', publishedAt: '2026-12-02T00:00:00.000Z' }),
    article({ id: 'pinned-old', pinned: true, publishedAt: '2026-10-01T00:00:00.000Z' }),
    article({ id: 'pinned-new', pinned: true, publishedAt: '2026-11-15T00:00:00.000Z' }),
    article({ id: 'tie-a', publishedAt: '2026-11-01T00:00:00.000Z' }),
  ])
  const out = selectContent(snap, NOW)
  assert.deepEqual(out.articles.map((a) => a.id), ['pinned-new', 'pinned-old', 'new'])
  // Equal dates keep feed order; undated articles come last.
  const tie = selectContent(
    parse([], [
      article({ id: 'x', publishedAt: '2026-11-01T00:00:00.000Z' }),
      article({ id: 'y', publishedAt: '2026-11-01T00:00:00.000Z' }),
      article({ id: 'z', publishedAt: undefined }),
    ]),
    NOW,
  )
  assert.deepEqual(tie.articles.map((a) => a.id), ['x', 'y', 'z'])
})

test('banner_choice_home_and_page', () => {
  const both = selectContent(
    parse([campaign({ id: 's', placement: 'sidebar' }), campaign({ id: 'h', placement: 'hero' })]),
    NOW,
  )
  assert.equal(both.homeBanner?.id, 'h')
  assert.equal(both.pageBanner?.id, 's')
  const sidebarOnly = selectContent(parse([campaign({ id: 's', placement: 'sidebar' })]), NOW)
  assert.equal(sidebarOnly.homeBanner?.id, 's')
  assert.equal(sidebarOnly.pageBanner?.id, 's')
  const heroOnly = selectContent(parse([campaign({ id: 'h', placement: 'hero' })]), NOW)
  assert.equal(heroOnly.homeBanner?.id, 'h')
  assert.equal(heroOnly.pageBanner?.id, 'h')
})

test('campaign_window_checked_at_read_time', () => {
  const minute = 60_000
  const snap = parse([
    campaign({ id: 'ended', endsAt: new Date(NOW.getTime() - minute).toISOString() }),
  ])
  assert.equal(selectContent(snap, NOW).homeBanner, null)
  const future = parse([
    campaign({ id: 'future', startsAt: new Date(NOW.getTime() + minute).toISOString() }),
  ])
  assert.equal(selectContent(future, NOW).homeBanner, null)
  assert.equal(selectContent(future, new Date(NOW.getTime() + 2 * minute)).homeBanner?.id, 'future')
  // An inactive hero falls back to an active sidebar.
  const mixed = parse([
    campaign({ id: 'h', endsAt: new Date(NOW.getTime() - minute).toISOString() }),
    campaign({ id: 's', placement: 'sidebar' }),
  ])
  assert.equal(selectContent(mixed, NOW).homeBanner?.id, 's')
})

test('stale_after_24h', () => {
  const snap = parse([campaign()], [article()])
  assert.ok(snap)
  const hour = 3_600_000
  const stale = new Date(NOW.getTime() + 24 * hour + 1000)
  assert.deepEqual(selectContent(snap, stale), EMPTY_CONTENT)
  const fresh = new Date(NOW.getTime() + 23 * hour)
  const out = selectContent(snap, fresh)
  assert.equal(out.homeBanner?.id, 'c1')
  assert.equal(out.articles.length, 1)
  assert.deepEqual(selectContent(null, NOW), EMPTY_CONTENT)
})

test('dates_must_be_rfc3339_with_zone', () => {
  for (const bad of ['1', 'March 7, 2026', '2026-03-07T10:00:00', '2026-03-07', '2026-03-07 10:00:00Z']) {
    const snap = parse([campaign({ startsAt: bad })], [article({ publishedAt: bad })])
    assert.equal(snap!.campaigns.length, 0, `campaign startsAt ${bad}`)
    assert.equal(snap!.articles.length, 0, `article publishedAt ${bad}`)
    assert.equal(parse([campaign({ endsAt: bad })])!.campaigns.length, 0, `campaign endsAt ${bad}`)
  }
  for (const good of ['2026-03-07T10:00:00Z', '2026-03-07T10:00:00+02:00', '2026-03-07T10:00:00.123-05:30']) {
    const snap = parse([campaign({ startsAt: good, endsAt: '2027-01-01T00:00:00Z' })], [article({ publishedAt: good })])
    assert.equal(snap!.campaigns.length, 1, good)
    assert.equal(snap!.articles.length, 1, good)
  }
})

test('body_cap_counts_bytes', () => {
  const base = feed([], [], { pad: '' }).length
  // 'é' is 2 bytes: under 65536 characters, over 65536 bytes.
  const multi = feed([], [], { pad: 'é'.repeat(Math.ceil((65536 - base) * 0.75)) })
  assert.ok(multi.length < 65536)
  assert.ok(new TextEncoder().encode(multi).length > 65536)
  assert.equal(parseFeed(multi, 'kda', NOW), null)
  // Exactly 65536 bytes is accepted.
  const exact = feed([], [], { pad: 'x'.repeat(65536 - base) })
  assert.equal(new TextEncoder().encode(exact).length, 65536)
  assert.ok(parseFeed(exact, 'kda', NOW))
})

test('text_caps_count_bytes', () => {
  // 300 x 'é' = 300 characters, 600 bytes, over the 480-byte campaign title cap.
  assert.equal(parse([campaign({ title: 'é'.repeat(300) })])!.campaigns.length, 0)
  assert.equal(parse([campaign({ title: 'é'.repeat(240) })])!.campaigns.length, 1)
})

test('unsafe_urls_are_dropped', () => {
  const bad = [
    '//example.com/x',
    'javascript:alert(1)',
    'https://user:pw@example.com/x',
    'https://user@example.com/x',
    'https://@example.com/x',
    'https://:@example.com/x',
    'http://example.com/x',
    'https:///x',
  ]
  for (const u of bad) {
    assert.equal(parse([campaign({ targetUrl: u })])!.campaigns.length, 0, `targetUrl ${u}`)
    assert.equal(parse([campaign({ imageUrl: u })])!.campaigns.length, 0, `imageUrl ${u}`)
    assert.equal(parse([], [article({ url: u })])!.articles.length, 0, `article url ${u}`)
    assert.equal(parse([], [article({ thumbnailUrl: u })])!.articles.length, 0, `thumbnail ${u}`)
  }
})

test('urls_are_normalised', () => {
  const snap = parse([campaign({ targetUrl: 'HTTPS://Example.com' })])
  assert.equal(snap!.campaigns[0].targetUrl, 'https://example.com/')
})

test('window_and_age_boundaries', () => {
  const edge = parse([campaign({ endsAt: NOW.toISOString() })])
  assert.equal(selectContent(edge, NOW).homeBanner, null)
  const snap = parse([campaign()])
  assert.equal(selectContent(snap, new Date(NOW.getTime() + 24 * 3_600_000)).homeBanner?.id, 'c1')
})
