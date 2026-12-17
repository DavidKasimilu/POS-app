// Shift management for the mobile POS.
// One shift per SHOP (shared by every staff member and device). The database decides whether a sale
// may be saved; this module makes the rules visible: start-shift prompt, shift screen, closing, polling.
import { supabase, Auth } from './auth.js';
import { SyncEngine } from './sync.js';
import { IDB } from './idb.js';
import { UI } from './ui.js';
import { Net } from './net.js';
import { isLocalId, LOCAL_ID_PREFIX, withTimeout, fillNames, totalsWithPending } from './shift-report.js';
import { Terminal } from './terminal.js';

const CACHE_KEY = 'qs_pos_shift_cache';
const POLL_MS = 45000;
// A shift opened while offline gets a temporary id (LOCAL_ID_PREFIX) until the server assigns the real one.
// A request that hangs on a bad connection is treated like being offline: the action is saved on the device instead.
const isNetworkError = (err) => /failed to fetch|network|load failed|err_internet|err_network|timed out|timeout/i.test(String(err?.message || err || ''));

const esc = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const money = (n) => (Number(n) || 0).toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const when = (iso) => (iso ? new Date(iso).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' }) : '-');
const currency = () => Auth.currentShop?.currency || 'KES';
const isBusinessError = (err) => /^(P0001|42501|22|23)/.test(String(err?.code || ''));
const isMissingFunction = (err) =>
  /PGRST202|42883/.test(String(err?.code || '')) || /could not find the function|does not exist/i.test(String(err?.message || ''));

// ---------------------------------------------------------------------------
// A tiny reusable popup (also used for the "admin: use your password" message)
// ---------------------------------------------------------------------------
export function showNotice({ title, message, actions }) {
  document.getElementById('qs-notice')?.remove();
  const buttons = (actions && actions.length ? actions : [{ label: 'OK', primary: true }]);
  const wrap = document.createElement('div');
  wrap.id = 'qs-notice';
  wrap.className = 'qs-dialog-backdrop';
  wrap.innerHTML = `
    <div class="qs-dialog" role="alertdialog" aria-modal="true">
      <h3 class="qs-dialog-title">${esc(title)}</h3>
      <p class="qs-dialog-msg">${esc(message)}</p>
      <div class="qs-dialog-actions"></div>
    </div>`;
  const row = wrap.querySelector('.qs-dialog-actions');
  buttons.forEach((b) => {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.textContent = b.label;
    btn.className = `qs-dialog-btn${b.primary ? ' primary' : ''}`;
    btn.onclick = () => { wrap.remove(); if (b.onClick) b.onClick(); };
    row.appendChild(btn);
  });
  document.body.appendChild(wrap);
}

export const Shift = {
  state: { loaded: false, required: false, shift: null, unavailable: false },
  active: false,
  mounted: false,
  timer: null,
  closingLocally: false,

  // ------------------------------------------------------------------ rules
  allowsSales() {
    if (!this.state.loaded) return false;                 // unknown: do not sell
    if (this.state.unavailable) return true;              // server has no shift feature yet: do not brick the POS
    return !this.state.required || !!this.state.shift;
  },

  // Who may start a shift: admins/owners, roles holding the 'pos.shift' right (or '*'), and - for roles that
  // have no POS rights saved yet - everybody except plain staff (the previous behaviour).
  canStart() {
    const tier = String(Auth.currentProfile?.role || '').toLowerCase();
    if (['admin', 'owner'].includes(tier)) return true;
    const rights = Auth.currentProfile?.access_role?.rights;
    if (Array.isArray(rights) && (rights.includes('*') || rights.some((k) => String(k).startsWith('pos.')))) {
      return rights.includes('*') || rights.includes('pos.shift');
    }
    return tier !== 'staff';
  },

  // May this person close a shift that somebody else started?  Administrators and owners always; a role only when
  // "Close a shift started by someone else" is ticked for it in Back Office (a person with no saved role rights: managers).
  // The server applies the same rule, so this only decides whether the button is offered.
  canCloseOthers() {
    const tier = String(Auth.currentProfile?.role || '').toLowerCase();
    if (['admin', 'owner'].includes(tier)) return true;
    const rights = Auth.currentProfile?.access_role?.rights;
    if (Array.isArray(rights)) return rights.includes('*') || rights.includes('can_close_others_shift');
    return tier === 'manager';
  },

  canCloseCurrent() {
    const s = this.state.shift;
    if (!s) return false;
    return (!!s.opened_by && s.opened_by === Auth.currentUser?.id) || this.canCloseOthers();
  },

  // ------------------------------------------------------------------ lifecycle
  async start() {
    this.active = true;
    this.mount();
    // Show the last known shift at once (no waiting for the network), then confirm it in the background.
    const shopId = Auth.currentShop?.id;
    const cached = shopId ? this.readCache(shopId) : null;
    if (cached && !this.state.loaded) this.apply({ loaded: true, required: !!cached.required, shift: cached.shift || null, unavailable: false });
    this.refresh().catch(() => {});
    clearInterval(this.timer);
    this.timer = setInterval(() => { if (Net.up() && document.visibilityState !== 'hidden') this.refresh(); }, POLL_MS);
  },

  stop() {
    this.active = false;
    clearInterval(this.timer);
    window.__qsSalesBlocked = false;
    document.body.classList.remove('shift-locked');
    document.getElementById('qs-shift-empty')?.style.setProperty('display', 'none');
    document.getElementById('pos-items-container')?.classList.remove('shift-hidden');
  },

  readCache(shopId) {
    try {
      const c = JSON.parse(localStorage.getItem(CACHE_KEY) || 'null');
      return c && c.shopId === shopId ? c : null;
    } catch (e) { return null; }
  },

  apply(next) {
    const prevShiftId = this.state.shift?.id || null;
    this.state = next;
    window.__qsSalesBlocked = !this.allowsSales();

    const shopId = Auth.currentShop?.id;
    if (shopId && next.loaded && !next.unavailable) {
      try { localStorage.setItem(CACHE_KEY, JSON.stringify({ shopId, required: next.required, shift: next.shift, at: Date.now() })); } catch (e) { /* ignore */ }
    }

    // someone closed the shift on another device
    if (prevShiftId && !next.shift && next.required && !this.closingLocally && this.active) {
      showNotice({ title: 'Shift closed', message: 'The shift for this store was closed. Start a new shift to continue selling.' });
    }
    this.render();
  },

  // True while an offline shift open/close for this shop is still waiting to reach the server. While that is
  // the case the server's own view is stale by definition (it does not know about it yet), so a normal refresh
  // must not let it overwrite what we already know locally - it would look like the shift vanished or reopened.
  async _hasPendingShiftOp(shopId) {
    try {
      const outbox = await IDB.getOutbox();
      return outbox.some((item) => (item.type === 'OPEN_SHIFT' || item.type === 'CLOSE_SHIFT')
        && (!item.payload?.shop_id || item.payload.shop_id === shopId));
    } catch (e) { return false; }
  },

  // Several screens ask for a refresh at the same moment (poll, cash tab, popup...): they share ONE request.
  refresh() {
    if (!this._inflight) this._inflight = this._refresh().finally(() => { this._inflight = null; });
    return this._inflight;
  },

  freshWithin(ms) { return !!this.lastRefreshAt && Date.now() - this.lastRefreshAt < ms; },

  async _refresh() {
    const shopId = Auth.currentShop?.id;
    if (!shopId) return;

    const pendingShiftOp = await this._hasPendingShiftOp(shopId);

    if (Net.up() && !pendingShiftOp) {
      try {
        const { data, error } = await withTimeout(supabase.rpc('get_shift_state', { p_shop_id: shopId }), 5000, 'shift check');
        if (error) throw error;
        this.lastRefreshAt = Date.now();
        this.apply({ loaded: true, required: !!data.required, shift: data.shift || null, unavailable: false });
        // keep the on-device "last 10 shifts" list holding the shift that is running now (once per shift)
        if (data.shift && data.shift.id !== this._historyCachedId) {
          this._historyCachedId = data.shift.id;
          this._cacheShiftHistoryEntry(data.shift);
        }
        return;
      } catch (err) {
        if (isMissingFunction(err)) {
          this.apply({ loaded: true, required: false, shift: null, unavailable: true });
          return;
        }
        console.warn('[Shift] could not reach the server, using the last known state:', err.message);
      }
    }

    const cached = this.readCache(shopId);
    if (cached) this.apply({ loaded: true, required: !!cached.required, shift: cached.shift || null, unavailable: false });
    else this.apply({ loaded: false, required: true, shift: null, unavailable: false });
  },

  // ------------------------------------------------------------------ actions
  async startShift(openingCash, notes) {
    const shopId = Auth.currentShop?.id;
    // Never start a shift (online or offline) without a shop id the server has already confirmed for
    // this person - see Auth.restoreCachedSession(). A shift queued without one can never sync.
    if (!shopId) throw new Error('Connect to the internet once to confirm your store before starting a shift.');
    // No recent answer from the server (offline, or wifi without internet): open on the device AT ONCE.
    // Nothing waits on a connection that is not there; the shift is told to the server later (outbox).
    if (!Net.confirmed()) return this._startShiftOffline(shopId, openingCash, notes);
    try {
      const { data, error } = await withTimeout(SyncEngine.rpcAs('open_shift', Auth.currentUser?.id, {
        p_shop_id: shopId,
        p_opening_cash: openingCash,
        p_notes: notes || null,
        p_device: Terminal.shiftLabel(),
      }), 4000, 'open shift');
      if (error) {
        if (isNetworkError(error)) return this._startShiftOffline(shopId, openingCash, notes);
        throw new Error(error.message);
      }
      this.lastRefreshAt = Date.now();
      this.apply({ loaded: true, required: true, shift: data.shift, unavailable: false });
      this._historyCachedId = data.shift?.id || null;
      this._cacheShiftHistoryEntry(data.shift);
      return { ...data, offline: false };
    } catch (err) {
      if (!Net.up() || isNetworkError(err)) return this._startShiftOffline(shopId, openingCash, notes);
      throw err;
    }
  },

  // Opens the shift on this device only, and queues it to be told to the server once back online. Sales can
  // proceed immediately (allowsSales() only needs state.shift to be truthy) - nothing waits on connectivity.
  async _startShiftOffline(shopId, openingCash, notes) {
    const now = new Date().toISOString();
    const openedCash = Number(openingCash) || 0;
    const localShift = {
      id: `${LOCAL_ID_PREFIX}${crypto.randomUUID()}`,
      shop_id: shopId,
      opened_at: now,
      opened_by: Auth.currentUser?.id || null,
      opened_by_name: Auth.currentProfile?.full_name || Auth.currentUser?.email || 'You',
      opening_cash: openedCash,
      notes: notes || null,
      closed_at: null,
      totals: {
        orders_count: 0, total_sales: 0, cash_sales: 0, other_payments: 0,
        credit_sales: 0, cash_in: 0, cash_out: 0, expected_cash: openedCash,
      },
      _offline: true,
    };

    await IDB.queueOutbox('OPEN_SHIFT', {
      shop_id: shopId,
      localId: localShift.id,
      by: Auth.currentUser?.id || null,
      by_name: Auth.currentProfile?.full_name || Auth.currentUser?.email || null,
      opening_cash: openedCash,
      notes: notes || null,
      device: Terminal.shiftLabel(),
      opened_at: now,
    });

    this.apply({ loaded: true, required: true, shift: localShift, unavailable: false });
    this._cacheShiftHistoryEntry(localShift);
    return { shift: localShift, created: true, offline: true };
  },

  async closeShift(countedCash, notes) {
    let s = this.state.shift;
    if (!s) throw new Error('There is no open shift.');

    if (Net.confirmed()) {
      // push every pending sale first so the shift totals are complete, and let an offline-opened shift
      // resolve to its real server id before we try to close it (a loader shows only if this takes a moment)
      await UI.busy(async () => {
        try { await withTimeout(SyncEngine.syncPendingData(), 15000, 'sync'); } catch (e) { /* offline or sync error: handled below */ }
        this.lastRefreshAt = 0;
        await this.refresh();
      }, 'Syncing sales...');
      s = this.state.shift || s;
    }

    const pending = await IDB.getPendingOrders();
    if (pending.length && !await UI.confirm(`${pending.length} sale(s) on this device have not synced yet.\nThey will still be counted once they sync. Close the shift anyway?`)) {
      return null;
    }

    // still offline, or the open from earlier could not be resolved to a real id yet: close locally instead
    if (!Net.up() || isLocalId(s.id)) {
      return this._closeShiftOffline(s, countedCash, notes);
    }

    this.closingLocally = true;
    try {
      const { data, error } = await UI.busy(() => withTimeout(SyncEngine.rpcAs('close_shift', Auth.currentUser?.id, {
        p_shift_id: s.id, p_actual_cash: countedCash, p_notes: notes || null,
      }), 8000, 'close shift'), 'Closing shift...');
      if (error) {
        if (isNetworkError(error)) return this._closeShiftOffline(s, countedCash, notes);
        if (countedCash === null && /null|not-null|actual|cash|required|numeric|invalid|negative|0 or more|greater|enter/i.test(String(error.message))) {
          throw new Error('The server still requires a cash count (server said: "' + error.message + '"). close_shift in Supabase must be updated to accept an empty count.');
        }
        throw new Error(error.message);
      }
      this.lastRefreshAt = 0;
      await this.refresh();
      this._cacheShiftHistoryEntry(data.shift);
      return data.shift;
    } catch (err) {
      // the connection dropped (or hung) while closing: save the close on this device and finish it later
      if (isNetworkError(err)) { this.closingLocally = false; return this._closeShiftOffline(s, countedCash, notes); }
      throw err;
    } finally {
      this.closingLocally = false;
    }
  },

  // Closes the shift on this device only, and queues it to be told to the server once back online. Expected
  // cash and totals are the last values we knew locally (the usual "offline" snapshot already used elsewhere
  // in Cash management); the server recomputes the real numbers once the close syncs.
  async _closeShiftOffline(s, countedCash, notes) {
    const now = new Date().toISOString();
    // the shift's figures include the sales saved on this device, so the closing message and the shift list are right
    const totals = await totalsWithPending(s);
    const expected = Number(totals.expected_cash) || 0;
    const closedShift = {
      ...s,
      totals,
      _merged: true,
      closed_at: now,
      closed_by: Auth.currentUser?.id || null,
      closed_by_name: Auth.currentProfile?.full_name || Auth.currentUser?.email || 'You',
      actual_cash: countedCash,
      notes: notes || s.notes || null,
      expected_cash: expected,
      cash_variance: countedCash == null ? null : Number((countedCash - expected).toFixed(2)),
      _offline: true,
    };

    await IDB.queueOutbox('CLOSE_SHIFT', {
      shop_id: Auth.currentShop?.id || s.shop_id || null,
      shift_id: s.id,
      by: Auth.currentUser?.id || null,
      by_name: Auth.currentProfile?.full_name || Auth.currentUser?.email || null,
      actual_cash: countedCash,
      notes: notes || null,
      closed_at: now,
    });

    this.closingLocally = true;
    try {
      this.apply({ loaded: true, required: true, shift: null, unavailable: false });
    } finally {
      this.closingLocally = false;
    }

    // last, and never awaited here: a local bookkeeping cache must never hold up closing the shift
    this._cacheShiftHistoryEntry(closedShift);
    return closedShift;
  },

  // Keeps the newest 10 shifts of this store on the device so Shift history works offline. One small transaction,
  // best-effort and never awaited on the sale / shift critical path. `removeId` = temporary id of an offline shift
  // that just got its real one (so it is not listed twice). Names are saved with the shift.
  async _cacheShiftHistoryEntry(shift, removeId = null) {
    if (!shift || !shift.id) return;
    try {
      const [named] = await fillNames([shift], { network: false });
      await IDB.upsertShiftHistory({ ...named, shop_id: named.shop_id || Auth.currentShop?.id || null }, removeId);
    } catch (e) { /* best-effort local cache only */ }
  },

  // Removes a shift that only exists on this device (the server never accepted it) together with its waiting queue entries.
  // Only allowed while no sale is still waiting for it (the caller checks), because those sales could not be sent any more.
  async dropLocalShift(id) {
    if (!isLocalId(id)) return;
    for (const it of await IDB.getOutbox()) {
      if ((it.type === 'OPEN_SHIFT' && it.payload?.localId === id) || (it.type === 'CLOSE_SHIFT' && it.payload?.shift_id === id)) await IDB.removeOutboxItem(it.id);
    }
    await IDB.removeShiftHistoryEntry(id);
    if (this.state.shift?.id === id) {
      this.closingLocally = true;
      try { this.apply({ loaded: true, required: true, shift: null, unavailable: false }); } finally { this.closingLocally = false; }
    }
  },

  // ------------------------------------------------------------------ UI
  // Start flow: "Open Shift" (amount) -> "Start Shift" (are you sure?) -> shift opens.
  async beginStart() {
    if (!this.canStart()) return;
    const raw = await UI.prompt('Enter shift opening amount', {
      title: 'Open Shift', value: '0.00', okLabel: 'Open shift',
      validate: (v) => { const n = parseFloat(v === '' ? '0' : v); return Number.isNaN(n) || n < 0 ? 'Enter 0 or more.' : ''; },
    });
    if (raw === null) return;
    const cash = parseFloat(raw === '' ? '0' : raw);
    const ok = await UI.confirm(`Are you sure want to start shift ?\n\nStarting cash amount : ${money(cash)}`, {
      title: 'Start Shift', okLabel: 'Start',
    });
    if (!ok) return;
    try {
      const res = await UI.busy(() => this.startShift(cash, null), 'Opening shift...');
      if (res.offline) {
        // a quick message, not a dialog the cashier has to dismiss before selling
        UI.toast('Shift opened on this device. It will sync when you are back online.');
      } else if (!res.created) {
        showNotice({ title: 'Shift already running', message: 'A shift was already started for this store. You have joined it.' });
      }
    } catch (err) {
      UI.alert(err.message);
    }
  },

  mount() {
    if (this.mounted) return;
    this.mounted = true;

    // 1) empty state shown in place of the products while no shift is open
    const empty = document.createElement('div');
    empty.id = 'qs-shift-empty';
    empty.className = 'shift-empty';
    empty.style.display = 'none';
    empty.innerHTML = `
      <svg viewBox="0 0 24 24" width="64" height="64" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"><circle cx="12" cy="12" r="9.5"/><path d="M12 6.5V12l3.5 3.5"/></svg>
      <p class="shift-empty-title"></p>
      <p class="shift-empty-sub"></p>
      <button type="button" class="btn-primary-blue shift-empty-btn">START SHIFT</button>`;
    empty.querySelector('.shift-empty-btn').onclick = () => this.beginStart();

    this.emptyEl = empty;

    // 2) menu entry: 3-dot menu (shift end lives in Cash management)
    const overflow = document.getElementById('overflow-popup');
    const lockItem = document.getElementById('opt-lock-terminal');
    if (overflow && lockItem && !document.getElementById('opt-shift')) {
      const item = document.createElement('button');
      item.type = 'button';
      item.className = 'overflow-menu-item';
      item.id = 'opt-shift';
      item.innerHTML = '<i data-lucide="clock" style="width:16px; height:16px;"></i><span>Shift</span>';
      item.onclick = (e) => { e.preventDefault(); overflow.classList.add('hidden'); this.openModal(); };
      overflow.insertBefore(item, lockItem);
      if (window.lucide) window.lucide.createIcons({ root: overflow });
    }

    window.addEventListener('qs:need-shift', () => this.render());
    window.addEventListener('online', () => this.active && this.refresh());
    document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible' && this.active) this.refresh(); });

    // A shift opened/closed offline just reached the server (see sync.js): adopt its real id and totals
    // right away instead of waiting for the next poll, and let the person know it is no longer just local.
    window.addEventListener('qs:shift-open-synced', (e) => {
      const { localId, shift } = e.detail || {};
      if (!shift) return;
      if (this.state.shift && this.state.shift.id === localId) {
        this.apply({ loaded: true, required: true, shift, unavailable: false });
      }
      this._cacheShiftHistoryEntry(shift, localId);
      if (this.active) UI.toast('An offline shift has now synced');
    });
    window.addEventListener('qs:shift-close-synced', (e) => {
      const { shift, localId } = e.detail || {};
      if (!shift) return;
      this._cacheShiftHistoryEntry(shift, localId);
      if (this.active) UI.toast('An offline shift close has now synced');
    });

    // sync.js fetched the newest shifts of the store (rarely, in the background): add the names and keep 10 on the device
    window.addEventListener('qs:shift-history-fetched', async (e) => {
      const { shopId, rows } = e.detail || {};
      if (!shopId || !Array.isArray(rows)) return;
      try {
        const named = await fillNames(rows.slice(0, 10), { network: true });
        await IDB.replaceShiftHistory(shopId, named);
      } catch (err) { /* best-effort */ }
    });
  },

  render() {
    if (!this.mounted) return;
    const list = document.getElementById('pos-items-container');
    const empty = this.emptyEl;
    const need = this.active && this.state.loaded && !this.state.unavailable && this.state.required && !this.state.shift;
    const unknown = this.active && !this.state.loaded;
    const locked = need || unknown;

    document.body.classList.toggle('shift-locked', locked);
    if (list) {
      list.classList.toggle('shift-hidden', locked);
      // keep the empty state right before the product list (the list moves on tablets)
      if (empty && list.parentNode && empty.nextSibling !== list) list.parentNode.insertBefore(empty, list);
    }
    if (empty) {
      empty.style.display = locked ? 'flex' : 'none';
      const title = empty.querySelector('.shift-empty-title');
      const sub = empty.querySelector('.shift-empty-sub');
      const btn = empty.querySelector('.shift-empty-btn');
      btn.style.display = 'none';
      sub.textContent = '';
      if (unknown) {
        title.textContent = 'Open shift to continue';
        sub.textContent = 'Connect to the internet to check the shift for this store.';
      } else if (this.canStart()) {
        title.textContent = 'Open shift to continue';
        btn.style.display = '';
        btn.disabled = false;
        if (!Net.up()) sub.textContent = 'You are offline. The shift will be saved on this device and synced once you are back online.';
      } else {
        title.textContent = 'No shift is open';
        sub.textContent = 'You do not have permission to start a shift. Ask a manager or administrator to start one.';
      }
    }
  },

  async openModal() {
    if (!this.canStart() && !this.canCloseCurrent()) {
      showNotice({ title: 'Not available', message: 'You do not have permission to open the shift screen.' });
      return;
    }
    // Open straight away with what is known; only wait for the network when nothing is known yet
    if (!this.state.loaded) await this.refresh();
    if (!this.state.shift) { UI.toast('No shift is open'); return; }

    const cur = esc(currency());
    const row = (label, value, strong) => `
      <div style="display:flex; justify-content:space-between; padding:7px 0; border-bottom:1px solid #f1f5f9; font-size:0.9rem;">
        <span style="color:#64748b;">${label}</span><span style="${strong ? 'font-weight:800; color:#0f172a;' : 'font-weight:600; color:#334155;'}">${value}</span>
      </div>`;

    document.getElementById('qs-shift-modal')?.remove();
    const wrap = document.createElement('div');
    wrap.id = 'qs-shift-modal';
    wrap.style.cssText = 'position:fixed; inset:0; z-index:9700; background:rgba(15,23,42,.55); display:flex; align-items:flex-end; justify-content:center;';
    wrap.innerHTML = `
      <div style="background:#fff; width:100%; max-width:520px; max-height:92vh; overflow-y:auto; border-radius:18px 18px 0 0; padding:20px 20px 28px;">
        <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:10px;">
          <h3 style="margin:0; font-size:1.15rem;">Current shift <span style="font-size:0.7rem; background:#dcfce7; color:#166534; padding:3px 8px; border-radius:99px; margin-left:6px; vertical-align:middle;">OPEN</span></h3>
          <button type="button" id="qs-shift-x" class="qs-dialog-btn primary">Close</button>
        </div>
        <div id="qs-shift-rows"></div>
        <div id="qs-shift-actions" style="margin-top:18px;"></div>
      </div>`;
    document.body.appendChild(wrap);
    wrap.querySelector('#qs-shift-x').onclick = () => wrap.remove();
    wrap.onclick = (e) => { if (e.target === wrap) wrap.remove(); };

    // the summary rows (sales on this device that are still waiting to sync are included, so an offline shift shows them)
    let expectedNow = 0;
    const paintRows = async () => {
      const s = this.state.shift;
      const box = wrap.querySelector('#qs-shift-rows');
      if (!s || !box) return;
      const [named] = await fillNames([s], { network: false });
      const t = await totalsWithPending(s);
      expectedNow = t.expected_cash;
      if (!wrap.isConnected) return;
      box.innerHTML = `
        ${row('Started', esc(when(s.opened_at)))}
        ${row('Started by', esc(named.opened_by_name || '-'))}
        ${row('Opening cash', `${money(s.opening_cash)} ${cur}`)}
        <div style="height:10px;"></div>
        ${row('Sales (orders)', esc(t.orders_count ?? 0))}
        ${row('Total sales', `${money(t.total_sales)} ${cur}`, true)}
        ${row('Cash payments', `${money(t.cash_sales)} ${cur}`)}
        ${row('Other payments', `${money(t.other_payments)} ${cur}`)}
        ${row('On credit (unpaid)', `${money(t.credit_sales)} ${cur}`)}
        ${row('Cash in / out', `${money(t.cash_in)} / ${money(t.cash_out)}`)}
        ${row('Expected cash in drawer', `${money(t.expected_cash)} ${cur}`, true)}`;
      const inp = wrap.querySelector('#qs-close-cash');
      if (inp) inp.placeholder = money(t.expected_cash);
    };
    await paintRows();
    // fresh numbers a moment later; the popup updates itself without touching what the person is typing
    if (Net.up() && !this.freshWithin(10000)) this.refresh().then(() => { if (wrap.isConnected) paintRows(); }).catch(() => {});

    const actions = wrap.querySelector('#qs-shift-actions');
    if (!this.canCloseCurrent()) {
      actions.innerHTML = '<p style="font-size:0.8rem; color:#64748b; margin:0;">Only the person who started this shift, or someone allowed to close shifts started by others, can close it.</p>';
      return;
    }
    actions.innerHTML = `<button type="button" id="qs-shift-close-btn" class="btn-primary-blue btn-danger">CLOSE SHIFT / END OF DAY</button>`;
    actions.querySelector('#qs-shift-close-btn').onclick = () => {
      // someone else started this shift: say plainly who will be recorded as having closed it
      const startedBy = this.state.shift?.opened_by_name || '';
      const me = Auth.currentProfile?.full_name || Auth.currentUser?.email || 'You';
      const byOther = !!this.state.shift?.opened_by && this.state.shift.opened_by !== Auth.currentUser?.id;
      const whoNote = byOther
        ? `<p style="font-size:0.8rem; color:#475569; margin:0 0 12px;">Started by <b>${esc(startedBy || 'another person')}</b>. <b>${esc(me)}</b> will be recorded as the person who closed it.</p>`
        : '';
      actions.innerHTML = `
        ${whoNote}
        <label style="display:block; font-size:0.75rem; font-weight:700; color:#475569; margin-bottom:6px;">Cash counted in the drawer (${cur}) &middot; optional</label>
        <input id="qs-close-cash" type="number" inputmode="decimal" min="0" step="0.01" placeholder="${money(expectedNow)}" style="width:100%; box-sizing:border-box; padding:12px; font-size:1.1rem; border:1.5px solid #cbd5e1; border-radius:10px; margin-bottom:12px;" />
        <input id="qs-close-notes" type="text" maxlength="200" placeholder="Note (optional)" style="width:100%; box-sizing:border-box; padding:12px; border:1.5px solid #cbd5e1; border-radius:10px; margin-bottom:14px;" />
        <button type="button" id="qs-close-confirm" class="btn-primary-blue btn-danger">CONFIRM CLOSE</button>`;
      actions.querySelector('#qs-close-confirm').onclick = async () => {
        // optional: leave it empty to close the shift without counting the cash
        const rawCash = actions.querySelector('#qs-close-cash').value.trim();
        const counted = rawCash === '' ? null : parseFloat(rawCash);
        if (counted !== null && (Number.isNaN(counted) || counted < 0)) return UI.alert('Enter a valid cash amount, or leave the field empty to close without counting.');
        const btn = actions.querySelector('#qs-close-confirm');
        btn.disabled = true; btn.textContent = 'CLOSING...';
        try {
          const closed = await this.closeShift(counted, actions.querySelector('#qs-close-notes').value.trim());
          if (!closed) { btn.disabled = false; btn.textContent = 'CONFIRM CLOSE'; return; }
          wrap.remove();
          const diff = Number(closed.cash_variance) || 0;
          const cashLines = closed.actual_cash == null
            ? '\nCash count: skipped'
            : `\nCounted cash: ${money(closed.actual_cash)}\nDifference: ${diff > 0 ? '+' : ''}${money(diff)} ${currency()}`;
          const offlinePrefix = closed._offline ? 'You are offline. The shift was closed and saved on this device, and will sync automatically once the internet connection is restored.\n\n' : '';
          showNotice({
            title: closed._offline ? 'Shift closed offline' : 'Shift closed',
            message: `${offlinePrefix}Total sales: ${money(closed.totals?.total_sales)} ${currency()}\nExpected cash: ${money(closed.expected_cash)}${cashLines}`,
          });
        } catch (err) {
          UI.alert(err.message);
          btn.disabled = false; btn.textContent = 'CONFIRM CLOSE';
        }
      };
    };
  },
};
