"""End-to-end pipeline test: fake providers, local SQLite as D1, offline embedder."""
from __future__ import annotations

import json
import math
import random
from datetime import datetime, timezone
import sys
from pathlib import Path
from urllib.parse import parse_qs, urlparse

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

ALPH = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz"
THEMES = {
    "agent": ["AI Agent", "Agent Smith", "Agentic", "Neural Agent", "Agent Zero", "GPT Agent"],
    "frog": ["Frog King", "Pepe Frog", "Toad Frog", "Frog Prince", "Frogger", "Swamp Frog"],
    "hippo": ["Baby Hippo", "Hippo Zoo", "Moo Hippo", "Pygmy Hippo", "Hippo Dance", "Zoo Hippo"],
}


def addr(rng):
    return "".join(rng.choice(ALPH) for _ in range(44))


class FakeWorld:
    def __init__(self, now_ts: int, seed: int = 7):
        rng = random.Random(seed)
        self.now = now_ts
        self.tokens = {}
        for theme, names in THEMES.items():
            for i in range(24):
                a = addr(rng)
                age_d = rng.uniform(6, 45)
                self.tokens[a] = {
                    "name": names[i % len(names)] + ("" if i < 6 else f" {i}"),
                    "symbol": (names[i % len(names)].split()[-1][:5] + str(i)).upper(),
                    "theme": theme,
                    "created": int(now_ts - age_d * 86400),
                    "peak_h": rng.randint(3, 20),
                    "scale": rng.uniform(5e3, 8e4),
                    "pair": addr(rng),
                }
        for i in range(6):  # noise tokens with no theme
            a = addr(rng)
            self.tokens[a] = {"name": f"Random{i} Thing", "symbol": f"RND{i}", "theme": None, "created": now_ts - 8 * 86400,
                              "peak_h": 5, "scale": 2e4, "pair": addr(rng)}
        self.rng = rng

    def vol(self, t, h):
        p = t["peak_h"]
        base = (h / p) ** 1.5 if h <= p else math.exp(-(h - p) / 9)
        return t["scale"] * base * (0.7 + 0.6 * ((h * 7919 + p) % 13) / 13)


class FakeHttp:
    def __init__(self, world: FakeWorld):
        self.w = world
        self.calls = {}

    def get(self, url, headers=None, retries=4):
        u = urlparse(url)
        self.calls[u.netloc] = self.calls.get(u.netloc, 0) + 1
        q = parse_qs(u.query)
        path = u.path
        if "new_pools" in path:
            if "solana" not in path or q.get("page") != ["1"]:
                return {"data": [], "included": []}
            data, inc = [], []
            for a, t in self.w.tokens.items():
                data.append({"attributes": {"address": t["pair"], "reserve_in_usd": "25000", "pool_created_at": datetime.fromtimestamp(t["created"], tz=timezone.utc).isoformat().replace("+00:00", "Z"),
                                            "volume_usd": {"h24": "1000"}},
                             "relationships": {"base_token": {"data": {"id": f"solana_{a}"}}}})
                inc.append({"id": f"solana_{a}", "type": "token", "attributes": {"address": a, "name": t["name"], "symbol": t["symbol"]}})
            return {"data": data, "included": inc}
        if path == "/metas/trending/v1":
            return [{"slug": "zoo-animals", "name": "Zoo Animals", "description": "Viral zoo animals", "volume": 5e6, "tokenCount": 9},
                    {"slug": "empty-one", "name": "Nothing Here", "volume": 1, "tokenCount": 0}]
        if path.startswith("/metas/meta/v1/"):
            if not path.endswith("zoo-animals"):
                return {"pairs": []}
            out = []
            for a, t in self.w.tokens.items():
                if t["theme"] == "hippo":
                    out.append({"chainId": "solana", "pairAddress": t["pair"], "baseToken": {"address": a, "name": t["name"], "symbol": t["symbol"]},
                                "liquidity": {"usd": 40000}, "marketCap": 500000, "volume": {"h24": 9000}, "pairCreatedAt": t["created"] * 1000})
            out.append({"chainId": "ethereum", "pairAddress": "x", "baseToken": {"address": "0xabc"}, "liquidity": {"usd": 1e6}})
            return {"pairs": out}
        if "trending_pools" in path:
            return {"data": [], "included": []}
        if path.startswith("/tokens/v1/"):
            addrs = path.split("/")[-1].split(",")
            out = []
            for a in addrs:
                t = self.w.tokens.get(a)
                if not t:
                    continue
                age_d = (self.w.now - t["created"]) / 86400
                v24 = 0 if age_d > 12 and t["theme"] == "frog" else 5000
                out.append({"chainId": "solana", "pairAddress": t["pair"], "baseToken": {"address": a, "name": t["name"], "symbol": t["symbol"]},
                            "liquidity": {"usd": 30000}, "marketCap": 400000, "volume": {"h24": v24}, "pairCreatedAt": t["created"] * 1000,
                            "info": {"websites": [{"url": f"https://{t['symbol'].lower()}.xyz"}]}})
            return out
        if path.endswith("/info"):
            a = path.split("/")[-2]
            t = self.w.tokens[a]
            return {"data": {"attributes": {"description": f"The {t['theme'] or 'random'} token of the season" if t["theme"] else "just a coin"}}}
        if "/ohlcv/hour" in path:
            pair = path.split("/pools/")[1].split("/")[0]
            t = next(x for x in self.w.tokens.values() if x["pair"] == pair)
            return {"data": {"attributes": {"ohlcv_list": [[t["created"] + h * 3600, 1, 1, 1, 1, self.w.vol(t, h)] for h in range(119, -1, -1)]}}}
        if "/ohlcv/day" in path:
            pair = path.split("/pools/")[1].split("/")[0]
            t = next(x for x in self.w.tokens.values() if x["pair"] == pair)
            d0 = t["created"] - t["created"] % 86400
            return {"data": {"attributes": {"ohlcv_list": [[d0 + d * 86400, 1, 1, 1, 1, t["scale"] * 20 * math.exp(-d / 3)] for d in range(37)]}}}
        raise AssertionError(f"unexpected url {url}")


