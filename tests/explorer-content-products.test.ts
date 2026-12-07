import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  DEFAULT_PRODUCT_COLOR,
  EMPTY_CONTENT,
  contrastWithWhite,
  parseFeed,
  productAccent,
  productCtaFilled,
  productInitials,
  selectContent,
} from '../server/utils/explorer-content.ts'

const NOW = new Date('2026-12-03T12:00:00.000Z')

const product = (over: Record<string, unknown> = {}) => ({
  id: 'zelcore',
  name: 'Zelcore',
  tagline: 'Multi-asset wallet',
  targetUrl: 'https://example.com/zelcore',
  iconUrl: 'https://example.com/zelcore.png',
  color: '#1B63EF',
  ctaLabel: 'Get the wallet',
  ...over,
})

const parse = (products: unknown) =>
  parseFeed(JSON.stringify({ version: 1, campaigns: [], articles: [], products }), 'kda', NOW)

const products = (list: unknown) => parse(list)?.products

test('keeps valid products in feed order', () => {
  const list = products([product(), product({ id: 'ssp', name: 'SSP', color: '#F59E0B' })])
  assert.deepEqual(list?.map((p) => p.id), ['zelcore', 'ssp'])
  assert.deepEqual(list?.[0], product())
})

test('a feed without products has an empty list', () => {
  const snap = parseFeed(JSON.stringify({ version: 1 }), 'kda', NOW)
  assert.deepEqual(snap?.products, [])
  assert.deepEqual(selectContent(snap, NOW).products, [])
  assert.deepEqual(EMPTY_CONTENT.products, [])
})

test('products that is not an array rejects the feed', () => {
  assert.equal(parse({}), null)
  assert.equal(parse('x'), null)
})

test('more than six products keeps the first six and the rest of the feed', (t) => {
  const warn = t.mock.method(console, 'warn', () => {})
  const six = Array.from({ length: 6 }, (_, i) => product({ id: `p${i}` }))
  assert.equal(products(six)?.length, 6)
  assert.equal(warn.mock.callCount(), 0)
  const body = JSON.stringify({
    version: 1,
    campaigns: [{ id: 'c', placement: 'hero', title: 'T', description: 'D', imageUrl: 'https://example.com/i.png', targetUrl: 'https://example.com' }],
    articles: [{ id: 'a1', source: 'zelcore', title: 'Article', url: 'https://example.com/a' }],
    products: [...six, product({ id: 'p6' })],
  })
  const snap = parseFeed(body, 'kda', NOW)
  assert.deepEqual(snap?.products.map((p) => p.id), ['p0', 'p1', 'p2', 'p3', 'p4', 'p5'])
  assert.equal(snap?.articles.length, 1)
  assert.equal(snap?.campaigns.length, 1)
  assert.equal(warn.mock.callCount(), 1)
  // Nameless and invalid entries take no slot.
  const mixed = products([product({ id: 'x', name: '' }), product({ id: 'bad!' }), ...six, product({ id: 'p6' })])
  assert.deepEqual(mixed?.map((p) => p.id), ['p0', 'p1', 'p2', 'p3', 'p4', 'p5'])
})

test('duplicate ids keep the first product', () => {
  const list = products([product({ id: 'a', name: 'First' }), product({ id: 'b' }), product({ id: 'a', name: 'Second' })])
  assert.deepEqual(list?.map((p) => [p.id, p.name]), [['a', 'First'], ['b', 'Zelcore']])
})

test('a product without a name is skipped and takes no slot', () => {
  for (const name of [undefined, null, '', '   ']) {
    const list = products([product({ id: 'a', name }), product({ id: 'b' })])
    assert.deepEqual(list?.map((p) => p.id), ['b'])
  }
})

test('id must match ^[a-z0-9-]{1,64}$', () => {
  for (const id of ['', 'Zelcore', 'a_b', 'a b', 'x'.repeat(65), 7, undefined]) {
    assert.deepEqual(products([product({ id })]), [], String(id))
  }
  assert.equal(products([product({ id: 'cumulus-vpn-2' })])?.length, 1)
  assert.equal(products([product({ id: 'x'.repeat(64) })])?.length, 1)
})

