// Printing manager.
//
// A "job" describes WHAT to print and is independent of the printer:
//   { html: (printer) => '<html>...',          // used by the phone print dialog (and as the fallback)
//     doc:  (chars, printer) => Doc }          // used for ESC/POS text and image printing
//
// A saved printer (Settings > Printers) describes HOW to print:
//   connection: 'bluetooth' | 'network' | 'rawbt' | 'system'
//   Bluetooth / network / RawBT send ESC/POS bytes straight to the printer (silent, no dialog).
//   'system' (and the plain web version of the app) uses the Android print dialog.
import { Prefs } from './prefs.js';
import { UI } from './ui.js';
import { toEscPos, toRaster } from './escpos.js';

// ---------------------------------------------------------------------------
// supported models. Almost every thermal receipt printer speaks ESC/POS, so "Generic ESC/POS" is the
// safe choice for any model that is not listed. `escpos: false` = the model needs something else.
// ---------------------------------------------------------------------------
export const PRINTER_MODELS = [
  { label: 'Generic ESC/POS', hint: 'Works with most thermal receipt printers. Pick this if your model is not in the list.' },
  { label: 'EPSON' },
  { label: 'Star Printer', hint: 'Set the printer to ESC/POS (or Star Line) emulation mode. StarPRNT mode is not supported yet.' },
  { label: 'SUNMI', hint: 'External SUNMI printer. Pair it in Bluetooth settings, then pick it.' },
  { label: 'SUNMI built-in printer', builtin: '00:11:22:33:44:55', hint: 'For SUNMI terminals with the printer built in. Connects through the terminal\'s internal printer address.' },
  { label: 'Xprinter' },
  { label: 'Rongta' },
  { label: 'Munbyn' },
  { label: 'HPRT' },
  { label: 'Gprinter' },
  { label: 'Goojprt / POS-58' },
  { label: 'Citizen' },
  { label: 'Posiflex' },
  { label: 'BLUE BAMBOO POCKETPOS P25MINI' },
  { label: 'BIXOLON - SPR-350IIOBE', hint: 'Keep the printer in its default ESC/POS (Bixolon) emulation.' },
  { label: 'SCANGLE - SGT-B58V' },
  { label: 'ZEBRA ZQ110', escpos: false, hint: 'The ZQ110 does not understand ESC/POS. Use "Phone print dialog" with Zebra\'s print service, or pick a different printer.' },
  { label: 'OTHER MODEL' },
  { label: 'N/A' },
];
export const DEFAULT_MODEL = PRINTER_MODELS[0].label;
export const modelInfo = (label) => PRINTER_MODELS.find((m) => m.label === label) || PRINTER_MODELS[0];

export const CONNECTIONS = {
  bluetooth: 'Bluetooth printer',
  network: 'Network / WiFi printer',
  rawbt: 'RawBT app',
  system: 'Phone print dialog',
};

// ---------------------------------------------------------------------------
// native bridge (Android app only; scripts/native-bridge.js sets window.QS_PRINTER)
// ---------------------------------------------------------------------------
export const isNative = () => !!(window.QS_NATIVE && window.QS_PRINTER);
const native = () => (isNative() ? window.QS_PRINTER : null);

function toBase64(bytes) {
  let s = '';
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
  return btoa(s);
}

export async function listBluetooth() {
  const n = native();
  if (!n) throw new Error('Bluetooth printing works in the Android app.');
  const res = await n.getBondedDevices();
  return res.devices || [];
}
export function openBluetoothSettings() {
  const n = native();
  if (n) n.openBluetoothSettings().catch(() => {});
}

// ---------------------------------------------------------------------------
// saved printers
// ---------------------------------------------------------------------------
export function normalise(p) {
  const paper = String(p.paperWidth) === '80' ? '80' : '58';
  return {
    ...p,
    connection: p.connection && CONNECTIONS[p.connection] ? p.connection : 'system',   // printers saved by older versions
    paperWidth: paper,
    port: Number(p.port) || 9100,
    charsPerLine: p.charsPerLine || 'auto',
    printMode: p.printMode === 'image' ? 'image' : 'text',
    cutPaper: p.cutPaper == null ? paper === '80' : !!p.cutPaper,
    openDrawer: !!p.openDrawer,
  };
}

export const savedPrinters = () => (Prefs.get().printers || []).map(normalise);

export function charsOf(p) {
  const c = parseInt(p.charsPerLine, 10);
  if (c >= 16 && c <= 80) return c;
  return p.paperWidth === '80' ? 48 : 32;
}

export function connectionSummary(p) {
  if (p.connection === 'bluetooth') return p.btName ? `${p.btName}` : (p.address || 'Bluetooth');
  if (p.connection === 'network') return `${p.host || '?'}:${p.port}`;
  if (p.connection === 'rawbt') return 'RawBT';
  return 'Phone print dialog';
}

