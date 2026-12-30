"""Build the site's data files: metas.json (archive + stats) and corridors.json.

Two kinds of meta:
- Young metas (first token under 30 days ago): we have their whole history, so
  they get a life-cycle stage (Early / Peak / Cooling / Dead), peak day and lifespan.
- Long-running metas (first token 30+ days ago, often years): their early history
  is beyond the free data window, so they get a "wave" instead, from the volume
  the site records every night: Revival / Steady / Fading.
"""
from __future__ import annotations

import json
import re
from collections import defaultdict
from datetime import datetime, timezone

import numpy as np

from common import STATE_DIR, WEB_DATA, D1, log, now, read_json, write_json
from features import HOURS, log1p10

DAYS = 30  # daily view: first 30 days of a token

MIN_CORRIDOR_TOKENS = 8
COHORT_MIN = 30          # launch-cohort corridor once this many tokens were found young
ALIVE_MIN = 20           # survival shares only from at least this many tokens found at launch
ALIVE_USD = 1000         # "still trading" = at least $1k volume in a day
LONG_RUNNING_DAYS = 30
WAVE_MIN_DAYS = 8        # nightly records needed before a wave is shown
FRESH_S = 2 * 86400      # a token's 24h volume counts if refreshed within this window


def _day(ts: int) -> str:
    return datetime.fromtimestamp(ts, tz=timezone.utc).strftime("%Y-%m-%d")


def _pct(vals: list[float], q: float) -> float:
    return round(float(np.percentile(vals, q)), 3)


def record_meta_daily(db: D1) -> None:
    """Tonight's total 24h volume per meta, from tokens whose volume was refreshed recently."""
    t = now()
    rows = db.query(
        "SELECT meta_id, SUM(COALESCE(vol24, 0)) AS vol, COUNT(*) AS n FROM tokens "
        "WHERE meta_id IS NOT NULL AND excluded = 0 AND vol24_at > ? GROUP BY meta_id", [t - FRESH_S])
    db.insert_many("meta_daily", ["meta_id", "day", "vol", "tokens"],
                   [(r["meta_id"], _day(t), float(r["vol"] or 0), int(r["n"])) for r in rows],
                   "ON CONFLICT(meta_id, day) DO UPDATE SET vol = excluded.vol, tokens = excluded.tokens")


def meta_stage(daily: list[float]) -> tuple[str, int | None, int | None]:
    """(stage, peak_day, lifespan_days) for a young meta from its full daily volume series."""
    if not daily or max(daily) <= 0:
        return "Early", None, None
    peak = int(np.argmax(daily))
    top = daily[peak]
    cur = daily[-1]
    age = len(daily) - 1
    if peak >= age - 1 and age <= 3:
        return "Early", peak, None
    if len(daily) >= peak + 4 and all(v < 0.1 * top for v in daily[-3:]):
        last = max(i for i, v in enumerate(daily) if v >= 0.1 * top)
        return "Dead", peak, last + 1
    if cur >= 0.5 * top:
        return "Peak", peak, None
    return "Cooling", peak, None


def meta_wave(recorded: list[float]) -> str | None:
    """Revival / Steady / Fading: last 7 nights vs the up-to-30 nights before them."""
    if len(recorded) < WAVE_MIN_DAYS:
        return None
    last = float(np.mean(recorded[-7:]))
    prev = float(np.mean(recorded[-37:-7]))
    if prev <= 0:
        return "Revival" if last > 0 else "Fading"
    r = last / prev
    return "Revival" if r >= 1.3 else "Fading" if r <= 0.7 else "Steady"


