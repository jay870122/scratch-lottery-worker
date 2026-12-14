-- 刮開時間：還沒刮開的抽獎，重新掃描時照樣顯示成還沒刮的刮刮卡
ALTER TABLE draws ADD COLUMN revealed_at INTEGER;
UPDATE draws SET revealed_at = at;
