import { Prefs, Device } from './prefs.js';
import { Currency, CURRENCIES } from './currency.js';
import { Terminal } from './terminal.js';
import { CONFIG } from './config.js';
import { UI } from './ui.js';
import { printTestReceipt } from './receipt.js';
import { PRINTER_MODELS, DEFAULT_MODEL, modelInfo, CONNECTIONS, isNative, listBluetooth, openBluetoothSettings, normalise, connectionSummary } from './printing.js';
import { Auth, supabase } from './auth.js';

// ---------------------------------------------------------------------------
// Settings screen: a list that opens Software customization, Printers, POS device and My PIN.
// Switches and choices save the moment they change (nothing to press SAVE for), except the printer form.
// ---------------------------------------------------------------------------

const esc = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

const TERMINAL_TYPES = ['PHONE/TAB', 'POS - Model 12B', 'POS - Model 13AS', 'POS - Model 10C', 'POS - Model 10D', 'Desktop/Laptop', 'JEPOWER - T508AC', 'Z91', 'OTHER'];

const LABELS = {
  homeLayout: { list: 'List', grid: 'Grid' },
  cartLayout: { increase: 'Increase qty', lines: 'New line for every tap' },
  orientation: { portrait: 'Portrait', landscape: 'Landscape', auto: 'Auto rotate' },
};

let ui = {};                     // { appbar, title, navBtn, action, body }
let page = 'main';               // main | software | printers | printer-form | device | pin
let editingPrinter = null;       // printer being edited, or null for a new one
let deps = {};

const $ = (sel, root = document) => root.querySelector(sel);

// ---------------------------------------------------------------------------
// small building blocks
// ---------------------------------------------------------------------------
const sw = (id, on, disabled = false) =>
  `<label class="m-sw ${disabled ? 'disabled' : ''}"><input type="checkbox" id="${id}" ${on ? 'checked' : ''} ${disabled ? 'disabled' : ''} /><span class="m-sw-slider"></span></label>`;

const infoBtn = (text) => `<button type="button" class="m-info" data-info="${esc(text)}" aria-label="Info"><i data-lucide="info"></i></button>`;

export function pickOption(title, options, current) {
  return new Promise((resolve) => {
    const wrap = document.createElement('div');
    wrap.className = 'qs-dialog-backdrop';
    wrap.innerHTML = `
      <div class="qs-dialog m-pick" role="dialog" aria-modal="true">
        <h3 class="qs-dialog-title">${esc(title)}</h3>
        <div class="m-pick-list">
          ${options.map((o) => `<button type="button" class="m-pick-opt ${o.value === current ? 'sel' : ''}" data-v="${esc(o.value)}"><span class="m-radio"></span>${esc(o.label)}</button>`).join('')}
        </div>
        <div class="qs-dialog-actions"><button type="button" class="qs-dialog-btn" data-cancel>Cancel</button></div>
      </div>`;
    document.body.appendChild(wrap);
    const close = (v) => { wrap.remove(); resolve(v); };
    wrap.querySelectorAll('[data-v]').forEach((b) => { b.onclick = () => close(b.dataset.v); });
    wrap.querySelector('[data-cancel]').onclick = () => close(null);
    wrap.onclick = (e) => { if (e.target === wrap) close(null); };
  });
}

function icons(root) { if (window.lucide) window.lucide.createIcons({ root: root || ui.body }); }

function bindInfo(root) {
  root.querySelectorAll('[data-info]').forEach((b) => { b.onclick = (e) => { e.stopPropagation(); UI.alert(b.dataset.info); }; });
}

// ---------------------------------------------------------------------------
// shell: app bar + body
// ---------------------------------------------------------------------------
function setBar({ title = '', back = false, action = '' } = {}) {
  ui.title.textContent = title;
  ui.title.classList.toggle('hidden', !title);
  ui.navBtn.innerHTML = `<i data-lucide="${back ? 'arrow-left' : 'menu'}"></i>`;
  ui.navBtn.dataset.mode = back ? 'back' : 'menu';
  ui.action.textContent = action;
  ui.action.classList.toggle('hidden', !action);
  icons(ui.appbar);
}

function go(next, opts = {}) {
  page = next;
  if ('printer' in opts) editingPrinter = opts.printer;
  render();
  ui.body.scrollTop = 0;
}

