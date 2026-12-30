// Scheduled discovery: runs inside the Worker on Cloudflare's cron (every 10 minutes, free plan).
// GitHub's free scheduler runs "hourly" jobs only every few hours, so new launches are found here.
//
// Every run (keyless sources):
//   - DexScreener latest token profiles, boosts and community takeovers (mostly "Dex Paid" tokens)
//   - GeckoTerminal new pools, when it answers (it often rate-limits Cloudflare; then it is skipped)
//   - the watch list: tokens seen earlier with under $10k liquidity, re-checked for 24 hours,
//     so a launch that takes off an hour later is still caught
// Once an hour (first run after the full hour), to catch organic tokens that never paid DexScreener:
//   - DexScreener trending metas and their tokens
//   - GeckoTerminal trending pools, when it answers
import { pickPair, pickLaunchPair } from './lib.js';

const DEX = 'https://api.dexscreener.com';
const GT = 'https://api.geckoterminal.com/api/v2';
export const DISCOVER_CHAINS = ['solana'];
export const MIN_LIQ_USD = 10000;
const MAX_NEW = 150;          // at most 5 DexScreener batch calls for new candidates
const WATCH_HOURS = 24;       // how long a thin launch stays on the watch list
const WATCH_PER_RUN = 90;     // watch-list tokens re-checked per run (3 batch calls)
const TRENDING_METAS = 5;     // DexScreener trending metas read each hour

async function getJson(url) {
  const res = await fetch(url, { headers: { 'user-agent': 'meta-almanac/1.0', accept: 'application/json' } });
  if (!res.ok) throw new Error(`${url} -> ${res.status}`);
  return res.json();
}

// address -> { desc, paid } ; paid: 1 = seen in a paid DexScreener list, null = unknown
function add(found, addr, desc = '', paid = null) {
  if (!addr) return;
  const cur = found.get(addr);
  if (!cur) found.set(addr, { desc, paid });
  else {
    if (desc && !cur.desc) cur.desc = desc;
    if (paid) cur.paid = paid;
  }
}

async function candidates(hourly) {
  const found = new Map();
  const lists = await Promise.allSettled([
    getJson(`${DEX}/token-profiles/latest/v1`),
    getJson(`${DEX}/token-boosts/latest/v1`),
    getJson(`${DEX}/community-takeovers/latest/v1`),
  ]);
  lists.forEach((r, i) => {
    if (r.status !== 'fulfilled') return;
    for (const it of Array.isArray(r.value) ? r.value : []) {
      if (!it || !DISCOVER_CHAINS.includes(it.chainId) || !it.tokenAddress) continue;
      const desc = typeof it.description === 'string' ? it.description.trim().slice(0, 600) : '';
      add(found, it.tokenAddress, desc, i < 2 ? 1 : null); // profiles and boosts are paid
    }
  });
  const gtPools = async (kind) => {
    for (const chain of DISCOVER_CHAINS) {
      try {
        const body = await getJson(`${GT}/networks/${chain}/${kind}?page=1&include=base_token`);
        for (const t of body.included || []) if (t.type === 'token' && t.attributes) add(found, t.attributes.address);
      } catch { /* rate-limited from Cloudflare: the other sources still run */ }
    }
  };
  await gtPools('new_pools');
  if (hourly) {
    await gtPools('trending_pools');
    try {
      const metas = (await getJson(`${DEX}/metas/trending/v1`)) || [];
      const top = metas.filter((m) => m && m.slug).sort((a, b) => (b.volume || 0) - (a.volume || 0)).slice(0, TRENDING_METAS);
      for (const m of top) {
        try {
          const d = await getJson(`${DEX}/metas/meta/v1/${encodeURIComponent(m.slug)}`);
          for (const p of (d && d.pairs) || []) if (p && DISCOVER_CHAINS.includes(p.chainId) && p.baseToken) add(found, p.baseToken.address);
        } catch { /* one meta failed: skip it */ }
      }
    } catch { /* trending metas unavailable this hour */ }
  }
  return found;
}

async function knownSet(env, table, addrs) {
  const known = new Set();
  for (let i = 0; i < addrs.length; i += 90) { // D1 allows 100 bound values per query
    const part = addrs.slice(i, i + 90);
    const rows = await env.DB.prepare(`SELECT address FROM ${table} WHERE address IN (${part.map(() => '?').join(',')})`).bind(...part).all();
    for (const r of rows.results || []) known.add(r.address);
  }
  return known;
}

// Several rows per statement: the free plan allows only 50 database queries per run.
async function insertRows(env, sql, cols, rows) {
  const per = Math.floor(99 / cols);
  for (let i = 0; i < rows.length; i += per) {
    const part = rows.slice(i, i + per);
    const values = part.map(() => `(${new Array(cols).fill('?').join(',')})`).join(',');
    await env.DB.prepare(sql.replace('%VALUES%', values)).bind(...part.flat()).run();
  }
}

