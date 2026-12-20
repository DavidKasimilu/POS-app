import { IDB } from './idb.js';
import { SyncEngine } from './sync.js';
import { CONFIG } from './config.js';
import { Router } from './router.js';
import { Auth, supabase } from './auth.js';
import { Cart } from './cart.js';
import { Shift, showNotice } from './shift.js';
import { withTimeout, nameFor } from './shift-report.js';
import { Net } from './net.js';
import { CashMgmt } from './cash-mgmt.js';
import { Currency } from './currency.js';
import { Prefs, Device } from './prefs.js';
import { printReceipt, printTestReceipt, printHtmlDoc } from './receipt.js';
import { Checkout } from './checkout.js';
import { openShareDialog } from './share.js';
import { Customers } from './customers.js';
import { UI } from './ui.js';
import { StaffCache } from './staff-cache.js';
import { Terminal } from './terminal.js';
import { Seats } from './seats.js';
import { Scanner } from './scanner.js';
import { CatalogUI } from './catalog-ui.js';
import { SettingsUI } from './settings-ui.js';
import { ShopSwitch } from './shop-switch.js';
import { PosLayout } from './pos-layout.js';
import { ReceiptDesign } from './receipt-design.js';
import { Charges, chargeLinesOf } from './charges.js';
import { Discounts } from './discounts.js';
import { StoreSettings } from './store-settings.js';

let pendingEmail = '';
let currentCustomizingProduct = null;
let customDiscountMode = 'pct';
let editingLineIndex = null;     // a ticket line being changed on the item screen (null = adding a new item)
let catalogSearchQuery = '';
let productsList = [];
let categoriesList = [];
let isMultiSelectMode = false;
let selectedBatchIds = new Set();
let pinEntryBuffer = '';
// "Lock terminal" signs the current person out and shows the dial pad. A cashier or staff member unlocks it with
// their own 4-digit PIN (checked on the server, stored hashed). Managers and admins have no PIN: they use Exit.
const LOCK_FLAG = 'qs_pos_locked';
const getStoredShop = () => { try { return JSON.parse(localStorage.getItem('qs_pos_shop') || 'null'); } catch (e) { return null; } };
let lockBusy = false;
// Once this device has been set up (password sign-in), every fresh launch of the app opens on the dial pad.
// UNLOCKED_FLAG lives in sessionStorage: it survives the reload that follows a PIN unlock, but not closing the app.
const UNLOCKED_FLAG = 'qs_pos_unlocked_this_launch';
function hasSavedLogin() {
  try {
    for (let i = 0; i < localStorage.length; i++) {
      const k = localStorage.key(i);
      if (/^sb-.*-auth-token$/.test(k) && localStorage.getItem(k)) return true;   // Supabase keeps the login here until sign-out
    }
  } catch (e) { /* ignore */ }
  return false;
}
// the launch splash (logo + tagline) stays up for at least 1.4 s, then fades out
function removeBootCover() {
  const c = document.getElementById('boot-cover');
  if (!c) return;
  const wait = Math.max(0, 1400 - performance.now());
  setTimeout(() => { c.style.opacity = '0'; setTimeout(() => c.remove(), 260); }, wait);
}

document.addEventListener('DOMContentLoaded', async () => {
  Router.init();

  bindNavigationEvents();
  bindAuthFlows();
  bindTerminalActions();
  bindDrawerModules();
  bindLiveSyncEvents();
  bindImageUploader();
  bindSecurityPinPad();

  if (window.lucide) window.lucide.createIcons();

  if ('serviceWorker' in navigator) {
    navigator.serviceWorker.register('./sw.js', { scope: './' }).catch(console.warn);
  }

  try {
    await IDB.init();
  } catch (err) {
    console.warn('[IDB] Warning:', err);
  }

  const updateOnlineStatus = (isOnline) => {
    const offlineIcon = document.getElementById('appbar-offline-icon');
    if (offlineIcon) offlineIcon.style.display = isOnline ? 'none' : 'inline-flex';
  };

  SyncEngine.init(updateOnlineStatus);
  updateOnlineStatus(navigator.onLine);

  try {
    const freshLaunch = sessionStorage.getItem(UNLOCKED_FLAG) !== '1';
    if (freshLaunch && getStoredShop()?.id && hasSavedLogin()) localStorage.setItem(LOCK_FLAG, '1');
    if (localStorage.getItem(LOCK_FLAG) === '1') {
      if (getStoredShop()?.id) {
        Auth.syncSession().catch(() => {});   // keep syncing offline sales in the background while locked
        showPinLock();
        return;
      }
      localStorage.removeItem(LOCK_FLAG);   // the device no longer knows its store: use the normal sign-in
    }
    // Fast launch: the person, store, rights and catalog saved on this device are shown at once;
    // the server check and the fresh data arrive behind the screen.
    const saved = Auth.restoreCachedSession();
    if (saved?.user && saved.profile && saved.shop?.id && saved.shop.id !== 'offline_shop') {
      bootTerminal();
      Auth.syncSession().then((state) => {
        if (!state) { window.location.reload(); return; }          // the server no longer accepts this login
        paintDrawer();
        applyRoleAccess();
        Currency.applyLabels();
      }).catch(() => {});
    } else {
      const session = await Auth.syncSession();
      if (session?.user) bootTerminal();
      else Router.navigate('splash', false);
    }
  } catch (err) {
    Router.navigate('splash', false);
  } finally {
    removeBootCover();
  }
});

// =========================================================================
// Security PIN & Screen Lock Management
// =========================================================================
function updatePinDots() {
  document.querySelectorAll('.pin-dot').forEach((dot, idx) => dot.classList.toggle('filled', idx < pinEntryBuffer.length));
}

function resetPinEntry() {
  pinEntryBuffer = '';
  updatePinDots();
}

function bindSecurityPinPad() {
  document.querySelectorAll('.pin-key-btn[data-key]').forEach((btn) => {
    btn.onclick = (e) => {
      e.preventDefault();
      if (lockBusy || pinEntryBuffer.length >= 4) return;
      pinEntryBuffer += btn.dataset.key;
      updatePinDots();
      if (pinEntryBuffer.length === 4) setTimeout(verifyPinCode, 120);
    };
  });

  const btnClear = document.getElementById('btn-pin-clear');
  if (btnClear) btnClear.onclick = () => { if (!lockBusy) resetPinEntry(); };

  const btnBack = document.getElementById('btn-pin-backspace');
  if (btnBack) btnBack.onclick = () => { if (lockBusy) return; pinEntryBuffer = pinEntryBuffer.slice(0, -1); updatePinDots(); };
}

// Store picker for a company-wide administrator signing in on a new device (first setup only)
function chooseShop(list) {
  return new Promise((resolve) => {
    const wrap = document.createElement('div');
    wrap.style.cssText = 'position:fixed;inset:0;z-index:30000;background:rgba(0,0,0,.5);display:flex;align-items:center;justify-content:center;padding:24px;';
    const card = document.createElement('div');
    card.style.cssText = 'background:#fff;border-radius:10px;width:100%;max-width:340px;max-height:80%;overflow:auto;padding:18px;';
    card.innerHTML = '<div style="font-weight:800;font-size:1.05rem;margin-bottom:4px;">Which store is this device for?</div>' +
      '<div style="font-size:.85rem;color:#64748b;margin-bottom:12px;">This tablet or phone will work for the store you choose.</div>';
    const done = (v) => { wrap.remove(); resolve(v); };
    list.forEach((shop) => {
      const b = document.createElement('button');
      b.type = 'button';
      b.textContent = shop.name || 'Store';
      b.style.cssText = 'display:block;width:100%;text-align:left;padding:14px;margin-bottom:8px;border:1px solid #cbd5e1;border-radius:8px;background:#f8fafc;font-size:1rem;font-weight:600;color:#0f172a;';
      b.onclick = () => done(shop);
      card.appendChild(b);
    });
    const cancel = document.createElement('button');
    cancel.type = 'button';
    cancel.textContent = 'Cancel';
    cancel.style.cssText = 'display:block;width:100%;padding:12px;border:0;background:none;color:#64748b;font-size:.95rem;';
    cancel.onclick = () => done(null);
    card.appendChild(cancel);
    wrap.appendChild(card);
    document.body.appendChild(wrap);
  });
}

// Android back button (the native bridge calls this). Returns true when the app handled it.
// The dial pad is the last screen: back from there leaves the app, and nothing ever goes back to the sign-in screen.
window.QS_onBack = function () {
  const lock = document.getElementById('screen-pin-lock');
  if (lock && !lock.classList.contains('hidden')) return false;          // dial pad -> exit
  const drawer = document.getElementById('side-drawer');
  if (drawer?.classList.contains('active')) {                            // close the menu first
    drawer.classList.remove('active');
    document.getElementById('drawer-backdrop')?.classList.remove('active');
    return true;
  }
  const open = document.querySelector('.pop-menu:not(.hidden), .overflow-menu-popup:not(.hidden)');
  if (open) { open.classList.add('hidden'); return true; }
  const dialogOpen = document.querySelector('.qs-dialog-backdrop');                       // info / choice dialogs
  if (dialogOpen) { dialogOpen.click(); return true; }                                  // choice / info dialogs close; alerts wait for OK
  // sale pages that open on top of the sales screen, topmost first
  const sheet = document.querySelector('.m-sheet-backdrop');                            // photo / category sheets
  if (sheet) { sheet.click(); return true; }
  const rvShown = document.getElementById('screen-receipt-view');                       // a receipt opened from a customer's history
  if (rvShown && !rvShown.classList.contains('hidden') && (rvShown.style.zIndex || rvShown.parentElement?.id !== 'screen-sales')) { document.getElementById('btn-rv-back')?.click(); return true; }
  const sale = [
    ['screen-paid', null], ['modal-add-customer', 'cf-back'], ['modal-customer-history', 'ch-back'], ['modal-customer-profile', 'cp-close'], ['modal-customer', 'btn-close-customer'],
    ['screen-split', 'btn-split-back'], ['screen-payment', 'btn-pay-back'],
    ['modal-item-customizer', 'btn-close-customizer'], ['screen-ticket', 'vt-back'],
  ];
  for (const [id, closeId] of sale) {
    const el = document.getElementById(id);
    if (el && !el.classList.contains('hidden')) {
      if (closeId) document.getElementById(closeId)?.click();             // 'paid' has no back: start a new sale instead
      return true;
    }
  }
  const subs = [...document.querySelectorAll('.qs-sub-screen:not(.hidden)')];             // product / category pages
  if (subs.length) { subs[subs.length - 1].querySelector('[data-sub-back]')?.click(); return true; }
  const view = Router.current;
  if (view === 'settings' && SettingsUI.back()) return true;                              // settings sub pages
  if (['sales', 'products', 'inventory', 'settings'].includes(view)) {   // sub screens -> back to the POS
    Router.navigate('pos', false);
    return true;
  }
  return false;                                                          // POS / sign-in -> exit
};

async function verifyPinCode() {
  if (lockBusy) return;
  const pin = pinEntryBuffer;
  const shop = getStoredShop();
  if (pin.length !== 4) return;
  if (!shop?.id) {
    await Auth.signOut();
    return;
  }
  lockBusy = true;
  try {
    // 1) This device already knows the person: the PIN is checked here, with no network, and they are in at once.
    const local = await Auth.tryLocalUnlock(shop.id, pin);
    if (local.ok) {
      const personId = local.entry.id;
      enterAfterUnlock();
      // The server confirms the PIN behind the screen (and refreshes rights and the catalog). Selling is never held up.
      Auth.upgradeSessionWithPin(shop.id, pin).then((r) => {
        if (r.ok) { paintDrawer(); applyRoleAccess(); return; }
        if (r.fatal) {
          // the PIN was changed or the account switched off since this device saved it
          StaffCache.forget(personId);
          localStorage.removeItem('qs_pos_operator');
          localStorage.setItem(LOCK_FLAG, '1');
          sessionStorage.removeItem(UNLOCKED_FLAG);
          showPinLock();
          UI.alert('Your PIN was changed or your account is switched off. Enter your new PIN, or ask your manager.');
        }
      });
      return;
    }

    // 2) Not known on this device yet (first unlock) or the PIN is new: the server checks it.
    if (!navigator.onLine) throw Auth.localUnlockError(local);
    await Auth.signInWithShopPin(shop.id, pin);
    enterAfterUnlock();
  } catch (err) {
    resetPinEntry();
    const wrap = document.getElementById('pin-dots-wrap');
    wrap.classList.remove('shake'); void wrap.offsetWidth; wrap.classList.add('shake');
    Device.warn();
    lockBusy = false;
    await UI.alert(err.message || 'Incorrect PIN. Please try again.');
  }
}

