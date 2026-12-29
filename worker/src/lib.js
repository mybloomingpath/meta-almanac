// Pure logic shared by the Worker handlers. No I/O here, so it is easy to test.

export const HOURS = 72;
export const DAYS = 30;

const SOL_RE = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
const EVM_RE = /^0x[0-9a-fA-F]{40}$/;

// Which chain a contract address belongs to. The archive covers Solana; 0x addresses are
// recognised only to tell the visitor which chain the token is on.
export function detectChain(address) {
  if (typeof address !== 'string') return null;
  const a = address.trim();
  if (EVM_RE.test(a)) return 'evm';
  if (SOL_RE.test(a)) return 'solana';
  return null;
}

export function normalizeAddress(address, chain) {
  const a = address.trim();
  return chain === 'evm' ? a.toLowerCase() : a;
}

// Lowercase words of 2+ letters/digits; splits camelCase and $TICKER forms.
export function tokenize(text) {
  if (!text) return [];
  return String(text)
    .replace(/([a-z])([A-Z])/g, '$1 $2')
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((w) => w.length >= 2 && !STOP.has(w));
}
const STOP = new Set(['the', 'of', 'on', 'and', 'to', 'in', 'is', 'it', 'by', 'for', 'coin', 'token', 'sol', 'solana', 'base', 'com', 'www', 'https', 'http', 'x', 'twitter', 'telegram', 't', 'me', 'io', 'fun', 'pump', 'meme', 'official', 'ca']);

// Picks the meta whose keyword weights best match the token's words.
// keywords: { metaId: { term: weight } }. Returns { metaId, score } or null.
export function classifyByKeywords(words, keywords, threshold = 0.5) {
  if (!keywords || !words.length) return null;
  const bag = new Set(words);
  let best = null;
  for (const [metaId, terms] of Object.entries(keywords)) {
    let score = 0;
    for (const [term, w] of Object.entries(terms)) if (bag.has(term)) score += w;
    if (!best || score > best.score) best = { metaId, score };
  }
  return best && best.score >= threshold ? best : null;
}

// Hourly volume array indexed by hours since the pool was created.
// candles: [[ts, o, h, l, c, v], ...] in any order; createdAt in unix seconds.
export function hourlySeries(candles, createdAt, nowSec) {
  const ageH = Math.max(0, Math.floor((nowSec - createdAt) / 3600));
  const n = Math.min(HOURS, ageH + 1); // the first 72 hours at most
  const vol = new Array(n).fill(0);
  const close = new Array(n).fill(null);
  for (const c of candles || []) {
    const h = Math.floor((Number(c[0]) - createdAt) / 3600);
    if (h >= 0 && h < n) {
      vol[h] += Number(c[5]) || 0;
      close[h] = Number(c[4]);
    }
  }
  return { vol, close, ageH };
}

// The last 72 hours of trading, oldest first (index 71 = the current hour).
export function recentSeries(candles, nowSec) {
  const vol = new Array(HOURS).fill(0);
  const top = Math.floor(nowSec / 3600);
  for (const c of candles || []) {
    const i = HOURS - 1 - (top - Math.floor(Number(c[0]) / 3600));
    if (i >= 0 && i < HOURS) vol[i] += Number(c[5]) || 0;
  }
  return vol;
}

// Daily USD volume for the first 30 days, indexed by UTC days since the pool's first day.
export function dailySeries(candles, createdAt, nowSec) {
  const day0 = createdAt - (createdAt % 86400);
  const ageD = Math.max(0, Math.floor((nowSec - day0) / 86400));
  const n = Math.min(DAYS, ageD + 1);
  const vol = new Array(n).fill(0);
  for (const c of candles || []) {
    const d = Math.floor((Number(c[0]) - day0) / 86400);
    if (d >= 0 && d < n) vol[d] += Number(c[5]) || 0;
  }
  return { vol, ageD };
}

// Daily USD volume for the last 30 days (oldest first, last entry = today).
export function recentDailySeries(candles, nowSec) {
  const vol = new Array(DAYS).fill(0);
  const today = Math.floor(nowSec / 86400);
  for (const c of candles || []) {
    const i = DAYS - 1 - (today - Math.floor(Number(c[0]) / 86400));
    if (i >= 0 && i < DAYS) vol[i] += Number(c[5]) || 0;
  }
  return vol;
}

// Liquidity pulled ("rug"): now under 10% of the most the archive (or this check) has seen.
export function rugInfo(stored, liquidityNow) {
  const peak = Math.max((stored && stored.liq_peak) || 0, (stored && stored.liquidity_usd) || 0);
  const now = liquidityNow || 0;
  const pulled = !!(stored && stored.rugged_at) || (peak >= 10000 && now < 0.1 * peak);
  return pulled ? { pulled: true, peakUsd: Math.round(peak), nowUsd: Math.round(now), since: (stored && stored.rugged_at) || null } : null;
}

