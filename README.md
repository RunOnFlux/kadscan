# [Kadscan](https://www.kadscan.io/)

==========

## Guidelines
* Use the present tense ("Add feature" not "Added feature") and the imperative mood ("Move class to..." not "Moves class to...") on commits and use the name issue on pull requests.
* Pull requests must be reviewed before merged.
* Done is better than perfect. Does it work as expected? Ship now, iterate later.
* All contributions must have tests. Remember to verify the [Github Actions CI status](https://github.com/hack-a-chain-software/indexer-kadena/actions/workflows/CI.yaml).
* Every commit is checked using [Github Actions](https://github.com/hack-a-chain-software/indexer-kadena/actions).
* If the CI status are not passing, the deploy will not work.

## Coding Style

- CSS: https://github.com/airbnb/css
- Javascript: https://github.com/airbnb/javascript
- Vue: https://vuejs.org/style-guide/

## Task Management
* GitHub Issues is used to track all tasks that needed to be done.
* Kadscan board is used to get a decent look on what's going on wright now.
* Every two weeks all done tasks are put together in a Milestone and the current Sprint is closed.

## Directory Structure
Here's a brief overview of the structure:

```bash
.
├── components        # Global reusable components
├── composables       # Composables for reactive logic
├── config            # Configuration files specific to Nuxt
├── layouts           # Layout templates for different parts of the application
├── plugins           # Plugins extending Nuxt's core functionality
├── pages             # Vue components that define each page of the application
├── app.config.ts     # Central application configuration
```

## Features
- [Nuxt 3](https://v3.nuxtjs.org/)
- [Tailwind CSS](https://tailwindcss.com/)

## Installation
Kadscan is powered by [**Nuxt**](https://nuxt.com/).

If you have any problems configuring your enviroment, remember to read the [Nuxt Documentation](https://nuxt.com/docs).

-----------------

#### Steps
1) Clone the repository:
```bash
$ gh repo clone hack-a-chain-software/indexer-kadena
$ cd indexer-kadena
```

2) Check all packages and copy the .env.example file and edit it with your environment config:
```bash
$ cp ./front/.env.example ./front/.env
```

3) Install frontend dependencies via PNPM
```bash
$ pnpm install
```

When working on frontend, run `pnpm web dev`. Files will be compiled, concatenated and the browser will auto update.

Tests (`npm test`) need Node 22.18 or newer, because they run TypeScript files directly.

## Docker

The `Dockerfile` builds Kadscan from source (`npm ci && npm run build`) and runs the resulting `.output` as the unprivileged `node` user on port 3000.

Some settings are read by `nuxt.config.ts` while building, so they are baked into the image. Pass them as build arguments. None has a default in the `Dockerfile`, and an argument you leave out falls back to the default in `nuxt.config.ts`:

| Build argument | Purpose |
| --- | --- |
| `KADINDEXER_MAINNET_API_URL`, `KADINDEXER_MAINNET_API_KEY` | Mainnet indexer GraphQL endpoint and API key |
| `KADINDEXER_TESTNET_API_URL`, `KADINDEXER_TESTNET_API_KEY` | Testnet indexer GraphQL endpoint and API key |
| `CG_KEY`, `CG_IS_DEMO_API_KEY`, `CG_URL` | CoinGecko API key, whether it is a demo key, and base URL. Server-only: they are never sent to the browser. With no `CG_URL`, a Pro key goes to `pro-api.coingecko.com` and a demo key or no key to `api.coingecko.com` |

Build arguments end up in the image build history and in the built output, so keep images built with keys private.

```bash
docker build \
  --build-arg KADINDEXER_MAINNET_API_URL=https://indexer.example.com/graphql \
  -t kadscan .
```

## CoinGecko proxy

The browser never calls CoinGecko directly: it posts to `/api/coingecko`, and the server makes the call. The proxy accepts only the requests Kadscan itself makes (`coins/kadena`, `coins/kadena/market_chart` and `coins/kadena/market_chart/range`, in US dollars) and answers anything else with `400`.

Answers are cached in memory, per endpoint and parameters: 60 seconds for `coins/kadena` and 10 minutes for charts, with at most 200 entries. Concurrent requests for the same data share one upstream call. If CoinGecko fails or rate-limits the server (`429`), the proxy honours `Retry-After` and keeps serving the last good answer for up to 24 hours. If there is no such answer for `coins/kadena`, it builds the price, 24-hour change and market cap from the ZelCore rates document instead. Charts have no such fallback; the pages already try Binance first.

This variable is read at runtime, so set it on the container:

| Variable | Required | Meaning |
| --- | --- | --- |
| `ZELCORE_RATES_URL` | no | Rates document used as the `coins/kadena` fallback. Defaults to `https://viprates.zelcore.io/v2/rates`. |

## Hosted by Flux content

When Kadscan runs as an explorer hosted by Flux, it can show a banner and a short list of articles supplied by a content feed. The feature is **off by default**: with `HOSTED_BY_FLUX` unset, the server never fetches the feed and no extra markup is rendered.

These variables are read at runtime, so set them on the container, not at build time:

| Variable | Required | Meaning |
| --- | --- | --- |
| `HOSTED_BY_FLUX` | no | Set to exactly `true` to turn the feature on. Any other value, or no value, leaves it off. |
| `EXPLORER_CONTENT_URL` | when on | Full `https:` URL of the feed, including the `coin` query parameter. If it is missing, not `https:`, or has no valid `coin`, the feature stays off and one line is logged. |
| `EXPLORER_CONTENT_CACHE` | no | File path where the last good feed is saved, so content survives a restart while the feed is unreachable. The directory is not created for you; it must exist and be writable by the `node` user. |

The feed is fetched at start-up and then every 5 minutes. If it cannot be fetched, the last good content keeps being shown (from memory or the cache file); content older than 24 hours is hidden, and with no good content yet the sections are simply absent. Content refreshes on page load.

```bash
docker run -d --name kadscan -p 3000:3000 \
  -e HOSTED_BY_FLUX=true \
  -e EXPLORER_CONTENT_URL="https://dashboard.example.com/api/public/explorer/v1/config?coin=kda" \
  -e EXPLORER_CONTENT_CACHE=/data/explorer-content.json \
  -v kadscan-data:/data \
  kadscan
```

The image creates `/data` owned by the `node` user, so a new named volume mounted there is writable. For a bind mount or another path, make sure the directory exists and the `node` user (uid 1000) can write to it.