// Opens the app for the person who just unlocked, in place (no page reload).
async function enterAfterUnlock() {
  localStorage.removeItem(LOCK_FLAG);
  sessionStorage.setItem(UNLOCKED_FLAG, '1');
  // the device's own store is the default: if someone switched to another store before locking, start clean
  if (Auth.currentShop?.id && getStoredShop()?.id && Auth.currentShop.id !== getStoredShop().id) {
    window.location.reload();
    return;
  }
  // the padlock opens, then the lock screen goes away
  const lockIcon = document.getElementById('lock-icon');
  if (lockIcon) {
    lockIcon.classList.add('unlocking');
    await new Promise((r) => setTimeout(r, 550));
  }
  document.getElementById('screen-pin-lock')?.classList.add('hidden');
  lockIcon?.classList.remove('unlocking');
  resetPinEntry();
  lockBusy = false;
  bootTerminal();
}

async function lockTerminal() {
  if (!getStoredShop()?.id) {
    await UI.alert('This device does not know its store yet. Please log out and sign in again.');
    return;
  }
  if (Cart.items.length && !(await UI.confirm('Locking the terminal clears the current ticket. Continue?'))) return;

  // show the dial pad straight away; nothing else flashes
  localStorage.setItem(LOCK_FLAG, '1');
  sessionStorage.removeItem(UNLOCKED_FLAG);
  document.getElementById('side-drawer')?.classList.remove('active');
  document.getElementById('drawer-backdrop')?.classList.remove('active');
  showPinLock();

  // the saved login stays on the device so offline sales keep syncing; only the screen is locked
  try { Cart.clearTicket(false); } catch (e) { /* ignore */ }
  try { Shift.stop(); } catch (e) { /* ignore */ }
}

function showPinLock() {
  resetPinEntry();
  document.getElementById('lock-icon')?.classList.remove('unlocking');
  document.getElementById('lock-shop-name').textContent = getStoredShop()?.name || '';
  document.getElementById('screen-pin-lock').classList.remove('hidden');
}

// Staff can only sell and look at sales activity; everything else in the menu is greyed out.
function isStaffRole() {
  return String(Auth.currentProfile?.role || '').toLowerCase() === 'staff';
}

// What the signed-in role may open in the menu (Roles & permissions in the back office).
// Administrators can open everything. A role without POS menu rights saved yet keeps the old behaviour:
// staff only sell and look at sales, everybody else can open everything.
function menuRight(key) {
  const tier = String(Auth.currentProfile?.role || '').toLowerCase();
  if (['admin', 'owner'].includes(tier)) return true;
  const rights = Auth.currentProfile?.access_role?.rights;
  if (Array.isArray(rights) && (rights.includes('*') || rights.some((k) => String(k).startsWith('pos.')))) {
    return rights.includes('*') || rights.includes(key);
  }
  if (tier === 'staff') return ['pos.sales', 'pos.manage_sales'].includes(key);
  return true;
}

function canOpenBackOffice() {
  const tier = String(Auth.currentProfile?.role || '').toLowerCase();
  if (['admin', 'owner'].includes(tier)) return true;
  const role = Auth.currentProfile?.access_role;
  return role ? role.backoffice_access === true : tier !== 'staff';
}

const NAV_RIGHT = { pos: 'pos.sales', sales: 'pos.manage_sales', products: 'pos.products', inventory: 'pos.inventory', settings: 'pos.settings' };

function applyRoleAccess() {
  const staff = isStaffRole();
  document.querySelectorAll('#side-drawer .drawer-link').forEach((link) => {
    let allowed = true;
    if (link.dataset.nav) allowed = menuRight(NAV_RIGHT[link.dataset.nav] || '');
    else if (link.id === 'link-open-shift') allowed = menuRight('pos.shift');
    else if (link.id === 'link-goto-backoffice') allowed = canOpenBackOffice();
    link.classList.toggle('drawer-disabled', !allowed);
    link.disabled = !allowed;
  });
  const shiftOpt = document.getElementById('opt-shift');
  if (shiftOpt) { shiftOpt.classList.toggle('drawer-disabled', !menuRight('pos.shift')); shiftOpt.disabled = !menuRight('pos.shift'); }
  // staff do not see Cash management in Manage Sales (tablet left-hand nav; phones reach it from the hub list)
  document.querySelector('#tb-sales-nav [data-t="cash"]')?.classList.toggle('hidden', staff);
  window.__qsStaffHideCashMgmt = staff;
  window.dispatchEvent(new CustomEvent('qs:role-access-applied', { detail: { staff } }));
}

// =========================================================================
// Product Image Uploading (Supabase Storage)
// =========================================================================
function bindImageUploader() {
  const fileInput = document.getElementById('file-prod-image');
  const previewThumb = document.getElementById('img-preview-thumb');
  const placeholder = document.getElementById('img-preview-placeholder');
  const existingUrlInput = document.getElementById('prod-existing-image-url');

  if (fileInput) {
    fileInput.onchange = (e) => {
      const file = e.target.files[0];
      if (file) {
        const reader = new FileReader();
        reader.onload = (event) => {
          previewThumb.src = event.target.result;
          previewThumb.classList.remove('hidden');
          if (placeholder) placeholder.classList.add('hidden');
        };
        reader.readAsDataURL(file);
      }
    };
  }
}

async function uploadProductImage(file, productId) {
  if (!file || !supabase) return null;

  try {
    const ext = file.name.split('.').pop();
    const filePath = `${Auth.currentShop?.id || 'shop'}/${productId}.${ext}`;

    const { error: uploadErr } = await supabase.storage
      .from('product-images')
      .upload(filePath, file, { upsert: true });

    if (uploadErr) throw uploadErr;

    const { data: publicUrlData } = supabase.storage
      .from('product-images')
      .getPublicUrl(filePath);

    return publicUrlData?.publicUrl || null;
  } catch (err) {
    console.warn('[Image Upload] Exception uploading to Supabase Storage:', err);
    return null;
  }
}

// =========================================================================
// Real-time Event Subscriptions (Web Back-Office <-> Mobile POS)
// =========================================================================
function bindLiveSyncEvents() {
  window.addEventListener('catalog-updated', async () => {
    await loadCatalogData();
    const activeScreen = document.querySelector('.screen:not(.hidden)');
    if (activeScreen && activeScreen.id === 'screen-products') {
      loadProductCatalogManagement();
    }
  });

  window.addEventListener('inventory-updated', async () => {
    await loadCatalogData();
    const activeScreen = document.querySelector('.screen:not(.hidden)');
    if (activeScreen && activeScreen.id === 'screen-inventory') {
      populateInventoryDropdowns();
    }
  });

  window.addEventListener('customers-updated', () => { Customers.refresh(); });
}

// =========================================================================
// Navigation & Transition Handlers
// =========================================================================
function bindNavigationEvents() {
  document.getElementById('btn-goto-signin').onclick = (e) => {
    e.preventDefault();
    Router.navigate('signin');
  };

  const splashMenu = document.getElementById('splash-menu');
  document.getElementById('btn-splash-menu').onclick = (e) => { e.stopPropagation(); splashMenu.classList.toggle('hidden'); };
  document.addEventListener('click', () => splashMenu.classList.add('hidden'));
  document.getElementById('btn-goto-register').onclick = (e) => {
    e.preventDefault();
    splashMenu.classList.add('hidden');
    Router.navigate('register');
  };

  document.querySelectorAll('.btn-back-splash').forEach((btn) => {
    btn.onclick = (e) => {
      e.preventDefault();
      Router.navigate('splash');
    };
  });

  document.querySelectorAll('.btn-back-signin').forEach((btn) => {
    btn.onclick = (e) => {
      e.preventDefault();
      Router.navigate('signin');
    };
  });

  document.querySelectorAll('.btn-back-pos').forEach((btn) => {
    btn.onclick = (e) => {
      e.preventDefault();
      if (btn.closest('#screen-sales')) {
        // Tablets go straight into Past receipts (see the drawer's Manage Sales handler below)
        // and never visit the hub, so back from here should return to the till, not to it.
        if (isTabletWide()) { PosLayout.placeReceiptForSales(false); Router.navigate('pos'); }
        else Router.navigate('sales-hub');
      } else {
        Router.navigate('pos');
      }
    };
  });

  const backOtp = document.getElementById('btn-back-otp');
  if (backOtp) {
    backOtp.onclick = (e) => {
      e.preventDefault();
      Router.navigate('register');
    };
  }
}

// Drawer header: who is signed in, the name of this POS device and the shop; footer: POS key and app version
function bindDrawerRoleTip() {
  const el = document.getElementById('drawer-user-role');
  if (!el || el.dataset.tipBound) return;
  el.dataset.tipBound = '1';
  let timer = null;
  el.addEventListener('click', () => {
    const who = el.dataset.person;
    if (!who) return;
    let tip = document.getElementById('drawer-name-tip');
    if (!tip) { tip = document.createElement('div'); tip.id = 'drawer-name-tip'; el.parentElement.appendChild(tip); }
    tip.textContent = who;
    tip.classList.add('show');
    clearTimeout(timer);
    timer = setTimeout(() => tip.classList.remove('show'), 2000);
  });
}

function paintDrawer() {
  bindDrawerRoleTip();
  // the menu shows the person's first name; tapping it shows their role (Admin, Cashier, or the custom role) for 2 s
  const rawRole = String(Auth.currentProfile?.access_role?.name || Auth.currentProfile?.role || 'cashier').replace(/[_-]+/g, ' ').trim();
  const roleName = /^(admin|administrator|owner)$/i.test(rawRole) ? 'Admin' : rawRole.charAt(0).toUpperCase() + rawRole.slice(1);
  const fullName = String(Auth.currentProfile?.full_name || '').trim();
  const firstName = fullName.split(/\s+/)[0] || '';
  const t = Terminal.get();
  const set = (id, v) => { const el = document.getElementById(id); if (el) el.textContent = v; };
  set('drawer-user-role', firstName || roleName);
  const roleEl = document.getElementById('drawer-user-role');
  if (roleEl) roleEl.dataset.person = firstName ? roleName : '';
  set('drawer-device-id', t ? t.name : 'POS (not registered)');
  set('drawer-shop-name', Auth.currentShop?.name || 'QuickSell Terminal');
  document.getElementById('drawer-shop-btn')?.classList.toggle('multi', ShopSwitch.options().length > 1);
  if (window.lucide) window.lucide.createIcons({ root: document.getElementById('side-drawer') });
  set('lbl-app-serial', `${t?.pos_key || 'Not registered'} | V. ${CONFIG.APP_VERSION}`);
}

// "Use camera to scan barcode" (Settings > Software customization) shows a camera button in the item search
function applyScanButton() {
  const on = Prefs.get().cameraScan === 'on';
  document.getElementById('btn-pos-scan')?.classList.toggle('hidden', !on);
  if (on) document.getElementById('search-input-wrap')?.classList.remove('hidden');
}

let bootedOnce = false;