export async function discover(env, now = Math.floor(Date.now() / 1000), { hourly } = {}) {
  if (hourly === undefined) hourly = Math.floor(now / 60) % 60 < 10; // first run of each hour
  const found = await candidates(hourly);

  // Watch list: thin launches from the last 24 hours, re-checked every run.
  let watched = [];
  try {
    await env.DB.prepare('DELETE FROM watch WHERE first_seen < ?').bind(now - WATCH_HOURS * 3600).run();
    watched = ((await env.DB.prepare('SELECT address, description, paid FROM watch ORDER BY last_check ASC LIMIT ?').bind(WATCH_PER_RUN).all()).results) || [];
  } catch { /* watch table not created yet: it arrives with the next deploy */ }
  for (const w of watched) add(found, w.address, w.description || '', w.paid);

  const addrs = [...found.keys()];
  if (!addrs.length) return { candidates: 0, added: 0, watching: 0 };
  const known = await knownSet(env, 'tokens', addrs);
  const watchSet = new Set(watched.map((w) => w.address));
  const fresh = [
    ...addrs.filter((a) => !known.has(a) && !watchSet.has(a)).slice(0, MAX_NEW),
    ...addrs.filter((a) => !known.has(a) && watchSet.has(a)),
  ];

  const tokenRows = [], thin = [], checked = [];
  for (let i = 0; i < fresh.length; i += 30) {
    const part = fresh.slice(i, i + 30);
    let pairs;
    try { pairs = await getJson(`${DEX}/tokens/v1/solana/${part.join(',')}`); } catch { continue; }
    if (!Array.isArray(pairs)) continue;
    for (const addr of part) {
      checked.push(addr);
      const mine = pairs.filter((p) => p.baseToken && p.baseToken.address === addr);
      const best = pickPair(mine, 'solana');
      const liq = (best && best.liquidity && best.liquidity.usd) || 0;
      const c = found.get(addr);
      // A profile on the pair means the developer paid DexScreener ("Dex Paid").
      const paid = c.paid || (best && best.info && (best.info.imageUrl || best.info.websites) ? 1 : 0);
      if (!best || liq < MIN_LIQ_USD) { thin.push([addr, c.desc || null, paid, now, now]); continue; }
      const launch = pickLaunchPair(mine, 'solana', best);
      tokenRows.push([
        addr, 'solana', best.pairAddress || null, (best.baseToken.name || '').slice(0, 120), (best.baseToken.symbol || '').slice(0, 40),
        c.desc || null, launch.pairCreatedAt ? Math.floor(launch.pairCreatedAt / 1000) : null,
        now, 'discovery', liq, best.marketCap || best.fdv || null, (best.volume && best.volume.h24) || null, now, paid,
      ]);
    }
  }

  const cols = 'address, chain, pair_address, name, symbol, description, pair_created_at, first_seen, source, liquidity_usd, market_cap, vol24, vol24_at';
  if (tokenRows.length) {
    try {
      await insertRows(env, `INSERT INTO tokens (${cols}, dex_paid) VALUES %VALUES% ON CONFLICT(address) DO NOTHING`, 14, tokenRows);
    } catch (e) {
      if (!/dex_paid/.test(String(e && e.message))) throw e;
      // The dex_paid column arrives with the next nightly run; until then insert without it.
      await insertRows(env, `INSERT INTO tokens (${cols}) VALUES %VALUES% ON CONFLICT(address) DO NOTHING`, 13, tokenRows.map((r) => r.slice(0, 13)));
    }
  }
  try {
    const promoted = tokenRows.map((r) => r[0]).filter((a) => watchSet.has(a));
    if (promoted.length) await env.DB.prepare(`DELETE FROM watch WHERE address IN (${promoted.map(() => '?').join(',')})`).bind(...promoted).run();
    // New thin launches join the watch list; ones already on it get their check time moved on.
    const newThin = thin.filter((r) => !watchSet.has(r[0]));
    if (newThin.length) await insertRows(env, 'INSERT INTO watch (address, description, paid, first_seen, last_check) VALUES %VALUES% ON CONFLICT(address) DO NOTHING', 5, newThin);
    const rechecked = checked.filter((a) => watchSet.has(a) && !promoted.includes(a));
    if (rechecked.length) await env.DB.prepare(`UPDATE watch SET last_check = ? WHERE address IN (${rechecked.map(() => '?').join(',')})`).bind(now, ...rechecked).run();
  } catch { /* watch table not created yet */ }

  console.log(`discover${hourly ? ' (hourly trends)' : ''}: ${found.size} candidates, ${fresh.length} checked, ${tokenRows.length} added, ${thin.length} thin on watch`);
  return { candidates: found.size, added: tokenRows.length, watching: thin.length, hourly };
}