function render() {
  const fn = { main: renderMain, software: renderSoftware, printers: renderPrinters, 'printer-form': renderPrinterForm, device: renderDevice, pin: renderPin }[page];
  ui.action.onclick = null;
  fn();
  icons();
  bindInfo(ui.body);
}

// ---------------------------------------------------------------------------
// main list
// ---------------------------------------------------------------------------
function renderMain() {
  setBar();
  const t = Terminal.get();
  ui.body.innerHTML = `
    <div class="m-list">
      <button type="button" class="m-list-row" data-go="software">Software customization</button>
      <button type="button" class="m-list-row" data-go="printers">Printers</button>
      <button type="button" class="m-list-row" data-go="device">POS device<span class="m-list-sub">${esc(t ? t.name : 'Not registered')}</span></button>
      <button type="button" class="m-list-row" data-go="pin">My PIN</button>
    </div>`;
  ui.body.querySelectorAll('[data-go]').forEach((b) => { b.onclick = () => go(b.dataset.go); });
}

// ---------------------------------------------------------------------------
// Software customization
// ---------------------------------------------------------------------------
function renderSoftware() {
  setBar({ title: 'Software customization', back: true });
  const p = Prefs.get();
  const choice = (key, title) => {
    const value = key === 'orientation' ? effectiveOrientation() : p[key];
    const note = key === 'orientation' && !p.orientationChosen ? (isTablet() ? ' (tablet default)' : ' (phone default)') : '';
    return `
    <button type="button" class="m-choice-row" data-choice="${key}">
      <span class="m-choice-title">${title}</span><span class="m-choice-val">${esc(LABELS[key][value] || value)}${note}</span>
    </button>`;
  };
  const toggle = (id, title, on, extra = '', disabled = false) => `
    <div class="m-toggle-row">
      <div class="m-toggle-main"><span>${title}</span>${disabled ? '<span class="m-soon">Coming soon</span>' : ''}</div>
      ${sw(id, on, disabled)}
      ${extra}
    </div>`;

  ui.body.innerHTML = `
    <div class="m-card">
      ${choice('homeLayout', 'Home screen layout')}
      ${choice('cartLayout', 'Item cart layout')}
      ${choice('orientation', 'Orientation')}
      <button type="button" class="m-choice-row" data-choice="currency">
        <span class="m-choice-title">Currency</span><span class="m-choice-val">${esc(Currency.code)}</span>
      </button>
      ${toggle('sw-nfc', 'Customer read via NFC', false, '', true)}
      ${toggle('sw-summary', 'Show receipt summary page', p.receiptSummary !== 'off')}
      ${toggle('sw-camera', 'Use camera to scan barcode', p.cameraScan === 'on')}
      ${toggle('sw-dual', 'Dual Display', false, '<p class="m-note">To customize the second display with images, go to the software setup in the back-office web portal.</p>', true)}
      ${toggle('sw-prebill', 'Print Pre Bill', false, '', true)}
      ${toggle('sw-wake', 'Keep screen awake', p.wakelock === 'enabled')}
      ${toggle('sw-haptics', 'Vibration feedback', p.haptics === 'enabled')}
      <div class="m-select-field">
        <label>Terminal type</label>
        <button type="button" class="m-select-btn" id="btn-terminal-type">${esc(p.terminalType)}<i data-lucide="triangle"></i></button>
      </div>
    </div>`;

  ui.body.querySelectorAll('[data-choice]').forEach((b) => {
    b.onclick = async () => {
      const key = b.dataset.choice;
      if (key === 'currency') return changeCurrency();
      const options = Object.entries(LABELS[key]).map(([value, label]) => ({ value, label }));
      const current = key === 'orientation' ? effectiveOrientation() : Prefs.get()[key];
      const v = await pickOption(b.querySelector('.m-choice-title').textContent, options, current);
      if (!v) return;
      Prefs.set(key === 'orientation' ? { orientation: v, orientationChosen: true } : { [key]: v });
      if (key === 'orientation') applyOrientation();
      if (key === 'homeLayout') window.dispatchEvent(new CustomEvent('qs:prefs-changed'));
      renderSoftware(); icons(); bindInfo(ui.body);
    };
  });

  const on = (id, fn) => { const el = $(`#${id}`); if (el && !el.disabled) el.onchange = () => { fn(el.checked); Device.tap(); }; };
  on('sw-summary', (v) => Prefs.set({ receiptSummary: v ? 'on' : 'off' }));
  on('sw-camera', (v) => { Prefs.set({ cameraScan: v ? 'on' : 'off' }); window.dispatchEvent(new CustomEvent('qs:prefs-changed')); });
  on('sw-wake', (v) => { Prefs.set({ wakelock: v ? 'enabled' : 'disabled' }); Device.applyWakeLock(); });
  on('sw-haptics', (v) => Prefs.set({ haptics: v ? 'enabled' : 'disabled' }));

  $('#btn-terminal-type').onclick = async () => {
    const v = await pickOption('Terminal type', TERMINAL_TYPES.map((x) => ({ value: x, label: x })), Prefs.get().terminalType);
    if (!v) return;
    Prefs.set({ terminalType: v });
    renderSoftware(); icons(); bindInfo(ui.body);
  };
}

