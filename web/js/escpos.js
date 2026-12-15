// Printer-independent receipt layout + ESC/POS encoders.
//
//   const d = new Doc(32);            // 32 characters per line (58mm), 48 for 80mm
//   d.center('MY SHOP', { bold: true, big: true });
//   d.row('Total', '350.00', { bold: true });
//   toEscPos(d, opts)  -> Uint8Array  (fast text mode, works on practically every thermal printer)
//   toRaster(d, opts)  -> Uint8Array  (prints the same layout as a picture: any language, any font)
//
// Nothing here talks to a printer: js/printing.js sends the bytes.

// ---------------------------------------------------------------------------
// text helpers
// ---------------------------------------------------------------------------
const MAP = { '\u2018': "'", '\u2019': "'", '\u201C': '"', '\u201D': '"', '\u2013': '-', '\u2014': '-', '\u2026': '...', '\u00A0': ' ', '\u20AC': 'EUR', '\u00D7': 'x', '\u2022': '*' };

// Thermal printers only know a small character set, so receipts are written in plain Latin letters:
// accents are dropped (e -> e), anything else becomes '?'. (Use "Image" print mode for other scripts.)
export function latin(s) {
  return String(s ?? '')
    .replace(/[\u2018\u2019\u201C\u201D\u2013\u2014\u2026\u00A0\u20AC\u00D7\u2022]/g, (c) => MAP[c])
    .normalize('NFD').replace(/[\u0300-\u036f]/g, '')
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/[^\x20-\x7e]/g, '?');
}

function wrap(s, w) {
  const out = [];
  let line = '';
  const push = () => { out.push(line); line = ''; };
  for (let word of String(s ?? '').split(/\s+/).filter(Boolean)) {
    while (word.length > w) {                 // very long word: cut it
      if (line) push();
      out.push(word.slice(0, w)); word = word.slice(w);
    }
    if (!line) line = word;
    else if ((line + ' ' + word).length <= w) line += ' ' + word;
    else { push(); line = word; }
  }
  if (line || !out.length) push();
  return out;
}

const pad = (s, w, right) => (right ? String(s).padStart(w) : String(s).padEnd(w));

// ---------------------------------------------------------------------------
// the document
// ---------------------------------------------------------------------------
export class Doc {
  constructor(chars) {
    this.chars = Math.max(16, Number(chars) || 32);
    this.items = [];            // { text, align: l|c|r, bold, big }
  }

  _w(o) { return o && o.big ? Math.floor(this.chars / 2) : this.chars; }

  text(s, o = {}) {
    wrap(s, this._w(o)).forEach((t) => this.items.push({ text: t, align: o.align || 'l', bold: !!o.bold, big: !!o.big }));
    return this;
  }
  center(s, o = {}) { return this.text(s, { ...o, align: 'c' }); }

  // "left ........ right" on one line (the left side wraps onto extra lines when it is long)
  row(l, r, o = {}) {
    const w = this._w(o);
    l = String(l ?? ''); r = String(r ?? '');
    const room = w - r.length - 1;
    if (room >= 1 && l.length <= room) {
      this.items.push({ text: l + ' '.repeat(w - l.length - r.length) + r, align: 'l', bold: !!o.bold, big: !!o.big });
    } else {
      const parts = wrap(l, Math.max(1, room));
      parts.forEach((t, i) => {
        const last = i === parts.length - 1;
        this.items.push({ text: last ? t + ' '.repeat(Math.max(1, w - t.length - r.length)) + r : t, align: 'l', bold: !!o.bold, big: !!o.big });
      });
    }
    return this;
  }

  // several columns; widths are in characters, aligns are 'l' | 'r'
  cols(cells, widths, aligns, o = {}) {
    const lines = cells.map((c, i) => wrap(c, widths[i]));
    const n = Math.max(...lines.map((l) => l.length));
    for (let k = 0; k < n; k++) {
      const t = cells.map((_, i) => pad((lines[i][k] || ''), widths[i], aligns[i] === 'r')).join(' ');
      this.items.push({ text: t.slice(0, this.chars), align: 'l', bold: !!o.bold, big: false });
    }
    return this;
  }

  // a 1-bit picture as wide as the paper: { w, h, data } (see ReceiptDesign.logoBitmap)
  image(bm) {
    if (bm && bm.w && bm.h) this.items.push({ image: bm, text: '', align: 'c', bold: false, big: false });
    return this;
  }

  rule(ch = '-') { this.items.push({ text: ch.repeat(this.chars), align: 'l', bold: false, big: false }); return this; }
  blank(n = 1) { for (let i = 0; i < n; i++) this.items.push({ text: '', align: 'l', bold: false, big: false }); return this; }
}

