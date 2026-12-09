import qrcode from './vendor/qrcode.mjs'; // qrcode-generator（MIT）

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

export const DEFAULT_PRINT = {
  header: '曼鯊鯊餐坊\n刮刮卡\n\n立即掃描！\n立即刮！\n(一次性QR碼)',
  footer: '',
  width: 80,      // 紙寬 mm：80 / 58 / 48
  qr: 'M',        // QR 大小：S / M / L
  showCode: true, // QR 下方印序號
  headerSize: 'L',
  footerSize: 'M',
  orient: 'portrait', // portrait 直印 / fit 直印固定大小（自動縮放）/ landscape 三欄橫式 / rotate 直版整張轉 90 度
  height: 0,          // fit：卡片高度 mm（0＝跟紙寬一樣，正方形）
  flip: false,        // rotate 時改轉另一邊
  scale: 100,         // 整體縮放 %（30～100），紙長跟著變短
  textWidth: 100,     // 文字寬度 %（只把字橫向拉寬／壓窄，QR 不變）
};

export function cleanPrint(p) {
  const o = { ...DEFAULT_PRINT };
  if (typeof p?.header === 'string') o.header = p.header.slice(0, 400);
  if (typeof p?.footer === 'string') o.footer = p.footer.slice(0, 400);
  if ([80, 58, 48].includes(Number(p?.width))) o.width = Number(p.width);
  if (['XS', 'S', 'M', 'L'].includes(p?.qr)) o.qr = p.qr;
  if (typeof p?.showCode === 'boolean') o.showCode = p.showCode;
  if (['S', 'M', 'L', 'XL'].includes(p?.headerSize)) o.headerSize = p.headerSize;
  if (['S', 'M', 'L', 'XL'].includes(p?.footerSize)) o.footerSize = p.footerSize;
  if (['portrait', 'fit', 'landscape', 'rotate'].includes(p?.orient)) o.orient = p.orient;
  if (Number(p?.height) >= 20 && Number(p?.height) <= 200) o.height = Math.round(Number(p.height)); else if (p && 'height' in p) o.height = 0;
  if (typeof p?.flip === 'boolean') o.flip = p.flip;
  if (Number(p?.scale) >= 30 && Number(p?.scale) <= 100) o.scale = Math.round(Number(p.scale));
  if (Number(p?.textWidth) >= 50 && Number(p?.textWidth) <= 250) o.textWidth = Math.round(Number(p.textWidth));
  return o;
}
export function parsePrint(s) { try { return cleanPrint(JSON.parse(s || '{}')); } catch { return { ...DEFAULT_PRINT }; } }

function qrSvg(text) {
  const qr = qrcode(0, 'M');
  qr.addData(text);
  qr.make();
  return qr.createSvgTag({ cellSize: 4, margin: 0, scalable: true }).replace('<svg ', '<svg shape-rendering="crispEdges" ');
}

/**
 * 熱感印表機票券頁（80／58／48mm）。每張一頁，印表機驅動設定「每頁切紙」即可一張一張切。
 * opts.autoPrint：開啟後自動列印；印完回報已列印並關閉視窗
 */
