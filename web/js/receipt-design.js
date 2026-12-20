// Receipt design (Back Office > Settings > Business settings > Design receipt) as the POS uses it.
//
//   ReceiptDesign.refresh()   asks the server for the shop's design and keeps a copy on the phone (works offline after that)
//   ReceiptDesign.prepare()   makes sure everything a print needs is ready (product codes, logo bitmaps) - await it before printing
//   receiptParts(order, items, payments)
//                             ONE neutral description of the receipt that every output reads: the phone print dialog (HTML),
//                             ESC/POS thermal printing, the Text and PDF shares. Change a rule here and all of them follow.
//
// A shop that never opened "Design receipt" gets DESIGN_DEFAULTS, which print exactly what the app printed before.
import { Auth, supabase } from './auth.js';
import { IDB } from './idb.js';
import { Currency } from './currency.js';
import { StoreSettings } from './store-settings.js';
import { chargeLinesOf } from './charges.js';

const CFG_KEY = 'qs_receipt_design';        // { [shopId]: { cfg|null, at } }
const LOGO_KEY = 'qs_receipt_logo';         // { [shopId]: { url, b384: {h, b64}, b576: {h, b64} } }

export const DESIGN_DEFAULTS = {
  show_logo: true, show_address: true, show_phone: true, show_customer: true,
  product_code: false, product_name: true, line_number: false,
  total_products: false, total_quantity: false,
  item_remarks: true, payment_reference: true,
  receipt_comments: false, customer_signature: false,
  print_gross_total: false, hide_included_tax: false,
};

const METHODS = { cash: 'Cash', mpesa: 'Mobile Money', card: 'Card' };
const clean = (v) => String(v ?? '').trim();
const readJson = (k) => { try { return JSON.parse(localStorage.getItem(k) || '{}') || {}; } catch (e) { return {}; } };
const writeJson = (k, v) => { try { localStorage.setItem(k, JSON.stringify(v)); } catch (e) { /* storage full or unavailable */ } };
const shopId = () => Auth.currentShop?.id || null;

let skuById = new Map();
const bitmaps = new Map();                  // `${shopId}:${W}` -> { w, h, data }

// ---------------------------------------------------------------------------
// bits <-> base64 (a logo is stored on the phone as a 1-bit picture, a few KB)
// ---------------------------------------------------------------------------
const toB64 = (u8) => { let s = ''; for (let i = 0; i < u8.length; i += 0x8000) s += String.fromCharCode.apply(null, u8.subarray(i, i + 0x8000)); return btoa(s); };
const fromB64 = (b64) => Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));

function loadImage(url) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.crossOrigin = 'anonymous';
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error('logo not reachable'));
    img.src = url;
  });
}

// The logo, centred on a white strip exactly as wide as the paper (W px: 384 = 58mm, 576 = 80mm), as 1-bit rows.
// Floyd-Steinberg dithering keeps a logo readable on thermal paper.
async function makeBitmap(url, W) {
  const img = await loadImage(url);
  const maxW = Math.round(W * 0.6);
  const maxH = Math.round(W * 0.38);
  const scale = Math.min(maxW / img.naturalWidth, maxH / img.naturalHeight);
  const lw = Math.max(8, Math.round(img.naturalWidth * scale));
  const lh = Math.max(8, Math.round(img.naturalHeight * scale));
  const H = lh + 8;
  const c = document.createElement('canvas');
  c.width = W; c.height = H;
  const ctx = c.getContext('2d', { willReadFrequently: true });
  ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, W, H);
  ctx.drawImage(img, Math.round((W - lw) / 2), 4, lw, lh);
  const px = ctx.getImageData(0, 0, W, H).data;
  const g = new Float32Array(W * H);
  for (let i = 0; i < W * H; i++) g[i] = px[i * 4] * 0.299 + px[i * 4 + 1] * 0.587 + px[i * 4 + 2] * 0.114;
  const bpr = Math.ceil(W / 8);
  const out = new Uint8Array(bpr * H);
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      const i = y * W + x;
      const old = g[i];
      const nw = old < 140 ? 0 : 255;
      const err = old - nw;
      if (nw === 0) out[y * bpr + (x >> 3)] |= 0x80 >> (x & 7);
      if (x + 1 < W) g[i + 1] += err * 7 / 16;
      if (y + 1 < H) {
        if (x > 0) g[i + W - 1] += err * 3 / 16;
        g[i + W] += err * 5 / 16;
        if (x + 1 < W) g[i + W + 1] += err * 1 / 16;
      }
    }
  }
  return { w: W, h: H, data: out };
}

