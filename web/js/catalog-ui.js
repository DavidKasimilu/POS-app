import { pickOption } from './settings-ui.js';
import { Scanner } from './scanner.js';

// ---------------------------------------------------------------------------
// Products section: product list, categories, the add / edit product page, the category page
// and the product info dialog (the "i" icon on the sales screen).
// ---------------------------------------------------------------------------

const esc = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const FAV_KEY = 'qs_pos_favorites';

let d = {};                       // dependencies handed in by app.js
let tab = 'items';                // items | categories
let query = '';
let multi = false;
const selected = new Set();

const $ = (sel, root = document) => root.querySelector(sel);
const icons = (root) => { if (window.lucide) window.lucide.createIcons({ root: root || document }); };

// ---------------------------------------------------------------------------
// data helpers (same online / offline behaviour as before: try the server, else queue it)
// ---------------------------------------------------------------------------
const LOCAL_ONLY = ['sold_by'];
const serverShape = (p) => { const o = { ...p }; LOCAL_ONLY.forEach((k) => delete o[k]); return o; };

async function persistProduct(prod, isEdit) {
  const nowIso = new Date().toISOString();
  const payload = serverShape(prod);
  try {
    if (navigator.onLine && d.supabase) {
      const { error } = await d.supabase.from('products').upsert([payload]);
      if (error) throw error;
      if (prod.track_inventory) {
        await d.supabase.from('inventory').upsert([{
          shop_id: prod.shop_id, product_id: prod.id, quantity_on_hand: prod.stock_quantity, min_stock_level: 5.0, updated_at: nowIso,
        }], { onConflict: 'shop_id,product_id' });
      }
    } else {
      await d.IDB.queueOutbox(isEdit ? 'UPDATE_PRODUCT' : 'CREATE_PRODUCT', payload);
    }
  } catch (err) {
    await d.IDB.queueOutbox(isEdit ? 'UPDATE_PRODUCT' : 'CREATE_PRODUCT', payload);
  }
  await d.IDB.putItem('cached_catalog', prod);
}

async function removeProduct(id) {
  try {
    if (navigator.onLine && d.supabase) await d.supabase.from('products').delete().eq('id', id);
    else await d.IDB.queueOutbox('DELETE_PRODUCT', { id });
  } catch (e) {
    await d.IDB.queueOutbox('DELETE_PRODUCT', { id });
  }
  await d.IDB.removeProduct(id);
}

async function setProductCategory(p, categoryId) {
  const next = { ...p, category_id: categoryId, updated_at: new Date().toISOString() };
  try {
    if (navigator.onLine && d.supabase) {
      const { error } = await d.supabase.from('products').update({ category_id: categoryId, updated_at: next.updated_at }).eq('id', p.id);
      if (error) throw error;
    } else {
      await d.IDB.queueOutbox('UPDATE_PRODUCT', serverShape(next));
    }
  } catch (e) {
    await d.IDB.queueOutbox('UPDATE_PRODUCT', serverShape(next));
  }
  await d.IDB.putItem('cached_catalog', next);
}

async function persistCategory(cat, isEdit) {
  try {
    if (navigator.onLine && d.supabase) {
      const { error } = isEdit ? await d.supabase.from('categories').upsert([cat]) : await d.supabase.from('categories').insert([cat]);
      if (error) throw error;
    } else {
      await d.IDB.queueOutbox(isEdit ? 'UPDATE_CATEGORY' : 'CREATE_CATEGORY', cat);
    }
  } catch (e) {
    await d.IDB.queueOutbox(isEdit ? 'UPDATE_CATEGORY' : 'CREATE_CATEGORY', cat);
  }
  await d.IDB.upsertCategory(cat);
}

async function removeCategory(id) {
  try {
    if (navigator.onLine && d.supabase) await d.supabase.from('categories').delete().eq('id', id);
    else await d.IDB.queueOutbox('DELETE_CATEGORY', { id });
  } catch (e) {
    await d.IDB.queueOutbox('DELETE_CATEGORY', { id });
  }
  await d.IDB.removeCategory(id);
}

