// Scheduled discovery: runs inside the Worker on Cloudflare's cron (every 10 minutes, free plan).
// GitHub's free scheduler runs "hourly" jobs only every few hours, so new launches are found here.
// Sources (all keyless): DexScreener latest token profiles, boosts and community takeovers,
// plus GeckoTerminal new pools when it answers (it often rate-limits Cloudflare; then it is skipped).
import { pickPair, pickLaunchPair } from './lib.js';

const DEX = 'https://api.dexscreener.com';
const GT = 'https://api.geckoterminal.com/api/v2';
export const DISCOVER_CHAINS = ['solana'];
export const MIN_LIQ_USD = 10000;
const MAX_NEW = 120; // at most 4 DexScreener batch calls per run

async function getJson(url) {
  const res = await fetch(url, { headers: { 'user-agent': 'meta-almanac/1.0', accept: 'application/json' } });
  if (!res.ok) throw new Error(`${url} -> ${res.status}`);
  return res.json();
}

async function candidates() {
  const found = new Map(); // address -> description (may be '')
  const lists = await Promise.allSettled([
    getJson(`${DEX}/token-profiles/latest/v1`),
    getJson(`${DEX}/token-boosts/latest/v1`),
    getJson(`${DEX}/community-takeovers/latest/v1`),
  ]);
  for (const r of lists) {
    if (r.status !== 'fulfilled') continue;
    const arr = Array.isArray(r.value) ? r.value : [];
    for (const it of arr) {
      if (!it || !DISCOVER_CHAINS.includes(it.chainId) || !it.tokenAddress) continue;
      const desc = typeof it.description === 'string' ? it.description.trim().slice(0, 600) : '';
      if (!found.has(it.tokenAddress) || (desc && !found.get(it.tokenAddress))) found.set(it.tokenAddress, desc);
    }
  }
  for (const chain of DISCOVER_CHAINS) {
    try {
      const body = await getJson(`${GT}/networks/${chain}/new_pools?page=1&include=base_token`);
      for (const t of body.included || []) {
        const a = t.type === 'token' && t.attributes && t.attributes.address;
        if (a && !found.has(a)) found.set(a, '');
      }
    } catch { /* rate-limited from Cloudflare: fine, DexScreener lists are enough */ }
  }
  return found;
}

export async function discover(env, now = Math.floor(Date.now() / 1000)) {
  const found = await candidates();
  if (!found.size) return { candidates: 0, added: 0 };
  const addrs = [...found.keys()];
  // Skip tokens already in the archive (one query per 90 addresses: D1 allows 100 bound values).
  const known = new Set();
  for (let i = 0; i < addrs.length; i += 90) {
    const part = addrs.slice(i, i + 90);
    const rows = await env.DB.prepare(`SELECT address FROM tokens WHERE address IN (${part.map(() => '?').join(',')})`).bind(...part).all();
    for (const r of rows.results || []) known.add(r.address);
  }
  const fresh = addrs.filter((a) => !known.has(a)).slice(0, MAX_NEW);
  const stmts = [];
  for (let i = 0; i < fresh.length; i += 30) {
    const part = fresh.slice(i, i + 30);
    let pairs = [];
    try { pairs = await getJson(`${DEX}/tokens/v1/solana/${part.join(',')}`); } catch { continue; }
    for (const addr of part) {
      const mine = (Array.isArray(pairs) ? pairs : []).filter((p) => p.baseToken && p.baseToken.address === addr);
      const best = pickPair(mine, 'solana');
      if (!best) continue;
      const liq = (best.liquidity && best.liquidity.usd) || 0;
      if (liq < MIN_LIQ_USD) continue;
      const launch = pickLaunchPair(mine, 'solana', best);
      stmts.push(env.DB.prepare(
        'INSERT INTO tokens (address, chain, pair_address, name, symbol, description, pair_created_at, first_seen, source, liquidity_usd, market_cap, vol24, vol24_at) ' +
        "VALUES (?, 'solana', ?, ?, ?, ?, ?, ?, 'discovery', ?, ?, ?, ?) ON CONFLICT(address) DO NOTHING",
      ).bind(
        addr, best.pairAddress || null, (best.baseToken.name || '').slice(0, 120), (best.baseToken.symbol || '').slice(0, 40),
        found.get(addr) || null,
        launch.pairCreatedAt ? Math.floor(launch.pairCreatedAt / 1000) : null,
        now, liq, best.marketCap || best.fdv || null, (best.volume && best.volume.h24) || null, now,
      ));
    }
  }
  if (stmts.length) await env.DB.batch(stmts);
  console.log(`discover: ${found.size} candidates, ${fresh.length} new, ${stmts.length} added`);
  return { candidates: found.size, added: stmts.length };
}