// "Tokens that started like this one": nearest first-hours volume curves in the archive.
// series: this token's hourly log10 volumes from launch; hours: how many of them to compare.
export function similarStarts(starts, { address, series, hours, metaId, byId, nowSec, n = 5 }) {
  const list = (starts && starts.tokens) || [];
  const k = Math.min(hours, HOURS, series.length);
  if (k < 6 || !list.length || !series.slice(0, k).some((v) => v > 0)) return null;
  const scored = [];
  for (const t of list) {
    if (t.a === address || !t.h || t.h.length < k) continue;
    if (nowSec - t.c < 5 * 86400) continue; // too young to know what happened next
    let d = 0;
    for (let i = 0; i < k; i++) d += Math.abs(series[i] - t.h[i] / 10);
    d /= k;
    if (metaId && t.m === metaId) d -= 0.15; // same narrative counts a little
    scored.push([d, t]);
  }
  if (!scored.length) return null;
  scored.sort((x, y) => x[0] - y[0]);
  const rows = scored.slice(0, n).map(([, t]) => ({
    address: t.a,
    symbol: t.s,
    meta: t.m && byId[t.m] ? byId[t.m].name : null,
    peak24: t.p24,
    peakHour: t.ph,
    now24: t.v24,
    status: t.st,
    change: t.v24 != null && t.p24 > 0 ? Math.round((t.v24 / t.p24 - 1) * 100) / 100 : null,
  }));
  const collapsed = rows.filter((r) => r.status === 'rugged' || (r.change != null && r.change <= -0.9)).length;
  return { hours: k, basis: starts.basis, rows, collapsed };
}

// One plain-language answer to "is it early or late?", whatever the token's age.
//   key: too_early | before | in_window | after
export function verdict({ ageH, stage, daily, tokenPeakWindowH, hourlyHasData }) {
  const out = (key, why) => ({ key, label: VERDICT_LABELS[key], why });
  if (ageH < HOURS) {
    if (!hourlyHasData || stage.p == null || ageH < 2) return out('too_early', 'The token is only a few hours old, so there is too little trading to compare.');
    const w = tokenPeakWindowH;
    const win = w ? ` Similar tokens usually had their busiest hour around hour ${w[0]}–${w[1]}.` : '';
    if (stage.p < 0.35) return out('before', `Its volume still looks like it is building.${win}`);
    if (stage.p < 0.65) return out('in_window', `It is around the age when similar tokens were busiest.${win}`);
    return out('after', `Its volume pattern looks like similar tokens after their busiest hours.${win}`);
  }
  const ageD = Math.floor(ageH / 24);
  const wd = daily && daily.peakWindowD;
  if (wd) {
    const win = ` Similar tokens usually had their busiest day on day ${wd[0]}–${wd[1]}; this one is on day ${ageD}.`;
    if (ageD < wd[0]) return out('before', `It is younger than the age when similar tokens were busiest.${win}`);
    if (ageD <= wd[1]) return out('in_window', `It is at the age when similar tokens were busiest.${win}`);
    return out('after', `It is older than the age when similar tokens were busiest.${win}`);
  }
  // No archive window yet: judge from the token's own volume.
  if (daily && daily.hasData && daily.kind === 'launch') {
    const v = daily.raw;
    const last = v[daily.lastFull];
    const peak = Math.max(...v);
    const pk = v.indexOf(peak);
    if (peak > 0 && pk < daily.lastFull && last < 0.3 * peak) return out('after', `Its busiest day was day ${pk}; yesterday it traded under a third of that.`);
    if (peak > 0 && pk >= daily.lastFull - 1) return out('in_window', `Its busiest days are right now (day ${pk}).`);
  }
  if (ageD >= DAYS) return out('after', `It is ${ageD} days old. Memecoins usually do their main move in the first days.`);
  return out('too_early', 'The archive does not have enough similar tokens yet to judge this age.');
}
export const VERDICT_LABELS = { too_early: 'Too early to tell', before: 'Before typical peak', in_window: 'In typical peak window', after: 'After typical peak' };

const log1p10 = (x) => Math.log10(1 + Math.max(0, x));

// Features for the stage model. Must match pipeline/features.py exactly.
export const FEATURE_NAMES = ['age_h', 'log_vol_now', 'log_vol_max', 'ratio_now_max', 'hours_since_max', 'slope3', 'meta_age_d'];

