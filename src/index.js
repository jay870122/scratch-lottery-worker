import PLAY_HTML from './play.html';
import BOARD_HTML from './board.html';
import ADMIN_HTML from './admin.html';
import JSQR from './vendor/jsqr.min.js.txt'; // jsQR 1.4.0（Apache-2.0，見 vendor/jsqr.LICENSE.txt）

const VERSION = '1.0.0';
const TZ = 8 * 3600e3; // 台灣時間

// ---------- 小工具 ----------
const CORS = { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Methods': 'GET, OPTIONS' };
const json = (data, status = 200, headers = {}) =>
  new Response(JSON.stringify(data), { status, headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...headers } });
const html = (body, headers = {}) => new Response(body, { headers: { 'Content-Type': 'text/html; charset=utf-8', ...headers } });
const pad = (n) => String(n).padStart(2, '0');
const taipei = (ms) => new Date(ms + TZ);
const fmtTime = (ms) => { const d = taipei(ms); return `${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}:${pad(d.getUTCSeconds())}`; };
const fmtFull = (ms) => { const d = taipei(ms); return `${d.getUTCFullYear()}/${d.getUTCMonth() + 1}/${d.getUTCDate()} ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}:${pad(d.getUTCSeconds())}`; };
const dayStart = (ms) => { const d = taipei(ms); return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()) - TZ; };
const mask = (c) => (c = String(c), c.length > 4 ? c.slice(0, 2) + '****' + c.slice(-2) : c);

