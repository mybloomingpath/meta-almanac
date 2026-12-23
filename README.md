# Meta Almanac

Paste a Solana memecoin contract and see where it sits in its cycle, compared with the history of similar tokens. An automatic archive of memecoin "metas" (narratives) that learns from every check, every vote and from what actually happened on-chain.

Runs entirely on free tiers: Cloudflare Pages + Workers + D1, and GitHub Actions.

## How it fits together

```
 visitor ──► web/ (Cloudflare Pages, static)
               │  reads web/data/*.json (archive, corridors, keywords, model)
               ▼
            worker/ (Cloudflare Worker)  ──► DexScreener + GeckoTerminal (live token data)
               │  logs checks & votes, queues checked tokens
               │  cron every 10 min: finds new Solana launches (worker/src/discover.js)
               ▼
            D1 database (schema.sql)
               ▲
 nightly ──► pipeline/ (GitHub Actions)
               discover → dxmetas → refresh → describe → history → classify → build → train
               └─ commits new web/data/*.json → Pages redeploys
```

### How the site learns, with no manual work

| Signal | What it improves | Can visitors fake it? |
|---|---|---|
| DexScreener curated metas (nightly) | Clean starting labels and day-one archive; curated tokens weigh double | No |
| Every checked contract | Gets tracked, so the archive and corridors grow | Only adds a token to the queue |
| Outcome 48h later (on-chain) | Labels for the stage model ("is the peak behind?") | No |
| "Is this the right meta?" votes | Meta assignments; confirmed tokens weigh double | Needs 3+ independent votes, Turnstile, one vote per visitor |
| Checks by distinct visitors | "Most checked right now" | Needs 3+ distinct visitors and $10k+ liquidity |

Guardrails: a retrained model goes live only if it scores at least as well as the current one on the most recent tokens; pinned (vote-confirmed) tokens are never moved by the model; visitor IPs are stored only as salted hashes.

## Free-tier budget

- **GeckoTerminal** (keyless, roughly 10–30 calls/min): 2 calls per token over its whole life (hourly history at 5 days, daily at 37 days). Default nightly cap `GT_HISTORY_MAX=600` ≈ 65 minutes of a GitHub Actions run.
- **DexScreener**: batch refresh, 30 tokens per call.
- **Cloudflare Workers free**: 100k requests/day. **D1 free**: 5 GB, 5M reads/day.
- **GitHub Actions**: free for public repositories.

Check the data providers' terms before monetizing.

## Setup

No local tools needed: `DEPLOY_UA.md` walks through a browser-only setup where GitHub Actions ("Deploy API") creates the tables, deploys the Worker and writes its address into `web/config.js`.

With Node.js installed you can also do it by hand:

1. `cd worker && npm install && npx wrangler login`
2. `npx wrangler d1 create meta-almanac`, put the id into `worker/wrangler.toml`
3. `npx wrangler d1 execute meta-almanac --remote --file=../schema.sql`
4. `npx wrangler secret put IP_SALT` (any long random string), then `npx wrangler deploy`
5. Cloudflare Pages: connect this repo, no build command, output directory `web`
6. Set `SITE_URL`/`ALLOWED_ORIGIN` in `wrangler.toml` and redeploy; set `API_BASE` in `web/config.js`
7. GitHub secrets: `CF_ACCOUNT_ID`, `CF_API_TOKEN` (D1 Edit permission), `D1_DATABASE_ID`
8. Actions → "Nightly learning run" → Run workflow

## What to expect

- Night 1: DexScreener's curated metas are imported with their tokens. Tokens older than 5 days get volume history right away, so the archive, meta stats and corridors already show the next morning. New tokens are grouped automatically too.
- Day 5–6: the site's own discovered tokens get history; auto-grouped metas fill in.
- Week 2+: enough history for the stage model (needs 150+ tokens); until then a simple rule is used and the site says so.

## Tests

```
cd worker && node --test test/*.test.js
cd pipeline && pip install requests numpy scikit-learn pytest && python -m pytest -q tests/
```

The pipeline tests run the whole nightly flow against fake providers with a local SQLite database and an offline embedder, and check that the Python and Worker feature/model math match exactly.

## Disclaimer

Historical analytics, not financial advice. Most memecoins lose nearly all their value.
