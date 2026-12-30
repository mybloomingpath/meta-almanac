"""Collect data: discover new pools, enrich tokens, refresh live stats, fetch history.

Provider budget per token over its whole life: ~2 GeckoTerminal calls
(one hourly-history call at 5+ days old, one daily-history call at 36+ days old),
plus DexScreener batch refreshes (30 tokens per call).
"""
from __future__ import annotations

import json

from common import CHAINS, DEX, EVM_CHAINS, GT, WEB_DATA, D1, Http, env_int, log, now, write_json
from features import SERIES_HOURS

MIN_LIQ = env_int("MIN_LIQUIDITY_USD", 10000)
DAILY_DAYS = 37


def discover(db: D1, http: Http, pages: int = 2) -> int:
    """New and trending pools from GeckoTerminal with real liquidity."""
    rows, t = [], now()
    trending: list[str] = []
    for chain in CHAINS:
        for kind in ("new_pools", "trending_pools"):
            for page in range(1, pages + 1):
                body = http.get(f"{GT}/networks/{chain}/{kind}?page={page}&include=base_token")
                if not body:
                    continue
                tokens = {i["id"]: i.get("attributes", {}) for i in body.get("included", []) if i.get("type") == "token"}
                for p in body.get("data", []):
                    a = p.get("attributes", {})
                    liq = float(a.get("reserve_in_usd") or 0)
                    if liq < MIN_LIQ:
                        continue
                    rel = (p.get("relationships", {}).get("base_token", {}).get("data") or {}).get("id", "")
                    tok = tokens.get(rel, {})
                    addr = tok.get("address") or rel.split("_", 1)[-1]
                    if not addr:
                        continue
                    if chain in EVM_CHAINS:
                        addr = addr.lower()
                    if kind == "trending_pools" and addr not in trending:
                        trending.append(addr)
                    created = a.get("pool_created_at")
                    created_ts = _iso_ts(created) if created else None
                    rows.append((addr, chain, a.get("address"), tok.get("name"), tok.get("symbol"), created_ts, t, "discovery", liq,
                                 float(a.get("market_cap_usd") or a.get("fdv_usd") or 0) or None,
                                 float((a.get("volume_usd") or {}).get("h24") or 0) or None))
    # Coverage: how many of the current trending tokens (with real liquidity) the archive already had.
    known = set()
    for i in range(0, len(trending), 90):
        part = trending[i:i + 90]
        known |= {r["address"] for r in db.select_all(
            f"SELECT address FROM tokens WHERE address IN ({','.join('?' * len(part))})", part)}
    if trending:
        cov = {"measured_at": t, "trending": len(trending), "already_in_archive": len(known & set(trending))}
        write_json(WEB_DATA / "coverage.json", cov)
        log.info("discover: coverage %s of %s trending tokens were already in the archive", cov["already_in_archive"], cov["trending"])
    db.insert_many(
        "tokens",
        ["address", "chain", "pair_address", "name", "symbol", "pair_created_at", "first_seen", "source", "liquidity_usd", "market_cap", "vol24"],
        rows,
        "ON CONFLICT(address) DO NOTHING",
    )
    log.info("discover: %s pools with liquidity >= $%s", len(rows), MIN_LIQ)
    return len(rows)


RUG_LEFT = 0.10  # liquidity below 10% of its peak = liquidity pulled ("rug")


def rug_check(r: dict, liq: float, t: int) -> tuple[float, int | None]:
    """Highest liquidity seen so far, and when the token was first seen with most of it gone."""
    peak = max(r.get("liq_peak") or 0, r.get("liquidity_usd") or 0, liq)
    rugged = r.get("rugged_at")
    if rugged is None and peak >= MIN_LIQ and liq < RUG_LEFT * peak:
        rugged = t
    return peak, rugged