async function hmac(secret, msg) {
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const sig = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(msg));
  return btoa(String.fromCharCode(...new Uint8Array(sig))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
function safeEqual(a, b) {
  a = String(a ?? ''); b = String(b ?? '');
  let r = a.length ^ b.length;
  for (let i = 0; i < Math.max(a.length, b.length); i++) r |= (a.charCodeAt(i) || 0) ^ (b.charCodeAt(i) || 0);
  return r === 0;
}

async function getSettings(db) {
  const { results } = await db.prepare('SELECT key, value FROM settings').all();
  return Object.fromEntries(results.map((r) => [r.key, r.value ?? '']));
}

/** 最新 5 筆（只給獎品名稱；不公開別人的領獎內容） */
async function lastLogs(db) {
  const { results } = await db.prepare('SELECT prize_name FROM draws ORDER BY at DESC, id DESC LIMIT 5').all();
  return results.map((r) => ({ name: r.prize_name, url: '' }));
}

// ---------- 抽獎（原子操作） ----------
async function drawSerial(db, code, settings) {
  const played = async () => {
    const d = await db.prepare(`SELECT d.prize_name, d.reward, COALESCE(d.color, (SELECT color FROM prizes WHERE name = d.prize_name ORDER BY id LIMIT 1)) AS color
      FROM draws d WHERE d.serial = ?`).bind(code).first();
    return d && { result: 'played', prizeName: d.prize_name, prizeUrl: d.reward || '', prizeColor: d.color || '' };
  };
  const prev = await played();
  if (prev) return prev;
  const s = await db.prepare('SELECT used FROM serials WHERE code = ?').bind(code).first();
  if (!s) return { error: '序號無效' };
  if (s.used) return { error: '序號已使用' };

  for (let attempt = 0; attempt < 6; attempt++) {
    const { results: prizes } = await db.prepare('SELECT id, name, probability, color FROM prizes WHERE active = 1 AND remaining > 0 ORDER BY sort, id').all();
    // 與原本相同：依序累加機率，落在誰就是誰；總和不足 1 時剩下的機率歸最後一個有庫存的獎品
    let pick = null;
    if (prizes.length) {
      const r = Math.random();
      let sum = 0;
      for (let i = 0; i < prizes.length; i++) {
        sum += Number(prizes[i].probability) || 0;
        if (r < sum || i === prizes.length - 1) { pick = prizes[i]; break; }
      }
    }
    const name = pick ? pick.name : settings.fallback || '未中獎';
    const color = pick ? pick.color : (await db.prepare('SELECT color FROM prizes WHERE name = ? LIMIT 1').bind(name).first())?.color || null;
    const now = Date.now(), nonce = crypto.randomUUID();
    const mine = 'EXISTS (SELECT 1 FROM draws WHERE serial = ?1 AND nonce = ?2)';
    let res;
    try {
      res = await db.batch([
        db.prepare(`INSERT INTO draws (serial, prize_name, color, nonce, at)
          SELECT ?1, ?2, ?3, ?4, ?5 WHERE EXISTS (SELECT 1 FROM serials WHERE code = ?1 AND used = 0)
            AND (?6 IS NULL OR EXISTS (SELECT 1 FROM prizes WHERE id = ?6 AND remaining > 0))`)
          .bind(code, name, color, nonce, now, pick ? pick.id : null),
        db.prepare(`UPDATE serials SET used = 1, used_at = ?3 WHERE code = ?1 AND used = 0 AND ${mine}`).bind(code, nonce, now),
        db.prepare(`UPDATE prizes SET remaining = remaining - 1 WHERE id = ?3 AND remaining > 0 AND ${mine}`).bind(code, nonce, pick ? pick.id : null),
        // 從領獎內容池發出一筆（同一筆不會發給兩個人）
        db.prepare(`UPDATE rewards SET serial = ?1, sent_at = ?4
          WHERE id = (SELECT id FROM rewards WHERE prize_name = ?3 AND sent_at IS NULL ORDER BY id LIMIT 1) AND ${mine}`).bind(code, nonce, name, now),
        db.prepare(`UPDATE draws SET reward = (SELECT content FROM rewards WHERE serial = ?1) WHERE serial = ?1 AND nonce = ?2`).bind(code, nonce),
      ]);
    } catch (e) {
      if (!/UNIQUE/i.test(String(e?.message ?? e))) throw e;
      return (await played()) || { error: '系統忙碌' }; // 同一個序號同時被送出兩次
    }
    if (res[0].meta.changes === 1) {
      const d = await db.prepare('SELECT reward FROM draws WHERE serial = ?').bind(code).first();
      return { result: 'new', prizeName: name, prizeUrl: d?.reward || '', prizeColor: color || '' };
    }
    const again = await played();
    if (again) return again;
    const s2 = await db.prepare('SELECT used FROM serials WHERE code = ?').bind(code).first();
    if (!s2 || s2.used) return { error: '序號已使用' };
    // 抽中的獎品剛好被別人抽完 → 重抽
  }
  return { error: '系統忙碌' };
}

// ---------- 公開 API（與原本 GAS 相同格式） ----------
async function handleApi(env, url) {
  const db = env.DB;
  const action = url.searchParams.get('action');
  if (action === 'getDashboard') return json(await dashboard(db), 200, CORS);

  const settings = await getSettings(db);
  const base = { notice: settings.notice || '', title: settings.title || '' };
  if (action === 'getNotice' || action === 'getLogs') return json({ status: 'success', ...base, logs: await lastLogs(db) }, 200, CORS);

  const code = String(url.searchParams.get('code') || '').trim();
  if (!code) return json({ status: 'error', message: '序號缺失', ...base, logs: await lastLogs(db) }, 200, CORS);
  try {
    const r = await drawSerial(db, code, settings);
    if (r.error) return json({ status: 'error', message: r.error, ...base, logs: await lastLogs(db) }, 200, CORS);
    return json({ status: 'success', ...r, ...base, logs: await lastLogs(db) }, 200, CORS);
  } catch (e) {
    console.error(e);
    return json({ status: 'error', message: '系統忙碌', ...base, logs: [] }, 200, CORS);
  }
}

async function dashboard(db) {
  const start = dayStart(Date.now());
  const [today, recent] = await db.batch([
    db.prepare('SELECT prize_name, COUNT(*) AS n FROM draws WHERE at >= ? GROUP BY prize_name ORDER BY n DESC').bind(start),
    db.prepare('SELECT serial, prize_name, at FROM draws ORDER BY at DESC, id DESC LIMIT 10'),
  ]);
  const prizeCounts = {};
  let todayCount = 0;
  for (const r of today.results) { prizeCounts[r.prize_name] = r.n; todayCount += r.n; }
  return { todayCount, prizeCounts, recentLogs: recent.results.map((r) => ({ code: mask(r.serial), prize: r.prize_name, time: fmtTime(r.at) })) };
}

// ---------- 後台 ----------
const COOKIE = 'adm';
async function isAdmin(request, env) {
  if (!env.ADMIN_PASSWORD) return false;
  const m = (request.headers.get('Cookie') || '').match(/(?:^|;\s*)adm=([^;]+)/);
  if (!m) return false;
  const [exp, sig] = m[1].split('.');
  return Number(exp) > Date.now() && safeEqual(sig, await hmac(env.ADMIN_PASSWORD + ':adm', exp));
}

/** 解析從 Google 試算表複製的內容（Tab 分隔，含引號包住的多行儲存格） */
function parseTable(text) {
  text = String(text || '').replace(/\r\n?/g, '\n');
  const sep = '\t'; // 從 Google 試算表複製的資料一律是 Tab 分隔
  const rows = [];
  let row = [], cell = '', q = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (q) {
      if (ch === '"') { if (text[i + 1] === '"') { cell += '"'; i++; } else q = false; }
      else cell += ch;
    } else if (ch === '"' && cell === '') q = true;
    else if (ch === sep) { row.push(cell); cell = ''; }
    else if (ch === '\n') { row.push(cell); rows.push(row); row = []; cell = ''; }
    else cell += ch;
  }
  if (cell !== '' || row.length) { row.push(cell); rows.push(row); }
  return rows.map((r) => r.map((c) => c.trim())).filter((r) => r.some((c) => c));
}

