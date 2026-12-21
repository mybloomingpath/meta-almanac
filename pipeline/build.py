"""Build the site's data files: metas.json (archive + stats) and corridors.json."""
from __future__ import annotations

import json
from collections import defaultdict
from datetime import datetime, timezone

import numpy as np

from common import STATE_DIR, WEB_DATA, D1, log, now, read_json, write_json
from features import HOURS, log1p10

MIN_CORRIDOR_TOKENS = 8
ALIVE_USD = 1000  # "still trading" = at least $1k volume in a day


def _day(ts: int) -> str:
    return datetime.fromtimestamp(ts, tz=timezone.utc).strftime("%Y-%m-%d")


def _pct(vals: list[float], q: float) -> float:
    return round(float(np.percentile(vals, q)), 3)


def record_meta_daily(db: D1) -> None:
    """Today's total 24h volume per meta, from tokens up to 35 days old."""
    t = now()
    rows = db.query(
        "SELECT meta_id, SUM(COALESCE(vol24, 0)) AS vol, COUNT(*) AS n FROM tokens "
        "WHERE meta_id IS NOT NULL AND COALESCE(pair_created_at, first_seen) > ? GROUP BY meta_id", [t - 35 * 86400])
    db.insert_many("meta_daily", ["meta_id", "day", "vol", "tokens"],
                   [(r["meta_id"], _day(t), float(r["vol"] or 0), int(r["n"])) for r in rows],
                   "ON CONFLICT(meta_id, day) DO UPDATE SET vol = excluded.vol, tokens = excluded.tokens")


def meta_stage(daily: list[float]) -> tuple[str, int | None, int | None]:
    """(stage, peak_day, lifespan_days) from a meta's daily volume series."""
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