def refresh(db: D1, http: Http) -> int:
    """DexScreener batch refresh (30 per call) for tokens up to 35 days old:
    best pair, name, links, liquidity, market cap, 24h volume; records d7/d30 volume."""
    t = now()
    toks = db.select_all(
        "SELECT address, chain, pair_created_at, first_seen, vol24_d7, vol24_d30, meta_id, liquidity_usd, liq_peak, rugged_at, vol24, vol24_peak FROM tokens "
        "WHERE excluded = 0 AND COALESCE(pair_created_at, first_seen) > ? ORDER BY address", [t - 35 * 86400])
    # Tokens in a meta, whatever their age: the meta's nightly volume (its "wave") is built from them.
    toks += db.select_all(
        "SELECT address, chain, pair_created_at, first_seen, vol24_d7, vol24_d30, meta_id, liquidity_usd, liq_peak, rugged_at, vol24, vol24_peak FROM tokens "
        "WHERE excluded = 0 AND meta_id IS NOT NULL ORDER BY address")
    toks += db.query(
        "SELECT address, chain, pair_created_at, first_seen, vol24_d7, vol24_d30, meta_id, liquidity_usd, liq_peak, rugged_at, vol24, vol24_peak FROM tokens "
        "WHERE excluded = 0 AND vol24_d30 IS NULL AND COALESCE(pair_created_at, first_seen) BETWEEN ? AND ? LIMIT 3000",
        [t - 33 * 86400, t - 29 * 86400])
    # Young tokens and meta members every night; other 10-35 day olds every third night (keeps D1 writes low).
    day = t // 86400
    toks = [r for r in toks
            if r["meta_id"] or (t - (r["pair_created_at"] or r["first_seen"])) < 10 * 86400
            or r["vol24_d30"] is None and (t - (r["pair_created_at"] or r["first_seen"])) >= 29 * 86400
            or (sum(map(ord, r["address"])) + day) % 3 == 0]
    by_chain: dict[str, list[dict]] = {}
    for r in toks:
        by_chain.setdefault(r["chain"], []).append(r)
    updates, gone = [], []
    for chain, lst in by_chain.items():
        seen = set()
        lst = [r for r in lst if not (r["address"] in seen or seen.add(r["address"]))]
        for i in range(0, len(lst), 30):
            batch = lst[i:i + 30]
            pairs = http.get(f"{DEX}/tokens/v1/{chain}/{','.join(r['address'] for r in batch)}") or []
            best: dict[str, dict] = {}
            for p in pairs:
                if p.get("chainId") != chain:
                    continue
                a = (p.get("baseToken") or {}).get("address", "")
                a = a.lower() if chain in EVM_CHAINS else a
                if a and ((p.get("liquidity") or {}).get("usd") or 0) >= ((best.get(a, {}).get("liquidity") or {}).get("usd") or 0):
                    best[a] = p
            for r in batch:
                p = best.get(r["address"])
                if not p:
                    # Every pool gone while the rest of the batch answered: liquidity was pulled.
                    if pairs and r.get("rugged_at") is None and (r.get("liq_peak") or r.get("liquidity_usd") or 0) >= MIN_LIQ:
                        gone.append((r["address"], 0.0, t))
                    continue
                created = int((p.get("pairCreatedAt") or 0) / 1000) or r["pair_created_at"]
                vol24 = float((p.get("volume") or {}).get("h24") or 0)
                age_d = (t - (created or r["first_seen"])) / 86400
                d7 = r["vol24_d7"] if r["vol24_d7"] is not None else (vol24 if 7 <= age_d < 9 else None)
                d30 = r["vol24_d30"] if r["vol24_d30"] is not None else (vol24 if 30 <= age_d < 33 else None)
                liq = float((p.get("liquidity") or {}).get("usd") or 0)
                peak, rugged = rug_check(r, liq, t)
                info = p.get("info") or {}
                links = " ".join([w.get("url", "") for w in info.get("websites") or []] + [s.get("handle") or s.get("url", "") for s in info.get("socials") or []]).strip()
                updates.append((r["address"], p.get("pairAddress"), (p.get("baseToken") or {}).get("name"), (p.get("baseToken") or {}).get("symbol"),
                                links or None, created, liq, p.get("marketCap") or p.get("fdv"), vol24, d7, d30, t, t, peak, rugged, max(r.get("vol24_peak") or 0, r.get("vol24") or 0, vol24 or 0) or None,
                                1 if (info.get("imageUrl") or info.get("websites")) else 0))
    db.update_many("tokens", "address",
                   ["pair_address", "name", "symbol", "links", "pair_created_at", "liquidity_usd", "market_cap", "vol24", "vol24_d7", "vol24_d30", "enriched_at", "vol24_at",
                    "liq_peak", "rugged_at", "vol24_peak", "dex_paid"],
                   updates)
    db.update_many("tokens", "address", ["liquidity_usd", "rugged_at"], gone)
    log.info("refresh: updated %s of %s tokens, %s with every pool gone (%s flagged as rugged so far)", len(updates), len(toks), len(gone), sum(1 for u in updates if u[-3]))
    return len(updates)


def describe(db: D1, http: Http) -> int:
    """Token descriptions from GeckoTerminal (1 call each) for liquid tokens that lack one."""
    limit = env_int("DESCRIBE_MAX", 120)
    toks = db.query(
        "SELECT address, chain FROM tokens WHERE description IS NULL AND liquidity_usd >= ? "
        "ORDER BY (source = 'user') DESC, liquidity_usd DESC LIMIT ?", [MIN_LIQ * 2, limit])
    rows = []
    for r in toks:
        body = http.get(f"{GT}/networks/{r['chain']}/tokens/{r['address']}/info")
        a = ((body or {}).get("data") or {}).get("attributes") or {}
        desc = (a.get("description") or "").strip()[:600]
        rows.append((r["address"], desc))  # '' marks "checked, nothing there"
    db.update_many("tokens", "address", ["description"], rows)
    log.info("describe: %s tokens", len(rows))
    return len(rows)


