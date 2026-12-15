import { Net } from './net.js';
import { createClient } from 'https://cdn.jsdelivr.net/npm/@supabase/supabase-js/+esm';
import { CONFIG } from './config.js';
import { IDB } from './idb.js';
import { SyncEngine } from './sync.js';
import { StaffCache } from './staff-cache.js';

// A request on a weak or half-dead connection can hang for minutes. Every call to the server is cut off after
// 20 seconds (file uploads get longer) so screens fall back to what is on the device instead of freezing.
const REQUEST_TIMEOUT_MS = 20000;
const UPLOAD_TIMEOUT_MS = 90000;
function timeoutFetch(input, init = {}) {
  const url = typeof input === 'string' ? input : (input && input.url) || '';
  const limit = url.includes('/storage/v1/') ? UPLOAD_TIMEOUT_MS : REQUEST_TIMEOUT_MS;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), limit);
  // keep an abort signal the caller passed in working too
  if (init.signal) {
    if (init.signal.aborted) ctrl.abort();
    else init.signal.addEventListener('abort', () => ctrl.abort(), { once: true });
  }
  return fetch(input, { ...init, signal: ctrl.signal })
    .then((res) => { Net.markUp(); return res; }, (err) => {
      const timedOut = ctrl.signal.aborted && !(init.signal && init.signal.aborted);
      if (timedOut || !(err && err.name === 'AbortError')) Net.markDown();   // remembered: later actions skip the wait
      if (timedOut) throw new TypeError('Failed to fetch (timed out)');
      throw err;
    })
    .finally(() => clearTimeout(timer));
}

// Direct Supabase Client Initialization
export const supabase = createClient(CONFIG.SUPABASE_URL, CONFIG.SUPABASE_ANON_KEY, {
  auth: {
    persistSession: true,
    autoRefreshToken: true,
    detectSessionInUrl: true,
  },
  global: { fetch: timeoutFetch },
});