// Favourites live on this device only (localStorage), the same list for everyone who uses this device.
const favorites = () => {
  try {
    const list = JSON.parse(localStorage.getItem(FAV_KEY) || '[]');
    return new Set(Array.isArray(list) ? list : []);
  } catch (e) { return new Set(); }
};
const saveFavorites = (set) => {
  try { localStorage.setItem(FAV_KEY, JSON.stringify([...set])); } catch (e) { /* storage unavailable */ }
  // tells the sales screen to refresh when it is showing the Favourites list
  window.dispatchEvent(new CustomEvent('qs:favorites-changed'));
};

// Product code (SKU) is automatic: the next number after the highest numeric code, starting at 10001
async function nextSku() {
  const all = await d.IDB.getCatalog();
  const max = all.reduce((m, p) => (/^\d+$/.test(String(p.sku || '')) ? Math.max(m, Number(p.sku)) : m), 10000);
  return String(max + 1);
}

const circle = (p, size = 44) => p.image_url
  ? `<img src="${esc(p.image_url)}" alt="" class="m-circle" style="width:${size}px;height:${size}px;" onerror="this.outerHTML='<span class=&quot;m-circle&quot; style=&quot;width:${size}px;height:${size}px;&quot;><i data-lucide=&quot;image&quot;></i></span>'" />`
  : `<span class="m-circle" style="width:${size}px;height:${size}px;"><i data-lucide="image"></i></span>`;

const stockText = (p) => (p.track_inventory === false ? '' : `${p.stock_quantity ?? 0} In Stock`);

// ---------------------------------------------------------------------------
// Lists (Products tab / Categories tab)
// ---------------------------------------------------------------------------
async function renderLists() {
  const pList = $('#products-catalog-list');
  const cList = $('#categories-catalog-list');
  if (!pList || !cList) return;

  const products = await d.IDB.getCatalog();
  const categories = await d.IDB.getCategories();
  const q = query;
  const catName = new Map(categories.map((c) => [c.id, String(c.name || '').toLowerCase()]));

  const shownProducts = !q ? products : products.filter((p) => [p.name, p.sku, p.barcode, catName.get(p.category_id)].some((v) => String(v || '').toLowerCase().includes(q)));
  const shownCats = !q ? categories : categories.filter((c) => String(c.name || '').toLowerCase().includes(q));

  pList.innerHTML = shownProducts.length
    ? shownProducts.map((p) => `
        <div class="product-list-row m-prow" data-id="${esc(p.id)}">
          <div class="product-row-left">
            ${multi ? `<input type="checkbox" class="batch-checkbox" data-id="${esc(p.id)}" ${selected.has(p.id) ? 'checked' : ''} />` : ''}
            ${circle(p)}
            <div>
              <div class="m-pname">${esc(p.name || 'Unnamed item')}</div>
              <div class="m-psub">${esc(stockText(p)) || (p.sku ? `Code ${esc(p.sku)}` : '')}</div>
            </div>
          </div>
          <span class="m-pprice">${esc(d.fmtMoney(p.retail_price ?? 0))}</span>
        </div>`).join('')
    : `<div class="m-empty"><div class="m-empty-icon"><i data-lucide="package-open"></i></div><p>${q ? 'No products match your search.' : 'You do not have products yet.<br>To add a product press the (+) button.'}</p></div>`;

  const count = new Map();
  products.forEach((p) => count.set(p.category_id || null, (count.get(p.category_id || null) || 0) + 1));
  const parents = new Map(categories.map((c) => [c.id, c.name]));
  const rows = shownCats.map((c) => `
      <div class="m-crow" data-cat="${esc(c.id)}">
        <div>
          <div class="m-pname">${c.parent_id && parents.get(c.parent_id) ? `<span class="m-parent">${esc(parents.get(c.parent_id))} &rsaquo;</span> ` : ''}${esc(c.name)}</div>
          <div class="m-psub">${count.get(c.id) || 0} Products</div>
        </div>
        <button type="button" class="m-icon-btn" data-del-cat="${esc(c.id)}" aria-label="Delete category"><i data-lucide="trash-2"></i></button>
      </div>`);
  if (!q || 'no category'.includes(q)) {
    rows.push(`<div class="m-crow static"><div><div class="m-pname">No category</div><div class="m-psub">${count.get(null) || 0} Products</div></div></div>`);
  }
  cList.innerHTML = rows.join('');
  icons(pList); icons(cList);

  pList.querySelectorAll('.batch-checkbox').forEach((cb) => {
    cb.onclick = (e) => e.stopPropagation();
    cb.onchange = () => {
      if (cb.checked) selected.add(cb.dataset.id); else selected.delete(cb.dataset.id);
      const lbl = $('#lbl-batch-count');
      if (lbl) lbl.textContent = `${selected.size} Selected`;
    };
  });
  pList.querySelectorAll('.m-prow').forEach((row) => {
    row.onclick = () => {
      const p = products.find((x) => x.id === row.dataset.id);
      if (!p) return;
      if (multi) { const cb = row.querySelector('.batch-checkbox'); if (cb) { cb.checked = !cb.checked; cb.onchange(); } return; }
      openProductForm(p);
    };
  });
  cList.querySelectorAll('.m-crow[data-cat]').forEach((row) => {
    row.onclick = () => openCategoryForm(categories.find((c) => c.id === row.dataset.cat));
  });
  cList.querySelectorAll('[data-del-cat]').forEach((b) => {
    b.onclick = async (e) => {
      e.stopPropagation();
      const c = categories.find((x) => x.id === b.dataset.delCat);
      if (!c) return;
      const inside = products.filter((p) => p.category_id === c.id);
      const msg = inside.length
        ? `Delete category '${c.name}'? Its ${inside.length} product(s) will move to "No category".`
        : `Delete category '${c.name}'?`;
      if (!await d.UI.confirm(msg, { okLabel: 'Delete', danger: true })) return;
      for (const p of inside) await setProductCategory(p, null);
      await removeCategory(c.id);
      d.UI.toast('Category deleted.');
      await d.reload();
    };
  });
}

