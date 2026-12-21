// Meta Almanac frontend: static, no build step. Routes live in the URL hash.
(() => {
  const CFG = window.ALMANAC_CONFIG || {};
  const API = (CFG.API_BASE || '').replace(/\/$/, '');
  const app = document.getElementById('app');
  const SVGNS = 'http://www.w3.org/2000/svg';

  // ---------- tiny DOM helpers (text is always set as text, never as HTML) ----------
  function h(tag, attrs, ...kids) {
    const el = document.createElement(tag);
    for (const [k, v] of Object.entries(attrs || {})) {
      if (v == null || v === false) continue;
      if (k === 'class') el.className = v;
      else if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
      else el.setAttribute(k, v === true ? '' : v);
    }
    for (const kid of kids.flat()) if (kid != null && kid !== false) el.append(kid.nodeType ? kid : String(kid));
    return el;
  }
  function s(tag, attrs, ...kids) {
    const el = document.createElementNS(SVGNS, tag);
    for (const [k, v] of Object.entries(attrs || {})) if (v != null) el.setAttribute(k, v);
    for (const kid of kids.flat()) if (kid) el.append(kid);
    return el;
  }
  // Render a view; null/false entries (optional blocks) are skipped.
  const show = (...nodes) => app.replaceChildren(...nodes.flat().filter((x) => x != null && x !== false));
  const tile = (k, v) => h('div', { class: 'card tile' }, h('div', { class: 'k' }, k), h('div', { class: 'v' }, v));
  const badge = (txt, key) => h('span', { class: `badge st-${key || txt}` }, txt);

  // ---------- formatting ----------
  const usd = (n) => {
    if (n == null || isNaN(n)) return '—';
    const a = Math.abs(n);
    if (a >= 1e9) return '$' + (n / 1e9).toFixed(1) + 'B';
    if (a >= 1e6) return '$' + (n / 1e6).toFixed(1) + 'M';
    if (a >= 1e3) return '$' + Math.round(n / 1e3) + 'k';
    return '$' + Math.round(n);
  };
  const pct = (x) => (x == null ? '—' : Math.round(x * 100) + '%');
  const prob = (x) => (x == null ? '—' : x >= 0.95 ? 'over 95%' : x <= 0.05 ? 'under 5%' : pct(x));
  const monthYear = (ts) => (ts ? new Date(ts * 1000).toLocaleDateString('en-US', { month: 'short', year: 'numeric' }) : '—');
  const stageText = (m) => (m.stage === 'Long-running' ? `Long-running · ${m.wave || 'reading'}` : m.stage);
  const stageKey = (m) => (m.stage === 'Long-running' ? (m.wave ? `wave-${m.wave}` : 'Long-running') : m.stage);
  const metaBadge = (m) => badge(stageText(m), stageKey(m));
  const hours = (x) => (x == null ? '—' : x < 48 ? `${x} h` : `${Math.round(x / 24)} d`);
  const ago = (ts) => {
    if (!ts) return 'never';
    const m = Math.round((Date.now() / 1000 - ts) / 60);
    return m < 60 ? `${m} min ago` : m < 1440 ? `${Math.round(m / 60)} h ago` : `${Math.round(m / 1440)} d ago`;
  };

  // ---------- data ----------
  const cache = {};
  async function data(name) {
    if (!cache[name]) cache[name] = fetch(`data/${name}.json`, { cache: 'no-cache' }).then((r) => (r.ok ? r.json() : null)).catch(() => null);
    return cache[name];
  }
  async function api(path, opts) {
    if (!API) throw new Error('The API address is not set in config.js yet.');
    const r = await fetch(API + path, opts);
    const body = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(body.error || `Request failed (${r.status})`);
    return body;
  }

  // ---------- charts ----------
  // Lines and bands over hours/days. series: [{values, color, dash, width}], band: {lo, hi}
  // usd: values are log10(1 + USD); draws $100 / $1k / $10k ... gridlines with labels.
  function lineChart({ lines = [], band = null, marker = null, len, label, usd = false }) {
    const small = window.innerWidth < 600;
    const W = small ? 420 : 900, H = 220, T = 10, B = 204, L = usd ? (small ? 62 : 48) : 0;
    const all = [...lines.flatMap((l) => l.values), ...(band ? band.hi : [])].filter((v) => v != null);
    const max = Math.max(usd ? 2.2 : 0.0001, ...all) * 1.08;
    const X = (i) => (L + (i / Math.max(1, len - 1)) * (W - L)).toFixed(1);
    const Y = (v) => (B - (v / max) * (B - T)).toFixed(1);
    const grid = [];
    if (usd) {
      const names = { 2: '$100', 3: '$1k', 4: '$10k', 5: '$100k', 6: '$1M', 7: '$10M' };
      for (let k = 2; k <= 7; k++) {
        if (k > max) break;
        grid.push(s('line', { x1: L, y1: Y(k), x2: W, y2: Y(k), stroke: '#2a2b26', 'stroke-dasharray': '2 6' }));
        const t = s('text', { x: 0, y: (+Y(k) + 4).toFixed(1), fill: '#a3a49c', 'font-size': small ? 17 : 12, 'font-family': 'JetBrains Mono, monospace' });
        t.textContent = names[k];
        grid.push(t);
      }
    }
    const path = (vals) => {
      let d = '', pen = false;
      vals.forEach((v, i) => {
        if (v == null) { pen = false; return; }
        d += `${pen ? 'L' : 'M'}${X(i)} ${Y(v)} `;
        pen = true;
      });
      return d.trim();
    };
    const kids = [...grid, s('line', { x1: L, y1: B, x2: W, y2: B, stroke: '#3a3b35' })];
    if (band) {
      const idx = band.hi.map((v, i) => i).filter((i) => band.hi[i] != null && band.lo[i] != null);
      if (idx.length > 1) {
        const top = idx.map((i) => `${X(i)} ${Y(band.hi[i])}`).join(' L');
        const bot = idx.slice().reverse().map((i) => `${X(i)} ${Y(band.lo[i])}`).join(' L');
        kids.push(s('path', { d: `M${top} L${bot} Z`, fill: '#6e8bb0', 'fill-opacity': '0.22' }));
      }
    }
    for (const l of lines) kids.push(s('path', { d: path(l.values), fill: 'none', stroke: l.color, 'stroke-width': l.width || 2.5, 'stroke-dasharray': l.dash || null, 'stroke-linejoin': 'round' }));
    if (marker && marker.value != null) {
      kids.push(s('line', { x1: X(marker.i), y1: 8, x2: X(marker.i), y2: B, stroke: '#ffd23f', 'stroke-dasharray': '3 4' }));
      kids.push(s('circle', { cx: X(marker.i), cy: Y(marker.value), r: 5, fill: '#0e0f0c', stroke: '#ffd23f', 'stroke-width': 2.5 }));
    }
    return s('svg', { viewBox: `0 0 ${W} ${H}`, role: 'img', 'aria-label': label }, kids);
  }

  function clock(title, now, pos, max, win, l0, l1, midText) {
    const track = h('div', { class: 'track' });
    if (win) track.append(h('div', { class: 'win', style: `left:${(win[0] / max) * 100}%;width:${Math.max(1, ((win[1] - win[0]) / max) * 100)}%` }));
    track.append(h('div', { class: 'mark', style: `left:${Math.min(100, (pos / max) * 100)}%` }));
    return h('div', { class: 'card clock' },
      h('div', { class: 'row' }, h('strong', {}, title), h('span', { class: 'mono', style: 'color:var(--amber)' }, now)),
      track,
      h('div', { class: 'scale' }, h('span', {}, l0), h('span', { class: 'mid' }, midText), h('span', {}, l1)));
  }

  // ---------- Turnstile (optional bot check on votes) ----------
  let tsReady = null;
  function turnstileToken(container) {
    if (!CFG.TURNSTILE_SITEKEY) return Promise.resolve(null);
    if (!tsReady) {
      tsReady = new Promise((res) => {
        const sc = document.createElement('script');
        sc.src = 'https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit';
        sc.onload = res;
        document.head.append(sc);
      });
    }
    return tsReady.then(() => new Promise((res) => {
      window.turnstile.render(container, { sitekey: CFG.TURNSTILE_SITEKEY, callback: res, 'error-callback': () => res(null), theme: 'dark', size: 'flexible' });
    }));
  }

  // ---------- views ----------
  function viewCheck(address) {
    const input = h('input', { id: 'ca', placeholder: 'Paste a Solana token contract address', autocomplete: 'off', spellcheck: 'false', value: address || '' });
    const btn = h('button', { class: 'btn', type: 'submit' }, 'Check');
    const out = h('div');
    const form = h('form', { class: 'form', onsubmit: (e) => { e.preventDefault(); const v = input.value.trim(); if (v) location.hash = `#/token/${encodeURIComponent(v)}`; } }, input, btn);
    show(
      h('h1', {}, 'Where is this token in its cycle?'),
      h('p', { class: 'lead' }, 'Paste a contract. We find its meta and lay its volume over the history of similar tokens.'),
      h('label', { class: 'lbl', for: 'ca' }, 'Solana token contract'),
      form, out);
    if (!address) { out.append(trendingBlock()); input.focus(); return; }
    btn.disabled = true;
    btn.textContent = 'Checking…';
    out.append(h('div', { class: 'skeleton' }, 'Fetching pairs and volume history…'));
    api(`/api/check?address=${encodeURIComponent(address)}`)
      .then(async (r) => {
        out.replaceChildren(renderResult(r));
        if (!r.candlesUrl) return;
        // The data provider limited our server; fetch the history from this browser instead.
        const grab = async (url) => {
          if (!url) return null;
          const gt = await fetch(url, { headers: { accept: 'application/json' } });
          if (!gt.ok) return null;
          const body = await gt.json();
          return (body && body.data && body.data.attributes && body.data.attributes.ohlcv_list) || [];
        };
        try {
          const [candles, dailyCandles] = await Promise.all([grab(r.candlesUrl), grab(r.dailyUrl).catch(() => null)]);
          if (!candles) return;
          const r2 = await api('/api/check', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ address: r.address, candles, dailyCandles }) });
          out.replaceChildren(renderResult(r2));
        } catch (e) { /* keep the first result and its note */ }
      })
      .catch((e) => out.replaceChildren(h('div', { class: 'err' }, e.message)))
      .finally(() => { btn.disabled = false; btn.textContent = 'Check'; });
  }

  function renderResult(r) {
    const m = r.meta;
    const stage = r.stage || {};
    const frag = h('div');
    frag.append(h('div', { class: 'tokhead' },
      r.imageUrl ? h('img', { src: r.imageUrl, alt: '', loading: 'lazy', referrerpolicy: 'no-referrer' }) : null,
      h('span', { class: 'nm' }, r.symbol ? `$${r.symbol}` : r.name || 'Token'),
      badge(stage.label || '—', stage.key),
      h('span', { class: 'muted small' }, m ? `meta: ${m.name} · ${m.curated ? 'curated by DexScreener' : `${m.source}${m.conf ? ` · ${pct(m.conf)} match` : ''}`}` : 'meta: not matched yet')));
    frag.append(h('div', { class: 'grid g4' },
      tile('Age (first pool)', hours(r.ageH)), tile('Market cap', usd(r.marketCap)), tile('Liquidity', usd(r.liquidityUsd)), tile('24h volume', usd(r.vol24))));

    const clocks = h('div', { class: 'grid g2' });
    if (m && m.longRunning) {
      const waveTxt = m.wave ? { Revival: 'Revival: volume rising again', Steady: 'Steady: volume holding', Fading: 'Fading: volume dropping' }[m.wave] : 'wave: reading nightly volume, needs 8 nights';
      clocks.append(h('div', { class: 'card clock' },
        h('div', { class: 'row' }, h('strong', {}, `Meta · ${m.name}`), h('span', { class: 'mono', style: 'color:var(--amber)' }, `since ${monthYear(m.firstTokenAt)}`)),
        h('div', { style: 'margin-top:12px' }, metaBadge({ stage: 'Long-running', wave: m.wave })),
        h('div', { class: 'scale' }, h('span', { class: 'mid' }, waveTxt))));
    } else if (m && m.ageDays != null) {
      const win = m.peakWindowDays;
      const max = Math.max(40, Math.ceil(m.ageDays * 1.15));
      clocks.append(clock(`Meta clock · ${m.name}`, `day ${Math.floor(m.ageDays)}`, m.ageDays, max, win, 'day 0', `day ${max}`, win ? `typical peak: day ${win[0]}–${win[1]}` : 'peak window: not enough history yet'));
    }
    const tw = m && m.tokenPeakWindowH;
    const dd = r.daily;
    if (dd && r.ageH >= 72) {
      const wd = dd.peakWindowD;
      const midD = dd.ageD >= 30 ? 'past the first 30 days' : wd ? `typical daily peak: day ${wd[0]}–${wd[1]}` : 'daily peak window: not enough history yet';
      clocks.append(clock('Token clock', `day ${dd.ageD}`, Math.min(dd.ageD, 30), 30, wd, 'day 0', 'day 30', midD));
    } else {
      const midTok = r.ageH >= 72 ? 'past the 72 h launch window' : tw ? `typical peak: ${tw[0]}–${tw[1]} h` : 'peak window: not enough history yet';
      clocks.append(clock('Token clock', hours(r.ageH), Math.min(r.ageH, 72), 72, tw, '0 h', '72 h', midTok));
    }
    frag.append(clocks);

    const c = r.corridor;
    const len = 72;
    const series = r.series || [];
    const recent = r.window === 'recent';
    const hasVol = series.some((v) => v > 0);
    const pad = (a) => Array.from({ length: len }, (_, i) => (a && a[i] != null ? a[i] : null));
    frag.append(h('div', { class: 'card chart', style: 'margin-top:12px' },
      h('div', { class: 'row', style: 'display:flex;flex-wrap:wrap;justify-content:space-between;gap:8px' },
        h('h2', {}, recent ? 'Hourly volume, last 72 hours' : c ? 'Hourly volume vs. similar tokens' : r.ageH >= 72 ? 'Hourly volume, first 72 hours' : 'Hourly volume so far'),
        h('span', { class: 'legend' },
          h('span', {}, h('span', { style: 'color:var(--lime)' }, '━ '), 'this token'),
          c ? h('span', {}, h('span', { style: 'color:#8fa0b8' }, '┅ '), `median (${c.scope === 'meta' ? 'this meta' : c.basis || 'all tokens'}${c.preliminary ? ', preliminary' : ''})`) : null,
          c ? h('span', {}, h('span', { style: 'color:#4a5a70' }, '■ '), 'middle 50%') : null)),
      !hasVol ? h('p', { class: 'muted', style: 'margin:40px 0;text-align:center' }, r.note ? 'No hourly volume data loaded.' : 'No hourly trading volume in this window.') : lineChart({
        len, usd: true, label: recent ? 'Hourly volume of this token over the last 72 hours' : 'Hourly volume of this token compared with the range of similar tokens',
        band: c ? { lo: pad(c.p25), hi: pad(c.p75) } : null,
        lines: [
          ...(c ? [{ values: pad(c.p50), color: '#8fa0b8', dash: '6 5', width: 2 }] : []),
          { values: pad(series), color: '#c6f432', width: 3 },
        ],
        marker: series.length && r.ageH < 72 ? { i: Math.min(series.length - 1, len - 1), value: series[Math.min(series.length - 1, len - 1)] } : null,
      }),
      recent
        ? h('div', { class: 'scale' }, h('span', {}, '72 h ago'), h('span', { class: 'mid' }, 'recent trading'), h('span', {}, 'now'))
        : h('div', { class: 'scale' }, h('span', {}, '0 h'), h('span', { class: 'mid', style: 'color:var(--amber)' }, r.ageH >= 72 ? 'launch window' : `● now: ${hours(r.ageH)}`), h('span', {}, '72 h')),
      h('p', { class: 'muted small', style: 'margin:8px 0 0' }, recent
        ? 'Log scale of USD volume per hour. The free data source keeps only the last 180 days, so for older tokens we show recent trading instead of the launch, with no comparison.'
        : 'Log scale of USD volume per hour since the pool opened.' + (r.ageH >= 72 ? ' This token is older than 72 hours, so the chart shows its first 72.' : '')
          + (c && c.preliminary ? ' The comparison is preliminary: so far it leans on tokens that survived, so it may look stronger than a typical launch.' : ''))));

    if (dd) {
      const dc = dd.corridor;
      const dl = 30;
      const dpad = (a) => Array.from({ length: dl }, (_, i) => (a && a[i] != null ? a[i] : null));
      const now = Math.min(dd.lastFull, dl - 1);
      frag.append(h('div', { class: 'card chart', style: 'margin-top:12px' },
        h('div', { class: 'row', style: 'display:flex;flex-wrap:wrap;justify-content:space-between;gap:8px' },
          h('h2', {}, dc ? 'Daily volume vs. similar tokens, first 30 days' : 'Daily volume, first 30 days'),
          h('span', { class: 'legend' },
            h('span', {}, h('span', { style: 'color:var(--lime)' }, '━ '), 'this token'),
            dc ? h('span', {}, h('span', { style: 'color:#8fa0b8' }, '┅ '), `median (${dc.scope === 'meta' ? 'this meta' : dc.basis || 'all tokens'}${dc.preliminary ? ', preliminary' : ''})`) : null,
            dc ? h('span', {}, h('span', { style: 'color:#4a5a70' }, '■ '), 'middle 50%') : null)),
        !dd.hasData ? h('p', { class: 'muted', style: 'margin:40px 0;text-align:center' }, 'No daily volume data loaded.') : lineChart({
          len: dl, usd: true, label: 'Daily volume of this token over its first 30 days, compared with similar tokens',
          band: dc ? { lo: dpad(dc.p25), hi: dpad(dc.p75) } : null,
          lines: [...(dc ? [{ values: dpad(dc.p50), color: '#8fa0b8', dash: '6 5', width: 2 }] : []), { values: dpad(dd.series.slice(0, now + 1)), color: '#c6f432', width: 3 }],
          marker: dd.ageD < dl ? { i: now, value: dd.series[now] } : null,
        }),
        h('div', { class: 'scale' }, h('span', {}, 'day 0'), h('span', { class: 'mid', style: 'color:var(--amber)' }, dd.ageD < dl ? `● day ${now}, the last full day` : 'first 30 days'), h('span', {}, 'day 29')),
        h('p', { class: 'muted small', style: 'margin:8px 0 0' }, 'Log scale of USD volume per day (UTC days since the pool opened). Today is still running, so the line stops at yesterday.'
          + (dc ? '' : ' The comparison appears once the archive holds enough tokens older than 37 days, about a month after launch of the site.')
          + (dc && dc.preliminary ? ' The comparison is preliminary: so far it leans on tokens that survived.' : ''))));
    }

    const why = [];
    if (stage.key === 'mature') why.push(recent
      ? 'This token is older than 6 months. The stage model is built for the first 72 hours of new tokens, so here you see only its recent trading.'
      : 'This token is older than 3 days. The stage model is built for the first 72 hours, so the chart shows how its launch compared with similar tokens.');
    else if (stage.p == null) why.push('There is no hourly volume data for this token yet, so its stage cannot be judged.');
    else if (stage.key === 'too_early') why.push('The pool is under 2 hours old, so there is too little trading to compare.');
    else why.push(`Probability the volume peak is already behind it: ${prob(stage.p)} (${stage.source === 'model' ? 'trained model' : 'simple rule until the model has enough data'}).`);
    if (r.position) why.push(`Right now its hourly volume is ${r.position} of similar tokens at the same age.`);
    if (dd && dd.hasData) {
      const pk = dd.series.indexOf(Math.max(...dd.series));
      why.push(`Its busiest day so far was day ${pk}` + (dd.peakWindowD ? `; similar tokens usually peak on day ${dd.peakWindowD[0]}–${dd.peakWindowD[1]}.` : '.'));
      if (dd.position) why.push(`Yesterday its volume was ${dd.position} of similar tokens on the same day of their life.`);
    }
    if (r.ageH >= 72 && !recent && r.series && r.series.some((v) => v > 0)) {
      const pk = r.series.indexOf(Math.max(...r.series));
      why.push(`Its launch volume peaked at hour ${pk}.`);
    }
    if (m && m.longRunning) why.push(`The meta “${m.name}” has been around since ${monthYear(m.firstTokenAt)}.` + (m.wave === 'Revival' ? ' Its volume is rising again: a new wave.' : m.wave === 'Fading' ? ' Its volume is dropping: late tokens rarely do well here.' : m.wave === 'Steady' ? ' Its volume is holding steady.' : ' Its current wave needs a few more nights of data.'));
    else if (m && m.peakWindowDays && m.ageDays > m.peakWindowDays[1]) why.push(`The meta itself is older than the usual peak window, and late tokens in a mature meta rarely get a second wave.`);
    if (m && !m.longRunning && m.peakWindowDays && m.ageDays <= m.peakWindowDays[1]) why.push('The meta is still inside its usual peak window.');
    if (r.note) why.push(r.note);

    frag.append(h('div', { class: 'grid g2' },
      h('div', { class: 'card note' }, h('div', { class: 't' }, 'How similar tokens behaved'), ...why.map((t) => h('p', { style: 'margin:6px 0 0' }, t))),
      voteBox(r)));
    frag.append(h('div', { class: 'acts', style: 'display:flex;flex-wrap:wrap;gap:8px;margin-top:16px' },
      m ? h('a', { class: 'btn ghost', href: `#/meta/${m.id}`, style: 'display:inline-flex;align-items:center;text-decoration:none' }, `Open meta “${m.name}” →`) : null,
      r.url ? h('a', { class: 'btn ghost', href: r.url, target: '_blank', rel: 'noopener', style: 'display:inline-flex;align-items:center;text-decoration:none' }, 'View on DexScreener ↗') : null));
    return frag;
  }

  function voteBox(r) {
    const box = h('div', { class: 'card vote' });
    const m = r.meta;
    const opts = (r.metaOptions || []).filter((o) => !m || o.id !== m.id);
    const ts = h('div');
    const send = async (correct, alt) => {
      box.replaceChildren(h('div', { class: 'muted' }, 'Sending…'), ts);
      try {
        const token = await turnstileToken(ts);
        await api('/api/vote', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ address: r.address, shownMeta: m && m.id, correct, altMeta: alt || null, turnstileToken: token }) });
        box.replaceChildren(h('div', { class: 'q' }, 'Thanks! Your vote trains tonight’s model.'), h('p', { class: 'muted small', style: 'margin:6px 0 0' }, 'A token moves only when several visitors agree.'));
      } catch (e) {
        box.replaceChildren(h('div', { class: 'err' }, e.message));
      }
    };
    const select = h('select', { class: 'field', 'aria-label': 'Pick the right meta' },
      h('option', { value: '' }, m ? 'None of these' : 'Pick a meta'), opts.map((o) => h('option', { value: o.id }, o.name)));
    const askAlt = () => box.replaceChildren(
      h('div', { class: 'q' }, 'Which meta is it?'),
      h('div', { class: 'acts' }, select, h('button', { class: 'btn small', onclick: () => send(false, select.value) }, 'Send')), ts);
    if (m) {
      box.append(h('div', { class: 'q' }, `Is “${m.name}” the right meta for this token?`),
        h('div', { class: 'acts' }, h('button', { class: 'btn small', onclick: () => send(true) }, 'Yes'), h('button', { class: 'btn ghost small', onclick: askAlt }, 'No')),
        h('p', { class: 'muted small', style: 'margin:8px 0 0' }, 'Your answer helps the site learn. No account needed.'));
    } else if (opts.length) {
      box.append(h('div', { class: 'q' }, 'No meta matched yet. Do you know which one it belongs to?'), h('div', { class: 'acts' }, select, h('button', { class: 'btn small', onclick: () => send(false, select.value) }, 'Send')));
    } else {
      box.append(h('div', { class: 'q' }, 'No metas in the archive yet'), h('p', { class: 'muted small' }, 'Metas appear after the first nightly runs. This token is now in the queue.'));
    }
    box.append(ts);
    return box;
  }

  function trendingBlock() {
    const wrap = h('div', { style: 'margin-top:40px' }, h('h2', {}, 'Most checked right now'), h('div', { class: 'skeleton' }, 'Loading…'));
    Promise.all([api('/api/trending'), data('metas')]).then(([t, metas]) => {
      const names = Object.fromEntries(((metas && metas.metas) || []).map((m) => [m.id, m.name]));
      const list = t.tokens || [];
      wrap.lastChild.replaceWith(list.length
        ? h('div', { class: 'table trend' }, h('div', { class: 'inner' },
            h('div', { class: 'tr head' }, h('span', {}, 'Token'), h('span', {}, 'Meta'), h('span', {}, 'Checkers, 6 h')),
            list.map((x) => h('a', { class: 'tr', href: `#/token/${encodeURIComponent(x.address)}` },
              h('span', {}, h('strong', {}, x.symbol ? `$${x.symbol}` : '?'), ' ', h('span', { class: 'muted' }, x.name || '')),
              h('span', { class: 'muted' }, names[x.meta_id] || '—'),
              h('span', { class: 'mono' }, x.checkers)))))
        : h('p', { class: 'muted' }, 'Nothing yet. A token shows up here when several different visitors check it and it has real liquidity.'));
    }).catch(() => wrap.lastChild.replaceWith(h('p', { class: 'muted' }, 'Trending is unavailable right now.')));
    return wrap;
  }

  const peakCell = (m) => (m.long_running ? `since ${monthYear(m.first_token_at)}` : m.peak_day != null ? `day ${m.peak_day}` : 'rising');
  const lifeCell = (m) => (m.long_running ? `${Math.floor(m.age_days)} d so far` : m.lifespan_days ? `${m.lifespan_days} d` : 'active');
  const matchCell = (m) => (m.source === 'dexscreener' ? 'curated' : pct(m.conf_avg));

  async function viewMetas(filter = 'all') {
    const d = await data('metas');
    const metas = (d && d.metas) || [];
    const keep = (m) => filter === 'all'
      || (filter === 'active' && m.stage !== 'Dead' && m.wave !== 'Fading')
      || (filter === 'dead' && (m.stage === 'Dead' || m.wave === 'Fading'))
      || (filter === 'early' && (m.stage === 'Early' || m.wave === 'Revival'));
    const peaks = metas.filter((m) => !m.long_running).map((m) => m.peak_day).filter((x) => x != null).sort((a, b) => a - b);
    const a7 = metas.map((m) => m.alive7).filter((x) => x != null);
    show(
      h('h1', {}, 'How memecoin metas live and die'),
      h('p', { class: 'lead' }, 'An automatic archive of narratives: days to peak, how many tokens survive, and when it is already late.'),
      h('div', { class: 'grid g4', style: 'margin-top:28px' },
        tile('Median days to peak (new metas)', peaks.length ? String(peaks[Math.floor(peaks.length / 2)]) : '—'),
        tile('Tokens still trading at day 7', a7.length ? pct(a7.reduce((x, y) => x + y, 0) / a7.length) : '—'),
        tile('Metas in the archive', String(metas.length)),
        tile('Tokens tracked', d && d.tracked_tokens != null ? d.tracked_tokens.toLocaleString('en-US') : '—')),
      h('div', { style: 'display:flex;flex-wrap:wrap;gap:8px;margin-top:32px' },
        [['all', 'All'], ['active', 'Active'], ['early', 'New or reviving'], ['dead', 'Dead or fading']].map(([id, label]) => h('a', { class: `pill ${filter === id ? 'on' : ''}`, href: `#/metas/${id}` }, label))),
      metas.length
        ? h('div', { class: 'table' }, h('div', { class: 'inner' },
            h('div', { class: 'tr head' }, ...['Meta', 'Stage', 'Tokens', 'Alive day 7', 'Peak', 'Lifespan', 'Grouping'].map((x) => h('span', {}, x))),
            metas.filter(keep).map((m) => h('a', { class: 'tr', href: `#/meta/${m.id}` },
              h('strong', {}, m.name), h('span', {}, metaBadge(m)),
              h('span', { class: 'mono' }, m.tokens.toLocaleString('en-US')), h('span', { class: 'mono' }, pct(m.alive7)),
              h('span', { class: 'mono' }, peakCell(m)),
              h('span', { class: 'mono' }, lifeCell(m)),
              h('span', { class: 'mono muted' }, matchCell(m))))))
        : h('div', { class: 'warn' }, 'The archive is filling up. Metas appear after the first nightly runs, once enough tokens with history are collected.'));
  }

  async function viewMeta(id) {
    const [d, cor] = await Promise.all([data('metas'), data('corridors')]);
    const m = ((d && d.metas) || []).find((x) => x.id === id);
    if (!m) { show(h('h1', {}, 'Meta not found'), h('p', { class: 'lead' }, 'It may have been merged into another meta.'), h('a', { href: '#/metas' }, '← All metas')); return; }
    const c = cor && cor.metas && cor.metas[id];
    const daily = m.daily || [];
    const peakI = m.peak_day != null ? m.peak_day : null;
    show(
      h('p', { style: 'margin:32px 0 0' }, h('a', { href: '#/metas' }, '← All metas')),
      h('div', { style: 'display:flex;flex-wrap:wrap;align-items:center;gap:14px;margin-top:8px' }, h('h1', { style: 'margin:0' }, m.name), metaBadge(m)),
      h('div', { class: 'chips' }, (m.terms || []).map((t) => h('span', { class: 'chip' }, t))),
      m.description ? h('p', { class: 'lead', style: 'margin-top:12px' }, m.description) : null,
      h('p', { class: 'muted small', style: 'margin:10px 0 0' }, m.source === 'dexscreener'
        ? 'Curated by DexScreener’s moderators, extended automatically'
        : `Grouped automatically · average match ${pct(m.conf_avg)} · ${pct(m.confirmed_share)} of tokens confirmed by visitors`),
      m.long_running ? h('div', { class: 'warn' }, `This meta started in ${monthYear(m.first_token_at)}, before the free data window, so instead of a peak day it gets a wave from the volume we record every night: Revival, Steady or Fading. ${m.wave ? '' : `Its wave appears after 8 nights of records (now ${m.recorded_days}).`}`) : null,
      h('div', { class: 'grid g6', style: 'margin-top:24px' },
        tile('Tokens', m.tokens.toLocaleString('en-US')), tile('Alive at day 7', pct(m.alive7)), tile('Alive at day 30', pct(m.alive30)),
        m.long_running ? tile('Wave', m.wave || 'reading') : tile('Peak', peakCell(m)),
        tile(m.long_running ? 'Running since' : 'Lifespan', m.long_running ? monthYear(m.first_token_at) : lifeCell(m)),
        m.long_running ? tile('24h volume', usd(m.vol24)) : tile('Leader appeared after', hours(m.lead_hours))),
      h('div', { class: 'card chart', style: 'margin-top:12px' },
        h('h2', {}, m.long_running ? 'Total daily volume, nights recorded so far' : 'Life cycle: total daily volume'),
        daily.length < 2
          ? h('p', { class: 'muted', style: 'margin:32px 0;text-align:center' }, 'Not enough nights recorded yet. The chart fills in as the site records this meta every night.')
          : lineChart({ len: daily.length, label: 'Daily volume of the meta relative to its highest day', lines: [{ values: daily, color: '#c6f432' }], marker: peakI != null ? { i: peakI, value: daily[peakI] } : null }),
        h('div', { class: 'scale' }, h('span', {}, m.daily_start ? m.daily_start : 'day 0'), h('span', { class: 'mid', style: 'color:var(--amber)' }, peakI != null ? `● peak: day ${peakI}` : ''), h('span', {}, m.long_running ? 'last night' : `day ${Math.max(0, daily.length - 1)}`))),
      c ? h('div', { class: 'card chart', style: 'margin-top:12px' },
        h('h2', {}, 'First 72 hours of a typical token in this meta'),
        lineChart({ len: 72, usd: true, label: 'Hourly volume corridor for tokens in this meta', band: { lo: c.p25, hi: c.p75 }, lines: [{ values: c.p50, color: '#8fa0b8', dash: '6 5', width: 2 }] }),
        h('div', { class: 'scale' }, h('span', {}, '0 h'), h('span', { class: 'mid' }, m.token_peak_window ? `typical token peak: ${m.token_peak_window[0]}–${m.token_peak_window[1]} h` : ''), h('span', {}, '72 h')),
        h('p', { class: 'muted small', style: 'margin:8px 0 0' }, `Based on ${c.n} tokens. Band = middle 50%, line = median, log scale.${c.preliminary ? ' Preliminary: few tokens so far.' : ''}`)) : null,
      h('a', { class: 'btn ghost', href: `#/compare?a=${id}`, style: 'display:inline-flex;align-items:center;text-decoration:none;margin-top:20px' }, 'Compare with another meta →'));
  }

  async function viewCompare(q) {
    const d = await data('metas');
    const metas = (d && d.metas) || [];
    if (metas.length < 2) { show(h('h1', {}, 'Compare two metas'), h('div', { class: 'warn' }, 'You need at least two metas in the archive to compare.')); return; }
    const a = metas.find((m) => m.id === q.get('a')) || metas[0];
    const b = metas.find((m) => m.id === q.get('b') && m.id !== a.id) || metas.find((m) => m.id !== a.id);
    const pick = (key) => (e) => { const p = new URLSearchParams({ a: a.id, b: b.id }); p.set(key, e.target.value); location.hash = `#/compare?${p}`; };
    const sel = (cur, key, color, label) => h('label', { class: 'small muted', style: 'display:flex;flex-direction:column;gap:6px' },
      h('span', {}, h('span', { style: `color:${color}` }, '━ '), label),
      h('select', { class: 'field', onchange: pick(key) }, metas.map((m) => h('option', { value: m.id, selected: m.id === cur.id }, m.name))));
    const len = Math.max(a.daily.length, b.daily.length, 2);
    const rows = [['Stage', stageText(a), stageText(b)], ['Tokens', a.tokens, b.tokens], ['Alive at day 7', pct(a.alive7), pct(b.alive7)], ['Alive at day 30', pct(a.alive30), pct(b.alive30)],
      ['Peak', peakCell(a), peakCell(b)],
      ['Lifespan', lifeCell(a), lifeCell(b)],
      ['24h volume', usd(a.vol24), usd(b.vol24)],
      ['Leader appeared after', hours(a.lead_hours), hours(b.lead_hours)]];
    show(
      h('h1', {}, 'Compare two metas'),
      h('div', { style: 'display:flex;flex-wrap:wrap;gap:16px;margin-top:24px' }, sel(a, 'a', '#c6f432', 'Meta A'), sel(b, 'b', '#6ec1ff', 'Meta B')),
      h('div', { class: 'card chart', style: 'margin-top:20px' },
        lineChart({ len, label: 'Daily volume of both metas relative to their peaks', lines: [{ values: a.daily, color: '#c6f432' }, { values: b.daily, color: '#6ec1ff', dash: '7 5' }] }),
        h('div', { class: 'scale' }, h('span', {}, 'day 0'), h('span', {}, 'shared day scale, each meta relative to its own peak'), h('span', {}, `day ${len - 1}`))),
      h('div', { class: 'table cmp' }, h('div', { class: 'inner' },
        h('div', { class: 'tr head' }, h('span', {}, 'Metric'), h('span', { style: 'color:var(--lime)' }, a.name), h('span', { style: 'color:var(--sky)' }, b.name)),
        rows.map(([k, x, y]) => h('div', { class: 'tr' }, h('span', { class: 'muted' }, k), h('span', { class: 'mono' }, x), h('span', { class: 'mono' }, y))))));
  }

  function viewTicker(q) {
    const input = h('input', { id: 'tk', placeholder: 'e.g. HIPPO', value: q || '', autocomplete: 'off' });
    const out = h('div');
    show(
      h('h1', {}, 'Check a ticker before you launch'),
      h('p', { class: 'lead' }, 'How many tokens already used this name, how many still trade, and which meta it lands in.'),
      h('label', { class: 'lbl', for: 'tk' }, 'Name or ticker'),
      h('form', { class: 'form', onsubmit: (e) => { e.preventDefault(); const v = input.value.trim(); if (v) location.hash = `#/ticker?q=${encodeURIComponent(v)}`; } }, input, h('button', { class: 'btn', type: 'submit' }, 'Check')),
      out);
    if (!q) return;
    out.append(h('div', { class: 'skeleton' }, 'Checking…'));
    api(`/api/ticker?q=${encodeURIComponent(q)}`).then((r) => {
      const meta = r.suggested || (r.metas[0] ? r.metas[0] : null);
      let verdict;
      if (!r.total) verdict = 'No tracked token has used this ticker. The name is free, but no history means no meta to ride.';
      else if (meta && (meta.stage === 'Cooling' || meta.stage === 'Dead')) verdict = `This ticker is taken ${r.total} times and its meta “${meta.name}” is ${meta.stage.toLowerCase()}. Tokens launched after a meta peaks rarely last a week.`;
      else if (meta) verdict = `The meta “${meta.name}” is still active (${meta.stage}), but ${r.total} tokens already used this ticker.`;
      else verdict = `${r.total} tracked tokens used this ticker, none tied to a known meta.`;
      out.replaceChildren(h('div', { class: 'card', style: 'margin-top:28px;max-width:820px' },
        h('div', { class: 'muted small' }, 'Result for ', h('span', { class: 'mono', style: 'color:var(--text)' }, r.q)),
        h('div', { class: 'grid g4' }, tile('Tokens with this ticker', String(r.total)), tile('Still trading', String(r.alive)), tile('Closest meta', meta ? meta.name : 'none'), tile('Meta stage', meta ? meta.stage : '—')),
        h('p', { style: 'margin:16px 0 0' }, verdict),
        meta ? h('a', { class: 'btn ghost', href: `#/meta/${meta.id}`, style: 'display:inline-flex;align-items:center;text-decoration:none;margin-top:12px' }, `Open meta “${meta.name}” →`) : null));
    }).catch((e) => out.replaceChildren(h('div', { class: 'err' }, e.message)));
  }

  // ---------- router ----------
  const TABS = [['#/', 'Check a contract', 'check'], ['#/metas', 'Metas', 'metas'], ['#/compare', 'Compare', 'compare'], ['#/ticker', 'Ticker check', 'ticker']];
  function route() {
    const raw = location.hash.replace(/^#/, '') || '/';
    const [path, qs] = raw.split('?');
    const parts = path.split('/').filter(Boolean);
    const q = new URLSearchParams(qs || '');
    const section = !parts.length || parts[0] === 'token' ? 'check' : parts[0] === 'meta' ? 'metas' : parts[0];
    document.querySelectorAll('nav.tabs a').forEach((a) => a.classList.toggle('on', a.dataset.s === section));
    window.scrollTo(0, 0);
    if (!parts.length) return viewCheck('');
    if (parts[0] === 'token') return viewCheck(decodeURIComponent(parts[1] || ''));
    if (parts[0] === 'metas') return viewMetas(parts[1] || 'all');
    if (parts[0] === 'meta') return viewMeta(decodeURIComponent(parts[1] || ''));
    if (parts[0] === 'compare') return viewCompare(q);
    if (parts[0] === 'ticker') return viewTicker(q.get('q') || '');
    return viewCheck('');
  }

  document.getElementById('tabs').replaceChildren(...TABS.map(([href, label, sKey]) => h('a', { class: 'pill', href, 'data-s': sKey }, label)));
  Promise.all([data('status'), data('model')]).then(([st, model]) => {
    const f = document.getElementById('foot-status');
    f.textContent = `Data updated ${ago(st && st.updated_at)}` + (model && model.auc ? ` · stage model AUC ${model.auc.toFixed(2)} on ${model.test_samples.toLocaleString('en-US')} recent samples` : ' · stage model: simple rule until enough history');
  });
  window.addEventListener('hashchange', route);
  route();
})();
