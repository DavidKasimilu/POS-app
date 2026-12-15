import { Cart } from './cart.js';
import { Currency } from './currency.js';
import { UI } from './ui.js';
import { isTablet } from './settings-ui.js';
import { Charges } from './charges.js';

// ---------------------------------------------------------------------------
// Layout helpers for the sales screen:
//   - category picker that looks like part of the app (phones) / category list (tablets)
//   - ticket panel: what is in the current sale, with quantity edit and remove
//   - tablet layout (html.tablet-wide): categories | items | ticket, payment with a keypad,
//     and left-hand menus for Manage Sales and Products
// Phones keep their layout; only the category picker and a new "ticket" button are added there.
// ---------------------------------------------------------------------------

const $ = (id) => document.getElementById(id);
const esc = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const icons = (root) => { if (window.lucide) window.lucide.createIcons({ root: root || document }); };
const fmt = (n) => Currency.fmt(n);
const root = document.documentElement;

// ---------------------------------------------------------------------------
// Bottom sheet (used by the category picker and the phone ticket view)
// ---------------------------------------------------------------------------
function openSheet({ title, html, onMount }) {
  const wrap = document.createElement('div');
  wrap.className = 'm-sheet-backdrop';
  wrap.innerHTML = `
    <div class="m-sheet" role="dialog" aria-modal="true">
      <div class="m-sheet-grip"></div>
      ${title ? `<div class="m-sheet-title">${esc(title)}</div>` : ''}
      <div class="m-sheet-body">${html}</div>
    </div>`;
  document.body.appendChild(wrap);
  requestAnimationFrame(() => wrap.classList.add('open'));
  const close = () => { wrap.classList.remove('open'); setTimeout(() => wrap.remove(), 180); };
  wrap.onclick = (e) => { if (e.target === wrap) close(); };
  icons(wrap);
  if (onMount) onMount(wrap, close);
  return close;
}

// ---------------------------------------------------------------------------
// Ticket panel
// ---------------------------------------------------------------------------
// one row per charge: always-on charges just show their amount; "cashier chooses" charges get a tick box
function chargeRows(totals) {
  return Charges.list().map((c) => {
    const line = (totals.chargeLines || []).find((l) => l.id === c.id);
    if (c.apply_mode === 'manual') {
      const on = !!line;
      return `<button type="button" class="tk-row tk-charge ${on ? 'on' : ''}" data-charge="${esc(c.id)}">
        <span><i data-lucide="${on ? 'check-square' : 'square'}"></i> ${esc(c.name)}</span><span>${on ? esc(fmt(line.amount)) : ''}</span></button>`;
    }
    return line ? `<div class="tk-row"><span>${esc(c.name)}</span><span>${esc(fmt(line.amount))}</span></div>` : '';
  }).join('');
}

function ticketHtml(editable) {
  const totals = Cart.getTotals();
  if (!Cart.items.length) return '<div class="tk-empty">The ticket is empty.<br>Tap an item to add it.</div>';
  const lines = Cart.items.map((it, i) => `
    <div class="tk-line ${editable ? 'editable' : ''}" data-i="${i}">
      <div class="tk-name"><span>${esc(it.name)}</span> <span class="tk-x">x ${esc(Number(it.quantity.toFixed(2)))}</span>${editable ? '<i data-lucide="pencil"></i>' : ''}
        ${it.remark ? `<div class="tk-remark">Remark: ${esc(it.remark)}</div>` : ''}
        ${it.discountAmount ? `<div class="tk-note">Discount ${esc(fmt(it.discountAmount))}</div>` : ''}</div>
      <div class="tk-amt">${esc(fmt(it.unitPrice * it.quantity))}</div>
    </div>`).join('');
  return `
    <div class="tk-lines">${lines}</div>
    <div class="tk-totals">
      ${totals.discountAmount ? `<div class="tk-row"><span>Discount</span><span>${esc(fmt(totals.discountAmount))}</span></div>` : ''}
      <div class="tk-row"><span>Sub total</span><span>${esc(fmt(totals.subtotal))}</span></div>
      ${totals.taxAmount ? `<div class="tk-row"><span>Tax</span><span>${esc(fmt(totals.taxAmount))}</span></div>` : ''}
      ${chargeRows(totals)}
      <div class="tk-row total"><span>Total</span><span>${esc(fmt(totals.grandTotal))}</span></div>
    </div>`;
}