export const ReceiptDesign = {
  // the saved design for this shop (merged over the defaults); `designed` says whether the shop ever saved one
  cfg() {
    const sid = shopId();
    const saved = sid ? (readJson(CFG_KEY)[sid]?.cfg || null) : null;
    const design = { ...DESIGN_DEFAULTS, ...((saved && saved.design) || {}) };
    return {
      designed: !!saved,
      business_name: clean(saved?.business_name),
      tax_pin: clean(saved?.tax_pin),
      header_text: clean(saved?.header_text),
      footer_text: saved ? clean(saved.footer_text) : '',
      show_tax_breakdown: saved ? saved.show_tax_breakdown !== false : true,
      show_cashier_name: saved ? saved.show_cashier_name !== false : true,
      logo_url: clean(saved?.logo_url),
      design,
    };
  },

  // Fetches the design from the server (silently does nothing offline or when the SQL has not been run yet).
  async refresh() {
    const sid = shopId();
    if (!sid || !supabase || !navigator.onLine) return;
    try {
      const { data, error } = await supabase.rpc('get_receipt_settings', { p_shop_id: sid });
      if (error) return;
      const all = readJson(CFG_KEY);
      all[sid] = { cfg: data || null, at: Date.now() };
      writeJson(CFG_KEY, all);
      window.dispatchEvent(new CustomEvent('qs:receipt-design'));
      await this.prepare();
    } catch (e) { /* offline or not reachable: the copy on the phone is used */ }
  },

  // product codes (for "Print product code") + the logo as paper-wide bitmaps
  async prepare() {
    try {
      const cat = await IDB.getCatalog();
      skuById = new Map((cat || []).map((p) => [String(p.id), p.sku || '']));
    } catch (e) { /* no catalog yet */ }
    await this._logos();
  },

  async _logos() {
    const sid = shopId();
    const c = this.cfg();
    if (!sid || !c.logo_url || c.design.show_logo === false) return;
    const store = readJson(LOGO_KEY);
    const rec = store[sid] && store[sid].url === c.logo_url ? store[sid] : { url: c.logo_url };
    let changed = rec !== store[sid];
    for (const W of [384, 576]) {
      const k = `b${W}`;
      if (rec[k]) continue;
      if (!navigator.onLine) continue;
      try {
        const bm = await makeBitmap(c.logo_url, W);
        rec[k] = { h: bm.h, b64: toB64(bm.data) };
        changed = true;
      } catch (e) { /* logo not reachable now: printed without it, tried again next time */ }
    }
    if (changed) { store[sid] = rec; writeJson(LOGO_KEY, store); bitmaps.clear(); }
  },

  // sync: the logo as { w, h, data } for a paper width, or null
  logoBitmap(W) {
    const sid = shopId();
    const c = this.cfg();
    if (!sid || !c.logo_url || c.design.show_logo === false) return null;
    const key = `${sid}:${W}`;
    if (bitmaps.has(key)) return bitmaps.get(key);
    const rec = readJson(LOGO_KEY)[sid];
    const r = rec && rec.url === c.logo_url ? rec[`b${W}`] : null;
    if (!r) return null;
    const bm = { w: W, h: r.h, data: fromB64(r.b64) };
    bitmaps.set(key, bm);
    return bm;
  },

  // the same logo as a picture the phone print dialog can show
  logoDataUrl(W) {
    const bm = this.logoBitmap(W);
    if (!bm) return null;
    const c = document.createElement('canvas');
    c.width = bm.w; c.height = bm.h;
    const ctx = c.getContext('2d');
    const im = ctx.createImageData(bm.w, bm.h);
    const bpr = Math.ceil(bm.w / 8);
    for (let y = 0; y < bm.h; y++) {
      for (let x = 0; x < bm.w; x++) {
        const on = bm.data[y * bpr + (x >> 3)] & (0x80 >> (x & 7));
        const k = (y * bm.w + x) * 4;
        const v = on ? 0 : 255;
        im.data[k] = v; im.data[k + 1] = v; im.data[k + 2] = v; im.data[k + 3] = 255;
      }
    }
    ctx.putImageData(im, 0, 0);
    return c.toDataURL('image/png');
  },
};