function setTab(next) {
  tab = next;
  $('#tab-prod-items')?.classList.toggle('hidden', tab !== 'items');
  $('#tab-prod-categories')?.classList.toggle('hidden', tab !== 'categories');
  document.querySelectorAll('[data-prod-tab]').forEach((b) => b.classList.toggle('active', b.dataset.prodTab === tab));
  const title = $('#products-title');
  if (title) title.textContent = tab === 'items' ? 'Products' : 'Product categories';
  const input = $('#inp-catalog-search');
  if (input) input.placeholder = tab === 'items' ? 'Search products by name, code or barcode...' : 'Search categories...';
  $('#btn-catalog-overflow')?.classList.toggle('hidden', tab !== 'items');
}

// ---------------------------------------------------------------------------
// Product info dialog (the "i" next to a product on the sales screen)
// ---------------------------------------------------------------------------
async function openProductInfo(p) {
  const cats = await d.IDB.getCategories();
  const cat = cats.find((c) => c.id === p.category_id)?.name || 'No category';
  const staff = d.isStaff();
  const fav = favorites();
  const row = (k, v) => `<div class="m-info-row"><span>${k}</span><strong>${esc(v)}</strong></div>`;

  const wrap = document.createElement('div');
  wrap.className = 'qs-dialog-backdrop';
  wrap.innerHTML = `
    <div class="m-info-dialog" role="dialog" aria-modal="true">
      <div class="m-info-head">
        ${circle(p, 58)}
        <div class="m-info-title"><strong>${esc(p.name)}</strong>${p.track_inventory === false ? '' : `<span>In Stock ${esc(p.stock_quantity ?? 0)}</span>`}</div>
        <div class="m-info-icons">
          <button type="button" class="m-icon-btn" id="pi-share" aria-label="Share"><i data-lucide="share-2"></i></button>
          <button type="button" class="m-icon-btn" id="pi-fav" aria-label="Favorite"><i data-lucide="heart"></i></button>
        </div>
      </div>
      <div class="m-info-body">
        ${row('Product Code', p.sku || '\u2013')}
        ${row('Product Price', d.fmtMoney(p.retail_price ?? 0))}
        ${staff ? '' : row('Product Cost', d.fmtMoney(p.cost_price ?? 0))}
        ${row('Category', cat)}
        ${row('Barcode', p.barcode || '\u2013')}
        ${row('Tax / Charges', p.tax_name || '\u2013')}
      </div>
      <div class="m-info-actions">
        ${staff ? '' : '<button type="button" id="pi-edit">EDIT</button>'}
        <button type="button" id="pi-close">CLOSE</button>
      </div>
    </div>`;
  document.body.appendChild(wrap);
  icons(wrap);

  const paintFav = () => { $('#pi-fav', wrap).classList.toggle('on', fav.has(p.id)); };
  paintFav();
  const close = () => wrap.remove();
  $('#pi-close', wrap).onclick = close;
  wrap.onclick = (e) => { if (e.target === wrap) close(); };
  $('#pi-fav', wrap).onclick = () => { if (fav.has(p.id)) fav.delete(p.id); else fav.add(p.id); saveFavorites(fav); paintFav(); };
  $('#pi-share', wrap).onclick = async () => {
    const text = `${p.name}\nPrice: ${d.fmtMoney(p.retail_price ?? 0)}${p.sku ? `\nCode: ${p.sku}` : ''}`;
    try {
      const cap = window.Capacitor?.Plugins?.Share;
      if (cap?.share) await cap.share({ title: p.name, text });
      else if (navigator.share) await navigator.share({ title: p.name, text });
      else { await navigator.clipboard.writeText(text); d.UI.toast('Copied to clipboard.'); }
    } catch (e) { /* cancelled */ }
  };
  const edit = $('#pi-edit', wrap);
  if (edit) edit.onclick = () => { close(); openProductForm(p); };
}

