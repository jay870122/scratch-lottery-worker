import PLAY_HTML from './play.html';
import { ICONS } from './icons.js';
import BOARD_HTML from './board.html';
import ADMIN_HTML from './admin.html';
import { printPage, cleanPrint, parsePrint } from './print.js';
import { qrPng, zip } from './qrzip.js';
import QRCODE_JS from './vendor/qrcode.mjs.txt'; // 給後台瀏覽器畫卡片圖用
import CARD_JS from './card.js.txt'; // 卡片圖繪圖程式（後台、集點卡產生器共用）
import QRCARD_HTML from './qrcard.html';
import JSQR from './vendor/jsqr.min.js.txt'; // jsQR 1.4.0（Apache-2.0，見 vendor/jsqr.LICENSE.txt）

const VERSION = '1.27.0';
const cleanNote = (v) => String(v ?? '').replace(/\s+/g, ' ').trim().slice(0, 60) || null;
// 獎品有沒有庫存：勾了「連動領獎內容」就看領獎內容池，否則看剩餘數量
const IN_STOCK = '(CASE WHEN p.link_pool = 1 THEN EXISTS (SELECT 1 FROM rewards r WHERE r.campaign_id = p.campaign_id AND r.prize_name = p.name AND r.sent_at IS NULL) ELSE p.remaining > 0 END)';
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

// ---------- 活動 ----------
const DEFAULT_THEME = { main: '#16a34a', accent: '#f97316', bg1: '#fefce8', bg2: '#ecfdf5', scratch: '#fbbf24' };
const HEX = /^#[0-9a-fA-F]{6}$/;
function cleanTheme(t) {
  const out = { ...DEFAULT_THEME };
  for (const k of Object.keys(DEFAULT_THEME)) if (HEX.test(t?.[k] || '')) out[k] = t[k].toLowerCase();
  return out;
}
function parseTheme(s) { try { return cleanTheme(JSON.parse(s || '{}')); } catch { return { ...DEFAULT_THEME }; } }

async function defaultCampaignId(db) {
  const r = await db.prepare("SELECT value FROM settings WHERE key = 'default_campaign'").first();
  return Number(r?.value) || 1;
}
async function getCampaign(db, id) {
  return id ? db.prepare('SELECT * FROM campaigns WHERE id = ?').bind(Number(id)).first() : null;
}
/** 給前端的活動資料（標題、公告、配色、刮漆文字） */
const ended = (c, now = Date.now()) => !!(c.end_at && now >= c.end_at);
const fmtMin = (ms) => fmtFull(ms).replace(/:\d{2}$/, '');
const publicCampaign = (c) => c && ({
  endAt: c.end_at || null, ended: ended(c), endText: c.end_at ? fmtMin(c.end_at) : '',
  id: c.id, title: c.title || c.name, notice: c.notice || '', theme: parseTheme(c.theme),
  scratchText: c.scratch_text || '刮開看看', hintText: c.hint_text || '👉 用手指刮開圖層！', active: !!c.active,
});

/** 最新 5 筆（只給獎品名稱；不公開別人的領獎內容） */
async function lastLogs(db, cid) {
  const { results } = await db.prepare('SELECT prize_name FROM draws WHERE campaign_id = ? ORDER BY at DESC, id DESC LIMIT 5').bind(cid).all();
  return results.map((r) => ({ name: r.prize_name, url: '' }));
}

// ---------- 抽獎（原子操作） ----------
async function drawSerial(db, code) {
  const played = async () => {
    const d = await db.prepare(`SELECT d.prize_name, d.reward, d.campaign_id, d.revealed_at,
        COALESCE(d.color, (SELECT color FROM prizes WHERE name = d.prize_name AND campaign_id = d.campaign_id ORDER BY id LIMIT 1)) AS color
      FROM draws d WHERE d.serial = ?`).bind(code).first();
    // 已經抽出但還沒刮開 → 回傳 new，讓客人重新掃描時看到的還是沒刮的刮刮卡
    return d && { result: d.revealed_at ? 'played' : 'new', cid: d.campaign_id, prizeName: d.prize_name, prizeUrl: d.reward || '', prizeColor: d.color || '' };
  };
  const prev = await played();
  if (prev) return prev;
  const s = await db.prepare('SELECT used, campaign_id FROM serials WHERE code = ?').bind(code).first();
  if (!s) return { error: '序號無效' };
  const cid = s.campaign_id;
  if (s.used) return { error: '序號已使用', cid };
  const camp = await getCampaign(db, cid);
  if (!camp || !camp.active) return { error: '此活動已結束', cid };
  if (ended(camp)) return { error: `此活動已於 ${fmtMin(camp.end_at)} 結束`, cid };

  for (let attempt = 0; attempt < 6; attempt++) {
    const { results: prizes } = await db.prepare(`SELECT p.id, p.name, p.weight, p.color FROM prizes p WHERE p.campaign_id = ? AND p.active = 1 AND p.weight > 0 AND ${IN_STOCK} ORDER BY p.sort, p.id`).bind(cid).all();
    // 加權抽獎：機率 = 權重 ÷ 目前還有庫存的獎品權重總和（某個獎品抽完，它的機率按比例分給其他獎品）
    let pick = null;
    const total = prizes.reduce((a, p) => a + (Number(p.weight) || 0), 0);
    if (total > 0) {
      let r = Math.random() * total;
      for (const p of prizes) { r -= Number(p.weight) || 0; if (r < 0) { pick = p; break; } }
      pick = pick || prizes[prizes.length - 1];
    }
    const name = pick ? pick.name : camp.fallback || '未中獎';
    const color = pick ? pick.color : (await db.prepare('SELECT color FROM prizes WHERE campaign_id = ? AND name = ? LIMIT 1').bind(cid, name).first())?.color || null;
    const now = Date.now(), nonce = crypto.randomUUID();
    const mine = 'EXISTS (SELECT 1 FROM draws WHERE serial = ?1 AND nonce = ?2)';
    let res;
    try {
      res = await db.batch([
        db.prepare(`INSERT INTO draws (serial, prize_name, color, nonce, at, campaign_id)
          SELECT ?1, ?2, ?3, ?4, ?5, ?7 WHERE EXISTS (SELECT 1 FROM serials WHERE code = ?1 AND used = 0)
            AND (?6 IS NULL OR EXISTS (SELECT 1 FROM prizes p WHERE p.id = ?6 AND ${IN_STOCK}))`)
          .bind(code, name, color, nonce, now, pick ? pick.id : null, cid),
        db.prepare(`UPDATE serials SET used = 1, used_at = ?3 WHERE code = ?1 AND used = 0 AND ${mine}`).bind(code, nonce, now),
        db.prepare(`UPDATE prizes SET remaining = remaining - 1 WHERE id = ?3 AND link_pool = 0 AND remaining > 0 AND ${mine}`).bind(code, nonce, pick ? pick.id : null),
        // 從這個活動的領獎內容池發出一筆（同一筆不會發給兩個人）
        db.prepare(`UPDATE rewards SET serial = ?1, sent_at = ?4
          WHERE id = (SELECT id FROM rewards WHERE campaign_id = ?5 AND prize_name = ?3 AND sent_at IS NULL ORDER BY id LIMIT 1) AND ${mine}`).bind(code, nonce, name, now, cid),
        db.prepare(`UPDATE draws SET reward = (SELECT content FROM rewards WHERE serial = ?1) WHERE serial = ?1 AND nonce = ?2`).bind(code, nonce),
      ]);
    } catch (e) {
      if (!/UNIQUE/i.test(String(e?.message ?? e))) throw e;
      return (await played()) || { error: '系統忙碌', cid }; // 同一個序號同時被送出兩次
    }
    if (res[0].meta.changes === 1) {
      const d = await db.prepare('SELECT reward FROM draws WHERE serial = ?').bind(code).first();
      return { result: 'new', cid, prizeName: name, prizeUrl: d?.reward || '', prizeColor: color || '' };
    }
    const again = await played();
    if (again) return again;
    const s2 = await db.prepare('SELECT used FROM serials WHERE code = ?').bind(code).first();
    if (!s2 || s2.used) return { error: '序號已使用', cid };
    // 抽中的獎品剛好被別人抽完 → 重抽
  }
  return { error: '系統忙碌', cid };
}

