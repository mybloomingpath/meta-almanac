"""Seed metas from DexScreener's curated metas (moderated by their team and community).

Runs every night: pulls the currently trending curated metas and their pairs,
adds those tokens, and labels them with the curated meta. This gives the
archive a head start on day one and keeps feeding clean labels to the model.
Tokens confirmed by visitors' votes are never relabelled.
"""
from __future__ import annotations

import time

from common import CHAINS, DEX, EVM_CHAINS, STATE_DIR, D1, Http, env_int, log, now, read_json, write_json

MAX_METAS = env_int("DX_METAS_MAX", 40)
MIN_LIQ = env_int("MIN_LIQUIDITY_USD", 10000)


def meta_id(slug: str) -> str:
    return "dx-" + "".join(c if c.isalnum() or c == "-" else "-" for c in slug.lower())[:40]


def run(db: D1, http: Http) -> dict:
    t = now()
    listing = http.get(f"{DEX}/metas/trending/v1") or []
    listing = sorted(listing, key=lambda m: -(m.get("volume") or 0))[:MAX_METAS]
    state = read_json(STATE_DIR / "metas.json", {"embedder": None, "metas": {}})
    rows, n_metas = [], 0
    for m in listing:
        slug = m.get("slug")
        if not slug:
            continue
        time.sleep(1.0)  # this endpoint allows 60 requests/minute
        detail = http.get(f"{DEX}/metas/meta/v1/{slug}") or {}
        pairs = [p for p in detail.get("pairs") or [] if p.get("chainId") in CHAINS
                 and ((p.get("liquidity") or {}).get("usd") or 0) >= MIN_LIQ]
        if not pairs:
            continue
        mid = meta_id(slug)
        entry = state["metas"].setdefault(mid, {"created_at": t, "centroid": []})
        entry.update(name=m.get("name") or slug, named=True, source="dexscreener", slug=slug,
                     description=(m.get("description") or "")[:400])
        n_metas += 1
        best: dict[str, dict] = {}
        for p in pairs:
            a = (p.get("baseToken") or {}).get("address", "")
            a = a.lower() if p["chainId"] in EVM_CHAINS else a
            if a and ((p.get("liquidity") or {}).get("usd") or 0) >= ((best.get(a, {}).get("liquidity") or {}).get("usd") or 0):
                best[a] = p
        for a, p in best.items():
            info = p.get("info") or {}
            links = " ".join([w.get("url", "") for w in info.get("websites") or []] +
                             [s.get("handle") or "" for s in info.get("socials") or []]).strip()
            rows.append((a, p["chainId"], p.get("pairAddress"), (p.get("baseToken") or {}).get("name"),
                         (p.get("baseToken") or {}).get("symbol"), links or None,
                         int((p.get("pairCreatedAt") or 0) / 1000) or None, t, "dexscreener",
                         (p.get("liquidity") or {}).get("usd"), p.get("marketCap") or p.get("fdv"),
                         (p.get("volume") or {}).get("h24"), t, mid, 1.0, "dexscreener", 1))
    db.insert_many(
        "tokens",
        ["address", "chain", "pair_address", "name", "symbol", "links", "pair_created_at", "first_seen", "source",
         "liquidity_usd", "market_cap", "vol24", "vol24_at", "meta_id", "meta_conf", "meta_source", "pinned"],
        rows,
        """ON CONFLICT(address) DO UPDATE SET
             pair_address = COALESCE(tokens.pair_address, excluded.pair_address),
             name = COALESCE(tokens.name, excluded.name),
             symbol = COALESCE(tokens.symbol, excluded.symbol),
             links = COALESCE(tokens.links, excluded.links),
             pair_created_at = COALESCE(tokens.pair_created_at, excluded.pair_created_at),
             liquidity_usd = excluded.liquidity_usd,
             market_cap = excluded.market_cap,
             vol24 = excluded.vol24,
             vol24_at = excluded.vol24_at,
             meta_id = CASE WHEN tokens.meta_source = 'votes' THEN tokens.meta_id ELSE excluded.meta_id END,
             meta_conf = CASE WHEN tokens.meta_source = 'votes' THEN tokens.meta_conf ELSE excluded.meta_conf END,
             meta_source = CASE WHEN tokens.meta_source = 'votes' THEN tokens.meta_source ELSE excluded.meta_source END,
             pinned = 1""",
    )
    write_json(STATE_DIR / "metas.json", state)
    log.info("dxmetas: %s curated metas, %s tokens labelled", n_metas, len(rows))
    return {"metas": n_metas, "tokens": len(rows)}