function editLine(index) {
  window.dispatchEvent(new CustomEvent('qs:edit-ticket-line', { detail: { index } }));
}

function paintTicket(el) {
  const editable = el.dataset.editable === '1';
  el.innerHTML = ticketHtml(editable);
  icons(el);
  el.querySelectorAll('.tk-charge').forEach((b) => { b.onclick = () => { Charges.toggle(b.dataset.charge); Cart.notifyUpdate(); }; });
  if (editable) el.querySelectorAll('.tk-line').forEach((row) => { row.onclick = () => editLine(Number(row.dataset.i)); });
}

function paintAllTickets() {
  document.querySelectorAll('.tk-panel').forEach(paintTicket);
  const totals = Cart.getTotals();
  const count = Math.round(totals.itemCount * 100) / 100;
  document.querySelectorAll('.tk-count').forEach((el) => { el.textContent = count; el.classList.toggle('empty', !count); });
  document.querySelectorAll('.vi-count').forEach((el) => { el.textContent = count; });
  $('btn-view-items')?.classList.toggle('hidden', !count);
  if (!count) closeViewItems();
  document.querySelectorAll('.tk-charge-amount').forEach((el) => { el.textContent = fmt(totals.grandTotal); });
  const cust = Cart.selectedCustomer?.name || '';
  document.querySelectorAll('.tk-customer-name').forEach((el) => { el.textContent = cust || 'Select customer'; el.classList.toggle('placeholder', !cust); });
  markQuantities();
}

// quantity badge on items that are in the ticket
function markQuantities() {
  const qty = new Map();
  Cart.items.forEach((it) => qty.set(it.id, (qty.get(it.id) || 0) + it.quantity));
  document.querySelectorAll('#pos-items-container .product-list-row').forEach((row) => {
    const q = qty.get(row.dataset.id);
    let badge = row.querySelector('.m-qty-badge');
    if (q) {
      if (!badge) { badge = document.createElement('span'); badge.className = 'm-qty-badge'; row.appendChild(badge); }
      badge.textContent = Math.round(q * 100) / 100;
    } else if (badge) {
      badge.remove();
    }
  });
}

// ---------------------------------------------------------------------------
// Category picker
// ---------------------------------------------------------------------------
function categoryOptions() {
  const sel = $('sel-pos-category');
  return sel ? [...sel.options].map((o) => ({ value: o.value, label: o.textContent })) : [];
}

function setCategory(value) {
  const sel = $('sel-pos-category');
  if (!sel) return;
  sel.value = value;
  sel.dispatchEvent(new Event('change'));
}

function syncCategories() {
  const sel = $('sel-pos-category');
  if (!sel) return;
  const current = sel.value || 'all';
  const options = categoryOptions();
  const label = (options.find((o) => o.value === current) || options[0] || { label: 'All Items' }).label;

  const lbl = $('lbl-category');
  if (lbl) lbl.textContent = label;

  const list = $('tb-cat-list');
  if (list) {
    list.innerHTML = options.map((o) => `<button type="button" class="tb-cat ${o.value === current ? 'active' : ''}" data-v="${esc(o.value)}">${esc(o.label === 'All Items' ? 'All' : o.label)}</button>`).join('');
    list.querySelectorAll('[data-v]').forEach((b) => { b.onclick = () => setCategory(b.dataset.v); });
  }
}

