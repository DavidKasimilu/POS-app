// Shop settings from Back Office > Settings (table store_settings), kept on this phone for offline use.
//
//   StoreSettings.refresh()        fetch this shop's settings (online), keep a copy; fires 'qs:store-settings-refreshed'
//   StoreSettings.feature(key)     true / false: a switch under Back Office > Settings (open_orders, shift_management ...)
//   StoreSettings.features()       all switches
//   StoreSettings.software()       Back Office > Business settings > Software setup (auto_print_receipt, sound_effects ...)
//   StoreSettings.qr()             Back Office > Business settings > Print QR code in receipt
//   StoreSettings.payMethods()     Back Office > Payment types > Accepted on POS devices: { cash, mpesa, card } (all on until switched off)
//   StoreSettings.enabledPayMethods()  the keys that are on, e.g. ['cash','card'] (never empty)
//   StoreSettings.addon('email')   Developer dashboard add-ons. false ONLY when a developer switched it off for this business
//   StoreSettings.has()            true once this shop's settings were fetched at least once
//
// Phase 1 only fetches and stores them. Nothing in the POS changes behaviour because of them yet;
// later phases read them from here. A shop that never saved a setting gets {} and everything works as before.
import { Auth, supabase } from './auth.js';

const KEY = 'qs_store_settings';   // { [shopId]: { features, software_setup, qr_receipt_config, payment_methods, addons, at } }
const PAY_KEYS = ['cash', 'mpesa', 'card'];
const read = () => { try { return JSON.parse(localStorage.getItem(KEY) || '{}') || {}; } catch (e) { return {}; } };
const shopId = () => Auth.currentShop?.id || null;
const mine = () => read()[shopId()] || null;

export const StoreSettings = {
  async refresh() {
    const sid = shopId();
    if (!sid || !supabase || !navigator.onLine) return;
    try {
      let { data, error } = await supabase
        .from('store_settings')
        .select('features, software_setup, qr_receipt_config, payment_methods')
        .eq('shop_id', sid)
        .maybeSingle();
      if (error) {                               // the payment_methods column may not exist yet (SQL 14 not run): ask without it
        ({ data, error } = await supabase.from('store_settings').select('features, software_setup, qr_receipt_config').eq('shop_id', sid).maybeSingle());
      }
      if (error) return;                         // table not created yet / no access: keep the copy we have
      // add-ons of this business (Developer dashboard). If the function is missing or fails, keep what we already knew.
      let addons = null;
      try {
        const r = await supabase.rpc('shop_addons', { p_shop: sid });
        if (!r.error && r.data && typeof r.data === 'object') addons = r.data;
      } catch (e) { /* keep the saved copy */ }
      const all = read();
      all[sid] = {
        features: data?.features || {},
        software_setup: data?.software_setup || {},
        qr_receipt_config: data?.qr_receipt_config || {},
        payment_methods: data?.payment_methods ?? all[sid]?.payment_methods ?? {},
        addons: addons ?? all[sid]?.addons ?? {},
        at: Date.now(),
      };
      localStorage.setItem(KEY, JSON.stringify(all));
      window.dispatchEvent(new CustomEvent('qs:store-settings-refreshed'));
    } catch (e) { /* offline: the saved copy keeps working */ }
  },

  has() { return !!mine(); },
  features() { return { ...(mine()?.features || {}) }; },
  feature(key) { return !!mine()?.features?.[key]; },
  software() { return { ...(mine()?.software_setup || {}) }; },
  qr() { return { ...(mine()?.qr_receipt_config || {}) }; },
  payMethods() {
    const m = mine()?.payment_methods || {};
    return Object.fromEntries(PAY_KEYS.map((k) => [k, m[k] !== false]));
  },
  enabledPayMethods() {
    const m = this.payMethods();
    const on = PAY_KEYS.filter((k) => m[k]);
    return on.length ? on : PAY_KEYS.slice();   // all switched off can never happen from Back Office; if it does, do not lock the till
  },
  addon(key) { return mine()?.addons?.[key] !== false; },
};