@pytest.fixture()
def env(tmp_path, monkeypatch):
    monkeypatch.setenv("D1_LOCAL_PATH", str(tmp_path / "d1.sqlite"))
    monkeypatch.setenv("EMBEDDER", "hashing")
    monkeypatch.setenv("TRAIN_MIN_TOKENS", "30")
    import common, classify, build, train, run_all, collect, dxmetas
    monkeypatch.setattr(dxmetas.time, "sleep", lambda s: None)
    for mod in (common, classify, build, train, run_all, dxmetas, collect):
        if hasattr(mod, "WEB_DATA"):
            monkeypatch.setattr(mod, "WEB_DATA", tmp_path / "web")
        if hasattr(mod, "STATE_DIR"):
            monkeypatch.setattr(mod, "STATE_DIR", tmp_path / "state")
    monkeypatch.setattr(classify, "EMBEDDER", "hashing")
    world = FakeWorld(common.now())
    return {"tmp": tmp_path, "world": world, "http": FakeHttp(world), "db": common.D1(), "mods": (collect, classify, build, train), "dx": dxmetas}


def test_full_pipeline_learns_metas_and_model(env):
    collect, classify, build, train = env["mods"]
    db, http, tmp = env["db"], env["http"], env["tmp"]

    assert collect.discover(db, http) == 78
    assert collect.refresh(db, http) > 0
    collect.describe(db, http)
    collect.history(db, http)
    n_series = db.query("SELECT COUNT(*) AS n FROM series WHERE hourly IS NOT NULL")[0]["n"]
    assert n_series == 78  # all tokens are 6+ days old
    assert db.query("SELECT COUNT(*) AS n FROM series WHERE daily IS NOT NULL")[0]["n"] > 0

    out = classify.run(db)
    assert out["metas"] >= 3, out
    rows = db.query("SELECT name, meta_id FROM tokens WHERE meta_id IS NOT NULL")
    by_meta = {}
    for r in rows:
        by_meta.setdefault(r["meta_id"], set()).add(r["name"].split()[-1] if r["name"][-1].isdigit() else r["name"])
    kw = json.loads((tmp / "web" / "keywords.json").read_text())
    joined = " ".join(" ".join(v) for v in kw["metas"].values())
    for theme in ("agent", "frog", "hippo"):
        assert theme in joined, (theme, kw)

    b = build.run(db)
    metas = json.loads((tmp / "web" / "metas.json").read_text())
    assert b["metas"] >= 3
    m0 = metas["metas"][0]
    assert {"id", "name", "stage", "tokens", "daily", "token_peak_window"} <= set(m0)
    cor = json.loads((tmp / "web" / "corridors.json").read_text())
    assert cor["global"] and len(cor["global"]["p50"]) == 72
    assert cor["daily_global"] and len(cor["daily_global"]["p50"]) == 30 and cor["daily_global"]["n"] >= 8
    assert metas["token_peak_window_days"] is not None
    assert metas["unsorted_tokens"] >= 0 and "rugged_share" in metas
    mem = metas["metas"][0]["members"]
    assert len(mem) == metas["metas"][0]["tokens"] or len(mem) == 100
    assert {"a", "s", "n", "how", "conf", "words", "age_d", "p24", "v24", "st"} <= set(mem[0])
    assert all((x["p24"] or 0) >= (y["p24"] or 0) for x, y in zip(mem, mem[1:]) if x["p24"] and y["p24"])
    assert any(m["words"] for mm in metas["metas"] for m in mm["members"] if m["how"] == "model")
    starts = json.loads((tmp / "web" / "starts.json").read_text())
    assert len(starts["tokens"]) == 78 and len(starts["tokens"][0]["h"]) == 72
    assert {"a", "s", "m", "c", "h", "p24", "ph", "v24", "st"} <= set(starts["tokens"][0])

    # A rugged token leaves the corridor and the examples' status says so.
    victim = starts["tokens"][0]["a"]
    db.query("UPDATE tokens SET rugged_at = ? WHERE address = ?", [1, victim])
    n_before = cor["global"]["n"]
    build.run(db)
    assert json.loads((tmp / "web" / "corridors.json").read_text())["global"]["n"] == n_before - 1
    st = {r["a"]: r["st"] for r in json.loads((tmp / "web" / "starts.json").read_text())["tokens"]}
    assert st[victim] == "rugged"
    db.query("UPDATE tokens SET rugged_at = NULL WHERE address = ?", [victim])

    t = train.run(db)
    assert t["trained"] and t["deployed"], t
    model = json.loads((tmp / "web" / "model.json").read_text())
    assert model["auc"] >= 0.6 and len(model["coef"]) == 7