async function changeCurrency() {
  if (typeof Currency.canEdit === 'function' && !Currency.canEdit()) { UI.alert('The currency is set by your store administrator.'); return; }
  const v = await pickOption('Currency', CURRENCIES.map((c) => ({ value: c.code, label: `${c.code} - ${c.name}` })), Currency.code);
  if (!v || v === Currency.code) return;
  if (!await UI.confirm(`Change the store currency to ${v}?\n\nExisting prices and past receipts keep their numbers; only the currency label changes. Update your prices if they were set in a different currency.`)) return;
  try {
    await Currency.set(v);
    UI.toast(`Currency: ${Currency.code}`);
  } catch (err) {
    UI.alert(err.message || String(err));
  }
  if (page === 'software') { renderSoftware(); icons(); bindInfo(ui.body); }
}

// Tablets (smallest side 600dp or more) open in landscape, phones in portrait. The person can change it in Settings.
export function isTablet() {
  const ua = navigator.userAgent || '';
  const smallest = Math.min(window.screen?.width || 0, window.screen?.height || 0);
  return smallest >= 600 || (/android/i.test(ua) && !/mobile/i.test(ua)) || /ipad/i.test(ua);
}

export function effectiveOrientation() {
  const p = Prefs.get();
  if (p.orientationChosen && ['portrait', 'landscape', 'auto'].includes(p.orientation)) return p.orientation;
  return isTablet() ? 'landscape' : 'portrait';
}

// The Android app turns the screen through its own bridge (QSOrientation); a browser uses the web API.
export function applyOrientation() {
  const want = effectiveOrientation();
  try {
    if (window.QSOrientation && window.QSOrientation.setOrientation) {
      window.QSOrientation.setOrientation(want);
      return;
    }
    if (screen.orientation && screen.orientation.lock) {
      if (want === 'auto') screen.orientation.unlock();
      else screen.orientation.lock(want === 'landscape' ? 'landscape' : 'portrait').catch(() => {});
    }
  } catch (e) { /* not supported here */ }
}

applyOrientation();   // as early as possible, so the login screen already has the right orientation

// ---------------------------------------------------------------------------
// Printers
// ---------------------------------------------------------------------------
const printers = () => Prefs.get().printers || [];

// the printing code reads paper width / auto print from the general preferences: keep them in step with the printers
function syncPrinterPrefs() {
  const list = printers().filter((p) => p.printReceipts);
  if (!list.length) return;
  Prefs.set({ paperWidth: list[0].paperWidth || '58', autoPrint: list.some((p) => p.autoPrint) ? 'yes' : 'no' });
}

