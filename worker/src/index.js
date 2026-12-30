// Meta Almanac API — Cloudflare Worker (free plan).
// Routes: GET /api/check, POST /api/vote, GET /api/trending, GET /api/ticker, GET /api/health
import { discover } from './discover.js';
import { detectChain, normalizeAddress, pickPair, pickLaunchPair, buildResult, linksText, tokenize, classifyByKeywords, HOURS, DAYS } from './lib.js';

const DEX = 'https://api.dexscreener.com';
const GT = 'https://api.geckoterminal.com/api/v2';
const CHECK_CACHE_S = 120;
const RATE_WINDOW_S = 600;
const RATE_MAX = 30;

export default {
  // Cloudflare cron (see wrangler.toml): finds newly launched tokens every 10 minutes.
  async scheduled(event, env, ctx) {
    ctx.waitUntil(discover(env).catch((err) => console.error('discover failed', err)));
  },
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (request.method === 'OPTIONS') return cors(new Response(null, { status: 204 }), env);
    try {
      let res;
      if (url.pathname === '/api/check' && (request.method === 'GET' || request.method === 'POST')) res = await check(request, url, env, ctx);
      else if (url.pathname === '/api/vote' && request.method === 'POST') res = await vote(request, env);
      else if (url.pathname === '/api/trending' && request.method === 'GET') res = await trending(env);
      else if (url.pathname === '/api/ticker' && request.method === 'GET') res = await ticker(url, env);
      else if (url.pathname === '/api/health') res = json({ ok: true });
      else res = json({ error: 'Not found' }, 404);
      return cors(res, env);
    } catch (err) {
      console.error(err);
      return cors(json({ error: `Something went wrong (${String(err && err.message || err).slice(0, 160)}). Try again in a minute.` }, 500), env);
    }
  },
};