// ---------------------------------------------------------------------------
// Add / edit product page
// ---------------------------------------------------------------------------
function ensureSubScreen(id, html) {
  let el = document.getElementById(id);
  if (!el) {
    el = document.createElement('div');
    el.id = id;
    el.className = 'screen qs-sub-screen hidden';
    document.body.appendChild(el);
  }
  el.innerHTML = html;
  return el;
}

const sw = (id, on) => `<label class="m-sw"><input type="checkbox" id="${id}" ${on ? 'checked' : ''} /><span class="m-sw-slider"></span></label>`;

async function openProductForm(prod = null, opts = {}) {
  const isEdit = !!prod;
  const categories = await d.IDB.getCategories();
  const sku = isEdit ? (prod.sku || '') : await nextSku();
  const st = {
    categoryId: isEdit ? (prod.category_id || '') : (opts.categoryId || ''),
    soldBy: prod?.sold_by || 'each',
    file: null,
    imageUrl: prod?.image_url || '',
    removeImage: false,
  };
  const catLabel = () => categories.find((c) => c.id === st.categoryId)?.name || 'No category';
  const showCost = !d.isStaff();

  const el = ensureSubScreen('screen-product-form', `
    <header class="pos-top-appbar">
      <div class="m-bar-left"><button type="button" class="icon-touch-btn" data-sub-back aria-label="Back"><i data-lucide="arrow-left"></i></button><h3>${isEdit ? 'Edit products' : 'Add products'}</h3></div>
      <button type="button" class="m-bar-action" id="pf-save">SAVE</button>
    </header>
    <div class="m-scroll">
      <div class="m-card m-pad">
        <div class="m-float" id="pf-name-wrap">
          <label>Product name</label>
          <input type="text" id="pf-name" maxlength="120" value="${esc(prod?.name || '')}" autocomplete="off" />
          <div class="m-err hidden">This field cannot be blank</div>
        </div>
        <div class="m-select-field"><label>Sold by</label><button type="button" class="m-select-btn" id="pf-soldby">${st.soldBy === 'weight' ? 'Weight' : 'Each'}<i data-lucide="triangle"></i></button></div>
        <div class="m-select-field"><label>Category</label><button type="button" class="m-select-btn" id="pf-cat">${esc(catLabel())}<i data-lucide="triangle"></i></button></div>
        <div class="m-sku"><label>Product code (SKU)</label><div id="pf-sku">${esc(sku)}</div></div>
        <div class="m-barcode-row">
          <input type="text" id="pf-barcode" placeholder="Barcode" value="${esc(prod?.barcode || '')}" autocomplete="off" />
          <button type="button" class="m-icon-btn big" id="pf-scan" aria-label="Scan barcode"><i data-lucide="scan-barcode"></i></button>
        </div>
        <div class="m-toggle-row flush"><div class="m-toggle-main"><span>Available to sale</span></div>${sw('pf-active', prod ? prod.is_active !== false : true)}</div>
      </div>

      <div class="m-card m-pad">
        <div class="m-money"><label>Selling price</label><input type="number" id="pf-price" inputmode="decimal" step="0.01" min="0" placeholder="0.00" value="${prod ? esc(prod.retail_price ?? '') : ''}" /><p>Leave the field blank to indicate the price upon sale.</p></div>
        ${showCost ? `<div class="m-money"><label>Cost</label><input type="number" id="pf-cost" inputmode="decimal" step="0.01" min="0" placeholder="0.00" value="${prod ? esc(prod.cost_price ?? '') : ''}" />${isEdit ? '<p>Value updates automatically when you receive inventory.</p>' : ''}</div>` : ''}
      </div>

      <div class="m-card m-pad">
        <div class="m-card-title">Inventory</div>
        <div class="m-toggle-row flush"><div class="m-toggle-main"><span>Track stock</span></div>${sw('pf-track', prod ? prod.track_inventory !== false : false)}</div>
        <div class="m-money hidden" id="pf-stock-wrap"><label>In stock</label><input type="number" id="pf-stock" inputmode="decimal" step="any" placeholder="0" value="${prod ? esc(prod.stock_quantity ?? 0) : ''}" /><p>This amount will override your existing stock amount.</p></div>
      </div>

      <div class="m-card m-pad">
        <div class="m-card-title">Product image</div>
        <div class="m-image-row">
          <div class="m-image-box" id="pf-image-box"></div>
          <div class="m-image-actions">
            <button type="button" id="pf-take"><i data-lucide="camera"></i>Take a photo</button>
            <button type="button" id="pf-choose"><i data-lucide="images"></i>Choose a photo</button>
            <button type="button" id="pf-remove"><i data-lucide="image-off"></i>Remove photo</button>
          </div>
        </div>
        <input type="file" id="pf-file-camera" accept="image/*" capture="environment" class="hidden" />
        <input type="file" id="pf-file-gallery" accept="image/*" class="hidden" />
      </div>

      ${isEdit && !d.isStaff() ? '<div class="m-card"><button type="button" class="m-delete" id="pf-delete">DELETE</button></div>' : ''}
      <div style="height:24px;"></div>
    </div>`);
  el.classList.remove('hidden');
  icons(el);

  const paintImage = () => {
    const box = $('#pf-image-box', el);
    box.innerHTML = st.file || st.imageUrl ? `<img alt="" src="${esc(st.file ? URL.createObjectURL(st.file) : st.imageUrl)}" />` : '<i data-lucide="image"></i>';
    icons(box);
  };
  paintImage();

  const syncStock = () => $('#pf-stock-wrap', el).classList.toggle('hidden', !$('#pf-track', el).checked);
  $('#pf-track', el).onchange = syncStock;
  syncStock();

  const close = () => el.classList.add('hidden');
  $('[data-sub-back]', el).onclick = close;

  $('#pf-soldby', el).onclick = async () => {
    const v = await pickOption('Sold by', [{ value: 'each', label: 'Each' }, { value: 'weight', label: 'Weight' }], st.soldBy);
    if (v) { st.soldBy = v; $('#pf-soldby', el).firstChild.textContent = v === 'weight' ? 'Weight' : 'Each'; }
  };
  $('#pf-cat', el).onclick = async () => {
    const v = await pickOption('Category', [{ value: '', label: 'No category' }, ...categories.map((c) => ({ value: c.id, label: c.name }))], st.categoryId);
    if (v !== null) { st.categoryId = v; $('#pf-cat', el).firstChild.textContent = catLabel(); }
  };
  $('#pf-scan', el).onclick = async () => {
    const code = await Scanner.scan();
    if (code) $('#pf-barcode', el).value = code;
  };

  const pick = (inputId) => { const inp = $(inputId, el); inp.value = ''; inp.click(); };
  const onFile = (e) => { const f = e.target.files?.[0]; if (f) { st.file = f; st.removeImage = false; paintImage(); } };
  $('#pf-take', el).onclick = () => pick('#pf-file-camera');
  $('#pf-choose', el).onclick = () => pick('#pf-file-gallery');
  $('#pf-file-camera', el).onchange = onFile;
  $('#pf-file-gallery', el).onchange = onFile;
  $('#pf-remove', el).onclick = () => { st.file = null; st.imageUrl = ''; st.removeImage = true; paintImage(); };

  const nameWrap = $('#pf-name-wrap', el);
  const validateName = () => {
    const bad = !$('#pf-name', el).value.trim();
    nameWrap.classList.toggle('invalid', bad);
    $('.m-err', nameWrap).classList.toggle('hidden', !bad);
    return !bad;
  };
  $('#pf-name', el).onblur = validateName;
  $('#pf-name', el).oninput = () => { if (nameWrap.classList.contains('invalid')) validateName(); };

  const del = $('#pf-delete', el);
  if (del) {
    del.onclick = async () => {
      if (!await d.UI.confirm(`Delete product '${prod.name}'?`, { okLabel: 'Delete', danger: true })) return;
      await removeProduct(prod.id);
      d.UI.toast('Product deleted.');
      close();
      await d.reload();
    };
  }

  $('#pf-save', el).onclick = async (e) => {
    if (!validateName()) { $('#pf-name', el).focus(); return; }
    const btn = e.currentTarget;
    btn.disabled = true;
    try {
      const nowIso = new Date().toISOString();
      const id = prod?.id || crypto.randomUUID();
      let imageUrl = st.removeImage ? null : (st.imageUrl || null);
      if (st.file) {
        const uploaded = await d.uploadImage(st.file, id);
        if (uploaded) imageUrl = uploaded;
        else d.UI.toast('The photo could not be uploaded. The product was saved without it.');
      }
      const track = $('#pf-track', el).checked;
      const num = (sel) => { const v = parseFloat($(sel, el)?.value); return Number.isFinite(v) ? v : 0; };
      const next = {
        ...(prod || {}),
        id,
        shop_id: prod?.shop_id || d.Auth.currentShop?.id,
        name: $('#pf-name', el).value.trim(),
        category_id: st.categoryId || null,
        retail_price: num('#pf-price'),
        cost_price: showCost ? num('#pf-cost') : (prod?.cost_price ?? 0),
        sku: sku || null,
        barcode: $('#pf-barcode', el).value.trim() || null,
        track_inventory: track,
        stock_quantity: track ? num('#pf-stock') : (prod?.stock_quantity ?? 0),
        image_url: imageUrl,
        is_active: $('#pf-active', el).checked,
        sold_by: st.soldBy,
        updated_at: nowIso,
      };
      if (!isEdit) next.created_at = nowIso;
      await persistProduct(next, isEdit);
      d.UI.toast(isEdit ? 'Product updated.' : 'Product added.');
      close();
      await d.reload();
      opts.onSaved?.(next);
    } finally {
      btn.disabled = false;
    }
  };

  if (!isEdit) $('#pf-name', el).focus();
}

