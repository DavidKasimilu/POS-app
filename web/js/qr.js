// A small QR code maker (no libraries, no network). Byte mode, error correction level M, versions 1 to 10
// (up to 213 characters of text, enough for a receipt link). The SAME file is used in three places:
//   Back Office  js/components/qr.js            (receipt view, Settings preview)
//   POS app      web/js/qr.js                   (printed receipts)
//   Email        supabase/functions/send-receipt/qr.js
// Keep the three copies identical.
//
//   const qr = makeQr('https://shop.co.ke/r/RC-1001');   // { size, dark(x, y) }   (null when the text is too long)
//   qrSvg(qr, 120)          -> '<svg ...>'             (screens, browser print)
//   qrTableHtml(qr, 120)    -> '<table ...>'           (email: works where images and SVG are blocked)
//   qrBitmap(qr, 384, 120)  -> { w, h, data }          (thermal printers: 1 bit per pixel, `w` pixels wide, QR centred)

const ECC_PER_BLOCK = [10, 16, 26, 18, 24, 16, 18, 22, 22, 26];   // level M, versions 1..10
const NUM_BLOCKS = [1, 1, 1, 2, 2, 4, 4, 4, 5, 5];
const ALIGN = [[], [6, 18], [6, 22], [6, 26], [6, 30], [6, 34], [6, 22, 38], [6, 24, 42], [6, 26, 46], [6, 28, 50]];
const FORMAT_BITS_M = 0;
export const QR_MAX_BYTES = 213;

const rawModules = (ver) => {
  let r = (16 * ver + 128) * ver + 64;
  if (ver >= 2) {
    const n = Math.floor(ver / 7) + 2;
    r -= (25 * n - 10) * n - 55;
    if (ver >= 7) r -= 36;
  }
  return r;
};
const dataCodewords = (ver) => Math.floor(rawModules(ver) / 8) - ECC_PER_BLOCK[ver - 1] * NUM_BLOCKS[ver - 1];

function utf8(text) {
  if (typeof TextEncoder !== 'undefined') return Array.from(new TextEncoder().encode(text));
  const out = [];
  const s = unescape(encodeURIComponent(text));
  for (let i = 0; i < s.length; i++) out.push(s.charCodeAt(i));
  return out;
}

const gfMul = (x, y) => {
  let z = 0;
  for (let i = 7; i >= 0; i--) { z = (z << 1) ^ ((z >>> 7) * 0x11d); z ^= ((y >>> i) & 1) * x; }
  return z;
};
const rsDivisor = (deg) => {
  const r = new Array(deg).fill(0); r[deg - 1] = 1;
  let root = 1;
  for (let i = 0; i < deg; i++) {
    for (let j = 0; j < deg; j++) { r[j] = gfMul(r[j], root); if (j + 1 < deg) r[j] ^= r[j + 1]; }
    root = gfMul(root, 2);
  }
  return r;
};
const rsRemainder = (data, div) => {
  const r = new Array(div.length).fill(0);
  data.forEach((b) => {
    const f = b ^ r.shift(); r.push(0);
    div.forEach((c, i) => { r[i] ^= gfMul(c, f); });
  });
  return r;
};