// ---------- /api/check ----------
// GET /api/check?address=...            -> full check (server fetches volume history)
// POST /api/check {address, candles}     -> same, with history the visitor's browser fetched
//   (used when GeckoTerminal rate-limits Cloudflare's shared servers)
async function check(request, url, env, ctx) {
  let body = null;
  if (request.method === 'POST') {
    try { body = await request.json(); } catch { return json({ error: 'Bad request' }, 400); }
  }
  const raw = String((body ? body.address : url.searchParams.get('address')) || '').trim();
  const chain = detectChain(raw);
  if (!chain) return json({ error: 'That does not look like a Solana contract address.' }, 400);
  const address = normalizeAddress(raw, chain);
  if (chain === 'evm') {
    // Not in the archive: say where the token trades instead of a bare "not found".
    let chains = [];
    try {
      const any = await getJson(`${DEX}/latest/dex/tokens/${address}`);
      chains = [...new Set(((any && any.pairs) || []).map((p) => p.chainId))];
    } catch (e) { /* ignore */ }
    return json({ error: chains.length
      ? `This token trades on ${chains.join(', ')}. Meta Almanac analyses Solana tokens for now.`
      : 'Meta Almanac analyses Solana tokens for now. Paste a Solana contract address.' }, 404);
  }
  const now = nowSec();
  const ipHash = await hashIp(request, env);

  const recent = await env.DB.prepare('SELECT COUNT(*) AS n FROM checks WHERE ip_hash = ? AND ts > ?')
    .bind(ipHash, now - RATE_WINDOW_S).first();
  if (recent && recent.n >= RATE_MAX) return json({ error: 'Too many checks. Wait a few minutes.' }, 429);

  const cacheKey = new Request(`https://cache.meta-almanac/check/${chain}/${address}`);
  const cache = caches.default;
  const cached = body ? null : await cache.match(cacheKey);
  if (cached) {
    ctx.waitUntil(logCheck(env, address, chain, ipHash, now, null));
    return new Response(cached.body, cached);
  }

  // DexScreener sometimes rate-limits Cloudflare's shared servers (429). Try its second endpoint,
  // then hand the request to the visitor's browser, which has its own limit.
  let dex = body && Array.isArray(body.pairs) ? cleanPairs(body.pairs, address) : null;
  if (!dex) {
    try {
      dex = await getJson(`${DEX}/tokens/v1/${chain}/${address}`);
    } catch (e) {
      console.log('dexscreener failed', e.message);
      try {
        const alt = await getJson(`${DEX}/latest/dex/tokens/${address}`);
        dex = ((alt && alt.pairs) || []).filter((p) => p.chainId === chain);
      } catch (e2) {
        return json({
          error: `DexScreener did not answer (${e.status || 'network error'}). Try again in a minute.`,
          dexUrl: `${DEX}/tokens/v1/${chain}/${address}`, address,
        }, 502);
      }
    }
  }
  const pair = pickPair(dex, chain);
  if (!pair) return json({ error: 'No trading pair found for this token on DexScreener yet.' }, 404);

  // Always the token's FIRST 72 hours (from its earliest pool), so it lines up with the corridor.
  // The free GeckoTerminal API only has the last 180 days, so:
  //   live   (< 72 h old)   -> the token's hours so far
  //   launch (< 175 days)   -> its first 72 hours, comparable with the corridor
  //   recent (older)        -> the last 72 hours of trading
  const launch = pickLaunchPair(dex, chain, pair);
  const createdAt = launch.pairCreatedAt ? Math.floor(launch.pairCreatedAt / 1000) : null;
  const ageS = createdAt ? now - createdAt : 0;
  const window = ageS < HOURS * 3600 ? 'live' : ageS < 175 * 86400 ? 'launch' : 'recent';
  const histPair = window === 'recent' ? pair : launch;
  const before = window === 'launch' ? `&before_timestamp=${createdAt + (HOURS + 1) * 3600}` : '';
  const candlesUrl = `${GT}/networks/${chain}/pools/${histPair.pairAddress}/ohlcv/hour?aggregate=1&limit=${HOURS + 1}&currency=usd${before}`;
  // Tokens past their first 3 days also get the first 30 days in daily candles.
  // launch: the first 30 days (comparable with similar tokens); recent: the last 30 days.
  const dailyUrl = window === 'launch'
    ? `${GT}/networks/${chain}/pools/${launch.pairAddress}/ohlcv/day?aggregate=1&limit=${DAYS + 1}&currency=usd&before_timestamp=${createdAt - (createdAt % 86400) + (DAYS + 1) * 86400}`
    : window === 'recent' ? `${GT}/networks/${chain}/pools/${pair.pairAddress}/ohlcv/day?aggregate=1&limit=${DAYS + 1}&currency=usd` : null;
  const ohlcv = (gt) => (gt && gt.data && gt.data.attributes && gt.data.attributes.ohlcv_list) || [];
  // Holders and token rights (GeckoTerminal token info, free); cached 30 min per token.
  const infoUrl = `${GT}/networks/${chain}/tokens/${address}/info`;
  let holders = null;
  let infoFailed = false;
  let candles = [];
  let dailyCandles = null;
  let candlesNote = null;
  let dailyFailed = false;
  // Each piece comes from the visitor's browser if it sent one (our server was refused), else we fetch it.
  const b = body || {};
  const [h, d, info] = await Promise.allSettled([
    Array.isArray(b.candles) ? Promise.resolve({ clean: cleanCandles(b.candles) }) : getJson(candlesUrl, { accept: 'application/json' }),
    !dailyUrl ? Promise.resolve(null) : Array.isArray(b.dailyCandles) ? Promise.resolve({ clean: cleanCandles(b.dailyCandles) }) : getJson(dailyUrl, { accept: 'application/json' }),
    b.tokenInfo ? Promise.resolve(b.tokenInfo) : getJson(infoUrl, { accept: 'application/json' }, 1800),
  ]);
  const pick = (v) => (v && v.clean ? v.clean : ohlcv(v));
  if (h.status === 'fulfilled') candles = pick(h.value);
  else {
    console.log('geckoterminal hourly failed', h.reason && h.reason.message);
    candlesNote = `Volume history is temporarily unavailable (data provider: ${(h.reason && h.reason.status) || 'error'}). Try again in a minute.`;
  }
  if (dailyUrl) {
    if (d.status === 'fulfilled') dailyCandles = pick(d.value);
    else dailyFailed = true;
  }
  if (info.status === 'fulfilled') holders = parseHolders(info.value);
  else infoFailed = true;

  const [data, stored] = await Promise.all([
    loadData(env),
    // The rug columns arrive with the next nightly run (its migration); until then, ask without them.
    env.DB.prepare('SELECT meta_id, meta_conf, pinned, liquidity_usd, liq_peak, rugged_at FROM tokens WHERE address = ?').bind(address).first()
      .catch(() => env.DB.prepare('SELECT meta_id, meta_conf, pinned, liquidity_usd FROM tokens WHERE address = ?').bind(address).first()),
  ]);
  const result = buildResult({ address, chain, pair, launch, candles, dailyCandles, nowSec: now, data, stored, window });
  result.note = candlesNote;
  result.holders = holders;
  if (infoFailed) result.infoUrl = infoUrl;
  // The browser can fetch what the provider refused us, with its own limit, and send it back.
  if (candlesNote || dailyFailed) result.candlesUrl = candlesUrl;
  if (dailyFailed || (candlesNote && dailyUrl)) result.dailyUrl = dailyUrl;

  if (!body) ctx.waitUntil(logCheck(env, address, chain, ipHash, now, pair));
  const res = json(result);
  if (!candlesNote && !dailyFailed && !infoFailed && !body) {
    const toCache = res.clone();
    toCache.headers.set('Cache-Control', `public, max-age=${CHECK_CACHE_S}`);
    ctx.waitUntil(cache.put(cacheKey, toCache));
  }
  return res;
}