// ---------------------------------------------------------------------------
// HTML (the shift / drawer / refund reports) -> Doc, so reports print on thermal printers too
// ---------------------------------------------------------------------------
function tableToDoc(table, d) {
  const rows = [...table.querySelectorAll('tr')].map((tr) => ({
    bold: tr.tagName === 'TR' && (parseInt(tr.style.fontWeight, 10) >= 600 || !!tr.querySelector('th')),
    cells: [...tr.children].map((c) => ({ t: (c.textContent || '').replace(/\s+/g, ' ').trim(), right: (c.style && c.style.textAlign) === 'right' })),
  })).filter((r) => r.cells.length);
  if (!rows.length) return;
  const n = Math.max(...rows.map((r) => r.cells.length));
  if (n === 1) { rows.forEach((r) => d.text(r.cells[0].t, { bold: r.bold })); return; }
  if (n === 2) { rows.forEach((r) => d.row(r.cells[0].t, r.cells[1].t, { bold: r.bold })); return; }

  // 3+ columns: short and right-aligned columns get the width they need, long text columns share the rest
  const max = Array.from({ length: n }, (_, i) => Math.max(1, ...rows.map((r) => (r.cells[i] ? r.cells[i].t.length : 0))));
  const aligns = Array.from({ length: n }, (_, i) => (rows.some((r) => r.cells[i] && r.cells[i].right) ? 'r' : 'l'));
  const gaps = n - 1;
  const widths = max.map((m, i) => (aligns[i] === 'r' ? Math.min(m, 12) : (m <= 8 ? m : 0)));
  const flex = widths.map((w, i) => (w === 0 ? i : -1)).filter((i) => i > -1);
  if (flex.length) {
    const free = d.chars - gaps - widths.reduce((a, b) => a + b, 0);
    const flexMax = flex.reduce((a, i) => a + max[i], 0) || 1;
    flex.forEach((i) => { widths[i] = Math.max(6, Math.floor((free * max[i]) / flexMax)); });
  }
  // never wider than the paper: trim the widest column until everything fits
  while (widths.reduce((a, b) => a + b, 0) + gaps > d.chars) {
    const wi = widths.indexOf(Math.max(...widths));
    if (widths[wi] <= 3) break;
    widths[wi] -= 1;
  }
  rows.forEach((r) => d.cols(Array.from({ length: n }, (_, i) => (r.cells[i] ? r.cells[i].t : '')), widths, aligns, { bold: r.bold }));
}

export function docFromHtml(html, chars) {
  const d = new Doc(chars);
  const dom = new DOMParser().parseFromString(String(html || ''), 'text/html');
  const walk = (parent) => {
    [...parent.children].forEach((el) => {
      const tag = el.tagName.toLowerCase();
      if (['style', 'script', 'title', 'meta'].includes(tag)) return;
      const txt = (el.textContent || '').replace(/\s+/g, ' ').trim();
      if (tag === 'table') { tableToDoc(el, d); d.blank(); return; }
      if (/^h[1-3]$/.test(tag)) { d.center(txt, { bold: true }); return; }
      if (tag === 'h4') { d.text(txt, { bold: true }); d.rule('-'); return; }
      if (el.querySelector('table')) { walk(el); return; }
      if (!txt) return;
      const centered = el.classList.contains('c') || (el.style && el.style.textAlign === 'center');
      d.text(txt, { align: centered ? 'c' : 'l' });
    });
  };
  walk(dom.body);
  return d;
}

// ---------------------------------------------------------------------------
// ESC/POS text mode
// ---------------------------------------------------------------------------
class Bytes {
  constructor() { this.a = []; }
  push(...b) { for (const x of b) this.a.push(x & 255); return this; }
  str(s) { for (let i = 0; i < s.length; i++) this.a.push(s.charCodeAt(i) & 255); return this; }
  out() { return Uint8Array.from(this.a); }
}

const ALIGN = { l: 0, c: 1, r: 2 };

function tail(b, o) {
  b.push(0x1b, 0x64, Math.max(0, o.feed ?? 3));                     // feed lines
  if (o.cut) b.push(0x1d, 0x56, 0x42, 0x00);                        // feed + partial cut
  if (o.drawer) b.push(0x1b, 0x70, 0x00, 0x19, 0xfa);               // open cash drawer
}