function renderPrinters() {
  setBar({ title: 'Printers', back: true });
  const list = printers().map(normalise);
  ui.body.innerHTML = list.length
    ? `<div class="m-list">${list.map((p) => `
        <div class="m-list-row printer" data-edit="${esc(p.id)}">
          <div><strong>${esc(p.name)}</strong><span class="m-list-sub block">${esc(p.model)} &middot; ${esc(connectionSummary(p))} &middot; ${esc(p.paperWidth)}mm</span></div>
          <button type="button" class="m-icon-btn" data-del="${esc(p.id)}" aria-label="Delete printer"><i data-lucide="trash-2"></i></button>
        </div>`).join('')}</div>
       <p class="m-note" style="padding:12px 16px;">Tap a printer to edit it or send a test print. Receipts go to every printer that has "Print receipts and bills" turned on.</p>`
    : `<div class="m-empty">
         <div class="m-empty-icon"><i data-lucide="printer"></i></div>
         <p>You do not have printers yet.<br>To add printer press the (+) button.</p>
       </div>`;
  ui.body.insertAdjacentHTML('beforeend', '<button type="button" class="m-fab" id="btn-add-printer" aria-label="Add printer"><i data-lucide="plus"></i></button>');

  $('#btn-add-printer').onclick = () => go('printer-form', { printer: null });
  ui.body.querySelectorAll('[data-edit]').forEach((row) => {
    row.onclick = () => go('printer-form', { printer: printers().find((p) => p.id === row.dataset.edit) });
  });
  ui.body.querySelectorAll('[data-del]').forEach((b) => {
    b.onclick = async (e) => {
      e.stopPropagation();
      if (!await UI.confirm('Delete this printer?', { okLabel: 'Delete', danger: true })) return;
      Prefs.set({ printers: printers().filter((p) => p.id !== b.dataset.del) });
      syncPrinterPrefs();
      renderPrinters(); icons(); bindInfo(ui.body);
    };
  });
}

// Bluetooth picker: lists the printers already paired with this phone.
function pickBluetoothPrinter(current) {
  return new Promise((resolve) => {
    const wrap = document.createElement('div');
    wrap.className = 'qs-dialog-backdrop';
    wrap.innerHTML = `
      <div class="qs-dialog m-pick" role="dialog" aria-modal="true">
        <h3 class="qs-dialog-title">Bluetooth printer</h3>
        <div class="m-pick-list" id="bt-list"><p class="m-note" style="padding:8px;">Looking for paired devices...</p></div>
        <p class="m-note" style="padding:4px 8px 10px;">Only printers already paired with this phone are listed. Tap PAIR NEW, pair the printer in Bluetooth settings (PIN is usually 0000 or 1234), then come back.</p>
        <div class="qs-dialog-actions" style="flex-wrap:wrap;">
          <button type="button" class="qs-dialog-btn" data-cancel>Cancel</button>
          <button type="button" class="qs-dialog-btn" data-pair>Pair new</button>
          <button type="button" class="qs-dialog-btn primary" data-refresh>Refresh</button>
        </div>
      </div>`;
    document.body.appendChild(wrap);
    const box = wrap.querySelector('#bt-list');
    const onVisible = () => { if (document.visibilityState === 'visible') load(); };
    const close = (v) => { document.removeEventListener('visibilitychange', onVisible); wrap.remove(); resolve(v); };

    async function load() {
      box.innerHTML = '<p class="m-note" style="padding:8px;">Looking for paired devices...</p>';
      try {
        const devices = await listBluetooth();
        devices.sort((a, b) => Number(!!b.printer) - Number(!!a.printer) || String(a.name).localeCompare(String(b.name)));
        box.innerHTML = devices.length
          ? devices.map((d, i) => `<button type="button" class="m-pick-opt ${d.address === current ? 'sel' : ''}" data-i="${i}"><span class="m-radio"></span><span>${esc(d.name || 'Unnamed device')}<small style="display:block;color:#64748b;font-size:.78rem;">${esc(d.address)}${d.printer ? ' &middot; printer' : ''}</small></span></button>`).join('')
          : '<p class="m-note" style="padding:8px;">No paired devices found. Tap PAIR NEW first.</p>';
        box.querySelectorAll('[data-i]').forEach((b) => { b.onclick = () => close({ name: devices[Number(b.dataset.i)].name || devices[Number(b.dataset.i)].address, address: devices[Number(b.dataset.i)].address }); });
      } catch (err) {
        box.innerHTML = `<p class="m-note" style="padding:8px;color:#b91c1c;">${esc(err.message || err)}</p>`;
      }
    }
    wrap.querySelector('[data-cancel]').onclick = () => close(null);
    wrap.querySelector('[data-pair]').onclick = () => openBluetoothSettings();
    wrap.querySelector('[data-refresh]').onclick = load;
    document.addEventListener('visibilitychange', onVisible);
    load();
  });
}