async function logCheck(env, address, chain, ipHash, now, pair) {
  const stmts = [env.DB.prepare('INSERT INTO checks (address, chain, ts, ip_hash) VALUES (?, ?, ?, ?)').bind(address, chain, now, ipHash)];
  if (pair) {
    stmts.push(env.DB.prepare(
      `INSERT INTO tokens (address, chain, pair_address, name, symbol, links, pair_created_at, first_seen, source, liquidity_usd, market_cap, vol24)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'user', ?, ?, ?)
       ON CONFLICT(address) DO UPDATE SET
         pair_address = excluded.pair_address,
         name = COALESCE(tokens.name, excluded.name),
         symbol = COALESCE(tokens.symbol, excluded.symbol),
         links = COALESCE(tokens.links, excluded.links),
         pair_created_at = COALESCE(tokens.pair_created_at, excluded.pair_created_at),
         liquidity_usd = excluded.liquidity_usd,
         market_cap = excluded.market_cap,
         vol24 = excluded.vol24`
    ).bind(
      address, chain, pair.pairAddress,
      (pair.baseToken && pair.baseToken.name) || null,
      (pair.baseToken && pair.baseToken.symbol) || null,
      linksText(pair) || null,
      pair.pairCreatedAt ? Math.floor(pair.pairCreatedAt / 1000) : null,
      now,
      (pair.liquidity && pair.liquidity.usd) || null,
      pair.marketCap || pair.fdv || null,
      (pair.volume && pair.volume.h24) || null,
    ));
  }
  await env.DB.batch(stmts);
}

// ---------- /api/vote ----------
async function vote(request, env) {
  let body;
  try { body = await request.json(); } catch { return json({ error: 'Bad request' }, 400); }
  const chain = detectChain(body.address || '');
  if (chain !== 'solana') return json({ error: 'Bad address' }, 400);
  const address = normalizeAddress(body.address, chain);
  const correct = body.correct ? 1 : 0;

  if (env.TURNSTILE_SECRET) {
    const ok = await verifyTurnstile(body.turnstileToken, request, env);
    if (!ok) return json({ error: 'Verification failed. Reload the page and try again.' }, 403);
  }

  const data = await loadData(env);
  const ids = new Set(((data.metas && data.metas.metas) || []).map((m) => m.id));
  const shown = ids.has(body.shownMeta) ? body.shownMeta : null;
  const alt = !correct && ids.has(body.altMeta) ? body.altMeta : null;

  // Only tokens someone actually checked can be voted on.
  const known = await env.DB.prepare('SELECT 1 AS x FROM tokens WHERE address = ?').bind(address).first();
  if (!known) return json({ error: 'Check the token first.' }, 400);

  const ipHash = await hashIp(request, env);
  await env.DB.prepare(
    'INSERT OR REPLACE INTO votes (address, ip_hash, shown_meta, correct, alt_meta, ts) VALUES (?, ?, ?, ?, ?, ?)'
  ).bind(address, ipHash, shown, correct, alt, nowSec()).run();
  return json({ ok: true });
}

