export const IDB = {
  dbName: 'qs_mobile_pos_db',
  dbVersion: 7,
  db: null,
  MAX_RECEIPTS: 50,   // newest receipts kept on the device for offline viewing
  MAX_SHIFTS: 10,     // newest shifts kept on the device per store
  MAX_REPORTS: 12,    // cached shift reports (cash management figures)

  async init() {
    if (this.db) return this.db;

    return new Promise((resolve, reject) => {
      const request = indexedDB.open(this.dbName, this.dbVersion);

      request.onupgradeneeded = (e) => {
        const db = e.target.result;

        // Core catalog stores
        const stores = [
          'cached_catalog',
          'cached_categories',
          'cached_inventory',
          'cached_customers',
          'offline_orders',
          'offline_refunds',
          'cached_receipts',
          'cash_shifts',
          'inventory_logs',
          'outbox',
          'shift_reports'
        ];

        stores.forEach((storeName) => {
          if (!db.objectStoreNames.contains(storeName)) {
            const store = db.createObjectStore(storeName, { keyPath: 'id' });
            
            if (storeName === 'cached_catalog') {
              store.createIndex('shop_id', 'shop_id', { unique: false });
              store.createIndex('category_id', 'category_id', { unique: false });
              store.createIndex('barcode', 'barcode', { unique: false });
              store.createIndex('sku', 'sku', { unique: false });
            }

            if (storeName === 'cached_inventory') {
              store.createIndex('product_id', 'product_id', { unique: false });
              store.createIndex('shop_id', 'shop_id', { unique: false });
            }

            if (storeName === 'cached_customers') {
              store.createIndex('shop_id', 'shop_id', { unique: false });
              store.createIndex('phone', 'phone', { unique: false });
            }

            if (storeName === 'offline_orders' || storeName === 'offline_refunds' || storeName === 'cached_receipts') {
              store.createIndex('receipt_no', 'receipt_no', { unique: false });
              store.createIndex('shop_id', 'shop_id', { unique: false });
            }

            if (storeName === 'outbox') {
              store.createIndex('type', 'type', { unique: false });
              store.createIndex('created_at', 'created_at', { unique: false });
            }
          }
        });

        // v7: newest-first lookups and trimming of the on-device receipts without reading every row
        if (db.objectStoreNames.contains('cached_receipts')) {
          const rs = e.target.transaction.objectStore('cached_receipts');
          if (!rs.indexNames.contains('created_at')) rs.createIndex('created_at', 'created_at', { unique: false });
        }
      };

      request.onsuccess = (e) => {
        this.db = e.target.result;
        resolve(this.db);
      };

      request.onerror = (e) => reject(e.target.error);
    });
  },

  async ensureDb() {
    if (!this.db) {
      await this.init();
    }
    return this.db;
  },

  async getAll(storeName) {
    await this.ensureDb();
    return new Promise((resolve, reject) => {
      const tx = this.db.transaction(storeName, 'readonly');
      const store = tx.objectStore(storeName);
      const req = store.getAll();
      req.onsuccess = () => resolve(req.result || []);
      req.onerror = () => reject(req.error);
    });
  },

  async getItem(storeName, key) {
    await this.ensureDb();
    return new Promise((resolve, reject) => {
      const tx = this.db.transaction(storeName, 'readonly');
      const store = tx.objectStore(storeName);
      const req = store.get(key);
      req.onsuccess = () => resolve(req.result || null);
      req.onerror = () => reject(req.error);
    });
  },

  async putItem(storeName, item) {
    await this.ensureDb();
    return new Promise((resolve, reject) => {
      const tx = this.db.transaction(storeName, 'readwrite');
      const store = tx.objectStore(storeName);
      store.put(item);
      tx.oncomplete = () => resolve(item);
      tx.onerror = () => reject(tx.error);
    });
  },

  async putBatch(storeName, items) {
    await this.ensureDb();
    if (!items || !items.length) return Promise.resolve();
    return new Promise((resolve, reject) => {
      const tx = this.db.transaction(storeName, 'readwrite');
      const store = tx.objectStore(storeName);
      items.forEach((item) => store.put(item));
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  },

  async deleteItem(storeName, key) {
    await this.ensureDb();
    return new Promise((resolve, reject) => {
      const tx = this.db.transaction(storeName, 'readwrite');
      const store = tx.objectStore(storeName);
      store.delete(key);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  },

  async setAll(storeName, items) {
    await this.ensureDb();
    return new Promise((resolve, reject) => {
      const tx = this.db.transaction(storeName, 'readwrite');
      const store = tx.objectStore(storeName);
      store.clear();
      if (items && items.length) {
        items.forEach((item) => store.put(item));
      }
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  },

  // Remove everything read-only that belongs to the previous user/company (pending offline sales are kept)
  async clearReadCaches() {
    for (const storeName of ['cached_catalog', 'cached_inventory', 'cached_categories', 'cached_customers', 'cached_receipts', 'cash_shifts', 'shift_reports']) {
      try { await this.setAll(storeName, []); } catch (e) { /* store may not exist yet */ }
    }
  },

  // Atomically decrement local inventory for instant offline UI feedback
  async decrementLocalStock(productId, qty) {
    await this.ensureDb();
    const parsedQty = parseFloat(qty) || 0;
    if (parsedQty <= 0) return;

    return new Promise((resolve, reject) => {
      const tx = this.db.transaction(['cached_inventory', 'cached_catalog'], 'readwrite');
      const invStore = tx.objectStore('cached_inventory');
      const catStore = tx.objectStore('cached_catalog');

      // Update cached_inventory
      const invIndex = invStore.index('product_id');
      const invReq = invIndex.get(productId);

      invReq.onsuccess = () => {
        const invRecord = invReq.result;
        if (invRecord) {
          invRecord.quantity_on_hand = (parseFloat(invRecord.quantity_on_hand) || 0) - parsedQty;
          invRecord.updated_at = new Date().toISOString();
          invStore.put(invRecord);
        }
      };

      // Also update cached_catalog if stock_quantity is mapped directly on the product
      const catReq = catStore.get(productId);
      catReq.onsuccess = () => {
        const prod = catReq.result;
        if (prod && prod.stock_quantity !== undefined) {
          prod.stock_quantity = (parseFloat(prod.stock_quantity) || 0) - parsedQty;
          catStore.put(prod);
        }
      };

      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  },

  // A finished sale, saved on the device in ONE transaction (stock + the order waiting to sync + the receipt copy).
  // One disk commit instead of three, so charging stays instant even on a slow phone and online or offline alike.
  async saveSaleLocally(order, lines) {
    await this.ensureDb();
    const todo = (lines || []).map((l) => ({ id: l.product_id, qty: parseFloat(l.quantity) || 0 })).filter((l) => l.id && l.qty > 0);
    const rec = order.created_at ? order : { ...order, created_at: new Date().toISOString() };
    return new Promise((resolve, reject) => {
      const tx = this.db.transaction(['cached_inventory', 'cached_catalog', 'offline_orders', 'cached_receipts'], 'readwrite');
      tx.objectStore('offline_orders').put(rec);
      const rs = tx.objectStore('cached_receipts');
      rs.put(rec);
      let seen = 0;
      const cur = rs.index('created_at').openCursor(null, 'prev');
      cur.onsuccess = () => {
        const c = cur.result;
        if (!c) return;
        seen += 1;
        if (seen > this.MAX_RECEIPTS) c.delete();
        c.continue();
      };
      const invStore = tx.objectStore('cached_inventory');
      const catStore = tx.objectStore('cached_catalog');
      const invIndex = invStore.index('product_id');
      const stamp = new Date().toISOString();
      todo.forEach(({ id, qty }) => {
        const invReq = invIndex.get(id);
        invReq.onsuccess = () => {
          const r = invReq.result;
          if (r) { r.quantity_on_hand = (parseFloat(r.quantity_on_hand) || 0) - qty; r.updated_at = stamp; invStore.put(r); }
        };
        const catReq = catStore.get(id);
        catReq.onsuccess = () => {
          const prod = catReq.result;
          if (prod && prod.stock_quantity !== undefined) { prod.stock_quantity = (parseFloat(prod.stock_quantity) || 0) - qty; catStore.put(prod); }
        };
      });
      tx.oncomplete = () => resolve(rec);
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error || new Error('Could not save the sale on this device'));
    });
  },

  // A refund, saved on the device in ONE transaction: the receipt copy, the refund waiting to sync (only when the
  // server did not get it yet) and the returned stock added back, so the POS can sell those items again at once -
  // online or offline. The server puts the stock back for real when it records the refund; the next catalog sync
  // then replaces these numbers with the server's.
  async saveRefundLocally(order, lines, pending) {
    await this.ensureDb();
    const todo = (lines || []).map((l) => ({ id: l.product_id, qty: parseFloat(l.quantity) || 0 })).filter((l) => l.id && l.qty > 0);
    const rec = order.created_at ? order : { ...order, created_at: new Date().toISOString() };
    return new Promise((resolve, reject) => {
      const tx = this.db.transaction(['cached_inventory', 'cached_catalog', 'offline_refunds', 'cached_receipts'], 'readwrite');
      if (pending) tx.objectStore('offline_refunds').put(rec);
      const rs = tx.objectStore('cached_receipts');
      rs.put(rec);
      let seen = 0;
      const cur = rs.index('created_at').openCursor(null, 'prev');
      cur.onsuccess = () => {
        const c = cur.result;
        if (!c) return;
        seen += 1;
        if (seen > this.MAX_RECEIPTS) c.delete();
        c.continue();
      };
      const invStore = tx.objectStore('cached_inventory');
      const catStore = tx.objectStore('cached_catalog');
      const invIndex = invStore.index('product_id');
      const stamp = new Date().toISOString();
      todo.forEach(({ id, qty }) => {
        const invReq = invIndex.get(id);
        invReq.onsuccess = () => {
          const r = invReq.result;
          if (r) { r.quantity_on_hand = (parseFloat(r.quantity_on_hand) || 0) + qty; r.updated_at = stamp; invStore.put(r); }
        };
        const catReq = catStore.get(id);
        catReq.onsuccess = () => {
          const prod = catReq.result;
          if (prod && prod.stock_quantity !== undefined) { prod.stock_quantity = (parseFloat(prod.stock_quantity) || 0) + qty; catStore.put(prod); }
        };
      });
      tx.oncomplete = () => resolve(rec);
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error || new Error('Could not save the refund on this device'));
    });
  },

  // Same as decrementLocalStock but for a whole sale in ONE transaction (one disk commit instead of one per line)
  async decrementLocalStockBatch(lines) {
    await this.ensureDb();
    const todo = (lines || []).map((l) => ({ id: l.product_id, qty: parseFloat(l.quantity) || 0 })).filter((l) => l.id && l.qty > 0);
    if (!todo.length) return;
    return new Promise((resolve, reject) => {
      const tx = this.db.transaction(['cached_inventory', 'cached_catalog'], 'readwrite');
      const invStore = tx.objectStore('cached_inventory');
      const catStore = tx.objectStore('cached_catalog');
      const invIndex = invStore.index('product_id');
      const stamp = new Date().toISOString();
      todo.forEach(({ id, qty }) => {
        const invReq = invIndex.get(id);
        invReq.onsuccess = () => {
          const rec = invReq.result;
          if (rec) { rec.quantity_on_hand = (parseFloat(rec.quantity_on_hand) || 0) - qty; rec.updated_at = stamp; invStore.put(rec); }
        };
        const catReq = catStore.get(id);
        catReq.onsuccess = () => {
          const prod = catReq.result;
          if (prod && prod.stock_quantity !== undefined) { prod.stock_quantity = (parseFloat(prod.stock_quantity) || 0) - qty; catStore.put(prod); }
        };
      });
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  },

  // Catalog Helpers
  async getCatalog() { return this.getAll('cached_catalog'); },
  async setCatalog(items) { return this.setAll('cached_catalog', items); },
  async upsertProduct(item) { return this.putItem('cached_catalog', item); },
  async removeProduct(id) { return this.deleteItem('cached_catalog', id); },

  // Inventory Helpers
  async getInventory() { return this.getAll('cached_inventory'); },
  async setInventory(items) { return this.setAll('cached_inventory', items); },
  async upsertInventory(item) { return this.putItem('cached_inventory', item); },

  // Category Helpers
  async getCategories() { return this.getAll('cached_categories'); },
  async setCategories(cats) { return this.setAll('cached_categories', cats); },
  async upsertCategory(cat) { return this.putItem('cached_categories', cat); },
  async removeCategory(id) { return this.deleteItem('cached_categories', id); },

  // Customer Helpers
  async getCustomers() { return this.getAll('cached_customers'); },
  async setCustomers(custs) { return this.setAll('cached_customers', custs); },
  async upsertCustomer(cust) { return this.putItem('cached_customers', cust); },
  async removeCustomer(id) { return this.deleteItem('cached_customers', id); },

  // Order & Receipt Helpers
  async saveOfflineOrder(order) { return this.putItem('offline_orders', order); },
  async getPendingOrders() { return this.getAll('offline_orders'); },
  async removeOfflineOrder(orderId) { return this.deleteItem('offline_orders', orderId); },
  async saveOfflineRefund(order) { return this.putItem('offline_refunds', order); },
  async getPendingRefunds() { return this.getAll('offline_refunds'); },
  async removeOfflineRefund(orderId) { return this.deleteItem('offline_refunds', orderId); },
  // Receipts kept on the device: the newest MAX_RECEIPTS only. The index on created_at means saving one receipt
  // never reads the whole store, and old ones are dropped inside the same transaction as the save.
  async saveReceipt(receipt) {
    await this.ensureDb();
    const rec = receipt.created_at ? receipt : { ...receipt, created_at: new Date().toISOString() };
    return new Promise((resolve, reject) => {
      const tx = this.db.transaction('cached_receipts', 'readwrite');
      const store = tx.objectStore('cached_receipts');
      store.put(rec);
      let seen = 0;
      const cur = store.index('created_at').openCursor(null, 'prev');
      cur.onsuccess = () => {
        const c = cur.result;
        if (!c) return;
        seen += 1;
        if (seen > this.MAX_RECEIPTS) c.delete();
        c.continue();
      };
      tx.oncomplete = () => resolve(rec);
      tx.onerror = () => reject(tx.error);
    });
  },

  // newest first, at most `limit`, optionally only one store's receipts (reads only what it returns)
  async getLatestReceipts(limit = this.MAX_RECEIPTS, shopId = null) {
    await this.ensureDb();
    return new Promise((resolve, reject) => {
      const out = [];
      const tx = this.db.transaction('cached_receipts', 'readonly');
      const req = tx.objectStore('cached_receipts').index('created_at').openCursor(null, 'prev');
      req.onsuccess = () => {
        const c = req.result;
        if (!c || out.length >= limit) return resolve(out);
        const v = c.value;
        if (!shopId || !v.shop_id || v.shop_id === shopId) out.push(v);
        c.continue();
      };
      req.onerror = () => reject(req.error);
    });
  },
  async getReceipts() { return this.getLatestReceipts(); },

  // Shift History Helpers (last MAX_SHIFTS shifts per store, cached for offline viewing - see Shift module)
  async getShiftHistory(shopId = null) {
    const all = await this.getAll('cash_shifts');
    return all.filter((x) => !shopId || !x.shop_id || x.shop_id === shopId)
      .sort((a, b) => new Date(b.opened_at) - new Date(a.opened_at));
  },

  // Adds / updates ONE shift in a single transaction and drops anything beyond the newest MAX_SHIFTS of that store.
  // `removeId` is the temporary id of a shift opened offline that has just received its real server id.
  // Names already known are never lost when a fresher copy arrives without them.
  async upsertShiftHistory(shift, removeId = null) {
    await this.ensureDb();
    return new Promise((resolve, reject) => {
      const tx = this.db.transaction('cash_shifts', 'readwrite');
      const store = tx.objectStore('cash_shifts');
      const req = store.getAll();
      req.onsuccess = () => {
        const list = req.result || [];
        const old = list.find((x) => x.id === shift.id) || (removeId ? list.find((x) => x.id === removeId) : null);
        const merged = { ...shift };
        if (old) ['opened_by_name', 'closed_by_name'].forEach((k) => { if (!merged[k] && old[k]) merged[k] = old[k]; });
        if (removeId && removeId !== shift.id) store.delete(removeId);
        store.put(merged);
        const sameShop = list.filter((x) => x.id !== shift.id && x.id !== removeId && x.shop_id === merged.shop_id);
        [merged, ...sameShop].sort((a, b) => new Date(b.opened_at) - new Date(a.opened_at))
          .slice(this.MAX_SHIFTS).forEach((x) => store.delete(x.id));
      };
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  },

  // Replaces one store's cached shifts with the newest MAX_SHIFTS just fetched (other stores are left alone).
  async replaceShiftHistory(shopId, rows) {
    await this.ensureDb();
    const fresh = (rows || []).slice(0, this.MAX_SHIFTS).map((r) => ({ ...r, shop_id: r.shop_id || shopId }));
    return new Promise((resolve, reject) => {
      const tx = this.db.transaction('cash_shifts', 'readwrite');
      const store = tx.objectStore('cash_shifts');
      const req = store.getAll();
      req.onsuccess = () => {
        const list = req.result || [];
        const keepIds = new Set(fresh.map((r) => r.id));
        list.forEach((x) => {
          // a shift still waiting to reach the server (temporary id) must survive a refresh from the server
          const pendingLocal = typeof x.id === 'string' && x.id.startsWith('local-');
          if ((x.shop_id === shopId || !x.shop_id) && !keepIds.has(x.id) && !pendingLocal) store.delete(x.id);
        });
        fresh.forEach((r) => {
          const old = list.find((x) => x.id === r.id);
          if (old) ['opened_by_name', 'closed_by_name'].forEach((k) => { if (!r[k] && old[k]) r[k] = old[k]; });
          store.put(r);
        });
      };
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  },
  async setShiftHistory(list) { return this.setAll('cash_shifts', (list || []).slice(0, this.MAX_SHIFTS)); },

  // Cash management figures per shift (server-side numbers only), so the screen can open at once and offline.
  async saveShiftReport(id, shopId, rep) {
    await this.ensureDb();
    return new Promise((resolve, reject) => {
      const tx = this.db.transaction('shift_reports', 'readwrite');
      const store = tx.objectStore('shift_reports');
      store.put({ id, shop_id: shopId || null, rep, at: Date.now() });
      const req = store.getAll();
      req.onsuccess = () => {
        (req.result || []).filter((x) => x.id !== id).sort((a, b) => b.at - a.at)
          .slice(this.MAX_REPORTS - 1).forEach((x) => store.delete(x.id));
      };
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  },
  async getShiftReport(id) { return this.getItem('shift_reports', id); },

  // Re-points any offline orders/refunds that were recorded against a locally-opened shift (a temporary
  // id used before that shift reached the server) to the real shift id once the open syncs successfully.
  async remapShiftId(oldId, newId) {
    if (!oldId || !newId || oldId === newId) return;
    for (const storeName of ['offline_orders', 'offline_refunds']) {
      const rows = await this.getAll(storeName);
      const affected = rows.filter((r) => r.shift_id === oldId);
      if (affected.length) {
        affected.forEach((r) => { r.shift_id = newId; });
        await this.putBatch(storeName, affected);
      }
    }
  },

  // Outbox Queue Helpers
  async getOutbox() { return this.getAll('outbox'); },
  async queueOutbox(actionType, payload) {
    const queueItem = {
      id: crypto.randomUUID(),
      type: actionType,
      payload: payload,
      created_at: new Date().toISOString()
    };
    return this.putItem('outbox', queueItem);
  },
  async removeOutboxItem(id) { return this.deleteItem('outbox', id); },
  async updateOutboxItem(item) { return this.putItem('outbox', item); },
  async removeShiftHistoryEntry(id) { return this.deleteItem('cash_shifts', id); }
};
