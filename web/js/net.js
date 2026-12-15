// Connection truth for the whole app.
// navigator.onLine only says "the phone is connected to a network" - it stays TRUE on wifi / mobile data that has no
// working internet, which is exactly when waiting for the server freezes a sale or a shift. This module remembers what
// the server last did, so every screen gets an INSTANT answer (never waits) and falls back to the device at once.
//   Net.up()        - nothing suggests the server is unreachable (cheap, synchronous)
//   Net.confirmed() - the server answered within the last 45 s: safe to wait a moment for it
// A failed request (see auth.js) marks the connection down; while down a tiny check runs every 4 s and, as soon as
// the server answers again, 'qs:net-up' fires (sync.js then sends everything that was saved on the device).
import { CONFIG } from './config.js';

const FRESH_MS = 45000;
const PROBE_EVERY_MS = 4000;
const PROBE_TIMEOUT_MS = 2500;

let down = false;
let lastOk = 0;
let probeTimer = null;

async function probe() {
  if (!navigator.onLine || document.visibilityState === 'hidden') return;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), PROBE_TIMEOUT_MS);
  try {
    // any answer at all (even 401) proves the server can be reached
    await fetch(`${CONFIG.SUPABASE_URL}/auth/v1/health`, { cache: 'no-store', signal: ctrl.signal });
    Net.markUp();
  } catch (e) { /* still down: the next tick tries again */ } finally { clearTimeout(timer); }
}

function startProbe() {
  if (probeTimer) return;
  probeTimer = setInterval(probe, PROBE_EVERY_MS);
}
function stopProbe() {
  clearInterval(probeTimer);
  probeTimer = null;
}

export const Net = {
  up() { return navigator.onLine && !down; },
  confirmed() { return this.up() && Date.now() - lastOk < FRESH_MS; },
  markUp() {
    lastOk = Date.now();
    if (down) {
      down = false;
      stopProbe();
      window.dispatchEvent(new CustomEvent('qs:net-up'));
    }
  },
  markDown() {
    if (down) return;
    down = true;
    startProbe();
    window.dispatchEvent(new CustomEvent('qs:net-down'));
  },
};

window.addEventListener('offline', () => Net.markDown());
window.addEventListener('online', () => { if (down) probe(); else lastOk = 0; });
