// Switch store from the drawer (next to the store name).
// Shows every store this person may work in: all stores of the company for administrators and for employees
// given "all shops", otherwise the stores chosen for them in the back office (Employees > Shops).
// The device keeps its own store as the default: locking the terminal or signing in again returns to it.
import { Auth, supabase } from './auth.js';
import { SyncEngine } from './sync.js';
import { Cart } from './cart.js';
import { Shift } from './shift.js';
import { CONFIG } from './config.js';
import { UI } from './ui.js';
import { pickOption } from './settings-ui.js';

const KEY = 'qs_pos_allowed_shops';

const personId = () => Auth.currentProfile?.id || Auth.currentUser?.id || null;

function readCache() {
  try {
    const c = JSON.parse(localStorage.getItem(KEY) || 'null');
    return c && c.personId === personId() && Array.isArray(c.list) ? c.list : [];
  } catch (e) { return []; }
}

async function fetchAllowed() {
  const id = personId();
  if (!id || !navigator.onLine) return null;
  const { data: me } = await supabase.from('profiles').select('role, shop_id, all_shops, organization_id').eq('id', id).maybeSingle();
  if (!me || !me.organization_id) return null;

  const wide = ['admin', 'owner'].includes(String(me.role)) || me.all_shops === true;
  let allowed = null;                       // null = every store of the company
  if (!wide) {
    const r = await supabase.from('employee_shops').select('shop_id').eq('user_id', id);
    allowed = (r.data || []).map((x) => x.shop_id);
    if (me.shop_id && !allowed.includes(me.shop_id)) allowed.push(me.shop_id);
  }
  const { data: shops } = await supabase.from('shops').select('*').eq('organization_id', me.organization_id).order('name');
  let list = shops || [];
  if (allowed) list = list.filter((s) => allowed.includes(s.id));
  return list;
}

async function switchTo(shop) {
  if (!shop || shop.id === Auth.currentShop?.id) return;
  if (!navigator.onLine) { await UI.alert('Connect to the internet to switch store.'); return; }
  if (Cart.items && Cart.items.length) {
    if (!await UI.confirm(`Switching to ${shop.name} clears the sale in progress. Continue?`, { okLabel: 'Switch' })) return;
  }
  await Cart.clearTicket(false);
  UI.toast(`Opening ${shop.name}...`);

  SyncEngine.destroy();
  Auth.currentShop = shop;
  if (Auth.currentProfile) { Auth.currentProfile.shop_id = shop.id; Auth.currentProfile.shops = shop; }
  try { localStorage.setItem(CONFIG.STORAGE_KEYS.ACTIVE_SHOP, shop.id); } catch (e) { /* ignore */ }

  await Auth.refreshLocalCatalog(shop.id);      // that store's products, categories, customers and stock
  SyncEngine.startBackgroundSync();
  await Shift.refresh();                          // every store has its own shift
  window.dispatchEvent(new CustomEvent('qs:shop-switched', { detail: { shop } }));
}

export const ShopSwitch = {
  options() { return readCache(); },

  // refresh the list of stores (online); the last list is kept for offline use
  async refreshList() {
    try {
      const list = await fetchAllowed();
      if (list) localStorage.setItem(KEY, JSON.stringify({ personId: personId(), list }));
    } catch (e) { /* keep the cached list */ }
    return readCache();
  },

  async open() {
    const list = readCache();
    if (list.length < 2) return;
    const v = await pickOption('Switch store', list.map((s) => ({ value: s.id, label: s.name })), Auth.currentShop?.id);
    if (v) await switchTo(list.find((s) => s.id === v));
  },
};
