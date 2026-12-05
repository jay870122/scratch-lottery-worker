-- 序號備註（例如：門市發放、IG 抽獎、12/5 市集）
ALTER TABLE serials ADD COLUMN note TEXT;
CREATE INDEX IF NOT EXISTS serials_note ON serials (campaign_id, note);