// ---------- /api/trending ----------
async function trending(env) {
  const since = nowSec() - 6 * 3600;
  const { results } = await env.DB.prepare(
    `SELECT c.address, t.chain, t.name, t.symbol, t.meta_id, t.liquidity_usd, COUNT(DISTINCT c.ip_hash) AS checkers
     FROM checks c JOIN tokens t ON t.address = c.address
     WHERE c.ts > ? AND t.liquidity_usd >= 10000
     GROUP BY c.address HAVING checkers >= 3
     ORDER BY checkers DESC LIMIT 10`
  ).bind(since).all();
  return json({ since, tokens: results || [] }, 200, 60);
}

// ---------- /api/ticker ----------
async function ticker(url, env) {
  const q = (url.searchParams.get('q') || '').replace(/^\$/, '').trim().slice(0, 32);
  if (!q) return json({ error: 'Type a name or ticker.' }, 400);
  const [totals, metaRows, data] = await Promise.all([
    env.DB.prepare(`SELECT COUNT(*) AS total, SUM(CASE WHEN vol24 >= 1000 THEN 1 ELSE 0 END) AS alive
                    FROM tokens WHERE symbol = ? COLLATE NOCASE`).bind(q).first(),
    env.DB.prepare(`SELECT meta_id, COUNT(*) AS n FROM tokens WHERE symbol = ? COLLATE NOCASE AND meta_id IS NOT NULL
                    GROUP BY meta_id ORDER BY n DESC LIMIT 3`).bind(q).all(),
    loadData(env),
  ]);
  const metas = (data.metas && data.metas.metas) || [];
  const byId = Object.fromEntries(metas.map((m) => [m.id, m]));
  const hit = classifyByKeywords(tokenize(q), data.keywords && data.keywords.metas, data.keywords && data.keywords.threshold);
  const suggested = hit && byId[hit.metaId] ? { id: hit.metaId, name: byId[hit.metaId].name, stage: byId[hit.metaId].stage } : null;
  return json({
    q,
    total: (totals && totals.total) || 0,
    alive: (totals && totals.alive) || 0,
    metas: ((metaRows && metaRows.results) || []).filter((r) => byId[r.meta_id]).map((r) => ({ id: r.meta_id, name: byId[r.meta_id].name, stage: byId[r.meta_id].stage, n: r.n })),
    suggested,
  }, 200, 300);
}

// ---------- helpers ----------
// Candles sent by a browser: at most 200 rows of 6 finite numbers.
function cleanCandles(list) {
  if (!Array.isArray(list)) return [];
  return list.slice(0, 200)
    .filter((c) => Array.isArray(c) && c.length >= 6)
    .map((c) => c.slice(0, 6).map(Number))
    .filter((c) => c.every((x) => Number.isFinite(x)) && c[5] >= 0);
}

let dataMemo = null;
async function loadData(env) {
  const base = (env.SITE_URL || '').replace(/\/$/, '');
  if (dataMemo && dataMemo.base === base && Date.now() - dataMemo.at < 10 * 60 * 1000) return dataMemo.data;
  const names = ['metas', 'corridors', 'keywords', 'model', 'starts'];
  const parts = await Promise.all(names.map((n) => getJson(`${base}/data/${n}.json`, {}, 600).catch(() => null)));
  const data = Object.fromEntries(names.map((n, i) => [n, parts[i]]));
  dataMemo = { at: Date.now(), base, data };
  return data;
}