// ---------------------------------------------------------------------------
// Create / edit category page (+ Assign products / Create products)
// ---------------------------------------------------------------------------
async function openCategoryForm(cat = null) {
  const isEdit = !!cat;
  const categories = await d.IDB.getCategories();
  const products = await d.IDB.getCatalog();
  const st = {
    id: cat?.id || null,
    isSub: !!cat?.parent_id,
    parentId: cat?.parent_id || '',
    assigned: new Set(products.filter((p) => cat && p.category_id === cat.id).map((p) => p.id)),
    original: new Set(products.filter((p) => cat && p.category_id === cat.id).map((p) => p.id)),
  };
  const parentOptions = categories.filter((c) => !c.parent_id && c.id !== cat?.id);
  const parentLabel = () => categories.find((c) => c.id === st.parentId)?.name || 'Select parent category';

  const el = ensureSubScreen('screen-category-form', `
    <header class="pos-top-appbar">
      <div class="m-bar-left"><button type="button" class="icon-touch-btn" data-sub-back aria-label="Back"><i data-lucide="arrow-left"></i></button><h3>${isEdit ? 'Edit category' : 'Create category'}</h3></div>
      <button type="button" class="m-bar-action" id="cf-save">SAVE</button>
    </header>
    <div class="m-scroll m-pad-page">
      <div class="m-float" id="cf-name-wrap">
        <label>Category name</label>
        <input type="text" id="cf-name" maxlength="80" value="${esc(cat?.name || '')}" autocomplete="off" />
        <div class="m-err hidden">This field cannot be blank</div>
      </div>
      <label class="m-check"><input type="checkbox" id="cf-sub" ${st.isSub ? 'checked' : ''} ${parentOptions.length ? '' : 'disabled'} /><span class="m-checkbox"></span>Subcategory</label>
      <div class="m-select-field ${st.isSub ? '' : 'hidden'}" id="cf-parent-wrap"><label>Parent category</label><button type="button" class="m-select-btn" id="cf-parent">${esc(parentLabel())}<i data-lucide="triangle"></i></button></div>
      <button type="button" class="btn-outline-blue m-big-btn" id="cf-assign">ASSIGN PRODUCTS <span id="cf-assigned-count"></span></button>
      <button type="button" class="btn-outline-blue m-big-btn" id="cf-create">CREATE PRODUCTS</button>
    </div>`);
  el.classList.remove('hidden');
  icons(el);

  const close = () => el.classList.add('hidden');
  $('[data-sub-back]', el).onclick = close;
  const paintCount = () => { $('#cf-assigned-count', el).textContent = st.assigned.size ? `(${st.assigned.size})` : ''; };
  paintCount();

  $('#cf-sub', el).onchange = (e) => { st.isSub = e.target.checked; $('#cf-parent-wrap', el).classList.toggle('hidden', !st.isSub); };
  $('#cf-parent', el).onclick = async () => {
    const v = await pickOption('Parent category', parentOptions.map((c) => ({ value: c.id, label: c.name })), st.parentId);
    if (v) { st.parentId = v; $('#cf-parent', el).firstChild.textContent = parentLabel(); }
  };

  const nameWrap = $('#cf-name-wrap', el);
  const validateName = () => {
    const name = $('#cf-name', el).value.trim();
    const dup = categories.some((c) => c.id !== st.id && String(c.name).trim().toLowerCase() === name.toLowerCase());
    const bad = !name;
    nameWrap.classList.toggle('invalid', bad || dup);
    const err = $('.m-err', nameWrap);
    err.textContent = dup ? 'A category with this name already exists' : 'This field cannot be blank';
    err.classList.toggle('hidden', !(bad || dup));
    return !bad && !dup;
  };
  $('#cf-name', el).onblur = validateName;

  // saves the category (creating it when new) and applies the product assignments
  async function save() {
    if (!validateName()) { $('#cf-name', el).focus(); return null; }
    if (st.isSub && !st.parentId) { d.UI.alert('Choose the parent category.'); return null; }
    const nowIso = new Date().toISOString();
    const obj = {
      ...(cat || {}),
      id: st.id || crypto.randomUUID(),
      shop_id: cat?.shop_id || d.Auth.currentShop?.id,
      name: $('#cf-name', el).value.trim(),
    };
    if (st.isSub) obj.parent_id = st.parentId;
    else if (cat && 'parent_id' in cat) obj.parent_id = null;
    if (!isEdit && !st.id) obj.created_at = nowIso;
    await persistCategory(obj, !!st.id);
    st.id = obj.id;

    const all = await d.IDB.getCatalog();
    for (const p of all) {
      const wants = st.assigned.has(p.id);
      const has = p.category_id === obj.id;
      if (wants && !has) await setProductCategory(p, obj.id);
      else if (!wants && has) await setProductCategory(p, null);
    }
    return obj;
  }

  $('#cf-save', el).onclick = async (e) => {
    const btn = e.currentTarget;
    btn.disabled = true;
    try {
      const saved = await save();
      if (!saved) return;
      d.UI.toast(isEdit ? 'Category updated.' : 'Category created.');
      close();
      await d.reload();
    } finally {
      btn.disabled = false;
    }
  };

  $('#cf-assign', el).onclick = async () => {
    const all = await d.IDB.getCatalog();
    openAssign(all, st.assigned, (set) => { st.assigned = set; paintCount(); });
  };

  $('#cf-create', el).onclick = async () => {
    const saved = await save();                 // the category must exist before products can be created in it
    if (!saved) return;
    cat = saved;
    openProductForm(null, {
      categoryId: saved.id,
      onSaved: async (p) => { st.assigned.add(p.id); paintCount(); },
    });
  };

  if (!isEdit) $('#cf-name', el).focus();
}

