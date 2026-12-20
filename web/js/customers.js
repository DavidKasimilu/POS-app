// Customers: select list, profile, create / edit form (with photo), purchase history, and the helpers that put the
// customer's details on receipts. The "add to receipt" state lives in Cart.selectedCustomer.
import { Auth, supabase } from './auth.js';
import { IDB } from './idb.js';
import { Cart } from './cart.js';
import { Currency } from './currency.js';
import { UI } from './ui.js';
import { StoreSettings } from './store-settings.js';
import { upsertCustomerRow } from './customer-db.js';

const $ = (id) => document.getElementById(id);
const esc = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const icons = (root) => { try { window.lucide?.createIcons({ root }); } catch (e) { /* ignore */ } };
const show = (id) => $(id)?.classList.remove('hidden');
const hide = (id) => $(id)?.classList.add('hidden');
const isShown = (id) => { const el = $(id); return !!el && !el.classList.contains('hidden'); };
const isRefundStatus = (s) => /refund|return/i.test(String(s || ''));
const r2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
const pad = (n) => String(n).padStart(2, '0');
const ymd = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

// ---------------------------------------------------------------------------
// Small helpers shared with receipts, printing, PDF, text and email
// ---------------------------------------------------------------------------
export const fullName = (c) => (c?.name || `${c?.first_name || ''} ${c?.last_name || ''}`).trim();
export const addressLine = (c) => [c?.address, c?.city].map((s) => String(s || '').trim()).filter(Boolean).join(', ');
// the part of a customer that is printed on a receipt
export const snapshot = (c) => (c ? {
  id: c.id, name: fullName(c), email: c.email || '', phone: c.phone || '', address: c.address || '', city: c.city || '',
  region: c.region || '', customer_code: c.customer_code || '',
} : null);

function birthdayText(iso) {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(iso || ''));
  return m ? `${MONTHS[Number(m[2]) - 1]} ${Number(m[3])},${m[1]}` : '';
}

const FLAGS = { Kenya: 'KE', Tanzania: 'TZ', Uganda: 'UG', Rwanda: 'RW', Burundi: 'BI', 'South Sudan': 'SS', Ethiopia: 'ET', Somalia: 'SO', 'DR Congo': 'CD', Zambia: 'ZM', 'South Africa': 'ZA', Nigeria: 'NG' };
const flagOf = (country) => {
  const code = FLAGS[country];
  return code ? String.fromCodePoint(...[...code].map((ch) => 0x1f1e6 + ch.charCodeAt(0) - 65)) : '\u{1F310}';
};

const AVATAR_SVG = '<svg viewBox="0 0 100 100" aria-hidden="true"><circle cx="50" cy="50" r="50" fill="#9e9e9e"/><circle cx="50" cy="38" r="17" fill="#fff"/><ellipse cx="50" cy="78" rx="27" ry="19" fill="#fff"/></svg>';
const avatarHtml = (c) => (c?.photo_url ? `<img src="${esc(c.photo_url)}" alt="" />` : AVATAR_SVG);

// ---------------------------------------------------------------------------
// State
// ---------------------------------------------------------------------------
let customers = [];
let profileCustomer = null;
let profileFrom = 'list';          // 'list' | 'ticket' (decides X or back arrow)
let profileOrders = null;          // orders of the open customer (for the stats and the purchase history)
let moreInfo = false;
let editingId = '';
let formPhoto = '';
let formWired = false;

async function loadCustomers() {
  customers = (await IDB.getCustomers().catch(() => [])) || [];
  customers.sort((a, b) => fullName(a).localeCompare(fullName(b), undefined, { sensitivity: 'base' }));
  return customers;
}

// ---------------------------------------------------------------------------
// Customer icon on the ticket: user-plus when empty, user-check (tick) once a customer is on the receipt
// ---------------------------------------------------------------------------
function swapIcon(host, name) {
  const old = host.querySelector('svg, i');
  const fresh = document.createElement('i');
  fresh.setAttribute('data-lucide', name);
  if (old) old.replaceWith(fresh); else host.appendChild(fresh);
  icons(host);
}

function paintCustomerIcons() {
  const has = !!Cart.selectedCustomer;
  ['btn-open-customer-modal', 'vt-customer', 'tb-customer-btn', 'btn-pay-customer', 'pay-customer-row'].forEach((id) => {
    const el = $(id);
    if (!el || el.dataset.cust === (has ? '1' : '0')) return;
    el.dataset.cust = has ? '1' : '0';
    swapIcon(el, has ? 'user-check' : 'user-plus');
    el.setAttribute('aria-label', has ? 'Customer on receipt' : 'Add customer');
  });
}