export function makeQr(text) {
  const bytes = utf8(String(text ?? ''));
  let ver = 0;
  for (let v = 1; v <= 10; v++) {
    const countBits = v < 10 ? 8 : 16;
    if (4 + countBits + bytes.length * 8 <= dataCodewords(v) * 8) { ver = v; break; }
  }
  if (!ver || !bytes.length) return null;

  // ---- data bits -> codewords
  const bits = [];
  const put = (val, len) => { for (let i = len - 1; i >= 0; i--) bits.push((val >>> i) & 1); };
  put(0b0100, 4); put(bytes.length, ver < 10 ? 8 : 16);
  bytes.forEach((b) => put(b, 8));
  const cap = dataCodewords(ver) * 8;
  put(0, Math.min(4, cap - bits.length));
  while (bits.length % 8) bits.push(0);
  for (let pad = 0xec; bits.length < cap; pad ^= 0xec ^ 0x11) put(pad, 8);
  const data = [];
  for (let i = 0; i < bits.length; i += 8) data.push(parseInt(bits.slice(i, i + 8).join(''), 2));

  // ---- error correction, interleaved
  const nb = NUM_BLOCKS[ver - 1]; const ecl = ECC_PER_BLOCK[ver - 1];
  const raw = Math.floor(rawModules(ver) / 8);
  const shortBlocks = nb - (raw % nb); const shortLen = Math.floor(raw / nb);
  const div = rsDivisor(ecl);
  const blocks = [];
  for (let i = 0, k = 0; i < nb; i++) {
    const dat = data.slice(k, k + shortLen - ecl + (i < shortBlocks ? 0 : 1));
    k += dat.length;
    const ecc = rsRemainder(dat, div);
    if (i < shortBlocks) dat.push(0);
    blocks.push(dat.concat(ecc));
  }
  const words = [];
  for (let i = 0; i < blocks[0].length; i++) {
    blocks.forEach((b, j) => { if (i !== shortLen - ecl || j >= shortBlocks) words.push(b[i]); });
  }

  // ---- the grid
  const size = ver * 4 + 17;
  const m = Array.from({ length: size }, () => new Array(size).fill(false));
  const fn = Array.from({ length: size }, () => new Array(size).fill(false));
  const setFn = (x, y, d) => { m[y][x] = d; fn[y][x] = true; };
  for (let i = 0; i < size; i++) { setFn(6, i, i % 2 === 0); setFn(i, 6, i % 2 === 0); }
  const finder = (cx, cy) => {
    for (let dy = -4; dy <= 4; dy++) for (let dx = -4; dx <= 4; dx++) {
      const d = Math.max(Math.abs(dx), Math.abs(dy)); const x = cx + dx; const y = cy + dy;
      if (x >= 0 && x < size && y >= 0 && y < size) setFn(x, y, d !== 2 && d !== 4);
    }
  };
  finder(3, 3); finder(size - 4, 3); finder(3, size - 4);
  const ap = ALIGN[ver - 1];
  ap.forEach((ax, i) => ap.forEach((ay, j) => {
    if ((i === 0 && j === 0) || (i === 0 && j === ap.length - 1) || (i === ap.length - 1 && j === 0)) return;
    for (let dy = -2; dy <= 2; dy++) for (let dx = -2; dx <= 2; dx++) setFn(ax + dx, ay + dy, Math.max(Math.abs(dx), Math.abs(dy)) !== 1);
  }));
  const bit = (v, i) => ((v >>> i) & 1) !== 0;
  const formatBits = (mask) => {
    const d = (FORMAT_BITS_M << 3) | mask; let rem = d;
    for (let i = 0; i < 10; i++) rem = (rem << 1) ^ ((rem >>> 9) * 0x537);
    const b = ((d << 10) | rem) ^ 0x5412;
    for (let i = 0; i <= 5; i++) setFn(8, i, bit(b, i));
    setFn(8, 7, bit(b, 6)); setFn(8, 8, bit(b, 7)); setFn(7, 8, bit(b, 8));
    for (let i = 9; i < 15; i++) setFn(14 - i, 8, bit(b, i));
    for (let i = 0; i < 8; i++) setFn(size - 1 - i, 8, bit(b, i));
    for (let i = 8; i < 15; i++) setFn(8, size - 15 + i, bit(b, i));
    setFn(8, size - 8, true);
  };
  formatBits(0);
  if (ver >= 7) {
    let rem = ver;
    for (let i = 0; i < 12; i++) rem = (rem << 1) ^ ((rem >>> 11) * 0x1f25);
    const b = (ver << 12) | rem;
    for (let i = 0; i < 18; i++) { const a = size - 11 + (i % 3); const c = Math.floor(i / 3); setFn(a, c, bit(b, i)); setFn(c, a, bit(b, i)); }
  }

  // ---- place the codewords in the zigzag
  let n = 0;
  for (let right = size - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5;
    for (let vert = 0; vert < size; vert++) for (let j = 0; j < 2; j++) {
      const x = right - j; const up = ((right + 1) & 2) === 0; const y = up ? size - 1 - vert : vert;
      if (!fn[y][x] && n < words.length * 8) { m[y][x] = bit(words[n >>> 3], 7 - (n & 7)); n++; }
    }
  }

  // ---- choose the mask with the lowest penalty
  const flip = (mask) => {
    for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) {
      let inv;
      switch (mask) {
        case 0: inv = (x + y) % 2 === 0; break;
        case 1: inv = y % 2 === 0; break;
        case 2: inv = x % 3 === 0; break;
        case 3: inv = (x + y) % 3 === 0; break;
        case 4: inv = (Math.floor(x / 3) + Math.floor(y / 2)) % 2 === 0; break;
        case 5: inv = ((x * y) % 2) + ((x * y) % 3) === 0; break;
        case 6: inv = (((x * y) % 2) + ((x * y) % 3)) % 2 === 0; break;
        default: inv = (((x + y) % 2) + ((x * y) % 3)) % 2 === 0;
      }
      if (!fn[y][x] && inv) m[y][x] = !m[y][x];
    }
  };
  const penalty = () => {
    let p = 0;
    const line = (get) => {
      let run = 1;
      for (let i = 1; i < size; i++) {
        if (get(i) === get(i - 1)) { run++; if (run === 5) p += 3; else if (run > 5) p += 1; } else run = 1;
      }
      // 1:1:3:1:1 finder-like pattern with 4 light modules beside it
      for (let i = 0; i + 10 < size + 0; i++) {
        const s = []; for (let k = 0; k < 11; k++) s.push(get(i + k) ? 1 : 0);
        const str = s.join('');
        if (str === '10111010000' || str === '00001011101') p += 40;
      }
    };
    for (let y = 0; y < size; y++) line((i) => m[y][i]);
    for (let x = 0; x < size; x++) line((i) => m[i][x]);
    for (let y = 0; y < size - 1; y++) for (let x = 0; x < size - 1; x++) {
      if (m[y][x] === m[y][x + 1] && m[y][x] === m[y + 1][x] && m[y][x] === m[y + 1][x + 1]) p += 3;
    }
    let dark = 0; m.forEach((r) => r.forEach((c) => { if (c) dark++; }));
    p += (Math.ceil(Math.abs(dark * 20 - size * size * 10) / (size * size)) - 1) * 10;
    return p;
  };
  let best = 0; let bestP = Infinity;
  for (let mask = 0; mask < 8; mask++) {
    flip(mask); formatBits(mask);
    const p = penalty();
    if (p < bestP) { bestP = p; best = mask; }
    flip(mask);
  }
  flip(best); formatBits(best);

  return { size, version: ver, dark: (x, y) => x >= 0 && y >= 0 && x < size && y < size && m[y][x] };
}