function buildCategoryPicker() {
  const wrap = document.querySelector('.category-dropdown-wrap');
  const sel = $('sel-pos-category');
  if (!wrap || !sel || $('btn-category-picker')) return;
  wrap.insertAdjacentHTML('beforeend', '<button type="button" class="m-cat-btn" id="btn-category-picker"><span id="lbl-category">All Items</span><i data-lucide="chevron-down"></i></button>');
  sel.classList.add('native-hidden');
  icons(wrap);
  $('btn-category-picker').onclick = () => {
    const current = sel.value;
    openSheet({
      title: 'Category',
      html: `<div class="m-sheet-list">${categoryOptions().map((o) => `
        <button type="button" class="m-sheet-row ${o.value === current ? 'sel' : ''}" data-v="${esc(o.value)}">
          <span>${esc(o.label)}</span>${o.value === current ? '<i data-lucide="check"></i>' : ''}
        </button>`).join('')}</div>`,
      onMount: (el, close) => {
        el.querySelectorAll('[data-v]').forEach((b) => { b.onclick = () => { setCategory(b.dataset.v); close(); }; });
      },
    });
  };
  new MutationObserver(syncCategories).observe(sel, { childList: true });
  sel.addEventListener('change', syncCategories);
  syncCategories();
}

// ---------------------------------------------------------------------------
// Phone: "View Items (n)" in the top bar opens the ticket as a page
// ---------------------------------------------------------------------------
function closeViewItems() { $('screen-ticket')?.classList.add('hidden'); }

function bindViewItems() {
  const btn = $('btn-view-items');
  const screen = $('screen-ticket');
  if (!btn || !screen) return;
  btn.onclick = () => { screen.classList.remove('hidden'); paintAllTickets(); };
  $('vt-back').onclick = closeViewItems;
  const proxy = (from, to) => { $(from).onclick = (e) => { e.preventDefault(); $(to)?.click(); }; };
  proxy('vt-discount', 'btn-apply-ticket-discount');
  proxy('vt-customer', 'btn-open-customer-modal');
  proxy('vt-more', 'btn-open-overflow');
  $('vt-charge').onclick = (e) => { e.preventDefault(); $('btn-charge-ticket')?.click(); };
  screen.dataset.subBack = '1';
  // leaving the sales screen (menu, other pages) closes it too
  new MutationObserver(() => { if ($('screen-pos')?.classList.contains('hidden')) closeViewItems(); })
    .observe($('screen-pos'), { attributes: true, attributeFilter: ['class'] });
}

// ---------------------------------------------------------------------------
// Tablet layout
// ---------------------------------------------------------------------------
let tabletBuilt = false;
let hostHome = null;      // where the items list lives on phones