// Holder count, top-10 share and token rights from GeckoTerminal's token info.
// mint/freeze: 'no' = the right was given up (good); any other text = someone still holds it; null = unknown.
export function parseHolders(gt) {
  const a = gt && gt.data && gt.data.attributes;
  if (!a) return null;
  const hd = a.holders || {};
  const dist = hd.distribution_percentage || {};
  const num = (x) => (x == null || x === '' || !Number.isFinite(Number(x)) ? null : Math.round(Number(x) * 10) / 10);
  const right = (x) => (x == null ? null : String(x).toLowerCase() === 'no' ? 'none' : 'active');
  const out = {
    count: Number.isFinite(Number(hd.count)) ? Number(hd.count) : null,
    top10: num(dist.top_10),
    mint: right(a.mint_authority),
    freeze: right(a.freeze_authority),
    honeypot: a.is_honeypot === true ? true : a.is_honeypot === false ? false : null,
    updatedAt: typeof hd.last_updated === 'string' ? hd.last_updated.slice(0, 30) : null,
  };
  return out.count == null && out.top10 == null && out.mint == null && out.freeze == null ? null : out;
}

// Pairs the visitor's browser fetched from DexScreener: keep only well-formed pairs of this token.
function cleanPairs(list, address) {
  const num = (x) => (Number.isFinite(Number(x)) ? Number(x) : null);
  return list.slice(0, 50).filter((p) => p && p.baseToken && p.baseToken.address === address && typeof p.pairAddress === 'string').map((p) => ({
    chainId: String(p.chainId || ''), dexId: String(p.dexId || ''), url: typeof p.url === 'string' && p.url.startsWith('https://dexscreener.com/') ? p.url : null,
    pairAddress: p.pairAddress.slice(0, 64),
    baseToken: { address, name: String(p.baseToken.name || '').slice(0, 120), symbol: String(p.baseToken.symbol || '').slice(0, 40) },
    quoteToken: p.quoteToken ? { symbol: String(p.quoteToken.symbol || '').slice(0, 20) } : undefined,
    liquidity: { usd: num(p.liquidity && p.liquidity.usd) }, volume: { h24: num(p.volume && p.volume.h24), h1: num(p.volume && p.volume.h1) },
    priceChange: p.priceChange && typeof p.priceChange === 'object' ? { h24: num(p.priceChange.h24), h1: num(p.priceChange.h1) } : undefined,
    marketCap: num(p.marketCap), fdv: num(p.fdv), pairCreatedAt: num(p.pairCreatedAt),
    info: p.info && typeof p.info === 'object' ? { imageUrl: typeof p.info.imageUrl === 'string' && p.info.imageUrl.startsWith('https://') ? p.info.imageUrl : undefined } : undefined,
  }));
}

async function getJson(url, headers = {}, cacheTtl = 0) {
  const res = await fetch(url, { headers: { 'user-agent': 'meta-almanac/1.0', ...headers }, cf: cacheTtl ? { cacheTtl, cacheEverything: true } : undefined });
  if (!res.ok) { const err = new Error(`${url} -> ${res.status}`); err.status = res.status; throw err; }
  return res.json();
}

async function hashIp(request, env) {
  const ip = request.headers.get('cf-connecting-ip') || 'unknown';
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(`${env.IP_SALT || 'change-me'}:${ip}`));
  return [...new Uint8Array(buf)].slice(0, 12).map((b) => b.toString(16).padStart(2, '0')).join('');
}

async function verifyTurnstile(token, request, env) {
  if (!token) return false;
  const form = new FormData();
  form.append('secret', env.TURNSTILE_SECRET);
  form.append('response', token);
  const ip = request.headers.get('cf-connecting-ip');
  if (ip) form.append('remoteip', ip);
  const res = await fetch('https://challenges.cloudflare.com/turnstile/v0/siteverify', { method: 'POST', body: form });
  const out = await res.json();
  return !!out.success;
}

function json(obj, status = 200, maxAge = 0) {
  return new Response(JSON.stringify(obj), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': maxAge ? `public, max-age=${maxAge}` : 'no-store' },
  });
}

function cors(res, env) {
  const h = new Headers(res.headers);
  h.set('access-control-allow-origin', env.ALLOWED_ORIGIN || '*');
  h.set('access-control-allow-methods', 'GET, POST, OPTIONS');
  h.set('access-control-allow-headers', 'content-type');
  h.set('vary', 'origin');
  return new Response(res.body, { status: res.status, headers: h });
}

const nowSec = () => Math.floor(Date.now() / 1000);