function renderPrinterForm() {
  const isEdit = !!editingPrinter;
  setBar({ title: isEdit ? 'Edit printer' : 'Add printer', back: true, action: 'SAVE' });
  const base = editingPrinter ? normalise(editingPrinter) : normalise({
    name: '', model: DEFAULT_MODEL, paperWidth: '58', printReceipts: true, styledHeader: false, autoPrint: true,
    connection: isNative() ? 'bluetooth' : 'system',
  });
  const st = {
    name: base.name, model: base.model, paperWidth: base.paperWidth, connection: base.connection,
    address: base.address || '', btName: base.btName || '', host: base.host || '', port: String(base.port),
    charsPerLine: String(base.charsPerLine), printMode: base.printMode,
    printReceipts: base.printReceipts !== false, styledHeader: !!base.styledHeader, autoPrint: !!base.autoPrint,
    cutPaper: base.cutPaper, openDrawer: base.openDrawer,
  };
  const CHARS = { auto: 'Auto (by paper width)', 32: '32 characters', 42: '42 characters', 48: '48 characters' };
  const MODES = { text: 'Text (fast, recommended)', image: 'Image (any language, slower)' };

  // keep what was typed / switched before the form is drawn again
  const capture = () => {
    if (!$('#pr-name')) return;
    st.name = $('#pr-name').value;
    if ($('#pr-host')) st.host = $('#pr-host').value.trim();
    if ($('#pr-port')) st.port = $('#pr-port').value.trim();
    st.printReceipts = $('#pr-receipts').checked; st.styledHeader = $('#pr-styled').checked; st.autoPrint = $('#pr-auto').checked;
    if ($('#pr-cut')) { st.cutPaper = $('#pr-cut').checked; st.openDrawer = $('#pr-drawer').checked; }
  };
  const connOptions = () => (isNative()
    ? Object.keys(CONNECTIONS).map((k) => ({ value: k, label: CONNECTIONS[k] }))
    : [{ value: 'system', label: CONNECTIONS.system }]);

  const draw = () => {
    const direct = st.connection !== 'system';
    const hint = modelInfo(st.model).hint;
    ui.body.innerHTML = `
    <div class="m-card">
      <div class="m-field"><input type="text" id="pr-name" placeholder="Name" maxlength="40" value="${esc(st.name)}" /></div>
      <div class="m-select-field">
        <label>Connection</label>
        <button type="button" class="m-select-btn" id="pr-conn">${esc(CONNECTIONS[st.connection])}<i data-lucide="triangle"></i></button>
      </div>
      ${st.connection === 'bluetooth' ? `
      <div class="m-select-field">
        <label>Bluetooth printer</label>
        <button type="button" class="m-select-btn" id="pr-bt">${st.address ? `${esc(st.btName || st.address)}` : 'Tap to choose'}<i data-lucide="triangle"></i></button>
      </div>` : ''}
      ${st.connection === 'network' ? `
      <div class="m-field"><input type="text" id="pr-host" inputmode="decimal" placeholder="Printer IP address (e.g. 192.168.1.50)" value="${esc(st.host)}" /></div>
      <div class="m-field"><input type="text" id="pr-port" inputmode="numeric" placeholder="Port (9100)" value="${esc(st.port)}" /></div>` : ''}
      <div class="m-select-field">
        <label>Printer model</label>
        <button type="button" class="m-select-btn" id="pr-model">${esc(st.model)}<i data-lucide="triangle"></i></button>
        ${hint ? `<p class="m-note" style="padding:6px 0 0;">${esc(hint)}</p>` : ''}
      </div>
      <div class="m-select-field">
        <label>Paper width</label>
        <button type="button" class="m-select-btn" id="pr-width">${esc(st.paperWidth)}mm<i data-lucide="triangle"></i></button>
      </div>
      ${direct ? `
      <div class="m-select-field">
        <label>Characters per line</label>
        <button type="button" class="m-select-btn" id="pr-chars">${esc(CHARS[st.charsPerLine] || CHARS.auto)}<i data-lucide="triangle"></i></button>
      </div>
      <div class="m-select-field">
        <label>Print mode</label>
        <button type="button" class="m-select-btn" id="pr-mode">${esc(MODES[st.printMode])}<i data-lucide="triangle"></i></button>
      </div>` : ''}
      <div class="m-toggle-row"><div class="m-toggle-main"><span>Print receipts and bills</span>${infoBtn('Use this printer for customer receipts and bills.')}</div>${sw('pr-receipts', st.printReceipts)}</div>
      <div class="m-toggle-row"><div class="m-toggle-main"><span>Styled header</span>${infoBtn('Prints the shop name in large, bold letters at the top of the receipt.')}</div>${sw('pr-styled', st.styledHeader)}</div>
      <div class="m-toggle-row ${direct ? '' : 'divided'}"><div class="m-toggle-main"><span>Automatically print receipt</span>${infoBtn('Prints the receipt as soon as a sale is paid.')}</div>${sw('pr-auto', st.autoPrint)}</div>
      ${direct ? `
      <div class="m-toggle-row"><div class="m-toggle-main"><span>Cut paper</span>${infoBtn('Cuts the paper after each print. Turn it off if your printer has no cutter.')}</div>${sw('pr-cut', st.cutPaper)}</div>
      <div class="m-toggle-row divided"><div class="m-toggle-main"><span>Open cash drawer</span>${infoBtn('Sends the open-drawer pulse after printing, for a cash drawer plugged into the printer.')}</div>${sw('pr-drawer', st.openDrawer)}</div>` : ''}
      <button type="button" class="m-test-print" id="pr-test">Test print</button>
      <p class="m-note" style="padding:12px 16px 4px;">${noteFor(st.connection)}</p>
    </div>`;
    icons(); bindInfo(ui.body);

    $('#pr-conn').onclick = async () => {
      capture();
      const v = await pickOption('Connection', connOptions(), st.connection);
      if (v) { st.connection = v; draw(); }
    };
    if ($('#pr-bt')) $('#pr-bt').onclick = async () => {
      capture();
      const r = await pickBluetoothPrinter(st.address);
      if (r) { st.address = r.address; st.btName = r.name; if (!st.name.trim()) st.name = r.name; draw(); }
    };
    $('#pr-model').onclick = async () => {
      capture();
      const v = await pickOption('Printer model', PRINTER_MODELS.map((x) => ({ value: x.label, label: x.label })), st.model);
      if (!v) return;
      st.model = v;
      const info = modelInfo(v);
      if (info.builtin && isNative()) { st.connection = 'bluetooth'; st.address = info.builtin; st.btName = 'Built-in printer'; st.paperWidth = '58'; if (!st.name.trim()) st.name = 'Built-in printer'; }
      if (info.escpos === false && st.connection !== 'system') { st.connection = 'system'; UI.alert(info.hint); }
      draw();
    };
    $('#pr-width').onclick = async () => {
      capture();
      const v = await pickOption('Paper width', [{ value: '58', label: '58mm handheld roll' }, { value: '80', label: '80mm countertop roll' }], st.paperWidth);
      if (v) { if (v !== st.paperWidth) st.cutPaper = v === '80'; st.paperWidth = v; draw(); }
    };
    if ($('#pr-chars')) $('#pr-chars').onclick = async () => {
      capture();
      const v = await pickOption('Characters per line', Object.keys(CHARS).map((k) => ({ value: k, label: CHARS[k] })), st.charsPerLine);
      if (v) { st.charsPerLine = v; draw(); }
    };
    if ($('#pr-mode')) $('#pr-mode').onclick = async () => {
      capture();
      const v = await pickOption('Print mode', Object.keys(MODES).map((k) => ({ value: k, label: MODES[k] })), st.printMode);
      if (v) { st.printMode = v; draw(); }
    };
    $('#pr-test').onclick = async () => {
      capture();
      const rec = toRecord();
      const bad = validate(rec);
      if (bad) return UI.alert(bad);
      const btn = $('#pr-test');
      btn.disabled = true; const label = btn.textContent; btn.textContent = 'Printing...';
      try {
        await printTestReceipt(rec);
        if (rec.connection !== 'system') UI.toast('Test sent to the printer');
      } catch (err) {
        UI.alert(`Could not print.\n${err.message || err}`, { title: 'Test print failed' });
      } finally { btn.disabled = false; btn.textContent = label; }
    };
  };

  const noteFor = (c) => ({
    bluetooth: 'Pair the printer once in Android Bluetooth settings, then choose it above. Receipts then print directly, with no print dialog.',
    network: 'The printer and this phone must be on the same WiFi network. Most receipt printers listen on port 9100 (print its self-test page to see the IP address).',
    rawbt: 'Install the free RawBT app, connect your printer inside RawBT, then receipts are handed to it automatically.',
    system: 'Printing goes through the Android print service (for example your printer maker\'s plugin). You pick the printer in the print dialog each time. For one-tap printing choose Bluetooth or Network.',
  }[c] || '');

  const toRecord = () => ({
    id: (editingPrinter && editingPrinter.id) || (crypto.randomUUID ? crypto.randomUUID() : String(Date.now())),
    name: st.name.trim(), model: st.model, paperWidth: st.paperWidth, connection: st.connection,
    address: st.address, btName: st.btName, host: st.host, port: parseInt(st.port, 10) || 9100,
    charsPerLine: st.charsPerLine, printMode: st.printMode,
    printReceipts: st.printReceipts, styledHeader: st.styledHeader, autoPrint: st.autoPrint,
    cutPaper: st.cutPaper, openDrawer: st.openDrawer,
  });
  const validate = (r) => {
    if (r.connection === 'bluetooth' && !r.address) return 'Choose the Bluetooth printer first.';
    if (r.connection === 'network') {
      if (!/^[A-Za-z0-9.\-]{3,}$/.test(r.host)) return 'Enter the printer IP address, for example 192.168.1.50.';
      if (r.port < 1 || r.port > 65535) return 'Enter a valid port (usually 9100).';
    }
    return '';
  };

  draw();

  ui.action.onclick = () => {
    capture();
    const rec = toRecord();
    if (!rec.name) { UI.alert('Enter a name for the printer.'); return; }
    const bad = validate(rec);
    if (bad) { UI.alert(bad); return; }
    const list = printers();
    const i = list.findIndex((x) => x.id === rec.id);
    if (i > -1) list[i] = rec; else list.push(rec);
    Prefs.set({ printers: list, printerType: 'system' });
    syncPrinterPrefs();
    UI.toast('Printer saved.');
    go('printers');
  };
}

