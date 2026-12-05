-- 活動結束時間：時間到後未使用的序號不能再刮，已刮過的仍可查看結果
ALTER TABLE campaigns ADD COLUMN end_at INTEGER;
