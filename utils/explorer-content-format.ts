// Pure display helpers for the Hosted-by-Flux content. No Nuxt imports, so `node --test` can run them.
import type { Article } from '../server/utils/explorer-content'

const SOURCE_NAMES: Record<Article['source'], string> = { zelcore: 'Zelcore', ssp: 'SSP' }

export function articleSourceName(source: Article['source']): string {
  return SOURCE_NAMES[source] ?? source
}

// "News from Zelcore", "News from SSP" or "News from Zelcore and SSP", from the articles shown.
export function articlesHeading(articles: Article[]): string {
  const names = (['zelcore', 'ssp'] as const)
    .filter((source) => articles.some((a) => a.source === source))
    .map(articleSourceName)
  return names.length ? `News from ${names.join(' and ')}` : 'News'
}

// Fixed locale and UTC, so the server and the client render the same string.
const dateFormat = new Intl.DateTimeFormat('en-US', {
  month: 'short',
  day: 'numeric',
  year: 'numeric',
  timeZone: 'UTC',
})

export function formatArticleDate(publishedAt?: string): string {
  if (!publishedAt) return ''
  const time = Date.parse(publishedAt)
  return Number.isNaN(time) ? '' : dateFormat.format(time)
}
