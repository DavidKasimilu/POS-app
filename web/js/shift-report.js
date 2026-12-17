// Shared helpers for shifts (used by shift.js and cash-mgmt.js):
//  - withTimeout: a slow connection must never freeze a screen
//  - who opened / closed a shift (names are remembered on the device, so they show offline too)
//  - the shift number (looked up once, then remembered)
//  - sales made on this device that have not reached the server yet, and the cash-drawer maths
import { supabase, Auth } from './auth.js';
import { IDB } from './idb.js';
import { StaffCache } from './staff-cache.js';
import { Net } from './net.js';

export const LOCAL_ID_PREFIX = 'local-';
export const isLocalId = (id) => typeof id === 'string' && id.startsWith(LOCAL_ID_PREFIX);

// Rejects after `ms` instead of waiting for the network forever (callers fall back to what is on the device).
export const withTimeout = (promise, ms, label = 'request') => new Promise((resolve, reject) => {
  const timer = setTimeout(() => reject(new Error(`${label} timed out`)), ms);
  Promise.resolve(promise).then((v) => { clearTimeout(timer); resolve(v); }, (e) => { clearTimeout(timer); reject(e); });
});

const r2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
const num = (n) => Number(n) || 0;

// ---------------------------------------------------------------------------
// People: "opened by" / "closed by"
// ---------------------------------------------------------------------------
const NAMES_KEY = 'qs_pos_person_names';
const NAMES_MAX = 80;
let nameMemo = null;

function names() {
  if (!nameMemo) {
    try { nameMemo = JSON.parse(localStorage.getItem(NAMES_KEY) || '{}') || {}; } catch (e) { nameMemo = {}; }
  }
  return nameMemo;
}

function rememberNames(pairs) {
  const map = names();
  let changed = false;
  pairs.forEach(([id, name]) => { if (id && name && map[id] !== name) { map[id] = name; changed = true; } });
  if (!changed) return;
  const keys = Object.keys(map);
  if (keys.length > NAMES_MAX) keys.slice(0, keys.length - NAMES_MAX).forEach((k) => delete map[k]);
  try { localStorage.setItem(NAMES_KEY, JSON.stringify(map)); } catch (e) { /* storage full: names just are not remembered */ }
}

export function nameFor(id) {
  if (!id) return '';
  if (id === Auth.currentUser?.id) {
    const mine = Auth.currentProfile?.full_name || Auth.currentUser?.email || '';
    if (mine) return mine;
  }
  return names()[id] || StaffCache.nameFor(id) || '';
}

// Returns copies of the shifts with opened_by_name / closed_by_name filled in. Names already on the shift win;
// the rest come from this device (current user, staff list, remembered names) and, when `network` is true and
// something is still unknown, from one small online lookup that gives up after 4 seconds.
export async function fillNames(list, { network = false } = {}) {
  const rows = (list || []).map((s) => ({ ...s }));
  // The database keeps the person who started a shift as staff_id. A shift closed before "close by someone else" existed
  // was always closed by the person who started it, so that is who closed it.
  rows.forEach((s) => {
    if (!s.opened_by && s.staff_id) s.opened_by = s.staff_id;
    if (s.closed_at && !s.closed_by && !s.closed_by_name && !s.closed_by_user && s.opened_by) s.closed_by = s.opened_by;
  });
  const learn = [];
  rows.forEach((s) => {
    if (s.opened_by && s.opened_by_name) learn.push([s.opened_by, s.opened_by_name]);
    if (s.closed_by && (s.closed_by_name || s.closed_by_user)) learn.push([s.closed_by, s.closed_by_name || s.closed_by_user]);
  });
  rememberNames(learn);

  const apply = () => rows.forEach((s) => {
    if (!s.opened_by_name && s.opened_by) s.opened_by_name = nameFor(s.opened_by);
    if (!s.closed_by_name) s.closed_by_name = s.closed_by_user || (s.closed_by ? nameFor(s.closed_by) : '') || s.closed_by_name;
  });
  apply();

  if (network && Net.up() && supabase) {
    const missing = new Set();
    rows.forEach((s) => {
      if (s.opened_by && !s.opened_by_name) missing.add(s.opened_by);
      if (s.closed_at && s.closed_by && !s.closed_by_name) missing.add(s.closed_by);
    });
    const ids = [...missing].filter((id) => !isLocalId(id)).slice(0, 40);
    if (ids.length) {
      try {
        const { data, error } = await withTimeout(supabase.from('profiles').select('id,full_name').in('id', ids), 2500, 'names');
        if (!error && data) {
          rememberNames(data.map((p) => [p.id, p.full_name]));
          apply();
        }
      } catch (e) { /* offline or slow: whatever is known is used */ }
    }
  }
  return rows;
}

// ---------------------------------------------------------------------------
// Shift number (looked up once, then remembered)
// ---------------------------------------------------------------------------
const NO_KEY = 'qs_pos_shift_numbers';
export function getShiftNumber(id) {
  try { return JSON.parse(localStorage.getItem(NO_KEY) || '{}')[id] ?? null; } catch (e) { return null; }
}
export function setShiftNumber(id, n) {
  if (!id || n == null) return;
  try {
    const map = JSON.parse(localStorage.getItem(NO_KEY) || '{}') || {};
    map[id] = n;
    const keys = Object.keys(map);
    if (keys.length > 40) keys.slice(0, keys.length - 40).forEach((k) => delete map[k]);
    localStorage.setItem(NO_KEY, JSON.stringify(map));
  } catch (e) { /* ignore */ }
}

