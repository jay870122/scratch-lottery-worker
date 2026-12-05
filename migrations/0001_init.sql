-- 序號（取代「序號」工作表）
CREATE TABLE IF NOT EXISTS serials (
  code       TEXT PRIMARY KEY,
  used       INTEGER NOT NULL DEFAULT 0,
  used_at    INTEGER,
  batch      TEXT,                       -- 活動名稱，例如「開學季抽獎」
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS serials_batch ON serials (batch);

-- 獎品（取代「獎品」工作表）probability 為 0~1 的機率
CREATE TABLE IF NOT EXISTS prizes (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  name        TEXT NOT NULL,
  probability REAL NOT NULL DEFAULT 0,
  remaining   INTEGER NOT NULL DEFAULT 0,
  color       TEXT,
  sort        INTEGER NOT NULL DEFAULT 0,
  active      INTEGER NOT NULL DEFAULT 1
);

-- 領獎內容池（取代「領獎」工作表）：每抽中一次發出一筆
CREATE TABLE IF NOT EXISTS rewards (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  prize_name TEXT NOT NULL,
  content    TEXT NOT NULL,
  serial     TEXT,
  sent_at    INTEGER
);
CREATE INDEX IF NOT EXISTS rewards_pick ON rewards (prize_name, sent_at, id);
CREATE UNIQUE INDEX IF NOT EXISTS rewards_serial ON rewards (serial) WHERE serial IS NOT NULL;

-- 抽獎紀錄（取代「抽獎紀錄」工作表）每個序號只能有一筆（資料庫層級保證）
CREATE TABLE IF NOT EXISTS draws (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  serial     TEXT NOT NULL UNIQUE,
  prize_name TEXT NOT NULL,
  reward     TEXT,
  color      TEXT,
  nonce      TEXT,
  at         INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS draws_at ON draws (at);

-- 設定：notice 公告、fallback 保底獎、title 標題
CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT);
INSERT OR IGNORE INTO settings (key, value) VALUES ('title', '📚 開學季專屬刮刮樂 ✏️'), ('fallback', '未中獎'), ('notice', '');
