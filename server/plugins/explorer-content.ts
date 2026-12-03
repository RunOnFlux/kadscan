import { createStore, POLL_INTERVAL_MS, readConfig, setActiveStore } from '../utils/explorer-content-store.ts'

// Starts the Hosted-by-Flux content poller. With the flag off (or any bad env value) this does nothing.
export default defineNitroPlugin(() => {
  try {
    const config = readConfig(process.env)
    if (!config) return
    const store = createStore(config)
    setActiveStore(store)
    const refresh = () => {
      store.refresh().catch((err) => console.warn('[explorer-content] refresh error:', err instanceof Error ? err.message : err))
    }
    store.loadCache().then(
      () => {
        refresh()
        setInterval(refresh, POLL_INTERVAL_MS).unref()
      },
      () => {},
    )
  } catch (err) {
    console.warn('[explorer-content] disabled:', err instanceof Error ? err.message : err)
  }
})