// ---------------------------------------------------------------------------
// Sales / refunds made on this device that the server has not received yet
// ---------------------------------------------------------------------------
export async function pendingForShift(shiftId) {
  if (!shiftId) return [];
  const [orders, refunds] = await Promise.all([
    IDB.getPendingOrders().catch(() => []),
    IDB.getPendingRefunds().catch(() => []),
  ]);
  return [...(orders || []), ...(refunds || [])].filter((o) => o.shift_id === shiftId);
}

const isVoid = (s) => /cancel|void/i.test(String(s || ''));
const isRefund = (s) => /refund|return/i.test(String(s || ''));

// ---------------------------------------------------------------------------
// The cash-drawer report numbers (same maths online and offline, so the screen never changes meaning)
// ---------------------------------------------------------------------------
function emptyRep(s) {
  const t = s.totals || {};
  return {
    start: num(s.opening_cash),
    cashSale: 0, cashRefund: 0, advance: 0, creditSettle: 0,
    paidIn: num(t.cash_in), paidOut: num(t.cash_out),
    gross: 0, refunds: 0, discounts: 0, creditNote: 0,
    tenderRaw: 0, bySale: {}, byRefund: {},
  };
}

// Figures built only from the shift's own totals (what get_shift_state last told us)
export function baseRep(s) {
  const t = s.totals || {};
  const rep = emptyRep(s);
  rep.gross = num(t.total_sales);
  rep.tenderRaw = num(t.cash_sales) + num(t.other_payments);
  rep.bySale = { cash: num(t.cash_sales) };
  if (num(t.other_payments)) rep.bySale.other = num(t.other_payments);
  return rep;
}

// Figures that will be filled from the orders of the shift
export const zeroRep = emptyRep;

// Adds orders (each with its payments) on top of a report. Used for the server's orders and for pending ones.
// A refund is stored as its own order with a POSITIVE total and a POSITIVE cash payment (money handed back).
// It must therefore be SUBTRACTED, never counted as a sale: it only feeds `refunds` / `byRefund`, which reduce
// net sales and the cash expected in the drawer. (Before, it was also added to gross sales and cash sales, so the two
// cancelled out and a refund changed nothing.)
export function addOrders(rep, orders) {
  (orders || []).forEach((o) => {
    if (isVoid(o.order_status)) return;
    const total = num(o.total);
    if (isRefund(o.order_status)) {
      rep.refunds += total;
      (o.payments || []).forEach((p) => {
        const m = p.payment_method || 'cash';
        rep.byRefund[m] = (rep.byRefund[m] || 0) + num(p.amount);
      });
      return;
    }
    const disc = num(o.discount_amount);
    rep.discounts += disc;
    rep.gross += total + disc;
    (o.payments || []).forEach((p) => {
      const m = p.payment_method || 'cash';
      const a = num(p.amount);
      rep.bySale[m] = (rep.bySale[m] || 0) + a;
      rep.tenderRaw += a;
    });
  });
  return rep;
}

export function finalizeRep(rep, s) {
  rep.cashSale = num(rep.bySale.cash);
  rep.cashRefund = num(rep.byRefund.cash);
  rep.tendered = rep.tenderRaw - rep.refunds;
  rep.net = rep.gross - rep.refunds - rep.discounts - rep.creditNote;
  rep.expected = r2(rep.start + rep.cashSale + rep.advance + rep.creditSettle - rep.cashRefund + rep.paidIn - rep.paidOut);
  if (s && s.closed_at && s.actual_cash != null) rep.actual = Number(s.actual_cash); else delete rep.actual;
  return rep;
}

// Shift totals = what the server last said + sales waiting on this device. Used by the Shift popup and when a
// shift is closed offline, so a shift opened offline shows its real sales instead of zeros.
export async function totalsWithPending(s) {
  const base = s.totals || {};
  const t = { ...base };
  if (s._merged) return t;                         // already includes this device's pending sales
  const pending = await pendingForShift(s.id);
  let sales = 0;
  let cashAdded = 0;
  let cashRefunded = 0;
  pending.forEach((o) => {
    if (isVoid(o.order_status)) return;
    if (isRefund(o.order_status)) {
      // money handed back: lowers total sales and the cash expected in the drawer
      t.total_sales = num(t.total_sales) - num(o.total);
      (o.payments || []).forEach((p) => { if ((p.payment_method || 'cash') === 'cash') cashRefunded += num(p.amount); });
      return;
    }
    sales += 1;
    t.total_sales = num(t.total_sales) + num(o.total);
    (o.payments || []).forEach((p) => {
      const a = num(p.amount);
      const m = p.payment_method || 'cash';
      if (m === 'cash') { t.cash_sales = num(t.cash_sales) + a; cashAdded += a; }
      else if (m === 'credit') t.credit_sales = num(t.credit_sales) + a;
      else t.other_payments = num(t.other_payments) + a;
    });
  });
  t.orders_count = num(t.orders_count) + sales;
  const baseExpected = base.expected_cash != null ? num(base.expected_cash) : num(s.opening_cash);
  t.expected_cash = r2(baseExpected + cashAdded - cashRefunded);
  return t;
}
