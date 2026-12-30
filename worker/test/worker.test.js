// Runs the Worker against an in-memory SQLite "D1" and mocked APIs.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import worker from '../src/index.js';
import { detectChain, hourlySeries, stageFeatures, postPeakProbability, classifyByKeywords, tokenize } from '../src/lib.js';

// --- minimal D1 shim ---
function makeD1() {
  const db = new DatabaseSync(':memory:');
  db.exec(readFileSync(new URL('../../schema.sql', import.meta.url), 'utf8'));
  const stmt = (sql) => {
    let args = [];
    const s = {
      bind: (...a) => { args = a; return s; },
      first: async () => db.prepare(sql).get(...args) || null,
      all: async () => ({ results: db.prepare(sql).all(...args) }),
      run: async () => db.prepare(sql).run(...args),
    };
    return s;
  };
  return { raw: db, prepare: stmt, batch: async (list) => Promise.all(list.map((s) => s.run())) };
}

const SOL = 'AgNt7xKp4mQ9vRz2LwE8sYb3HdF6cJ1uT5nPqW0pump'.replace('0', '1');
const NOW = Math.floor(Date.now() / 1000);
const CREATED = NOW - 13 * 3600;

const siteData = {
  metas: { peak_window: [4, 19], token_peak_window: [5, 11], metas: [{ id: 'm-ai', name: 'AI agents', stage: 'Peak', age_days: 24, token_peak_window: [5, 11] }] },
  corridors: { hours: 72, global: { p25: Array(72).fill(2), p50: Array(72).fill(3), p75: Array(72).fill(4), n: 50 }, metas: {} },
  keywords: { threshold: 0.5, metas: { 'm-ai': { agent: 1.2, ai: 1.0 } } },
  model: null,
};

function mockFetch() {
  globalThis.caches = { default: { match: async () => undefined, put: async () => {} } };
  globalThis.fetch = async (url) => {
    const u = String(url);
    const ok = (body) => new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
    if (u.includes('dexscreener')) return ok([{ chainId: 'solana', pairAddress: 'PAIR1', baseToken: { name: 'Agent X', symbol: 'AGENTX' }, liquidity: { usd: 61000 }, marketCap: 563000, volume: { h24: 500000 }, pairCreatedAt: CREATED * 1000, info: { websites: [{ url: 'https://agentx.ai' }] } }]);
    if (u.includes('geckoterminal')) {
      const list = [];
      for (let h = 0; h <= 13; h++) list.push([CREATED + h * 3600, 1, 1, 1, 1, h <= 6 ? 1000 * (h + 1) : 7000 / (h - 5)]);
      return ok({ data: { attributes: { ohlcv_list: list.reverse() } } });
    }
    for (const n of Object.keys(siteData)) if (u.endsWith(`/data/${n}.json`)) return ok(siteData[n]);
    return new Response('nope', { status: 404 });
  };
}

const env = () => ({ DB: makeD1(), SITE_URL: 'https://site.test', IP_SALT: 'salt' });
const ctx = { waitUntil: (p) => p };
const req = (path, init = {}, ip = '1.1.1.1') => new Request('https://api.test' + path, { ...init, headers: { 'cf-connecting-ip': ip, ...(init.headers || {}) } });

test('lib basics', () => {
  assert.equal(detectChain('0x' + 'a'.repeat(40)), 'evm');
  assert.equal(detectChain(SOL), 'solana');
  assert.equal(detectChain('hello'), null);
  assert.deepEqual(tokenize('AgentX $AGENT on Solana'), ['agent', 'agent']);
  assert.equal(classifyByKeywords(['agent'], siteData.keywords.metas, 0.5).metaId, 'm-ai');
  const { vol } = hourlySeries([[CREATED, 0, 0, 0, 0, 5], [CREATED + 7200, 0, 0, 0, 0, 9]], CREATED, CREATED + 3 * 3600);
  assert.deepEqual(vol, [5, 0, 9, 0]);
  const f = stageFeatures([1, 10, 100, 10], 3, 2);
  assert.equal(f.hours_since_max, 1);
  assert.ok(postPeakProbability(f, null).p > 0.5);
  const m = { features: ['ratio_now_max'], mean: [0.5], scale: [0.25], coef: [-2], intercept: 0 };
  assert.ok(postPeakProbability({ ratio_now_max: 0.1 }, m).p > 0.9);
});