export const Auth = {
  currentUser: null,
  currentProfile: null,
  currentShop: null,
  lastRejection: '',

  getCurrencyForCountry(country) {
    const map = {
      'Kenya': 'KES',
      'Tanzania': 'TZS',
      'Uganda': 'UGX',
      'Rwanda': 'RWF',
      'Burundi': 'BIF',
      'South Sudan': 'SSP'
    };
    return map[country] || 'KES';
  },

  // Picks up rights an administrator changed in the back office. Returns true when something changed.
  async refreshAccessRole() {
    const p = this.currentProfile;
    if (!p || !p.role_id || !navigator.onLine) return false;
    try {
      const { data: roleRow } = await supabase.from('access_roles')
        .select('name, rights, pos_access, backoffice_access').eq('id', p.role_id).is('deleted_at', null).maybeSingle();
      if (!roleRow) return false;
      if (JSON.stringify(roleRow) === JSON.stringify(p.access_role || null)) return false;
      p.access_role = roleRow;
      localStorage.setItem(CONFIG.STORAGE_KEYS.AUTH_PROFILE, JSON.stringify(p));
      return true;
    } catch (e) {
      return false;
    }
  },

  async syncSession() {
    try {
      if (navigator.onLine) {
        const { data: { session }, error } = await supabase.auth.getSession();
        if (error || !session?.user) {
          return this.restoreCachedSession();
        }

        this.currentUser = session.user;
        this.lastRejection = '';

        // Fetch user profile and assigned shop (row-level security returns ONLY this user's own company)
        const { data: profile } = await supabase
          .from('profiles')
          .select('*, shops!shop_id(*)')   // explicit: employee_shops would otherwise make profiles->shops ambiguous
          .eq('id', this.currentUser.id)
          .maybeSingle();

        // Which store does this device work on?
        //  - company-wide people (administrators, employees with "all shops") can use any store of the company
        //  - employees given several stores can use those stores
        //  - everyone else uses the one store on their profile
        // The device keeps the store chosen at first setup, so the lock screen, the catalog and the sales always
        // belong to ONE store. Their profile is never changed; this only fills the in-memory copy.
        this.shopChoices = null;
        if (profile && profile.is_active !== false && profile.organization_id) {
          const wide = ['admin', 'owner'].includes(String(profile.role)) || profile.all_shops === true;
          let allowedIds = null;                       // null = every store of the company
          if (!wide) {
            allowedIds = [];
            try {
              const r = await supabase.from('employee_shops').select('shop_id').eq('user_id', profile.id);
              allowedIds = (r.data || []).map((x) => x.shop_id);
            } catch (e) { /* offline or not installed: only the main store */ }
            if (profile.shop_id && !allowedIds.includes(profile.shop_id)) allowedIds.push(profile.shop_id);
          }
          if (wide || allowedIds.length > 1 || !profile.shops) {
            let list = [];
            try {
              const r = await supabase.from('shops').select('*').eq('organization_id', profile.organization_id).order('name');
              list = r.data || [];
            } catch (e) { /* offline: handled below */ }
            if (allowedIds) list = list.filter((s) => allowedIds.includes(s.id));
            let wanted = null;
            try { wanted = JSON.parse(localStorage.getItem('qs_pos_shop') || 'null')?.id || null; } catch (e) { /* ignore */ }
            wanted = wanted || localStorage.getItem(CONFIG.STORAGE_KEYS.ACTIVE_SHOP);
            const shop = list.find((s) => s.id === wanted) || (list.length === 1 ? list[0] : null);
            if (shop) {
              profile.shops = shop;
              profile.shop_id = shop.id;
            } else if (list.length > 1) {
              this.shopChoices = list;
              this.lastRejection = 'Choose the store this device belongs to.';
              return null;                    // the sign-in screen asks which store, then syncs again
            }
          }
        }

        // No guessing: without an active profile attached to a company and a shop there is no access.
        // (The old code fell back to "the first shop in the database".)
        if (!profile || profile.is_active === false || !profile.organization_id || !profile.shops) {
          this.lastRejection = !profile
            ? 'Your account is not linked to a store yet. Contact your administrator.'
            : profile.is_active === false
              ? 'This account has been deactivated. Contact your administrator.'
              : 'No store is assigned to your account. Contact your administrator.';
          try { await supabase.auth.signOut(); } catch (e) { /* offline */ }
          this.currentUser = null;
          this.currentProfile = null;
          this.currentShop = null;
          localStorage.removeItem(CONFIG.STORAGE_KEYS.AUTH_USER);
          localStorage.removeItem(CONFIG.STORAGE_KEYS.AUTH_PROFILE);
          localStorage.removeItem(CONFIG.STORAGE_KEYS.ACTIVE_SHOP);
          return null;
        }

        // Catalog/customer caches belong to the SHOP (several staff share one tablet). A different shop => wipe.
        const cacheShop = localStorage.getItem('qs_pos_cache_shop');
        if (cacheShop && cacheShop !== profile.shops.id) {
          await IDB.clearReadCaches();
          localStorage.removeItem(CONFIG.STORAGE_KEYS.ACTIVE_CART);
          localStorage.removeItem('qs_pos_shift_cache');
        }
        localStorage.setItem('qs_pos_cache_shop', profile.shops.id);

        // The role's rights decide which menu items this person can open. Kept with the profile for offline use.
        try {
          if (profile.role_id && navigator.onLine) {
            const { data: roleRow } = await supabase.from('access_roles')
              .select('name, rights, pos_access, backoffice_access').eq('id', profile.role_id).is('deleted_at', null).maybeSingle();
            if (roleRow) profile.access_role = roleRow;
          }
        } catch (e) { /* roles not installed yet: the old behaviour applies */ }
        if (!profile.access_role) {
          try {
            const cached = JSON.parse(localStorage.getItem(CONFIG.STORAGE_KEYS.AUTH_PROFILE) || 'null');
            if (cached && cached.id === profile.id && cached.access_role) profile.access_role = cached.access_role;
          } catch (e) { /* ignore */ }
        }

        this.currentProfile = profile;
        this.currentShop = profile.shops;

        // Cache session identity locally for uninterrupted offline operation
        localStorage.setItem(CONFIG.STORAGE_KEYS.AUTH_USER, JSON.stringify(this.currentUser));
        if (this.currentProfile) {
          localStorage.setItem(CONFIG.STORAGE_KEYS.AUTH_PROFILE, JSON.stringify(this.currentProfile));
        }
        if (this.currentShop) {
          localStorage.setItem(CONFIG.STORAGE_KEYS.ACTIVE_SHOP, this.currentShop.id);
        }

        // keep the offline PIN list tidy (only this store's people) and in step with the back-office
        StaffCache.forgetOtherShops(this.currentShop.id);
        StaffCache.revalidate(supabase, this.currentShop.id).catch(() => {});

        // someone unlocked this device offline: they stay the active person, while the saved login is only used to sync
        this.applyOperator();

        // Refresh local IndexedDB catalog with current shop products
        if (this.currentShop?.id) {
          let haveCatalog = false;
          try { haveCatalog = (await IDB.getCatalog()).length > 0; } catch (e) { /* ignore */ }
          const refresh = this.refreshLocalCatalog(this.currentShop.id)
            .then(() => { SyncEngine.startBackgroundSync(); })
            .catch((e) => console.warn('[Auth] Catalog refresh failed:', e));
          if (!haveCatalog) {
            await refresh;                       // first time on this device: the catalog is needed before selling
          } else {
            // the saved catalog is shown at once; the fresh one arrives in the background
            refresh.then(() => window.dispatchEvent(new CustomEvent('qs:catalog-refreshed')));
          }
        }

        return { user: this.currentUser, profile: this.currentProfile, shop: this.currentShop };
      } else {
        return this.restoreCachedSession();
      }
    } catch (err) {
      console.warn('[Auth] Network error, restoring offline cached session:', err);
      return this.restoreCachedSession();
    }
  },

  restoreCachedSession() {
    try {
      const cachedUser = JSON.parse(localStorage.getItem(CONFIG.STORAGE_KEYS.AUTH_USER) || 'null');
      const cachedProfile = JSON.parse(localStorage.getItem(CONFIG.STORAGE_KEYS.AUTH_PROFILE) || 'null');

      if (cachedProfile || cachedUser) {
        this.currentUser = cachedUser;
        this.currentProfile = cachedProfile;

        // Only trust a shop that the server already confirmed for this exact person - from a prior
        // successful syncSession() (cachedProfile.shops), or from the allowed-shops list cached by
        // ShopSwitch, which is also only ever written from a server response (see shop-switch.js).
        // Never invent a placeholder shop: a shift or sale saved under a made-up id can never be
        // accepted when it syncs, and offline selling must not let that happen silently.
        let confirmedShop = cachedProfile?.shops || null;
        if (!confirmedShop) {
          const activeId = localStorage.getItem(CONFIG.STORAGE_KEYS.ACTIVE_SHOP);
          if (activeId) {
            try {
              const c = JSON.parse(localStorage.getItem('qs_pos_allowed_shops') || 'null');
              if (c && c.personId === cachedProfile?.id && Array.isArray(c.list)) {
                confirmedShop = c.list.find((s) => s.id === activeId) || null;
              }
            } catch (e) { /* ignore */ }
          }
        }

        if (!confirmedShop) {
          this.currentShop = null;
          this.lastRejection = 'Connect to the internet once to confirm your store before selling offline.';
          return null;   // same shape the online path returns when no store is confirmed yet
        }

        this.currentShop = confirmedShop;
        this.applyOperator();
        return { user: this.currentUser, profile: this.currentProfile, shop: this.currentShop };
      }
    } catch (e) {
      console.warn('[Auth] Error restoring offline session:', e);
    }
    return null;
  },

  // Offline unlock: the person who is working now. The Supabase login on the device (whoever signed in last)
  // is kept only so offline sales can be synced; every sale is recorded under the person who made it.
  applyOperator() {
    try {
      const op = JSON.parse(localStorage.getItem('qs_pos_operator') || 'null');
      if (!op?.id) return;
      const entry = StaffCache.get(op.id);
      const shopId = this.currentShop?.id || entry?.shop_id;
      if (!entry || (shopId && entry.shop_id !== shopId)) { localStorage.removeItem('qs_pos_operator'); return; }
      this.currentUser = { id: entry.id, email: entry.email };
      this.currentProfile = { ...entry.profile, shops: this.currentShop || entry.profile.shops };
      this.currentShop = this.currentShop || entry.profile.shops || null;
    } catch (e) { /* ignore */ }
  },

  async signIn(email, password) {
    localStorage.removeItem('qs_pos_operator');
    const { data, error } = await supabase.auth.signInWithPassword({ email, password });
    if (error) throw error;
    const state = await this.syncSession();
    if (!state) throw new Error(this.lastRejection || 'Sign-in could not be completed.');
    return data;
  },

  // Email + 4-digit PIN. The server checks the PIN (hashed, lockouts, throttling) and returns a one-time
  // token that is exchanged for a normal session, so row-level security applies exactly as with a password.
  // Lock screen: the device knows its store, the person only types their 4-digit PIN.
  async signInWithShopPin(shopId, pin) {
    return this._pinLogin({ action: 'login', shop_id: shopId, pin }, 'Incorrect PIN, or too many attempts. Please try again later.');
  },

  // Lock screen: online -> the server checks the PIN (and this device learns the person for offline use);
  // no connection -> the PIN is checked against what this device saved during an earlier online unlock.
  async unlockWithPin(shopId, pin) {
    if (navigator.onLine) {
      try {
        await this.signInWithShopPin(shopId, pin);
        return 'online';
      } catch (e) {
        if (!e.offline) throw e;      // the server answered (wrong PIN, locked...): show that
      }
    }
    await this.unlockOffline(shopId, pin);
    return 'offline';
  },

  // the message for a failed check against the PINs saved on this device
  localUnlockError(r) {
    if (r.reason === 'empty') return new Error('No PINs are saved on this device yet. Connect to the internet and unlock once with your PIN, then it will also work offline.');
    if (r.reason === 'locked') { const m = Math.max(1, Math.ceil((r.retryAfter || 60) / 60)); return new Error(`Too many wrong PINs. Try again in ${m} minute${m === 1 ? '' : 's'}.`); }
    if (r.reason === 'ambiguous') return new Error('Two employees share this PIN. Ask your manager to give one of you a different PIN.');
    return new Error('Incorrect PIN. (You are offline: only people who already unlocked once with internet can unlock.)');
  },

  // Checks the PIN against this device first, with no network at all, and lets the person in at once.
  // Returns the result of the check; { ok: true } means they are now the active person.
  async tryLocalUnlock(shopId, pin) {
    const r = await StaffCache.verify(shopId, pin);
    if (!r.ok) return r;
    const e = r.entry;
    localStorage.setItem('qs_pos_operator', JSON.stringify({ id: e.id }));
    this.currentUser = { id: e.id, email: e.email };
    this.currentProfile = e.profile;
    this.currentShop = e.profile.shops || this.currentShop;
    return r;
  },

  // After a fast local unlock, with internet: the server confirms the PIN and gives this person a real session.
  // Never blocks the screen. Returns { ok: true } | { ok: false, fatal: true } (PIN changed / account off) | { ok: false }.
  async upgradeSessionWithPin(shopId, pin) {
    if (!navigator.onLine) return { ok: false };
    try {
      await this.signInWithShopPin(shopId, pin);
      return { ok: true };
    } catch (e) {
      // wrong PIN or deactivated on the server: the saved copy on this device is out of date
      return { ok: false, fatal: e.kind === 'invalid', error: e };
    }
  },

  async unlockOffline(shopId, pin) {
    const r = await this.tryLocalUnlock(shopId, pin);
    if (!r.ok) throw this.localUnlockError(r);
    return true;
  },

  async _pinLogin(body, GENERIC) {
    let res;
    try {
      res = await fetch(`${CONFIG.SUPABASE_URL}/functions/v1/pin-auth`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          apikey: CONFIG.SUPABASE_ANON_KEY,
          // The caller is not signed in yet, so the anon key doubles as the Authorization token.
          // Supabase's platform gateway checks this header for a validly-signed JWT BEFORE our function
          // code runs; without it (even with "Verify JWT" off) some projects still 401 at the gateway,
          // which the browser reports as a generic network error, not as a 401 - indistinguishable from
          // "no internet". Sending it removes that failure mode regardless of the toggle's state.
          Authorization: `Bearer ${CONFIG.SUPABASE_ANON_KEY}`,
        },
        body: JSON.stringify(body),
      });
    } catch (e) {
      const offline = new Error('PIN sign-in needs an internet connection. Please try again when you are online.');
      offline.offline = true;
      throw offline;
    }
    const payload = await res.json().catch(() => ({}));

    if (payload.error === 'ambiguous' || payload.error === 'locked') {
      const err = new Error(payload.message || 'Please try again later.');
      err.kind = payload.error;
      throw err;
    }
    if (res.status === 404) {
      throw new Error('PIN sign-in is not set up on the server yet (the pin-auth function is not deployed).');
    }
    if ((res.status === 401 || res.status === 403) && !payload.error) {
      throw new Error('PIN sign-in is blocked by the server (Verify JWT must be switched off for the pin-auth function).');
    }
    if (res.status >= 500) throw new Error('Sign-in is temporarily unavailable. Please try again in a moment.');
    if (!res.ok || !payload.token_hash) {
      const err = new Error(payload.message || payload.error || GENERIC);
      if (res.status === 401 || res.status === 403 || res.status === 400) err.kind = 'invalid';   // the server says: not this PIN / not this person
      throw err;
    }

    const { error } = await supabase.auth.verifyOtp({ token_hash: payload.token_hash, type: 'magiclink' });
    if (error) throw new Error(GENERIC);

    localStorage.removeItem('qs_pos_operator');
    const state = await this.syncSession();
    if (!state) throw new Error(this.lastRejection || 'Sign-in could not be completed.');
    // this device can now unlock this person offline too
    try { await StaffCache.remember(this.currentProfile, body.pin); } catch (e) { console.warn('[StaffCache]', e); }
    return true;
  },

  async signUp(email, password, fullName, businessName, businessType, phone, country) {
    const { data, error } = await supabase.auth.signUp({
      email,
      password,
      options: {
        data: {
          full_name: fullName,
          business_name: businessName,
          business_type: businessType,
          phone: phone,
          country: country,
        },
      },
    });
    if (error) throw error;
    return data;
  },

  async verifySignUpOTP(email, token) {
    const { data, error } = await supabase.auth.verifyOtp({
      email,
      token,
      type: 'signup',
    });
    if (error) throw error;
    const state = await this.syncSession();
    if (!state) throw new Error(this.lastRejection || 'Your account is not ready yet. Please sign in again shortly.');
    return data;
  },

  async requestPasswordReset(email) {
    const { data, error } = await supabase.auth.resetPasswordForEmail(email);
    if (error) throw error;
    return data;
  },

  async verifyPasswordResetOTP(email, token) {
    const { data, error } = await supabase.auth.verifyOtp({
      email,
      token,
      type: 'recovery',
    });
    if (error) throw error;
    return data;
  },

  async updatePassword(newPassword) {
    const { data, error } = await supabase.auth.updateUser({ password: newPassword });
    if (error) throw error;
    return data;
  },

  async refreshLocalCatalog(shopId) {
    if (!navigator.onLine || !shopId) return;

    try {
      const [prodRes, catRes, custRes, invRes] = await Promise.all([
        supabase.from('products').select('*').eq('shop_id', shopId).eq('is_active', true),
        supabase.from('categories').select('*').or(`shop_id.eq.${shopId},shop_id.is.null`),
        supabase.from('customers').select('*').eq('shop_id', shopId),
        supabase.from('inventory').select('*').eq('shop_id', shopId)
      ]);

      if (invRes.data) {
        await IDB.setInventory(invRes.data);
      }

      if (prodRes.data) {
        const invMap = new Map((invRes.data || []).map((i) => [i.product_id, i.quantity_on_hand]));
        const enrichedProducts = prodRes.data.map((p) => ({
          ...p,
          image_url: p.image_url || null,
          stock_quantity: invMap.has(p.id) ? invMap.get(p.id) : (p.stock_quantity ?? 0)
        }));
        await IDB.setCatalog(enrichedProducts);
      }

      if (catRes.data) await IDB.setCategories(catRes.data);
      if (custRes.data) await IDB.setCustomers(custRes.data);

      localStorage.setItem(CONFIG.STORAGE_KEYS.LAST_SYNC_AT, new Date().toISOString());
    } catch (err) {
      console.warn('[Catalog] Refresh deferred (offline):', err.message);
    }
  },

  // "Lock terminal": the next cashier or staff member unlocks it with their own PIN. The shift stays open (it belongs
  // to the shop), the catalog stays cached and unsynced sales stay queued on the device.
  async signOut() {
    SyncEngine.destroy();
    try {
      await supabase.auth.signOut();
    } catch (e) {
      // Ignore network errors on signout
    }
    this.currentUser = null;
    this.currentProfile = null;
    this.currentShop = null;

    try { await IDB.clearReadCaches(); } catch (e) { /* ignore */ }

    localStorage.removeItem(CONFIG.STORAGE_KEYS.AUTH_USER);
    localStorage.removeItem(CONFIG.STORAGE_KEYS.AUTH_PROFILE);
    localStorage.removeItem(CONFIG.STORAGE_KEYS.ACTIVE_SHOP);
    localStorage.removeItem(CONFIG.STORAGE_KEYS.ACTIVE_SHIFT);
    localStorage.removeItem('qs_pos_operator');
    localStorage.removeItem('qs_pos_locked');

    window.location.reload();
  },
};