// ---------------------------------------------------------------------------
// POS device: register with the POS key, and "Name device"
// ---------------------------------------------------------------------------
function renderDevice() {
  setBar({ title: 'POS device', back: true });
  const t = Terminal.get();

  if (!t) {
    ui.body.innerHTML = `
      <div class="m-card m-pad">
        <p class="m-intro">This phone gets its own POS name automatically once it is online and signed in. If your administrator already added a POS for it in the back office (<strong>Settings &gt; POS devices</strong>), enter the POS key shown there instead.</p>
        <div class="m-field"><input type="text" id="dev-key" placeholder="POS key, e.g. QS12345678" maxlength="10" autocapitalize="characters" autocomplete="off" /></div>
        <button type="button" class="btn-primary-blue" id="dev-register">REGISTER THIS DEVICE</button>
      </div>`;
    $('#dev-register').onclick = async (e) => {
      const btn = e.currentTarget;
      btn.disabled = true;
      try {
        await Terminal.link($('#dev-key').value);
        UI.toast('Device registered.');
        renderDevice(); icons(); bindInfo(ui.body);
      } catch (err) {
        UI.alert(err.message || String(err));
      } finally {
        btn.disabled = false;
      }
    };
    return;
  }

  ui.body.innerHTML = `
    <div class="m-card m-pad">
      ${t.is_active === false ? '<div class="m-warn">This POS was deactivated in the back office. Sales are blocked until an administrator activates it.</div>' : ''}
      <div class="m-select-field" style="margin-bottom:6px;"><label>Device name</label></div>
      <div class="m-field"><input type="text" id="dev-name" maxlength="8" value="${esc(t.name)}" /></div>
      <p class="m-note" style="margin:-6px 0 14px;">This phone named itself when it was first signed in. Change it to anything you like (up to 8 characters), for example the counter it sits at. The name shows in the back office and its activity log, and a name changed in the back office appears here too.</p>
      <button type="button" class="btn-primary-blue" id="dev-save-name">SAVE NAME</button>
      <div class="m-kv"><span>POS key</span><strong class="mono">${esc(t.pos_key || '-')}</strong></div>
      <div class="m-kv"><span>Shop</span><strong>${esc(Auth.currentShop?.name || '-')}</strong></div>
      <div class="m-kv"><span>Status</span><strong>${t.is_active === false ? 'Inactive' : 'Active'}</strong></div>
      <div class="m-kv"><span>App version</span><strong>${esc(CONFIG.APP_VERSION)}</strong></div>
    </div>`;
  $('#dev-save-name').onclick = async (e) => {
    const btn = e.currentTarget;
    btn.disabled = true;
    try {
      await Terminal.rename($('#dev-name').value);
      UI.toast('Device name saved.');
    } catch (err) {
      UI.alert(err.message || String(err));
    } finally {
      btn.disabled = false;
    }
  };
}