test('check returns a full result and queues the token', async () => {
  mockFetch();
  const e = env();
  const res = await worker.fetch(req(`/api/check?address=${SOL}`), e, ctx);
  const body = await res.json();
  assert.equal(res.status, 200, JSON.stringify(body));
  assert.equal(body.symbol, 'AGENTX');
  assert.equal(body.meta.id, 'm-ai');
  assert.equal(body.ageH, 13);
  assert.equal(body.series.length, 14);
  assert.equal(body.stage.key, 'post_peak');
  assert.equal(res.headers.get('access-control-allow-origin'), '*');
  await new Promise((r) => setTimeout(r, 10));
  const row = e.DB.raw.prepare('SELECT source, pair_address FROM tokens WHERE address = ?').get(SOL);
  assert.equal(row.source, 'user');
  assert.equal(e.DB.raw.prepare('SELECT COUNT(*) n FROM checks').get().n, 1);
});

test('bad address and rate limit', async () => {
  mockFetch();
  const e = env();
  assert.equal((await worker.fetch(req('/api/check?address=nope'), e, ctx)).status, 400);
  const now = Math.floor(Date.now() / 1000);
  const first = await worker.fetch(req(`/api/check?address=${SOL}`, {}, '9.9.9.9'), e, ctx);
  await new Promise((r) => setTimeout(r, 10));
  const ipHash = e.DB.raw.prepare('SELECT ip_hash FROM checks LIMIT 1').get().ip_hash;
  for (let i = 0; i < 30; i++) e.DB.raw.prepare('INSERT INTO checks (address, chain, ts, ip_hash) VALUES (?,?,?,?)').run(SOL, 'solana', now, ipHash);
  assert.equal(first.status, 200);
  assert.equal((await worker.fetch(req(`/api/check?address=${SOL}`, {}, '9.9.9.9'), e, ctx)).status, 429);
});

test('vote, trending and ticker', async () => {
  mockFetch();
  const e = env();
  const unknown = await worker.fetch(req('/api/vote', { method: 'POST', body: JSON.stringify({ address: SOL, correct: true }) }), e, ctx);
  assert.equal(unknown.status, 400);
  for (const ip of ['1.0.0.1', '1.0.0.2', '1.0.0.3']) await worker.fetch(req(`/api/check?address=${SOL}`, {}, ip), e, ctx);
  await new Promise((r) => setTimeout(r, 10));
  const v = await worker.fetch(req('/api/vote', { method: 'POST', body: JSON.stringify({ address: SOL, correct: false, shownMeta: 'm-ai', altMeta: 'bogus' }) }), e, ctx);
  assert.equal(v.status, 200);
  const vrow = e.DB.raw.prepare('SELECT * FROM votes').get();
  assert.equal(vrow.correct, 0);
  assert.equal(vrow.alt_meta, null);
  const t = await (await worker.fetch(req('/api/trending'), e, ctx)).json();
  assert.equal(t.tokens.length, 1);
  assert.equal(t.tokens[0].checkers, 3);
  const k = await (await worker.fetch(req('/api/ticker?q=$agentx'), e, ctx)).json();
  assert.equal(k.total, 1);
  assert.equal(k.alive, 1);
});