function bootTerminal() {
  const shop = Auth.currentShop;
  // this device now knows its store, so the lock screen can sign cashiers and staff in with their PIN
  if (shop?.id) localStorage.setItem('qs_pos_shop', JSON.stringify({ id: shop.id, name: shop.name || '' }));
  Cart.init(shop?.id);

  Currency.applyLabels();
  Device.initGlobal();
  loadSettingsControls();
  Device.applyWakeLock();

  paintDrawer();
  ShopSwitch.refreshList().then(paintDrawer);
  if (!bootedOnce) {
    bootedOnce = true;
    Terminal.startHeartbeat();     // also gives a new phone its own POS name
    Seats.start();                 // device limit + subscription state set in the Developer dashboard (does nothing until a business has a subscription)
    window.addEventListener('qs:terminal-registered', (e) => UI.toast(`This phone is now "${e.detail.name}". You can rename it in Settings > POS device.`));
    // the receipt design set in the back office: fetched now and whenever the phone gets back online / comes back to the screen
    ReceiptDesign.refresh();
    Charges.refresh();
    Discounts.refresh();
    StoreSettings.refresh();       // Back Office settings: payment methods, software setup, QR; and the add-ons set by the developers (email)
    setInterval(() => StoreSettings.refresh(), 120000);   // a till left open all day still picks up a change within a couple of minutes
    window.addEventListener('online', () => { ReceiptDesign.refresh(); Charges.refresh(); Discounts.refresh(); StoreSettings.refresh(); });
    document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') { ReceiptDesign.refresh(); Charges.refresh(); Discounts.refresh(); StoreSettings.refresh(); } });
    const refreshRights = () => Auth.refreshAccessRole().then((changed) => { if (changed) applyRoleAccess(); });
    setInterval(refreshRights, 90000);
    document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') refreshRights(); });
    // fresh data that arrived behind the screen (after a fast unlock or a fast launch)
    window.addEventListener('qs:catalog-refreshed', () => { loadCatalogData(); CatalogUI.renderLists(); });
  }
  applyScanButton();

  Router.navigate('pos');
  loadCatalogData();
  Shift.start();   // checks the shop's shift; asks to start one when none is open
  applyRoleAccess();
  setTimeout(applyRoleAccess, 400);   // the Shift menu entry is added a moment later
}

async function loadCatalogData() {
  const catSelect = document.getElementById('sel-pos-category');
  productsList = await IDB.getCatalog();
  categoriesList = await IDB.getCategories();
  const inventoryList = await IDB.getInventory();

  if (!productsList.length && navigator.onLine && Auth.currentShop?.id) {
    await Auth.refreshLocalCatalog(Auth.currentShop.id);
    productsList = await IDB.getCatalog();
    categoriesList = await IDB.getCategories();
  }

  if (inventoryList && inventoryList.length) {
    const invMap = new Map(inventoryList.map((i) => [i.product_id, i.quantity_on_hand]));
    productsList = productsList.map((p) => ({
      ...p,
      stock_quantity: invMap.has(p.id) ? invMap.get(p.id) : (p.stock_quantity ?? 0)
    }));
  }

  if (catSelect) {
    const previous = catSelect.value;
    catSelect.innerHTML = `<option value="all">All Items</option><option value="favorites">Favourites</option>` +
      categoriesList.map((c) => `<option value="${c.id}">${escHtml(c.name)}</option>`).join('');
    catSelect.value = [...catSelect.options].some((o) => o.value === previous) ? previous : 'all';
  }

  applyCatalogFilter();
  populateInventoryDropdowns();
}

// the items shown on the sales screen: category (or favourites) + the search text
function applyCatalogFilter() {
  const term = (document.getElementById('inp-pos-search')?.value || '').toLowerCase().trim();
  const cat = document.getElementById('sel-pos-category')?.value || 'all';
  const favs = cat === 'favorites' ? CatalogUI.favoriteIds() : null;
  const filtered = productsList.filter((p) => {
    if (p.is_active === false) return false;
    const matchCat = cat === 'all' || (favs ? favs.has(p.id) : p.category_id === cat);
    const matchText = !term ||
      (p.name && p.name.toLowerCase().includes(term)) ||
      (p.barcode && p.barcode.toLowerCase().includes(term)) ||
      (p.sku && p.sku.toLowerCase().includes(term));
    return matchCat && matchText;
  });
  renderProductRows(filtered);
}

function renderProductRows(items) {
  const container = document.getElementById('pos-items-container');
  if (!container) return;
  container.classList.toggle('grid', Prefs.get().homeLayout === 'grid');

  if (!items || !items.length) {
    container.innerHTML = `
      <div style="padding:48px 24px; text-align:center; color:var(--text-muted);">
        <i data-lucide="package-open" style="width:40px; height:40px; margin:0 auto 12px; display:block; opacity:0.4;"></i>
        <p style="font-size:0.95rem; font-weight:600;">No items found</p>
        <p style="font-size:0.8rem; margin-top:4px;">Use Manage Catalog to add products.</p>
      </div>
    `;
    if (window.lucide) window.lucide.createIcons({ root: container });
    return;
  }

  container.innerHTML = items.map((item) => {
    const price = fmtMoney(item.retail_price ?? item.price ?? 0);
    const stock = item.track_inventory === false ? null : (item.stock_quantity ?? item.stock ?? null);
    const media = item.image_url
      ? `<img src="${escHtml(item.image_url)}" alt="" class="m-circle" onerror="this.outerHTML='<span class=&quot;m-circle&quot;><i data-lucide=&quot;image&quot;></i></span>'" />`
      : '<span class="m-circle"><i data-lucide="image"></i></span>';

    return `
      <div class="product-list-row" data-id="${escHtml(item.id)}">
        <div class="product-row-left">
          ${media}
          <div class="m-ptext">
            <div class="m-pname">${escHtml(item.name || 'Unnamed Item')}</div>
            <div class="m-psub">${stock !== null ? `${escHtml(stock)} In Stock` : ''}</div>
          </div>
        </div>
        <div class="m-pright">
          <span class="m-pprice">${price}</span>
          <button type="button" class="m-info-btn" data-info="${escHtml(item.id)}" aria-label="Product information"><i data-lucide="info"></i></button>
        </div>
      </div>
    `;
  }).join('');

  if (window.lucide) window.lucide.createIcons({ root: container });

  container.querySelectorAll('.product-list-row').forEach((row) => {
    row.onclick = () => {
      const found = items.find((p) => p.id === row.dataset.id);
      if (!found) return;
      // one tap adds the item (a count badge shows on it); an item with no price asks for the price first
      const price = Number(found.retail_price ?? found.price ?? 0);
      if (!(price > 0)) openItemCustomizer(found);
      else { Cart.addItem(found, 1); Device.tap(); }
    };
  });
  container.querySelectorAll('[data-info]').forEach((btn) => {
    btn.onclick = (e) => {
      e.stopPropagation();
      const found = items.find((p) => p.id === btn.dataset.info);
      if (found) CatalogUI.openProductInfo(found);
    };
  });

  // rows are rebuilt on every category / search / favourites change: put the ticket quantity badges back
  PosLayout.markQuantities();
}

// =========================================================================
// Drawer Modules & Product/Category Management (Edit & Batch Delete)
// =========================================================================
function bindDrawerModules() {
  const drawer = document.getElementById('side-drawer');
  const backdrop = document.getElementById('drawer-backdrop');

  const closeDrawer = () => {
    drawer.classList.remove('active');
    backdrop.classList.remove('active');
  };

  document.querySelectorAll('.drawer-link[data-nav]').forEach((link) => {
    link.onclick = (e) => {
      e.preventDefault();
      closeDrawer();
      const target = link.dataset.nav;
      if (!menuRight(NAV_RIGHT[target] || '')) return;

      // Leaving Manage Sales for another section: undock the receipt panel (it re-docks
      // itself the next time a receipt is opened from the sales screen).
      if (target !== 'sales') PosLayout.placeReceiptForSales(false);

      if (target === 'pos') Router.navigate('pos');
      else if (target === 'sales') {
        // Tablets: skip the Past receipts / Cash management picker and open straight
        // into Past receipts, with the latest receipt already shown (see loadPastReceipts).
        if (isTabletWide()) { Router.navigate('sales'); showSalesTab('receipts'); }
        else Router.navigate('sales-hub');
      }
      else if (target === 'products') {
        Router.navigate('products');
        loadProductCatalogManagement();
      }
      else if (target === 'inventory') {
        Router.navigate('inventory');
        populateInventoryDropdowns();
      }
      else if (target === 'settings') { Router.navigate('settings'); Currency.applyLabels(); SettingsUI.open(); }
    };
  });

  bindReceiptScreens();
  CashMgmt.init();
  bindTabSwitching('data-inv-tab', 'tab-inv-');

  // Products section (products, categories, add / edit pages, product info) and Settings screens
  CatalogUI.init({
    IDB, supabase, Auth, UI, fmtMoney,
    isStaff: isStaffRole,
    uploadImage: uploadProductImage,
    reload: async () => { await loadCatalogData(); await CatalogUI.renderLists(); },
  });
  SettingsUI.init({});
  PosLayout.init();
  window.addEventListener('qs:favorites-changed', applyCatalogFilter);

  window.addEventListener('qs:terminal-updated', paintDrawer);

  // switch store from the drawer (stores this person may work in)
  const shopBtn = document.getElementById('drawer-shop-btn');
  if (shopBtn) shopBtn.onclick = (e) => { e.preventDefault(); ShopSwitch.open(); };
  window.addEventListener('qs:shop-switched', async () => {
    paintDrawer();
    Currency.applyLabels();
    Cart.notifyUpdate();
    await loadCatalogData();
    await CatalogUI.renderLists();
    loadPastReceipts();
    if (!isStaffRole()) refreshCashTab();
    UI.toast(`Now working in ${Auth.currentShop?.name || 'this store'}`);
  });
  window.addEventListener('qs:prefs-changed', () => { applyScanButton(); loadCatalogData(); });

  window.addEventListener('currency-changed', () => {
    Currency.applyLabels();
    Cart.notifyUpdate();
    loadCatalogData();
    loadProductCatalogManagement();
    loadPastReceipts();
    refreshCashTab();
  });
}

function bindTabSwitching(dataAttr, prefix) {
  document.querySelectorAll(`[${dataAttr}]`).forEach((tabBtn) => {
    tabBtn.onclick = () => {
      const parent = tabBtn.parentElement;
      parent.querySelectorAll('.tab-btn').forEach((b) => {
        b.classList.remove('active');
        b.style.color = 'var(--text-muted)';
        b.style.borderBottom = 'none';
      });
      tabBtn.classList.add('active');
      tabBtn.style.color = 'var(--primary-teal)';
      tabBtn.style.borderBottom = '2px solid var(--primary-teal)';

      const val = tabBtn.getAttribute(dataAttr);
      const root = tabBtn.closest('.screen');
      root.querySelectorAll('.tab-content').forEach((c) => c.classList.add('hidden'));
      const activeContent = document.getElementById(`${prefix}${val}`);
      if (activeContent) activeContent.classList.remove('hidden');
    };
  });
}

const escHtml = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const fmtMoney = (n) => (Number(n) || 0).toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 });
let receiptCache = new Map();
let receiptRows = [];
let receiptsOffline = false;
let receiptDate = '';      // YYYY-MM-DD filter, '' = latest
let receiptQuery = '';
const employeeNames = new Map();
let currentView = null;    // { order, items, payments }
let currentSalesTab = 'receipts';
let openReceiptId = null;  // id of the receipt currently shown in the detail panel (tablet: Manage Sales)
const isRefundStatus = (s) => /refund|return/i.test(String(s || ''));
const isTabletWide = () => document.documentElement.classList.contains('tablet-wide');
// true once Manage Sales has been entered on a tablet: Past receipts / Refunds keep the
// opened receipt docked beside the list instead of as a full-screen overlay
const salesDetailDocked = () => isTabletWide() && Router.current === 'sales';

// What the signed-in role may do with a receipt (Roles & permissions in the back office).
function canDeleteReceipt() {
  const tier = String(Auth.currentProfile?.role || '').toLowerCase();
  if (['admin', 'owner'].includes(tier)) return true;
  const rights = Auth.currentProfile?.access_role?.rights;
  if (Array.isArray(rights) && (rights.includes('*') || rights.some((k) => String(k).startsWith('pos.')))) {
    return rights.includes('*') || rights.includes('pos.delete_receipt');
  }
  return tier !== 'staff';
}

