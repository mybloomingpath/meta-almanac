"""Group tokens into metas automatically, and learn from visitors' votes.

- Embeds each token's name, ticker, description and links.
- Tokens close to a known meta join it; leftovers are clustered, and a cluster with enough tokens and liquidity becomes a new meta.
- Votes: 3+ "correct" votes pin a token to its meta (and weight it double);
  3+ "wrong" votes with 2+ agreeing on another meta move it there;
  3+ "wrong" votes without agreement remove it and block that meta for it.
- Very similar metas are merged. Names and keywords come from TF-IDF.
"""
from __future__ import annotations

import hashlib
import os
import re
from collections import Counter, defaultdict

import numpy as np

from common import CHAINS, STATE_DIR, WEB_DATA, D1, env_int, log, now, read_json, write_json

EMBEDDER = os.environ.get("EMBEDDER", "minilm")
ASSIGN_T = {"minilm": 0.55, "hashing": 0.40}
MERGE_T = {"minilm": 0.85, "hashing": 0.80}
MIN_META_TOKENS = env_int("MIN_META_TOKENS", 5)
MIN_META_LIQ = env_int("MIN_META_LIQUIDITY_USD", 50000)
MIN_DISTINCT_NAMES = 3   # a new meta needs at least 3 differently named tokens
VOTES_MIN = 3

STOP = set((
    "the of on and to in is it by for coin token sol solana base com www https http x twitter telegram t me io fun pump meme "
    "official ca app org net xyz a an as at be or are was were will has have had not no all any its this that these those "
    "with from into onto our we you your they their them he she his her who what when where why how just only also more most "
    "new first one two world community driven project launched launch memecoin memecoins coins tokens holders holder buy sell "
    "join chain crypto web3 dex lp liquidity locked burned renounced supply tax ever every best real true like get got go "
    "can do does did so very much many make made let us here there now today day time"
).split())

# Not memecoins: tokenized stocks, stablecoins, wrapped and staked assets.
NON_MEME_TEXT = re.compile(
    r"\b(xstocks?|tokeni[sz]ed (stock|share|equity|asset|gold)|tracker certificate|stablecoin|pegged to|redeemable|"
    r"wrapped (sol|eth|btc|bitcoin|ether)|liquid stak|staked (sol|eth)|backed by (u\.?s\.? )?treasur|underlying (share|stock|asset))\b", re.I)
NON_MEME_SYMBOLS = {"USDC", "USDT", "USDS", "USDE", "PYUSD", "EURC", "DAI", "SOL", "WSOL", "WETH", "WBTC", "CBBTC", "JITOSOL",
                    "MSOL", "BSOL", "JUPSOL", "INF", "JLP", "USD1", "FDUSD", "TUSD", "USDG", "XAUT", "PAXG"}


def is_non_meme(r: dict) -> bool:
    sym = (r.get("symbol") or "").upper().strip()
    if sym in NON_MEME_SYMBOLS:
        return True
    return bool(NON_MEME_TEXT.search(" ".join(str(r.get(k) or "") for k in ("name", "description"))))


def exclude_non_memes(db: D1) -> int:
    rows = db.select_all("SELECT address, chain, name, symbol, description FROM tokens WHERE excluded = 0 ORDER BY address")
    bad = [r["address"] for r in rows if is_non_meme(r) or r["chain"] not in CHAINS]  # also chains no longer tracked
    db.update_many("tokens", "address", ["excluded", "meta_id", "meta_conf", "meta_source", "pinned"],
                   [(a, 1, None, None, "excluded", 0) for a in bad])
    if bad:
        log.info("classify: excluded %s non-meme tokens", len(bad))
    return len(bad)


def words(text: str) -> list[str]:
    text = re.sub(r"([a-z])([A-Z])", r"\1 \2", text or "").lower()
    return [w for w in re.split(r"[^a-z0-9]+", text) if len(w) >= 2 and w not in STOP]


def name_words(r: dict) -> list[str]:
    return words(f"{r.get('name') or ''} {r.get('symbol') or ''}")