def test_votes_pin_and_move_tokens(env):
    collect, classify, build, train = env["mods"]
    db, http = env["db"], env["http"]
    collect.discover(db, http)
    collect.refresh(db, http)
    collect.describe(db, http)
    classify.run(db)
    metas = [r["meta_id"] for r in db.query("SELECT DISTINCT meta_id FROM tokens WHERE meta_id IS NOT NULL")]
    assert len(metas) >= 2
    tok = db.query("SELECT address, meta_id FROM tokens WHERE meta_id = ? LIMIT 1", [metas[0]])[0]
    other = metas[1]
    # 3 visitors say "wrong", 2 of them pick the other meta -> token moves and is pinned
    db.insert_many("votes", ["address", "ip_hash", "shown_meta", "correct", "alt_meta", "ts"], [
        (tok["address"], "ip1", metas[0], 0, other, 1), (tok["address"], "ip2", metas[0], 0, other, 1), (tok["address"], "ip3", metas[0], 0, None, 1)])
    classify.run(db)
    row = db.query("SELECT meta_id, pinned, meta_source FROM tokens WHERE address = ?", [tok["address"]])[0]
    assert row == {"meta_id": other, "pinned": 1, "meta_source": "votes"}
    # a second run must not move a pinned token back
    classify.run(db)
    assert db.query("SELECT meta_id FROM tokens WHERE address = ?", [tok["address"]])[0]["meta_id"] == other


def test_one_or_two_votes_change_nothing(env):
    collect, classify, build, train = env["mods"]
    db, http = env["db"], env["http"]
    collect.discover(db, http)
    collect.refresh(db, http)
    classify.run(db)
    tok = db.query("SELECT address, meta_id FROM tokens WHERE meta_id IS NOT NULL LIMIT 1")[0]
    db.insert_many("votes", ["address", "ip_hash", "shown_meta", "correct", "alt_meta", "ts"], [
        (tok["address"], "a", tok["meta_id"], 0, None, 1), (tok["address"], "b", tok["meta_id"], 0, None, 1)])
    classify.run(db)
    assert db.query("SELECT meta_id, pinned FROM tokens WHERE address = ?", [tok["address"]])[0] == {"meta_id": tok["meta_id"], "pinned": 0}


