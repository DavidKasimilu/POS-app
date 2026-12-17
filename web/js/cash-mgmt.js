// Cash management screen (Manage sales > Cash management): shift summary, Shift end, Drawer transaction,
// shift history and a printable shift report.
import { supabase, Auth } from './auth.js';
import { Shift, showNotice } from './shift.js';
import { UI } from './ui.js';
import { Currency } from './currency.js';
import { printHtmlDoc } from './receipt.js';
import { Prefs } from './prefs.js';
import { IDB } from './idb.js';
import { Net } from './net.js';
import { SyncEngine } from './sync.js';
import {
  isLocalId, withTimeout, fillNames, getShiftNumber, setShiftNumber, pendingForShift,
  baseRep, zeroRep, addOrders, finalizeRep,
} from './shift-report.js';

const esc = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const money = (n) => (Number(n) || 0).toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const r2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
const METHODS = { cash: 'Cash', mpesa: 'Mobile Money', card: 'Card' };
const methodLabel = (m) => METHODS[m] || (String(m || 'other').replace(/_/g, ' ').replace(/^./, (c) => c.toUpperCase()));
const $ = (id) => document.getElementById(id);

const fmtDate = (d) => d.toLocaleDateString('en-US', { month: 'short', day: '2-digit', year: 'numeric' }).replace(', ', ',');
const fmtDateTime = (iso) => {
  if (!iso) return '-';
  const d = new Date(iso);
  return `${fmtDate(d)} ${d.toLocaleTimeString('en-US', { hour: '2-digit', minute: '2-digit' })}`;
};

let report = null;   // the numbers currently on screen (also used by Shift end and Print)

// ---------------------------------------------------------------------------
// Numbers
// ---------------------------------------------------------------------------
// The shift number is looked up once and remembered (it used to cost a server round trip on every refresh).
async function shiftNumber(s, network) {
  const direct = s.shift_number ?? s.number;
  if (direct != null) return direct;
  if (isLocalId(s.id)) return 'Pending sync';            // the server gives the number once the shift has synced
  const known = getShiftNumber(s.id);
  if (known != null) return known;
  if (!network) return '-';
  try {
    const { count, error } = await withTimeout(supabase.from('shifts').select('id', { count: 'exact', head: true })
      .eq('shop_id', Auth.currentShop.id).lte('opened_at', s.opened_at), 3000, 'shift number');
    if (!error && count != null) { setShiftNumber(s.id, count); return count; }
  } catch (e) { /* fall through */ }
  return '-';
}

// Orders of the shift WITH their payments in one request (was: one request for orders + one per 100 orders for payments).
async function loadOrders(s) {
  const emb = await withTimeout(supabase.from('orders')
    .select('id,total,discount_amount,order_status,payments(order_id,payment_method,amount)')
    .eq('shift_id', s.id), 6000, 'orders');
  if (!emb.error && Array.isArray(emb.data)) return emb.data.map((o) => ({ ...o, payments: o.payments || [] }));

  // fallback when the database cannot embed payments: the old two-step way, but the payment batches run together
  const { data: orders, error } = await withTimeout(supabase.from('orders')
    .select('id,total,discount_amount,order_status').eq('shift_id', s.id), 6000, 'orders');
  if (error) throw error;
  const ids = (orders || []).map((o) => o.id);
  const batches = [];
  for (let i = 0; i < ids.length; i += 100) batches.push(ids.slice(i, i + 100));
  const results = await Promise.all(batches.map((b) => withTimeout(supabase.from('payments')
    .select('order_id,payment_method,amount').in('order_id', b), 6000, 'payments')));
  const byOrder = new Map();
  results.forEach((r) => {
    if (r.error) throw r.error;
    (r.data || []).forEach((p) => { if (!byOrder.has(p.order_id)) byOrder.set(p.order_id, []); byOrder.get(p.order_id).push(p); });
  });
  return (orders || []).map((o) => ({ ...o, payments: byOrder.get(o.id) || [] }));
}