function openAssign(all, current, onDone) {
  const chosen = new Set(current);
  const el = ensureSubScreen('screen-category-assign', `
    <header class="pos-top-appbar">
      <div class="m-bar-left"><button type="button" class="icon-touch-btn" data-sub-back aria-label="Back"><i data-lucide="arrow-left"></i></button><h3>Assign products</h3></div>
      <button type="button" class="m-bar-action" id="as-done">DONE</button>
    </header>
    <div class="m-search-strip"><input type="text" id="as-search" placeholder="Search products..." /></div>
    <div class="m-scroll" id="as-list"></div>`);
  el.classList.remove('hidden');
  icons(el);

  const paint = () => {
    const q = $('#as-search', el).value.trim().toLowerCase();
    const items = all.filter((p) => !q || String(p.name || '').toLowerCase().includes(q) || String(p.sku || '').toLowerCase().includes(q));
    $('#as-list', el).innerHTML = items.length
      ? items.map((p) => `
          <label class="product-list-row m-prow"><div class="product-row-left"><input type="checkbox" data-id="${esc(p.id)}" ${chosen.has(p.id) ? 'checked' : ''} />${circle(p, 40)}
            <div><div class="m-pname">${esc(p.name)}</div><div class="m-psub">${esc(p.sku ? `Code ${p.sku}` : '')}</div></div></div></label>`).join('')
      : '<div class="m-empty"><p>No products found.</p></div>';
    icons($('#as-list', el));
    el.querySelectorAll('#as-list input[type="checkbox"]').forEach((cb) => {
      cb.onchange = () => { if (cb.checked) chosen.add(cb.dataset.id); else chosen.delete(cb.dataset.id); };
    });
  };
  paint();
  $('#as-search', el).oninput = paint;
  const close = () => el.classList.add('hidden');
  $('[data-sub-back]', el).onclick = close;
  $('#as-done', el).onclick = () => { onDone(chosen); close(); };
}

