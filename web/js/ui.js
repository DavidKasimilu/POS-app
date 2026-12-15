// Simple in-app dialogs that replace the browser's alert() / confirm() popups.
//   UI.alert('message')                      -> shows the message with an OK button
//   if (await UI.confirm('Delete it?')) ...   -> OK / Cancel, resolves true or false
const esc = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

function dialog({ title, message, buttons }) {
  return new Promise((resolve) => {
    const wrap = document.createElement('div');
    wrap.className = 'qs-dialog-backdrop';
    wrap.innerHTML = `
      <div class="qs-dialog" role="alertdialog" aria-modal="true">
        ${title ? `<h3 class="qs-dialog-title">${esc(title)}</h3>` : ''}
        <p class="qs-dialog-msg">${esc(message)}</p>
        <div class="qs-dialog-actions"></div>
      </div>`;
    const row = wrap.querySelector('.qs-dialog-actions');
    const done = (value) => { wrap.remove(); resolve(value); };
    buttons.forEach((b) => {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.textContent = b.label;
      btn.className = `qs-dialog-btn${b.primary ? ' primary' : ''}${b.danger ? ' danger' : ''}`;
      btn.onclick = () => done(b.value);
      row.appendChild(btn);
    });
    document.body.appendChild(wrap);
    row.lastElementChild?.focus();
  });
}

// ---- Loading indicator: only for work that really takes time -------------------------------------------------
// UI.busy(task, 'Opening shift...') runs the task and shows a spinner ONLY if it is still running after 300 ms, so
// instant actions never flash anything. While it shows, taps are blocked (no double-taps).
let busyShown = 0;
function ensureBusyStyle() {
  if (document.getElementById('qs-busy-style')) return;
  const st = document.createElement('style');
  st.id = 'qs-busy-style';
  st.textContent = `
    .qs-busy{position:fixed;inset:0;z-index:99999;background:rgba(15,23,42,.35);display:flex;align-items:center;justify-content:center;}
    .qs-busy-box{background:#fff;border-radius:14px;padding:18px 22px;display:flex;align-items:center;gap:14px;box-shadow:0 10px 30px rgba(0,0,0,.25);font-weight:600;color:#0f172a;}
    .qs-spin{display:inline-block;width:18px;height:18px;border:3px solid rgba(100,116,139,.35);border-top-color:#2563eb;border-radius:50%;animation:qs-spin .7s linear infinite;vertical-align:-3px;}
    .qs-spin.light{border-color:rgba(255,255,255,.4);border-top-color:#fff;}
    @keyframes qs-spin{to{transform:rotate(360deg)}}`;
  document.head.appendChild(st);
}
ensureBusyStyle();

function showBusy(label) {
  ensureBusyStyle();
  let el = document.getElementById('qs-busy');
  if (!el) {
    el = document.createElement('div');
    el.id = 'qs-busy';
    el.className = 'qs-busy';
    el.innerHTML = '<div class="qs-busy-box"><span class="qs-spin" style="width:26px;height:26px;"></span><span id="qs-busy-label"></span></div>';
    document.body.appendChild(el);
  }
  el.querySelector('#qs-busy-label').textContent = label;
  busyShown += 1;
}
function hideBusy() {
  busyShown = Math.max(0, busyShown - 1);
  if (!busyShown) document.getElementById('qs-busy')?.remove();
}

export const UI = {
  busy(task, label = 'Please wait...', delay = 300) {
    let shown = false;
    const timer = setTimeout(() => { shown = true; showBusy(label); }, delay);
    return Promise.resolve().then(() => (typeof task === 'function' ? task() : task))
      .finally(() => { clearTimeout(timer); if (shown) hideBusy(); });
  },
  // brief message at the bottom of the screen (does not block anything)
  toast(message) {
    const el = document.createElement('div');
    el.className = 'm-toast';
    el.textContent = String(message ?? '');
    document.body.appendChild(el);
    setTimeout(() => el.classList.add('show'), 10);
    setTimeout(() => { el.classList.remove('show'); setTimeout(() => el.remove(), 250); }, 2200);
  },
  alert(message, opts = {}) {
    return dialog({ title: opts.title, message: String(message ?? ''), buttons: [{ label: opts.okLabel || 'OK', primary: true, value: true }] });
  },
  // Material-style input dialog. Resolves with the typed text, or null when cancelled.
  //   opts: { title, message, value, inputmode, okLabel, cancelLabel, validate(value) -> error text | '' }
  prompt(message, opts = {}) {
    return new Promise((resolve) => {
      const wrap = document.createElement('div');
      wrap.className = 'qs-dialog-backdrop';
      wrap.innerHTML = `
        <div class="qs-dialog" role="dialog" aria-modal="true">
          ${opts.title ? `<h3 class="qs-dialog-title">${esc(opts.title)}</h3>` : ''}
          <p class="qs-dialog-msg qs-dialog-sub">${esc(message)}</p>
          <input class="qs-dialog-input" type="text" inputmode="${esc(opts.inputmode || 'decimal')}" value="${esc(opts.value ?? '')}" />
          <p class="qs-dialog-error"></p>
          <div class="qs-dialog-actions"></div>
        </div>`;
      const input = wrap.querySelector('.qs-dialog-input');
      const err = wrap.querySelector('.qs-dialog-error');
      const done = (v) => { wrap.remove(); resolve(v); };
      const submit = () => {
        const msg = opts.validate ? opts.validate(input.value.trim()) : '';
        if (msg) { err.textContent = msg; return; }
        done(input.value.trim());
      };
      [{ label: opts.cancelLabel || 'Cancel', fn: () => done(null) }, { label: opts.okLabel || 'OK', primary: true, fn: submit }].forEach((b) => {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.textContent = b.label;
        btn.className = `qs-dialog-btn${b.primary ? ' primary' : ''}`;
        btn.onclick = b.fn;
        wrap.querySelector('.qs-dialog-actions').appendChild(btn);
      });
      input.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); submit(); } });
      document.body.appendChild(wrap);
      input.focus(); input.select();
    });
  },
  confirm(message, opts = {}) {
    return dialog({
      title: opts.title,
      message: String(message ?? ''),
      buttons: [
        { label: opts.cancelLabel || 'Cancel', value: false },
        { label: opts.okLabel || 'OK', primary: true, danger: !!opts.danger, value: true },
      ],
    });
  },
};

// any remaining alert() call (including ones in future code) uses the in-app dialog too
window.alert = (message) => { UI.alert(message); };