async function loadEntriesFor(s) {
  const { data, error } = await withTimeout(supabase.from('cash_transactions').select('*')
    .eq('shop_id', Auth.currentShop.id).gte('created_at', s.opened_at).order('created_at', { ascending: false }), 6000, 'cash entries');
  if (error) throw error;
  return data || [];
}

const clone = (v) => JSON.parse(JSON.stringify(v));

// Builds the figures of a shift.
//  network:false -> instant, from what is on this device (last synced figures + sales still waiting on this device)
//  network:true  -> fresh figures from the server (requests run together), saved on the device for next time
async function compute(s0, { network = true } = {}) {
  if (!s0) return null;
  const online = network && Net.up() && !!supabase && !isLocalId(s0.id);   // a temporary id is unknown to the server
  const [[s], number, pending, snap] = await Promise.all([
    fillNames([s0], { network: online }),
    shiftNumber(s0, online),
    s0._merged ? [] : pendingForShift(s0.id),
    IDB.getShiftReport(s0.id).catch(() => null),
  ]);

  let rep = null;
  let entries = null;
  let note = '';
  let failed = false;
  if (online) {
    try {
      const [orders, ents] = await Promise.all([
        loadOrders(s0),
        s0.closed_at ? Promise.resolve(null) : loadEntriesFor(s0).catch(() => null),
      ]);
      rep = zeroRep(s0);
      addOrders(rep, orders);
      entries = ents;
      // only what the server knows is saved; sales waiting on the device are added on top every time
      IDB.saveShiftReport(s0.id, Auth.currentShop?.id, { ...clone(rep), entries, v: 2, at: Date.now() }).catch(() => {});
    } catch (err) {
      console.warn('[CashMgmt] using the saved figures:', err.message || err);
      failed = true;
    }
  }
  const plus = pending.length ? ` plus ${pending.length} sale(s) saved on this device` : '';
  if (!rep) {
    if (snap?.rep && snap.rep.v === 2) {     // v2 = refunds subtracted (older saved figures are ignored)
      rep = clone(snap.rep); entries = rep.entries || null;
      note = `${failed ? 'Could not reach the server' : 'Offline'}: showing the last synced figures${plus}.`;
    } else {
      rep = baseRep(s0);
      note = `${failed ? 'Could not reach the server' : 'Offline'}: showing the last known totals${plus}. Connect to the internet for the full breakdown.`;
    }
  } else if (pending.length) {
    note = `${pending.length} sale(s) made on this device are still waiting to sync and are included.`;
  }
  delete rep.entries;
  if (pending.length) addOrders(rep, pending);
  finalizeRep(rep, s);
  rep.shift = s;
  rep.number = number;
  rep.entries = entries;
  rep.note = note;
  rep.partial = !!note;
  return rep;
}

// ---------------------------------------------------------------------------
// Main screen
// ---------------------------------------------------------------------------
const row = (label, value, cls = '') => `<div class="cm-row ${cls}"><span>${esc(label)}</span><span>${esc(value)}</span></div>`;

