// Device limit and subscription state, set by the developers (Developer dashboard) and checked here.
//  - After sign-in the device claims a "seat". If the business is over the number of devices it pays for, the device used
//    longest ago is signed out by the server.
//  - Every minute (and when the phone comes back online) the device asks "am I still signed in?". If not, it signs out
//    COMPLETELY: the admin's email and password are needed to set the POS up again. Sales that were saved on the phone
//    stay on it and are sent as soon as the admin has signed in again.
//  - A subscription that ended and whose grace days are over (or one a developer suspended) blocks NEW sales on the
//    phone; sales already saved keep syncing. No subscription at all = nothing is limited.
// If the server does not have the functions yet (SQL not run), this module does nothing at all.
import { supabase, Auth } from './auth.js';
import { Terminal } from './terminal.js';
import { UI } from './ui.js';

const SEEN_KEY = 'qs_pos_seat_seen';        // last time the server confirmed this device's seat
const NOTICE_KEY = 'qs_pos_seat_notice';    // message to show after a forced sign-out
const BILL_KEY = 'qs_pos_billing_state';    // last known subscription state (works offline)
const WARN_KEY = 'qs_pos_billing_warned';   // day the grace warning was last shown
const DEFAULT_OFFLINE_HOURS = 72;

let timer = null;
let missing = false;
let offlineHours = DEFAULT_OFFLINE_HOURS;
let lastBlockedToast = 0;

const read = (k) => { try { return JSON.parse(localStorage.getItem(k) || 'null'); } catch (e) { return null; } };
const write = (k, v) => { try { localStorage.setItem(k, JSON.stringify(v)); } catch (e) { /* storage unavailable */ } };
const isMissing = (error) => error && (error.code === 'PGRST202' || /could not find the function|schema cache/i.test(error.message || ''));
const dayText = (iso) => { try { return new Date(iso).toLocaleDateString('en-GB', { day: '2-digit', month: 'short', year: 'numeric' }); } catch (e) { return ''; } };

export const Seats = {
  // call once a person is signed in on this device
  async claim() {
    const shop = Auth.currentShop;
    if (missing || !supabase || !shop?.id || !navigator.onLine) return;
    try {
      const { data, error } = await supabase.rpc('claim_pos_seat', {
        p_shop: shop.id, p_fingerprint: Terminal.fingerprint(), p_name: Terminal.get()?.name || null,
      });
      if (isMissing(error)) { missing = true; return; }
      if (error || !data) return;
      write(SEEN_KEY, Date.now());
      this.applyBilling(data.billing);
      this.loadPolicy();
    } catch (e) { /* offline or blocked: the next check tries again */ }
  },

  async loadPolicy() {
    try {
      const { data } = await supabase.rpc('platform_client_policy');
      const h = Number(data?.offline_seat_hours);
      if (h >= 1) offlineHours = h;
    } catch (e) { /* keeps the default */ }
  },

  // "am I still signed in?"
  async check() {
    const shop = Auth.currentShop;
    if (missing || !supabase || !shop?.id) return;
    if (!navigator.onLine) { this.applyOfflineRule(); return; }
    try {
      const { data, error } = await supabase.rpc('seat_status', { p_shop: shop.id, p_fingerprint: Terminal.fingerprint() });
      if (isMissing(error)) { missing = true; return; }
      if (error || !data) return;
      if (data.valid === false) { await this.forceSignOut(); return; }
      write(SEEN_KEY, Date.now());
      window.__qsOfflineExpired = false;
      this.applyBilling(data.billing);
    } catch (e) { this.applyOfflineRule(); }
  },

  // a phone that stayed offline longer than the limit must reconnect before it sells again (earlier sales are kept and sync later)
  applyOfflineRule() {
    const seen = Number(localStorage.getItem(SEEN_KEY) || 0);
    window.__qsOfflineExpired = !!seen && (Date.now() - seen) > offlineHours * 3600 * 1000;
    this.refreshBlock();
  },

  applyBilling(b) {
    if (!b || typeof b !== 'object') return;
    write(BILL_KEY, { ...b, at: Date.now() });
    this.refreshBlock();
    if (b.state === 'grace') {
      const today = new Date().toDateString();
      if (localStorage.getItem(WARN_KEY) !== today) {
        try { localStorage.setItem(WARN_KEY, today); } catch (e) { /* ignore */ }
        UI.toast(`The subscription ended on ${dayText(b.ends_at)}. Renew by ${dayText(b.grace_ends_at)} to keep selling.`);
      }
    }
  },

  refreshBlock() {
    const b = read(BILL_KEY);
    const stateBlocks = !!b && ['read_only', 'suspended', 'cancelled'].includes(b.state);
    // the grace days run on the clock too: a phone that has been offline since before the end date still ends up blocked
    const clockBlocks = !!b && b.grace_ends_at && Date.now() > new Date(b.grace_ends_at).getTime() && b.state !== 'none' && b.state !== 'suspended' && b.state !== 'cancelled';
    window.__qsBillingBlocked = stateBlocks || clockBlocks || !!window.__qsOfflineExpired;
    window.__qsBillingMessage = window.__qsOfflineExpired
      ? 'This phone has been offline for too long. Connect to the internet to continue selling. Sales already saved on it will still sync.'
      : (b && b.state === 'suspended' ? 'This business account is suspended. Contact support to continue selling.'
        : 'The subscription has ended. Contact your administrator to renew it. Sales already saved on this phone will still sync.');
  },

  // refused sale attempt: one clear message, not one per tap
  notifyBlocked() {
    if (Date.now() - lastBlockedToast < 4000) return;
    lastBlockedToast = Date.now();
    UI.alert(window.__qsBillingMessage || 'New sales are not allowed right now.', { title: 'Selling is paused' });
  },

  // Complete sign-out of this device. Saved sales and the outbox stay on the phone and sync after the admin signs in again.
  async forceSignOut() {
    write(NOTICE_KEY, 'This device was signed out because another device signed in and your device limit was reached. Sign in with the admin email and password to set this POS up again.');
    ['qs_pos_shop', 'qs_pos_operator', 'qs_pos_locked', 'qs_pos_allowed_shops', 'qs_pos_cache_shop', 'qs_pos_staff_cache', 'qs_pos_offline_pin_lock', SEEN_KEY, BILL_KEY]
      .forEach((k) => { try { localStorage.removeItem(k); } catch (e) { /* ignore */ } });
    window.__qsBillingBlocked = false;
    await Auth.signOut();          // signs out of the server, clears the sign-in and reloads to the sign-in screen
  },

  // shown once after the reload that follows a forced sign-out
  showPendingNotice() {
    const msg = read(NOTICE_KEY);
    if (!msg) return;
    try { localStorage.removeItem(NOTICE_KEY); } catch (e) { /* ignore */ }
    setTimeout(() => UI.alert(msg, { title: 'Signed out' }), 400);
  },

  // a manual, normal sign-out frees the seat for another device
  async release() {
    try {
      const shop = Auth.currentShop;
      if (!missing && shop?.id && navigator.onLine) await supabase.rpc('release_pos_seat', { p_shop: shop.id, p_fingerprint: Terminal.fingerprint() });
    } catch (e) { /* ignore */ }
  },

  start() {
    this.showPendingNotice();
    this.refreshBlock();
    this.claim().then(() => this.check());
    if (timer) return;
    timer = setInterval(() => this.check(), 60000);
    document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') this.check(); });
    window.addEventListener('online', () => this.check());
    window.addEventListener('qs:billing-blocked', () => this.notifyBlocked());
  },
};
