// Pure validation and selection for the Hosted-by-Flux explorer content feed.
// No imports and no I/O, so it runs unchanged under `node --test`.
// The rules mirror the Blockbook reference implementation of the same feed.

export type Campaign = {
  id: string
  placement: 'hero' | 'sidebar'
  coins: string[]
  title: string
  description: string
  imageUrl: string
  targetUrl: string
  startsAt?: string
  endsAt?: string
}

export type Article = {
  id: string
  source: 'zelcore' | 'ssp'
  title: string
  url: string
  thumbnailUrl?: string
  publishedAt?: string
  pinned: boolean
}

// A Flux ecosystem product tile, shown under "Flux ecosystem products", never as an advertisement.
// color is a validated #RRGGBB or absent; ctaLabel already carries the default.
export type Product = {
  id: string
  name: string
  tagline: string
  targetUrl: string
  iconUrl?: string
  ctaLabel: string
  color?: string
}

export type Snapshot = {
  fetchedAt: string
  campaigns: Campaign[]
  articles: Article[]
  products: Product[]
}

export type ExplorerContent = {
  homeBanner: Campaign | null
  pageBanner: Campaign | null
  articles: Article[]
  products: Product[]
}

export const MAX_BODY_BYTES = 65536
export const MAX_CAMPAIGNS = 8
export const MAX_ARTICLES = 6
export const VISIBLE_ARTICLES = 3
export const MAX_AGE_MS = 24 * 60 * 60 * 1000
// The feed may serve six products; with more, the first six valid ones are kept and the rest ignored.
export const MAX_PRODUCTS = 6
// Tiles that fit side by side on desktop; more make the strip scroll with the next one peeking in.
export const VISIBLE_PRODUCTS = 4
// Flux Blue Wave: the accent of a product without a color.
export const DEFAULT_PRODUCT_COLOR = '#2B61D1'
export const DEFAULT_PRODUCT_CTA = 'Learn more'
// WCAG AA ratio white CTA text needs on the product color for the CTA to be filled.
export const MIN_CTA_CONTRAST = 4.5

const MAX_URL_LENGTH = 2048
const MAX_CAMPAIGN_TITLE = 480
const MAX_CAMPAIGN_DESCRIPTION = 960
const MAX_ARTICLE_TITLE = 800
// Product limits are in characters (code points), as the dashboard counts them.
const MAX_PRODUCT_NAME = 40
const MAX_PRODUCT_TAGLINE = 120
const MAX_PRODUCT_CTA = 24
const PRODUCT_ID = /^[a-z0-9-]{1,64}$/
const HEX_COLOR = /^#[0-9a-fA-F]{6}$/

export const EMPTY_CONTENT: ExplorerContent = Object.freeze({
  homeBanner: null,
  pageBanner: null,
  articles: Object.freeze([]) as unknown as Article[],
  products: Object.freeze([]) as unknown as Product[],
}) as ExplorerContent

type Rec = Record<string, unknown>

const isRecord = (v: unknown): v is Rec => typeof v === 'object' && v !== null && !Array.isArray(v)

const encoder = new TextEncoder()
const byteLength = (s: string) => encoder.encode(s).length