function render(rep, target = 'cm-body') {
  const body = $(target);
  if (!body) return;
  if (!rep) {
    body.innerHTML = '<div class="cm-card"><p class="cm-empty">No shift is open. Start a shift to see the cash drawer.</p></div>';
    return;
  }
  const s = rep.shift;
  const list = (obj, empty) => {
    const keys = Object.keys(obj).filter((k) => obj[k]);
    return keys.length ? keys.map((k) => `<div class="cm-pay"><span>${esc(methodLabel(k))}</span><span>${money(obj[k])}</span></div>`).join('') : `<p class="cm-empty">${empty}</p>`;
  };
  body.innerHTML = `
    <div class="cm-meta">Shift number: ${esc(rep.number)}</div>
    <div class="cm-meta cm-meta2"><span>Shift opened by: ${esc(s.opened_by_name || '-')}</span><span>${esc(fmtDateTime(s.opened_at))}</span></div>
    ${s.closed_at ? `<div class="cm-meta cm-meta2 cm-meta3"><span>Shift closed by: ${esc(s.closed_by_name || s.closed_by_user || '-')}</span><span>${esc(fmtDateTime(s.closed_at))}</span></div>` : ''}
    <div class="cm-card">
      <h4>Cash drawer</h4>
      ${row('Starting cash', money(rep.start))}
      ${row('Cash sale', money(rep.cashSale))}
      ${row('Advance payment', money(rep.advance))}
      ${row('Cash credit settlements', money(rep.creditSettle))}
      ${row('Cash refund', money(rep.cashRefund))}
      ${row('Paid in', money(rep.paidIn))}
      ${row('Paid out', money(rep.paidOut))}
      ${row('Expected cash amount', money(rep.expected), 'cm-strong')}
    </div>
    <div class="cm-card">
      <h4>Sales summary</h4>
      ${row('Gross sales', money(rep.gross), 'cm-strong')}
      ${row('Refunds', money(rep.refunds))}
      ${row('Discounts', money(rep.discounts))}
      ${row('Credit note', money(rep.creditNote))}
      ${row('Net sales', money(rep.net), 'cm-strong')}
      ${row('Total tendered', money(rep.tendered), 'cm-strong')}
    </div>
    <div class="cm-card"><h4>Payment type wise sale</h4>${list(rep.bySale, 'No sales yet.')}</div>
    <div class="cm-card"><h4>Payment types wise refunds</h4>${list(rep.byRefund, 'No refunds.')}</div>
    ${rep.note ? `<p class="cm-note">${esc(rep.note)}</p>` : ''}`;
}

let refreshSeq = 0;

// Opens at once from the device (cached figures + this device's pending sales), then swaps in fresh server figures.
// `force` skips the "shift was just checked" shortcut (after a paid in / out or a shift end).
async function refresh(force = false) {
  if (!$('cm-body')) return;
  const seq = ++refreshSeq;
  Currency.applyLabels();
  const paint = (rep) => {
    if (seq !== refreshSeq) return false;      // a newer refresh has started: this result is old
    report = rep;
    render(rep);
    paintEntries(rep);
    return true;
  };

  const known = Shift.state.shift;
  if (!Shift.state.loaded) {
    if (!report) $('cm-body').innerHTML = '<div class="cm-card"><p class="cm-empty"><span class="qs-spin"></span> Loading...</p></div>';
  } else if (known && (!report || report.shift?.id !== known.id)) {
    paint(await compute(known, { network: false }));          // instant
  }

  if (force || !Net.up() || !Shift.freshWithin(15000)) await Shift.refresh();
  if (seq !== refreshSeq) return;
  const s = Shift.state.shift;
  if (!s) { paint(null); return; }
  paint(await compute(s));
}

function paintEntries(rep) {
  const list = $('cash-entries-list');
  if (!list) return;
  if (!rep) { list.innerHTML = ''; return; }
  const data = rep.entries;
  if (!data) {
    list.innerHTML = `<p class="cm-empty">${Net.up() ? 'Loading cash entries...' : 'Cash entries are not saved on this device yet. Connect to the internet to see them.'}</p>`;
    return;
  }
  list.innerHTML = data.length ? data.map((c) => `
    <div class="cm-entry">
      <div><div style="font-weight:600;">${c.action_type === 'in' ? 'Paid in' : 'Paid out'}${c.note ? ' - ' + esc(c.note) : ''}</div>
      <div class="cm-time">${new Date(c.created_at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}</div></div>
      <strong style="color:${c.action_type === 'in' ? '#166534' : '#b91c1c'};">${c.action_type === 'in' ? '+' : '-'} ${money(c.amount)}</strong>
    </div>`).join('') : '<p class="cm-empty">No cash in/out recorded this shift.</p>';
}

// ---------------------------------------------------------------------------
// Cash drawer report: a running Time / Reason / Amount / Balance ledger for the open shift
// ---------------------------------------------------------------------------
let drawerReportRows = [];