// ---------- 公開 API（與原本 GAS 相同格式，另附 campaign） ----------
async function handleApi(env, url) {
  const db = env.DB;
  const action = url.searchParams.get('action');
  const cParam = Number(url.searchParams.get('c')) || null;
  if (action === 'getDashboard') return json(await dashboard(db, cParam), 200, CORS);

  const withCampaign = async (cid, extra) => {
    const c = publicCampaign(await getCampaign(db, cid)) || publicCampaign(await getCampaign(db, await defaultCampaignId(db)));
    return json({ ...extra, notice: c?.notice || '', title: c?.title || '', campaign: c, logs: c ? await lastLogs(db, c.id) : [] }, 200, CORS);
  };
  if (action === 'getNotice' || action === 'getLogs') return withCampaign(cParam || (await defaultCampaignId(db)), { status: 'success' });

  const code = String(url.searchParams.get('code') || '').trim();
  if (action === 'reveal') { // 刮開了：記錄時間，之後再掃就顯示結果
    if (code) await db.prepare('UPDATE draws SET revealed_at = ? WHERE serial = ? AND revealed_at IS NULL').bind(Date.now(), code).run();
    return json({ status: 'success' }, 200, CORS);
  }
  if (!code) return withCampaign(cParam || (await defaultCampaignId(db)), { status: 'error', message: '序號缺失' });
  try {
    const r = await drawSerial(db, code);
    const cid = r.cid || cParam || (await defaultCampaignId(db));
    if (r.error) return withCampaign(cid, { status: 'error', message: r.error });
    const { cid: _, ...rest } = r;
    return withCampaign(cid, { status: 'success', ...rest });
  } catch (e) {
    console.error(e);
    return json({ status: 'error', message: '系統忙碌', notice: '', logs: [] }, 200, CORS);
  }
}

async function dashboard(db, cid) {
  const start = dayStart(Date.now());
  const f = cid ? ' AND campaign_id = ?' : '', a = cid ? [cid] : [];
  const [today, recent] = await db.batch([
    db.prepare(`SELECT prize_name, COUNT(*) AS n FROM draws WHERE at >= ?${f} GROUP BY prize_name ORDER BY n DESC`).bind(start, ...a),
    db.prepare(`SELECT serial, prize_name, at FROM draws WHERE 1${f} ORDER BY at DESC, id DESC LIMIT 10`).bind(...a),
  ]);
  const prizeCounts = {};
  let todayCount = 0;
  for (const r of today.results) { prizeCounts[r.prize_name] = r.n; todayCount += r.n; }
  return { todayCount, prizeCounts, recentLogs: recent.results.map((r) => ({ code: mask(r.serial), prize: r.prize_name, time: fmtTime(r.at), at: r.at, today: r.at >= start })) };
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
  const sep = '\t';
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

/** 空一行分隔的多行內容：每段一筆；"..." 包起來的段落（試算表複製）照樣支援 */
function parseBlocks(text) {
  text = String(text || '').replace(/\r\n?/g, '\n');
  const out = [];
  let cell = '', q = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (q) {
      if (ch === '"') { if (text[i + 1] === '"') { cell += '"'; i++; } else q = false; }
      else cell += ch;
    } else if (ch === '"' && cell.trim() === '') { cell = ''; q = true; }
    else if (ch === '\n' && /^[ \t]*(\n|$)/.test(text.slice(i + 1))) {
      out.push(cell); cell = '';
      while (i + 1 < text.length && /[ \t\n]/.test(text[i + 1])) i++;
    } else cell += ch;
  }
  out.push(cell);
  return out.map((c) => c.trim()).filter(Boolean);
}
const hasBlankLine = (text) => /\n[ \t]*\n\s*\S/.test(String(text || '').replace(/\r\n?/g, '\n').trim());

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
const csvResponse = (rows, name) => new Response(csv(rows), {
  headers: { 'Content-Type': 'text/csv; charset=utf-8', 'Content-Disposition': `attachment; filename*=UTF-8''${encodeURIComponent(name)}` },
});