// Returns the normalised URL, or null when it is not a plain https URL without credentials.
function safeUrl(v: unknown): string | null {
  if (typeof v !== 'string' || v.length === 0 || byteLength(v) > MAX_URL_LENGTH) return null
  // Strict shape before the WHATWG parser, which would otherwise repair input (strip whitespace,
  // turn https:///x into https://x/). A raw "@" in the authority also rejects an empty userinfo
  // (https://@host), which leaves username and password empty after parsing.
  if (/\s/.test(v) || !/^https:\/\/[^/\\?#]/i.test(v) || /^https:\/\/[^/?#]*@/i.test(v)) return null
  try {
    const u = new URL(v)
    if (u.protocol !== 'https:' || u.hostname === '' || u.username !== '' || u.password !== '') return null
    return u.href
  } catch {
    return null
  }
}

const text = (v: unknown, max: number): v is string => typeof v === 'string' && v.trim() !== '' && byteLength(v) <= max

// RFC 3339 date-time with a mandatory zone, as in the Go reference's time.RFC3339.
const RFC3339 = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:\d{2})$/

// Optional RFC 3339 date: absent is fine and yields undefined, present but malformed is invalid (null).
function optionalDate(v: unknown): string | undefined | null {
  if (v === undefined || v === null || v === '') return undefined
  if (typeof v !== 'string' || !RFC3339.test(v) || Number.isNaN(Date.parse(v))) return null
  return v
}

function parseCampaign(raw: unknown, slug: string): Campaign | null {
  if (!isRecord(raw)) return null
  const { id, placement, title, description, imageUrl, targetUrl } = raw
  if (typeof id !== 'string' || id === '') return null
  if (placement !== 'hero' && placement !== 'sidebar') return null
  if (!text(title, MAX_CAMPAIGN_TITLE)) return null
  if (typeof description !== 'string' || byteLength(description) > MAX_CAMPAIGN_DESCRIPTION) return null
  const image = safeUrl(imageUrl)
  const target = safeUrl(targetUrl)
  if (!image || !target) return null

  const coinsRaw = raw.coins ?? []
  if (!Array.isArray(coinsRaw) || !coinsRaw.every((c) => typeof c === 'string')) return null
  const coins = (coinsRaw as string[]).map((c) => c.toLowerCase())
  if (coins.length > 0 && !coins.includes(slug)) return null

  const startsAt = optionalDate(raw.startsAt)
  const endsAt = optionalDate(raw.endsAt)
  if (startsAt === null || endsAt === null) return null
  if (startsAt && endsAt && Date.parse(endsAt) <= Date.parse(startsAt)) return null

  const out: Campaign = { id, placement, coins, title, description, imageUrl: image, targetUrl: target }
  if (startsAt) out.startsAt = startsAt
  if (endsAt) out.endsAt = endsAt
  return out
}

function parseArticle(raw: unknown): Article | null {
  if (!isRecord(raw)) return null
  const { id, source, title, url } = raw
  if (typeof id !== 'string' || id === '') return null
  if (source !== 'zelcore' && source !== 'ssp') return null
  if (!text(title, MAX_ARTICLE_TITLE)) return null
  const href = safeUrl(url)
  if (!href) return null
  if (raw.pinned !== undefined && typeof raw.pinned !== 'boolean') return null

  const out: Article = { id, source, title, url: href, pinned: raw.pinned === true }
  if (raw.thumbnailUrl !== undefined && raw.thumbnailUrl !== null && raw.thumbnailUrl !== '') {
    const thumb = safeUrl(raw.thumbnailUrl)
    if (!thumb) return null
    out.thumbnailUrl = thumb
  }
  const publishedAt = optionalDate(raw.publishedAt)
  if (publishedAt === null) return null
  if (publishedAt) out.publishedAt = publishedAt
  return out
}

const chars = (s: string) => [...s].length

// Optional short text: absent, null or blank yields '', a non-string or an over-long string is invalid (null).
function optionalText(v: unknown, max: number): string | null {
  if (v === undefined || v === null) return ''
  if (typeof v !== 'string' || chars(v) > max) return null
  return v.trim() === '' ? '' : v
}

// Returns the product, 'skip' for a product without a name (it takes no slot), or null when invalid.
function parseProduct(raw: unknown): Product | 'skip' | null {
  if (!isRecord(raw)) return null
  const { id, name } = raw
  if (typeof id !== 'string' || !PRODUCT_ID.test(id)) return null
  const target = safeUrl(raw.targetUrl)
  if (!target) return null
  const label = optionalText(name, MAX_PRODUCT_NAME)
  const tagline = optionalText(raw.tagline, MAX_PRODUCT_TAGLINE)
  const cta = optionalText(raw.ctaLabel, MAX_PRODUCT_CTA)
  if (label === null || tagline === null || cta === null) return null

  const out: Product = { id, name: label, tagline, targetUrl: target, ctaLabel: cta || DEFAULT_PRODUCT_CTA }
  if (raw.iconUrl !== undefined && raw.iconUrl !== null && raw.iconUrl !== '') {
    // An invalid icon is dropped and the product stays (the tile shows initials).
    const icon = safeUrl(raw.iconUrl)
    if (icon) out.iconUrl = icon
  }
  // An invalid color is dropped and the product stays.
  if (typeof raw.color === 'string' && HEX_COLOR.test(raw.color)) out.color = raw.color
  return label === '' ? 'skip' : out
}

// Returns null when the whole feed is rejected. Bad items are dropped, good ones kept.
export function parseFeed(body: string, slug: string, now: Date): Snapshot | null {
  if (byteLength(body) > MAX_BODY_BYTES) return null
  let data: unknown
  try {
    data = JSON.parse(body)
  } catch {
    return null
  }
  if (!isRecord(data) || data.version !== 1) return null
  const campaignsRaw = data.campaigns ?? []
  const articlesRaw = data.articles ?? []
  const productsRaw = data.products ?? []
  if (!Array.isArray(campaignsRaw) || !Array.isArray(articlesRaw) || !Array.isArray(productsRaw)) return null

  const wanted = slug.toLowerCase()
  const campaigns: Campaign[] = []
  for (const raw of campaignsRaw) {
    if (campaigns.length === MAX_CAMPAIGNS) break
    const c = parseCampaign(raw, wanted)
    if (c) campaigns.push(c)
  }
  const articles: Article[] = []
  for (const raw of articlesRaw) {
    if (articles.length === MAX_ARTICLES) break
    const a = parseArticle(raw)
    if (a) articles.push(a)
  }
  // The first six valid products in feed order; a repeated id keeps its first product.
  const products: Product[] = []
  const seen = new Set<string>()
  let overflow = false
  for (const raw of productsRaw) {
    const p = parseProduct(raw)
    if (!p || p === 'skip' || seen.has(p.id)) continue
    if (products.length === MAX_PRODUCTS) {
      overflow = true
      break
    }
    seen.add(p.id)
    products.push(p)
  }
  if (overflow) console.warn(`[explorer-content] feed has more than ${MAX_PRODUCTS} products, ignoring the extra ones`)
  return { fetchedAt: now.toISOString(), campaigns, articles, products }
}

function campaignActive(c: Campaign, nowMs: number): boolean {
  if (c.startsAt && Date.parse(c.startsAt) > nowMs) return false
  if (c.endsAt && Date.parse(c.endsAt) <= nowMs) return false
  return true
}

function firstWithPlacement(list: Campaign[], first: Campaign['placement'], second: Campaign['placement']): Campaign | null {
  return list.find((c) => c.placement === first) ?? list.find((c) => c.placement === second) ?? null
}

// Pinned first, then newest publishedAt (undated last), then feed order.
function orderArticles(list: Article[]): Article[] {
  const time = (a: Article) => (a.publishedAt ? Date.parse(a.publishedAt) : Number.NEGATIVE_INFINITY)
  return list
    .map((a, i) => ({ a, i }))
    .sort((x, y) => {
      if (x.a.pinned !== y.a.pinned) return x.a.pinned ? -1 : 1
      const tx = time(x.a)
      const ty = time(y.a)
      if (tx !== ty) return tx > ty ? -1 : 1
      return x.i - y.i
    })
    .map(({ a }) => a)
}

// Windows and staleness are evaluated here, at read time, so a cached snapshot never shows an expired campaign.
export function selectContent(snap: Snapshot | null, now: Date): ExplorerContent {
  if (!snap) return EMPTY_CONTENT
  const nowMs = now.getTime()
  const fetched = Date.parse(snap.fetchedAt)
  if (Number.isNaN(fetched) || nowMs - fetched > MAX_AGE_MS) return EMPTY_CONTENT

  const active = snap.campaigns.filter((c) => campaignActive(c, nowMs))
  return {
    homeBanner: firstWithPlacement(active, 'hero', 'sidebar'),
    pageBanner: firstWithPlacement(active, 'sidebar', 'hero'),
    articles: orderArticles(snap.articles).slice(0, VISIBLE_ARTICLES),
    products: snap.products ?? [],
  }
}

// The tile accent: the product color when it is a valid #RRGGBB, else Flux Blue Wave.
// Only this value reaches the tile's style attribute.
export function productAccent(p: Pick<Product, 'color'>): string {
  return typeof p.color === 'string' && HEX_COLOR.test(p.color) ? p.color : DEFAULT_PRODUCT_COLOR
}

// WCAG 2 contrast ratio between white and a #RRGGBB color.
export function contrastWithWhite(hex: string): number {
  const channel = (i: number) => {
    const c = parseInt(hex.slice(1 + 2 * i, 3 + 2 * i), 16) / 255
    return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4
  }
  const l = 0.2126 * channel(0) + 0.7152 * channel(1) + 0.0722 * channel(2)
  return 1.05 / (l + 0.05)
}

// Filled CTA with white text only when white on the accent reaches 4.5:1; otherwise outlined with dark text.
export function productCtaFilled(p: Pick<Product, 'color'>): boolean {
  return contrastWithWhite(productAccent(p)) >= MIN_CTA_CONTRAST
}

// The first letter of the name, upper-cased, for a tile without an icon.
export function productInitials(name: string): string {
  const first = [...name.trim()][0]
  return first ? first.toUpperCase() : ''
}