async function buildDrawerReportRows() {
  const s = Shift.state.shift;
  if (!s) return [];
  const start = Number(s.opening_cash) || 0;
  const rows = [{ time: s.opened_at, reason: 'Open Balance', amount: start, balance: start }];
  // online: fresh list; offline (or slow): the entries saved on this device with the last figures
  let data = null;
  if (Net.up() && supabase && !isLocalId(s.id)) {
    try { data = (await loadEntriesFor(s)).slice().reverse(); } catch (e) { data = null; }
  }
  if (!data && report?.entries) data = report.entries.slice().reverse();
  if (data) {
    let bal = start;
    data.forEach((c) => {
      const amt = (c.action_type === 'in' ? 1 : -1) * (Number(c.amount) || 0);
      bal = r2(bal + amt);
      rows.push({ time: c.created_at, reason: c.action_type === 'in' ? (c.note ? `Paid in - ${c.note}` : 'Paid in') : (c.note ? `Paid out - ${c.note}` : 'Paid out'), amount: amt, balance: bal });
    });
  }
  return rows;
}

function renderDrawerReport(rows) {
  const body = $('cdr-body');
  if (!body) return;
  body.innerHTML = rows.length ? rows.map((r) => `
    <tr>
      <td>${esc(fmtTime(new Date(r.time)))}</td>
      <td>${esc(r.reason)}</td>
      <td class="${r.amount > 0 ? 'cdr-pos' : r.amount < 0 ? 'cdr-neg' : ''}">${r.amount > 0 ? '+' : ''}${money(r.amount)}</td>
      <td>${money(r.balance)}</td>
    </tr>`).join('') : '<tr><td colspan="4" style="text-align:center; color:var(--text-muted);">No activity recorded for this shift.</td></tr>';
}

async function openDrawerReport() {
  if (!Shift.state.shift) return UI.alert('There is no open shift.');
  openSub('screen-cash-drawer-report');
  renderDrawerReport([]);
  drawerReportRows = await buildDrawerReportRows();
  renderDrawerReport(drawerReportRows);
}

function printDrawerReport() {
  if (!drawerReportRows.length) return UI.alert('Nothing to print.');
  const rows = drawerReportRows.map((r) => `<tr><td>${esc(fmtTime(new Date(r.time)))}</td><td>${esc(r.reason)}</td><td style="text-align:right;">${r.amount > 0 ? '+' : ''}${money(r.amount)}</td><td style="text-align:right;">${money(r.balance)}</td></tr>`).join('');
  const html = `<!doctype html><html><head><meta charset="utf-8"><title>Cash drawer report</title>
  <style>body{font-family:monospace;font-size:12px;color:#000;}h3{text-align:center;}table{width:100%;border-collapse:collapse;}td,th{padding:3px 4px;border-bottom:1px solid #ccc;}</style></head>
  <body><h3>Cash drawer report</h3><table><thead><tr><th>Time</th><th>Reason</th><th style="text-align:right;">Amount</th><th style="text-align:right;">Balance</th></tr></thead><tbody>${rows}</tbody></table></body></html>`;
  printHtmlDoc(html);
}

// ---------------------------------------------------------------------------
// Sub screens
// ---------------------------------------------------------------------------
const SUBS = ['screen-shift-end', 'screen-drawer-txn', 'screen-cash-drawer-report', 'screen-shift-history', 'screen-shift-detail'];
let detailRep = null;
let historyRows = [];
function openSub(id) { SUBS.forEach((s) => $(s)?.classList.toggle('hidden', s !== id)); }
function closeSubs() { SUBS.forEach((s) => $(s)?.classList.add('hidden')); }

function updateDiff() {
  const exp = report ? report.expected : 0;
  const raw = $('se-actual').value.trim();
  const v = parseFloat(raw);
  // no cash counted (optional) -> there is no difference to show
  $('se-diff').textContent = raw === '' || Number.isNaN(v) ? '-' : money(v - exp);
}

function openShiftEnd() {
  if (!Shift.state.shift || !report) return UI.alert('There is no open shift.');
  if (!Shift.canCloseCurrent()) return showNotice({ title: 'Not allowed', message: 'Only the person who started this shift, or someone allowed to close shifts started by others, can end it.' });
  $('se-expected').textContent = money(report.expected);
  $('se-actual').value = '';
  $('se-print').checked = true;
  $('btn-se-run').textContent = `RUN SHIFT END PROCESS ${fmtDate(new Date()).toUpperCase()}`;
  updateDiff();
  openSub('screen-shift-end');
}