const dayLabel = (d) => d.toLocaleDateString([], { month: 'short', day: '2-digit', year: 'numeric' });

function renderReceiptList() {
  const container = document.getElementById('receipts-list-container');
  const q = receiptQuery.trim().toLowerCase().replace(/,/g, '');
  const rows = !q ? receiptRows : receiptRows.filter((r) =>
    String(r.receipt_no || '').toLowerCase().includes(q) || String(Number(r.total) || 0).includes(q) || fmtMoney(r.total).replace(/,/g, '').includes(q));

  if (!rows.length) {
    container.innerHTML = `<div class="rc-empty">${receiptRows.length ? 'No receipts match your search.' : (receiptDate ? 'No receipts on this day.' : 'No sales recorded yet.')}</div>`;
    return;
  }
  let lastDay = '';
  container.innerHTML = rows.map((r) => {
    const t = new Date(r.created_at);
    const day = dayLabel(t);
    const head = day !== lastDay ? `<div class="rc-day">${escHtml(day)}</div>` : '';
    lastDay = day;
    const sel = salesDetailDocked() && String(r.id) === String(openReceiptId) ? ' selected' : '';
    return `${head}
      <div class="rc-row receipt-row${sel}" data-receipt-id="${escHtml(r.id)}">
        <div class="rc-no">Receipt: ${escHtml(r.receipt_no)}${receiptsOffline ? ' (offline)' : ''}</div>
        <div class="rc-amt">${fmtMoney(r.total)}<div class="rc-time">${t.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}</div></div>
      </div>`;
  }).join('');
  container.querySelectorAll('.receipt-row').forEach((el) => { el.onclick = () => openReceiptView(el.dataset.receiptId); });
}

// Receipts saved on this device (newest 50) plus sales/refunds still waiting to sync, for this store, newest first.
// This is what the lists show instantly and what stays visible when there is no internet.
async function localReceiptRows(dayStart, dayEnd) {
  const shopId = Auth.currentShop?.id;
  const [saved, pendingSales, pendingRefunds] = await Promise.all([
    IDB.getLatestReceipts(IDB.MAX_RECEIPTS, shopId).catch(() => []),
    IDB.getPendingOrders().catch(() => []),
    IDB.getPendingRefunds().catch(() => []),
  ]);
  const byId = new Map();
  [...(saved || []), ...(pendingSales || []), ...(pendingRefunds || [])].forEach((r) => {
    if (r && r.id && (!shopId || !r.shop_id || r.shop_id === shopId)) byId.set(r.id, r);
  });
  return [...byId.values()]
    .sort((a, b) => new Date(b.created_at) - new Date(a.created_at))
    .filter((r) => !dayStart || (new Date(r.created_at) >= dayStart && new Date(r.created_at) < dayEnd));
}

// Server rows for the list, with this device's not-yet-synced sales kept on top (the server cannot know them yet).
async function serverReceiptRows(dayStart, dayEnd) {
  let query = supabase.from('orders').select('*').eq('shop_id', Auth.currentShop.id);
  if (dayStart) query = query.gte('created_at', dayStart.toISOString()).lt('created_at', dayEnd.toISOString());
  // "latest" shows the newest 100 (it used to pull 300 rows every time); a chosen day still shows up to 300
  const { data, error } = await withTimeout(query.order('created_at', { ascending: false }).limit(dayStart ? 300 : 100), 10000, 'receipts');
  if (error || !data) throw error || new Error('no data');
  const [pendingSales, pendingRefunds] = await Promise.all([IDB.getPendingOrders().catch(() => []), IDB.getPendingRefunds().catch(() => [])]);
  const have = new Set(data.map((r) => r.id));
  const waiting = [...(pendingSales || []), ...(pendingRefunds || [])].filter((r) => !have.has(r.id)
    && (!Auth.currentShop?.id || !r.shop_id || r.shop_id === Auth.currentShop.id)
    && (!dayStart || (new Date(r.created_at) >= dayStart && new Date(r.created_at) < dayEnd)));
  return [...waiting, ...data].sort((a, b) => new Date(b.created_at) - new Date(a.created_at));
}

let receiptsSeq = 0;

async function loadPastReceipts() {
  const seq = ++receiptsSeq;
  const chip = document.getElementById('receipt-date-chip');
  if (receiptDate) {
    document.getElementById('receipt-date-chip-text').textContent = dayLabel(new Date(`${receiptDate}T00:00:00`));
    chip.classList.remove('hidden');
  } else {
    chip.classList.add('hidden');
  }
  const dayStart = receiptDate ? new Date(`${receiptDate}T00:00:00`) : null;
  const dayEnd = dayStart ? new Date(dayStart.getTime() + 86400000) : null;

  const show = (rows, offline) => {
    rows = rows.filter((r) => !isRefundStatus(r.order_status));
    receiptsOffline = offline;
    receiptRows = rows;
    receiptCache = new Map();
    rows.forEach((r) => receiptCache.set(String(r.id), r));
    renderReceiptList();
    return rows;
  };

  // 1) at once: the receipts saved on this device
  let rows = show(await localReceiptRows(dayStart, dayEnd), !Net.up());

  // 2) then the full list from the server (if it cannot be reached the saved ones simply stay)
  if (Net.up() && supabase && Auth.currentShop?.id) {
    try {
      const fresh = await serverReceiptRows(dayStart, dayEnd);
      if (seq !== receiptsSeq) return;
      rows = show(fresh, false);
    } catch (e) {
      if (seq !== receiptsSeq) return;
      receiptsOffline = true;
      renderReceiptList();
    }
  }
  if (seq !== receiptsSeq) return;

  // Manage Sales on a tablet: keep a receipt open beside the list at all times -
  // the one already open if it is still in view, otherwise the latest receipt.
  if (salesDetailDocked() && currentSalesTab === 'receipts') {
    const stillThere = openReceiptId && rows.some((r) => String(r.id) === String(openReceiptId));
    if (rows.length) await openReceiptView(stillThere ? openReceiptId : rows[0].id);
    else closeReceiptView();
  }
}

// -------------------------------------------------------------------------
// Refunds list (Manage Sales > Past receipts dropdown > Refunds)
// -------------------------------------------------------------------------
let refundCache = new Map();
let refundRows = [];
let refundsOffline = false;
let refundDate = '';
let refundQuery = '';

function parseRefundRef(receiptNo) {
  const m = /^(.*)-RF-([A-Za-z0-9]+)$/.exec(String(receiptNo || ''));
  return m ? { original: m[1], tag: m[2] } : { original: '', tag: receiptNo };
}

function renderRefundList() {
  const container = document.getElementById('refunds-list-container');
  if (!container) return;
  const q = refundQuery.trim().toLowerCase().replace(/,/g, '');
  const rows = !q ? refundRows : refundRows.filter((r) =>
    String(r.receipt_no || '').toLowerCase().includes(q) ||
    parseRefundRef(r.receipt_no).original.toLowerCase().includes(q) ||
    fmtMoney(r.total).replace(/,/g, '').includes(q));

  if (!rows.length) {
    container.innerHTML = `<div class="rc-empty">${refundRows.length ? 'No refunds match your search.' : (refundDate ? 'No refunds on this day.' : 'No refunds recorded yet.')}</div>`;
    return;
  }
  let lastDay = '';
  container.innerHTML = rows.map((r) => {
    const t = new Date(r.created_at);
    const day = dayLabel(t);
    const head = day !== lastDay ? `<div class="rc-day">${escHtml(day)}</div>` : '';
    lastDay = day;
    const ref = parseRefundRef(r.receipt_no);
    const sel = salesDetailDocked() && String(r.id) === String(openReceiptId) ? ' selected' : '';
    return `${head}
      <div class="rc-row receipt-row${sel}" data-refund-id="${escHtml(r.id)}">
        <div><div class="rc-no">CR ID: ${escHtml(ref.tag || r.receipt_no)}${refundsOffline ? ' (offline)' : ''}</div><div class="rc-time">${ref.original ? '#' + escHtml(ref.original) : ''}</div></div>
        <div class="rc-amt">${fmtMoney(r.total)}<div class="rc-time">${t.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}</div></div>
      </div>`;
  }).join('');
  container.querySelectorAll('[data-refund-id]').forEach((el) => { el.onclick = () => openReceiptView(el.dataset.refundId); });
}

let refundsSeq = 0;

async function loadRefunds() {
  const seq = ++refundsSeq;
  const chip = document.getElementById('refund-date-chip');
  if (refundDate) {
    document.getElementById('refund-date-chip-text').textContent = dayLabel(new Date(`${refundDate}T00:00:00`));
    chip.classList.remove('hidden');
  } else {
    chip.classList.add('hidden');
  }
  const dayStart = refundDate ? new Date(`${refundDate}T00:00:00`) : null;
  const dayEnd = dayStart ? new Date(dayStart.getTime() + 86400000) : null;

  const show = (rows, offline) => {
    rows = rows.filter((r) => isRefundStatus(r.order_status));
    refundsOffline = offline;
    refundRows = rows;
    refundCache = new Map();
    rows.forEach((r) => { refundCache.set(String(r.id), r); receiptCache.set(String(r.id), r); }); // openReceiptView reads from receiptCache
    renderRefundList();
    return rows;
  };

  let rows = show(await localReceiptRows(dayStart, dayEnd), !Net.up());

  if (Net.up() && supabase && Auth.currentShop?.id) {
    try {
      const fresh = await serverReceiptRows(dayStart, dayEnd);
      if (seq !== refundsSeq) return;
      rows = show(fresh, false);
    } catch (e) {
      if (seq !== refundsSeq) return;
      refundsOffline = true;
      renderRefundList();
    }
  }
  if (seq !== refundsSeq) return;

  if (salesDetailDocked() && currentSalesTab === 'refunds') {
    const stillThere = openReceiptId && rows.some((r) => String(r.id) === String(openReceiptId));
    if (rows.length) await openReceiptView(stillThere ? openReceiptId : rows[0].id);
    else closeReceiptView();
  }
}

async function employeeName(order) {
  if (!order.cashier_id) return '';
  if (order.cashier_id === Auth.currentUser?.id && Auth.currentProfile?.full_name) return Auth.currentProfile.full_name;
  if (employeeNames.has(order.cashier_id)) return employeeNames.get(order.cashier_id);
  // names known on this device first (instant); the server is only asked for a person not known yet
  let name = nameFor(order.cashier_id) || StaffCache.nameFor(order.cashier_id);
  if (!name && Net.up() && supabase) {
    try {
      const { data } = await withTimeout(supabase.from('profiles').select('full_name').eq('id', order.cashier_id).maybeSingle(), 3000, 'name');
      name = data?.full_name || '';
    } catch (e) { name = ''; }
  }
  employeeNames.set(order.cashier_id, name);
  return name;
}

