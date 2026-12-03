import type { ExplorerContent } from '~/server/utils/explorer-content'
import { EMPTY_CONTENT } from '~/server/utils/explorer-content'

// Dashboard content shown when the deploy is hosted by Flux. The route already selects what to show
// and returns empty content when the feature is off.
// The layout, the home page and the hero all call this with one key. `dedupe: 'defer'` makes a call
// that runs while the fetch is in flight join it instead of cancelling it. Once the payload holds a
// value (server render finished, or hydrated on the client) it is reused, so client navigation never
// fetches again.
export function useExplorerContent(): Ref<ExplorerContent> {
  const { data } = useAsyncData<ExplorerContent>(
    'explorer-content',
    () => $fetch<ExplorerContent>('/api/explorer-content'),
    {
      default: () => EMPTY_CONTENT,
      dedupe: 'defer',
      getCachedData: (key, nuxtApp) => nuxtApp.payload.data[key] ?? nuxtApp.static.data[key],
    },
  )
  return data as Ref<ExplorerContent>
}
