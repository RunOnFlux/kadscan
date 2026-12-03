import { createExplorerContentStore, POLL_INTERVAL_MS, readExplorerContentConfig, setActiveStore } from '../utils/explorer-content-store.ts'

// Starts the Hosted-by-Flux content poller. With the flag off (or any bad env value) this does nothing.
export default defineNitroPlugin(() => {
  try {
    const config = readExplorerContentConfig(process.env)
    if (!config) return
    const store = createExplorerContentStore(config)
    setActiveStore(store)
    const refresh = () => {
      store.refresh().catch((err) => console.warn('[explorer-content] refresh error:', err instanceof Error ? err.message : err))
    }
    const start = () => {
      refresh()
      setInterval(refresh, POLL_INTERVAL_MS).unref()
    }
    // Polling starts whatever happens to the cache load.
    store.loadCache()
      .catch((err) => console.warn('[explorer-content] cache load error:', err instanceof Error ? err.message : err))
      .finally(start)
  } catch (err) {
    console.warn('[explorer-content] disabled:', err instanceof Error ? err.message : err)
  }
})
