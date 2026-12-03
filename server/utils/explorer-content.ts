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

export type Snapshot = {
  fetchedAt: string
  campaigns: Campaign[]
  articles: Article[]
}

export type ExplorerContent = {
  homeBanner: Campaign | null
  pageBanner: Campaign | null
  articles: Article[]
}

export const MAX_BODY_BYTES = 65536
export const MAX_CAMPAIGNS = 8
export const MAX_ARTICLES = 6
export const VISIBLE_ARTICLES = 3
export const MAX_AGE_MS = 24 * 60 * 60 * 1000

const MAX_URL_LENGTH = 2048
const MAX_CAMPAIGN_TITLE = 480
const MAX_CAMPAIGN_DESCRIPTION = 960
const MAX_ARTICLE_TITLE = 800

export const EMPTY_CONTENT: ExplorerContent = Object.freeze({
  homeBanner: null,
  pageBanner: null,
  articles: Object.freeze([]) as unknown as Article[],
}) as ExplorerContent

type Rec = Record<string, unknown>

const isRecord = (v: unknown): v is Rec => typeof v === 'object' && v !== null && !Array.isArray(v)

function safeUrl(v: unknown): v is string {
  if (typeof v !== 'string' || v.length === 0 || v.length > MAX_URL_LENGTH) return false
  if (/[\r\n\t]/.test(v)) return false
  try {
    const u = new URL(v)
    return u.protocol === 'https:' && u.hostname !== '' && u.username === '' && u.password === ''
  } catch {
    return false
  }
}

const text = (v: unknown, max: number): v is string => typeof v === 'string' && v.trim() !== '' && v.length <= max

// Optional ISO date: absent is fine and yields undefined, present but unparseable is invalid (null).
function optionalDate(v: unknown): string | undefined | null {
  if (v === undefined || v === null || v === '') return undefined
  if (typeof v !== 'string' || Number.isNaN(Date.parse(v))) return null
  return v
}

function parseCampaign(raw: unknown, slug: string): Campaign | null {
  if (!isRecord(raw)) return null
  const { id, placement, title, description, imageUrl, targetUrl } = raw
  if (typeof id !== 'string' || id === '') return null
  if (placement !== 'hero' && placement !== 'sidebar') return null
  if (!text(title, MAX_CAMPAIGN_TITLE)) return null
  if (typeof description !== 'string' || description.length > MAX_CAMPAIGN_DESCRIPTION) return null
  if (!safeUrl(imageUrl) || !safeUrl(targetUrl)) return null

  const coinsRaw = raw.coins ?? []
  if (!Array.isArray(coinsRaw) || !coinsRaw.every((c) => typeof c === 'string')) return null
  const coins = (coinsRaw as string[]).map((c) => c.toLowerCase())
  if (coins.length > 0 && !coins.includes(slug)) return null

  const startsAt = optionalDate(raw.startsAt)
  const endsAt = optionalDate(raw.endsAt)
  if (startsAt === null || endsAt === null) return null
  if (startsAt && endsAt && Date.parse(endsAt) <= Date.parse(startsAt)) return null

  const out: Campaign = { id, placement, coins, title, description, imageUrl, targetUrl }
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
  if (!safeUrl(url)) return null
  if (raw.pinned !== undefined && typeof raw.pinned !== 'boolean') return null

  const out: Article = { id, source, title, url, pinned: raw.pinned === true }
  if (raw.thumbnailUrl !== undefined && raw.thumbnailUrl !== null && raw.thumbnailUrl !== '') {
    if (!safeUrl(raw.thumbnailUrl)) return null
    out.thumbnailUrl = raw.thumbnailUrl
  }
  const publishedAt = optionalDate(raw.publishedAt)
  if (publishedAt === null) return null
  if (publishedAt) out.publishedAt = publishedAt
  return out
}

// Returns null when the whole feed is rejected. Bad items are dropped, good ones kept.
export function parseFeed(body: string, slug: string, now: Date): Snapshot | null {
  if (typeof body !== 'string' || new TextEncoder().encode(body).length > MAX_BODY_BYTES) return null
  let data: unknown
  try {
    data = JSON.parse(body)
  } catch {
    return null
  }
  if (!isRecord(data) || data.version !== 1) return null
  const campaignsRaw = data.campaigns ?? []
  const articlesRaw = data.articles ?? []
  if (!Array.isArray(campaignsRaw) || !Array.isArray(articlesRaw)) return null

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
  return { fetchedAt: now.toISOString(), campaigns, articles }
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
  }
}