def distinct_names(rows: list[dict]) -> int:
    """How many genuinely different names: 'Santa Inu', 'SANTA INU 2.0' and 'santa_inu' count once."""
    return len({" ".join(w for w in words(r.get("name") or "") if not w.isdigit()) for r in rows} - {""})


def meta_name(names: list[str], symbols: set[str], fallback: list[str]) -> str:
    """Two most shared words from token names. Ticker-like words (a member's symbol, short, e.g. 'USFF')
    are used only if nothing else repeats."""
    nw = Counter(w for n in names for w in set(words(n)))
    rep = [w for w, c in nw.most_common(12) if c >= 2]
    plain = [w for w in rep if not (w.upper() in symbols and len(w) <= 5) and not w.isdigit()]
    picks = (plain or rep)[:2] or fallback[:2]
    return " · ".join(w.upper() if len(w) <= 3 else w.capitalize() for w in picks)


def token_text(r: dict) -> str:
    return " ".join(str(r.get(k) or "") for k in ("name", "symbol", "description", "links"))


class Embedder:
    def __init__(self, kind: str):
        self.kind = kind
        if kind == "minilm":
            from sentence_transformers import SentenceTransformer
            self.model = SentenceTransformer("sentence-transformers/all-MiniLM-L6-v2")
        else:
            from sklearn.feature_extraction.text import HashingVectorizer
            self.model = HashingVectorizer(analyzer="char_wb", ngram_range=(3, 4), n_features=4096, alternate_sign=False, norm="l2")

    def __call__(self, texts: list[str]) -> np.ndarray:
        if not texts:
            return np.zeros((0, 384 if self.kind == "minilm" else 4096), dtype=np.float32)
        if self.kind == "minilm":
            return np.asarray(self.model.encode(texts, batch_size=64, normalize_embeddings=True, show_progress_bar=False), dtype=np.float32)
        clean = [" ".join(words(t)) for t in texts]
        return self.model.transform(clean).toarray().astype(np.float32)


def apply_votes(tokens: dict[str, dict], votes: list[dict]) -> int:
    by_addr: dict[str, list[dict]] = defaultdict(list)
    for v in votes:
        by_addr[v["address"]].append(v)
    changed = 0
    for addr, vs in by_addr.items():
        t = tokens.get(addr)
        if not t:
            continue
        yes = sum(1 for v in vs if v["correct"])
        no = len(vs) - yes
        alts = Counter(v["alt_meta"] for v in vs if not v["correct"] and v["alt_meta"])
        if yes >= VOTES_MIN and yes >= 2 * no and t["meta_id"]:
            if not t["pinned"]:
                t.update(pinned=1, meta_source="votes", _dirty=True)
                changed += 1
        elif no >= VOTES_MIN and no > yes:
            alt, n = alts.most_common(1)[0] if alts else (None, 0)
            if alt and n >= 2:
                if t["meta_id"] != alt or not t["pinned"]:
                    t.update(meta_id=alt, meta_conf=1.0, pinned=1, meta_source="votes", _dirty=True)
                    changed += 1
            elif t["meta_id"]:
                t.update(rejected_meta=t["meta_id"], meta_id=None, meta_conf=None, pinned=0, meta_source="votes", _dirty=True)
                changed += 1
    return changed