// ---------------------------------------------------------------------------
// My PIN (everyone who signs in on the POS has one)
// ---------------------------------------------------------------------------
async function renderPin() {
  setBar({ title: 'My PIN', back: true });
  ui.body.innerHTML = `
    <div class="m-card m-pad">
      <p class="m-intro" id="pin-status">Everyone who works on the POS signs in with a personal 4-digit PIN. Choose a PIN nobody else uses in your shop.</p>
      <div class="m-field"><input type="password" id="pin-new" inputmode="numeric" maxlength="4" placeholder="New PIN (4 digits)" style="letter-spacing:6px; font-weight:700;" /></div>
      <div class="m-field"><input type="password" id="pin-confirm" inputmode="numeric" maxlength="4" placeholder="Confirm PIN" style="letter-spacing:6px; font-weight:700;" /></div>
      <button type="button" class="btn-primary-blue" id="pin-save">SAVE PIN</button>
    </div>`;
  if (navigator.onLine) {
    const { data } = await supabase.rpc('my_pin_status');
    if (page === 'pin' && data !== undefined && data !== null) {
      $('#pin-status').textContent = data
        ? 'Your PIN is set. Enter a new one below to change it.'
        : 'You do not have a PIN yet. Create one so you can unlock this POS.';
    }
  }
  $('#pin-save').onclick = async (e) => {
    const a = $('#pin-new').value.trim();
    const b = $('#pin-confirm').value.trim();
    if (!/^\d{4}$/.test(a)) return UI.alert('The PIN must be exactly 4 digits.');
    if (a !== b) return UI.alert('The two PINs do not match.');
    if (!navigator.onLine) return UI.alert('Connect to the internet to change your PIN.');
    const btn = e.currentTarget;
    btn.disabled = true;
    const { error } = await supabase.rpc('set_my_pin', { p_pin: a });
    btn.disabled = false;
    if (error) return UI.alert(error.message);
    $('#pin-new').value = '';
    $('#pin-confirm').value = '';
    UI.toast('PIN saved.');
  };
}

// ---------------------------------------------------------------------------
// public
// ---------------------------------------------------------------------------
export const SettingsUI = {
  init(options = {}) {
    deps = options;
    const screen = document.getElementById('screen-settings');
    if (!screen || ui.body) return;
    ui = {
      appbar: $('#settings-appbar', screen),
      title: $('#settings-title', screen),
      navBtn: $('#settings-nav-btn', screen),
      action: $('#settings-action', screen),
      body: $('#settings-body', screen),
    };
    ui.navBtn.onclick = () => {
      if (ui.navBtn.dataset.mode === 'back') { this.back(); return; }
      document.getElementById('side-drawer')?.classList.add('active');
      document.getElementById('drawer-backdrop')?.classList.add('active');
    };
    window.addEventListener('qs:terminal-updated', () => { if (['main', 'device'].includes(page) && !screen.classList.contains('hidden')) { render(); } });
    applyOrientation();
  },

  open() {
    page = 'main';
    render();
  },

  // hardware back button: true when it was used to go up one level
  back() {
    if (page === 'main') return false;
    go(page === 'printer-form' ? 'printers' : 'main');
    return true;
  },

  refresh() {
    if (ui.body) render();
  },
};