// ---------------------------------------------------------------------------
// phone print dialog (also the fallback when a direct printer is not reachable)
// ---------------------------------------------------------------------------
export function systemPrint(html) {
  document.getElementById('qs-print-frame')?.remove();
  const frame = document.createElement('iframe');
  frame.id = 'qs-print-frame';
  frame.setAttribute('aria-hidden', 'true');
  frame.style.cssText = 'position:fixed; right:0; bottom:0; width:0; height:0; border:0; visibility:hidden;';
  document.body.appendChild(frame);
  const doc = frame.contentWindow.document;
  doc.open(); doc.write(html); doc.close();
  setTimeout(() => {
    try { frame.contentWindow.focus(); frame.contentWindow.print(); }
    catch (err) { UI.alert('Could not open the print dialog: ' + err.message); }
    setTimeout(() => frame.remove(), 60000);
  }, 300);
}

// ---------------------------------------------------------------------------
// printing to ONE printer. Throws with a readable message when it fails.
// ---------------------------------------------------------------------------
export async function printToPrinter(printerRec, job) {
  const p = normalise(printerRec);
  if (p.connection === 'system' || !isNative()) {
    systemPrint(job.html(p));
    return;
  }
  if (modelInfo(p.model).escpos === false) {
    throw new Error(`${p.model} does not support ESC/POS printing. Change this printer to "Phone print dialog" or pick another model.`);
  }
  const chars = charsOf(p);
  const doc = job.doc(chars, p);
  const opts = { cut: p.cutPaper, drawer: p.openDrawer, feed: p.cutPaper ? 4 : 3 };
  const bytes = p.printMode === 'image'
    ? toRaster(doc, { ...opts, widthPx: p.paperWidth === '80' ? 576 : 384 })
    : toEscPos(doc, opts);
  const data = toBase64(bytes);

  const n = native();
  try {
    if (p.connection === 'bluetooth') {
      if (!p.address) throw new Error('No Bluetooth printer selected. Open Settings > Printers and choose one.');
      await n.print({ type: 'bluetooth', address: p.address, data });
    } else if (p.connection === 'network') {
      if (!p.host) throw new Error('No printer IP address set. Open Settings > Printers.');
      await n.print({ type: 'network', host: p.host, port: p.port, data });
    } else if (p.connection === 'rawbt') {
      await n.print({ type: 'rawbt', data });
    }
  } catch (err) {
    throw new Error((err && err.message) || String(err) || 'Printing failed.');
  }
}

// ---------------------------------------------------------------------------
// the question asked when a printer cannot be reached
// ---------------------------------------------------------------------------
function askFailure(p, err) {
  return new Promise((resolve) => {
    const wrap = document.createElement('div');
    wrap.className = 'qs-dialog-backdrop';
    wrap.style.zIndex = '10200';
    const esc = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
    wrap.innerHTML = `
      <div class="qs-dialog" role="alertdialog" aria-modal="true">
        <h3 class="qs-dialog-title">Could not print</h3>
        <p class="qs-dialog-msg"><b>${esc(p.name)}</b>\n${esc(err.message)}</p>
        <div class="qs-dialog-actions" style="flex-wrap:wrap;"></div>
      </div>`;
    const row = wrap.querySelector('.qs-dialog-actions');
    [['Close', 'close'], ['Phone print', 'system'], ['Retry', 'retry']].forEach(([label, v]) => {
      const b = document.createElement('button');
      b.type = 'button'; b.textContent = label;
      b.className = `qs-dialog-btn${v === 'retry' ? ' primary' : ''}`;
      b.onclick = () => { wrap.remove(); resolve(v); };
      row.appendChild(b);
    });
    document.body.appendChild(wrap);
  });
}

// ---------------------------------------------------------------------------
// run a job on the right printer(s). Jobs run one after another.
//   opts.auto   : sale just paid -> only printers with "Automatically print receipt" on
//   opts.report : reports go to the first printer that prints receipts
// ---------------------------------------------------------------------------
let chain = Promise.resolve();

export function runJob(job, opts = {}) {
  chain = chain.then(() => runNow(job, opts)).catch((e) => console.warn('[print]', e));
  return chain;
}

async function runNow(job, opts) {
  const all = savedPrinters();
  let list = all.filter((p) => p.printReceipts);
  if (opts.auto) list = list.filter((p) => p.autoPrint);
  if (opts.report) list = list.slice(0, 1);

  if (!list.length) {
    if (!all.length) { systemPrint(job.html(null)); return; }          // no printer saved yet: phone print dialog, as before
    if (!opts.auto) UI.alert('No printer is set to print receipts and bills. Open Settings > Printers and turn it on.');
    return;
  }

  for (const p of list) {
    for (;;) {
      try {
        await printToPrinter(p, job);
        break;
      } catch (err) {
        const choice = await askFailure(p, err);
        if (choice === 'retry') continue;
        if (choice === 'system') systemPrint(job.html(p));
        break;
      }
    }
  }
}
