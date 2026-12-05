-- 多活動：每個活動有自己的標題、公告、保底獎、配色、刮漆文字；獎品／序號／領獎內容／紀錄都屬於某個活動
CREATE TABLE IF NOT EXISTS campaigns (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  name         TEXT NOT NULL,            -- 後台用的活動名稱
  title        TEXT NOT NULL DEFAULT '', -- 刮刮樂頁標題
  notice       TEXT NOT NULL DEFAULT '',
  fallback     TEXT NOT NULL DEFAULT '未中獎',
  scratch_text TEXT NOT NULL DEFAULT '',  -- 刮漆上的字
  hint_text    TEXT NOT NULL DEFAULT '',  -- 刮漆上的提示
  theme        TEXT NOT NULL DEFAULT '{}', -- JSON：main / accent / bg1 / bg2 / scratch
  active       INTEGER NOT NULL DEFAULT 1,
  created_at   INTEGER NOT NULL
);
INSERT INTO campaigns (id, name, title, notice, fallback, scratch_text, hint_text, theme, created_at)
  SELECT 1, '開學季抽獎',
    COALESCE((SELECT value FROM settings WHERE key = 'title'), '📚 開學季專屬刮刮樂 ✏️'),
    COALESCE((SELECT value FROM settings WHERE key = 'notice'), ''),
    COALESCE((SELECT value FROM settings WHERE key = 'fallback'), '未中獎'),
    '📚 開學快樂 刮開驚喜', '👉 刮開圖層，開啟新學期！',
    '{"main":"#16a34a","accent":"#f97316","bg1":"#fefce8","bg2":"#ecfdf5","scratch":"#fbbf24"}',
    CAST(strftime('%s','now') AS INTEGER) * 1000
  WHERE NOT EXISTS (SELECT 1 FROM campaigns);
INSERT OR IGNORE INTO settings (key, value) VALUES ('default_campaign', '1');

ALTER TABLE prizes  ADD COLUMN campaign_id INTEGER NOT NULL DEFAULT 1;
ALTER TABLE serials ADD COLUMN campaign_id INTEGER NOT NULL DEFAULT 1;
ALTER TABLE rewards ADD COLUMN campaign_id INTEGER NOT NULL DEFAULT 1;
ALTER TABLE draws   ADD COLUMN campaign_id INTEGER NOT NULL DEFAULT 1;
CREATE INDEX IF NOT EXISTS prizes_campaign  ON prizes (campaign_id, sort, id);
CREATE INDEX IF NOT EXISTS serials_campaign ON serials (campaign_id, created_at);
CREATE INDEX IF NOT EXISTS rewards_campaign ON rewards (campaign_id, prize_name, sent_at, id);
CREATE INDEX IF NOT EXISTS draws_campaign   ON draws (campaign_id, at);