// ---------------------------------------------------------------------------
// 1. Select customer
// ---------------------------------------------------------------------------
async function renderList() {
  const wrap = $('customer-list-wrap');
  if (!wrap) return;
  await loadCustomers();
  const q = ($('inp-search-customer')?.value || '').toLowerCase().trim();
  const rows = !q ? customers : customers.filter((c) =>
    [fullName(c), c.phone, c.email, c.customer_code].some((v) => String(v || '').toLowerCase().includes(q)));

  if (!rows.length) {
    wrap.innerHTML = `<div class="cu-empty">${customers.length ? 'No customers match your search.' : 'No customers yet. Tap ADD NEW CUSTOMER.'}</div>`;
    return;
  }
  wrap.innerHTML = rows.map((c) => `
    <div class="cu-row" data-id="${esc(c.id)}">
      <div class="cu-avatar">${avatarHtml(c)}</div>
      <div class="cu-row-main">
        <div class="cu-row-name">${esc(fullName(c))}${c.customer_code ? ` - ${esc(c.customer_code)}` : ''}</div>
        <div class="cu-row-sub">${StoreSettings.addon('email') ? esc(c.email || '') : ''}${StoreSettings.addon('email') && c.email && c.phone ? '&nbsp;&nbsp;&nbsp;' : ''}${esc(c.phone || '')}</div>
      </div>
      <button type="button" class="cu-plus" data-add="${esc(c.id)}" aria-label="Add to receipt"><i data-lucide="plus"></i></button>
    </div>`).join('');
  icons(wrap);
  wrap.querySelectorAll('.cu-row').forEach((row) => {
    row.onclick = (e) => {
      const c = customers.find((x) => x.id === row.dataset.id);
      if (!c) return;
      if (e.target.closest('[data-add]')) addToReceipt(c); else openProfile(c, 'list');
    };
  });
}

function openList() {
  const input = $('inp-search-customer');
  if (input) input.value = '';
  show('modal-customer');
  renderList();
}

// The customer button on the ticket: a customer already on the receipt opens their profile (with REMOVE FROM
// RECEIPT); otherwise the list opens to choose one.
function openFromTicket() {
  if (Cart.selectedCustomer) openProfile(Cart.selectedCustomer, 'ticket');
  else openList();
}

function addToReceipt(c) {
  Cart.setCustomer(c);
  closeAll();
  UI.toast(`${fullName(c)} added to the receipt`);
}

function removeFromReceipt() {
  Cart.setCustomer(null);
  hide('modal-customer-profile');
  UI.toast('Customer removed from the receipt');
}

function closeAll() {
  ['modal-customer-history', 'modal-add-customer', 'modal-customer-profile', 'modal-customer'].forEach(hide);
}

// ---------------------------------------------------------------------------
// 2. Customer profile
// ---------------------------------------------------------------------------
async function fetchOrders(customerId) {
  const shopId = Auth.currentShop?.id;
  let rows = null;
  if (navigator.onLine && supabase && shopId) {
    const { data, error } = await supabase.from('orders').select('*').eq('shop_id', shopId).eq('customer_id', customerId)
      .order('created_at', { ascending: false }).limit(500);
    if (!error && data) rows = data;
  }
  if (!rows) {
    const [receipts, pending] = await Promise.all([IDB.getReceipts().catch(() => []), IDB.getPendingOrders().catch(() => [])]);
    const byId = new Map();
    [...(receipts || []), ...(pending || [])].forEach((o) => { if (o.customer_id === customerId) byId.set(o.id, o); });
    rows = [...byId.values()].sort((a, b) => new Date(b.created_at) - new Date(a.created_at));
  }
  return rows;
}

function statsOf(orders) {
  const sales = orders.filter((o) => !isRefundStatus(o.order_status));
  const refunds = orders.filter((o) => isRefundStatus(o.order_status));
  const dates = sales.map((o) => new Date(o.created_at)).sort((a, b) => a - b);
  const spend = r2(sales.reduce((s, o) => s + (Number(o.total) || 0), 0) - refunds.reduce((s, o) => s + (Number(o.total) || 0), 0));
  return {
    visits: sales.length,
    first: dates.length ? ymd(dates[0]) : '-',
    last: dates.length ? ymd(dates[dates.length - 1]) : '-',
    spend: Math.max(0, spend),
  };
}

