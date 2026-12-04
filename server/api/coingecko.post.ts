import { H3Event, isError } from 'h3';
import {
  coinGeckoTarget,
  createCoinGeckoProxy,
  DEFAULT_RATES_URL,
  ProxyError,
  validateRequest,
  type CoinGeckoProxy,
} from '../utils/coingecko-proxy.ts';

// One proxy (and so one cache) per server process.
let proxy: CoinGeckoProxy | null = null;

// ZELCORE_RATES_URL is read at runtime, like the Hosted-by-Flux settings. A bad value falls back to the public default.
function ratesUrl(): string {
  const raw = process.env.ZELCORE_RATES_URL;
  if (!raw) return DEFAULT_RATES_URL;
  try {
    const parsed = new URL(raw);
    if (parsed.protocol === 'https:' || parsed.protocol === 'http:') return raw;
  } catch {
    // fall through
  }
  console.warn('[coingecko] ZELCORE_RATES_URL is not a valid http(s) URL; using the default');
  return DEFAULT_RATES_URL;
}

export default defineEventHandler(async (event: H3Event) => {
  if (!proxy) {
    proxy = createCoinGeckoProxy({ ...coinGeckoTarget(useRuntimeConfig(event)), ratesUrl: ratesUrl() });
  }

  try {
    const request = validateRequest(await readBody(event), Date.now());
    const result = await proxy.get(request);
    setResponseHeader(event, 'x-kadscan-cache', result.source);
    setResponseHeader(event, 'x-kadscan-as-of', result.asOf);
    // The body is CoinGecko's, plus `asOf` and `source` as extra top-level fields the UI does not read.
    return result.body;
  } catch (error: unknown) {
    if (error instanceof ProxyError) {
      if (error.retryAfterSec) setResponseHeader(event, 'retry-after', String(error.retryAfterSec));
      throw createError({ statusCode: error.statusCode, statusMessage: error.message });
    }
    // A malformed JSON body already carries a 400 from readBody.
    if (isError(error)) throw error;
    throw createError({
      statusCode: 500,
      statusMessage: 'Error proxying CoinGecko request',
    });
  }
});
