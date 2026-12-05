-- 熱感印表機列印：每個活動的票券版面設定；序號記錄列印時間
ALTER TABLE campaigns ADD COLUMN print_cfg TEXT NOT NULL DEFAULT '{}';
ALTER TABLE serials ADD COLUMN printed_at INTEGER;