export function stageFeatures(vol, ageH, metaAgeDays) {
  const n = vol.length;
  if (!n) return null;
  let max = 0, arg = 0;
  vol.forEach((v, i) => { if (v > max) { max = v; arg = i; } });
  const now = vol[n - 1];
  const mean = (a) => (a.length ? a.reduce((s, x) => s + x, 0) / a.length : 0);
  const last3 = vol.slice(Math.max(0, n - 3));
  const prev3 = vol.slice(Math.max(0, n - 6), Math.max(0, n - 3));
  return {
    age_h: ageH,
    log_vol_now: log1p10(now),
    log_vol_max: log1p10(max),
    ratio_now_max: max > 0 ? now / max : 0,
    hours_since_max: n - 1 - arg,
    slope3: log1p10(mean(last3)) - log1p10(mean(prev3)),
    meta_age_d: metaAgeDays == null ? 0 : metaAgeDays,
  };
}

// Probability that the token's volume peak is already behind it.
// Uses the trained logistic model when present, otherwise a simple rule.
export function postPeakProbability(f, model) {
  if (model && Array.isArray(model.coef) && model.features) {
    let z = model.intercept || 0;
    model.features.forEach((name, i) => {
      const x = (f[name] - model.mean[i]) / (model.scale[i] || 1);
      z += x * model.coef[i];
    });
    return { p: 1 / (1 + Math.exp(-z)), source: 'model' };
  }
  const p = 0.1 + 0.6 * (1 - f.ratio_now_max) + 0.03 * Math.min(10, f.hours_since_max);
  return { p: Math.max(0, Math.min(1, p)), source: 'rule' };
}

export function stageLabel(p, ageH) {
  if (ageH < 2) return { key: 'too_early', label: 'Too early to tell' };
  if (p < 0.35) return { key: 'early', label: 'Early' };
  if (p < 0.65) return { key: 'peak', label: 'Peak zone' };
  return { key: 'post_peak', label: 'Post-peak' };
}

// Where the token sits inside its meta's corridor right now (percentile-ish).
export function corridorPosition(logVolNow, hour, corridor) {
  if (!corridor || !corridor.p50 || hour >= corridor.p50.length) return null;
  const p25 = corridor.p25[hour], p50 = corridor.p50[hour], p75 = corridor.p75[hour];
  if (p50 == null) return null;
  if (logVolNow >= p75) return 'above the top quarter';
  if (logVolNow >= p50) return 'above the median';
  if (logVolNow >= p25) return 'below the median';
  return 'in the bottom quarter';
}

// Picks the most liquid pair on a supported chain from a DexScreener response.
export function pickPair(pairs, chain) {
  const list = (Array.isArray(pairs) ? pairs : []).filter((p) => p && p.chainId === chain);
  list.sort((a, b) => ((b.liquidity && b.liquidity.usd) || 0) - ((a.liquidity && a.liquidity.usd) || 0));
  return list[0] || null;
}

// The earliest pool we know of = the token's launch (age and launch chart come from it).
export function pickLaunchPair(pairs, chain, fallback) {
  const list = (Array.isArray(pairs) ? pairs : []).filter((p) => p && p.chainId === chain && p.pairCreatedAt);
  list.sort((a, b) => a.pairCreatedAt - b.pairCreatedAt);
  return list[0] || fallback;
}

export function linksText(pair) {
  const info = (pair && pair.info) || {};
  const sites = (info.websites || []).map((w) => w.url || '').join(' ');
  const socials = (info.socials || []).map((s) => s.handle || s.url || '').join(' ');
  return (sites + ' ' + socials).trim();
}

