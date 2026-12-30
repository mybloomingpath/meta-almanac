-- Meta Almanac: Cloudflare D1 schema
-- Apply with: npx wrangler d1 execute meta-almanac --remote --file=schema.sql

CREATE TABLE IF NOT EXISTS tokens (
  address        TEXT PRIMARY KEY,          -- token contract address
  chain          TEXT NOT NULL,             -- 'solana' (other chains can be added later)
  pair_address   TEXT,                      -- most liquid pool
  name           TEXT,
  symbol         TEXT,
  description    TEXT,
  links          TEXT,                      -- JSON: websites + social handles
  pair_created_at INTEGER,                  -- unix seconds
  first_seen     INTEGER NOT NULL,          -- unix seconds
  source         TEXT NOT NULL DEFAULT 'discovery', -- 'discovery' | 'user'
  liquidity_usd  REAL,
  market_cap     REAL,
  vol24          REAL,
  enriched_at    INTEGER,
  ohlcv_at       INTEGER,
  meta_id        TEXT,                      -- assigned meta
  meta_conf      REAL,
  meta_source    TEXT,                      -- 'model' | 'votes'
  pinned         INTEGER NOT NULL DEFAULT 0, -- 1 = confirmed by votes, never auto-reassigned
  rejected_meta  TEXT,                      -- meta visitors said is wrong; never auto-assigned again
  vol24_d7       REAL,                      -- 24h volume recorded when the token was ~7 days old
  vol24_d30      REAL,                      -- same at ~30 days
  vol24_at       INTEGER,                   -- when vol24 was last refreshed by the pipeline
  excluded       INTEGER NOT NULL DEFAULT 0, -- 1 = not a memecoin (tokenized stock, stablecoin, wrapped asset)
  liq_peak       REAL,                      -- highest liquidity the pipeline has seen
  rugged_at      INTEGER,                   -- set when liquidity fell below 10% of liq_peak (liquidity pulled)
  vol24_peak     REAL,                      -- highest 24h volume seen on any nightly check
  dex_paid       INTEGER                    -- 1 = the developer paid for a DexScreener profile, 0 = no, NULL = unknown
);
CREATE INDEX IF NOT EXISTS idx_tokens_meta ON tokens(meta_id);
CREATE INDEX IF NOT EXISTS idx_tokens_symbol ON tokens(symbol COLLATE NOCASE);
CREATE INDEX IF NOT EXISTS idx_tokens_created ON tokens(pair_created_at);

-- Volume history per token, filled by the nightly pipeline (2 provider calls per token lifetime).
-- hourly: JSON array of USD volume, index = hours since pool creation (0..119)
-- daily:  JSON array of USD volume, index = days since pool creation (0..36)
CREATE TABLE IF NOT EXISTS series (
  address    TEXT PRIMARY KEY,
  hourly     TEXT,
  daily      TEXT,
  updated_at INTEGER
);

-- Total 24h volume of each meta, recorded every night.
CREATE TABLE IF NOT EXISTS meta_daily (
  meta_id TEXT NOT NULL,
  day     TEXT NOT NULL,          -- YYYY-MM-DD (UTC)
  vol     REAL NOT NULL,
  tokens  INTEGER NOT NULL,
  PRIMARY KEY (meta_id, day)
);

-- Every contract check made by a visitor (also the tracking queue).
CREATE TABLE IF NOT EXISTS checks (
  id       INTEGER PRIMARY KEY AUTOINCREMENT,
  address  TEXT NOT NULL,
  chain    TEXT NOT NULL,
  ts       INTEGER NOT NULL,
  ip_hash  TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_checks_ts ON checks(ts);
CREATE INDEX IF NOT EXISTS idx_checks_ip ON checks(ip_hash, ts);
CREATE INDEX IF NOT EXISTS idx_checks_addr ON checks(address, ts);

-- Launches seen with under $10k liquidity, re-checked by the Worker for 24 hours
-- so a token that takes off later is still archived.
CREATE TABLE IF NOT EXISTS watch (
  address     TEXT PRIMARY KEY,
  description TEXT,
  paid        INTEGER,
  first_seen  INTEGER NOT NULL,
  last_check  INTEGER NOT NULL
);

-- "Was the meta right?" feedback. One vote per visitor per token.
CREATE TABLE IF NOT EXISTS votes (
  address  TEXT NOT NULL,
  ip_hash  TEXT NOT NULL,
  shown_meta TEXT,                          -- meta the site showed
  correct  INTEGER NOT NULL,                -- 1 = right, 0 = wrong
  alt_meta TEXT,                            -- visitor's choice when wrong
  ts       INTEGER NOT NULL,
  PRIMARY KEY (address, ip_hash)
);