test('tokens 3-175 days old: first 72 hours are requested and stage says so', async () => {
  mockFetch();
  const old = globalThis.fetch;
  const created = NOW - 100 * 24 * 3600;
  let gtUrl = '';
  globalThis.fetch = async (url) => {
    const u = String(url);
    const ok = (b) => new Response(JSON.stringify(b), { status: 200 });
    if (u.includes('dexscreener')) return ok([{ chainId: 'solana', pairAddress: 'P', baseToken: { name: 'Old', symbol: 'OLD' }, liquidity: { usd: 1e6 }, pairCreatedAt: created * 1000 }]);
    if (u.includes('/ohlcv/day')) { dayUrl = u; const d0 = created - (created % 86400); return ok({ data: { attributes: { ohlcv_list: [[d0, 1, 1, 1, 1, 50000], [d0 + 3 * 86400, 1, 1, 1, 1, 900000], [d0 + 29 * 86400, 1, 1, 1, 1, 2000]] } } }); }
    if (u.includes('geckoterminal')) { if (u.includes('/ohlcv/hour')) gtUrl = u; return ok({ data: { attributes: { ohlcv_list: [[created + 5 * 3600, 1, 1, 1, 1, 900], [created + 2 * 3600, 1, 1, 1, 1, 100]] } } }); }
    return old(url);
  };
  let dayUrl = '';
  siteData.corridors.daily_global = { p25: Array(30).fill(3), p50: Array(30).fill(4), p75: Array(30).fill(5), n: 40, basis: 'all tracked tokens', preliminary: true };
  const r = await (await worker.fetch(req(`/api/check?address=${SOL}`, {}, '5.5.5.5'), { ...env(), SITE_URL: 'https://site3.test' }, ctx)).json();
  delete siteData.corridors.daily_global;
  assert.ok(gtUrl.includes(`before_timestamp=${created + 73 * 3600}`), gtUrl);
  assert.ok(dayUrl.includes('/ohlcv/day') && dayUrl.includes(`before_timestamp=${created - (created % 86400) + 31 * 86400}`), dayUrl);
  assert.equal(r.daily.series.length, 30);
  assert.ok(r.daily.series[3] > 5.9 && r.daily.series[29] > 3.2);
  assert.equal(r.daily.corridor.preliminary, true);
  assert.equal(r.daily.position, null); // older than 30 days: no "now" position
  assert.equal(r.stage.key, 'mature');
  assert.equal(r.window, 'launch');
  assert.equal(r.series.length, 72);
  assert.ok(r.series[5] > 2.9 && r.series[2] > 1.9);
});

test('tokens older than the free 180-day window: last 72 hours, no corridor', async () => {
  mockFetch();
  const old = globalThis.fetch;
  const created = NOW - 760 * 24 * 3600;
  let gtUrl = '';
  globalThis.fetch = async (url) => {
    const u = String(url);
    const ok = (b) => new Response(JSON.stringify(b), { status: 200 });
    if (u.includes('dexscreener')) return ok([{ chainId: 'solana', pairAddress: 'MAIN', baseToken: { name: 'Old', symbol: 'OLD' }, liquidity: { usd: 1e5 }, pairCreatedAt: created * 1000 }]);
    if (u.includes('geckoterminal')) { if (u.includes('/ohlcv/hour')) gtUrl = u; return ok({ data: { attributes: { ohlcv_list: [[NOW - 3600, 1, 1, 1, 1, 500], [NOW - 70 * 3600, 1, 1, 1, 1, 50], [NOW - 90 * 3600, 1, 1, 1, 1, 9]] } } }); }
    return old(url);
  };
  const r = await (await worker.fetch(req(`/api/check?address=${SOL}`), env(), ctx)).json();
  assert.ok(!gtUrl.includes('before_timestamp'), gtUrl);
  assert.equal(r.window, 'recent');
  assert.equal(r.corridor, null);
  assert.equal(r.series.length, 72);
  assert.ok(r.series[70] > 2.6 && r.series[1] > 1.6);
  assert.equal(r.series.filter((v) => v > 0).length, 2);
});

test('provider failure gives a clear note with the status', async () => {
  mockFetch();
  const old = globalThis.fetch;
  globalThis.fetch = async (url) => (String(url).includes('geckoterminal') ? new Response('slow down', { status: 429 }) : old(url));
  const r = await (await worker.fetch(req(`/api/check?address=${SOL}`), env(), ctx)).json();
  assert.match(r.note, /429/);
  assert.equal(r.stage.key, 'too_early');
});