/** 「2026/8/21 下午 5:51:26」「2026/8/21 17:51」→ 毫秒（台灣時間） */
function parseSheetTime(s) {
  const m = String(s || '').match(/(\d{4})[/-](\d{1,2})[/-](\d{1,2})\s*(上午|下午|AM|PM)?\s*(\d{1,2}):(\d{2})(?::(\d{2}))?\s*(AM|PM)?/i);
  if (!m) return null;
  let h = Number(m[5]);
  const ap = (m[4] || m[8] || '').toUpperCase();
  if ((ap === '下午' || ap === 'PM') && h < 12) h += 12;
  if ((ap === '上午' || ap === 'AM') && h === 12) h = 0;
  return Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]), h, Number(m[6]), Number(m[7] || 0)) - TZ;
}

const randomCode = (prefix, n = 10) => {
  const A = 'ABCDEFGHJKLMNPQRSTUVWXYZ', b = crypto.getRandomValues(new Uint8Array(n));
  return prefix + Array.from(b, (x) => A[x % A.length]).join('');
};

async function runChunks(db, stmts, size = 90) {
  let changes = 0;
  for (let i = 0; i < stmts.length; i += size) {
    const res = await db.batch(stmts.slice(i, i + size));
    for (const r of res) changes += r.meta.changes || 0;
  }
  return changes;
}