async function runShiftEnd() {
  // Counting the cash is optional: an empty field closes the shift without a cash count.
  const raw = $('se-actual').value.trim();
  const counted = raw === '' ? null : parseFloat(raw);
  if (counted !== null && (Number.isNaN(counted) || counted < 0)) return UI.alert('Enter a valid cash amount, or leave the field empty to close without counting.');
  const sure = await UI.confirm('Are you sure want to complete shift end ?', { title: 'Shift end', okLabel: 'Complete' });
  if (!sure) return;
  const btn = $('btn-se-run');
  const label = btn.textContent;
  btn.disabled = true; btn.textContent = 'CLOSING...';
  const snapshot = { ...report, actual: counted };
  try {
    const closed = await Shift.closeShift(counted, null);
    if (!closed) return;
    if ($('se-print').checked) printReport(snapshot);
    closeSubs();
    const diff = Number(closed.cash_variance) || 0;
    const cashLines = closed.actual_cash == null
      ? '\nCash count: skipped'
      : `\nCounted cash: ${money(closed.actual_cash)}\nDifference: ${diff > 0 ? '+' : ''}${money(diff)} ${Currency.code}`;
    const offlinePrefix = closed._offline ? 'You are offline. The shift was closed and saved on this device, and will sync automatically once the internet connection is restored.\n\n' : '';
    showNotice({
      title: closed._offline ? 'Shift closed offline' : 'Shift closed',
      message: `${offlinePrefix}Total sales: ${money(closed.totals?.total_sales)} ${Currency.code}\nExpected cash: ${money(closed.expected_cash)}${cashLines}`,
    });
    await refresh(true);
  } catch (err) {
    UI.alert(err.message || String(err));
  } finally {
    btn.disabled = false; btn.textContent = label;
  }
}

async function saveAction(type) {
  const btns = [$('btn-pay-in'), $('btn-pay-out')];
  const amountEl = $('inp-cash-action-amount');
  const noteEl = $('inp-cash-action-note');
  const amount = parseFloat(amountEl.value);
  if (!Shift.state.shift) return UI.alert('Start a shift before recording cash movements.');
  if (!Net.up() || !supabase) return UI.alert('Recording cash in/out needs an internet connection.');
  if (Number.isNaN(amount) || amount <= 0) return UI.alert('Enter an amount greater than 0.');
  if (type === 'out' && !noteEl.value.trim()) return UI.alert('Add a reason for the cash out.');
  btns.forEach((b) => { b.disabled = true; });
  try {
    const { error } = await UI.busy(() => withTimeout(supabase.from('cash_transactions').insert([{
      id: crypto.randomUUID(), shop_id: Auth.currentShop.id, cashier_id: Auth.currentUser.id,
      action_type: type, amount, note: noteEl.value.trim() || null, created_at: new Date().toISOString(),
    }]), 8000, 'cash entry'), 'Saving...');
    if (error) throw error;
    amountEl.value = ''; noteEl.value = '';
    await refresh(true);
    $('dt-available').textContent = `${Currency.code} ${money(report ? report.expected : 0)}`;
    UI.toast(type === 'in' ? 'Paid in recorded' : 'Paid out recorded');
  } catch (err) {
    UI.alert('Could not record cash transaction: ' + (err.message || err));
  } finally {
    btns.forEach((b) => { b.disabled = false; });
  }
}

const fmtDay = (d) => d.toLocaleDateString('en-US', { month: 'short', day: '2-digit' });
const fmtTime = (d) => d.toLocaleTimeString('en-US', { hour: '2-digit', minute: '2-digit' });
const CLOCK = '<svg viewBox="0 0 24 24" width="30" height="30" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"><circle cx="12" cy="12" r="9.5"/><path d="M12 6.5V12l3.5 3.5"/></svg>';