// ---------------------------------------------------------------------------
// the neutral receipt
// ---------------------------------------------------------------------------
const addr = (c) => [c?.address, c?.city].map(clean).filter(Boolean).join(', ');
const when = (o) => new Date(o.created_at).toLocaleString([], { dateStyle: 'short', timeStyle: 'short' });

export function receiptParts(order, items, payments) {
  const c = ReceiptDesign.cfg();
  const d = c.design;
  const shop = Auth.currentShop || {};
  const fmt = (n) => Currency.fmt(n);
  const list = items || [];

  const cashier = clean(order.cashier_name) || (order.cashier_id && order.cashier_id === Auth.currentUser?.id
    ? clean(Auth.currentProfile?.full_name) : '');

  const cust = order.customer && clean(order.customer.name) ? order.customer : null;
  const customer = cust && d.show_customer !== false ? { name: clean(cust.name), phone: clean(cust.phone), address: addr(cust), email: StoreSettings.addon('email') ? clean(cust.email) : '' } : null;

  const lines = list.map((i, idx) => {
    const code = d.product_code ? clean(skuById.get(String(i.product_id))) : '';
    const name = clean(i.product_name) || 'Item';
    let title = d.product_name === false && code ? code : name;
    if (d.line_number) title = `${idx + 1}. ${title}`;
    const qty = Number(i.quantity);
    return {
      title,
      code: d.product_name === false ? '' : code,
      remark: d.item_remarks !== false ? clean(i.remark) : '',
      qty,
      price: fmt(i.unit_price),
      total: fmt(i.total ?? qty * Number(i.unit_price)),
    };
  });

  const gross = list.reduce((s, i) => s + Number(i.quantity) * Number(i.unit_price), 0);
  const totals = [];
  if (d.print_gross_total && list.length) totals.push({ l: 'Gross total', r: fmt(gross) });
  totals.push({ l: 'Subtotal', r: fmt(order.subtotal) });
  if (Number(order.discount_amount)) totals.push({ l: 'Discount', r: '-' + fmt(order.discount_amount) });
  if (Number(order.tax_amount) && c.show_tax_breakdown && !d.hide_included_tax) totals.push({ l: 'Tax', r: fmt(order.tax_amount) });
  chargeLinesOf(order).forEach((l) => totals.push({ l: l.name, r: fmt(l.amount) }));
  const grand = { l: `TOTAL (${Currency.code})`, r: fmt(order.total) };

  const counts = [];
  if (d.total_products) counts.push({ l: 'Total products', r: String(list.length) });
  if (d.total_quantity) counts.push({ l: 'Total quantity', r: String(list.reduce((s, i) => s + Number(i.quantity || 0), 0)) });

  const pays = (payments || []).map((p) => ({
    l: METHODS[p.payment_method] || String(p.payment_method || '').toUpperCase() || 'Payment',
    r: fmt(p.amount),
    ref: d.payment_reference !== false ? clean(p.reference_code) : '',
  }));

  return {
    cfg: c,
    showLogo: !!c.logo_url && d.show_logo !== false,
    name: c.business_name || clean(shop.name) || 'QuickSell POS',
    address: d.show_address !== false ? clean(shop.address) : '',
    phone: d.show_phone !== false ? clean(shop.phone) : '',
    taxPin: c.tax_pin,
    headerText: c.header_text,
    // a shop that never designed its receipt keeps the old closing line
    footerText: c.designed ? c.footer_text : 'Thank you for shopping with us!',
    meta: [
      ['Receipt', clean(order.receipt_no)],
      ['Date', when(order)],
      ...(c.show_cashier_name && cashier ? [['Served by', cashier]] : []),
    ],
    customer,
    lines,
    totals, grand, counts,
    payments: pays,
    comments: !!d.receipt_comments,
    signature: !!d.customer_signature,
  };
}
