// Receipt printing. The same receipt is built two ways:
//   - buildReceiptHtml(): for the phone's print dialog (and the PDF / share features)
//   - buildReceiptDoc():  for direct ESC/POS printing (Bluetooth, WiFi, RawBT) - see js/printing.js
// Layout is sized for 58mm or 80mm paper.
import { Auth } from './auth.js';
import { Prefs } from './prefs.js';
import { Doc, docFromHtml } from './escpos.js';
import { runJob, printToPrinter } from './printing.js';
import { ReceiptDesign, receiptParts } from './receipt-design.js';
import { StoreSettings } from './store-settings.js';
import { makeQr, qrSvg, qrBitmap, qrContent } from './qr.js';

// Back Office > Business settings > Print QR code in receipt. null = nothing to print (switched off / no valid link).
function receiptQr(order) {
  try {
    const cfg = StoreSettings.qr();
    const url = qrContent(cfg, order);
    const qr = url ? makeQr(url) : null;
    return qr ? { qr, caption: String(cfg.label_text || '').trim(), size: Number(cfg.qr_size) || 120 } : null;
  } catch (e) { return null; }
}

const esc = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

// What is printed comes from receiptParts() (js/receipt-design.js), which follows Back Office > Settings > Business
// settings > Design receipt. This file only decides how the parts are laid out on paper.
export function buildReceiptHtml(order, items, payments, paperWidth) {
  const w = String(paperWidth) === '80' ? 80 : 58;
  const printable = w === 80 ? 72 : 48;
  const font = w === 80 ? 12 : 11;
  const P = receiptParts(order, items, payments);
  const row = (l, r, bold) => `<div class="r${bold ? ' b' : ''}"><span>${l}</span><span>${r}</span></div>`;
  const logo = P.showLogo ? ReceiptDesign.logoDataUrl(w === 80 ? 576 : 384) : null;

  const cust = P.customer;
  const custBlock = cust ? `<hr>
  ${row('Customer', esc(cust.name))}
  ${cust.phone ? row('Phone', esc(cust.phone)) : ''}
  ${cust.address ? `<div class="s">Address: ${esc(cust.address)}</div>` : ''}
  ${cust.email ? `<div class="s">Email: ${esc(cust.email)}</div>` : ''}` : '';

  const lines = P.lines.map((i) => `
    <div class="it">${esc(i.title)}</div>
    ${i.code ? `<div class="s">Code: ${esc(i.code)}</div>` : ''}
    ${i.remark ? `<div class="s">Remark: ${esc(i.remark)}</div>` : ''}
    ${row(`${i.qty} x ${i.price}`, i.total)}`).join('');

  const pays = P.payments.map((p) => row(esc(p.l), p.r) + (p.ref ? `<div class="s">Ref: ${esc(p.ref)}</div>` : '')).join('');

  return `<!doctype html><html><head><meta charset="utf-8"><title>${esc(order.receipt_no)}</title>
<style>
  @page { size: ${w}mm auto; margin: 0; }
  * { box-sizing: border-box; }
  body { margin: 0; padding: 3mm ${(w - printable) / 2}mm 6mm; width: ${w}mm; font: ${font}px/1.35 'Courier New', monospace; color: #000; }
  .c { text-align: center; } .h { font-size: ${font + 3}px; font-weight: 700; }
  .s { font-size: ${font - 1}px; } .b { font-weight: 700; }
  .r { display: flex; justify-content: space-between; gap: 6px; }
  .it { margin-top: 4px; word-break: break-word; }
  .logo { display: block; width: 100%; height: auto; }
  .sig { margin-top: 22px; border-top: 1px solid #000; padding-top: 2px; }
  hr { border: 0; border-top: 1px dashed #000; margin: 6px 0; }
</style></head><body>
  ${logo ? `<img class="logo" src="${logo}" alt="">` : ''}
  <div class="c h">${esc(P.name)}</div>
  ${P.address ? `<div class="c s">${esc(P.address)}</div>` : ''}
  ${P.phone ? `<div class="c s">Tel: ${esc(P.phone)}</div>` : ''}
  ${P.taxPin ? `<div class="c s">PIN: ${esc(P.taxPin)}</div>` : ''}
  ${P.headerText ? `<div class="c s">${esc(P.headerText)}</div>` : ''}
  <hr>
  ${P.meta.map(([l, r]) => row(l, esc(r))).join('')}
  ${custBlock}
  <hr>
  ${lines || '<div class="s">No item details</div>'}
  <hr>
  ${P.totals.map((t) => row(t.l, t.r)).join('')}
  ${row(esc(P.grand.l), P.grand.r, true)}
  ${P.counts.length ? `<hr>${P.counts.map((t) => row(t.l, t.r)).join('')}` : ''}
  <hr>
  ${pays}
  ${P.comments ? '<hr><div class="s">Comments:</div><div style="height:34px"></div>' : ''}
  ${P.signature ? '<div class="sig s">Customer signature</div>' : ''}
  <hr>
  ${P.footerText ? `<div class="c">${esc(P.footerText)}</div>` : ''}
  ${(() => { const q = receiptQr(order); return q ? `<div class="c" style="margin-top:6px">${qrSvg(q.qr, Math.min(q.size, printable * 3))}${q.caption ? `<div>${esc(q.caption)}</div>` : ''}</div>` : ''; })()}
</body></html>`;
}