async function openReceiptView(orderId) {
  const order = receiptCache.get(String(orderId));
  if (!order) return;
  openReceiptId = String(orderId);
  // Manage Sales on a tablet: dock the receipt beside the list instead of a full-screen overlay.
  // Any other caller (e.g. a receipt opened from a customer's purchase history) gets the normal overlay.
  PosLayout.placeReceiptForSales(salesDetailDocked());

  let items = Array.isArray(order.items) ? order.items : null;
  let payments = Array.isArray(order.payments) ? order.payments : null;
  if ((!items || !payments) && Net.up() && supabase) {
    try {
      const [it, pay] = await withTimeout(Promise.all([
        supabase.from('order_items').select('*').eq('order_id', order.id),
        supabase.from('payments').select('*').eq('order_id', order.id),
      ]), 5000, 'receipt details');
      if (!it.error) items = it.data;
      if (!pay.error) payments = pay.data;
    } catch (e) { /* no connection: the receipt opens with what is on the device */ }
  }
  items = items || [];
  payments = payments || [];
  const customer = await Customers.forOrder(order);      // who the sale was for (name, phone, address, email)
  order.customer = customer || null;
  currentView = { order, items, payments, customer };

  const isRefund = isRefundStatus(order.order_status);
  const ref = isRefund ? parseRefundRef(order.receipt_no) : null;

  const [name, catalog] = await Promise.all([employeeName(order), IDB.getCatalog().catch(() => [])]);
  const skuById = new Map((catalog || []).map((p) => [String(p.id), p.sku]));
  const cur = escHtml(Currency.code);
  const METHOD_LABELS = { cash: 'Cash', mpesa: 'Mobile Money', card: 'Card' };
  const totalQty = items.reduce((s, i) => s + Number(i.quantity || 0), 0);
  const posName = Terminal.get()?.name || '';

  const sendItem = document.querySelector('#rv-menu [data-rv="send"]');
  if (sendItem) sendItem.style.display = StoreSettings.addon('email') ? '' : 'none';   // Email add-on off: no "Send receipt" by email
  document.getElementById('rv-title').textContent = isRefund ? `Refund #${ref.tag}` : order.receipt_no;
  document.getElementById('rv-body').innerHTML = `
    ${isRefund && ref.original ? `<div class="rv-ref">#${escHtml(ref.original)}</div>` : ''}
    <div class="rv-total"><strong>${fmtMoney(order.total)}</strong><span>${cur}</span></div>
    <div class="rv-meta">
      ${!isRefund ? `<div>Receipt: ${escHtml(order.receipt_no)}</div>` : ''}
      ${name ? `<div>Employee: ${escHtml(name)}</div>` : ''}
      ${customer ? `<div>Customer: ${escHtml(customer.name)}</div>` : ''}
      ${customer && Customers.addressLine(customer) ? `<div>Address: ${escHtml(Customers.addressLine(customer))}</div>` : ''}
      ${customer && customer.phone ? `<div>Phone: ${escHtml(customer.phone)}</div>` : ''}
      ${customer && customer.email && StoreSettings.addon('email') ? `<div>Email: ${escHtml(customer.email)}</div>` : ''}
      ${posName ? `<div>POS: ${escHtml(posName)}</div>` : ''}
      <div>Date: ${escHtml(dayLabel(new Date(order.created_at)))} ${new Date(order.created_at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}</div>
      ${!isRefund && order.order_status && order.order_status !== 'completed' ? `<div>Status: ${escHtml(order.order_status)}</div>` : ''}
    </div>
    ${isRefund
      ? `<div class="rv-th"><span>Item</span><span>Qty</span></div>
         ${items.length ? items.map((i) => `<div class="rv-item"><div class="rv-line"><span>${escHtml(i.product_name || 'Item')}</span><span>${Number(i.quantity)}</span></div>${i.remark ? `<div class="rv-remark">Remark: ${escHtml(i.remark)}</div>` : ''}</div>`).join('')
           : '<div class="rv-item" style="color:#6b7280;">Item details are not available.</div>'}
         <div class="rv-sum"><span>Total</span><span>${fmtMoney(order.total)}</span></div>
         ${payments.map((p) => `<div class="rv-pay"><div>${escHtml(METHOD_LABELS[p.payment_method] || String(p.payment_method || '').toUpperCase())}</div><span>${fmtMoney(p.amount)}</span></div>`).join('')}`
      : `<div class="rv-th"><span>Product Price</span><span>Qty</span><span>Total (${cur})</span></div>
         ${items.length ? items.map((i) => {
            const sku = skuById.get(String(i.product_id));
            return `<div class="rv-item">
              <div>${escHtml(i.product_name || 'Item')}${sku ? ` <small>- ${escHtml(sku)}</small>` : ''}</div>
              ${i.remark ? `<div class="rv-remark">Remark: ${escHtml(i.remark)}</div>` : ''}
              <div class="rv-line"><span>${fmtMoney(i.unit_price)}</span><span>${Number(i.quantity)}</span><span>${fmtMoney(i.total ?? Number(i.quantity) * Number(i.unit_price))}</span></div>
            </div>`;
          }).join('') : `<div class="rv-item" style="color:#6b7280;">Item details are not available for this receipt${navigator.onLine ? '.' : ' while offline.'}</div>`}
         <div class="rv-sum"><span>Subtotal</span><span>${fmtMoney(order.subtotal)}</span></div>
         ${Number(order.discount_amount) ? `<div class="rv-count"><span>Discount</span><span>-${fmtMoney(order.discount_amount)}</span></div>` : ''}
         ${Number(order.tax_amount) ? `<div class="rv-count"><span>Tax</span><span>${fmtMoney(order.tax_amount)}</span></div>` : ''}
         ${chargeLinesOf(order).map((l) => `<div class="rv-count"><span>${escHtml(l.name)}</span><span>${fmtMoney(l.amount)}</span></div>`).join('')}
         <div class="rv-count"><span>Product: ${items.length}</span><span>Qty: ${totalQty}</span></div>
         <div class="rv-grand"><div><span>Grand total</span><span>${fmtMoney(order.total)}</span></div></div>
         ${payments.map((p) => `<div class="rv-pay"><div>${escHtml(METHOD_LABELS[p.payment_method] || String(p.payment_method || '').toUpperCase())}${p.reference_code ? `<small>Ref: ${escHtml(p.reference_code)}</small>` : ''}</div><span>${fmtMoney(p.amount)}</span></div>`).join('')}`}`;

  document.getElementById('btn-rv-refund').classList.toggle('hidden', isRefund || !items.length);
  document.getElementById('rv-delete-btn').classList.toggle('hidden', !canDeleteReceipt());
  document.getElementById('rv-menu').classList.add('hidden');
  document.getElementById('screen-receipt-view').classList.remove('hidden');
  document.querySelectorAll('.receipt-row').forEach((el) => {
    const id = el.dataset.receiptId ?? el.dataset.refundId;
    el.classList.toggle('selected', salesDetailDocked() && id === openReceiptId);
  });
}

// Closes the receipt detail panel: a full overlay on phones, the docked third
// column of Manage Sales on tablets (see openReceiptView / placeReceiptForSales).
function closeReceiptView() {
  openReceiptId = null;
  const rv = document.getElementById('screen-receipt-view');
  rv.classList.add('hidden');
  rv.style.zIndex = '';
  document.querySelectorAll('.receipt-row.selected').forEach((el) => el.classList.remove('selected'));
}

// #screen-receipt-view is an overlay outside the Router's screen list, so switching screens
// (drawer, back button, browser history) would leave it floating on top. Close it whenever
// the active view changes to anything other than Manage Sales.
window.addEventListener('qs:view-changed', (e) => {
  if (e.detail?.view !== 'sales') closeReceiptView();
});

// a receipt tapped in a customer's purchase history: show it above the customer screens
window.addEventListener('qs:open-receipt', async (e) => {
  const order = e.detail?.order;
  if (!order) return;
  receiptCache.set(String(order.id), order);
  await openReceiptView(order.id);
  document.getElementById('screen-receipt-view').style.zIndex = '216';
});

async function deleteCurrentReceipt() {
  if (!currentView) return;
  const { order } = currentView;
  const sure = await UI.confirm(`Delete receipt ${order.receipt_no}? This cannot be undone.`, { title: 'Delete receipt', okLabel: 'DELETE', danger: true });
  if (!sure) return;
  try {
    if (navigator.onLine && supabase) {
      await supabase.from('payments').delete().eq('order_id', order.id);
      await supabase.from('order_items').delete().eq('order_id', order.id);
      const { error } = await supabase.from('orders').delete().eq('id', order.id);
      if (error) throw error;
    }
  } catch (err) {
    UI.alert('Could not delete this receipt on the server: ' + (err.message || err));
    return;
  }
  try {
    await IDB.deleteItem('cached_receipts', order.id);
    await IDB.removeOfflineOrder(order.id);
  } catch (e) { /* ignore */ }
  receiptCache.delete(String(order.id));
  closeReceiptView();
  UI.toast('Receipt deleted');
  if (isRefundStatus(order.order_status)) loadRefunds(); else loadPastReceipts();
}

// Switches the active tab inside Manage Sales (Past receipts / Cash management / Refunds)
function showSalesTab(tab) {
  currentSalesTab = tab;
  const titleEl = document.getElementById('sales-title');
  titleEl.textContent = tab === 'cash' ? 'Cash management' : tab === 'refunds' ? 'Refunds' : 'Past receipts';
  document.getElementById('btn-receipts-date').classList.toggle('hidden', tab === 'cash');
  document.getElementById('btn-cm-history').classList.toggle('hidden', tab !== 'cash');
  document.getElementById('btn-cm-print').classList.toggle('hidden', tab === 'receipts');
  // The title dropdown (switch to Refunds) is only offered from Past receipts; Cash management has none.
  document.getElementById('sales-title-btn').classList.toggle('no-dropdown', tab !== 'receipts');
  document.getElementById('sales-title-menu').classList.add('hidden');
  document.querySelectorAll('#screen-sales .tab-content').forEach((c) => c.classList.add('hidden'));
  document.getElementById(`tab-sales-${tab}`).classList.remove('hidden');
  if (tab === 'cash') { closeReceiptView(); refreshCashTab(); }
  else if (tab === 'refunds') loadRefunds();
  else loadPastReceipts();
}

function bindReceiptScreens() {
  const menu = document.getElementById('rv-menu');
  document.getElementById('btn-rv-back').onclick = () => { menu.classList.add('hidden'); closeReceiptView(); };
  document.getElementById('btn-rv-menu').onclick = (e) => { e.stopPropagation(); menu.classList.toggle('hidden'); };
  document.getElementById('btn-rv-refund').onclick = () => {
    menu.classList.add('hidden');
    if (!currentView) return;
    document.getElementById('screen-receipt-view').style.zIndex = '';
    Customers.closeAll();
    openRefundSelect(currentView);
  };
  menu.querySelectorAll('[data-rv]').forEach((b) => {
    b.onclick = async () => {
      menu.classList.add('hidden');
      if (!currentView) return;
      const { order, items, payments, customer } = currentView;
      if (b.dataset.rv === 'delete') return deleteCurrentReceipt();
      if (b.dataset.rv === 'print') return printReceipt(order, items, payments);
      const email = b.dataset.rv === 'send' ? (customer?.email || '') : '';
      openShareDialog(order, items, payments, b.dataset.rv === 'send' ? { mode: 'email', email } : {});
    };
  });

  // Manage Sales hub: Past Receipts / Cash Management
  document.getElementById('msh-row-receipts').onclick = () => { Router.navigate('sales'); showSalesTab('receipts'); };
  document.getElementById('msh-row-cash').onclick = () => { Router.navigate('sales'); showSalesTab('cash'); };

  // title dropdown: only available from Past receipts, and only offers Refunds (see showSalesTab)
  const titleMenu = document.getElementById('sales-title-menu');
  document.getElementById('sales-title-btn').onclick = (e) => {
    e.stopPropagation();
    if (currentSalesTab !== 'receipts') return;
    titleMenu.classList.toggle('hidden');
  };
  titleMenu.querySelectorAll('[data-sales-tab]').forEach((b) => {
    b.onclick = () => { titleMenu.classList.add('hidden'); showSalesTab(b.dataset.salesTab); };
  });
  document.addEventListener('click', () => { menu.classList.add('hidden'); titleMenu.classList.add('hidden'); });

  // tablet left-hand nav (pos-layout.js) asks for a tab switch this way instead of clicking a dropdown item,
  // since the dropdown itself no longer carries "Past receipts" / "Cash management" entries
  window.addEventListener('qs:switch-sales-tab', (e) => { if (e.detail?.tab) showSalesTab(e.detail.tab); });

  // search + date (Past receipts)
  document.getElementById('inp-receipt-search').oninput = (e) => { receiptQuery = e.target.value; renderReceiptList(); };
  const dateInput = document.getElementById('inp-receipt-date');
  document.getElementById('btn-clear-receipt-date').onclick = () => { receiptDate = ''; dateInput.value = ''; loadPastReceipts(); };

  // search + date (Refunds)
  document.getElementById('inp-refund-search').oninput = (e) => { refundQuery = e.target.value; renderRefundList(); };
  const refundDateInput = document.getElementById('inp-refund-date');
  document.getElementById('btn-clear-refund-date').onclick = () => { refundDate = ''; refundDateInput.value = ''; loadRefunds(); };

  document.getElementById('btn-receipts-date').onclick = () => {
    const input = currentSalesTab === 'refunds' ? refundDateInput : dateInput;
    try { input.showPicker(); } catch (err) { input.click(); }
  };
  dateInput.onchange = () => { receiptDate = dateInput.value; loadPastReceipts(); };
  refundDateInput.onchange = () => { refundDate = refundDateInput.value; loadRefunds(); };

  // Refunds: print the currently filtered list (runs before Cash management's own print handler)
  document.getElementById('btn-cm-print').addEventListener('click', (e) => {
    if (currentSalesTab === 'refunds') { e.stopImmediatePropagation(); printRefundsListReport(); }
  }, true);

  bindRefundSelectScreen();
}

// =========================================================================
// Refunds: pick items from a receipt, create a refund, show its receipt
// =========================================================================
const r2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
let refundSource = null;         // { order, items, payments }
let refundSelections = new Map(); // itemIndex -> { productId, name, qty, price, note }

function refundTotalSoFar() {
  let t = 0;
  refundSelections.forEach((s) => { t += r2(s.qty * s.price); });
  return r2(t);
}

function renderRefundSelectRows() {
  const wrap = document.getElementById('rf-items');
  const items = refundSource.items;
  wrap.innerHTML = items.map((i, idx) => {
    const sel = refundSelections.get(idx);
    const qty = Number(i.quantity) || 0;
    const price = Number(i.unit_price) || 0;
    return `
    <div class="rf-row" data-idx="${idx}">
      <label class="rf-check" data-role="check"><input type="checkbox" data-idx="${idx}" ${sel ? 'checked' : ''}></label>
      <div class="rf-info" data-role="info">
        <div class="rf-name">${escHtml(i.product_name || 'Item')}${sel ? `<span class="rf-sub">Refund x ${sel.qty}</span>` : ''}</div>
      </div>
      <div class="rf-qty">x ${qty}</div>
      <div class="rf-price">${fmtMoney(price)}</div>
    </div>`;
  }).join('');

  wrap.querySelectorAll('.rf-row').forEach((row) => {
    const idx = Number(row.dataset.idx);
    row.querySelector('[data-role="info"]').onclick = () => openRefundItemEditor(idx);
    row.querySelector('input[type="checkbox"]').onclick = (e) => {
      e.stopPropagation();
      const i = refundSource.items[idx];
      if (e.target.checked) {
        refundSelections.set(idx, { productId: i.product_id, name: i.product_name, qty: Number(i.quantity) || 1, price: Number(i.unit_price) || 0, note: '' });
      } else {
        refundSelections.delete(idx);
      }
      renderRefundSelectRows();
      updateRefundTotals();
    };
  });
}

function updateRefundTotals() {
  const order = refundSource.order;
  document.getElementById('rf-discount').textContent = '0.00';
  document.getElementById('rf-tax').textContent = '0.00';
  document.getElementById('rf-total').textContent = fmtMoney(order.total);
  const amt = refundTotalSoFar();
  document.getElementById('rf-refund-amt').textContent = fmtMoney(amt);
  document.getElementById('btn-rf-submit').disabled = amt <= 0;
}

function openRefundSelect(view) {
  refundSource = { order: view.order, items: view.items, payments: view.payments };
  refundSelections = new Map();
  document.getElementById('rf-receipt-label').textContent = `Receipt: ${view.order.receipt_no}`;
  renderRefundSelectRows();
  updateRefundTotals();
  closeReceiptView();
  document.getElementById('screen-refund-select').classList.remove('hidden');
}

function openRefundItemEditor(idx) {
  const i = refundSource.items[idx];
  const maxQty = Number(i.quantity) || 1;
  const existing = refundSelections.get(idx);
  document.getElementById('qs-rf-edit')?.remove();
  const wrap = document.createElement('div');
  wrap.id = 'qs-rf-edit';
  wrap.className = 'rf-edit-backdrop';
  wrap.innerHTML = `
    <div class="rf-edit-card">
      <div class="rf-edit-head"><h3>${escHtml(i.product_name || 'Item')}</h3><button type="button" id="rf-edit-x" aria-label="Close">&times;</button></div>
      <div class="rf-edit-label">Quantity</div>
      <div class="rf-stepper">
        <button type="button" id="rf-qty-minus">-</button>
        <input type="number" id="rf-qty-input" inputmode="numeric" min="1" max="${maxQty}" value="${existing ? existing.qty : maxQty}" />
        <button type="button" id="rf-qty-plus">+</button>
      </div>
      <div class="rf-edit-label">Price</div>
      <div class="rf-edit-field"><input type="number" inputmode="decimal" step="0.01" id="rf-price-input" value="${existing ? existing.price : (Number(i.unit_price) || 0)}" /></div>
      <div class="rf-edit-label">Note</div>
      <div class="rf-edit-field"><input type="text" id="rf-note-input" value="${escHtml(existing ? existing.note : '')}" placeholder="Reason (optional)" /></div>
      <button type="button" class="rf-edit-save" id="rf-edit-save">SAVE</button>
    </div>`;
  document.body.appendChild(wrap);

  const qtyInput = wrap.querySelector('#rf-qty-input');
  const clampQty = () => {
    let v = Math.round(Number(qtyInput.value)) || 1;
    if (v < 1) v = 1;
    if (v > maxQty) v = maxQty;
    qtyInput.value = v;
  };
  wrap.querySelector('#rf-qty-minus').onclick = () => { qtyInput.value = Math.max(1, (Number(qtyInput.value) || 1) - 1); };
  wrap.querySelector('#rf-qty-plus').onclick = () => { qtyInput.value = Math.min(maxQty, (Number(qtyInput.value) || 1) + 1); };
  qtyInput.onchange = clampQty;

  const close = () => wrap.remove();
  wrap.querySelector('#rf-edit-x').onclick = close;
  wrap.onclick = (e) => { if (e.target === wrap) close(); };

  wrap.querySelector('#rf-edit-save').onclick = () => {
    clampQty();
    const qty = Number(qtyInput.value) || 1;
    const price = Number(wrap.querySelector('#rf-price-input').value) || 0;
    const note = wrap.querySelector('#rf-note-input').value.trim();
    refundSelections.set(idx, { productId: i.product_id, name: i.product_name, qty, price, note });
    close();
    renderRefundSelectRows();
    updateRefundTotals();
  };
}

// Writes the refund directly to the orders / order_items / payments tables (no server RPC for refunds
// exists yet, so this mirrors the direct-insert fallback already used for sales).
async function commitRefundTransaction() {
  if (!Shift.allowsSales()) {
    window.dispatchEvent(new CustomEvent('qs:need-shift'));
    UI.alert('Start a shift before processing a refund.');
    return null;
  }
  const items = [...refundSelections.values()];
  if (!items.length) return null;
  const origOrder = refundSource.order;
  const total = r2(items.reduce((s, i) => s + i.qty * i.price, 0));
  const suffix = Date.now().toString(36).toUpperCase().slice(-6);
  const refundNo = `${origOrder.receipt_no}-RF-${suffix}`;
  const orderId = crypto.randomUUID();
  const nowIso = new Date().toISOString();

  const orderPayload = {
    id: orderId,
    shop_id: Auth.currentShop?.id,
    cashier_id: Auth.currentUser?.id,
    customer_id: origOrder.customer_id || null,
    shift_id: Shift.state.shift?.id || null,
    receipt_no: refundNo,
    subtotal: total,
    discount_amount: 0,
    tax_amount: 0,
    total,
    order_status: 'refunded',
    service_type: origOrder.service_type || 'walk_in',
    synced_from_offline: !Net.up(),
    offline_created_at: !Net.up() ? nowIso : null,
    created_at: nowIso,
  };
  const itemsPayload = items.map((i) => ({
    id: crypto.randomUUID(), order_id: orderId, product_id: i.productId, product_name: i.name,
    quantity: i.qty, unit_price: i.price, cost_price: 0, tax_rate: 0, discount_amount: 0, total: r2(i.qty * i.price),
  }));
  const paymentsPayload = [{
    id: crypto.randomUUID(), order_id: orderId, payment_method: 'cash', amount: total,
    reference_no: null, reference_code: null, created_at: nowIso,
  }];
  const fullOrder = { ...orderPayload, items: itemsPayload, payments: paymentsPayload };

  let pushedOnline = false;
  // a shift opened offline only exists on this device until it syncs: the refund waits on the device too
  const shiftOnlyOnDevice = typeof orderPayload.shift_id === 'string' && orderPayload.shift_id.startsWith('local-');
  // no recent answer from the server -> save on the device at once; otherwise try quickly and fall back
  if (!shiftOnlyOnDevice && Net.confirmed() && supabase) {
    let refusal = null;
    try {
      const res = await UI.busy(async () => {
        // the server records the refund AND puts the stock back in one step (safe to retry)
        const r = await withTimeout(SyncEngine.processRefund(orderPayload, itemsPayload, paymentsPayload), 8000, 'refund');
        if (!r.missing) return r;
        // server function not installed yet (05_refund_stock_and_shift_people.sql): plain inserts, no stock restore
        const ins = await withTimeout(supabase.from('orders').insert([orderPayload]), 6000, 'refund');
        if (!ins.error) {
          await withTimeout(Promise.all([
            itemsPayload.length ? supabase.from('order_items').insert(itemsPayload) : null,
            supabase.from('payments').insert(paymentsPayload),
          ]), 6000, 'refund');
        }
        return ins;
      }, 'Saving refund...');
      const err = res?.error;
      const duplicate = err && (String(err.code) === '23505' || /duplicate key|already (exists|recorded|processed)/i.test(String(err.message || '')));
      if (!err || duplicate) pushedOnline = true;
      else if (/^(P0001|42501|22|23)/.test(String(err.code || ''))) refusal = err.message;
    } catch (e) { pushedOnline = false; }
    // the server answered and said no (shift closed, product from another store...): tell the cashier, save nothing
    if (refusal) throw new Error(refusal);
  }
  // receipt copy (+ the refund waiting to sync, if the server did not get it) + the returned stock, in ONE write
  await IDB.saveRefundLocally(fullOrder, itemsPayload, !pushedOnline);
  applyRefundToStockLabels(itemsPayload);
  return { order: fullOrder, synced: pushedOnline };
}

function bindRefundSelectScreen() {
  document.getElementById('btn-rf-back').onclick = () => {
    document.getElementById('screen-refund-select').classList.add('hidden');
    openReceiptView(refundSource.order.id);
  };
  document.getElementById('btn-rf-submit').onclick = async () => {
    const amt = refundTotalSoFar();
    if (amt <= 0) return;
    const sure = await UI.confirm('Are you sure you want to create refund?', { title: 'Create Refund', okLabel: 'YES', cancelLabel: 'CANCEL' });
    if (!sure) return;
    const btn = document.getElementById('btn-rf-submit');
    btn.disabled = true; btn.textContent = 'PROCESSING...';
    try {
      const result = await commitRefundTransaction();
      btn.disabled = false; btn.textContent = 'REFUND';
      if (!result) return;
      receiptCache.set(String(result.order.id), result.order);
      document.getElementById('screen-refund-select').classList.add('hidden');
      await openReceiptView(result.order.id);
      UI.toast(result.synced ? 'Refund created' : 'Refund saved offline - it will sync when online');
    } catch (err) {
      btn.disabled = false; btn.textContent = 'REFUND';
      UI.alert('Could not create the refund: ' + (err.message || err));
    }
  };
}

function printRefundsListReport() {
  if (!refundRows.length) return UI.alert('No refunds to print.');
  const rows = refundRows.map((r) => {
    const ref = parseRefundRef(r.receipt_no);
    return `<tr><td>${escHtml(ref.tag || r.receipt_no)}</td><td>${ref.original ? '#' + escHtml(ref.original) : ''}</td><td style="text-align:right;">${fmtMoney(r.total)}</td></tr>`;
  }).join('');
  const html = `<!doctype html><html><head><meta charset="utf-8"><title>Refunds</title>
  <style>body{font-family:monospace;font-size:12px;color:#000;}h3{text-align:center;}table{width:100%;border-collapse:collapse;}td,th{padding:3px 4px;border-bottom:1px solid #ccc;}</style></head>
  <body><h3>Refunds</h3><table><thead><tr><th>CR ID</th><th>Receipt</th><th style="text-align:right;">Amount</th></tr></thead><tbody>${rows}</tbody></table></body></html>`;
  printHtmlDoc(html);
}

// Cash Management tab: see js/cash-mgmt.js
async function refreshCashTab() {
  return CashMgmt.refresh();
}

async function loadProductCatalogManagement() {
  return CatalogUI.renderLists();
}

function populateInventoryDropdowns() {
  const items = productsList;
  const grnSel = document.getElementById('grn-product-select');
  const saSel = document.getElementById('sa-product-select');
  const togSel = document.getElementById('tog-product-select');

  const opts = items.map((i) => `<option value="${i.id}">${i.name} (Cur: ${i.stock_quantity ?? 0})</option>`).join('');
  if (grnSel) grnSel.innerHTML = opts;
  if (saSel) saSel.innerHTML = opts;
  if (togSel) togSel.innerHTML = opts;
}
// =========================================================================
// Terminal Operations (Customizer, Search, Drawer & Tender)
// =========================================================================
function bindTerminalActions() {
  const drawer = document.getElementById('side-drawer');
  const backdrop = document.getElementById('drawer-backdrop');

  document.querySelectorAll('#btn-open-drawer, #btn-sales-hub-menu').forEach((openDrawer) => {
    if (!openDrawer || !drawer || !backdrop) return;
    openDrawer.onclick = (e) => {
      e.preventDefault();
      drawer.classList.add('active');
      backdrop.classList.add('active');
    };
  });
  if (drawer && backdrop) {
    backdrop.onclick = () => {
      drawer.classList.remove('active');
      backdrop.classList.remove('active');
    };
  }

  const backOfficeLink = document.getElementById('link-goto-backoffice');
  if (backOfficeLink) {
    backOfficeLink.onclick = (e) => {
      e.preventDefault();
      // Plain redirect to the Back Office site in the device's own browser: no email, no auto sign-in.
      const url = CONFIG.BACKOFFICE_URL;
      if (window.QS_NATIVE && window.QS_PRINTER && window.QS_PRINTER.openExternal) {
        window.QS_PRINTER.openExternal({ url }).catch(() => window.open(url, '_blank'));
      } else {
        window.open(url, '_blank', 'noopener');
      }
    };
  }

  // 3-Dot Overflow Menu
  const overflow = document.getElementById('overflow-popup');
  const openOverflow = document.getElementById('btn-open-overflow');
  if (openOverflow && overflow) {
    openOverflow.onclick = (e) => {
      e.preventDefault();
      e.stopPropagation();
      overflow.classList.toggle('hidden');
      if (window.lucide) window.lucide.createIcons({ root: overflow });
    };

    window.addEventListener('click', (e) => {
      if (!overflow.classList.contains('hidden') && !overflow.contains(e.target) && e.target !== openOverflow) {
        overflow.classList.add('hidden');
      }
    });
  }

  const optClear = document.getElementById('opt-clear-cart');
  if (optClear) {
    optClear.onclick = async (e) => {
      e.preventDefault();
      if (await UI.confirm('Clear current ticket items?')) {
        Cart.clearTicket(true);
        if (overflow) overflow.classList.add('hidden');
      }
    };
  }

  const optSync = document.getElementById('opt-trigger-sync');
  if (optSync) {
    optSync.onclick = async (e) => {
      e.preventDefault();
      if (overflow) overflow.classList.add('hidden');
      await syncEverything();
    };
  }

  const drawerLock = document.getElementById('btn-drawer-lock');
  if (drawerLock) {
    drawerLock.onclick = (e) => {
      e.preventDefault();
      document.getElementById('side-drawer')?.classList.remove('active');
      document.getElementById('drawer-backdrop')?.classList.remove('active');
      lockTerminal();
    };
  }
  window.addEventListener('qs:lock-terminal', () => lockTerminal());

  const ticketDiscBtn = document.getElementById('btn-apply-ticket-discount');
  if (ticketDiscBtn) {
    ticketDiscBtn.onclick = async (e) => {
      e.preventDefault();
      const cur = Cart.ticketDiscount || 0;
      let value = cur > 0 ? String(cur) : '';
      for (;;) {
        const entered = await UI.prompt('Enter amount or discount code', { title: 'Discount', inputmode: 'text', value });
        if (entered === null) return;
        const typed = entered.replace(/,/g, '').trim();
        if (typed === '' || /^\d*\.?\d+$/.test(typed)) { Cart.setTicketDiscount(typed); return; }   // an amount (empty clears it)
        const found = await Discounts.find(typed);
        let res = found.error ? found : null;
        if (!res) {
          const t = Cart.getTotals();
          res = Discounts.amountFor(found.plan, { subtotal: t.subtotal, lineDiscount: t.discountAmount - Cart.ticketDiscount, itemCount: t.itemCount });
        }
        if (res.error) { UI.toast(res.error); value = entered; continue; }
        Cart.setTicketDiscount(res.amount);
        UI.toast(`Discount applied: ${found.plan.name || typed.toUpperCase()}`);
        return;
      }
    };
  }

  const searchWrap = document.getElementById('search-input-wrap');
  const searchInput = document.getElementById('inp-pos-search');
  const toggleSearch = document.getElementById('btn-toggle-search');
  if (toggleSearch && searchWrap && searchInput) {
    toggleSearch.onclick = (e) => {
      e.preventDefault();
      searchWrap.classList.toggle('hidden');
      if (!searchWrap.classList.contains('hidden')) searchInput.focus();
    };

    const filterCatalog = applyCatalogFilter;

    searchInput.oninput = filterCatalog;
    const catSelect = document.getElementById('sel-pos-category');
    if (catSelect) catSelect.onchange = filterCatalog;

    const scanBtn = document.getElementById('btn-pos-scan');
    if (scanBtn) {
      scanBtn.onclick = async (e) => {
        e.preventDefault();
        const code = await Scanner.scan();
        if (!code) return;
        const hit = productsList.find((p) => p.is_active !== false && (p.barcode === code || p.sku === code));
        if (hit) { Cart.addItem(hit, 1); UI.toast(`${hit.name} added`); }
        else { searchInput.value = code; filterCatalog(); UI.toast('No product with that barcode.'); }
      };
    }
  }

  const modalCust = document.getElementById('modal-item-customizer');
  const closeCust = document.getElementById('btn-close-customizer');
  if (closeCust && modalCust) {
    closeCust.onclick = (e) => {
      e.preventDefault();
      modalCust.classList.add('hidden');
    };
  }

  const qtyMinus = document.getElementById('btn-qty-minus');
  const qtyPlus = document.getElementById('btn-qty-plus');
  if (qtyMinus && qtyPlus) {
    qtyMinus.onclick = (e) => {
      e.preventDefault();
      const inp = document.getElementById('inp-custom-qty');
      inp.value = Math.max(1, (parseFloat(inp.value) || 1) - 1);
    };
    qtyPlus.onclick = (e) => {
      e.preventDefault();
      const inp = document.getElementById('inp-custom-qty');
      inp.value = (parseFloat(inp.value) || 1) + 1;
    };
  }

  const confirmAdd = document.getElementById('btn-confirm-item-add');
  if (confirmAdd && modalCust) {
    confirmAdd.onclick = (e) => {
      e.preventDefault();
      if (!currentCustomizingProduct) return;
      const qty = parseFloat(document.getElementById('inp-custom-qty').value) || 1;
      const price = parseFloat(document.getElementById('inp-custom-price').value) || 0;
      const disc = parseFloat(document.getElementById('inp-custom-discount').value) || 0;
      const remark = document.getElementById('inp-custom-remark').value.trim();

      if (editingLineIndex !== null) Cart.updateLine(editingLineIndex, qty, price, disc, customDiscountMode, remark);   // ADD = keep it on the receipt
      else Cart.addItem(currentCustomizingProduct, qty, price, disc, customDiscountMode, remark);
      editingLineIndex = null;
      modalCust.classList.add('hidden');
    };
  }

  const removeBtn = document.getElementById('btn-remove-from-receipt');
  if (removeBtn && modalCust) {
    removeBtn.onclick = (e) => {
      e.preventDefault();
      if (editingLineIndex !== null) Cart.removeItem(editingLineIndex);
      editingLineIndex = null;
      modalCust.classList.add('hidden');
    };
  }

  const discFixed = document.getElementById('btn-disc-mode-fixed');
  const discPct = document.getElementById('btn-disc-mode-pct');
  if (discFixed && discPct) {
    discFixed.onclick = (e) => { e.preventDefault(); customDiscountMode = 'fixed'; paintDiscMode(); };
    discPct.onclick = (e) => { e.preventDefault(); customDiscountMode = 'pct'; paintDiscMode(); };
  }

  // tapping a line in View Items (phone) or the ticket panel (tablet)
  window.addEventListener('qs:edit-ticket-line', (e) => {
    const index = e.detail?.index;
    const line = Cart.items[index];
    if (!line) return;
    const product = productsList.find((p) => p.id === line.id) || { id: line.id, name: line.name, retail_price: line.unitPrice };
    openItemCustomizer(product, index);
  });

  Customers.init();

  const chargeBtn = document.getElementById('btn-charge-ticket');
  Checkout.init({
    commit: (payments) => commitSaleTransaction(payments),
    onNewSale: () => { /* ticket was cleared when the sale was recorded */ },
  });
  if (chargeBtn) {
    chargeBtn.onclick = (e) => {
      e.preventDefault();
      if (Terminal.isBlocked()) {
        UI.alert('This POS was deactivated by your administrator. Ask them to activate it in the back office.');
        return;
      }
      if (!Shift.allowsSales()) {
        window.dispatchEvent(new CustomEvent('qs:need-shift'));
        UI.alert('Start a shift before making sales.');
        return;
      }
      if (!Cart.items.length) {
        UI.alert('Your ticket is empty. Tap an item to add it to the ticket.');
        return;
      }
      Checkout.open();
    };
  }
}

function paintDiscMode() {
  const fixed = document.getElementById('btn-disc-mode-fixed');
  const pct = document.getElementById('btn-disc-mode-pct');
  if (!fixed || !pct) return;
  fixed.textContent = Currency.code;
  const on = 'background:var(--primary-teal-light); color:var(--primary-teal); font-weight:700; padding:6px 12px; border:none; border-radius:3px; cursor:pointer;';
  const off = 'background:#f1f5f9; color:var(--text-main); font-weight:700; padding:6px 12px; border:none; border-radius:3px; cursor:pointer;';
  fixed.style.cssText = customDiscountMode === 'pct' ? off : on;
  pct.style.cssText = customDiscountMode === 'pct' ? on : off;
}

// Item screen. Adding a new item (lineIndex = null) or changing / removing a line of the ticket.
function openItemCustomizer(product, lineIndex = null) {
  currentCustomizingProduct = product;
  editingLineIndex = lineIndex;
  const line = lineIndex !== null ? Cart.items[lineIndex] : null;
  const modal = document.getElementById('modal-item-customizer');
  const rawPrice = line ? line.unitPrice : (product.retail_price ?? product.price ?? 0);

  document.getElementById('customizer-item-name').textContent = (line ? line.name : product.name) || 'Custom Item';
  document.getElementById('inp-custom-price').value = Number(rawPrice).toFixed(2);
  document.getElementById('inp-custom-qty').value = line ? Number(line.quantity.toFixed(2)) : 1;
  document.getElementById('inp-custom-discount').value = line ? Number(line.discountAmount || 0).toFixed(2) : '0.00';
  document.getElementById('inp-custom-remark').value = line ? (line.remark || '') : '';
  document.getElementById('btn-remove-from-receipt')?.classList.toggle('hidden', !line);

  customDiscountMode = line ? 'fixed' : 'pct';
  paintDiscMode();
  modal.classList.remove('hidden');
}

async function syncEverything() {
  if (!navigator.onLine) {
    UI.alert('Device is currently offline. Connect to the internet to sync catalog and orders.');
    return;
  }

  try {
    await Auth.refreshLocalCatalog(Auth.currentShop?.id);
    await loadCatalogData();
    await SyncEngine.syncPendingData();
    UI.alert('Catalog and pending sales synchronized successfully.');
  } catch (err) {
    UI.alert('Sync encountered an issue: ' + err.message);
  }
}

// =========================================================================
// Authentication Execution & Dynamic Country Selection
// =========================================================================
function bindAuthFlows() {
  const regCountrySelect = document.getElementById('reg-country');
  if (regCountrySelect) {
    regCountrySelect.onchange = () => {
      const selected = regCountrySelect.options[regCountrySelect.selectedIndex];
      const flag = selected.dataset.flag || '🇰🇪';
      const code = selected.dataset.code || '+254';
      
      const flagLbl = document.getElementById('lbl-reg-flag');
      const phoneInp = document.getElementById('reg-phone');

      if (flagLbl) flagLbl.textContent = flag;
      if (phoneInp) phoneInp.placeholder = `${code} 7...`;
    };
  }

  const formLogin = document.getElementById('form-mobile-login');
  if (formLogin) {
    const emailEl = document.getElementById('login-email');
    const lastEmail = localStorage.getItem('qs_pos_last_email');   // never the password
    if (lastEmail) emailEl.value = lastEmail;

    formLogin.onsubmit = async (e) => {
      e.preventDefault();
      const btn = document.getElementById('btn-submit-login');
      if (btn.disabled) return;
      const email = emailEl.value.trim();
      const pwd = document.getElementById('login-password').value;
      if (!email) return UI.alert('Enter your email.');
      if (!pwd) return UI.alert('Enter your password.');

      btn.disabled = true;
      btn.textContent = 'SIGNING IN...';
      try {
        try {
          await Auth.signIn(email, pwd);
        } catch (signErr) {
          // a company-wide administrator on a device with no store yet: choose the store, then finish
          if (!Auth.shopChoices?.length) throw signErr;
          const chosen = await chooseShop(Auth.shopChoices);
          if (!chosen) { try { await Auth.signOut(); } catch (e) { /* ignore */ } return; }
          localStorage.setItem('qs_pos_shop', JSON.stringify({ id: chosen.id, name: chosen.name || '' }));
          if (!(await Auth.syncSession())) throw new Error(Auth.lastRejection || 'Sign-in could not be completed.');
        }
        localStorage.setItem('qs_pos_last_email', email);
        document.getElementById('login-password').value = '';
        const shop = Auth.currentShop;
        if (shop?.id) localStorage.setItem('qs_pos_shop', JSON.stringify({ id: shop.id, name: shop.name || '' }));
        if (getStoredShop()?.id) {
          // setup done: the login is kept on this device and the terminal locks; people continue with their PIN
          localStorage.setItem(LOCK_FLAG, '1');
          sessionStorage.removeItem(UNLOCKED_FLAG);
          showPinLock();
        } else {
          localStorage.removeItem(LOCK_FLAG);
          bootTerminal();
        }
      } catch (err) {
        UI.alert(err.message || 'Sign-in failed.');
      } finally {
        btn.disabled = false;
        btn.textContent = 'SIGN IN';
      }
    };
  }

  const formReg = document.getElementById('form-mobile-reg');
  if (formReg) {
    formReg.onsubmit = async (e) => {
      e.preventDefault();
      const btn = document.getElementById('btn-submit-reg');
      btn.disabled = true;
      btn.textContent = 'DISPATCHING CODE...';

      const fullName = document.getElementById('reg-fullname').value.trim();
      const email = document.getElementById('reg-email').value.trim();
      const password = document.getElementById('reg-password').value;
      const bizName = document.getElementById('reg-biz-name').value.trim();
      const bizType = document.getElementById('reg-biz-type').value;
      const phone = document.getElementById('reg-phone').value.trim();
      const country = regCountrySelect?.value || 'Kenya';

      try {
        await Auth.signUp(email, password, fullName, bizName, bizType, phone, country);
        pendingEmail = email;
        const targetEmailEl = document.getElementById('lbl-otp-target-email');
        if (targetEmailEl) targetEmailEl.textContent = email;
        Router.navigate('otp');
      } catch (err) {
        UI.alert(err.message || 'Registration failed.');
      } finally {
        btn.disabled = false;
        btn.textContent = 'SUBMIT';
      }
    };
  }
}

// =========================================================================
// Commit Sale Transaction
// =========================================================================
function loadSettingsControls() {
  SettingsUI.refresh();
  applyScanButton();
}

// After a sale only the stock of the sold items changed: update those numbers in memory and on screen
// instead of re-reading and re-drawing the whole catalog (which made every sale slower as the catalog grew).
function applySaleToStockLabels(lines) {
  (lines || []).forEach((l) => {
    const p = productsList.find((x) => x.id === l.product_id);
    if (!p) return;
    if (p.stock_quantity != null) p.stock_quantity = (parseFloat(p.stock_quantity) || 0) - (parseFloat(l.quantity) || 0);
    if (p.track_inventory === false) return;
    const sub = document.querySelector(`#pos-items-container .product-list-row[data-id="${CSS.escape(String(p.id))}"] .m-psub`);
    if (sub && p.stock_quantity != null) sub.textContent = `${p.stock_quantity} In Stock`;
  });
}