// Builds the full check result the frontend renders.
export function buildResult({ address, chain, pair, launch, candles, dailyCandles = null, nowSec, data, stored, window = 'live' }) {
  const metas = (data.metas && data.metas.metas) || [];
  const byId = Object.fromEntries(metas.map((m) => [m.id, m]));
  launch = launch || pair;
  const createdAt = Math.floor((launch.pairCreatedAt || nowSec * 1000) / 1000);
  const hs = hourlySeries(candles, createdAt, nowSec);
  const ageH = hs.ageH;
  const vol = window === 'recent' ? recentSeries(candles, nowSec) : hs.vol;

  // Meta: the nightly embedding model's answer wins; otherwise keywords now.
  let meta = null, metaConf = null, metaSource = null;
  if (stored && stored.meta_id && byId[stored.meta_id]) {
    meta = byId[stored.meta_id];
    metaConf = stored.meta_conf;
    metaSource = stored.pinned ? 'confirmed by visitors' : 'nightly model';
  } else {
    const words = tokenize([pair.baseToken && pair.baseToken.name, pair.baseToken && pair.baseToken.symbol, linksText(pair)].join(' '));
    const hit = classifyByKeywords(words, data.keywords && data.keywords.metas, data.keywords && data.keywords.threshold);
    if (hit && byId[hit.metaId]) {
      meta = byId[hit.metaId];
      metaConf = Math.min(0.9, 0.4 + hit.score / 5);
      metaSource = 'keywords (refined nightly)';
    }
  }

  const corridors = data.corridors || {};
  const corridor = window === 'recent' ? null : (meta && corridors.metas && corridors.metas[meta.id]) || corridors.global || null;
  const f = stageFeatures(vol, ageH, meta ? meta.age_days : null);
  const hasData = vol.some((v) => v > 0);
  let stage;
  if (ageH >= HOURS) stage = { key: 'mature', label: 'Older than 3 days', p: null, source: null };
  else if (!hasData) stage = { key: 'too_early', label: 'No volume data yet', p: null, source: null };
  else {
    const prob = postPeakProbability(f, data.model);
    stage = { ...stageLabel(prob.p, ageH), p: Math.round(prob.p * 100) / 100, source: prob.source };
  }
  const position = f && hasData && ageH < HOURS ? corridorPosition(f.log_vol_now, vol.length - 1, corridor) : null;

  // 30-day view for tokens past their first 3 days (and inside the free 180-day data window).
  let daily = null;
  if (dailyCandles && window === 'recent') {
    const vol = recentDailySeries(dailyCandles, nowSec);
    daily = { kind: 'recent', series: vol.map(log1p10), raw: vol, ageD: Math.floor(ageH / 24), lastFull: DAYS - 2, hasData: vol.some((v) => v > 0), corridor: null, peakWindowD: null, position: null };
  }
  if (dailyCandles && window === 'launch') {
    const ds = dailySeries(dailyCandles, createdAt, nowSec);
    const dcor = (meta && corridors.daily_metas && corridors.daily_metas[meta.id]) || corridors.daily_global || null;
    const lastFull = Math.min(ds.vol.length - 1, Math.max(0, ds.ageD - 1)); // today is still running
    const metasData = data.metas || {};
    daily = {
      kind: 'launch',
      series: ds.vol.map(log1p10),
      raw: ds.vol,
      ageD: ds.ageD,
      lastFull,
      hasData: ds.vol.some((v) => v > 0),
      corridor: dcor ? {
        p25: dcor.p25, p50: dcor.p50, p75: dcor.p75, n: dcor.n || null,
        scope: meta && corridors.daily_metas && corridors.daily_metas[meta.id] ? 'meta' : 'all tokens',
        basis: dcor.basis || null, preliminary: !!dcor.preliminary,
      } : null,
      peakWindowD: (meta && meta.token_peak_window_days) || metasData.token_peak_window_days || null,
      position: ds.ageD < DAYS && ds.vol.some((v) => v > 0) ? corridorPosition(log1p10(ds.vol[lastFull]), lastFull, dcor) : null,
    };
  }

  return {
    address, chain,
    pair: pair.pairAddress,
    name: pair.baseToken && pair.baseToken.name,
    symbol: pair.baseToken && pair.baseToken.symbol,
    imageUrl: pair.info && pair.info.imageUrl,
    url: pair.url,
    ageH,
    window,
    launchPair: launch.pairAddress,
    launchDex: launch.dexId || null,
    marketCap: pair.marketCap || pair.fdv || null,
    liquidityUsd: (pair.liquidity && pair.liquidity.usd) || null,
    vol24: (pair.volume && pair.volume.h24) || null,
    series: vol.map(log1p10),
    corridor: corridor ? {
      p25: corridor.p25, p50: corridor.p50, p75: corridor.p75, n: corridor.n || null,
      scope: meta && corridors.metas && corridors.metas[meta.id] ? 'meta' : 'all tokens',
      basis: corridor.basis || null, preliminary: !!corridor.preliminary,
    } : null,
    meta: meta ? {
      id: meta.id, name: meta.name, stage: meta.stage, ageDays: meta.age_days,
      longRunning: !!meta.long_running, wave: meta.wave || null, firstTokenAt: meta.first_token_at || null, curated: meta.source === 'dexscreener',
      peakWindowDays: data.metas.peak_window || null,
      tokenPeakWindowH: meta.token_peak_window || (data.metas.token_peak_window || null),
      conf: metaConf, source: metaSource,
    } : null,
    stage,
    rug: rugInfo(stored, pair.liquidity && pair.liquidity.usd),
    similar: window === 'recent' ? null : similarStarts(data.starts, { address, series: vol.map(log1p10), hours: Math.min(ageH, HOURS), metaId: meta ? meta.id : null, byId, nowSec }),
    verdict: verdict({ ageH, stage, daily, tokenPeakWindowH: meta ? (meta.token_peak_window || (data.metas.token_peak_window || null)) : ((data.metas && data.metas.token_peak_window) || null), hourlyHasData: hasData }),
    position,
    daily: daily ? (({ raw, ...rest }) => rest)(daily) : null,
    metaOptions: metas.map((m) => ({ id: m.id, name: m.name })),
  };
}