// ---- drawing helpers ------------------------------------------------------------------------------
// `px` is the width of the whole picture (the quiet zone of 4 modules is included, as scanners need it).
const QUIET = 4;

export function qrSvg(qr, px = 120) {
  if (!qr) return '';
  const total = qr.size + QUIET * 2;
  let d = '';
  for (let y = 0; y < qr.size; y++) {
    let x = 0;
    while (x < qr.size) {
      if (qr.dark(x, y)) { let w = 1; while (x + w < qr.size && qr.dark(x + w, y)) w++; d += `M${x + QUIET} ${y + QUIET}h${w}v1h-${w}z`; x += w; } else x++;
    }
  }
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${total} ${total}" width="${px}" height="${px}" shape-rendering="crispEdges" role="img" aria-label="QR code"><rect width="${total}" height="${total}" fill="#fff"/><path d="${d}" fill="#000"/></svg>`;
}

// Emails: a table of coloured cells shows in every mail app (many block images and SVG)
export function qrTableHtml(qr, px = 120) {
  if (!qr) return '';
  const total = qr.size + QUIET * 2;
  const cell = Math.max(2, Math.floor(px / total));
  let h = `<table role="presentation" cellspacing="0" cellpadding="0" border="0" style="border-collapse:collapse;margin:0 auto;background:#ffffff;">`;
  for (let y = -QUIET; y < qr.size + QUIET; y++) {
    h += '<tr>';
    for (let x = -QUIET; x < qr.size + QUIET; x++) {
      h += `<td width="${cell}" height="${cell}" style="width:${cell}px;height:${cell}px;padding:0;font-size:0;line-height:0;background:${qr.dark(x, y) ? '#000000' : '#ffffff'};"></td>`;
    }
    h += '</tr>';
  }
  return `${h}</table>`;
}

// Thermal printers: 1 bit per pixel, `widthPx` wide (384 for 58mm paper, 576 for 80mm), the code centred.
// Each module is a whole number of pixels so it prints sharp.
export function qrBitmap(qr, widthPx = 384, qrPx = 120) {
  if (!qr) return null;
  const total = qr.size + QUIET * 2;
  const mod = Math.max(2, Math.floor(Math.min(qrPx, widthPx) / total));
  const side = total * mod;
  const left = Math.floor((widthPx - side) / 2);
  const bpr = Math.ceil(widthPx / 8);
  const data = new Uint8Array(bpr * side);
  for (let y = 0; y < qr.size; y++) for (let x = 0; x < qr.size; x++) {
    if (!qr.dark(x, y)) continue;
    for (let dy = 0; dy < mod; dy++) for (let dx = 0; dx < mod; dx++) {
      const px = left + (x + QUIET) * mod + dx; const py = (y + QUIET) * mod + dy;
      data[py * bpr + (px >> 3)] |= 0x80 >> (px & 7);
    }
  }
  return { w: widthPx, h: side, data };
}

// What the QR holds. `cfg` = Back Office > Business settings > Print QR code in receipt (store_settings.qr_receipt_config).
//   etims_or_url : the order's own eTIMS verification link when it has one (order.etims_url), else the link below
//   receipt_link / custom_url : the link typed in the settings, where {receipt_no} becomes the receipt number
// Returns null when there is nothing valid to print (QR switched off, no link, link not http/https, too long).
export function qrContent(cfg, order) {
  if (!cfg || cfg.enabled !== true) return null;
  let url = '';
  if (cfg.qr_type === 'etims_or_url' && order && order.etims_url) url = String(order.etims_url).trim();
  if (!url) url = String(cfg.custom_url || '').trim();
  if (!url) return null;
  const no = encodeURIComponent(String((order && order.receipt_no) || ''));
  url = url.replace(/\{receipt_no\}/g, no).replace(/\{order_id\}/g, encodeURIComponent(String((order && order.id) || '')));
  if (!/^https?:\/\/\S+$/i.test(url)) return null;
  return utf8(url).length <= QR_MAX_BYTES ? url : null;
}

export const QR_SIZES = { small: 96, medium: 120, large: 150 };