test('age and launch chart come from the earliest pool, prices from the most liquid', async () => {
  mockFetch();
  const old = globalThis.fetch;
  const first = NOW - 150 * 24 * 3600, later = NOW - 90 * 24 * 3600;
  let gtUrl = '';
  globalThis.fetch = async (url) => {
    const u = String(url);
    const ok = (b) => new Response(JSON.stringify(b), { status: 200 });
    if (u.includes('dexscreener')) return ok([
      { chainId: 'solana', pairAddress: 'BIG', baseToken: { name: 'S', symbol: 'S' }, liquidity: { usd: 135000 }, marketCap: 1.1e6, pairCreatedAt: later * 1000 },
      { chainId: 'solana', pairAddress: 'OG', dexId: 'raydium', baseToken: { name: 'S', symbol: 'S' }, liquidity: { usd: 50 }, pairCreatedAt: first * 1000 },
    ]);
    if (u.includes('geckoterminal')) { if (u.includes('/ohlcv/hour')) gtUrl = u; return ok({ data: { attributes: { ohlcv_list: [] } } }); }
    return old(url);
  };
  const r = await (await worker.fetch(req(`/api/check?address=${SOL}`), env(), ctx)).json();
  assert.ok(gtUrl.includes('/pools/OG/'), gtUrl);
  assert.equal(Math.round(r.ageH / 24), 150);
  assert.equal(r.liquidityUsd, 135000);
  assert.equal(r.launchPair, 'OG');
});

test('429 from the provider: browser sends candles, server computes the result', async () => {
  mockFetch();
  const old = globalThis.fetch;
  globalThis.fetch = async (url) => (String(url).includes('geckoterminal') ? new Response('slow', { status: 429 }) : old(url));
  const e = env();
  const first = await (await worker.fetch(req(`/api/check?address=${SOL}`), e, ctx)).json();
  assert.ok(first.candlesUrl.startsWith('https://api.geckoterminal.com/'), first.candlesUrl);
  const candles = [];
  for (let h = 0; h <= 13; h++) candles.push([CREATED + h * 3600, 1, 1, 1, 1, h <= 6 ? 1000 * (h + 1) : 7000 / (h - 5)]);
  candles.push(['bad', 1, 1, 1, 1, 5], [1, 2]);
  const res = await worker.fetch(req('/api/check', { method: 'POST', body: JSON.stringify({ address: SOL, candles }) }), e, ctx);
  const r = await res.json();
  assert.equal(res.status, 200);
  assert.equal(r.note, null);
  assert.equal(r.candlesUrl, undefined);
  assert.equal(r.stage.key, 'post_peak');
  await new Promise((x) => setTimeout(x, 10));
  assert.equal(e.DB.raw.prepare('SELECT COUNT(*) n FROM checks').get().n, 1); // POST is not counted twice
});

test('long-running meta and preliminary corridor are passed to the site', async () => {
  mockFetch();
  const saved = JSON.parse(JSON.stringify(siteData));
  siteData.metas.metas[0] = { id: 'm-ai', name: 'AI agents', stage: 'Long-running', wave: 'Revival', long_running: true, age_days: 400, first_token_at: NOW - 400 * 86400, source: 'dexscreener' };
  siteData.corridors.global.preliminary = true;
  siteData.corridors.global.basis = 'all tracked tokens';
  const e = { ...env(), SITE_URL: 'https://site2.test' };
  const r = await (await worker.fetch(req(`/api/check?address=${SOL}`, {}, '7.7.7.7'), e, ctx)).json();
  Object.assign(siteData, saved);
  assert.equal(r.meta.longRunning, true);
  assert.equal(r.meta.wave, 'Revival');
  assert.equal(r.meta.curated, true);
  assert.equal(r.corridor.preliminary, true);
});

test('0x tokens are not analysed; the visitor is told which chain the token is on', async () => {
  mockFetch();
  const old = globalThis.fetch;
  const EVM = '0x' + 'AbC'.repeat(13) + 'd';
  const seen = [];
  globalThis.fetch = async (url) => {
    const u = String(url);
    seen.push(u);
    const ok = (b) => new Response(JSON.stringify(b), { status: 200 });
    if (u.includes('/latest/dex/tokens/')) return ok({ pairs: [{ chainId: 'base' }, { chainId: 'ethereum' }] });
    return old(url);
  };
  const res = await worker.fetch(req(`/api/check?address=${EVM}`), env(), ctx);
  const body = await res.json();
  assert.equal(res.status, 404);
  assert.match(body.error, /base, ethereum/);
  assert.match(body.error, /Solana tokens for now/);
  assert.ok(!seen.some((u) => u.includes('/tokens/v1/')));
});