def run(db: D1) -> dict:
    t = now()
    record_meta_daily(db)
    state = read_json(STATE_DIR / "metas.json", {"metas": {}})
    names = {k: v.get("name", k) for k, v in state["metas"].items()}
    terms = {k: v.get("terms", []) for k, v in state["metas"].items()}
    extra = {k: {"source": v.get("source", "auto"), "description": v.get("description") or None} for k, v in state["metas"].items()}

    toks = db.select_all(
        "SELECT t.address, t.meta_id, t.meta_conf, t.pinned, t.pair_created_at, t.first_seen, t.vol24, t.vol24_d7, t.vol24_d30, "
        "t.liquidity_usd, s.hourly, s.daily FROM tokens t LEFT JOIN series s ON s.address = t.address "
        "WHERE t.meta_id IS NOT NULL OR s.hourly IS NOT NULL ORDER BY t.address")
    md = db.select_all("SELECT meta_id, day, vol FROM meta_daily ORDER BY meta_id, day")
    daily_rec: dict[str, dict[str, float]] = defaultdict(dict)
    for r in md:
        daily_rec[r["meta_id"]][r["day"]] = r["vol"]

    by_meta: dict[str, list[dict]] = defaultdict(list)
    all_hourly: list[list[float]] = []
    for r in toks:
        r["hourly"] = json.loads(r["hourly"]) if r["hourly"] else None
        r["daily"] = json.loads(r["daily"]) if r["daily"] else None
        r["hourly"] = r["hourly"] or None  # [] = provider had no data
        r["daily"] = r["daily"] or None
        if r["hourly"]:
            all_hourly.append(r["hourly"])
        if r["meta_id"] in names:
            by_meta[r["meta_id"]].append(r)

    def corridor(series_list: list[list[float]]) -> dict | None:
        if len(series_list) < MIN_CORRIDOR_TOKENS:
            return None
        out = {"p25": [], "p50": [], "p75": [], "n": len(series_list)}
        for h in range(HOURS):
            vals = [log1p10(s[h]) for s in series_list if len(s) > h]
            for q, k in ((25, "p25"), (50, "p50"), (75, "p75")):
                out[k].append(_pct(vals, q) if len(vals) >= MIN_CORRIDOR_TOKENS else None)
        return out

    def peak_window(series_list: list[list[float]]) -> list[int] | None:
        peaks = [int(np.argmax(s[:HOURS])) for s in series_list if max(s[:HOURS]) > 0]
        if len(peaks) < MIN_CORRIDOR_TOKENS:
            return None
        return [int(np.percentile(peaks, 25)), int(np.percentile(peaks, 75))]

    corridors = {"hours": HOURS, "generated_at": t, "global": corridor(all_hourly), "metas": {}}
    metas_out = []
    for mid, members in by_meta.items():
        first = min((m["pair_created_at"] or m["first_seen"]) for m in members)
        hourly = [m["hourly"] for m in members if m["hourly"]]
        c = corridor(hourly)
        if c:
            corridors["metas"][mid] = c

        # Daily meta volume: nightly records, backfilled from token series before recording began.
        n_days = int((t - first) // 86400) + 1
        series = [0.0] * n_days
        for m in members:
            c0 = m["pair_created_at"] or m["first_seen"]
            off = int((c0 - first) // 86400)
            src = m["daily"] or ([sum(m["hourly"][i:i + 24]) for i in range(0, len(m["hourly"]), 24)] if m["hourly"] else [])
            for i, v in enumerate(src):
                if 0 <= off + i < n_days:
                    series[off + i] += v
        for day, vol in daily_rec.get(mid, {}).items():
            i = int((datetime.strptime(day, "%Y-%m-%d").replace(tzinfo=timezone.utc).timestamp() - (first - first % 86400)) // 86400)
            if 0 <= i < n_days:
                series[i] = max(series[i], vol)
        stage, peak_day, lifespan = meta_stage(series)
        top = max(series) if series and max(series) > 0 else 1

        aged7 = [m for m in members if (t - (m["pair_created_at"] or m["first_seen"])) >= 9 * 86400]
        aged30 = [m for m in members if (t - (m["pair_created_at"] or m["first_seen"])) >= 33 * 86400]
        alive = lambda lst, col, di: [m for m in lst if (m[col] if m[col] is not None else (m["daily"][di] if m["daily"] and len(m["daily"]) > di else 0)) >= ALIVE_USD]
        leader = max(members, key=lambda m: (sum(m["hourly"]) if m["hourly"] else 0) + (m["vol24"] or 0))
        lead_h = int(((leader["pair_created_at"] or leader["first_seen"]) - first) // 3600)

        metas_out.append({
            "id": mid,
            "name": names.get(mid, mid),
            **extra.get(mid, {"source": "auto", "description": None}),
            "terms": terms.get(mid, []),
            "stage": stage,
            "tokens": len(members),
            "first_token_at": first,
            "age_days": round((t - first) / 86400, 1),
            "peak_day": peak_day,
            "lifespan_days": lifespan,
            "alive7": round(len(alive(aged7, "vol24_d7", 7)) / len(aged7), 3) if len(aged7) >= 5 else None,
            "alive30": round(len(alive(aged30, "vol24_d30", 30)) / len(aged30), 3) if len(aged30) >= 5 else None,
            "lead_hours": lead_h,
            "conf_avg": round(float(np.mean([m["meta_conf"] or 0 for m in members])), 2),
            "confirmed_share": round(sum(1 for m in members if m["pinned"]) / len(members), 3),
            "token_peak_window": peak_window(hourly),
            "daily": [round(v / top, 3) for v in series[:120]],
            "vol24": round(sum(m["vol24"] or 0 for m in members if (t - (m["pair_created_at"] or m["first_seen"])) < 35 * 86400)),
        })

    finished = [m["peak_day"] for m in metas_out if m["stage"] in ("Cooling", "Dead") and m["peak_day"] is not None]
    peaks_h = [int(np.argmax(s[:HOURS])) for s in all_hourly if max(s[:HOURS]) > 0]
    order = {"Early": 0, "Peak": 1, "Cooling": 2, "Dead": 3}
    metas_out.sort(key=lambda m: (order[m["stage"]], -m["vol24"], -m["tokens"]))
    out = {
        "generated_at": t,
        "peak_window": [int(np.percentile(finished, 25)), int(np.percentile(finished, 75))] if len(finished) >= 3 else None,
        "token_peak_window": [int(np.percentile(peaks_h, 25)), int(np.percentile(peaks_h, 75))] if len(peaks_h) >= MIN_CORRIDOR_TOKENS else None,
        "tracked_tokens": len(toks),
        "metas": metas_out,
    }
    write_json(WEB_DATA / "metas.json", out)
    write_json(WEB_DATA / "corridors.json", corridors)
    log.info("build: %s metas, %s tokens with history, %s meta corridors", len(metas_out), len(all_hourly), len(corridors["metas"]))
    return {"metas": len(metas_out), "series": len(all_hourly)}