function buildTabletSales() {
  const screen = $('screen-pos');
  if (!screen || $('tablet-sales')) return;
  const el = document.createElement('div');
  el.id = 'tablet-sales';
  el.innerHTML = `
    <aside class="tb-cats">
      <div class="tb-cats-head"><button type="button" id="tb-menu" aria-label="Menu"><i data-lucide="menu"></i></button></div>
      <nav id="tb-cat-list"></nav>
    </aside>
    <section class="tb-items">
      <div class="tb-search">
        <i data-lucide="search"></i>
        <input type="text" id="tablet-search" placeholder="Search All Items" autocomplete="off" />
        <button type="button" id="tb-scan" class="hidden" aria-label="Scan barcode"><i data-lucide="scan-barcode"></i></button>
      </div>
      <div class="tb-items-host" id="tb-items-host"></div>
    </section>
    <aside class="tb-ticket">
      <div class="tb-ticket-head">
        <span id="tb-offline" class="tb-offline hidden" title="Offline"><i data-lucide="wifi-off"></i></span>
        <button type="button" id="tb-discount" aria-label="Ticket discount"><i data-lucide="tag"></i></button>
        <button type="button" id="tb-customer-btn" aria-label="Customer"><i data-lucide="user-plus"></i></button>
        <span class="tk-count empty">0</span>
        <button type="button" id="tb-more" aria-label="More"><i data-lucide="more-vertical"></i></button>
      </div>
      <button type="button" class="tb-customer-row" id="tb-customer-row"><span class="tk-customer-name placeholder">Select customer</span></button>
      <div class="tk-panel tb-ticket-body" data-editable="1"></div>
      <div class="tb-ticket-foot"><button type="button" class="btn-primary-blue" id="tb-charge">CHARGE <span class="tk-charge-amount">0.00</span></button></div>
    </aside>`;
  screen.appendChild(el);
  icons(el);

  const proxy = (from, to) => { $(from).onclick = (e) => { e.preventDefault(); $(to)?.click(); }; };
  proxy('tb-menu', 'btn-open-drawer');
  proxy('tb-discount', 'btn-apply-ticket-discount');
  proxy('tb-customer-btn', 'btn-open-customer-modal');
  proxy('tb-customer-row', 'btn-open-customer-modal');
  proxy('tb-more', 'btn-open-overflow');
  proxy('tb-charge', 'btn-charge-ticket');
  proxy('tb-scan', 'btn-pos-scan');

  const search = $('tablet-search');
  search.oninput = () => {
    const orig = $('inp-pos-search');
    if (orig) { orig.value = search.value; orig.dispatchEvent(new Event('input')); }
  };
}

function buildPaymentTicket() {
  const screen = $('screen-payment');
  if (!screen || $('pay-ticket-col')) return;
  const col = document.createElement('aside');
  col.id = 'pay-ticket-col';
  col.innerHTML = `
    <button type="button" class="tb-customer-row" id="pay-customer-row"><span class="tk-customer-name placeholder">Select customer</span><i data-lucide="user-plus"></i></button>
    <div class="tk-panel" data-editable="0"></div>`;
  screen.appendChild(col);
  icons(col);
  $('pay-customer-row').onclick = () => $('btn-pay-customer')?.click();

  // on-screen keypad (tablets): types into the cash received box
  const wrap = $('pay-cash-wrap');
  const input = $('pay-cash-input');
  if (wrap && input && !wrap.querySelector('.pay-keypad')) {
    const keys = ['1', '2', '3', '4', '5', '6', '7', '8', '9', '0', '.', 'CLEAR'];
    const pad = document.createElement('div');
    pad.className = 'pay-keypad';
    pad.innerHTML = keys.map((k) => `<button type="button" data-k="${k}">${k}</button>`).join('');
    input.insertAdjacentElement('afterend', pad);
    pad.querySelectorAll('[data-k]').forEach((b) => {
      b.onclick = () => {
        const k = b.dataset.k;
        let v = input.dataset.typed === '1' ? input.value : '';
        if (k === 'CLEAR') v = '';
        else if (k === '.') { if (!v.includes('.')) v = (v || '0') + '.'; }
        else if (!/\.\d{2}$/.test(v)) v += k;
        input.dataset.typed = k === 'CLEAR' ? '0' : '1';
        input.value = v;
        input.dispatchEvent(new Event('input'));
      };
    });
    // each time the payment page opens, the first key replaces the suggested amount
    new MutationObserver(() => { if (!screen.classList.contains('hidden')) input.dataset.typed = '0'; })
      .observe(screen, { attributes: true, attributeFilter: ['class'] });
  }
}

// ---------------------------------------------------------------------------
// Manage Sales (tablet): the receipt detail becomes a real third grid column
// (nav | list | receipt) instead of a panel floating over the list, so it
// stays docked next to Past receipts / Refunds. Moved back out to its normal
// place (top-level, full-screen overlay) for every other use - e.g. a receipt
// opened from a customer's purchase history, or on phones.
// ---------------------------------------------------------------------------
let rvHome = null; // { parent, next } for #screen-receipt-view's normal position