test('daily candles: browser fallback when the provider refuses the server', async () => {
  mockFetch();
  const old = globalThis.fetch;
  const created = NOW - 16 * 86400;
  globalThis.fetch = async (url) => {
    const u = String(url);
    const ok = (b) => new Response(JSON.stringify(b), { status: 200 });
    if (u.includes('dexscreener')) return ok([{ chainId: 'solana', pairAddress: 'P16', baseToken: { name: 'L', symbol: 'L' }, liquidity: { usd: 9e4 }, pairCreatedAt: created * 1000 }]);
    if (u.includes('/ohlcv/day')) return new Response('slow', { status: 429 });
    if (u.includes('geckoterminal')) return ok({ data: { attributes: { ohlcv_list: [[created + 3600, 1, 1, 1, 1, 500]] } } });
    return old(url);
  };
  const e = env();
  const first = await (await worker.fetch(req(`/api/check?address=${SOL}`, {}, '6.6.6.6'), e, ctx)).json();
  assert.ok(first.dailyUrl && first.dailyUrl.includes('/ohlcv/day'));
  assert.equal(first.daily, null); // filled in once the browser sends the candles
  const d0 = created - (created % 86400);
  const dailyCandles = [[d0, 1, 1, 1, 1, 1000], [d0 + 5 * 86400, 1, 1, 1, 1, 80000], [d0 + 15 * 86400, 1, 1, 1, 1, 9000]];
  const r = await (await worker.fetch(req('/api/check', { method: 'POST', body: JSON.stringify({ address: SOL, candles: [[created + 3600, 1, 1, 1, 1, 500]], dailyCandles }) }, '6.6.6.6'), e, ctx)).json();
  assert.equal(r.dailyUrl, undefined);
  assert.equal(r.daily.ageD, 16);
  assert.equal(r.daily.series.length, 17);
  assert.equal(r.daily.lastFull, 15);
  assert.ok(r.daily.series[5] > 4.8);
});

test('scheduled discovery adds new liquid Solana launches once', async () => {
  const e = env();
  const NEW = 'NewToken1111111111111111111111111111111pump';
  const OLD = 'OldToken1111111111111111111111111111111pump';
  const THIN = 'ThinToken111111111111111111111111111111pump';
  e.DB.raw.prepare("INSERT INTO tokens (address, chain, first_seen, source) VALUES (?, 'solana', 1, 'discovery')").run(OLD);
  const calls = [];
  globalThis.fetch = async (url) => {
    const u = String(url); calls.push(u);
    const ok = (b) => new Response(JSON.stringify(b), { status: 200 });
    if (u.includes('token-profiles')) return ok([
      { chainId: 'solana', tokenAddress: NEW, description: 'a frog that trades' },
      { chainId: 'solana', tokenAddress: OLD }, { chainId: 'base', tokenAddress: '0xabc' }, { chainId: 'solana', tokenAddress: THIN }]);
    if (u.includes('token-boosts') || u.includes('community-takeovers')) return ok([]);
    if (u.includes('geckoterminal')) return new Response('slow down', { status: 429 });
    if (u.includes('/tokens/v1/solana/')) {
      assert.ok(!u.includes(OLD), 'already-known tokens are not re-fetched');
      const pair = (addr, liq, created, name) => ({ chainId: 'solana', pairAddress: 'P' + liq, baseToken: { address: addr, name, symbol: name.toUpperCase() }, liquidity: { usd: liq }, volume: { h24: 9000 }, marketCap: 50000, pairCreatedAt: created });
      return ok([pair(NEW, 40000, (NOW - 3600) * 1000, 'Frog'), pair(NEW, 12000, (NOW - 7200) * 1000, 'Frog'), pair(THIN, 900, NOW * 1000, 'Thin')]);
    }
    return new Response('nope', { status: 404 });
  };
  const { discover } = await import('../src/discover.js');
  const r = await discover(e, NOW);
  assert.equal(r.added, 1);
  const row = e.DB.raw.prepare('SELECT * FROM tokens WHERE address = ?').get(NEW);
  assert.equal(row.source, 'discovery');
  assert.equal(row.liquidity_usd, 40000);             // most liquid pool
  assert.equal(row.pair_created_at, NOW - 7200);       // earliest pool = launch
  assert.equal(row.description, 'a frog that trades');
  assert.equal(e.DB.raw.prepare('SELECT COUNT(*) n FROM tokens').get().n, 2); // thin and base skipped
  assert.equal((await discover(e, NOW)).added, 0);    // second run: nothing new
});