function profileRow(icon, text, sub) {
  return `<div class="cp-row"><i data-lucide="${icon}"></i><div><div class="cp-val">${esc(text)}</div>${sub ? `<div class="cp-sub">${esc(sub)}</div>` : ''}</div></div>`;
}

function renderProfile() {
  const c = profileCustomer;
  const body = $('cp-body');
  if (!c || !body) return;
  const onReceipt = Cart.selectedCustomer?.id === c.id;
  $('cp-action').textContent = onReceipt ? 'REMOVE FROM RECEIPT' : 'ADD TO RECEIPT';
  $('cp-close').innerHTML = `<i data-lucide="${profileFrom === 'ticket' ? 'x' : 'arrow-left'}"></i>`;

  const addr = addressLine(c);
  const st = profileOrders ? statsOf(profileOrders) : null;
  const loading = '...';
  body.innerHTML = `
    <div class="cp-head"><div class="cp-photo">${avatarHtml(c)}</div><div class="cp-name">${esc(fullName(c))}</div></div>
    <div class="cp-rows">
      ${c.email && StoreSettings.addon('email') ? profileRow('mail', c.email) : ''}
      ${c.phone ? profileRow('phone', c.phone) : ''}
      ${addr ? profileRow('map-pin', addr) : ''}
      ${c.customer_code ? profileRow('barcode', c.customer_code) : ''}
      ${c.note ? profileRow('message-square', c.note) : ''}
    </div>
    <div class="cp-divider"></div>
    <div class="cp-grid">
      <div>${c.birthday ? profileRow('cake', birthdayText(c.birthday), 'Birthday') : ''}</div>
      ${moreInfo ? `<div>
        ${profileRow('shopping-bag', st ? st.visits : loading, 'Visit count')}
        ${profileRow('calendar-check', st ? st.first : loading, 'First visit')}
        ${profileRow('calendar', st ? st.last : loading, 'Last visit')}
        ${profileRow('wallet', st ? Currency.fmt(st.spend) : loading, 'Total spend amount')}
      </div>` : ''}
    </div>
    <div class="cp-links">
      <button type="button" class="cp-link" id="cp-more">${moreInfo ? 'HIDE MORE INFO' : 'MORE INFO'}</button>
      <button type="button" class="cp-link" id="cp-edit">EDIT PROFILE</button>
      <button type="button" class="cp-link" id="cp-history">VIEW PURCHASE HISTORY</button>
    </div>`;
  icons($('modal-customer-profile'));

  $('cp-more').onclick = async () => {
    moreInfo = !moreInfo;
    renderProfile();
    if (moreInfo && !profileOrders) { await ensureOrders(); renderProfile(); }
  };
  $('cp-edit').onclick = () => openForm(profileCustomer);
  $('cp-history').onclick = () => openHistory();
}

async function ensureOrders() {
  const id = profileCustomer?.id;
  if (!id) return;
  const rows = await fetchOrders(id).catch(() => []);
  if (profileCustomer?.id === id) profileOrders = rows;
}

function openProfile(c, from) {
  profileCustomer = c;
  profileFrom = from || 'list';
  profileOrders = null;
  moreInfo = false;
  renderProfile();
  show('modal-customer-profile');
}

// ---------------------------------------------------------------------------
// 3. Purchase history (tap a receipt to open it)
// ---------------------------------------------------------------------------
const fmtMoney = (n) => (Number(n) || 0).toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 });

async function openHistory() {
  const c = profileCustomer;
  if (!c) return;
  const list = $('ch-list');
  list.innerHTML = '<div class="cu-empty">Loading...</div>';
  show('modal-customer-history');
  if (!profileOrders) await ensureOrders();
  const rows = profileOrders || [];
  if (!rows.length) { list.innerHTML = '<div class="cu-empty">No purchases yet.</div>'; return; }
  let lastDay = '';
  list.innerHTML = rows.map((o) => {
    const t = new Date(o.created_at);
    const day = t.toLocaleDateString([], { month: 'short', day: '2-digit', year: 'numeric' });
    const head = day !== lastDay ? `<div class="rc-day">${esc(day)}</div>` : '';
    lastDay = day;
    const refund = isRefundStatus(o.order_status);
    return `${head}<div class="rc-row" data-oid="${esc(o.id)}">
      <div class="rc-no">${refund ? 'Refund: ' : 'Receipt: '}${esc(o.receipt_no)}</div>
      <div class="rc-amt">${fmtMoney(o.total)}<div class="rc-time">${t.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}</div></div>
    </div>`;
  }).join('');
  list.querySelectorAll('[data-oid]').forEach((el) => {
    el.onclick = () => {
      const order = rows.find((o) => String(o.id) === el.dataset.oid);
      if (order) window.dispatchEvent(new CustomEvent('qs:open-receipt', { detail: { order: { ...order, customer: snapshot(c) } } }));
    };
  });
}