export function printPage({ campaign, cfg, tickets, playUrl, autoPrint, demo }) {
  const w = cfg.width, inner0 = { 80: 72, 58: 48, 48: 44 }[w] || 72; // 可列印寬度
  const land = cfg.orient === 'landscape', rot = cfg.orient === 'rotate', fitMode = cfg.orient === 'fit';
  // 整體縮放：字、QR、間距一起縮；轉 90 度與固定大小時會自動縮放，不用這個設定
  const inner = rot || fitMode ? inner0 : inner0 * (cfg.scale || 100) / 100;
  const targetH = fitMode ? (cfg.height || w) - 5 : 0; // 固定大小：整張高度（預設＝紙寬，正方形；扣掉上下留白 5mm 給內容）
  // 直印：大小依紙寬；橫印：卡片高度＝紙寬，文字與 QR 依卡片高度縮放
  const qrMm = land ? { XS: 0.5, S: 0.62, M: 0.74, L: 0.84 }[cfg.qr] * inner : { XS: 0.36, S: 0.48, M: 0.62, L: 0.78 }[cfg.qr] * inner;
  const hSize = (land ? { S: 0.07, M: 0.08, L: 0.092, XL: 0.105 } : { S: 0.075, M: 0.09, L: 0.105, XL: 0.125 })[cfg.headerSize] * inner;
  const fSize = (land ? { S: 0.06, M: 0.07, L: 0.082, XL: 0.095 } : { S: 0.055, M: 0.068, L: 0.082, XL: 0.1 })[cfg.footerSize] * inner;
  const side = (w - inner) / 2;
  // 每行一個區塊；行首「~」印小一號、「^」印大一號，空行保留間距
  const lines = (t) => t.replace(/\s+$/, '').split('\n').map((l) => {
    const cls = l.startsWith('~') ? 'sm' : l.startsWith('^') ? 'lg' : '';
    const txt = cls ? l.slice(1) : l;
    const k = (cfg.textWidth || 100) / 100;
    return `<div${cls ? ` class="${cls}"` : ''}>${k !== 1 && txt ? `<span style="display:inline-block;transform:scaleX(${k})">${esc(txt)}</span>` : esc(txt) || '&nbsp;'}</div>`;
  }).join('');
  const sep = playUrl.includes('?') ? '&' : '?';
  const cards = tickets.map((code) => {
    const parts = `${cfg.header.trim() ? `<div class="h">${lines(cfg.header)}</div>` : ''}
    <div class="qb"><div class="qr">${qrSvg(playUrl + sep + 'code=' + encodeURIComponent(code))}</div>
    ${cfg.showCode ? `<div class="code">${esc(code)}</div>` : ''}</div>
    ${cfg.footer.trim() ? `<div class="f">${lines(cfg.footer)}</div>` : ''}`;
    return land ? `<section class="t"><div class="card">${parts}</div></section>`
      : rot ? `<section class="t"><div class="rcard">${parts}</div></section>`
      : fitMode ? `<section class="t"><div class="fcard">${parts}</div></section>` : `<section class="t">${parts}</section>`;
  }).join('');
  // 直版轉 90 度：用直書排版（字側躺）而不是 transform，列印時不會被分頁切掉
  const rotCss = !rot ? '' : `
  .t{padding:2mm ${side.toFixed(2)}mm}
  .rcard{${cfg.flip ? 'writing-mode:sideways-lr' : 'writing-mode:vertical-rl;text-orientation:sideways'};inline-size:${inner}mm;text-align:center;margin:0 auto}
  .rcard .qr svg{margin-block:1mm;margin-inline:auto}`;
  // 直印固定大小：卡片固定 寬×高，內容自動縮放塞滿（字最寬那行不超出紙寬）
  const fitCss = !fitMode ? '' : `
  .t{padding:0 ${side.toFixed(2)}mm;height:${(targetH + 3).toFixed(2)}mm}
  .fcard{width:${inner}mm;margin:0 auto}
  .fcard .h,.fcard .f{line-height:1.08}
  .fcard .h>div,.fcard .f>div{display:table;margin:0 auto;white-space:nowrap}
  .fcard .qr svg{margin:1.2mm auto .6mm}
  .fcard .code{margin-bottom:.6mm}`;
  const landCss = !land ? rotCss + fitCss : `
  .t{position:relative;padding:0}
  .card{position:absolute;top:3mm;left:${(side + inner).toFixed(2)}mm;height:${inner}mm;transform-origin:0 0;transform:rotate(90deg);
    display:flex;align-items:center;gap:3mm;white-space:nowrap}
  .card .h,.card .f{white-space:nowrap;text-align:center}
  .card .qr svg{width:${qrMm.toFixed(1)}mm;height:${qrMm.toFixed(1)}mm;margin:0 auto}
  .card .code{margin:1mm 0 0}`;
  return `<!DOCTYPE html><html lang="zh-TW"><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>列印刮刮卡｜${esc(campaign.name)}</title>
<style id="pageSize">@page { size: ${w}mm 150mm; margin: 0; }</style>
<style>
  *{box-sizing:border-box}
  html,body{margin:0;background:#fff;color:#000;font-family:"Microsoft JhengHei","微軟正黑體","PingFang TC","Noto Sans TC",sans-serif}
  .t{width:${w}mm;padding:${(3 * (cfg.scale || 100) / 100).toFixed(2)}mm ${(w - inner) / 2}mm ${(4 * (cfg.scale || 100) / 100 + 1).toFixed(2)}mm;text-align:center;break-after:page;page-break-after:always;overflow:hidden}
  .t:last-child{break-after:auto;page-break-after:auto}
  .h{font-size:${hSize.toFixed(2)}mm;font-weight:900;line-height:1.18}
  .h .sm,.f .sm{font-size:.72em}
  .h .lg,.f .lg{font-size:1.3em}
  .qr svg{width:${qrMm.toFixed(1)}mm;height:${qrMm.toFixed(1)}mm;display:block;margin:${(2.5 * (cfg.scale || 100) / 100).toFixed(2)}mm auto 1mm}
  .code{font-family:Consolas,"Courier New",monospace;font-size:${(inner * (land ? 0.055 : 0.045)).toFixed(2)}mm;letter-spacing:.2mm;margin-bottom:1.5mm}
  .f{font-size:${fSize.toFixed(2)}mm;font-weight:800;line-height:1.2;margin-top:1mm}${landCss}
  .bar{position:sticky;top:0;background:#111827;color:#fff;padding:10px 14px;font:14px system-ui,sans-serif;display:flex;gap:10px;align-items:center;flex-wrap:wrap;z-index:2}
  .bar button{font:inherit;padding:6px 14px;border-radius:8px;border:0;cursor:pointer;background:#16a34a;color:#fff;font-weight:700}
  .bar button.g{background:#374151}
  .wrap{padding:16px;display:flex;flex-wrap:wrap;gap:14px;justify-content:center;align-items:flex-start;background:#e5e7eb;min-height:100vh}
  .wrap .t{background:#fff;box-shadow:0 2px 8px rgba(0,0,0,.15)}
  @media print{.bar{display:none}.wrap{padding:0;display:block;background:none;min-height:0}.wrap .t{box-shadow:none}}
</style></head><body>
<div class="bar"><span id="msg">${demo ? '版面預覽（範例序號，不會記錄）' : `共 ${tickets.length} 張・${esc(campaign.name)}`}</span>
  <span style="flex:1"></span><button id="go">🖨️ 列印</button><button class="g" onclick="window.close()">關閉</button></div>
<div class="wrap">${cards || '<p style="font:16px system-ui">沒有要列印的序號</p>'}</div>
<script>
(function(){
  var codes=${JSON.stringify(demo ? [] : tickets)}, cid=${Number(campaign.id)}, marked=false;
  // 依票券實際高度設定紙張長度，讓每張印完就切紙、不會多吐白紙
  function fit(){
    var h=0;
    var MM=96/25.4;
    // 三欄橫式：卡片轉 90 度後，原本的寬度變成紙的長度
    document.querySelectorAll('.card').forEach(function(c){var len=c.offsetWidth+3*MM*2;c.parentNode.style.height=len+'px';});
    // 直版轉 90 度：卡片原本的高度（現在是左右寬）縮到剛好等於可列印寬度
    document.querySelectorAll('.rcard').forEach(function(c){
      c.style.zoom=1; var s=${inner}*MM/c.offsetWidth; c.style.zoom=s;
    });
    // 直印固定大小：量內容原始大小，縮放到「高度＝卡片高度、最寬那行≦紙寬」，上下置中
    document.querySelectorAll('.fcard').forEach(function(c){
      c.style.zoom=1; c.style.width=${inner}*MM+'px'; c.parentNode.style.paddingTop='0px';
      var H=c.offsetHeight, W=1;
      c.querySelectorAll('.h>div,.f>div,.code,.qr svg').forEach(function(d){W=Math.max(W,d.getBoundingClientRect().width||0);}); // SVG 沒有 offsetWidth
      var s=Math.min(${targetH}*MM/H, ${inner}*MM/W);
      c.style.width=(${inner}*MM/s)+'px'; c.style.zoom=s;
      c.parentNode.style.paddingTop=Math.max(0,((${targetH}+3)*MM-H*s)/2)+'px';
    });
    document.querySelectorAll('.t').forEach(function(t){h=Math.max(h,t.getBoundingClientRect().height);});
    var mm=Math.ceil(h*25.4/96)+2;
    document.getElementById('pageSize').textContent='@page { size: ${w}mm '+mm+'mm; margin: 0; }';
  }
  function mark(){
    if(marked||!codes.length)return;marked=true;
    fetch('/admin/api/serials/printed?cid='+cid,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({codes:codes})})
      .then(function(){document.getElementById('msg').textContent='已送出列印 '+codes.length+' 張';if(window.opener)try{window.opener.postMessage({type:'printed'},location.origin);}catch(e){}})
      .catch(function(){});
  }
  window.addEventListener('afterprint',function(){mark();${autoPrint ? 'setTimeout(function(){window.close();},400);' : ''}});
  document.getElementById('go').onclick=function(){fit();window.print();};
  window.addEventListener('load',function(){fit();${autoPrint && tickets.length ? 'setTimeout(function(){window.print();},250);' : ''}});
})();
</script></body></html>`;
}