def history(db: D1, http: Http) -> int:
    """Hourly history (first 120h) once a token is 5+ days old; daily history at 36+ days."""
    budget = env_int("GT_HISTORY_MAX", 600)
    t = now()
    # The free API keeps only ~180 days: older tokens can never get launch history, mark them as done.
    too_old = t - 175 * 86400
    stale = db.query(
        "SELECT t.address FROM tokens t LEFT JOIN series s ON s.address = t.address "
        "WHERE t.pair_created_at IS NOT NULL AND t.pair_created_at < ? AND s.hourly IS NULL LIMIT 5000", [too_old])
    for r in stale:
        _save_series(db, r["address"], "hourly", [])
    need_h = db.query(
        "SELECT t.address, t.chain, t.pair_address, t.pair_created_at FROM tokens t LEFT JOIN series s ON s.address = t.address "
        "WHERE t.pair_address IS NOT NULL AND t.pair_created_at IS NOT NULL AND t.pair_created_at < ? AND t.pair_created_at >= ? "
        "AND s.hourly IS NULL ORDER BY (t.source = 'user') DESC, t.liquidity_usd DESC LIMIT ?", [t - SERIES_HOURS * 3600, too_old, budget])
    done = 0
    for r in need_h:
        c0 = r["pair_created_at"]
        url = (f"{GT}/networks/{r['chain']}/pools/{r['pair_address']}/ohlcv/hour?aggregate=1&limit={SERIES_HOURS + 1}"
               f"&before_timestamp={c0 + (SERIES_HOURS + 1) * 3600}&currency=usd")
        body = http.get(url)
        lst = (((body or {}).get("data") or {}).get("attributes") or {}).get("ohlcv_list") or []
        if not lst:  # no data from the provider: store an empty series so it is skipped, not counted as zeros
            _save_series(db, r["address"], "hourly", [])
            done += 1
            continue
        hourly = [0.0] * SERIES_HOURS
        for c in lst:
            h = int((int(c[0]) - c0) // 3600)
            if 0 <= h < SERIES_HOURS:
                hourly[h] += float(c[5] or 0)
        _save_series(db, r["address"], "hourly", hourly)
        done += 1
    left = max(0, budget - done)
    need_d = db.query(
        "SELECT t.address, t.chain, t.pair_address, t.pair_created_at FROM tokens t JOIN series s ON s.address = t.address "
        "WHERE t.pair_created_at < ? AND t.pair_created_at >= ? AND s.daily IS NULL AND s.hourly IS NOT NULL AND s.hourly != '[]' "
        "ORDER BY t.liquidity_usd DESC LIMIT ?",
        [t - DAILY_DAYS * 86400, too_old, left])
    for r in need_d:
        c0 = r["pair_created_at"]
        url = (f"{GT}/networks/{r['chain']}/pools/{r['pair_address']}/ohlcv/day?aggregate=1&limit={DAILY_DAYS + 1}"
               f"&before_timestamp={c0 + (DAILY_DAYS + 1) * 86400}&currency=usd")
        body = http.get(url)
        lst = (((body or {}).get("data") or {}).get("attributes") or {}).get("ohlcv_list") or []
        if not lst:
            _save_series(db, r["address"], "daily", [])
            done += 1
            continue
        daily = [0.0] * DAILY_DAYS
        day0 = c0 - c0 % 86400
        for c in lst:
            d = int((int(c[0]) - day0) // 86400)
            if 0 <= d < DAILY_DAYS:
                daily[d] += float(c[5] or 0)
        _save_series(db, r["address"], "daily", daily)
        done += 1
    log.info("history: %s hourly + %s daily series", len(need_h), len(need_d))
    return done


def _save_series(db: D1, address: str, col: str, values: list[float]) -> None:
    payload = json.dumps([round(v, 2) for v in values], separators=(",", ":"))
    db.query(f"INSERT INTO series (address, {col}, updated_at) VALUES (?, ?, ?) "
             f"ON CONFLICT(address) DO UPDATE SET {col} = excluded.{col}, updated_at = excluded.updated_at",
             [address, payload, now()])


def _iso_ts(s: str) -> int | None:
    from datetime import datetime
    try:
        return int(datetime.fromisoformat(s.replace("Z", "+00:00")).timestamp())
    except ValueError:
        return None