test('one plain verdict for every age', async () => {
  const { verdict } = await import('../src/lib.js');
  const st = (p) => ({ p });
  assert.equal(verdict({ ageH: 1, stage: st(0.2), daily: null, hourlyHasData: true }).key, 'too_early');
  assert.equal(verdict({ ageH: 10, stage: st(0.2), daily: null, hourlyHasData: true }).key, 'before');
  assert.equal(verdict({ ageH: 10, stage: st(0.5), daily: null, hourlyHasData: true }).key, 'in_window');
  assert.equal(verdict({ ageH: 10, stage: st(0.9), daily: null, hourlyHasData: true }).label, 'After typical peak');
  const d = (extra) => ({ kind: 'launch', hasData: true, peakWindowD: null, lastFull: 9, raw: [5, 100, 40, 20, 10, 8, 6, 5, 4, 3], ...extra });
  assert.equal(verdict({ ageH: 240, stage: st(null), daily: d({ peakWindowD: [0, 2] }) }).key, 'after');
  assert.equal(verdict({ ageH: 100, stage: st(null), daily: d({ peakWindowD: [3, 6] }) }).key, 'in_window');
  assert.equal(verdict({ ageH: 240, stage: st(null), daily: d() }).key, 'after');         // own volume fell from its peak
  assert.equal(verdict({ ageH: 24 * 200, stage: st(null), daily: null }).key, 'after');   // long past launch
  assert.equal(verdict({ ageH: 100, stage: st(null), daily: null }).key, 'too_early');
});

test('tokens past 180 days get the last 30 days in daily candles', async () => {
  const { recentDailySeries } = await import('../src/lib.js');
  const today = Math.floor(NOW / 86400) * 86400;
  const v = recentDailySeries([[today, 0, 0, 0, 0, 500], [today - 29 * 86400, 0, 0, 0, 0, 7], [today - 40 * 86400, 0, 0, 0, 0, 9]], NOW);
  assert.equal(v.length, 30);
  assert.equal(v[29], 500);
  assert.equal(v[0], 7);
});

test('similar starts: nearest launch curves with what happened next', async () => {
  const { similarStarts, rugInfo } = await import('../src/lib.js');
  const curve = (peak, at) => Array.from({ length: 72 }, (_, i) => Math.max(0, Math.round((peak - Math.abs(i - at) / 6) * 10)));
  const starts = { basis: 'launch cohort', tokens: [
    { a: 'A', s: 'AAA', m: 'm1', c: NOW - 20 * 86400, h: curve(5, 6), p24: 900000, ph: 6, v24: 20000, st: 'trading' },
    { a: 'B', s: 'BBB', m: null, c: NOW - 20 * 86400, h: curve(5.1, 7), p24: 800000, ph: 7, v24: null, st: 'rugged' },
    { a: 'C', s: 'CCC', m: null, c: NOW - 20 * 86400, h: curve(2, 40), p24: 3000, ph: 40, v24: 10, st: 'dead' },
    { a: 'D', s: 'DDD', m: null, c: NOW - 86400, h: curve(5, 6), p24: 1, ph: 6, v24: 1, st: 'trading' }, // too young
    { a: 'ME', s: 'ME', m: null, c: NOW - 20 * 86400, h: curve(5, 6), p24: 1, ph: 1, v24: 1, st: 'trading' },
  ] };
  const series = curve(5, 6).map((v) => v / 10);
  const r = similarStarts(starts, { address: 'ME', series, hours: 12, metaId: 'm1', byId: { m1: { name: 'Frogs' } }, nowSec: NOW, n: 2 });
  assert.deepEqual(r.rows.map((x) => x.symbol), ['AAA', 'BBB']);
  assert.equal(r.rows[0].meta, 'Frogs');
  assert.equal(r.rows[0].change, -0.98);
  assert.equal(r.collapsed, 2);
  assert.equal(similarStarts(starts, { address: 'X', series, hours: 3, byId: {}, nowSec: NOW }), null); // too few hours
  assert.equal(rugInfo({ liq_peak: 50000 }, 40000), null);
  assert.deepEqual(rugInfo({ liq_peak: 50000 }, 2000), { pulled: true, peakUsd: 50000, nowUsd: 2000, since: null });
  assert.ok(rugInfo({ rugged_at: 5 }, 90000).pulled);
});