// A refund puts stock back: same idea as applySaleToStockLabels, the other way round.
function applyRefundToStockLabels(lines) {
  (lines || []).forEach((l) => {
    const p = productsList.find((x) => x.id === l.product_id);
    if (!p) return;
    if (p.stock_quantity != null) p.stock_quantity = (parseFloat(p.stock_quantity) || 0) + (parseFloat(l.quantity) || 0);
    if (p.track_inventory === false) return;
    const sub = document.querySelector(`#pos-items-container .product-list-row[data-id="${CSS.escape(String(p.id))}"] .m-psub`);
    if (sub && p.stock_quantity != null) sub.textContent = `${p.stock_quantity} In Stock`;
  });
}

// Records the sale. `payments` = [{ method, amount, ref }] (one entry, or several for a split payment).
// Returns { order, synced } on success, or null when the sale was refused (the checkout screen stays open).
async function commitSaleTransaction(payments) {
  if (!Shift.allowsSales()) {
    window.dispatchEvent(new CustomEvent('qs:need-shift'));
    UI.alert('Start a shift before making sales.');
    return null;
  }
  if (!Auth.currentShop?.id) {
    UI.alert('Connect to the internet once to confirm your store before selling offline.');
    return null;
  }

  const totals = Cart.getTotals();
  const receiptNo = `QS-M-${docStamp()}`;
  const orderId = crypto.randomUUID();
  const nowIso = new Date().toISOString();

  const orderPayload = {
    id: orderId,
    shop_id: Auth.currentShop?.id,
    cashier_id: Auth.currentUser?.id,
    customer_id: Cart.selectedCustomer?.id || null,
    shift_id: Shift.state.shift?.id || null,
    receipt_no: receiptNo,
    subtotal: totals.subtotal,
    discount_amount: totals.discountAmount,
    tax_amount: totals.taxAmount,
    // only sent when a charge applies, so a shop without charges never needs the new columns
    ...(totals.chargeAmount > 0 ? { charge_amount: totals.chargeAmount, charge_details: totals.chargeLines.map((l) => ({ name: l.name, amount: l.amount })) } : {}),
    total: totals.grandTotal,
    order_status: 'completed',
    service_type: 'walk_in',
    synced_from_offline: !Net.up(),
    offline_created_at: !Net.up() ? nowIso : null,
    created_at: nowIso,
  };

  const itemsPayload = Cart.items.map((i) => ({
    id: crypto.randomUUID(),
    order_id: orderId,
    product_id: i.id,
    product_name: i.name,
    quantity: i.quantity,
    unit_price: i.unitPrice,
    cost_price: i.costPrice || 0,
    tax_rate: 0,
    discount_amount: 0,
    total: i.total,
    remark: i.remark || null,
  }));

  const parts = (payments && payments.length ? payments : [{ method: 'cash', amount: totals.grandTotal, ref: '' }])
    .map((p) => ({ method: p.method, amount: Number(p.amount) || 0, ref: (p.ref || '').trim() }));
  // keep the payments adding up exactly to the order total (cents rounding)
  const diff = Math.round((totals.grandTotal - parts.reduce((s, p) => s + p.amount, 0)) * 100) / 100;
  if (diff !== 0) parts[parts.length - 1].amount = Math.round((parts[parts.length - 1].amount + diff) * 100) / 100;

  const paymentsPayload = parts.map((p) => ({
    id: crypto.randomUUID(),
    order_id: orderId,
    payment_method: p.method,
    amount: p.amount,
    reference_no: p.ref || null,
    reference_code: p.ref || null,
    created_at: nowIso,
  }));

  const fullOrder = {
    ...orderPayload,
    customer: Customers.snapshot(Cart.selectedCustomer),   // kept with the receipt so it prints the customer's details offline too
    items: itemsPayload,
    payments: paymentsPayload
  };

  // SAVE FIRST, ON THE DEVICE, IN ONE TRANSACTION (stock + the sale waiting to sync + its receipt). This is the only
  // thing the cashier waits for - a few milliseconds, the same online or offline. No network call is in the way.
  await IDB.saveSaleLocally(fullOrder, itemsPayload);

  Cart.clearTicket(false);
  applySaleToStockLabels(itemsPayload);   // only the stock figures of the sold items change - no full catalog reload

  // SEND IN THE BACKGROUND, right away when the connection is there (never awaited). The sync engine removes the sale
  // from "waiting" once the server has it, and tells the cashier if the server refuses it (see qs:sale-rejected).
  if (Net.up()) SyncEngine.syncPendingData();

  return { order: fullOrder, synced: Net.up() };
}

