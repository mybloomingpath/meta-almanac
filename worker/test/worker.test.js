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
    if (u.includes('geckoterminal')) { gtUrl = u; return ok({ data: { attributes: { ohlcv_list: [[created + 5 * 3600, 1, 1, 1, 1, 900], [created + 2 * 3600, 1, 1, 1, 1, 100]] } } }); }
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
    if (u.includes('geckoterminal')) { gtUrl = u; return ok({ data: { attributes: { ohlcv_list: [[NOW - 3600, 1, 1, 1, 1, 500], [NOW - 70 * 3600, 1, 1, 1, 1, 50], [NOW - 90 * 3600, 1, 1, 1, 1, 9]] } } }); }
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
    if (u.includes('geckoterminal')) { gtUrl = u; return ok({ data: { attributes: { ohlcv_list: [] } } }); }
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