function placeReceiptForSales(into) {
  const rv = $('screen-receipt-view');
  const sales = $('screen-sales');
  if (!rv || !sales) return;
  if (into) {
    if (rv.parentElement !== sales) {
      rvHome = { parent: rv.parentElement, next: rv.nextSibling };
      sales.appendChild(rv);
    }
  } else if (rv.parentElement === sales) {
    const home = rvHome || { parent: document.body, next: null };
    home.parent.insertBefore(rv, home.next && home.next.parentNode === home.parent ? home.next : null);
    rvHome = null;
  }
}

function buildSideMenus() {
  // Manage Sales: left menu
  const sales = $('screen-sales');
  if (sales && !$('tb-sales-nav')) {
    const nav = document.createElement('nav');
    nav.id = 'tb-sales-nav';
    nav.className = 'tb-side-nav';
    nav.innerHTML = `
      <button type="button" data-t="receipts" class="active">Past receipts</button>
      <button type="button" data-t="cash">Cash management</button>`;
    sales.appendChild(nav);
    nav.querySelectorAll('[data-t]').forEach((b) => {
      b.onclick = () => {
        window.dispatchEvent(new CustomEvent('qs:switch-sales-tab', { detail: { tab: b.dataset.t } }));
        nav.querySelectorAll('button').forEach((x) => x.classList.toggle('active', x === b));
      };
    });
    // staff do not see Cash management (app.js dispatches this whenever role access is (re)applied)
    const syncCash = () => nav.querySelector('[data-t="cash"]')?.classList.toggle('hidden', !!window.__qsStaffHideCashMgmt);
    window.addEventListener('qs:role-access-applied', syncCash);
    syncCash();
  }
}

// Switches between the phone layout and the tablet layout when the screen turns
function applyLayout() {
  const wide = isTablet() && window.innerWidth >= 900;
  const was = root.classList.contains('tablet-wide');
  root.classList.toggle('tablet', isTablet());
  root.classList.toggle('tablet-wide', wide);
  const payInput = $('pay-cash-input');
  if (payInput) payInput.setAttribute('inputmode', wide ? 'none' : 'decimal');   // tablets use the on-screen keypad
  if (wide === was && tabletBuilt) return;

  if (wide) {
    buildTabletSales();
    buildPaymentTicket();
    buildSideMenus();
    tabletBuilt = true;
    const list = $('pos-items-container');
    const host = $('tb-items-host');
    if (list && host && list.parentElement !== host) {
      hostHome = { parent: list.parentElement, next: list.nextSibling };
      host.appendChild(list);
    }
    syncCategories();
  } else if (hostHome) {
    const list = $('pos-items-container');
    if (list) hostHome.parent.insertBefore(list, hostHome.next && hostHome.next.parentNode === hostHome.parent ? hostHome.next : null);
    hostHome = null;
  }
  paintAllTickets();
}

export const PosLayout = {
  init() {
    buildCategoryPicker();
    bindViewItems();
    // the 3-dot menu sits above every page (it is used from the sales page, View Items and the tablet ticket)
    const popup = $('overflow-popup');
    if (popup && popup.parentElement !== document.body) document.body.appendChild(popup);
    window.addEventListener('cart-updated', paintAllTickets);
    window.addEventListener('qs:charges-refreshed', paintAllTickets);
    window.addEventListener('qs:prefs-changed', () => setTimeout(() => { const s = $('tb-scan'); if (s) s.classList.toggle('hidden', $('btn-pos-scan')?.classList.contains('hidden') !== false); }, 0));
    let t = null;
    const relayout = () => { clearTimeout(t); t = setTimeout(applyLayout, 120); };
    window.addEventListener('resize', relayout);
    window.addEventListener('orientationchange', relayout);
    applyLayout();
    paintAllTickets();
  },
  paint: paintAllTickets,
  markQuantities,
  syncCategories,
  placeReceiptForSales,
};