// opts: { cut, drawer, feed }
export function toEscPos(doc, opts = {}) {
  const b = new Bytes();
  b.push(0x1b, 0x40);                 // initialise
  b.push(0x1b, 0x74, 0x00);           // code page 0 (PC437)
  let align = -1; let bold = false; let big = false;
  doc.items.forEach((it) => {
    if (it.image) {                                   // logo: bit image in bands (some printers choke on one tall image)
      if (align !== 0) { b.push(0x1b, 0x61, 0); align = 0; }
      const im = it.image;
      const bpr = Math.ceil(im.w / 8);
      for (let top = 0; top < im.h; top += 200) {
        const rows = Math.min(200, im.h - top);
        b.push(0x1d, 0x76, 0x30, 0x00, bpr & 255, bpr >> 8, rows & 255, rows >> 8);
        for (let k = top * bpr; k < (top + rows) * bpr; k++) b.a.push(im.data[k]);
      }
      return;
    }
    const a = ALIGN[it.align] ?? 0;
    if (a !== align) { b.push(0x1b, 0x61, a); align = a; }
    if (!!it.bold !== bold) { bold = !!it.bold; b.push(0x1b, 0x45, bold ? 1 : 0); }
    if (!!it.big !== big) { big = !!it.big; b.push(0x1d, 0x21, big ? 0x11 : 0x00); }
    b.str(latin(it.text)).push(0x0a);
  });
  b.push(0x1b, 0x45, 0, 0x1d, 0x21, 0, 0x1b, 0x61, 0);
  tail(b, opts);
  return b.out();
}

// ---------------------------------------------------------------------------
// Image mode: draw the layout on a canvas and send it as a bit image (GS v 0)
// ---------------------------------------------------------------------------
// opts: { widthPx (384 for 58mm, 576 for 80mm), cut, drawer, feed }
export function toRaster(doc, opts = {}) {
  const widthPx = opts.widthPx || (doc.chars >= 42 ? 576 : 384);
  const canvas = document.createElement('canvas');
  const probe = canvas.getContext('2d');
  const FAMILY = '"Courier New", "DejaVu Sans Mono", monospace';
  probe.font = `100px ${FAMILY}`;
  const em = probe.measureText('M').width / 100 || 0.6;
  const base = Math.max(10, Math.floor((widthPx / doc.chars) / em));   // font px so that `chars` characters fill the paper
  const lineH = Math.ceil(base * 1.3);

  const heights = doc.items.map((it) => (it.image ? Math.round(it.image.h * (widthPx / it.image.w)) : lineH * (it.big ? 2 : 1)));
  const H = Math.max(8, heights.reduce((a, b) => a + b, 0) + 8);
  canvas.width = widthPx; canvas.height = H;
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, widthPx, H);
  ctx.fillStyle = '#000'; ctx.textBaseline = 'top';

  let y = 4;
  doc.items.forEach((it, i) => {
    if (it.image) {                                   // logo: draw its bits, scaled to the paper width
      const im = it.image;
      const tmp = document.createElement('canvas');
      tmp.width = im.w; tmp.height = im.h;
      const tctx = tmp.getContext('2d');
      const data = tctx.createImageData(im.w, im.h);
      const bpr = Math.ceil(im.w / 8);
      for (let yy = 0; yy < im.h; yy++) {
        for (let xx = 0; xx < im.w; xx++) {
          const v = (im.data[yy * bpr + (xx >> 3)] & (0x80 >> (xx & 7))) ? 0 : 255;
          const k = (yy * im.w + xx) * 4;
          data.data[k] = v; data.data[k + 1] = v; data.data[k + 2] = v; data.data[k + 3] = 255;
        }
      }
      tctx.putImageData(data, 0, 0);
      ctx.drawImage(tmp, 0, y, widthPx, heights[i]);
      y += heights[i];
      return;
    }
    const size = base * (it.big ? 2 : 1);
    ctx.font = `${it.bold ? 'bold ' : ''}${size}px ${FAMILY}`;
    const t = String(it.text ?? '');
    const w = ctx.measureText(t).width;
    const x = it.align === 'c' ? (widthPx - w) / 2 : it.align === 'r' ? widthPx - w : 0;
    if (t.trim()) ctx.fillText(t, Math.max(0, x), y);
    y += heights[i];
  });

  const img = ctx.getImageData(0, 0, widthPx, H).data;
  const bytesPerRow = Math.ceil(widthPx / 8);
  const b = new Bytes();
  b.push(0x1b, 0x40);
  const BAND = 200;                                    // some printers choke on one huge image: send in bands
  for (let top = 0; top < H; top += BAND) {
    const rows = Math.min(BAND, H - top);
    b.push(0x1d, 0x76, 0x30, 0x00, bytesPerRow & 255, bytesPerRow >> 8, rows & 255, rows >> 8);
    for (let r = 0; r < rows; r++) {
      for (let bx = 0; bx < bytesPerRow; bx++) {
        let v = 0;
        for (let bit = 0; bit < 8; bit++) {
          const px = bx * 8 + bit;
          if (px < widthPx) {
            const k = ((top + r) * widthPx + px) * 4;
            const gray = img[k] * 0.299 + img[k + 1] * 0.587 + img[k + 2] * 0.114;
            if (gray < 165) v |= 0x80 >> bit;
          }
        }
        b.a.push(v);
      }
    }
  }
  tail(b, opts);
  return b.out();
}