// ---------------------------------------------------------------------------
// 4. Create / edit customer
// ---------------------------------------------------------------------------
function nextCode() {
  let max = 0;
  customers.forEach((c) => { if (/^\d+$/.test(String(c.customer_code || ''))) max = Math.max(max, Number(c.customer_code)); });
  return String(max + 1).padStart(3, '0');
}

function setErr(id, msg) {
  const e = $(`${id}-err`);
  if (e) e.textContent = msg || '';
  $(id)?.closest('.cu-input')?.classList.toggle('bad', !!msg);
}

function paintPhoto() {
  $('cf-photo').innerHTML = formPhoto ? `<img src="${esc(formPhoto)}" alt="" />` : AVATAR_SVG;
}

function paintBirthday() {
  const v = $('cf-birthday').value;
  $('cf-birthday-text').value = birthdayText(v);
  $('cf-birthday-clear').classList.toggle('hidden', !v);
}

function paintFlag() {
  $('cf-flag').textContent = flagOf($('cf-country').value);
}

async function openForm(c) {
  await loadCustomers();
  editingId = c?.id || '';
  formPhoto = c?.photo_url || '';
  $('cf-title').textContent = c ? 'Edit customer' : 'Create customer';
  $('cf-first').value = c ? (c.first_name || fullName(c).split(' ')[0] || '') : '';
  $('cf-last').value = c ? (c.last_name || fullName(c).split(' ').slice(1).join(' ') || '') : '';
  $('cf-email').value = c?.email || '';
  $('cf-email').closest('.cu-field').classList.toggle('hidden', !StoreSettings.addon('email'));   // Email add-on off: no email field
  $('cf-phone').value = c?.phone || '';
  $('cf-code').value = c ? (c.customer_code || '') : nextCode();
  $('cf-address').value = c?.address || '';
  $('cf-city').value = c?.city || '';
  $('cf-region').value = c?.region || '';
  $('cf-postal').value = c?.postal_code || '';
  $('cf-country').value = [...$('cf-country').options].some((o) => o.value === c?.country) ? c.country : 'Kenya';
  $('cf-birthday').value = /^\d{4}-\d{2}-\d{2}/.test(String(c?.birthday || '')) ? String(c.birthday).slice(0, 10) : '';
  $('cf-note').value = c?.note || '';
  ['cf-first', 'cf-email', 'cf-code'].forEach((id) => setErr(id, ''));
  $('cf-delete').classList.toggle('hidden', !c);
  paintPhoto(); paintBirthday(); paintFlag();
  show('modal-add-customer');
  $('cf-body').scrollTop = 0;
  icons($('modal-add-customer'));
  wireForm();
}

function validate() {
  let ok = true;
  const first = $('cf-first').value.trim();
  setErr('cf-first', first ? '' : 'This field cannot be blank');
  if (!first) ok = false;
  const email = $('cf-email').value.trim();
  const badEmail = StoreSettings.addon('email') && email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email);
  setErr('cf-email', badEmail ? 'Enter a valid email address' : '');
  if (badEmail) ok = false;
  const code = $('cf-code').value.trim();
  const dup = code && customers.some((x) => x.id !== editingId && String(x.customer_code || '').toLowerCase() === code.toLowerCase());
  setErr('cf-code', dup ? 'This customer code is already used' : '');
  if (dup) ok = false;
  if (!ok) (document.querySelector('#modal-add-customer .cu-input.bad input') || $('cf-first')).focus();
  return ok;
}