def _share_alive(members: list[dict], col: str, day_i: int, min_age_d: int, t: int):
    """Share of tokens still trading at a given age. Only tokens found within 2 days of launch
    count: famous survivors added later would make it look like nothing ever dies."""
    known, alive = 0, 0
    for m in members:
        if not m.get("young"):
            continue
        if (t - (m["pair_created_at"] or m["first_seen"])) < min_age_d * 86400:
            continue
        v = m[col] if m[col] is not None else (m["daily"][day_i] if m["daily"] and len(m["daily"]) > day_i else None)
        if v is None:
            continue  # we never saw this token at that age: unknown, not dead
        known += 1
        alive += v >= ALIVE_USD
    return (round(alive / known, 3), known) if known >= ALIVE_MIN else (None, known)


STARTS_COHORT_MIN = 50  # examples only from tokens found at launch once there are this many


def similar_starts(toks: list[dict], t: int) -> dict:
    """Compact first-72-hour volume curves (log10, x10, ints) plus what happened next,
    for the check page's "Tokens that started like this one"."""
    with_h = [r for r in toks if r["hourly"] and max(r["hourly"][:HOURS]) > 0]
    young = [r for r in with_h if r["young"]]
    pool = young if len(young) >= STARTS_COHORT_MIN else with_h
    rows = []
    for r in pool:
        h = r["hourly"][:HOURS]
        peak24 = best_day(r)
        peak_h = int(np.argmax(h))
        fresh = (r["vol24_at"] or 0) > t - FRESH_S
        now24 = r["vol24"] if fresh else None
        status = "rugged" if r["rugged_at"] else ("unknown" if now24 is None else ("dead" if now24 < ALIVE_USD else "trading"))
        rows.append({
            "a": r["address"], "s": (r.get("symbol") or "")[:20], "m": r["meta_id"],
            "c": r["pair_created_at"] or r["first_seen"],
            "h": [int(round(log1p10(v) * 10)) for v in h],
            "p24": round(peak24), "ph": peak_h, "v24": None if now24 is None else round(now24), "st": status,
        })
    return {"generated_at": t, "basis": "launch cohort" if pool is young else "all tracked tokens", "tokens": rows}


MEMBERS_MAX = 100  # tokens listed per meta page


def best_day(r: dict) -> float | None:
    """The busiest 24 hours the archive knows of, at any age: the launch hours (rolling 24h),
    the first 30 daily candles, and every nightly 24h-volume reading."""
    cands = []
    h = r["hourly"][:HOURS] if r["hourly"] else None
    if h and max(h) > 0:
        cands.append(max(sum(h[i:i + 24]) for i in range(max(1, len(h) - 23))))
    if r["daily"]:
        cands.append(max(r["daily"]))
    cands += [r.get("vol24_peak") or 0, r.get("vol24_d7") or 0, r.get("vol24_d30") or 0]
    best = max(cands) if cands else 0
    return best or None


def _words(text: str) -> set[str]:
    text = re.sub(r"([a-z])([A-Z])", r"\1 \2", text or "").lower()
    return {w for w in re.split(r"[^a-z0-9]+", text) if len(w) >= 2}