test('DexScreener rate-limits the server: alternate endpoint, then the browser sends the pairs', async () => {
  const e = env();
  const ADDR = 'Frog1111111111111111111111111111111111pump';
  const pair = { chainId: 'solana', pairAddress: 'PX', url: 'https://dexscreener.com/solana/px', baseToken: { address: ADDR, name: 'Frog', symbol: 'FROG' }, liquidity: { usd: 50000 }, volume: { h24: 9000 }, marketCap: 90000, pairCreatedAt: (NOW - 3600 * 5) * 1000 };
  let dexDown = true, altDown = true;
  globalThis.fetch = async (url) => {
    const u = String(url);
    const ok = (b) => new Response(JSON.stringify(b), { status: 200 });
    if (u.includes('/tokens/v1/')) return dexDown ? new Response('slow', { status: 429 }) : ok([pair]);
    if (u.includes('/latest/dex/tokens/')) return altDown ? new Response('slow', { status: 429 }) : ok({ pairs: [pair] });
    if (u.includes('geckoterminal')) return ok({ data: { attributes: { ohlcv_list: [] } } });
    for (const n of Object.keys(siteData)) if (u.endsWith(`/data/${n}.json`)) return ok(siteData[n]);
    return new Response('', { status: 404 });
  };
  const call = async (init, ip) => worker.fetch(new Request(`https://api/api/check${init ? '' : `?address=${ADDR}`}`, { method: init ? 'POST' : 'GET', headers: { 'cf-connecting-ip': ip, 'content-type': 'application/json' }, body: init ? JSON.stringify(init) : undefined }), e, ctx);
  let r = await call(null, '7.7.7.1');
  assert.equal(r.status, 502);
  const b = await r.json();
  assert.equal(b.dexUrl, `https://api.dexscreener.com/tokens/v1/solana/${ADDR}`);
  r = await call({ address: ADDR, pairs: [pair, { baseToken: { address: 'someone-else' }, pairAddress: 'Z' }] }, '7.7.7.2');
  assert.equal(r.status, 200);
  assert.equal((await r.json()).symbol, 'FROG');
  altDown = false;
  r = await call(null, '7.7.7.3');
  assert.equal(r.status, 200);
});

test('watch list catches a thin launch that takes off; hourly run reads trends', async () => {
  const e = env();
  const SLOW = 'S1ow11111111111111111111111111111111pump';
  const ORG = 'Org1111111111111111111111111111111111pump';
  let liq = 3000;
  const urls = [];
  globalThis.fetch = async (url) => {
    const u = String(url); urls.push(u);
    const ok = (b) => new Response(JSON.stringify(b), { status: 200 });
    const pair = (a, l, info) => ({ chainId: 'solana', pairAddress: 'P' + a, baseToken: { address: a, name: a, symbol: a.slice(0, 3) }, liquidity: { usd: l }, volume: { h24: 5000 }, pairCreatedAt: (NOW - 3600) * 1000, info });
    if (u.includes('token-profiles')) return ok([{ chainId: 'solana', tokenAddress: SLOW, description: 'slow burner' }]);
    if (u.includes('token-boosts') || u.includes('community-takeovers')) return ok([]);
    if (u.includes('/metas/trending/v1')) return ok([{ slug: 'frogs', volume: 9 }]);
    if (u.includes('/metas/meta/v1/frogs')) return ok({ pairs: [pair(ORG, 80000)] });
    if (u.includes('geckoterminal')) return new Response('slow', { status: 429 });
    if (u.includes('/tokens/v1/solana/')) {
      const out = [];
      if (u.includes(SLOW)) out.push(pair(SLOW, liq, { imageUrl: 'https://x/i.png' }));
      if (u.includes(ORG)) out.push(pair(ORG, 80000));
      return ok(out);
    }
    return new Response('', { status: 404 });
  };
  const { discover } = await import('../src/discover.js');
  let r = await discover(e, NOW, { hourly: false });
  assert.equal(r.added, 0);
  assert.equal(e.DB.raw.prepare('SELECT COUNT(*) n FROM watch').get().n, 1);
  assert.ok(!urls.some((u) => u.includes('/metas/')), 'trends are read only once an hour');

  liq = 25000; // an hour later the launch has real liquidity
  r = await discover(e, NOW + 600, { hourly: true });
  assert.equal(r.added, 2); // the watched token and the organic token from a trending meta
  const slow = e.DB.raw.prepare('SELECT * FROM tokens WHERE address = ?').get(SLOW);
  assert.equal(slow.description, 'slow burner');
  assert.equal(slow.dex_paid, 1);
  assert.equal(e.DB.raw.prepare('SELECT dex_paid FROM tokens WHERE address = ?').get(ORG).dex_paid, 0);
  assert.equal(e.DB.raw.prepare('SELECT COUNT(*) n FROM watch').get().n, 0);

  // A thin launch is forgotten after 24 hours.
  e.DB.raw.prepare("INSERT INTO watch (address, first_seen, last_check) VALUES ('Old', ?, ?)").run(NOW - 90000, NOW - 90000);
  await discover(e, NOW + 1200, { hourly: false });
  assert.equal(e.DB.raw.prepare("SELECT COUNT(*) n FROM watch WHERE address = 'Old'").get().n, 0);
});

