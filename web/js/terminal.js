// This device as a registered POS terminal (Settings > POS devices in the back office).
//   - the first time the app is signed in on a phone it registers itself and gets its own name (POS 01, POS 02 ...);
//     the POS key (link) is still there for an administrator who made the POS in the back office first
//   - "Name device" renames the terminal here AND in the back office (rename)
//   - a heartbeat brings back a name changed in the back office, and the active / inactive status
import { CONFIG } from './config.js';
import { Auth, supabase } from './auth.js';

const KEY = 'qs_pos_terminal';
let timer = null;
let autoBusy = false;
let autoRetryAt = 0;

const platform = () => {
  const ua = navigator.userAgent || '';
  if (/android/i.test(ua)) return 'android';
  if (/iphone|ipad/i.test(ua)) return 'ios';
  return 'web';
};

function fingerprint() {
  let f = localStorage.getItem(CONFIG.STORAGE_KEYS.DEVICE_FINGERPRINT);
  if (!f) {
    f = (window.crypto?.randomUUID && window.crypto.randomUUID()) || `${Date.now()}-${Math.random().toString(16).slice(2)}`;
    try { localStorage.setItem(CONFIG.STORAGE_KEYS.DEVICE_FINGERPRINT, f); } catch (e) { /* storage unavailable */ }
  }
  return f;
}

const notify = () => window.dispatchEvent(new CustomEvent('qs:terminal-updated'));

export const Terminal = {
  fingerprint() { return fingerprint(); },

  get() {
    try { return JSON.parse(localStorage.getItem(KEY) || 'null'); } catch (e) { return null; }
  },
  save(t) {
    try { localStorage.setItem(KEY, JSON.stringify(t)); } catch (e) { /* ignore */ }
    notify();
  },
  clear() {
    try { localStorage.removeItem(KEY); } catch (e) { /* ignore */ }
    notify();
  },
  // What a shift records as the device it was opened on: the POS name and key ("POS 1 (QS12345678)"), never the browser
  // text. Back Office finds the terminal by the key, so the shift keeps showing the right POS after a rename.
  shiftLabel() {
    const t = this.get();
    if (!t || !t.name) return 'POS';
    return (t.pos_key ? `${t.name} (${t.pos_key})` : t.name).slice(0, 120);
  },
  displayName() {
    return this.get()?.name || 'POS';
  },
  isBlocked() {
    return this.get()?.is_active === false;
  },

  // Enter the POS key from Settings > POS devices (back office) once.
  async link(posKey) {
    const key = String(posKey || '').trim().toUpperCase();
    if (!/^QS\d{8}$/.test(key)) throw new Error('A POS key looks like QS12345678. Copy it from Settings > POS devices in the back office.');
    if (!navigator.onLine) throw new Error('Connect to the internet to register this device.');
    const { data, error } = await supabase.rpc('link_pos_terminal', {
      p_pos_key: key, p_fingerprint: fingerprint(), p_platform: platform(), p_app_version: CONFIG.APP_VERSION,
    });
    if (error) throw new Error(error.message);
    this.save({ ...data, pos_key: key, linked_at: new Date().toISOString() });
    return this.get();
  },

  // First sign-in on this phone: the back office gives it its own name (POS 01, POS 02 ...) and key, no typing needed.
  // The name can be changed later (rename). Quietly does nothing offline, before the SQL is installed, or when the
  // phone is already registered. A failed try is repeated after 5 minutes at the earliest.
  async autoRegister() {
    if (this.get() || autoBusy || !supabase || !navigator.onLine) return this.get();
    const shopId = Auth.currentShop?.id;
    if (!shopId || Date.now() < autoRetryAt) return null;
    autoBusy = true;
    try {
      const { data, error } = await supabase.rpc('register_pos_terminal_auto', {
        p_fingerprint: fingerprint(), p_shop_id: shopId, p_platform: platform(), p_app_version: CONFIG.APP_VERSION,
      });
      if (error || !data || !data.name) { autoRetryAt = Date.now() + 5 * 60000; return null; }
      this.save({ ...data, linked_at: new Date().toISOString() });
      if (data.created) window.dispatchEvent(new CustomEvent('qs:terminal-registered', { detail: { name: data.name } }));
      return this.get();
    } catch (e) {
      autoRetryAt = Date.now() + 5 * 60000;
      return null;
    } finally {
      autoBusy = false;
    }
  },

  // "Name device": the new name is written to the back office as well (and logged there).
  async rename(name) {
    const clean = String(name || '').trim();
    if (!clean) throw new Error('Enter a name for this device.');
    if (!navigator.onLine) throw new Error('Connect to the internet to rename this device.');
    const { data, error } = await supabase.rpc('rename_pos_terminal_from_device', { p_fingerprint: fingerprint(), p_name: clean });
    if (error) throw new Error(error.message);
    this.save({ ...this.get(), name: data?.name || clean });
    return this.get();
  },

  // Asks the back office: still registered? new name? active? Quietly does nothing offline / signed out.
  async heartbeat() {
    const cur = this.get();
    if (!cur) return this.autoRegister();          // not registered yet (or unlinked in the back office): get a name
    if (!navigator.onLine || !supabase) return cur;
    try {
      const { data, error } = await supabase.rpc('pos_terminal_heartbeat', { p_fingerprint: fingerprint(), p_app_version: CONFIG.APP_VERSION });
      if (error || !data) return cur;
      if (data.linked === false) { this.clear(); autoRetryAt = 0; return this.autoRegister(); }   // unlinked or deleted in the back office: a new name
      const next = { ...cur, name: data.name, shop_id: data.shop_id, is_active: data.is_active !== false };
      if (next.name !== cur.name || next.is_active !== cur.is_active) this.save(next);
      return next;
    } catch (e) {
      return cur;
    }
  },

  startHeartbeat() {
    this.heartbeat();
    if (timer) return;
    timer = setInterval(() => this.heartbeat(), 60000);
    document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') this.heartbeat(); });
    window.addEventListener('online', () => this.heartbeat());
  },
};