async function persist(row, isEdit) {
  let queued = false;
  let degraded = false;
  if (navigator.onLine && supabase) {
    try {
      const res = await upsertCustomerRow(supabase, row);
      if (res.error) throw res.error;
      degraded = res.degraded;
    } catch (err) {
      console.warn('[Customer] saved locally, will sync later:', err);
      await IDB.queueOutbox(isEdit ? 'UPDATE_CUSTOMER' : 'CREATE_CUSTOMER', row);
      queued = true;
    }
  } else {
    await IDB.queueOutbox(isEdit ? 'UPDATE_CUSTOMER' : 'CREATE_CUSTOMER', row);
    queued = true;
  }
  await IDB.putItem('cached_customers', row);
  return { queued, degraded };
}

async function saveForm() {
  if (!validate()) return;
  const btn = $('cf-save');
  btn.disabled = true;
  try {
    const existing = editingId ? customers.find((x) => x.id === editingId) : null;
    const first = $('cf-first').value.trim();
    const last = $('cf-last').value.trim();
    const nowIso = new Date().toISOString();
    const row = {
      ...(existing || {}),
      id: editingId || crypto.randomUUID(),
      shop_id: existing?.shop_id || Auth.currentShop?.id,
      customer_code: $('cf-code').value.trim(),
      name: `${first} ${last}`.trim(),
      first_name: first,
      last_name: last,
      email: $('cf-email').value.trim() || null,
      phone: $('cf-phone').value.trim(),
      address: $('cf-address').value.trim(),
      city: $('cf-city').value.trim(),
      region: $('cf-region').value.trim(),
      postal_code: $('cf-postal').value.trim(),
      country: $('cf-country').value || 'Kenya',
      birthday: $('cf-birthday').value || null,
      note: $('cf-note').value.trim(),
      photo_url: formPhoto || null,
      updated_at: nowIso,
    };
    if (!existing) { row.created_at = nowIso; row.loyalty_points = 0; row.outstanding_balance = 0; }

    const res = await persist(row, !!existing);
    await loadCustomers();
    if (Cart.selectedCustomer?.id === row.id) Cart.setCustomer(row);    // keep the receipt in step with the edit
    hide('modal-add-customer');
    if (existing) {
      profileCustomer = row;
      renderProfile();
    } else {
      renderList();
    }
    if (res.degraded) await UI.alert('Saved, but the birthday, note and photo could not be stored online yet. Run supabase/01_customers_and_remarks.sql in the Supabase SQL editor.');
    else UI.toast(res.queued ? 'Saved on this phone, will sync when online' : (existing ? 'Customer updated' : 'Customer created'));
  } finally {
    btn.disabled = false;
  }
}

async function deleteCustomer() {
  const c = customers.find((x) => x.id === editingId);
  if (!c) return;
  if (!(await UI.confirm(`Delete customer '${fullName(c)}'?`, { title: 'Delete customer', okLabel: 'DELETE', danger: true }))) return;
  try {
    if (navigator.onLine && supabase) {
      const { error } = await supabase.from('customers').delete().eq('id', c.id);
      if (error) throw error;
    } else {
      await IDB.queueOutbox('DELETE_CUSTOMER', { id: c.id });
    }
  } catch (e) {
    await IDB.queueOutbox('DELETE_CUSTOMER', { id: c.id });
  }
  await IDB.removeCustomer(c.id);
  if (Cart.selectedCustomer?.id === c.id) Cart.setCustomer(null);
  profileCustomer = null;
  hide('modal-add-customer');
  hide('modal-customer-profile');
  renderList();
  UI.toast('Customer deleted');
}

// ---- photo: Take a photo / Choose a photo / Remove photo ----
function fileToAvatar(file) {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(file);
    const img = new Image();
    img.onload = () => {
      const S = 192;
      const canvas = document.createElement('canvas');
      canvas.width = S; canvas.height = S;
      const side = Math.min(img.width, img.height);
      canvas.getContext('2d').drawImage(img, (img.width - side) / 2, (img.height - side) / 2, side, side, 0, 0, S, S);
      URL.revokeObjectURL(url);
      resolve(canvas.toDataURL('image/jpeg', 0.8));
    };
    img.onerror = () => { URL.revokeObjectURL(url); reject(new Error('That photo could not be read.')); };
    img.src = url;
  });
}

function pickFile(capture) {
  const input = document.createElement('input');
  input.type = 'file';
  input.accept = 'image/*';
  if (capture) input.setAttribute('capture', 'environment');
  input.style.display = 'none';
  document.body.appendChild(input);
  input.onchange = async () => {
    const file = input.files?.[0];
    input.remove();
    if (!file) return;
    try { formPhoto = await fileToAvatar(file); paintPhoto(); } catch (e) { UI.alert(e.message); }
  };
  input.click();
}

