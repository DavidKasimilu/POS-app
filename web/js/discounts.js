// Discount codes set up in Back Office > Discount plans (table discount_plans: promo_code, discount_type 'percentage' | 'fixed',
// discount_value, min_quantity, is_active). The ticket discount button accepts an amount OR one of these codes.
//
//   Discounts.refresh()                  fetch the shop's active codes, keep a copy for offline use
//   Discounts.find(code)                 -> { plan } | { error }   (asks the server when online, else uses the saved copy)
//   Discounts.amountFor(plan, totals)    -> money off this ticket
import { Auth, supabase } from './auth.js';

const KEY = 'qs_discount_codes';   // { [shopId]: { plans: [], at } }
const read = () => { try { return JSON.parse(localStorage.getItem(KEY) || '{}') || {}; } catch (e) { return {}; } };
const shopId = () => Auth.currentShop?.id || null;
const r2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
const norm = (c) => String(c || '').trim().toUpperCase();

async function fetchPlans(sid) {
  const { data, error } = await supabase.from('discount_plans').select('*')
    .eq('shop_id', sid).eq('is_active', true).is('deleted_at', null).not('promo_code', 'is', null);
  if (error) return null;
  const plans = data || [];
  const all = read();
  all[sid] = { plans, at: Date.now() };
  try { localStorage.setItem(KEY, JSON.stringify(all)); } catch (e) { /* storage full: live lookups still work */ }
  return plans;
}

export const Discounts = {
  async refresh() {
    const sid = shopId();
    if (!sid || !supabase || !navigator.onLine) return;
    try { await fetchPlans(sid); } catch (e) { /* offline: the saved copy keeps working */ }
  },

  async find(code) {
    const want = norm(code);
    const sid = shopId();
    if (!want || !sid) return { error: 'Enter an amount or a discount code.' };
    let plans = null;
    if (supabase && navigator.onLine) {
      try { plans = await fetchPlans(sid); } catch (e) { plans = null; }
    }
    if (!plans) plans = read()[sid]?.plans || null;
    if (!plans) return { error: navigator.onLine ? 'Could not check the code. Try again.' : 'Offline: connect once to load discount codes.' };
    const plan = plans.find((p) => norm(p.promo_code) === want && p.is_active !== false && !p.deleted_at);
    return plan ? { plan } : { error: 'That discount code is not valid.' };
  },

  // totals = Cart.getTotals() without the ticket discount: { subtotal, lineDiscount, itemCount }
  amountFor(plan, { subtotal, lineDiscount, itemCount }) {
    const need = Math.max(1, parseInt(plan.min_quantity, 10) || 1);
    if (itemCount < need) return { error: `This code needs at least ${need} item${need === 1 ? '' : 's'} on the ticket.` };
    const base = Math.max(0, subtotal - lineDiscount);
    const v = Number(plan.discount_value) || 0;
    const amount = plan.discount_type === 'percentage' ? r2(base * Math.min(100, v) / 100) : Math.min(base, r2(v));
    return amount > 0 ? { amount } : { error: 'This code gives no discount on this ticket.' };
  },
};