def test_features_match_worker():
    import subprocess
    from features import stage_features
    vol = [0, 10, 300, 1200, 800, 400, 90, 50]
    py = stage_features(vol, 7, 3.5)
    js = subprocess.run(
        ["node", "--input-type=module", "-e",
         "import {stageFeatures} from './worker/src/lib.js'; console.log(JSON.stringify(stageFeatures(%s, 7, 3.5)))" % json.dumps(vol)],
        cwd=Path(__file__).resolve().parents[2], capture_output=True, text=True, check=True).stdout
    js = json.loads(js)
    for k, v in py.items():
        assert abs(v - js[k]) < 1e-9, (k, v, js[k])


def test_model_math_matches_worker(env):
    """A trained model gives the same probability in Python and in the Worker."""
    import subprocess
    import numpy as np
    from features import FEATURE_NAMES, stage_features
    from train import _predict
    model = {"features": FEATURE_NAMES, "mean": [10, 3, 3.5, 0.5, 3, 0, 5], "scale": [5, 1, 1, 0.3, 2, 0.5, 3],
             "coef": [0.3, -0.5, 0.2, -1.4, 0.9, -0.7, 0.1], "intercept": 0.2}
    f = stage_features([5, 50, 500, 900, 700, 300], 5, 2.0)
    py = float(_predict(model, np.array([[f[k] for k in FEATURE_NAMES]]))[0])
    js = subprocess.run(
        ["node", "--input-type=module", "-e",
         "import {postPeakProbability} from './worker/src/lib.js'; console.log(postPeakProbability(%s, %s).p)" % (json.dumps(f), json.dumps(model))],
        cwd=Path(__file__).resolve().parents[2], capture_output=True, text=True, check=True).stdout
    assert abs(py - float(js)) < 1e-9


def test_dexscreener_metas_seed_the_archive_on_day_one(env):
    collect, classify, build, train = env["mods"]
    db, http, tmp, dx = env["db"], env["http"], env["tmp"], env["dx"]
    # a visitor already confirmed one hippo token as belonging to another meta
    hippo = [a for a, t in env["world"].tokens.items() if t["theme"] == "hippo"]
    db.query("INSERT INTO tokens (address, chain, first_seen, meta_id, meta_source, pinned, name) VALUES (?, 'solana', 1, 'm-other', 'votes', 1, 'x')", [hippo[0]])

    out = dx.run(db, http)
    assert out == {"metas": 1, "tokens": 24}
    rows = db.query("SELECT meta_id, pinned, meta_source FROM tokens WHERE address IN (%s)" % ",".join("?" * len(hippo)), hippo)
    assert sum(1 for r in rows if r["meta_id"] == "dx-zoo-animals") == 23
    assert db.query("SELECT meta_id FROM tokens WHERE address = ?", [hippo[0]])[0]["meta_id"] == "m-other"  # votes win

    # the same first night: other tokens are discovered, history is fetched for the old seeded tokens
    collect.discover(db, http)
    collect.refresh(db, http)
    collect.history(db, http)
    classify.run(db)
    build.run(db)
    metas = json.loads((tmp / "web" / "metas.json").read_text())["metas"]
    zoo = next(m for m in metas if m["id"] == "dx-zoo-animals")
    assert zoo["name"] == "Zoo Animals" and zoo["source"] == "dexscreener" and zoo["description"] == "Viral zoo animals"
    # its first token is 45 days old: a long-running meta, judged by its wave, not a peak day
    assert zoo["stage"] == "Long-running" and zoo["long_running"] and zoo["peak_day"] is None
    assert zoo["wave"] is None and zoo["recorded_days"] == 1  # a wave needs 8 nights of records
    assert zoo["token_peak_window"]
    cor = json.loads((tmp / "web" / "corridors.json").read_text())
    assert "dx-zoo-animals" in cor["metas"]
    # the auto-clustered hippo duplicate must not replace the curated meta
    assert not any(m["source"] == "auto" and "Hippo" in m["name"] and m["id"] != "m-other" for m in metas), [(m["id"], m["name"], m["tokens"]) for m in metas]


