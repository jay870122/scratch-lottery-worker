-- 剩餘數量可勾選「跟領獎內容連動」：剩餘 = 這個獎品還沒發出去的領獎內容筆數
ALTER TABLE prizes ADD COLUMN link_pool INTEGER NOT NULL DEFAULT 0;
