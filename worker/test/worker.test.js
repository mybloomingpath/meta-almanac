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
  assert.equal(detectChain('0x' + 'a'.repeat(40)), 'base');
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