const csv = (rows) => '﻿' + rows.map((r) => r.map((c) => {
  const s = String(c ?? '');
  return /[",\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
}).join(',')).join('\n');

async function handleAdmin(request, env, url) {
  const db = env.DB, path = url.pathname, method = request.method;
  if (path === '/admin' || path === '/admin/') return html(ADMIN_HTML, { 'Cache-Control': 'no-store' });

  if (path === '/admin/login' && method === 'POST') {
    const { password } = await request.json().catch(() => ({}));
    if (!env.ADMIN_PASSWORD || !safeEqual(password, env.ADMIN_PASSWORD)) {
      await new Promise((r) => setTimeout(r, 800));
      return json({ ok: false, error: '密碼錯誤' }, 401);
    }
    const exp = String(Date.now() + 7 * 86400e3);
    const val = `${exp}.${await hmac(env.ADMIN_PASSWORD + ':adm', exp)}`;
    return json({ ok: true }, 200, { 'Set-Cookie': `${COOKIE}=${val}; Path=/admin; HttpOnly; Secure; SameSite=Strict; Max-Age=604800` });
  }
  if (path === '/admin/logout') return json({ ok: true }, 200, { 'Set-Cookie': `${COOKIE}=; Path=/admin; Max-Age=0` });

  if (!(await isAdmin(request, env))) return json({ ok: false, error: '請先登入', login: true }, 401);
  if (method !== 'GET' && !(request.headers.get('Content-Type') || '').includes('application/json')) return json({ ok: false, error: 'bad request' }, 400);
  const body = method === 'POST' ? await request.json().catch(() => ({})) : {};
  const q = (k) => url.searchParams.get(k) || '';

  // 總覽
  if (path === '/admin/api/overview') {
    const start = dayStart(Date.now());
    const [ser, dr, prizes, batches] = await db.batch([
      db.prepare('SELECT COUNT(*) AS total, COALESCE(SUM(used), 0) AS used FROM serials'),
      db.prepare('SELECT COUNT(*) AS total, COALESCE(SUM(at >= ?), 0) AS today FROM draws').bind(start),
      db.prepare(`SELECT p.*, (SELECT COUNT(*) FROM rewards r WHERE r.prize_name = p.name AND r.sent_at IS NULL) AS pool_left,
          (SELECT COUNT(*) FROM rewards r WHERE r.prize_name = p.name) AS pool_total,
          (SELECT COUNT(*) FROM draws d WHERE d.prize_name = p.name) AS won
        FROM prizes p ORDER BY sort, id`),
      db.prepare('SELECT batch, COUNT(*) AS total, SUM(used) AS used FROM serials GROUP BY batch ORDER BY MAX(created_at) DESC'),
    ]);
    const fallbackPool = await db.prepare('SELECT COUNT(*) AS n FROM rewards WHERE prize_name = ? AND sent_at IS NULL').bind((await getSettings(db)).fallback || '未中獎').first();
    return json({ ok: true, version: VERSION, serials: ser.results[0], draws: dr.results[0], prizes: prizes.results, batches: batches.results,
      settings: await getSettings(db), fallbackPool: fallbackPool?.n || 0, dashboard: await dashboard(db) });
  }

  // 獎品：整份清單儲存
  if (path === '/admin/api/prizes' && method === 'POST') {
    const list = Array.isArray(body.prizes) ? body.prizes : [];
    for (const p of list) {
      if (!String(p.name || '').trim()) return json({ ok: false, error: '獎品名稱不能空白' }, 400);
      const pr = Number(p.probability);
      if (!(pr >= 0 && pr <= 1)) return json({ ok: false, error: `【${p.name}】機率需在 0%～100%` }, 400);
      if (!(Number(p.remaining) >= 0)) return json({ ok: false, error: `【${p.name}】剩餘數量需為 0 以上` }, 400);
    }
    const keep = list.filter((p) => p.id).map((p) => Number(p.id));
    const stmts = [db.prepare(`DELETE FROM prizes WHERE id NOT IN (${keep.map(() => '?').join(',') || 'NULL'})`).bind(...keep)];
    list.forEach((p, i) => {
      const v = [String(p.name).trim(), Number(p.probability), Math.trunc(Number(p.remaining)), p.color || null, i, p.active === false ? 0 : 1];
      stmts.push(p.id
        ? db.prepare('UPDATE prizes SET name = ?, probability = ?, remaining = ?, color = ?, sort = ?, active = ? WHERE id = ?').bind(...v, Number(p.id))
        : db.prepare('INSERT INTO prizes (name, probability, remaining, color, sort, active) VALUES (?, ?, ?, ?, ?, ?)').bind(...v));
    });
    await db.batch(stmts);
    return json({ ok: true });
  }

  // 設定（公告、保底獎、標題）
  if (path === '/admin/api/settings' && method === 'POST') {
    const stmts = ['notice', 'fallback', 'title'].filter((k) => k in body)
      .map((k) => db.prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').bind(k, String(body[k] ?? '')));
    if (stmts.length) await db.batch(stmts);
    return json({ ok: true });
  }

  // 序號
  if (path === '/admin/api/serials' && method === 'GET') {
    const where = [], args = [];
    if (q('q')) { where.push('code LIKE ?'); args.push('%' + q('q').toUpperCase() + '%'); }
    if (q('batch')) { where.push('batch IS ?'); args.push(q('batch') === '(未分類)' ? null : q('batch')); }
    if (q('status') === 'used') where.push('used = 1');
    if (q('status') === 'unused') where.push('used = 0');
    const w = where.length ? 'WHERE ' + where.join(' AND ') : '';
    const { results } = await db.prepare(`SELECT s.code, s.used, s.used_at, s.batch, (SELECT prize_name FROM draws WHERE serial = s.code) AS prize
      FROM serials s ${w} ORDER BY s.created_at DESC, s.code LIMIT 300 OFFSET ?`).bind(...args, Number(q('offset')) || 0).all();
    const total = await db.prepare(`SELECT COUNT(*) AS n FROM serials ${w}`).bind(...args).first();
    return json({ ok: true, serials: results, total: total.n });
  }
  if (path === '/admin/api/serials/import' && method === 'POST') {
    // 每列：序號 [Tab 狀態「已使用」] [其他欄位…]；第一欄不是序號格式的列（例如標題）會略過
    const rows = parseTable(body.text);
    const batch = String(body.batch || '').trim() || null, now = Date.now();
    const stmts = [];
    for (const r of rows) {
      const code = String(r[0] || '').trim();
      if (!/^[A-Za-z0-9_-]{3,64}$/.test(code)) continue;
      const used = r.some((c) => c === '已使用') ? 1 : 0;
      const b = batch || (r[3] && !/^https?:/.test(r[3]) ? r[3] : null);
      stmts.push(db.prepare('INSERT INTO serials (code, used, used_at, batch, created_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT(code) DO NOTHING').bind(code, used, used ? now : null, b, now));
    }
    const added = await runChunks(db, stmts);
    return json({ ok: true, read: stmts.length, added });
  }
  if (path === '/admin/api/serials/generate' && method === 'POST') {
    const count = Math.trunc(Number(body.count));
    if (!(count >= 1 && count <= 5000)) return json({ ok: false, error: '數量需為 1～5000' }, 400);
    const prefix = String(body.prefix ?? 'LINE').toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 10);
    const batch = String(body.batch || '').trim() || null, now = Date.now();
    const codes = new Set();
    while (codes.size < count) codes.add(randomCode(prefix));
    const stmts = [...codes].map((c) => db.prepare('INSERT OR IGNORE INTO serials (code, used, batch, created_at) VALUES (?, 0, ?, ?)').bind(c, batch, now));
    const added = await runChunks(db, stmts);
    return json({ ok: true, added, codes: [...codes] });
  }
  if (path === '/admin/api/serials/delete' && method === 'POST') {
    const codes = (Array.isArray(body.codes) ? body.codes : []).map(String).slice(0, 5000);
    const stmts = codes.map((c) => db.prepare('DELETE FROM serials WHERE code = ? AND used = 0').bind(c));
    return json({ ok: true, deleted: await runChunks(db, stmts) });
  }
  if (path === '/admin/api/serials/export') {
    const play = env.PLAY_URL || url.origin + '/';
    const args = [], where = [];
    if (q('batch')) { where.push('batch IS ?'); args.push(q('batch') === '(未分類)' ? null : q('batch')); }
    if (q('status') === 'unused') where.push('used = 0');
    const { results } = await db.prepare(`SELECT code, used, used_at, batch FROM serials ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY created_at, code`).bind(...args).all();
    const sep = play.includes('?') ? '&' : '?';
    return new Response(csv([['序號', '狀態', '網址', '活動', '使用時間'], ...results.map((r) => [r.code, r.used ? '已使用' : '', play + sep + 'code=' + r.code, r.batch || '', r.used_at ? fmtFull(r.used_at) : ''])]), {
      headers: { 'Content-Type': 'text/csv; charset=utf-8', 'Content-Disposition': `attachment; filename="serials.csv"` },
    });
  }

  // 領獎內容池
  if (path === '/admin/api/rewards' && method === 'GET') {
    const where = [], args = [];
    if (q('prize')) { where.push('prize_name = ?'); args.push(q('prize')); }
    if (q('status') === 'sent') where.push('sent_at IS NOT NULL');
    if (q('status') === 'unsent') where.push('sent_at IS NULL');
    const w = where.length ? 'WHERE ' + where.join(' AND ') : '';
    const { results } = await db.prepare(`SELECT id, prize_name, content, serial, sent_at FROM rewards ${w} ORDER BY id DESC LIMIT 300 OFFSET ?`).bind(...args, Number(q('offset')) || 0).all();
    const total = await db.prepare(`SELECT COUNT(*) AS n FROM rewards ${w}`).bind(...args).first();
    return json({ ok: true, rewards: results, total: total.n });
  }
  if (path === '/admin/api/rewards/import' && method === 'POST') {
    // 兩種貼法：①整張表（獎項 Tab 內容 Tab 已發送）②指定獎項＋每行一筆內容
    const stmts = [], now = Date.now();
    const prize = String(body.prize || '').trim();
    if (prize) {
      for (const r of parseTable(body.text)) {
        const content = r.join('\t').trim();
        if (content) stmts.push(db.prepare('INSERT INTO rewards (prize_name, content) VALUES (?, ?)').bind(prize, content));
      }
    } else {
      for (const r of parseTable(body.text)) {
        if (r.length < 2 || !r[0] || !r[1] || r[0] === '獎項') continue;
        const sent = r[2] === '已發送' ? now : null;
        stmts.push(db.prepare('INSERT INTO rewards (prize_name, content, sent_at) VALUES (?, ?, ?)').bind(r[0], r[1], sent));
      }
    }
    return json({ ok: true, added: await runChunks(db, stmts) });
  }
  if (path === '/admin/api/rewards/delete' && method === 'POST') {
    const ids = (Array.isArray(body.ids) ? body.ids : []).map(Number).filter(Boolean);
    const stmts = ids.map((id) => db.prepare('DELETE FROM rewards WHERE id = ? AND sent_at IS NULL').bind(id));
    return json({ ok: true, deleted: await runChunks(db, stmts) });
  }

  // 抽獎紀錄
  if (path === '/admin/api/draws' && method === 'GET') {
    const where = [], args = [];
    if (q('q')) { where.push('(serial LIKE ? OR prize_name LIKE ?)'); args.push('%' + q('q') + '%', '%' + q('q') + '%'); }
    if (q('prize')) { where.push('prize_name = ?'); args.push(q('prize')); }
    const w = where.length ? 'WHERE ' + where.join(' AND ') : '';
    const { results } = await db.prepare(`SELECT id, serial, prize_name, reward, at FROM draws ${w} ORDER BY at DESC, id DESC LIMIT 300 OFFSET ?`).bind(...args, Number(q('offset')) || 0).all();
    const total = await db.prepare(`SELECT COUNT(*) AS n FROM draws ${w}`).bind(...args).first();
    return json({ ok: true, draws: results, total: total.n });
  }
  if (path === '/admin/api/draws/export') {
    const { results } = await db.prepare('SELECT serial, prize_name, reward, at FROM draws ORDER BY at, id').all();
    return new Response(csv([['序號', '獎品', '領獎內容', '時間'], ...results.map((r) => [r.serial, r.prize_name, r.reward || '', fmtFull(r.at)])]), {
      headers: { 'Content-Type': 'text/csv; charset=utf-8', 'Content-Disposition': `attachment; filename="draws.csv"` },
    });
  }
  if (path === '/admin/api/draws/import' && method === 'POST') {
    // 每列：序號 Tab 獎品 Tab 網址 Tab 時間（舊「抽獎紀錄」表）；同時把序號標成已使用、對應的領獎內容標成已發送
    const stmts = [];
    let read = 0;
    for (const r of parseTable(body.text)) {
      const code = String(r[0] || '').replace(/^'/, '').trim();
      if (!code || code === '序號' || !r[1]) continue;
      read++;
      const at = parseSheetTime(r[3]) || Date.now();
      stmts.push(
        db.prepare('INSERT OR IGNORE INTO draws (serial, prize_name, reward, at) VALUES (?, ?, ?, ?)').bind(code, r[1], r[2] || null, at),
        db.prepare('UPDATE serials SET used = 1, used_at = COALESCE(used_at, ?) WHERE code = ?').bind(at, code),
      );
      if (r[2]) stmts.push(db.prepare('UPDATE rewards SET serial = ?1, sent_at = COALESCE(sent_at, ?2) WHERE id = (SELECT id FROM rewards WHERE content = ?3 AND prize_name = ?4 AND serial IS NULL ORDER BY sent_at IS NULL, id LIMIT 1) AND NOT EXISTS (SELECT 1 FROM rewards WHERE serial = ?1)').bind(code, at, r[2], r[1]));
    }
    await runChunks(db, stmts);
    return json({ ok: true, read });
  }
  if (path === '/admin/api/draws/undo' && method === 'POST') {
    // 撤銷一筆抽獎：序號恢復可用、獎品數量加回、領獎內容放回池子
    const d = await db.prepare('SELECT serial, prize_name FROM draws WHERE id = ?').bind(Number(body.id)).first();
    if (!d) return json({ ok: false, error: '找不到紀錄' }, 404);
    await db.batch([
      db.prepare('DELETE FROM draws WHERE id = ?').bind(Number(body.id)),
      db.prepare('UPDATE serials SET used = 0, used_at = NULL WHERE code = ?').bind(d.serial),
      db.prepare('UPDATE prizes SET remaining = remaining + 1 WHERE id = (SELECT id FROM prizes WHERE name = ? ORDER BY id LIMIT 1)').bind(d.prize_name),
      db.prepare('UPDATE rewards SET serial = NULL, sent_at = NULL WHERE serial = ?').bind(d.serial),
    ]);
    return json({ ok: true });
  }

  return json({ ok: false, error: 'not found' }, 404);
}

// ---------- 入口 ----------
export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const path = url.pathname;
    try {
      if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: { ...CORS, 'Access-Control-Max-Age': '86400' } });
      if (path === '/health') return json({ ok: true, version: VERSION });
      if (path === '/api' || path === '/exec') return await handleApi(env, url);
      if (path === '/jsqr.js') return new Response(JSQR, { headers: { 'Content-Type': 'text/javascript; charset=utf-8', 'Cache-Control': 'public, max-age=604800' } });
      if (path === '/favicon.ico') return new Response(null, { status: 204 });
      if (path === '/board') return html(BOARD_HTML, { 'Cache-Control': 'no-store' });
      if (path.startsWith('/admin')) return await handleAdmin(request, env, url);
      if (path === '/' || path === '/index.html') {
        // 相容舊的網址形式：/?action=getDashboard 直接回 JSON
        if (url.searchParams.get('action')) return await handleApi(env, url);
        return html(PLAY_HTML, { 'Cache-Control': 'no-store' });
      }
      return new Response('Not found', { status: 404 });
    } catch (e) {
      console.error(e);
      return json({ ok: false, error: '系統忙碌，請稍後再試' }, 500);
    }
  },
};