def test_tokens_past_the_free_180_day_window_are_skipped(env):
    collect = env["mods"][0]
    db, http = env["db"], env["http"]
    import common
    t = common.now()
    db.query("INSERT INTO tokens (address, chain, pair_address, pair_created_at, first_seen, name) VALUES ('OLD1', 'solana', 'POOL_OLD', ?, ?, 'Old')", [t - 400 * 86400, t])
    collect.history(db, http)  # the fake provider raises on unknown pools, so a call would fail the test
    assert db.query("SELECT hourly FROM series WHERE address = 'OLD1'")[0]["hourly"] == "[]"


def test_meta_wave():
    import build
    assert build.meta_wave([1] * 5) is None
    assert build.meta_wave([10] * 20 + [20] * 7) == "Revival"
    assert build.meta_wave([10] * 20 + [5] * 7) == "Fading"
    assert build.meta_wave([10] * 20 + [11] * 7) == "Steady"


def test_young_meta_gets_lifecycle_and_unknown_alive_stays_unknown(env):
    collect, classify, build, train = env["mods"]
    db, tmp = env["db"], env["tmp"]
    import common
    t = common.now()
    rows = []
    for i in range(8):
        created = t - (12 - i) * 86400
        rows.append((f"Y{i}", "solana", f"P{i}", created, t, "Young Meme", "YNG", "m-young", 0.9, 5000, t, None))
    db.insert_many("tokens", ["address", "chain", "pair_address", "pair_created_at", "first_seen", "name", "symbol", "meta_id",
                              "meta_conf", "vol24", "vol24_at", "vol24_d7"], rows)
    hourly = json.dumps([100 * (h + 1) if h < 10 else 1000 / (h - 8) for h in range(120)])
    db.insert_many("series", ["address", "hourly", "updated_at"], [(f"Y{i}", hourly, t) for i in range(8)])
    common.write_json(tmp / "state" / "metas.json", {"embedder": "hashing", "metas": {"m-young": {"name": "Young", "created_at": t, "centroid": []}}})
    build.run(db)
    m = next(x for x in json.loads((tmp / "web" / "metas.json").read_text())["metas"] if x["id"] == "m-young")
    assert not m["long_running"] and m["stage"] in ("Early", "Peak", "Cooling", "Dead") and m["peak_day"] is not None
    assert m["alive7"] is None and m["alive7_n"] == 0  # never observed at day 7: unknown, not 0%
    assert m["lead_hours"] is not None and m["vol24"] == 40000


def test_non_memes_are_excluded(env):
    collect, classify, build, train = env["mods"]
    db, http = env["db"], env["http"]
    collect.discover(db, http)
    collect.refresh(db, http)
    import common
    t = common.now()
    db.query("INSERT INTO tokens (address, chain, first_seen, pair_created_at, name, symbol, description, meta_id, pinned) "
             "VALUES ('XS1', 'solana', ?, ?, 'Apple xStock', 'AAPLx', 'a tracker certificate issued as SPL token', 'dx-stocks', 1)", [t, t - 86400])
    db.query("INSERT INTO tokens (address, chain, first_seen, pair_created_at, name, symbol) VALUES ('USD1', 'solana', ?, ?, 'USD Coin', 'USDC')", [t, t])
    out = classify.run(db)
    assert out["excluded"] == 2
    rows = {r["address"]: r for r in db.query("SELECT address, excluded, meta_id, pinned FROM tokens WHERE address IN ('XS1', 'USD1')")}
    assert rows["XS1"] == {"address": "XS1", "excluded": 1, "meta_id": None, "pinned": 0}
    assert rows["USD1"]["excluded"] == 1


def test_corridor_is_flagged_preliminary_until_enough_launch_cohort(env):
    collect, classify, build, train = env["mods"]
    db, http, tmp = env["db"], env["http"], env["tmp"]
    collect.discover(db, http)
    collect.refresh(db, http)
    collect.history(db, http)
    classify.run(db)
    build.run(db)
    g = json.loads((tmp / "web" / "corridors.json").read_text())["global"]
    # every fake token was first seen days after launch, so none count as launch cohort
    assert g["preliminary"] is True and g["basis"] == "all tracked tokens"