// Orange "not synced" mark for a shift (or a shift close) that is still only on this device
const SYNC_ICON = '<svg class="sh-sync" viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="#f59e0b" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" style="vertical-align:-3px;margin-left:6px" role="img" aria-label="Not synced yet"><title>Not synced yet</title><path d="M21 12a9 9 0 0 0-15.5-6.2L3 8"/><path d="M3 3v5h5"/><path d="M3 12a9 9 0 0 0 15.5 6.2L21 16"/><path d="M16 16h5v5"/></svg>';
let syncState = { open: new Map(), close: new Map() };
const unsynced = (x) => isLocalId(x.id) || syncState.open.has(x.id) || syncState.close.has(x.id);

// Shared by the live (online) list and the offline/fallback cache so both look the same.
function renderHistoryRows(rows) {
  if (!rows.length) return '<p class="cm-empty">No shifts found.</p>';
  return rows.map((x, i) => {
    const o = new Date(x.opened_at);
    const range = `${fmtTime(o)} - ${x.closed_at ? fmtTime(new Date(x.closed_at)) : 'Open'}`;
    // the list stays clean (date and time only); who opened and who closed is in the report you get by tapping a shift
    return `<button type="button" class="sh-item" data-i="${i}"><span class="sh-ico">${CLOCK}</span>
      <span class="sh-txt"><b>${esc(fmtDay(o))}${unsynced(x) ? SYNC_ICON : ''}</b><small>${esc(range)}</small></span></button>`;
  }).join('');
}

let historySeq = 0;
let detailSeq = 0;

// Newest 10 shifts saved on this device for this store (names included)
const localHistory = (shopId) => IDB.getShiftHistory(shopId).catch(() => []);

async function openHistory() {
  openSub('screen-shift-history');
  const box = $('sh-list');
  const seq = ++historySeq;
  const shopId = Auth.currentShop?.id;

  // 1) instant: the copy kept on this device
  syncState = await SyncEngine.shiftSyncState();
  const saved = await localHistory(shopId);
  historyRows = saved;
  box.innerHTML = saved.length ? renderHistoryRows(saved) : '<p class="cm-empty"><span class="qs-spin"></span> Loading...</p>';

  if (!Net.up() || !supabase) {
    box.innerHTML = saved.length
      ? renderHistoryRows(saved) + '<p class="cm-empty">Offline: showing the last 10 shifts saved on this device.</p>'
      : '<p class="cm-empty">No shifts saved on this device yet. Connect to the internet to see shift history.</p>';
    return;
  }

  // 2) then the server's list
  try {
    const { data, error } = await withTimeout(supabase.from('shifts').select('*').eq('shop_id', shopId)
      .order('opened_at', { ascending: false }).limit(50), 9000, 'shift list');
    if (error) throw error;
    if (seq !== historySeq) return;
    // shifts opened / closed offline that the server has not received yet stay visible on top
    const serverIds = new Set((data || []).map((x) => x.id));
    const waiting = saved.filter((x) => isLocalId(x.id) && !serverIds.has(x.id));
    let rows = [...waiting, ...(data || [])];
    rows = await fillNames(rows, { network: false });          // names known on this device show at once
    historyRows = rows;
    box.innerHTML = renderHistoryRows(rows);
    // names still unknown are looked up (one small request), then the list and the device copy are updated
    const better = await fillNames(rows, { network: true });
    if (seq !== historySeq) return;
    historyRows = better;
    if (better.some((x, i) => x.opened_by_name !== rows[i].opened_by_name || x.closed_by_name !== rows[i].closed_by_name)) {
      box.innerHTML = renderHistoryRows(better);
    }
    IDB.replaceShiftHistory(shopId, better.filter((x) => !isLocalId(x.id))).catch(() => {});
  } catch (err) {
    if (seq !== historySeq) return;
    box.innerHTML = saved.length
      ? renderHistoryRows(saved) + `<p class="cm-empty">Could not reach the server. Showing the last 10 shifts saved on this device.</p>`
      : `<p class="cm-empty">Shift history is not available: ${esc(err.message || err)}</p>`;
  }
}