// ---------------------------------------------------------------------------
// public
// ---------------------------------------------------------------------------
export const CatalogUI = {
  favoriteIds: favorites,
  init(deps) {
    d = deps;
    if (this.ready) return;
    this.ready = true;

    document.querySelectorAll('[data-prod-tab]').forEach((b) => { b.onclick = () => setTab(b.dataset.prodTab); });
    setTab('items');

    $('#btn-catalog-fab').onclick = () => (tab === 'items' ? openProductForm(null) : openCategoryForm(null));

    // search
    const searchBtn = $('#btn-catalog-search');
    const wrap = $('#catalog-search-wrap');
    const input = $('#inp-catalog-search');
    searchBtn.onclick = () => {
      const opening = wrap.classList.contains('hidden');
      wrap.classList.toggle('hidden');
      if (opening) input.focus();
      else { input.value = ''; query = ''; renderLists(); }
    };
    input.oninput = () => { query = input.value.trim().toLowerCase(); renderLists(); };

    // overflow menu: select several products to delete
    const overflow = $('#catalog-overflow-popup');
    const overflowBtn = $('#btn-catalog-overflow');
    overflowBtn.onclick = (e) => { e.preventDefault(); e.stopPropagation(); overflow.classList.toggle('hidden'); icons(overflow); };
    window.addEventListener('click', (e) => {
      if (!overflow.classList.contains('hidden') && !overflow.contains(e.target) && e.target !== overflowBtn) overflow.classList.add('hidden');
    });
    $('#opt-toggle-multi-select').onclick = (e) => {
      e.preventDefault();
      overflow.classList.add('hidden');
      multi = !multi;
      selected.clear();
      $('#catalog-batch-bar').classList.toggle('hidden', !multi);
      renderLists();
    };
    $('#btn-batch-cancel').onclick = () => { multi = false; selected.clear(); $('#catalog-batch-bar').classList.add('hidden'); renderLists(); };
    $('#btn-batch-delete-confirm').onclick = async () => {
      if (!selected.size) return d.UI.alert('No items selected.');
      if (!await d.UI.confirm(`Are you sure you want to delete ${selected.size} selected item(s)?`, { okLabel: 'Delete', danger: true })) return;
      for (const id of selected) await removeProduct(id);
      d.UI.toast('Selected items deleted.');
      selected.clear();
      multi = false;
      $('#catalog-batch-bar').classList.add('hidden');
      await d.reload();
    };
  },

  renderLists,
  openProductInfo,
  openProductForm,
};