function openPhotoSheet() {
  const wrap = document.createElement('div');
  wrap.className = 'm-sheet-backdrop';
  wrap.innerHTML = `
    <div class="m-sheet" role="dialog" aria-modal="true">
      <div class="m-sheet-body cu-sheet">
        <button type="button" class="cu-sheet-row" data-a="take"><i data-lucide="camera"></i><span>Take a photo</span></button>
        <button type="button" class="cu-sheet-row" data-a="choose"><i data-lucide="image"></i><span>Choose a photo</span></button>
        <button type="button" class="cu-sheet-row" data-a="remove"><i data-lucide="image-off"></i><span>Remove photo</span></button>
      </div>
    </div>`;
  document.body.appendChild(wrap);
  icons(wrap);
  requestAnimationFrame(() => wrap.classList.add('open'));
  const close = () => { wrap.classList.remove('open'); setTimeout(() => wrap.remove(), 180); };
  wrap.onclick = (e) => { if (e.target === wrap) close(); };
  wrap.querySelectorAll('[data-a]').forEach((b) => {
    b.onclick = () => {
      const a = b.dataset.a;
      close();
      if (a === 'take') pickFile(true);
      else if (a === 'choose') pickFile(false);
      else { formPhoto = ''; paintPhoto(); }
    };
  });
}

function wireForm() {
  if (formWired) return;
  formWired = true;
  $('cf-photo').onclick = openPhotoSheet;
  $('cf-save').onclick = (e) => { e.preventDefault(); saveForm(); };
  $('cf-back').onclick = () => hide('modal-add-customer');
  $('cf-delete').onclick = deleteCustomer;
  $('cf-country').onchange = paintFlag;
  $('cf-birthday').onchange = paintBirthday;
  $('cf-birthday-clear').onclick = (e) => { e.stopPropagation(); $('cf-birthday').value = ''; paintBirthday(); };
  $('cf-first').oninput = () => setErr('cf-first', $('cf-first').value.trim() ? '' : 'This field cannot be blank');
  $('cf-first').onblur = $('cf-first').oninput;
  $('cf-email').oninput = () => setErr('cf-email', '');
  $('cf-code').oninput = () => setErr('cf-code', '');
}

// ---------------------------------------------------------------------------
// Receipts: who was the customer of this order?
// ---------------------------------------------------------------------------
async function forOrder(order) {
  if (order?.customer?.name) return order.customer;           // snapshot saved with the sale
  if (!order?.customer_id) return null;
  let c = ((await IDB.getCustomers().catch(() => [])) || []).find((x) => x.id === order.customer_id);
  if (!c && navigator.onLine && supabase) {
    const { data } = await supabase.from('customers').select('*').eq('id', order.customer_id).maybeSingle();
    c = data || null;
  }
  return snapshot(c);
}

// ---------------------------------------------------------------------------
// Wiring
// ---------------------------------------------------------------------------
function init() {
  const open = $('btn-open-customer-modal');
  if (open) open.onclick = (e) => { e.preventDefault(); openFromTicket(); };
  const closeList = $('btn-close-customer');
  if (closeList) closeList.onclick = (e) => { e.preventDefault(); hide('modal-customer'); };
  const search = $('inp-search-customer');
  if (search) search.oninput = () => renderList();
  $('btn-show-add-customer').onclick = () => openForm(null);

  $('cp-close').onclick = () => hide('modal-customer-profile');
  $('cp-action').onclick = () => {
    if (!profileCustomer) return;
    if (Cart.selectedCustomer?.id === profileCustomer.id) removeFromReceipt(); else addToReceipt(profileCustomer);
  };
  $('ch-back').onclick = () => hide('modal-customer-history');

  window.addEventListener('cart-updated', paintCustomerIcons);
}

// the live-sync event (a customer was changed on another device)
async function refresh() {
  if (isShown('modal-customer')) await renderList();
  if (profileCustomer && isShown('modal-customer-profile')) {
    await loadCustomers();
    const fresh = customers.find((x) => x.id === profileCustomer.id);
    if (fresh) { profileCustomer = fresh; renderProfile(); }
  }
}

export const Customers = { init, openFromTicket, closeAll, refresh, forOrder, snapshot, fullName, addressLine };
