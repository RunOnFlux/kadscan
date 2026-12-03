import { defineEventHandler, setHeader } from 'h3'
import { getExplorerContent } from '../utils/explorer-content-store.ts'

export default defineEventHandler((event) => {
  setHeader(event, 'Cache-Control', 'no-store')
  return getExplorerContent()
})
