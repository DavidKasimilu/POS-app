import { Net } from './net.js';
import { IDB } from './idb.js';
import { supabase, Auth } from './auth.js';
import { CONFIG } from './config.js';
import { StoreSettings } from './store-settings.js';

// Back Office > Software setup > "Offline sync interval" (seconds, kept between 10 and 600); the app default when not set
function pollMs() {
  const s = Number(StoreSettings.software().offline_sync_interval_sec);
  return s >= 10 ? Math.min(600, s) * 1000 : (CONFIG.SYNC?.POLL_INTERVAL_MS || 30000);
}
import { upsertCustomerRow } from './customer-db.js';

export const SyncEngine = {
  isSyncing: false,
  _again: false,                 // a sale was saved while a sync was running: run once more right after
  _rejectedNotified: new Set(),  // sales the server refused (the cashier is told once each)
  realtimeChannel: null,
  timer: null,
  onStatusChangeCallback: null,

  init(onStatusChange) {
    if (onStatusChange) {
      this.onStatusChangeCallback = onStatusChange;
      this.onStatusChangeCallback(navigator.onLine);
    }

    window.addEventListener('online', async () => {
      if (this.onStatusChangeCallback) this.onStatusChangeCallback(true);
      await this.pullDeltas();
      await this.syncPendingData();
    });

    window.addEventListener('offline', () => {
      if (this.onStatusChangeCallback) this.onStatusChangeCallback(false);
    });

    this.startBackgroundSync();
  },

  getActiveShopId() {
    try {
      // the store THIS device works on comes first: an employee can work in several stores
      const directShop = localStorage.getItem(CONFIG.STORAGE_KEYS.ACTIVE_SHOP);
      if (directShop) return directShop;
      const profile = JSON.parse(localStorage.getItem(CONFIG.STORAGE_KEYS.AUTH_PROFILE) || '{}');
      if (profile && profile.shop_id) return profile.shop_id;
    } catch {
      // Fall through
    }
    return null;
  },

  // Records a sale for the employee who made it (see process_pos_sale_as in pin-roles-and-offline-sales.sql).
  // Falls back to the plain function if the new one has not been installed yet.
  async processSale(order, items, payments) {
    const args = { p_order: order, p_items: items, p_payments: payments };
    if (!this.asFnMissing && order.cashier_id) {
      const res = await supabase.rpc('process_pos_sale_as', { p_cashier_id: order.cashier_id, ...args });
      const msg = res.error?.message || '';
      const missing = res.error && (res.error.code === 'PGRST202' || /could not find the function|schema cache/i.test(msg));
      if (!missing) return res;
      this.asFnMissing = true;
    }
    return supabase.rpc('process_pos_sale', args);
  },

  // Shifts: calls `<fn>_as` so the server records the person who REALLY did it (not whoever owns the login session
  // after a fast PIN unlock or while offline). Falls back to the plain function until 05_refund_stock_and_shift_people.sql
  // has been run.
  _asMissing: {},
  async rpcAs(fn, by, args) {
    if (by && !this._asMissing[fn]) {
      const res = await supabase.rpc(`${fn}_as`, { p_by: by, ...args });
      const msg = res.error?.message || '';
      const missing = res.error && (res.error.code === 'PGRST202' || /could not find the function|schema cache/i.test(msg));
      if (!missing) return res;
      this._asMissing[fn] = true;
    }
    return supabase.rpc(fn, args);
  },

  // Calls rpcAs with extra arguments that only a newer SQL file knows (the real open / close time of an offline shift).
  // When the server does not have that file yet, the same call is repeated without them, so nothing is ever refused for it.
  _optMissing: {},
  async rpcAsOpt(fn, by, args, extra) {
    if (this._optMissing[fn]) return this.rpcAs(fn, by, args);
    const before = !!this._asMissing[fn];
    const res = await this.rpcAs(fn, by, { ...args, ...extra });
    const msg = res.error?.message || '';
    if (res.error && (res.error.code === 'PGRST202' || /could not find the function|schema cache/i.test(msg))) {
      this._asMissing[fn] = before;
      this._optMissing[fn] = true;
      return this.rpcAs(fn, by, args);
    }
    return res;
  },

  // What is still waiting to reach the server, for the sync icon on shifts:
  //   open  = Map(local shift id -> outbox item)      close = Map(shift id -> outbox item)
  async shiftSyncState() {
    const open = new Map(), close = new Map();
    try {
      for (const it of await IDB.getOutbox()) {
        if (it.type === 'OPEN_SHIFT' && it.payload?.localId) open.set(it.payload.localId, it);
        else if (it.type === 'CLOSE_SHIFT' && it.payload?.shift_id) close.set(it.payload.shift_id, it);
      }
    } catch (e) { /* no icon rather than an error */ }
    return { open, close };
  },

  // A shift saved on this device (temporary id) must ALWAYS have a queued "open" waiting for the server. If the queue entry
  // is gone (cleared storage, an interrupted save, a past app version) the shift would stay "pending" for ever, so it is
  // queued again from the copy kept in the shift history. When the server already has a shift opened at exactly that
  // time by that person (the open went through but was never marked done), that one is adopted instead of opening a second.
  async reconcileLocalShifts() {
    if (!supabase || !navigator.onLine || this._reconciling) return;
    this._reconciling = true;
    try { await this._reconcileLocalShifts(); } finally { this._reconciling = false; }
  },

  async _reconcileLocalShifts() {
    let list = [];
    try { list = (await IDB.getShiftHistory()).filter((x) => typeof x.id === 'string' && x.id.startsWith('local-')); } catch (e) { return; }
    if (!list.length) return;
    const { open, close } = await this.shiftSyncState();
    for (const s of list) {
      if (open.has(s.id) || !s.shop_id || !s.opened_by || !s.opened_at) continue;
      try {
        const t0 = new Date(s.opened_at).getTime();
        const { data: same } = await supabase.from('shifts').select('id, opened_at, closed_at')
          .eq('shop_id', s.shop_id).eq('staff_id', s.opened_by)
          .gte('opened_at', new Date(t0 - 120000).toISOString()).lte('opened_at', new Date(t0 + 120000).toISOString()).limit(1);
        if (same && same[0]) {
          await IDB.remapShiftId(s.id, same[0].id);
          await IDB.removeShiftHistoryEntry(s.id);
          for (const it of await IDB.getOutbox()) {
            if (it.type === 'CLOSE_SHIFT' && it.payload?.shift_id === s.id) { it.payload.shift_id = same[0].id; await IDB.updateOutboxItem(it); }
          }
          window.dispatchEvent(new CustomEvent('qs:shift-open-synced', { detail: { localId: s.id, shift: { ...s, ...same[0], id: same[0].id, _offline: false } } }));
          continue;
        }
        await IDB.queueOutbox('OPEN_SHIFT', {
          shop_id: s.shop_id, localId: s.id, by: s.opened_by, by_name: s.opened_by_name || null,
          opening_cash: Number(s.opening_cash) || 0, notes: s.notes || null, device: s.device || 'POS', opened_at: s.opened_at, requeued: true,
        });
        if (s.closed_at && !close.has(s.id)) {
          await IDB.queueOutbox('CLOSE_SHIFT', {
            shop_id: s.shop_id, shift_id: s.id, by: s.closed_by || s.opened_by, by_name: s.closed_by_name || null,
            actual_cash: s.actual_cash ?? null, notes: s.notes || null, closed_at: s.closed_at, requeued: true,
          });
        }
      } catch (e) { console.warn('[Sync] could not re-check offline shift', s.id, e); }
    }
  },

  // A refund: the server records it AND puts the stock back in one step (safe to retry). `missing: true` = the
  // server does not have the function yet (the caller then falls back to plain inserts, which cannot restore stock).
  _refundFnMissing: false,
  async processRefund(order, items, payments) {
    if (this._refundFnMissing) return { error: null, missing: true };
    const res = await supabase.rpc('process_pos_refund_as', {
      p_cashier_id: order.cashier_id || Auth.currentUser?.id || null, p_order: order, p_items: items, p_payments: payments,
    });
    const msg = res.error?.message || '';
    if (res.error && (res.error.code === 'PGRST202' || /could not find the function|schema cache/i.test(msg))) {
      this._refundFnMissing = true;
      return { error: null, missing: true };
    }
    return res;
  },

  // Item remarks (e.g. "Extra hot"). They travel inside the sale; this call makes sure they are stored on the order
  // lines even when the server's sale function ignores unknown fields. Failures are harmless (the sale is already saved).
  // The ids a refusal depends on (store, cashier, signed-in session, shift) - shown in the message so a permission
  // problem can be traced without guessing. Ids only, nothing private.
  async _diagnostics(order) {
    let sessionUser = null;
    try { const { data } = await supabase.auth.getSession(); sessionUser = data?.session?.user?.id || null; } catch (e) { /* ignore */ }
    return {
      shop: order?.shop_id || null,
      cashier: order?.cashier_id || null,
      app_user: Auth?.currentUser?.id || null,
      session_user: sessionUser,
      shift: order?.shift_id || null,
    };
  },

  async syncItemRemarks(items) {
    const rows = (items || []).filter((i) => i && i.id && i.remark).map((i) => ({ id: i.id, remark: i.remark }));
    if (!rows.length || this.remarkFnMissing || !supabase) return;
    try {
      const { error } = await supabase.rpc('qs_set_item_remarks', { p_items: rows });
      if (error && (error.code === 'PGRST202' || /could not find the function|schema cache/i.test(error.message || ''))) this.remarkFnMissing = true;
      else if (error) console.warn('[Sync] Item remarks not stored:', error.message);
    } catch (e) { console.warn('[Sync] Item remarks not stored:', e); }
  },

  _armTimer() {
    if (this.timer) clearInterval(this.timer);
    // nothing runs while the app is in the background (saves battery and data); it catches up when it comes back
    this._pollMs = pollMs();
    this.timer = setInterval(() => {
      if (Net.up() && document.visibilityState !== 'hidden') {
        this.pullDeltas();
        this.syncPendingData();
      }
    }, this._pollMs);
  },

  startBackgroundSync() {
    const shopId = this.getActiveShopId();
    if (shopId) {
      this.setupRealtimeListeners(shopId);
    }

    if (navigator.onLine) {
      this.pullDeltas();
      this.syncPendingData();
      this._refreshShiftHistoryCache();    // throttled: makes sure the last 10 shifts are on the device
    }

    this._armTimer();
    if (!this._visBound) {
      this._visBound = true;
      // the shop changed the interval in Back Office: pick it up without a restart
      window.addEventListener('qs:store-settings-refreshed', () => { if (this.timer && pollMs() !== this._pollMs) this._armTimer(); });
      // the connection is back (see net.js): send everything that was saved on the device right away
      window.addEventListener('qs:net-up', () => { this.syncPendingData(); this.pullDeltas(); });
      document.addEventListener('visibilitychange', () => {
        if (document.visibilityState === 'visible' && navigator.onLine) { this.pullDeltas(); this.syncPendingData(); }
      });
    }
  },

  setupRealtimeListeners(shopId) {
    if (!supabase || !shopId) return;

    if (this.realtimeChannel) {
      supabase.removeChannel(this.realtimeChannel);
      this.realtimeChannel = null;
    }

    const channelName = `${CONFIG.SYNC?.CHANNEL_PREFIX || 'qs_shop'}_${shopId}_realtime`;

    this.realtimeChannel = supabase
      .channel(channelName)
      // Products / Catalog
      .on(
        'postgres_changes',
        { event: '*', schema: 'public', table: 'products', filter: `shop_id=eq.${shopId}` },
        async (payload) => {
          if (payload.eventType === 'DELETE') {
            await IDB.removeProduct(payload.old.id);
          } else {
            await IDB.upsertProduct(payload.new);
          }
          window.dispatchEvent(new CustomEvent('catalog-updated', { detail: payload }));
        }
      )
      // Categories
      .on(
        'postgres_changes',
        { event: '*', schema: 'public', table: 'categories', filter: `shop_id=eq.${shopId}` },
        async (payload) => {
          if (payload.eventType === 'DELETE') {
            await IDB.removeCategory(payload.old.id);
          } else {
            await IDB.upsertCategory(payload.new);
          }
          window.dispatchEvent(new CustomEvent('catalog-updated', { detail: payload }));
        }
      )
      // Inventory updates
      .on(
        'postgres_changes',
        { event: '*', schema: 'public', table: 'inventory', filter: `shop_id=eq.${shopId}` },
        async (payload) => {
          await IDB.upsertInventory(payload.new);
          window.dispatchEvent(new CustomEvent('inventory-updated', { detail: payload.new }));
        }
      )
      // Customers
      .on(
        'postgres_changes',
        { event: '*', schema: 'public', table: 'customers', filter: `shop_id=eq.${shopId}` },
        async (payload) => {
          if (payload.eventType === 'DELETE') {
            await IDB.removeCustomer(payload.old.id);
          } else {
            await IDB.upsertCustomer(payload.new);
          }
          window.dispatchEvent(new CustomEvent('customers-updated', { detail: payload }));
        }
      )
      .subscribe((status) => {
        window.dispatchEvent(new CustomEvent('sync-status-changed', { detail: { status } }));
      });
  },

  async pullDeltas() {
    if (!Net.up() || this.isSyncing) return;
    const shopId = this.getActiveShopId();
    if (!supabase || !shopId) return;

    try {
      const lastSync = localStorage.getItem(CONFIG.STORAGE_KEYS.LAST_SYNC_AT) || '1970-01-01T00:00:00.000Z';
      const syncStartTime = new Date().toISOString();

      // the four tables are asked together (they used to be asked one after the other)
      const delta = (table) => supabase.from(table).select('*').eq('shop_id', shopId).gt('updated_at', lastSync);
      const [products, categories, inv, customers] = await Promise.all([
        delta('products'), delta('categories'), delta('inventory'), delta('customers'),
      ]);

      let changed = false;
      const save = async (res, store) => {
        if (res.data && res.data.length) { await IDB.putBatch(store, res.data); changed = true; }
      };
      await Promise.all([
        save(products, 'cached_catalog'), save(categories, 'cached_categories'),
        save(inv, 'cached_inventory'), save(customers, 'cached_customers'),
      ]);

      // only move the "last synced" mark forward when every table answered, otherwise the next pass asks again
      if (![products, categories, inv, customers].some((r) => r.error)) {
        localStorage.setItem(CONFIG.STORAGE_KEYS.LAST_SYNC_AT, syncStartTime);
      }
      // the screens re-draw only when something really changed (this used to fire every 30 seconds regardless)
      if (changed) window.dispatchEvent(new CustomEvent('catalog-updated', { detail: { delta: true } }));
    } catch (err) {
      console.warn('[Sync] Delta pull exception:', err);
    }
  },

  async syncPendingData() {
    if (!navigator.onLine) return;
    // a sale was saved while a sync is running: remember it, it is sent as soon as this run ends
    if (this.isSyncing) { this._again = true; return; }
    if (!Net.up()) return;     // the connection recently failed: the Net check restarts the sync when it is back
    await this.reconcileLocalShifts();       // makes sure every shift saved on this device is queued for the server
    // nothing waiting on this device: do nothing (no events, no screen updates)
    try {
      const [ob, po, pr] = await Promise.all([IDB.getOutbox(), IDB.getPendingOrders(), IDB.getPendingRefunds()]);
      if (!ob.length && !po.length && !pr.length) return;
    } catch (e) { /* fall through and try anyway */ }
    this.isSyncing = true;
    window.dispatchEvent(new CustomEvent('sync-started'));
    let didWork = false;

    try {
      // 1. Process Outbox Queue (Mutations made while offline), oldest first - this matters for shift
      // open/close: an open recorded offline must reach the server before the matching close does.
      const outbox = await IDB.getOutbox();
      outbox.sort((a, b) => new Date(a.created_at || 0) - new Date(b.created_at || 0));
      this._shiftIdMap = new Map(); // local (offline) shift id -> real server id, resolved within this pass
      const blockedLocal = new Set();     // offline shifts the server refused in this pass
      for (const item of outbox) {
        // a close for a shift that is still only on this device waits for its open (it is not sent with a temporary id)
        if (item.type === 'CLOSE_SHIFT' && typeof item.payload?.shift_id === 'string' && item.payload.shift_id.startsWith('local-')
            && !this._shiftIdMap.get(item.payload.shift_id)) continue;
        try {
          // Customers
          if (item.type === 'CREATE_CUSTOMER' || item.type === 'UPDATE_CUSTOMER') {
            const { error: err } = await upsertCustomerRow(supabase, item.payload);
            if (err) throw err;
          } else if (item.type === 'DELETE_CUSTOMER') {
            const { error: err } = await supabase.from('customers').delete().eq('id', item.payload.id);
            if (err) throw err;
          }
          // Products
          else if (item.type === 'CREATE_PRODUCT' || item.type === 'UPDATE_PRODUCT') {
            const { error: err } = await supabase.from('products').upsert([item.payload], { onConflict: 'id' });
            if (err) throw err;
          } else if (item.type === 'DELETE_PRODUCT') {
            const { error: err } = await supabase.from('products').delete().eq('id', item.payload.id);
            if (err) throw err;
          }
          // Categories
          else if (item.type === 'CREATE_CATEGORY' || item.type === 'UPDATE_CATEGORY') {
            const { error: err } = await supabase.from('categories').upsert([item.payload], { onConflict: 'id' });
            if (err) throw err;
          } else if (item.type === 'DELETE_CATEGORY') {
            const { error: err } = await supabase.from('categories').delete().eq('id', item.payload.id);
            if (err) throw err;
          }
          // Offline Sale Orders
          else if (item.type === 'SALE_ORDER') {
            const { error: saleErr } = await this.processSale(item.payload.order, item.payload.items, item.payload.payments);
            if (saleErr) throw saleErr;
          }
          // Shift opened while offline -> tell the server now that we are back online
          else if (item.type === 'OPEN_SHIFT') {
            const p = item.payload;
            const { data, error: shiftErr } = await this.rpcAsOpt('open_shift', p.by, {
              p_shop_id: p.shop_id, p_opening_cash: p.opening_cash, p_notes: p.notes || null, p_device: p.device,
            }, { p_opened_at: p.opened_at || null });
            if (shiftErr) throw shiftErr;
            if (data?.shift?.id) {
              this._shiftIdMap.set(p.localId, data.shift.id);
              await IDB.remapShiftId(p.localId, data.shift.id);
              // a close that was queued for this shift must now point at the real shift, also in later passes
              for (const other of outbox) {
                if (other.type === 'CLOSE_SHIFT' && other.payload?.shift_id === p.localId) {
                  other.payload.shift_id = data.shift.id;
                  await IDB.updateOutboxItem(other);
                }
              }
            } else {
              await IDB.removeShiftHistoryEntry(p.localId).catch(() => {});   // the server answered without a shift: do not keep a copy that can never sync
            }
            window.dispatchEvent(new CustomEvent('qs:shift-open-synced', { detail: { localId: p.localId, shift: data?.shift || null } }));
          }
          // Shift closed while offline -> same idea; resolve a same-pass local id if the open was offline too
          else if (item.type === 'CLOSE_SHIFT') {
            const p = item.payload;
            const resolvedId = this._shiftIdMap.get(p.shift_id) || p.shift_id;
            const { data, error: shiftErr } = await this.rpcAsOpt('close_shift', p.by, {
              p_shift_id: resolvedId, p_actual_cash: p.actual_cash, p_notes: p.notes || null,
            }, { p_closed_at: p.closed_at || null });
            // the shift was already closed on the server (the first attempt got through before the connection
            // dropped, or another device closed it): there is nothing left to do - do not block the queue forever
            const alreadyClosed = shiftErr && /already (been )?closed|not open|no open shift|is closed/i.test(String(shiftErr.message || ''));
            if (shiftErr && !alreadyClosed) throw shiftErr;
            if (!alreadyClosed) window.dispatchEvent(new CustomEvent('qs:shift-close-synced', { detail: { localId: p.shift_id, shift: data?.shift || null } }));
          }

          // Successfully synchronized online -> remove from outbox
          await IDB.removeOutboxItem(item.id);
          if (item.type === 'OPEN_SHIFT' || item.type === 'CLOSE_SHIFT') didWork = true;
        } catch (err) {
          console.warn(`[Sync] Outbox item ${item.id} (${item.type}) error:`, err);
          // a refusal from the server (not a connection problem) is shown once, with details, instead of failing silently
          if (/^(P0001|42501|22|23)/.test(String(err?.code || ''))) {
            const info = await this._diagnostics({ shop_id: item.payload?.shop_id, shift_id: item.payload?.localId || item.payload?.shift_id });
            window.dispatchEvent(new CustomEvent('qs:sync-problem', { detail: {
              key: `${item.type}:${err.message}`,
              title: item.type === 'OPEN_SHIFT' ? 'Shift not synced' : 'Not synced',
              message: `The server did not accept the ${item.type === 'OPEN_SHIFT' ? 'shift you opened offline' : item.type === 'CLOSE_SHIFT' ? 'shift close' : 'action'}:\n\n${err.message}`,
              info,
            } }));
          }
          // Refused by the server (not a connection problem): remember why on the item, show it on the shift, and carry on
          // with the rest of the queue. Before, ONE refused shift stopped everything behind it for ever.
          const msgText = String(err?.message || err || '');
          const offlineLike = !navigator.onLine || err?.name === 'TypeError' || /failed to fetch|network|timeout|timed out|load failed|aborted/i.test(msgText);
          if (!offlineLike) {
            try {
              item.attempts = (item.attempts || 0) + 1;
              item.last_error = msgText.slice(0, 300);
              item.last_error_at = new Date().toISOString();
              await IDB.updateOutboxItem(item);
            } catch (e) { /* ignore */ }
            if (item.type === 'OPEN_SHIFT' && item.payload?.localId) blockedLocal.add(item.payload.localId);
            continue;
          }
          break; // no connection: stop here and keep the order
        }
      }

      // 2. Process Pending Offline Orders
      const pending = await IDB.getPendingOrders();
      for (const order of pending) {
        // A sale made in a shift that is still only on this device cannot be accepted yet (the server does not know that
        // shift). It waits - without any error - until the shift has synced and its sales are re-pointed to the real id.
        if (typeof order.shift_id === 'string' && order.shift_id.startsWith('local-')) {
          const mapped = this._shiftIdMap.get(order.shift_id);
          if (!mapped) continue;
          order.shift_id = mapped;
        }
        const orderPayload = {
          id: order.id,
          shop_id: order.shop_id,
          cashier_id: order.cashier_id,
          customer_id: order.customer_id,
          shift_id: order.shift_id || null,
          receipt_no: order.receipt_no,
          subtotal: order.subtotal,
          discount_amount: order.discount_amount || 0,
          tax_amount: order.tax_amount || 0,
          ...(Number(order.charge_amount) > 0 ? { charge_amount: order.charge_amount, charge_details: order.charge_details || null } : {}),
          total: order.total,
          order_status: order.order_status || 'completed',
          service_type: order.service_type || 'walk_in',
          synced_from_offline: true,
          offline_created_at: order.offline_created_at || order.created_at,
          created_at: order.created_at || new Date().toISOString()
        };

        const itemsPayload = (order.items || []).map((item) => ({
          id: item.id || crypto.randomUUID(),
          order_id: order.id,
          product_id: item.product_id,
          product_name: item.product_name,
          unit_price: item.unit_price,
          cost_price: item.cost_price || 0,
          quantity: item.quantity,
          tax_rate: item.tax_rate || 0,
          discount_amount: item.discount_amount || 0,
          total: item.total,
          remark: item.remark || null
        }));

        const paymentsPayload = (order.payments || []).map((pay) => ({
          id: pay.id || crypto.randomUUID(),
          order_id: order.id,
          amount: pay.amount,
          payment_method: pay.payment_method || 'cash',
          reference_no: pay.reference_no || null,
          reference_code: pay.reference_code || pay.reference_no || null,
          created_at: pay.created_at || order.created_at || new Date().toISOString()
        }));

        let pushSuccess = false;
        let rpcRejected = false;
        try {
          const { error: rpcErr } = await this.processSale(orderPayload, itemsPayload, paymentsPayload);

          const duplicate = rpcErr && (String(rpcErr.code) === '23505' || /duplicate key|already (exists|recorded|processed)/i.test(String(rpcErr.message || '')));
          if (!rpcErr) {
            pushSuccess = true;
            this.syncItemRemarks(itemsPayload);
          } else if (duplicate) {
            // the server already has this sale (an earlier try got through before the connection dropped)
            pushSuccess = true;
          } else if (/^(P0001|42501|22|23)/.test(String(rpcErr.code || ''))) {
            // The server REFUSED this sale (not allowed, bad data, wrong store...). Do not bypass its checks with
            // direct inserts (that would skip stock deduction). Keep it pending and surface it.
            console.warn('[Sync] Sale rejected by the server, kept pending:', rpcErr.message);
            rpcRejected = true;
            if (!this._rejectedNotified.has(order.id)) {
              this._rejectedNotified.add(order.id);
              const info = await this._diagnostics(order);
              window.dispatchEvent(new CustomEvent('qs:sale-rejected', { detail: { id: order.id, receipt_no: order.receipt_no, message: rpcErr.message, info } }));
            }
          } else {
            console.warn('[Sync] RPC unavailable, falling back to direct table inserts:', rpcErr.message);
          }
        } catch (rpcEx) {
          console.warn('[Sync] RPC exception, falling back to direct tables:', rpcEx);
        }

        if (!pushSuccess && rpcRejected) continue;

        if (!pushSuccess) {
          const { error: orderErr } = await supabase.from('orders').upsert([orderPayload]);
          if (orderErr) {
            console.warn('[Sync] Order push error:', orderErr.message);
            continue;
          }

          if (itemsPayload.length) {
            await supabase.from('order_items').upsert(itemsPayload);
          }

          if (paymentsPayload.length) {
            await supabase.from('payments').upsert(paymentsPayload);
          }
        }

        await IDB.removeOfflineOrder(order.id);
        await IDB.saveReceipt(order);
      }

      // 3. Process Pending Offline Refunds. The server records the refund AND puts the stock back in one step
      //    (process_pos_refund_as). Until that function exists, the old direct inserts are used (no stock restore).
      const pendingRefunds = await IDB.getPendingRefunds();
      for (const refund of pendingRefunds) {
        // a refund made in a shift that is still only on this device waits until that shift has synced
        if (typeof refund.shift_id === 'string' && refund.shift_id.startsWith('local-')) {
          const mapped = this._shiftIdMap.get(refund.shift_id);
          if (!mapped) continue;
          refund.shift_id = mapped;
        }
        const orderPayload = {
          id: refund.id,
          shop_id: refund.shop_id,
          cashier_id: refund.cashier_id,
          customer_id: refund.customer_id,
          shift_id: refund.shift_id || null,
          receipt_no: refund.receipt_no,
          subtotal: refund.subtotal,
          discount_amount: refund.discount_amount || 0,
          tax_amount: refund.tax_amount || 0,
          total: refund.total,
          order_status: refund.order_status || 'refunded',
          service_type: refund.service_type || 'walk_in',
          synced_from_offline: true,
          offline_created_at: refund.offline_created_at || refund.created_at,
          created_at: refund.created_at || new Date().toISOString()
        };
        const itemsPayload = (refund.items || []).map((item) => ({
          id: item.id || crypto.randomUUID(),
          order_id: refund.id,
          product_id: item.product_id,
          product_name: item.product_name,
          unit_price: item.unit_price,
          cost_price: item.cost_price || 0,
          quantity: item.quantity,
          tax_rate: item.tax_rate || 0,
          discount_amount: item.discount_amount || 0,
          total: item.total
        }));
        const paymentsPayload = (refund.payments || []).map((pay) => ({
          id: pay.id || crypto.randomUUID(),
          order_id: refund.id,
          amount: pay.amount,
          payment_method: pay.payment_method || 'cash',
          reference_no: pay.reference_no || null,
          reference_code: pay.reference_code || pay.reference_no || null,
          created_at: pay.created_at || refund.created_at || new Date().toISOString()
        }));

        try {
          const res = await this.processRefund(orderPayload, itemsPayload, paymentsPayload);
          if (res.missing) {
            const { error: orderErr } = await supabase.from('orders').upsert([orderPayload]);
            if (orderErr) { console.warn('[Sync] Refund push error:', orderErr.message); continue; }
            if (itemsPayload.length) await supabase.from('order_items').upsert(itemsPayload);
            if (paymentsPayload.length) await supabase.from('payments').upsert(paymentsPayload);
          } else if (res.error) {
            const dup = String(res.error.code) === '23505' || /duplicate key|already (exists|recorded|processed)/i.test(String(res.error.message || ''));
            if (!dup) {
              console.warn('[Sync] Refund push error:', res.error.message);
              if (/^(P0001|42501|22|23)/.test(String(res.error.code || '')) && !this._rejectedNotified.has(refund.id)) {
                this._rejectedNotified.add(refund.id);
                const info = await this._diagnostics(refund);
                window.dispatchEvent(new CustomEvent('qs:sale-rejected', { detail: { id: refund.id, receipt_no: refund.receipt_no, message: res.error.message, info } }));
              }
              continue;
            }
          }
        } catch (err) {
          console.warn('[Sync] Refund push exception:', err);
          continue;
        }

        await IDB.removeOfflineRefund(refund.id);
        await IDB.saveReceipt(refund);
      }

      window.dispatchEvent(new CustomEvent('sync-completed', { detail: { success: true } }));
    } catch (e) {
      console.warn('[Sync] Background sync exception:', e);
      window.dispatchEvent(new CustomEvent('sync-completed', { detail: { success: false, error: e } }));
    } finally {
      this.isSyncing = false;
      // The on-device "last 10 shifts" list is refreshed only after something was really synced (or at most every
      // 10 minutes) - it used to run a server query every 30 seconds. Never awaited: it must not delay anything.
      if (didWork) this._refreshShiftHistoryCache(true);
      if (this._again) { this._again = false; setTimeout(() => this.syncPendingData(), 50); }
    }
  },

  // Best-effort, non-blocking: asks for the shop's newest shifts and hands them to the Shift module (which adds the
  // names and keeps 10 on the device) so Shift history still works offline. Failures are silent.
  async _refreshShiftHistoryCache(force = false) {
    if (!navigator.onLine || !supabase) return;
    const shopId = this.getActiveShopId();
    if (!shopId) return;
    const now = Date.now();
    if (!force && this._historyAt && now - this._historyAt < 600000) return;
    if (this._historyBusy) return;
    this._historyBusy = true;
    try {
      const { data, error } = await supabase.from('shifts').select('*').eq('shop_id', shopId)
        .order('opened_at', { ascending: false }).limit(10);
      if (!error && data) {
        this._historyAt = Date.now();
        window.dispatchEvent(new CustomEvent('qs:shift-history-fetched', { detail: { shopId, rows: data } }));
      }
    } catch (e) { /* offline-viewing cache only: never surfaced */ } finally { this._historyBusy = false; }
  },

  destroy() {
    if (this.timer) clearInterval(this.timer);
    if (this.realtimeChannel && supabase) {
      supabase.removeChannel(this.realtimeChannel);
      this.realtimeChannel = null;
    }
  }
};