def test_alive_share_counts_only_tokens_found_at_launch():
    import build
    t = 1_800_000_000
    day = 86400
    famous = [{"young": False, "pair_created_at": t - 400 * day, "first_seen": t, "vol24_d7": 5e6, "daily": None} for _ in range(30)]
    assert build._share_alive(famous, "vol24_d7", 7, 9, t) == (None, 0)  # survivors only: no share
    launch = [{"young": True, "pair_created_at": t - 20 * day, "first_seen": t - 20 * day, "vol24_d7": (5000 if i < 4 else 10), "daily": None}
              for i in range(20)]
    assert build._share_alive(famous + launch, "vol24_d7", 7, 9, t) == (0.2, 20)
    assert build._share_alive(launch[:19], "vol24_d7", 7, 9, t) == (None, 19)  # too few yet


def test_clone_series_and_ticker_names():
    import classify
    clones = [{"name": n} for n in ("Santa Inu", "SANTA INU 2.0", "santa_inu", "Santa Inu")]
    assert classify.distinct_names(clones) == 1
    assert classify.distinct_names(clones + [{"name": "Santa Claus Coin"}, {"name": "Rudolph"}]) == 3
    assert classify.meta_name(["USFF Fund", "USFF Fund 2", "Usff fund"], {"USFF"}, ["x"]) == "Fund"
    assert classify.meta_name(["Christmas Santa", "Santa Christmas Cat", "Bad Santa"], {"XMAS"}, ["x"]) == "Santa · Christmas"


def test_rug_flag_when_liquidity_is_pulled():
    import collect
    peak, rug = collect.rug_check({"liq_peak": None, "liquidity_usd": 40000, "rugged_at": None}, 30000, 100)
    assert (peak, rug) == (40000, None)
    peak, rug = collect.rug_check({"liq_peak": 40000, "liquidity_usd": 30000, "rugged_at": None}, 2500, 200)
    assert (peak, rug) == (40000, 200)
    assert collect.rug_check({"liq_peak": 40000, "liquidity_usd": 900, "rugged_at": 200}, 50000, 300)[1] == 200  # stays flagged


def test_best_day_counts_a_late_peak():
    import build
    launch = [100.0] * 72  # 2,400/day in the first 3 days
    r = {"hourly": launch, "daily": None, "vol24_peak": 900000, "vol24_d7": None, "vol24_d30": None}
    assert build.best_day(r) == 900000                      # the day-7 pump seen at night wins
    r = {"hourly": launch, "daily": [3000, 50000, 2000], "vol24_peak": None, "vol24_d7": None, "vol24_d30": None}
    assert build.best_day(r) == 50000                       # or the daily candles
    assert build.best_day({"hourly": None, "daily": None, "vol24_peak": None, "vol24_d7": None, "vol24_d30": None}) is None


def test_discover_measures_trending_coverage(env):
    collect = env["mods"][0]
    db, tmp = env["db"], env["tmp"]
    db.migrate() if hasattr(db, "migrate") else None
    db.query("INSERT INTO tokens (address, chain, first_seen, source) VALUES ('KNOWN1', 'solana', 1, 'discovery')")

    class TrendHttp:
        def get(self, url, **kw):
            if "trending_pools" not in url or "page=1" not in url:
                return None
            pool = lambda a, liq: {"attributes": {"reserve_in_usd": liq, "address": "P" + a}, "relationships": {"base_token": {"data": {"id": "solana_" + a}}}}
            return {"data": [pool("KNOWN1", 50000), pool("NEW1", 20000), pool("THIN1", 500)],
                    "included": [{"id": "solana_KNOWN1", "type": "token", "attributes": {"address": "KNOWN1"}},
                                 {"id": "solana_NEW1", "type": "token", "attributes": {"address": "NEW1"}}]}
    collect.discover(db, TrendHttp())
    cov = json.loads((tmp / "web" / "coverage.json").read_text())
    assert (cov["trending"], cov["already_in_archive"]) == (2, 1)   # the thin pool is not counted