def member_list(members: list[dict], keywords: dict, t: int) -> list[dict]:
    """The meta page's token table: who is in the meta, why, and what happened to them."""
    out = []
    for r in members:
        p24 = best_day(r)
        fresh = (r["vol24_at"] or 0) > t - FRESH_S
        now24 = r["vol24"] if fresh else None
        if p24 and now24:
            p24 = max(p24, now24)
        status = "rugged" if r["rugged_at"] else ("unknown" if now24 is None else ("dead" if now24 < ALIVE_USD else "trading"))
        src = r.get("meta_source") or ("votes" if r["pinned"] else "model")
        matched = []
        if src == "model" and keywords:
            tw = _words(f"{r.get('name') or ''} {r.get('symbol') or ''} {r.get('description') or ''}")
            matched = [w for w, _ in sorted(keywords.items(), key=lambda kv: -kv[1]) if w in tw][:3]
        created = r["pair_created_at"] or r["first_seen"]
        out.append({
            "a": r["address"], "s": (r.get("symbol") or "")[:20], "n": (r.get("name") or "")[:60],
            "how": src, "conf": r["meta_conf"], "words": matched,
            "age_d": int((t - created) // 86400) if created else None,
            "p24": round(p24) if p24 else None, "v24": None if now24 is None else round(now24), "st": status,
        })
    # Busiest first: the launch's best day, else today's volume.
    out.sort(key=lambda x: -(x["p24"] or x["v24"] or 0))
    return out[:MEMBERS_MAX]


def run(db: D1) -> dict:
    t = now()
    record_meta_daily(db)
    state = read_json(STATE_DIR / "metas.json", {"metas": {}})
    names = {k: v.get("name", k) for k, v in state["metas"].items()}
    terms = {k: v.get("terms", []) for k, v in state["metas"].items()}
    extra = {k: {"source": v.get("source", "auto"), "description": v.get("description") or None} for k, v in state["metas"].items()}

    toks = db.select_all(
        "SELECT t.address, t.symbol, t.name, t.description, t.meta_source, t.meta_id, t.meta_conf, t.pinned, t.pair_created_at, t.first_seen, t.source, t.vol24, t.vol24_at, "
        "t.vol24_d7, t.vol24_d30, t.liquidity_usd, t.rugged_at, t.vol24_peak, s.hourly, s.daily FROM tokens t LEFT JOIN series s ON s.address = t.address "
        "WHERE t.excluded = 0 AND (t.meta_id IS NOT NULL OR s.hourly IS NOT NULL) ORDER BY t.address")
    md = db.select_all("SELECT meta_id, day, vol FROM meta_daily ORDER BY meta_id, day")
    daily_rec: dict[str, dict[str, float]] = defaultdict(dict)
    for r in md:
        daily_rec[r["meta_id"]][r["day"]] = r["vol"]

    by_meta: dict[str, list[dict]] = defaultdict(list)
    all_hourly: list[list[float]] = []
    cohort_hourly: list[list[float]] = []
    all_daily: list[list[float]] = []
    cohort_daily: list[list[float]] = []
    for r in toks:
        r["hourly"] = (json.loads(r["hourly"]) if r["hourly"] else None) or None  # [] = provider had no data
        r["daily"] = (json.loads(r["daily"]) if r["daily"] else None) or None
        created = r["pair_created_at"] or r["first_seen"]
        # found within 2 days of launch, before anyone knew whether it would survive
        young_found = r["source"] == "discovery" and r["first_seen"] - created < 2 * 86400
        r["young"] = young_found
        if r["rugged_at"]:
            pass  # liquidity pulled: its chart says nothing about how real launches behave
        elif r["hourly"]:
            all_hourly.append(r["hourly"])
            if young_found:
                cohort_hourly.append(r["hourly"])
        if r["daily"] and not r["rugged_at"]:
            all_daily.append(r["daily"])
            if young_found:
                cohort_daily.append(r["daily"])
        if r["meta_id"] in names:
            by_meta[r["meta_id"]].append(r)

    def corridor(series_list: list[list[float]], length: int = HOURS) -> dict | None:
        if len(series_list) < MIN_CORRIDOR_TOKENS:
            return None
        out = {"p25": [], "p50": [], "p75": [], "n": len(series_list)}
        for h in range(length):
            vals = [log1p10(s[h]) for s in series_list if len(s) > h]
            for q, k in ((25, "p25"), (50, "p50"), (75, "p75")):
                out[k].append(_pct(vals, q) if len(vals) >= MIN_CORRIDOR_TOKENS else None)
        return out

    def peak_window(series_list: list[list[float]], length: int = HOURS) -> list[int] | None:
        peaks = [int(np.argmax(s[:length])) for s in series_list if max(s[:length]) > 0]
        if len(peaks) < MIN_CORRIDOR_TOKENS:
            return None
        return [int(np.percentile(peaks, 25)), int(np.percentile(peaks, 75))]

    # Corridor from tokens found at launch (fair: includes the ones that died); until there are
    # enough of them, all tracked tokens, which lean towards survivors, flagged as preliminary.
    use_cohort = len(cohort_hourly) >= COHORT_MIN
    g = corridor(cohort_hourly if use_cohort else all_hourly)
    if g:
        g.update(basis="launch cohort" if use_cohort else "all tracked tokens", preliminary=not use_cohort)
    use_cohort_d = len(cohort_daily) >= COHORT_MIN
    gd = corridor(cohort_daily if use_cohort_d else all_daily, DAYS)
    if gd:
        gd.update(basis="launch cohort" if use_cohort_d else "all tracked tokens", preliminary=not use_cohort_d)
    corridors = {"hours": HOURS, "days": DAYS, "generated_at": t, "global": g, "metas": {}, "daily_global": gd, "daily_metas": {}}

    kw = (read_json(WEB_DATA / "keywords.json", {}) or {}).get("metas", {})
    metas_out = []
    for mid, members in by_meta.items():
        first = min((m["pair_created_at"] or m["first_seen"]) for m in members)
        age_days = (t - first) / 86400
        long_running = age_days > LONG_RUNNING_DAYS
        hourly = [m["hourly"] for m in members if m["hourly"] and not m["rugged_at"]]
        c = corridor(hourly)
        if c:
            c.update(basis="this meta", preliminary=len(hourly) < COHORT_MIN)
            corridors["metas"][mid] = c
        dailies = [m["daily"] for m in members if m["daily"] and not m["rugged_at"]]
        cd = corridor(dailies, DAYS)
        if cd:
            cd.update(basis="this meta", preliminary=len(dailies) < COHORT_MIN)
            corridors["daily_metas"][mid] = cd

        rec_days = sorted(daily_rec.get(mid, {}).items())
        recorded = [v for _, v in rec_days]

        if long_running:
            stage, peak_day, lifespan = "Long-running", None, None
            wave = meta_wave(recorded)
            chart = recorded[-120:]
            chart_start = rec_days[-len(chart)][0] if chart else None
            lead_h = None
        else:
            wave = None
            n_days = int((t - first) // 86400) + 1
            series = [0.0] * n_days
            for m in members:
                c0 = m["pair_created_at"] or m["first_seen"]
                off = int((c0 - first) // 86400)
                src = m["daily"] or ([sum(m["hourly"][i:i + 24]) for i in range(0, len(m["hourly"]), 24)] if m["hourly"] else [])
                for i, v in enumerate(src):
                    if 0 <= off + i < n_days:
                        series[off + i] += v
            for day, vol in rec_days:
                i = int((datetime.strptime(day, "%Y-%m-%d").replace(tzinfo=timezone.utc).timestamp() - (first - first % 86400)) // 86400)
                if 0 <= i < n_days:
                    series[i] = max(series[i], vol)
            stage, peak_day, lifespan = meta_stage(series)
            chart, chart_start = series[:120], _day(first)
            leader = max(members, key=lambda m: (sum(m["hourly"]) if m["hourly"] else 0) + (m["vol24"] or 0))
            lead_h = int(((leader["pair_created_at"] or leader["first_seen"]) - first) // 3600)
        top = max(chart) if chart and max(chart) > 0 else 1

        def share_alive(col: str, day_i: int, min_age_d: int):
            return _share_alive(members, col, day_i, min_age_d, t)

        alive7, n7 = share_alive("vol24_d7", 7, 9)
        alive30, n30 = share_alive("vol24_d30", 30, 33)
        fresh = [m for m in members if (m["vol24_at"] or 0) > t - FRESH_S]
        metas_out.append({
            "id": mid,
            "name": names.get(mid, mid),
            **extra.get(mid, {"source": "auto", "description": None}),
            "terms": terms.get(mid, []),
            "stage": stage,
            "wave": wave,
            "long_running": long_running,
            "tokens": len(members),
            "members": member_list(members, kw.get(mid, {}), t),
            "first_token_at": first,
            "age_days": round(age_days, 1),
            "peak_day": peak_day,
            "lifespan_days": lifespan,
            "alive7": alive7, "alive7_n": n7,
            "alive30": alive30, "alive30_n": n30,
            "lead_hours": lead_h,
            "conf_avg": round(float(np.mean([m["meta_conf"] or 0 for m in members])), 2),
            "confirmed_share": round(sum(1 for m in members if m["pinned"]) / len(members), 3),
            "token_peak_window": peak_window(hourly),
            "token_peak_window_days": peak_window(dailies, DAYS),
            "daily": [round(v / top, 3) for v in chart],
            "daily_start": chart_start,
            "daily_kind": "since tracking began" if long_running else "since the first token",
            "recorded_days": len(recorded),
            "vol24": round(sum(m["vol24"] or 0 for m in fresh)),
        })

    young_done = [m["peak_day"] for m in metas_out if m["stage"] in ("Cooling", "Dead") and m["peak_day"] is not None]
    peaks_h = [int(np.argmax(s[:HOURS])) for s in (cohort_hourly if use_cohort else all_hourly) if max(s[:HOURS]) > 0]
    order = {"Early": 0, "Peak": 1, "Long-running": 2, "Cooling": 3, "Dead": 4}
    wave_order = {"Revival": 0, "Steady": 1, None: 2, "Fading": 3}
    metas_out.sort(key=lambda m: (order[m["stage"]], wave_order.get(m["wave"], 2), -m["vol24"], -m["tokens"]))
    n_tracked = db.select_all("SELECT COUNT(*) AS n FROM tokens WHERE excluded = 0")[0]["n"]
    n_unsorted = db.select_all("SELECT COUNT(*) AS n FROM tokens WHERE excluded = 0 AND meta_id IS NULL")[0]["n"]
    # How many launches had their liquidity pulled: only tokens found at launch, at least 2 days old.
    fate = db.select_all(
        "SELECT COUNT(*) AS n, SUM(CASE WHEN rugged_at IS NOT NULL THEN 1 ELSE 0 END) AS rugged FROM tokens "
        "WHERE excluded = 0 AND source = 'discovery' AND first_seen - COALESCE(pair_created_at, first_seen) < 172800 "
        "AND COALESCE(pair_created_at, first_seen) < ?", [t - 2 * 86400])[0]
    n_fate = fate["n"] or 0
    rug_share = round((fate["rugged"] or 0) / n_fate, 3) if n_fate >= ALIVE_MIN else None
    write_json(WEB_DATA / "starts.json", similar_starts(toks, t))
    g_alive7, g_n7 = _share_alive(toks, "vol24_d7", 7, 9, t)
    out = {
        "generated_at": t,
        "peak_window": [int(np.percentile(young_done, 25)), int(np.percentile(young_done, 75))] if len(young_done) >= 3 else None,
        "token_peak_window": [int(np.percentile(peaks_h, 25)), int(np.percentile(peaks_h, 75))] if len(peaks_h) >= MIN_CORRIDOR_TOKENS else None,
        "token_peak_window_days": peak_window(cohort_daily if use_cohort_d else all_daily, DAYS),
        "tracked_tokens": n_tracked,
        "alive7": g_alive7, "alive7_n": g_n7,
        "unsorted_tokens": n_unsorted,
        "rugged_share": rug_share, "rugged_n": n_fate,
        "metas": metas_out,
    }
    write_json(WEB_DATA / "metas.json", out)
    write_json(WEB_DATA / "corridors.json", corridors)
    log.info("build: %s metas (%s long-running), %s tokens with history (%s launch cohort), %s meta corridors",
             len(metas_out), sum(m["long_running"] for m in metas_out), len(all_hourly), len(cohort_hourly), len(corridors["metas"]))
    return {"metas": len(metas_out), "series": len(all_hourly), "cohort": len(cohort_hourly), "daily_series": len(all_daily)}
