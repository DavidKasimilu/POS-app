// Charges (service charge, packaging, delivery ...) as set up in Back Office > Settings > Taxes / charges.
//
//   Charges.refresh()                 fetch the shop's active charges + charge settings, keep a copy for offline use
//   Charges.compute(base)             what to add to a ticket: { amount, tax, lines:[{id,name,amount}] }
//   Charges.manual()                  the charges the cashier switches on/off per sale
//   Charges.toggle(id) / reset()      cashier choice for the current ticket
//
// Each charge says how it behaves (set in the Back Office, nothing is forced):
//   apply_mode  'auto' = always added   |  'manual' = cashier ticks it per sale
//   amount_type 'percent' (rate = %)    |  'fixed'  (rate = amount)
//   calc_basis  'before_tax' = % of (sub total - discounts)  |  'after_tax' = % of that + product tax
//   taxable     the charge itself carries the ticket's average product tax rate
// Business-wide (the small gear in the Back Office charges screen): manual_default_on, round_whole, min_subtotal.
import { Auth, supabase } from './auth.js';

const KEY = 'qs_charges';   // { [shopId]: { charges: [], settings: {}, at } }
const read = () => { try { return JSON.parse(localStorage.getItem(KEY) || '{}') || {}; } catch (e) { return {}; } };
const shopId = () => Auth.currentShop?.id || null;
const r2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
const DEFAULTS = { manual_default_on: false, round_whole: false, min_subtotal: 0 };

// the charge lines of a saved order (works for orders saved before charges existed: none)
export function chargeLinesOf(order) {
  let d = order?.charge_details;
  if (typeof d === 'string') { try { d = JSON.parse(d); } catch (e) { d = null; } }
  if (Array.isArray(d) && d.length) return d.filter((l) => Number(l.amount) > 0);
  return Number(order?.charge_amount) > 0 ? [{ name: 'Charges', amount: Number(order.charge_amount) }] : [];
}

let chosen = null;          // Set of manual charge ids ticked for the current ticket (null = not touched yet: use the default)

export const Charges = {
  async refresh() {
    const sid = shopId();
    if (!sid || !supabase || !navigator.onLine) return;
    try {
      const [c, s] = await Promise.all([
        supabase.from('store_taxes').select('*').eq('shop_id', sid).eq('tax_type', 'charge').eq('is_active', true),
        supabase.from('charge_settings').select('settings').eq('shop_id', sid).maybeSingle(),
      ]);
      if (c.error) return;                       // keep the copy we already have
      const all = read();
      all[sid] = { charges: c.data || [], settings: (!s.error && s.data?.settings) || {}, at: Date.now() };
      localStorage.setItem(KEY, JSON.stringify(all));
      window.dispatchEvent(new CustomEvent('qs:charges-refreshed'));
    } catch (e) { /* offline: the saved copy keeps working */ }
  },

  settings() { return { ...DEFAULTS, ...(read()[shopId()]?.settings || {}) }; },
  list() { return (read()[shopId()]?.charges || []).filter((c) => Number(c.rate) > 0); },
  manual() { return this.list().filter((c) => c.apply_mode === 'manual'); },

  isOn(c) {
    if (c.apply_mode !== 'manual') return true;
    if (chosen === null) return !!this.settings().manual_default_on;
    return chosen.has(c.id);
  },
  toggle(id) {
    if (chosen === null) chosen = new Set(this.settings().manual_default_on ? this.manual().map((c) => c.id) : []);
    if (chosen.has(id)) chosen.delete(id); else chosen.add(id);
  },
  reset() { chosen = null; },

  // base = { subtotal, discount, tax }   (discount = all discounts, tax = product tax already worked out)
  compute({ subtotal, discount, tax }) {
    const out = { amount: 0, tax: 0, lines: [] };
    const net = Math.max(0, subtotal - discount);
    const st = this.settings();
    if (net <= 0 || net < Number(st.min_subtotal || 0)) return out;
    const effTax = net > 0 ? tax / net : 0;
    for (const c of this.list()) {
      if (!this.isOn(c)) continue;
      const rate = Number(c.rate) || 0;
      let amt = c.amount_type === 'fixed' ? rate : (c.calc_basis === 'after_tax' ? net + tax : net) * rate / 100;
      amt = st.round_whole ? Math.round(amt) : r2(amt);
      if (amt <= 0) continue;
      out.amount += amt;
      if (c.taxable) out.tax += r2(amt * effTax);
      out.lines.push({ id: c.id, name: c.name, amount: amt });
    }
    out.amount = r2(out.amount);
    out.tax = r2(out.tax);
    return out;
  },
};
