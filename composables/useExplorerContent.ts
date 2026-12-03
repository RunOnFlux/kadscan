import type { Article, ExplorerContent } from '~/server/utils/explorer-content'
import { EMPTY_CONTENT } from '~/server/utils/explorer-content'

const KEY = 'explorer-content'

// Dashboard content shown when the deploy is hosted by Flux. The route already selects what to show
// and returns empty content when the feature is off.
// The layout, the home page and the hero all call this. Nuxt would fetch once per call, so a call
// that finds the entry already started or finished shares it instead. On the client the server
// payload is reused while hydrating and afterwards, so navigation never fetches again.
export function useExplorerContent(): Ref<ExplorerContent> {
  const { data } = useAsyncData<ExplorerContent>(
    KEY,
    () => $fetch<ExplorerContent>('/api/explorer-content'),
    {
      default: () => EMPTY_CONTENT,
      getCachedData: (key, nuxtApp) => {
        if (nuxtApp.isHydrating) return nuxtApp.payload.data[key]
        const started = (nuxtApp as any)._asyncData?.[key]
        return started && started.status.value !== 'idle' ? started.data.value : undefined
      },
    },
  )
  return data as Ref<ExplorerContent>
}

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
