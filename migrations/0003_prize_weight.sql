-- 獎品改用權重：機率 = 權重 ÷ 目前還有庫存的獎品權重總和（原本的機率 ×100 當作權重，機率不變）
ALTER TABLE prizes ADD COLUMN weight REAL NOT NULL DEFAULT 0;
UPDATE prizes SET weight = ROUND(probability * 100, 6);