// A shift (or a shift close) that is still only on this device: say so, say why when the server refused it, and offer the way out
async function paintSyncNotice(x) {
  const body = $('sd-body');
  if (!body) return;
  body.querySelector('.sd-sync')?.remove();
  syncState = await SyncEngine.shiftSyncState();
  if (!unsynced(x)) return;
  const local = isLocalId(x.id);
  const item = syncState.open.get(x.id) || syncState.close.get(x.id) || null;
  let waiting = 0;
  try { waiting = (await IDB.getPendingOrders()).filter((o) => o.shift_id === x.id).length; } catch (e) { /* ignore */ }
  const canRemove = local && waiting === 0 && (!item || !!item.last_error);
  body.insertAdjacentHTML('afterbegin', `<div class="cm-card sd-sync" style="border-left:4px solid #f59e0b;">
    <h4>${SYNC_ICON.replace('margin-left:6px', 'margin-right:6px')}Not synced yet</h4>
    <p style="margin:6px 0;font-size:.9rem;">${local ? 'This shift is saved on this phone but has not reached the server yet.' : 'This shift was closed on this phone, but the closing has not reached the server yet.'}
      ${item?.last_error ? `<br><b>The server said:</b> ${esc(item.last_error)}` : (Net.up() ? '' : '<br>It will be sent automatically when the phone is online.')}
      ${waiting ? `<br>${waiting} sale${waiting === 1 ? '' : 's'} made in this shift ${waiting === 1 ? 'is' : 'are'} waiting for it.` : ''}</p>
    <div style="display:flex;gap:8px;flex-wrap:wrap;">
      <button type="button" class="btn-primary-blue" id="btn-sd-syncnow" style="padding:0 16px;height:40px;">Sync now</button>
      ${canRemove ? '<button type="button" id="btn-sd-remove" style="padding:8px 14px;background:none;border:1px solid #ef4444;color:#ef4444;border-radius:8px;">Remove from this phone</button>' : ''}
    </div></div>`);
  $('btn-sd-syncnow')?.addEventListener('click', async (e) => {
    const b = e.currentTarget; b.disabled = true; b.textContent = 'Syncing...';
    try { await SyncEngine.syncPendingData(); } catch (err) { /* the notice below shows what happened */ }
    syncState = await SyncEngine.shiftSyncState();
    const after = (await localHistory(Auth.currentShop?.id)).find((r) => r.id === x.id);
    if (!after) { UI.toast('Synced'); openHistory(); return; }
    paintSyncNotice(x);
  });
  $('btn-sd-remove')?.addEventListener('click', async () => {
    if (!(await UI.confirm('Remove this shift from this phone? It never reached the server, so it will not appear in Back Office.', { title: 'Remove shift', okLabel: 'Remove' }))) return;
    await Shift.dropLocalShift(x.id);
    UI.toast('Shift removed from this phone');
    openHistory();
  });
}

async function openShiftDetail(x) {
  openSub('screen-shift-detail');
  detailRep = null;
  const body = $('sd-body');
  const seq = ++detailSeq;
  body.innerHTML = '<p class="cm-empty"><span class="qs-spin"></span> Loading...</p>';
  try {
    detailRep = await compute(x, { network: false });          // instant, from the device
    render(detailRep, 'sd-body');
    paintSyncNotice(x);
    if (Net.up()) {
      const fresh = await compute(x);
      if (seq !== detailSeq) return;
      detailRep = fresh;
      render(fresh, 'sd-body');
      paintSyncNotice(x);
    }
  } catch (err) {
    if (seq === detailSeq) body.innerHTML = `<p class="cm-empty">${esc(err.message || err)}</p>`;
  }
}

