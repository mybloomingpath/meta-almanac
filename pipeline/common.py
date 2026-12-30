"""Shared helpers: config, polite HTTP with rate limits, and a D1 client.

Set D1_LOCAL_PATH to use a local SQLite file instead of Cloudflare D1 (tests, dev).
"""
from __future__ import annotations

import json
import logging
import os
import sqlite3
import time
from pathlib import Path
from urllib.parse import urlparse

import requests

ROOT = Path(__file__).resolve().parent.parent
WEB_DATA = ROOT / "web" / "data"
STATE_DIR = ROOT / "pipeline" / "state"

DEX = "https://api.dexscreener.com"
GT = "https://api.geckoterminal.com/api/v2"
CHAINS = ("solana",)  # chains in the archive; DexScreener and GeckoTerminal use the same ids
EVM_CHAINS: tuple[str, ...] = ()  # add e.g. "bsc" here (and to CHAINS) to archive an EVM chain

log = logging.getLogger("almanac")
logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(message)s")


def env_int(name: str, default: int) -> int:
    try:
        return int(os.environ.get(name, default))
    except ValueError:
        return default


def now() -> int:
    return int(time.time())


# ---------------- HTTP ----------------
# Minimum seconds between calls per host. GeckoTerminal's keyless limit is low
# (documented as roughly 10-30 calls/min), so we stay safely under it.
MIN_GAP = {
    "api.geckoterminal.com": float(os.environ.get("GT_GAP_S", "6.5")),
    "api.dexscreener.com": 0.3,
}


class Http:
    def __init__(self, session: requests.Session | None = None):
        self.s = session or requests.Session()
        self.s.headers["user-agent"] = "meta-almanac/1.0 (+github)"
        self.last: dict[str, float] = {}
        self.calls: dict[str, int] = {}

    def get(self, url: str, headers: dict | None = None, retries: int = 4):
        host = urlparse(url).netloc
        for attempt in range(retries):
            gap = MIN_GAP.get(host, 0.2)
            wait = self.last.get(host, 0) + gap - time.time()
            if wait > 0:
                time.sleep(wait)
            self.last[host] = time.time()
            self.calls[host] = self.calls.get(host, 0) + 1
            try:
                r = self.s.get(url, headers=headers or {"accept": "application/json"}, timeout=30)
            except requests.RequestException as e:
                log.warning("GET %s failed: %s", url, e)
                time.sleep(5 * (attempt + 1))
                continue
            if r.status_code == 429 or r.status_code >= 500:
                back = 30 * (attempt + 1)
                log.warning("GET %s -> %s, backing off %ss", url, r.status_code, back)
                time.sleep(back)
                continue
            if r.status_code in (401, 403, 404):
                # 401 = outside the free 180-day window, 403/404 = not available: no data, no retry
                log.info("GET %s -> %s (no data)", url, r.status_code)
                return None
            r.raise_for_status()
            return r.json()
        log.error("GET %s gave up after %s attempts", url, retries)
        return None


# ---------------- Database ----------------
class D1:
    """Tiny client for Cloudflare D1's HTTP API (or local SQLite)."""

    MAX_PARAMS = 100  # D1 limit on bound parameters per statement

    def __init__(self):
        local = os.environ.get("D1_LOCAL_PATH")
        self.local = None
        if local:
            self.local = sqlite3.connect(local)
            self.local.row_factory = sqlite3.Row
            schema = (ROOT / "schema.sql").read_text()
            self.local.executescript(schema)
        else:
            acct = os.environ["CF_ACCOUNT_ID"]
            dbid = os.environ["D1_DATABASE_ID"]
            self.url = f"https://api.cloudflare.com/client/v4/accounts/{acct}/d1/database/{dbid}/query"
            self.s = requests.Session()
            self.s.headers["authorization"] = f"Bearer {os.environ['CF_API_TOKEN']}"

    # Columns added after the first release. Older databases get them on the next nightly run.
    MIGRATIONS = [
        "ALTER TABLE tokens ADD COLUMN vol24_at INTEGER",
        "ALTER TABLE tokens ADD COLUMN excluded INTEGER NOT NULL DEFAULT 0",
        "ALTER TABLE tokens ADD COLUMN liq_peak REAL",
        "ALTER TABLE tokens ADD COLUMN rugged_at INTEGER",
        "ALTER TABLE tokens ADD COLUMN vol24_peak REAL",
        "ALTER TABLE tokens ADD COLUMN dex_paid INTEGER",
    ]

    def migrate(self) -> None:
        for sql in self.MIGRATIONS:
            try:
                self.query(sql)
                log.info("migrate: %s", sql)
            except Exception as e:  # "duplicate column" = already there
                if "duplicate column" not in str(e).lower():
                    log.warning("migrate: %s -> %s", sql, e)

    def query(self, sql: str, params: list | tuple = ()) -> list[dict]:
        params = list(params)
        if self.local is not None:
            cur = self.local.execute(sql, params)
            rows = [dict(r) for r in cur.fetchall()] if cur.description else []
            self.local.commit()
            return rows
        for attempt in range(4):
            r = self.s.post(self.url, json={"sql": sql, "params": params}, timeout=60)
            if r.status_code == 429 or r.status_code >= 500:
                time.sleep(5 * (attempt + 1))
                continue
            body = r.json()
            if not body.get("success"):
                raise RuntimeError(f"D1 error: {body.get('errors')} for {sql[:120]}")
            return body["result"][0].get("results", [])
        raise RuntimeError("D1 unavailable")

    def insert_many(self, table: str, cols: list[str], rows: list[tuple], conflict: str = ""):
        """Multi-row INSERT, chunked to stay under the parameter limit."""
        if not rows:
            return
        per = max(1, self.MAX_PARAMS // len(cols))
        for i in range(0, len(rows), per):
            chunk = rows[i:i + per]
            ph = ",".join("(" + ",".join("?" * len(cols)) + ")" for _ in chunk)
            flat = [v for row in chunk for v in row]
            self.query(f"INSERT INTO {table} ({','.join(cols)}) VALUES {ph} {conflict}", flat)

    def update_many(self, table: str, key: str, cols: list[str], rows: list[tuple]):
        """rows: (key, col1, col2, ...). Uses CASE expressions, chunked."""
        if not rows:
            return
        per = max(1, self.MAX_PARAMS // (len(cols) * 2 + 1))
        for i in range(0, len(rows), per):
            chunk = rows[i:i + per]
            sets, params = [], []
            for ci, c in enumerate(cols):
                parts = []
                for row in chunk:
                    parts.append("WHEN ? THEN ?")
                    params += [row[0], row[ci + 1]]
                sets.append(f"{c} = CASE {key} {' '.join(parts)} ELSE {c} END")
            params += [row[0] for row in chunk]
            ph = ",".join("?" * len(chunk))
            self.query(f"UPDATE {table} SET {', '.join(sets)} WHERE {key} IN ({ph})", params)

    def select_all(self, sql: str, params: list | tuple = (), page: int = 500) -> list[dict]:
        """Pages through a SELECT with LIMIT/OFFSET (sql must not contain LIMIT)."""
        out, off = [], 0
        while True:
            rows = self.query(f"{sql} LIMIT {page} OFFSET {off}", params)
            out += rows
            if len(rows) < page:
                return out
            off += page


def write_json(path: Path, obj) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_suffix(".tmp")
    tmp.write_text(json.dumps(obj, separators=(",", ":"), ensure_ascii=False))
    tmp.replace(path)


def read_json(path: Path, default=None):
    try:
        return json.loads(path.read_text())
    except (FileNotFoundError, json.JSONDecodeError):
        return default