test('length limits count characters: name 40, tagline 120, ctaLabel 24', () => {
  assert.equal(products([product({ name: 'n'.repeat(40) })])?.length, 1)
  assert.equal(products([product({ name: 'é'.repeat(40) })])?.length, 1)
  assert.deepEqual(products([product({ name: 'n'.repeat(41) })]), [])
  assert.equal(products([product({ tagline: 't'.repeat(120) })])?.length, 1)
  assert.deepEqual(products([product({ tagline: 't'.repeat(121) })]), [])
  assert.equal(products([product({ ctaLabel: 'c'.repeat(24) })])?.length, 1)
  assert.deepEqual(products([product({ ctaLabel: 'c'.repeat(25) })]), [])
  assert.deepEqual(products([product({ tagline: 5 })]), [])
})

test('tagline is optional and ctaLabel defaults to "Learn more"', () => {
  const [p] = products([product({ tagline: undefined, ctaLabel: undefined })]) ?? []
  assert.equal(p.tagline, '')
  assert.equal(p.ctaLabel, 'Learn more')
  assert.equal(products([product({ ctaLabel: '  ' })])?.[0].ctaLabel, 'Learn more')
})

test('target and icon URLs must be plain https', () => {
  for (const targetUrl of ['http://example.com', 'javascript:alert(1)', 'https://u:p@example.com', '', undefined]) {
    assert.deepEqual(products([product({ targetUrl })]), [], String(targetUrl))
  }
  // An invalid icon drops only the icon: the product stays and the tile shows initials.
  for (const iconUrl of ['http://example.com/i.png', 'data:image/png;base64,AA', 'https://u:p@example.com/i.png']) {
    const list = products([product({ iconUrl })])
    assert.equal(list?.length, 1, iconUrl)
    assert.equal(list?.[0].iconUrl, undefined, iconUrl)
  }
  for (const iconUrl of [undefined, null, '']) {
    const [p] = products([product({ iconUrl })]) ?? []
    assert.equal(p.iconUrl, undefined)
  }
})

test('an invalid color is dropped and the product stays', () => {
  for (const color of ['#FFF', 'red', '#1B63EFAA', 'url(x)', '#1B63EF;background:red', 12, null, undefined]) {
    const list = products([product({ color })])
    assert.equal(list?.length, 1, String(color))
    assert.equal('color' in (list?.[0] ?? {}), false, String(color))
  }
  assert.equal(products([product({ color: '#abcdef' })])?.[0].color, '#abcdef')
})

test('an invalid product is dropped, the rest of the feed is kept', () => {
  const snap = parse([product({ id: 'BAD' }), product({ id: 'ok' })])
  assert.deepEqual(snap?.products.map((p) => p.id), ['ok'])
})

test('selectContent passes products through and hides them when stale', () => {
  const snap = parse([product()])
  assert.equal(selectContent(snap, NOW).products.length, 1)
  const late = new Date(NOW.getTime() + 25 * 60 * 60 * 1000)
  assert.deepEqual(selectContent(snap, late).products, [])
})

test('accent falls back to Flux Blue Wave', () => {
  assert.equal(DEFAULT_PRODUCT_COLOR, '#2B61D1')
  assert.equal(productAccent({ color: '#1B63EF' }), '#1B63EF')
  assert.equal(productAccent({}), '#2B61D1')
  assert.equal(productAccent({ color: 'red;x:y' }), '#2B61D1')
})

test('contrast with white matches the WCAG figures of the reference', () => {
  const r = (hex: string) => Math.round(contrastWithWhite(hex) * 100) / 100
  assert.equal(r('#1B63EF'), 5.15)
  assert.equal(r('#2B61D1'), 5.63)
  assert.equal(r('#F59E0B'), 2.15)
  assert.equal(r('#0FB9AE'), 2.45)
  assert.equal(r('#36C9A5'), 2.09)
  assert.equal(r('#FFFFFF'), 1)
  assert.equal(r('#000000'), 21)
})

test('CTA is filled only at 4.5:1 or more', () => {
  assert.equal(productCtaFilled({ color: '#1B63EF' }), true)
  assert.equal(productCtaFilled({}), true)
  assert.equal(productCtaFilled({ color: '#F59E0B' }), false)
  assert.equal(productCtaFilled({ color: '#0FB9AE' }), false)
  // #767676 is the lightest grey that reaches 4.5:1 on white; #777777 does not.
  assert.equal(productCtaFilled({ color: '#767676' }), true)
  assert.equal(productCtaFilled({ color: '#777777' }), false)
})

test('initials are the first letter, upper-cased', () => {
  assert.equal(productInitials('flux games'), 'F')
  assert.equal(productInitials('  ssp'), 'S')
  assert.equal(productInitials('éclair'), 'É')
  assert.equal(productInitials(''), '')
})