// The server refused a sale that was already saved on this device (e.g. the shift was closed on another device).
// The sale is NOT lost - it stays in "waiting to sync" - but the cashier must know about it.
const infoLines = (i) => i ? `\n\nDetails (for support):\nstore: ${i.shop || '-'}\ncashier: ${i.cashier || '-'}\nsigned-in session: ${i.session_user || 'NONE'}\nlogged-in user: ${i.app_user || '-'}\nshift: ${i.shift || '-'}` : '';
window.addEventListener('qs:sale-rejected', (e) => {
  const d = e.detail || {};
  Device.warn();
  UI.alert(`Sale ${d.receipt_no || ''} is saved on this device but the server did not accept it:\n\n${d.message || 'Unknown reason'}\n\nAsk a manager to check it.${infoLines(d.info)}`, { title: 'Sale not synced' });
});
const shownProblems = new Map();
window.addEventListener('qs:sync-problem', (e) => {
  const d = e.detail || {};
  // each distinct problem is shown once per 10 minutes (the sync retries every 30 s and must not nag)
  if (Date.now() - (shownProblems.get(d.key) || 0) < 600000) return;
  shownProblems.set(d.key, Date.now());
  UI.alert(`${d.message}${infoLines(d.info)}`, { title: d.title || 'Not synced' });
});

// Collision-proof document number part: YYMMDD-HHMMSS + 2 random chars (e.g. 261203-1430557K)
function docStamp() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, "0");
  return `${String(d.getFullYear()).slice(2)}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}${Math.random().toString(36).slice(2, 4).toUpperCase()}`;
}