def run(db: D1, embed: Embedder | None = None) -> dict:
    embed = embed or Embedder(EMBEDDER)
    kind = embed.kind
    t_now = now()
    state = read_json(STATE_DIR / "metas.json", {"embedder": kind, "metas": {}})

    n_excluded = exclude_non_memes(db)
    rows = db.select_all(
        "SELECT address, name, symbol, description, links, pair_created_at, first_seen, liquidity_usd, "
        "meta_id, meta_conf, meta_source, pinned, rejected_meta, rugged_at FROM tokens "
        "WHERE name IS NOT NULL AND excluded = 0 AND COALESCE(pair_created_at, first_seen) > ? ORDER BY address", [t_now - 90 * 86400])
    tokens = {r["address"]: {**r, "_dirty": False} for r in rows}
    addrs = list(tokens)
    if not addrs:
        log.info("classify: no tokens yet")
        return {"tokens": 0, "metas": 0}

    votes = db.select_all("SELECT address, correct, alt_meta FROM votes ORDER BY address")
    n_votes = apply_votes(tokens, votes)

    E = embed([token_text(tokens[a]) for a in addrs])
    idx = {a: i for i, a in enumerate(addrs)}
    metas: dict[str, dict] = state["metas"]

    def centroids_from_members() -> None:
        groups: dict[str, list[tuple[int, float]]] = defaultdict(list)
        for a, t in tokens.items():
            if t["meta_id"]:
                groups[t["meta_id"]].append((idx[a], 2.0 if t["pinned"] else 1.0))
        for mid in list(metas):
            g = groups.get(mid)
            if not g:
                continue  # keep the old centroid; tokens may have aged out of the window
            w = np.array([x[1] for x in g])[:, None]
            c = (E[[x[0] for x in g]] * w).sum(0)
            metas[mid]["centroid"] = (c / (np.linalg.norm(c) or 1)).tolist()
        for mid in groups:
            if mid not in metas:  # a meta referenced in D1 but missing from state (e.g. state reset)
                g = groups[mid]
                c = E[[x[0] for x in g]].mean(0)
                metas[mid] = {"name": mid, "created_at": t_now, "centroid": (c / (np.linalg.norm(c) or 1)).tolist()}

    dim = E.shape[1]
    if state.get("embedder") != kind:
        log.info("classify: embedder changed, rebuilding centroids")
        for m in metas.values():
            m["centroid"] = []
    state["embedder"] = kind
    if any(len(m.get("centroid") or []) != dim for m in metas.values()):
        centroids_from_members()  # new metas (e.g. seeded from DexScreener) get a centroid from their members
    usable = lambda: [m for m in metas if len(metas[m].get("centroid") or []) == dim]

    T = ASSIGN_T[kind]

    def assign_all() -> None:
        mids = usable()
        if not mids:
            return
        C = np.array([metas[m]["centroid"] for m in mids], dtype=np.float32)
        S = E @ C.T
        for a, t in tokens.items():
            if t["pinned"]:
                continue
            s = S[idx[a]].copy()
            if t["rejected_meta"] in mids:
                s[mids.index(t["rejected_meta"])] = -1
            j = int(s.argmax())
            new_id, conf = (mids[j], float(s[j])) if s[j] >= T else (None, None)
            if new_id != t["meta_id"] or (conf is not None and abs((t["meta_conf"] or 0) - conf) > 0.02):
                t.update(meta_id=new_id, meta_conf=round(conf, 3) if conf else None, meta_source="model" if new_id else None, _dirty=True)

    # 1) assign to known metas
    assign_all()

    # 2) new metas from unassigned tokens (any age in the 90-day window, so the archive fills in too)
    # Rugged tokens never found a new meta (they can still join one that exists).
    loose = [a for a, t in tokens.items() if not t["meta_id"] and not t["pinned"] and not t.get("rugged_at")]
    created = 0
    if len(loose) >= MIN_META_TOKENS:
        from sklearn.cluster import AgglomerativeClustering
        X = E[[idx[a] for a in loose]]
        labels = AgglomerativeClustering(n_clusters=None, metric="cosine", linkage="average", distance_threshold=1 - T).fit_predict(X)
        for lab in set(labels):
            members = [loose[i] for i in np.where(labels == lab)[0]]
            liq = sum(tokens[a]["liquidity_usd"] or 0 for a in members)
            if len(members) < MIN_META_TOKENS or liq < MIN_META_LIQ:
                continue
            if distinct_names([tokens[a] for a in members]) < MIN_DISTINCT_NAMES:
                continue  # one launch copied over and over (a clone series), not a narrative
            c = E[[idx[a] for a in members]].mean(0)
            c = c / (np.linalg.norm(c) or 1)
            top = Counter(w for a in members for w in set(words(token_text(tokens[a])))).most_common(3)
            mid = "m-" + hashlib.sha1(f"{t_now}:{lab}:{top}".encode()).hexdigest()[:8]
            metas[mid] = {"name": mid, "created_at": t_now, "centroid": c.tolist()}
            for a in members:
                sim = float(E[idx[a]] @ c)
                tokens[a].update(meta_id=mid, meta_conf=round(sim, 3), meta_source="model", _dirty=True)
            created += 1
        if created:
            centroids_from_members()
            assign_all()  # other loose tokens may now fit a new meta

    # 3) centroids from members, then merge near-duplicates (older id wins)
    centroids_from_members()
    merged = 0
    # curated (DexScreener) metas survive a merge; otherwise the older one does
    ids = sorted(usable(), key=lambda m: (metas[m].get("source") != "dexscreener", metas[m]["created_at"]))
    gone: set[str] = set()
    for i, a in enumerate(ids):
        if a in gone:
            continue
        for b in ids[i + 1:]:
            if b in gone:
                continue
            if float(np.dot(metas[a]["centroid"], metas[b]["centroid"])) >= MERGE_T[kind]:
                for t in tokens.values():
                    if t["meta_id"] == b:
                        t.update(meta_id=a, _dirty=True)
                    if t["rejected_meta"] == b:
                        t.update(rejected_meta=a, _dirty=True)
                gone.add(b)
                merged += 1
    for b in gone:
        metas.pop(b, None)
    if merged:
        centroids_from_members()

    # 3b) auto metas that turn out to be one launch cloned over and over are dissolved
    by_m: dict[str, list[dict]] = defaultdict(list)
    for t in tokens.values():
        if t["meta_id"] in metas:
            by_m[t["meta_id"]].append(t)
    clones = [m for m, lst in by_m.items() if metas[m].get("source") != "dexscreener" and not any(t["pinned"] for t in lst)
              and distinct_names(lst) < MIN_DISTINCT_NAMES]
    for m in clones:
        for t in by_m[m]:
            t.update(meta_id=None, meta_conf=None, meta_source=None, _dirty=True)
        metas.pop(m, None)

    # 4) names and keywords (TF-IDF over each meta's member words)
    members_by: dict[str, list[str]] = defaultdict(list)
    for a, t in tokens.items():
        if t["meta_id"] in metas:
            members_by[t["meta_id"]].append(a)
    docs = {m: [w for a in lst for w in set(words(token_text(tokens[a])))] for m, lst in members_by.items()}
    df = Counter(w for d in docs.values() for w in set(d))
    n_docs = max(1, len(docs))
    keywords = {}
    for m, d in docs.items():
        tf = Counter(d)
        size = len(members_by[m])
        scored = {w: (c / size) * np.log(1 + n_docs / df[w]) for w, c in tf.items() if c >= 2 or size < 4}
        top = sorted(scored.items(), key=lambda x: -x[1])[:25]
        if not top:
            continue
        mx = top[0][1]
        keywords[m] = {w: round(1.5 * s / mx, 3) for w, s in top if s / mx >= 0.15}
        metas[m]["terms"] = [w for w, _ in top[:6]]
        if not metas[m].get("named"):
            # Name auto-metas from what the tokens are called, not from description boilerplate.
            mem = [tokens[a] for a in members_by[m]]
            metas[m]["name"] = meta_name([t.get("name") or "" for t in mem], {(t.get("symbol") or "").upper() for t in mem}, [w for w, _ in top])

    # 5) persist
    dirty = [t for t in tokens.values() if t["_dirty"]]
    db.update_many("tokens", "address", ["meta_id", "meta_conf", "meta_source", "pinned", "rejected_meta"],
                   [(t["address"], t["meta_id"], t["meta_conf"], t["meta_source"], t["pinned"], t["rejected_meta"]) for t in dirty])
    write_json(STATE_DIR / "metas.json", state | {"metas": metas, "updated_at": t_now})
    write_json(WEB_DATA / "keywords.json", {"threshold": 0.5, "metas": keywords})
    out = {"tokens": len(tokens), "excluded": n_excluded, "metas": len(metas), "new_metas": created, "merged": merged, "clone_series_dropped": len(clones), "vote_changes": n_votes, "updated_tokens": len(dirty)}
    log.info("classify: %s", out)
    return out