// ---------------------------------------------------------------------------
// ESC/POS version of the receipt (same content as the HTML one above)
// ---------------------------------------------------------------------------
export function buildReceiptDoc(order, items, payments, chars, printer) {
  const d = new Doc(chars);
  const P = receiptParts(order, items, payments);
  const paperPx = printer && String(printer.paperWidth) === '80' ? 576 : 384;

  if (P.showLogo) d.image(ReceiptDesign.logoBitmap(paperPx));
  d.center(P.name, { bold: true, big: !!(printer && printer.styledHeader) });
  if (P.address) d.center(P.address);
  if (P.phone) d.center('Tel: ' + P.phone);
  if (P.taxPin) d.center('PIN: ' + P.taxPin);
  if (P.headerText) d.center(P.headerText);
  d.rule();
  P.meta.forEach(([l, r]) => d.row(l, r));

  if (P.customer) {
    const c = P.customer;
    d.rule();
    d.row('Customer', c.name);
    if (c.phone) d.row('Phone', c.phone);
    if (c.address) d.text('Address: ' + c.address);
    if (c.email) d.text('Email: ' + c.email);
  }

  d.rule();
  if (!P.lines.length) d.text('No item details');
  P.lines.forEach((i) => {
    d.text(i.title, { bold: true });
    if (i.code) d.text('Code: ' + i.code);
    if (i.remark) d.text('Remark: ' + i.remark);
    d.row(`${i.qty} x ${i.price}`, i.total);
  });

  d.rule();
  P.totals.forEach((t) => d.row(t.l, t.r));
  d.row(P.grand.l, P.grand.r, { bold: true });
  if (P.counts.length) { d.rule(); P.counts.forEach((t) => d.row(t.l, t.r)); }
  d.rule();
  P.payments.forEach((p) => {
    d.row(p.l, p.r);
    if (p.ref) d.text('Ref: ' + p.ref);
  });
  if (P.comments) { d.rule(); d.text('Comments:'); d.blank(2); }
  if (P.signature) { d.blank(2); d.text('-'.repeat(Math.min(d.chars, 24))); d.text('Customer signature'); }
  d.rule();
  if (P.footerText) d.center(P.footerText);
  const q = receiptQr(order);
  if (q) {
    d.blank(1);
    d.image(qrBitmap(q.qr, paperPx, q.size));
    if (q.caption) d.center(q.caption);
  }
  return d;
}

// ---------------------------------------------------------------------------
// printing entry points (used all over the app)
// ---------------------------------------------------------------------------
const paperOf = (printer) => (printer && printer.paperWidth) || Prefs.get().paperWidth;

function receiptJob(order, items, payments) {
  return {
    html: (printer) => buildReceiptHtml(order, items, payments, paperOf(printer)),
    doc: (chars, printer) => buildReceiptDoc(order, items, payments, chars, printer),
  };
}

// opts.auto: called right after a sale is paid (only printers with "Automatically print receipt" are used)
export async function printReceipt(order, items, payments, opts = {}) {
  await ReceiptDesign.prepare().catch(() => {});      // product codes and the logo bitmaps (from the phone, fast)
  // Back Office > Software setup > "Auto-print receipt" switched OFF stops automatic printing (the Print button still works)
  if (opts.auto && StoreSettings.software().auto_print_receipt === false) return Promise.resolve();
  return runJob(receiptJob(order, items, payments), { auto: !!opts.auto });
}

// shift report, cash drawer report, refunds list... any HTML page: printed as text on thermal printers
export function printHtmlDoc(html) {
  return runJob({ html: () => html, doc: (chars) => docFromHtml(html, chars) }, { report: true });
}

// Test print for one printer (the Settings > Printers form passes the printer being edited).
// Throws when the printer cannot be reached.
export async function printTestReceipt(printer) {
  await ReceiptDesign.prepare().catch(() => {});
  const now = new Date().toISOString();
  const order = { receipt_no: 'TEST-0001', created_at: now, cashier_id: Auth.currentUser?.id, subtotal: 350, discount_amount: 0, tax_amount: 0, total: 350 };
  const items = [
    { product_name: 'Sample item A', quantity: 2, unit_price: 100, total: 200 },
    { product_name: 'Sample item B', quantity: 1, unit_price: 150, total: 150 },
  ];
  const payments = [{ payment_method: 'cash', amount: 350 }];
  const job = receiptJob(order, items, payments);
  if (printer) {
    // a line of digits shows how many characters fit on the paper
    const inner = job.doc;
    job.doc = (chars, pr) => {
      const d = inner(chars, pr);
      d.blank();
      d.center((pr && pr.name) ? `Printer: ${pr.name}` : 'Test print');
      d.text('1234567890'.repeat(10).slice(0, chars));
      d.center('Test print OK');
      return d;
    };
    return printToPrinter(printer, job);
  }
  return runJob(job, {});
}