test('holders and token rights from GeckoTerminal token info', async () => {
  const { parseHolders } = await import('../src/index.js');
  const info = (attrs) => ({ data: { attributes: attrs } });
  const x = parseHolders(info({ holders: { count: 181, distribution_percentage: { top_10: '58.0709', '11_20': '12.98' }, last_updated: '2026-01-06T04:45:07Z' }, mint_authority: 'no', freeze_authority: 'no', is_honeypot: 'unknown' }));
  assert.deepEqual(x, { count: 181, top10: 58.1, mint: 'none', freeze: 'none', honeypot: null, updatedAt: '2026-01-06T04:45:07Z' });
  const y = parseHolders(info({ holders: {}, mint_authority: 'yes', freeze_authority: null, is_honeypot: true }));
  assert.equal(y.mint, 'active');
  assert.equal(y.freeze, null);
  assert.equal(y.honeypot, true);
  assert.equal(parseHolders(info({})), null);
  assert.equal(parseHolders(null), null);
});

test('token info refused: browser sends it, server keeps its own candles', async () => {
  const e = env();
  const ADDR = 'Hodx111111111111111111111111111111111pump';
  let infoDown = true, hourCalls = 0;
  const pair = { chainId: 'solana', pairAddress: 'PH', baseToken: { address: ADDR, name: 'Hodl', symbol: 'HODL' }, liquidity: { usd: 50000 }, volume: { h24: 9000 }, pairCreatedAt: (NOW - 3600 * 5) * 1000 };
  globalThis.fetch = async (url) => {
    const u = String(url);
    const ok = (b) => new Response(JSON.stringify(b), { status: 200 });
    if (u.includes('dexscreener')) return ok([pair]);
    if (u.endsWith('/info')) return infoDown ? new Response('slow', { status: 429 }) : ok({});
    if (u.includes('/ohlcv/hour')) { hourCalls++; return ok({ data: { attributes: { ohlcv_list: [[NOW - 3600 * 4, 1, 1, 1, 1, 500]] } } }); }
    for (const n of Object.keys(siteData)) if (u.endsWith(`/data/${n}.json`)) return ok(siteData[n]);
    return new Response('', { status: 404 });
  };
  const get = await (await worker.fetch(new Request(`https://api/api/check?address=${ADDR}`, { headers: { 'cf-connecting-ip': '8.8.1.1' } }), e, ctx)).json();
  assert.equal(get.holders, null, JSON.stringify(get).slice(0, 300));
  assert.ok(get.infoUrl.endsWith(`/tokens/${ADDR}/info`));
  const tokenInfo = { data: { attributes: { holders: { count: 420, distribution_percentage: { top_10: '71.2' } }, mint_authority: 'no', freeze_authority: 'no' } } };
  const post = await (await worker.fetch(new Request('https://api/api/check', { method: 'POST', headers: { 'cf-connecting-ip': '8.8.1.2', 'content-type': 'application/json' }, body: JSON.stringify({ address: ADDR, tokenInfo }) }), e, ctx)).json();
  assert.deepEqual([post.holders.count, post.holders.top10, post.holders.mint], [420, 71.2, 'none']);
  assert.ok(post.series.some((v) => v > 0), 'hourly candles fetched by the server again');
  assert.equal(hourCalls, 2);
});