async function handleAdmin(request, env, url) {
  const db = env.DB, path = url.pathname, method = request.method;
  if (path === '/admin' || path === '/admin/') return html(ADMIN_HTML, { 'Cache-Control': 'no-store' });
  // 不含資料的靜態檔，登入前也要能載入
  if (path === '/admin/card.js') return new Response(CARD_JS, { headers: { 'Content-Type': 'text/javascript; charset=utf-8', 'Cache-Control': 'no-cache' } });
  if (path === '/admin/qrcode.mjs') return new Response(QRCODE_JS, { headers: { 'Content-Type': 'text/javascript; charset=utf-8', 'Cache-Control': 'public, max-age=86400' } });
  if (path === '/admin/qrcard') return html(QRCARD_HTML, { 'Cache-Control': 'no-store' });

  if (path === '/admin/login' && method === 'POST') {
    const { password } = await request.json().catch(() => ({}));
    if (!env.ADMIN_PASSWORD || !safeEqual(password, env.ADMIN_PASSWORD)) {
      await new Promise((r) => setTimeout(r, 800));
      return json({ ok: false, error: env.ADMIN_PASSWORD ? '密碼錯誤' : '尚未設定 ADMIN_PASSWORD' }, 401);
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
  // 目前操作的活動
  const cid = Number(body.cid || q('cid')) || 0;
  const needCampaign = async () => {
    const c = await getCampaign(db, cid);
    if (!c) throw Object.assign(new Error('請先選擇活動'), { status: 400 });
    return c;
  };

  // ----- Windows 一鍵設定檔：設預設印表機、建立免確認列印的捷徑 -----
  if (path === '/admin/print-setup.bat') {
    const admin = url.origin + '/admin';
    const ps = `$ErrorActionPreference = 'Continue'
$Host.UI.RawUI.WindowTitle = '刮刮樂列印設定'
Write-Host ''
Write-Host '=== 刮刮樂列印設定 ===' -ForegroundColor Green
Write-Host ''
# 1. 找熱感印表機
$list = @(Get-Printer | Sort-Object Name)
$p = $list | Where-Object { $_.Name -match 'TP\\s*-?\\s*805|POS|Receipt|Thermal|80mm|58mm' } | Select-Object -First 1
if ($p) {
  $ans = Read-Host ("找到印表機「" + $p.Name + "」，要用這台嗎？(Y/N，直接按 Enter = Y)")
  if ($ans -match '^[Nn]') { $p = $null }
}
if (-not $p) {
  Write-Host '這台電腦的印表機：'
  for ($i = 0; $i -lt $list.Count; $i++) { Write-Host ("  " + ($i + 1) + ". " + $list[$i].Name) }
  $n = Read-Host '請輸入熱感印表機的編號'
  $k = 0
  if ([int]::TryParse($n, [ref]$k) -and $k -ge 1 -and $k -le $list.Count) { $p = $list[$k - 1] }
}
if (-not $p) { Write-Host '沒有選到印表機，結束。' -ForegroundColor Red; Read-Host '按 Enter 關閉'; exit }
# 2. 設成預設印表機（並關掉「讓 Windows 管理預設印表機」）
Set-ItemProperty -Path 'HKCU:\\Software\\Microsoft\\Windows NT\\CurrentVersion\\Windows' -Name LegacyDefaultPrinterMode -Value 1 -ErrorAction SilentlyContinue
(New-Object -ComObject WScript.Network).SetDefaultPrinter($p.Name)
Write-Host ("[完成] 已把「" + $p.Name + "」設為預設印表機") -ForegroundColor Green
# 3. 建立桌面捷徑：Chrome（找不到就用 Edge）＋ 免確認列印，獨立視窗不影響平常的瀏覽器
$cands = @("$env:ProgramFiles\\Google\\Chrome\\Application\\chrome.exe", "\${env:ProgramFiles(x86)}\\Google\\Chrome\\Application\\chrome.exe", "$env:LocalAppData\\Google\\Chrome\\Application\\chrome.exe",
  "\${env:ProgramFiles(x86)}\\Microsoft\\Edge\\Application\\msedge.exe", "$env:ProgramFiles\\Microsoft\\Edge\\Application\\msedge.exe")
$browser = $cands | Where-Object { Test-Path $_ } | Select-Object -First 1
if (-not $browser) { Write-Host '找不到 Chrome 或 Edge，請先安裝 Chrome。' -ForegroundColor Red; Read-Host '按 Enter 關閉'; exit }
$data = Join-Path $env:LocalAppData 'ScratchLotteryPrint'
$lnk = Join-Path ([Environment]::GetFolderPath('Desktop')) '刮刮樂列印.lnk'
$sc = (New-Object -ComObject WScript.Shell).CreateShortcut($lnk)
$sc.TargetPath = $browser
$sc.Arguments = '--kiosk-printing --user-data-dir="' + $data + '" --app=${admin}'
$sc.IconLocation = $browser + ',0'
$sc.Description = '刮刮樂後台（列印不跳視窗）'
$sc.Save()
Write-Host '[完成] 已在桌面建立「刮刮樂列印」捷徑' -ForegroundColor Green
Write-Host ''
Write-Host '最後一步：等一下會打開這台印表機的「列印喜好設定」，' -ForegroundColor Yellow
Write-Host '  請把「紙張大小」選成跟紙捲一樣的寬度（例如 48mm／58mm），切紙選「每頁切紙」，按確定。' -ForegroundColor Yellow
Read-Host '按 Enter 打開列印喜好設定'
Start-Process rundll32.exe -ArgumentList ('printui.dll,PrintUIEntry /e /n "' + $p.Name + '"')
Write-Host ''
Write-Host '完成！之後請從桌面的「刮刮樂列印」打開後台（第一次要登入），按列印就會直接出紙。' -ForegroundColor Green
Read-Host '按 Enter 關閉'
`;
    // PowerShell -EncodedCommand：UTF-16LE + base64，中文不會亂碼
    const u16 = new Uint8Array(ps.length * 2);
    for (let i = 0; i < ps.length; i++) { const c = ps.charCodeAt(i); u16[i * 2] = c & 255; u16[i * 2 + 1] = c >> 8; }
    let bin = ''; for (let i = 0; i < u16.length; i += 0x8000) bin += String.fromCharCode(...u16.subarray(i, i + 0x8000));
    const bat = ['@echo off', 'powershell -NoProfile -ExecutionPolicy Bypass -EncodedCommand ' + btoa(bin), ''].join('\r\n');
    return new Response(bat, { headers: { 'Content-Type': 'application/octet-stream', 'Content-Disposition': 'attachment; filename="scratch-print-setup.bat"', 'Cache-Control': 'no-store' } });
  }

  // ----- 熱感印表機列印頁 -----
  if (path === '/admin/print') {
    const c = await needCampaign();
    const playUrl = env.PLAY_URL || url.origin + '/';
    let cfg = parsePrint(c.print_cfg);
    if (q('cfg')) { try { cfg = cleanPrint(JSON.parse(q('cfg'))); } catch {} } // 後台預覽尚未儲存的設定
    const demo = q('demo') === '1';
    let tickets = [];
    if (demo) tickets = ['LINEDEMO0001'];
    else {
      const where = ['campaign_id = ?', 'used = 0'], args = [cid];
      if (q('codes')) { const list = q('codes').split(',').map((s) => s.trim()).filter(Boolean).slice(0, 300); where.push(`code IN (SELECT value FROM json_each(?))`); args.push(JSON.stringify(list)); }
      if (q('since')) { where.push('created_at = ?'); args.push(Number(q('since'))); }
      if (url.searchParams.has('note')) { if (q('note')) { where.push('note = ?'); args.push(q('note')); } else where.push('note IS NULL'); }
      if (q('unprinted') === '1') where.push('printed_at IS NULL');
      const limit = Math.min(300, Math.max(1, Number(q('limit')) || 300));
      const { results } = await db.prepare(`SELECT code FROM serials WHERE ${where.join(' AND ')} ORDER BY created_at, code LIMIT ?`).bind(...args, limit).all();
      tickets = results.map((r) => r.code);
    }
    return html(printPage({ campaign: c, cfg, tickets, playUrl, autoPrint: q('auto') === '1', demo }), { 'Cache-Control': 'no-store' });
  }

  // ----- 活動 -----
  if (path === '/admin/api/campaigns' && method === 'GET') {
    const start = dayStart(Date.now());
    const { results } = await db.prepare(`SELECT c.*,
        (SELECT COUNT(*) FROM serials s WHERE s.campaign_id = c.id) AS serial_total,
        (SELECT COUNT(*) FROM serials s WHERE s.campaign_id = c.id AND s.used = 1) AS serial_used,
        (SELECT COUNT(*) FROM draws d WHERE d.campaign_id = c.id) AS draw_total,
        (SELECT COUNT(*) FROM draws d WHERE d.campaign_id = c.id AND d.at >= ?) AS draw_today
      FROM campaigns c ORDER BY c.active DESC, c.created_at DESC`).bind(start).all();
    for (const c of results) { c.theme = parseTheme(c.theme); c.print_cfg = parsePrint(c.print_cfg); }
    return json({ ok: true, version: VERSION, campaigns: results, defaultId: await defaultCampaignId(db) });
  }
  if (path === '/admin/api/campaigns' && method === 'POST') {
    const name = String(body.name || '').trim();
    if (!name) return json({ ok: false, error: '請輸入活動名稱' }, 400);
    const v = [name, String(body.title || '').trim() || name, String(body.notice || ''), String(body.fallback || '').trim() || '未中獎',
      String(body.scratch_text || '').trim(), String(body.hint_text || '').trim(), JSON.stringify(cleanTheme(body.theme)), body.active === false ? 0 : 1,
      Number(body.end_at) > 0 ? Math.trunc(Number(body.end_at)) : null];
    if (body.id) {
      const r = await db.prepare('UPDATE campaigns SET name = ?, title = ?, notice = ?, fallback = ?, scratch_text = ?, hint_text = ?, theme = ?, active = ?, end_at = ? WHERE id = ?').bind(...v, Number(body.id)).run();
      if (!r.meta.changes) return json({ ok: false, error: '找不到活動' }, 404);
      if (body.print_cfg) await db.prepare('UPDATE campaigns SET print_cfg = ? WHERE id = ?').bind(JSON.stringify(cleanPrint(body.print_cfg)), Number(body.id)).run();
      return json({ ok: true, id: Number(body.id) });
    }
    const r = await db.prepare('INSERT INTO campaigns (name, title, notice, fallback, scratch_text, hint_text, theme, active, end_at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').bind(...v, Date.now()).run();
    const id = r.meta.last_row_id;
    if (body.print_cfg) await db.prepare('UPDATE campaigns SET print_cfg = ? WHERE id = ?').bind(JSON.stringify(cleanPrint(body.print_cfg)), id).run();
    // 複製另一個活動的獎品設定（不含序號與領獎內容）
    if (body.copy_from) {
      await db.prepare(`INSERT INTO prizes (name, weight, remaining, color, sort, active, link_pool, campaign_id)
        SELECT name, weight, remaining, color, sort, active, link_pool, ? FROM prizes WHERE campaign_id = ?`).bind(id, Number(body.copy_from)).run();
    }
    return json({ ok: true, id });
  }
  if (path === '/admin/api/campaigns/default' && method === 'POST') {
    await needCampaign();
    await db.prepare("INSERT INTO settings (key, value) VALUES ('default_campaign', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").bind(String(cid)).run();
    return json({ ok: true });
  }
  if (path === '/admin/api/campaigns/delete' && method === 'POST') {
    await needCampaign();
    const n = await db.prepare('SELECT COUNT(*) AS n FROM draws WHERE campaign_id = ?').bind(cid).first();
    if (n.n) return json({ ok: false, error: '這個活動已經有人抽過，不能刪除（可以改成「停用」）' }, 400);
    if (cid === (await defaultCampaignId(db))) return json({ ok: false, error: '這是預設活動，請先把別的活動設為預設' }, 400);
    await db.batch(['prizes', 'serials', 'rewards'].map((t) => db.prepare(`DELETE FROM ${t} WHERE campaign_id = ?`).bind(cid))
      .concat(db.prepare('DELETE FROM campaigns WHERE id = ?').bind(cid)));
    return json({ ok: true });
  }

  // ----- 單一活動總覽 -----
  if (path === '/admin/api/overview') {
    const c = await needCampaign();
    const start = dayStart(Date.now());
    const [ser, dr, prizes] = await db.batch([
      db.prepare('SELECT COUNT(*) AS total, COALESCE(SUM(used), 0) AS used FROM serials WHERE campaign_id = ?').bind(cid),
      db.prepare('SELECT COUNT(*) AS total, COALESCE(SUM(at >= ?), 0) AS today FROM draws WHERE campaign_id = ?').bind(start, cid),
      db.prepare(`SELECT p.*, (SELECT COUNT(*) FROM rewards r WHERE r.campaign_id = p.campaign_id AND r.prize_name = p.name AND r.sent_at IS NULL) AS pool_left,
          (SELECT COUNT(*) FROM rewards r WHERE r.campaign_id = p.campaign_id AND r.prize_name = p.name) AS pool_total,
          (SELECT COUNT(*) FROM draws d WHERE d.campaign_id = p.campaign_id AND d.prize_name = p.name) AS won
        FROM prizes p WHERE p.campaign_id = ? ORDER BY sort, id`).bind(cid),
    ]);
    c.theme = parseTheme(c.theme);
    for (const p of prizes.results) p.left = p.link_pool ? p.pool_left : p.remaining; // 實際剩餘
    return json({ ok: true, campaign: c, serials: ser.results[0], draws: dr.results[0], prizes: prizes.results, dashboard: await dashboard(db, cid) });
  }

  // ----- 獎品：整份清單儲存 -----
  if (path === '/admin/api/prizes' && method === 'POST') {
    await needCampaign();
    const list = Array.isArray(body.prizes) ? body.prizes : [];
    for (const p of list) {
      if (!String(p.name || '').trim()) return json({ ok: false, error: '獎品名稱不能空白' }, 400);
      const wt = Number(p.weight);
      if (!(wt >= 0 && wt <= 1e6)) return json({ ok: false, error: `【${p.name}】權重需為 0 以上的數字` }, 400);
      if (!(Number(p.remaining) >= 0)) return json({ ok: false, error: `【${p.name}】剩餘數量需為 0 以上` }, 400);
    }
    const keep = list.filter((p) => p.id).map((p) => Number(p.id));
    const stmts = [db.prepare('DELETE FROM prizes WHERE campaign_id = ? AND id NOT IN (SELECT value FROM json_each(?))').bind(cid, JSON.stringify(keep))];
    list.forEach((p, i) => {
      const v = [String(p.name).trim(), Number(p.weight), Math.trunc(Number(p.remaining)), HEX.test(p.color || '') ? p.color : null, i, p.active === false ? 0 : 1, p.link_pool ? 1 : 0];
      stmts.push(p.id
        ? db.prepare('UPDATE prizes SET name = ?, weight = ?, remaining = ?, color = ?, sort = ?, active = ?, link_pool = ? WHERE id = ? AND campaign_id = ?').bind(...v, Number(p.id), cid)
        : db.prepare('INSERT INTO prizes (name, weight, remaining, color, sort, active, link_pool, campaign_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?)').bind(...v, cid));
    });
    await db.batch(stmts);
    return json({ ok: true });
  }

  // ----- 序號 -----
  if (path === '/admin/api/serials' && method === 'GET') {
    await needCampaign();
    const where = ['s.campaign_id = ?'], args = [cid];
    if (q('q')) { where.push('(s.code LIKE ? OR s.note LIKE ?)'); args.push('%' + q('q').toUpperCase() + '%', '%' + q('q') + '%'); }
    if (q('status') === 'used') where.push('s.used = 1');
    if (q('status') === 'unused') where.push('s.used = 0');
    if (url.searchParams.has('note')) { if (q('note')) { where.push('s.note = ?'); args.push(q('note')); } else where.push('s.note IS NULL'); }
    if (q('status') === 'unprinted') where.push('s.printed_at IS NULL AND s.used = 0');
    const w = 'WHERE ' + where.join(' AND ');
    const { results } = await db.prepare(`SELECT s.code, s.used, s.used_at, s.note, s.printed_at, (SELECT prize_name FROM draws WHERE serial = s.code) AS prize
      FROM serials s ${w} ORDER BY s.created_at DESC, s.code LIMIT 300 OFFSET ?`).bind(...args, Number(q('offset')) || 0).all();
    const total = await db.prepare(`SELECT COUNT(*) AS n FROM serials s ${w}`).bind(...args).first();
    const notes = await db.prepare('SELECT note, COUNT(*) AS n, SUM(used) AS used FROM serials WHERE campaign_id = ? GROUP BY note ORDER BY note IS NULL, MAX(created_at) DESC').bind(cid).all();
    return json({ ok: true, serials: results, total: total.n, notes: notes.results });
  }
  if (path === '/admin/api/serials/import' && method === 'POST') {
    // 每列：序號 [Tab 狀態「已使用」] [其他欄位…]；第一欄不是序號格式的列（例如標題）會略過
    await needCampaign();
    const now = Date.now(), stmts = [], given = cleanNote(body.note);
    for (const r of parseTable(body.text)) {
      const code = String(r[0] || '').trim();
      if (!/^[A-Za-z0-9_-]{3,64}$/.test(code)) continue;
      const used = r.some((c) => c === '已使用') ? 1 : 0;
      const note = given || (r[3] && !/^https?:/i.test(r[3]) ? cleanNote(r[3]) : null); // 試算表 D 欄（活動）當備註
      stmts.push(db.prepare('INSERT INTO serials (code, used, used_at, campaign_id, note, created_at) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(code) DO NOTHING').bind(code, used, used ? now : null, cid, note, now));
    }
    const added = await runChunks(db, stmts);
    return json({ ok: true, read: stmts.length, added, skipped: stmts.length - added });
  }
  if (path === '/admin/api/serials/generate' && method === 'POST') {
    await needCampaign();
    const count = Math.trunc(Number(body.count));
    if (!(count >= 1 && count <= 5000)) return json({ ok: false, error: '數量需為 1～5000' }, 400);
    const prefix = String(body.prefix ?? 'LINE').toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 10);
    const now = Date.now(), codes = new Set();
    while (codes.size < count) codes.add(randomCode(prefix));
    const note = cleanNote(body.note);
    const stmts = [...codes].map((c) => db.prepare('INSERT OR IGNORE INTO serials (code, used, campaign_id, note, created_at) VALUES (?, 0, ?, ?, ?)').bind(c, cid, note, now));
    const added = await runChunks(db, stmts);
    return json({ ok: true, added, since: now });
  }
  if (path === '/admin/api/serials/printed' && method === 'POST') {
    await needCampaign();
    const codes = (Array.isArray(body.codes) ? body.codes : []).map(String).slice(0, 1000), now = Date.now();
    const stmts = codes.map((c) => db.prepare('UPDATE serials SET printed_at = ? WHERE code = ? AND campaign_id = ?').bind(now, c, cid));
    return json({ ok: true, updated: await runChunks(db, stmts) });
  }
  if (path === '/admin/api/serials/note' && method === 'POST') {
    await needCampaign();
    const codes = (Array.isArray(body.codes) ? body.codes : []).map(String).slice(0, 5000);
    const note = cleanNote(body.note);
    const stmts = codes.map((c) => db.prepare('UPDATE serials SET note = ? WHERE code = ? AND campaign_id = ?').bind(note, c, cid));
    return json({ ok: true, updated: await runChunks(db, stmts) });
  }
  if (path === '/admin/api/serials/delete' && method === 'POST') {
    await needCampaign();
    const codes = (Array.isArray(body.codes) ? body.codes : []).map(String).slice(0, 5000);
    const stmts = codes.map((c) => db.prepare('DELETE FROM serials WHERE code = ? AND used = 0 AND campaign_id = ?').bind(c, cid));
    return json({ ok: true, deleted: await runChunks(db, stmts) });
  }
  // 依篩選條件列出序號（後台在瀏覽器畫「套好的卡片圖」用）
  if (path === '/admin/api/serials/codes') {
    const c = await needCampaign();
    const play = env.PLAY_URL || url.origin + '/';
    const where = ['campaign_id = ?'], args = [cid];
    if (q('status') === 'unused') where.push('used = 0');
    if (q('status') === 'used') where.push('used = 1');
    if (q('since')) { where.push('created_at = ?'); args.push(Number(q('since'))); }
    if (url.searchParams.has('note')) { if (q('note')) { where.push('note = ?'); args.push(q('note')); } else where.push('note IS NULL'); }
    if (q('q')) { where.push('(code LIKE ? OR note LIKE ?)'); args.push('%' + q('q').toUpperCase() + '%', '%' + q('q') + '%'); }
    if (method === 'POST' && Array.isArray(body.codes)) { where.push('code IN (SELECT value FROM json_each(?))'); args.push(JSON.stringify(body.codes.map(String).slice(0, 2000))); } // 勾選的序號
    const { results } = await db.prepare(`SELECT code, used, note FROM serials WHERE ${where.join(' AND ')} ORDER BY created_at, code LIMIT 2001`).bind(...args).all();
    if (results.length > 2000) return json({ ok: false, error: '一次最多 2000 組，請用備註或狀態篩選後再下載' }, 400);
    return json({ ok: true, play, sep: play.includes('?') ? '&' : '?', campaign: c.name, print: parsePrint(c.print_cfg), serials: results });
  }
  // QR 碼圖片打包下載（每個序號一張 PNG，檔名＝序號，附清單 CSV）
  if (path === '/admin/api/serials/qrzip') {
    const c = await needCampaign();
    const play = env.PLAY_URL || url.origin + '/';
    const where = ['campaign_id = ?'], args = [cid];
    if (q('status') === 'unused') where.push('used = 0');
    if (q('status') === 'used') where.push('used = 1');
    if (q('since')) { where.push('created_at = ?'); args.push(Number(q('since'))); }
    if (url.searchParams.has('note')) { if (q('note')) { where.push('note = ?'); args.push(q('note')); } else where.push('note IS NULL'); }
    if (q('q')) { where.push('(code LIKE ? OR note LIKE ?)'); args.push('%' + q('q').toUpperCase() + '%', '%' + q('q') + '%'); }
    if (method === 'POST' && Array.isArray(body.codes)) { where.push('code IN (SELECT value FROM json_each(?))'); args.push(JSON.stringify(body.codes.map(String).slice(0, 2000))); } // 勾選的序號
    const { results } = await db.prepare(`SELECT code, used, note FROM serials WHERE ${where.join(' AND ')} ORDER BY created_at, code LIMIT 2001`).bind(...args).all();
    if (!results.length) return json({ ok: false, error: '沒有符合的序號' }, 400);
    if (results.length > 2000) return json({ ok: false, error: '一次最多 2000 組，請用備註或狀態篩選後再下載' }, 400);
    const px = [300, 472, 600, 1000].includes(Number(q('px'))) ? Number(q('px')) : 472;
    const sep = play.includes('?') ? '&' : '?';
    const files = [];
    for (const r of results) files.push({ name: `${r.code}.png`, data: await qrPng(play + sep + 'code=' + encodeURIComponent(r.code), { px }) });
    files.push({ name: '清單.csv', data: csv([['序號', '網址', '狀態', '備註', 'QR 圖檔'], ...results.map((r) => [r.code, play + sep + 'code=' + r.code, r.used ? '已使用' : '', r.note || '', r.code + '.png'])]) });
    const d = taipei(Date.now()), stamp = `${d.getUTCFullYear()}${pad(d.getUTCMonth() + 1)}${pad(d.getUTCDate())}-${pad(d.getUTCHours())}${pad(d.getUTCMinutes())}`;
    const name = `QR-${c.name}${q('note') ? '-' + q('note') : ''}-${results.length}張-${stamp}.zip`;
    return new Response(zip(files), { headers: { 'Content-Type': 'application/zip', 'Content-Disposition': `attachment; filename*=UTF-8''${encodeURIComponent(name)}`, 'Cache-Control': 'no-store' } });
  }
  if (path === '/admin/api/serials/export') {
    const c = await needCampaign();
    const play = env.PLAY_URL || url.origin + '/';
    const where = ['campaign_id = ?'], args = [cid];
    if (q('status') === 'unused') where.push('used = 0');
    if (q('status') === 'used') where.push('used = 1');
    if (q('since')) { where.push('created_at = ?'); args.push(Number(q('since'))); }
    if (url.searchParams.has('note')) { if (q('note')) { where.push('note = ?'); args.push(q('note')); } else where.push('note IS NULL'); }
    if (q('q')) { where.push('(code LIKE ? OR note LIKE ?)'); args.push('%' + q('q').toUpperCase() + '%', '%' + q('q') + '%'); }
    if (method === 'POST' && Array.isArray(body.codes)) { where.push('code IN (SELECT value FROM json_each(?))'); args.push(JSON.stringify(body.codes.map(String).slice(0, 2000))); } // 勾選的序號
    const { results } = await db.prepare(`SELECT code, used, used_at, note FROM serials WHERE ${where.join(' AND ')} ORDER BY created_at, code`).bind(...args).all();
    const sep = play.includes('?') ? '&' : '?';
    const suffix = q('note') ? '-' + q('note') : '';
    return csvResponse([['序號', '狀態', '網址', '活動', '備註', '使用時間'], ...results.map((r) => [r.code, r.used ? '已使用' : '', play + sep + 'code=' + r.code, c.name, r.note || '', r.used_at ? fmtFull(r.used_at) : ''])], `序號-${c.name}${suffix}.csv`);
  }

  // ----- 領獎內容池 -----
  if (path === '/admin/api/rewards' && method === 'GET') {
    await needCampaign();
    const where = ['campaign_id = ?'], args = [cid];
    if (q('prize')) { where.push('prize_name = ?'); args.push(q('prize')); }
    if (q('status') === 'sent') where.push('sent_at IS NOT NULL');
    if (q('status') === 'unsent') where.push('sent_at IS NULL');
    if (q('q')) { where.push("(content LIKE ? ESCAPE '\\' OR serial LIKE ? ESCAPE '\\')"); const k = '%' + q('q').replace(/[\\%_]/g, '\\$&') + '%'; args.push(k, k); }
    const w = 'WHERE ' + where.join(' AND ');
    const { results } = await db.prepare(`SELECT id, prize_name, content, serial, sent_at FROM rewards ${w} ORDER BY id DESC LIMIT 300 OFFSET ?`).bind(...args, Number(q('offset')) || 0).all();
    const total = await db.prepare(`SELECT COUNT(*) AS n FROM rewards ${w}`).bind(...args).first();
    return json({ ok: true, rewards: results, total: total.n });
  }
  if (path === '/admin/api/rewards/groups' && method === 'GET') {
    // 各獎品數量（依獎品摺疊用）：未發送／已發送／共幾筆，以及符合目前篩選的筆數
    await needCampaign();
    const where = ['r.campaign_id = ?'], args = [cid];
    if (q('prize')) { where.push('r.prize_name = ?'); args.push(q('prize')); }
    if (q('q')) { where.push("(r.content LIKE ? ESCAPE '\\' OR r.serial LIKE ? ESCAPE '\\')"); const k = '%' + q('q').replace(/[\\%_]/g, '\\$&') + '%'; args.push(k, k); }
    const st = q('status') === 'sent' ? 'r.sent_at IS NOT NULL' : q('status') === 'unsent' ? 'r.sent_at IS NULL' : '1';
    const { results } = await db.prepare(`SELECT r.prize_name, COUNT(*) AS total, SUM(r.sent_at IS NULL) AS unsent, SUM(r.sent_at IS NOT NULL) AS sent, SUM(${st}) AS shown,
        MIN(COALESCE(p.sort, 1e9)) AS ord FROM rewards r LEFT JOIN prizes p ON p.campaign_id = r.campaign_id AND p.name = r.prize_name
      WHERE ${where.join(' AND ')} GROUP BY r.prize_name ORDER BY ord, r.prize_name`).bind(...args).all();
    return json({ ok: true, groups: results });
  }
  if (path === '/admin/api/rewards/import' && method === 'POST') {
    // 兩種貼法：①整張表（獎項 Tab 內容 Tab 已發送）②指定獎項＋每行一筆內容
    await needCampaign();
    const stmts = [], now = Date.now();
    const prize = String(body.prize || '').trim();
    if (prize && hasBlankLine(body.text)) {
      for (const content of parseBlocks(body.text)) stmts.push(db.prepare('INSERT INTO rewards (prize_name, content, campaign_id) VALUES (?, ?, ?)').bind(prize, content, cid));
    } else for (const r of parseTable(body.text)) {
      if (prize) {
        const content = r.join('\t').trim();
        if (content) stmts.push(db.prepare('INSERT INTO rewards (prize_name, content, campaign_id) VALUES (?, ?, ?)').bind(prize, content, cid));
      } else {
        if (r.length < 2 || !r[0] || !r[1] || r[0] === '獎項') continue;
        stmts.push(db.prepare('INSERT INTO rewards (prize_name, content, sent_at, campaign_id) VALUES (?, ?, ?, ?)').bind(r[0], r[1], r[2] === '已發送' ? now : null, cid));
      }
    }
    return json({ ok: true, added: await runChunks(db, stmts) });
  }
  if (path === '/admin/api/rewards/bulk' && method === 'POST') {
    await needCampaign();
    const ids = (Array.isArray(body.ids) ? body.ids : []).map(Number).filter(Boolean);
    if (!ids.length) return json({ ok: true, changed: 0 });
    const list = JSON.stringify(ids), now = Date.now();
    let stmt;
    if (body.action === 'move') {
      const prize = String(body.prize || '').trim();
      const p = prize && (await db.prepare('SELECT 1 FROM prizes WHERE campaign_id = ? AND name = ?').bind(cid, prize).first());
      if (!p) return json({ ok: false, error: '找不到這個獎品' }, 400);
      stmt = db.prepare('UPDATE rewards SET prize_name = ? WHERE campaign_id = ? AND sent_at IS NULL AND id IN (SELECT value FROM json_each(?))').bind(prize, cid, list);
    } else if (body.action === 'sent') {
      stmt = db.prepare('UPDATE rewards SET sent_at = ? WHERE campaign_id = ? AND sent_at IS NULL AND id IN (SELECT value FROM json_each(?))').bind(now, cid, list);
    } else if (body.action === 'unsent') {
      // 只有手動標記（沒有序號）的可以恢復；已發給序號的不能動
      stmt = db.prepare('UPDATE rewards SET sent_at = NULL WHERE campaign_id = ? AND sent_at IS NOT NULL AND serial IS NULL AND id IN (SELECT value FROM json_each(?))').bind(cid, list);
    } else return json({ ok: false, error: '未知的操作' }, 400);
    const r = await stmt.run();
    return json({ ok: true, changed: r.meta.changes });
  }
  if (path === '/admin/api/rewards/delete' && method === 'POST') {
    await needCampaign();
    const ids = (Array.isArray(body.ids) ? body.ids : []).map(Number).filter(Boolean);
    const stmts = ids.map((id) => db.prepare('DELETE FROM rewards WHERE id = ? AND sent_at IS NULL AND campaign_id = ?').bind(id, cid));
    return json({ ok: true, deleted: await runChunks(db, stmts) });
  }

  // ----- 抽獎紀錄 -----
  if (path === '/admin/api/draws' && method === 'GET') {
    await needCampaign();
    const where = ['campaign_id = ?'], args = [cid];
    if (q('q')) { where.push('(serial LIKE ? OR prize_name LIKE ? OR serial IN (SELECT code FROM serials WHERE note LIKE ?))'); args.push('%' + q('q') + '%', '%' + q('q') + '%', '%' + q('q') + '%'); }
    const w = 'WHERE ' + where.join(' AND ');
    const { results } = await db.prepare(`SELECT id, serial, prize_name, reward, at, (SELECT note FROM serials WHERE code = draws.serial) AS note FROM draws ${w} ORDER BY at DESC, id DESC LIMIT 300 OFFSET ?`).bind(...args, Number(q('offset')) || 0).all();
    const total = await db.prepare(`SELECT COUNT(*) AS n FROM draws ${w}`).bind(...args).first();
    return json({ ok: true, draws: results, total: total.n });
  }
  if (path === '/admin/api/draws/export') {
    const c = await needCampaign();
    const { results } = await db.prepare('SELECT serial, prize_name, reward, at, (SELECT note FROM serials WHERE code = draws.serial) AS note FROM draws WHERE campaign_id = ? ORDER BY at, id').bind(cid).all();
    return csvResponse([['序號', '備註', '獎品', '領獎內容', '時間'], ...results.map((r) => [r.serial, r.note || '', r.prize_name, r.reward || '', fmtFull(r.at)])], `抽獎紀錄-${c.name}.csv`);
  }
  if (path === '/admin/api/draws/import' && method === 'POST') {
    // 每列：序號 Tab 獎品 Tab 網址 Tab 時間（舊「抽獎紀錄」表）；同時把序號標成已使用、對應的領獎內容標成已發送
    await needCampaign();
    const stmts = [];
    let read = 0;
    for (const r of parseTable(body.text)) {
      const code = String(r[0] || '').replace(/^'/, '').trim();
      if (!code || code === '序號' || !r[1]) continue;
      read++;
      const at = parseSheetTime(r[3]) || Date.now();
      stmts.push(
        db.prepare('INSERT OR IGNORE INTO draws (serial, prize_name, reward, at, campaign_id) VALUES (?, ?, ?, ?, ?)').bind(code, r[1], r[2] || null, at, cid),
        db.prepare('INSERT OR IGNORE INTO serials (code, used, used_at, campaign_id, created_at) VALUES (?, 1, ?, ?, ?)').bind(code, at, cid, at),
        db.prepare('UPDATE serials SET used = 1, used_at = COALESCE(used_at, ?) WHERE code = ?').bind(at, code),
      );
      if (r[2]) stmts.push(db.prepare(`UPDATE rewards SET serial = ?1, sent_at = COALESCE(sent_at, ?2)
        WHERE id = (SELECT id FROM rewards WHERE campaign_id = ?5 AND content = ?3 AND prize_name = ?4 AND serial IS NULL ORDER BY sent_at IS NULL, id LIMIT 1)
          AND NOT EXISTS (SELECT 1 FROM rewards WHERE serial = ?1)`).bind(code, at, r[2], r[1], cid));
    }
    await runChunks(db, stmts);
    return json({ ok: true, read });
  }
  if (path === '/admin/api/draws/undo' && method === 'POST') {
    // 撤銷一筆抽獎：序號恢復可用、獎品數量加回、領獎內容放回池子
    const d = await db.prepare('SELECT serial, prize_name, campaign_id FROM draws WHERE id = ?').bind(Number(body.id)).first();
    if (!d) return json({ ok: false, error: '找不到紀錄' }, 404);
    await db.batch([
      db.prepare('DELETE FROM draws WHERE id = ?').bind(Number(body.id)),
      db.prepare('UPDATE serials SET used = 0, used_at = NULL WHERE code = ?').bind(d.serial),
      db.prepare('UPDATE prizes SET remaining = remaining + 1 WHERE link_pool = 0 AND id = (SELECT id FROM prizes WHERE campaign_id = ? AND name = ? ORDER BY id LIMIT 1)').bind(d.campaign_id, d.prize_name),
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
      if (path === '/favicon.ico') return Response.redirect(url.origin + '/favicon.png', 301);
      if (ICONS[path]) return new Response(ICONS[path], { headers: { 'Content-Type': 'image/png', 'Cache-Control': 'public, max-age=86400' } });
      if (path === '/kiosk') { const k = new URL(url.origin + '/'); k.searchParams.set('kiosk', '1'); if (url.searchParams.get('c')) k.searchParams.set('c', url.searchParams.get('c')); return Response.redirect(k.toString(), 302); }
      if (path === '/board') return html(BOARD_HTML, { 'Cache-Control': 'no-store' });
      if (path.startsWith('/admin')) return await handleAdmin(request, env, url);
      if (path === '/' || path === '/index.html') {
        // 相容舊的網址形式：/?action=getDashboard 直接回 JSON
        if (url.searchParams.get('action')) return await handleApi(env, url);
        return html(PLAY_HTML, { 'Cache-Control': 'no-store' });
      }
      return new Response('Not found', { status: 404 });
    } catch (e) {
      if (e?.status) return json({ ok: false, error: e.message }, e.status);
      console.error(e);
      return json({ ok: false, error: '系統忙碌，請稍後再試' }, 500);
    }
  },
};