// ---------------------------------------------------------------------------
// Printable shift report
// ---------------------------------------------------------------------------
function printReport(rep) {
  if (!rep) return UI.alert('Nothing to print: no shift is open.');
  const w = String(Prefs.get().paperWidth) === '80' ? 80 : 58;
  const r = (a, b, bold) => `<tr style="${bold ? 'font-weight:800;' : ''}"><td>${esc(a)}</td><td style="text-align:right;">${esc(b)}</td></tr>`;
  const pay = (o) => Object.keys(o).filter((k) => o[k]).map((k) => r(methodLabel(k), money(o[k]))).join('') || r('None', '-');
  const s = rep.shift;
  const html = `<!doctype html><html><head><meta charset="utf-8"><title>Shift report</title>
  <style>@page{size:${w}mm auto;margin:2mm}body{font-family:monospace;font-size:${w === 80 ? 13 : 11}px;width:${w - 6}mm;margin:0 auto;color:#000}
  h3{text-align:center;margin:4px 0}h4{margin:10px 0 3px;border-bottom:1px dashed #000}table{width:100%;border-collapse:collapse}td{padding:1px 0}.c{text-align:center}</style></head><body>
  <h3>${esc(Auth.currentShop?.name || 'Shift report')}</h3><div class="c">SHIFT REPORT</div>
  <table>${r('Shift number', rep.number)}${r('Opened by', s.opened_by_name || '-')}${r('Opened', fmtDateTime(s.opened_at))}${s.closed_at ? r('Closed by', s.closed_by_name || s.closed_by_user || '-') + r('Closed', fmtDateTime(s.closed_at)) : ''}${r('Printed', fmtDateTime(new Date().toISOString()))}</table>
  <h4>Cash drawer</h4><table>${r('Starting cash', money(rep.start))}${r('Cash sale', money(rep.cashSale))}${r('Advance payment', money(rep.advance))}${r('Cash credit settlements', money(rep.creditSettle))}${r('Cash refund', money(rep.cashRefund))}${r('Paid in', money(rep.paidIn))}${r('Paid out', money(rep.paidOut))}${r('Expected cash', money(rep.expected), true)}${rep.actual != null ? r('Actual cash', money(rep.actual)) + r('Difference', money(rep.actual - rep.expected), true) : ''}</table>
  <h4>Sales summary</h4><table>${r('Gross sales', money(rep.gross), true)}${r('Refunds', money(rep.refunds))}${r('Discounts', money(rep.discounts))}${r('Credit note', money(rep.creditNote))}${r('Net sales', money(rep.net), true)}${r('Total tendered', money(rep.tendered), true)}</table>
  <h4>Payment type wise sale</h4><table>${pay(rep.bySale)}</table>
  <h4>Payment types wise refunds</h4><table>${pay(rep.byRefund)}</table>
  </body></html>`;
  printHtmlDoc(html);
}

// ---------------------------------------------------------------------------
export const CashMgmt = {
  refresh: (force) => refresh(force === true),
  init() {
    $('btn-cm-shift-end')?.addEventListener('click', openShiftEnd);
    $('btn-cm-drawer')?.addEventListener('click', () => {
      if (!Shift.state.shift) return UI.alert('Start a shift before recording cash movements.');
      $('dt-available').textContent = `${Currency.code} ${money(report ? report.expected : 0)}`;
      openSub('screen-drawer-txn');
    });
    $('btn-cm-history')?.addEventListener('click', openHistory);
    $('link-view-drawer-report')?.addEventListener('click', (e) => { e.preventDefault(); openDrawerReport(); });
    $('btn-cdr-print')?.addEventListener('click', printDrawerReport);
    $('btn-cdr-back')?.addEventListener('click', () => openSub('screen-drawer-txn'));
    $('btn-cm-print')?.addEventListener('click', () => printReport(report));
    $('se-actual')?.addEventListener('input', updateDiff);
    $('btn-se-run')?.addEventListener('click', runShiftEnd);
    $('btn-pay-in')?.addEventListener('click', () => saveAction('in'));
    $('btn-pay-out')?.addEventListener('click', () => saveAction('out'));
    $('sh-list')?.addEventListener('click', (e) => {
      const it = e.target.closest('.sh-item');
      if (it && historyRows[Number(it.dataset.i)]) openShiftDetail(historyRows[Number(it.dataset.i)]);
    });
    $('btn-sd-print')?.addEventListener('click', () => printReport(detailRep));
    $('btn-sd-back')?.addEventListener('click', () => openSub('screen-shift-history'));
    document.querySelectorAll('.btn-cm-sub-back:not(#btn-sd-back)').forEach((b) => b.addEventListener('click', closeSubs));
    window.addEventListener('popstate', closeSubs);   // device back button leaves these screens too
  },
};
