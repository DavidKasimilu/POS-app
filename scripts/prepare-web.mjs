// Builds ./www from ./web:
//  - copies the PWA files untouched
//  - bundles Supabase + Lucide locally (no CDN => works offline, no "latest" surprises)
//  - applies a few small, asserted patches so the app behaves natively inside Android
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const web = path.join(root, 'web');
const www = path.join(root, 'www');
const cfg = JSON.parse(fs.readFileSync(path.join(root, 'native.config.json'), 'utf8'));

fs.rmSync(www, { recursive: true, force: true });
fs.cpSync(web, www, { recursive: true });

const read = (p) => fs.readFileSync(path.join(www, p), 'utf8');
const write = (p, s) => fs.writeFileSync(path.join(www, p), s);

function patch(file, from, to) {
  const src = read(file);
  if (!src.includes(from)) {
    console.error(`\n[prepare-web] PATCH FAILED in ${file}\n  could not find: ${from}\n` +
      `  The web source changed. Update scripts/prepare-web.mjs to match.\n`);
    process.exit(1);
  }
  write(file, src.split(from).join(to));
}

// 1) Supabase client, bundled locally
fs.mkdirSync(path.join(www, 'vendor'), { recursive: true });
await build({
  stdin: { contents: "export { createClient } from '@supabase/supabase-js';", resolveDir: root, sourcefile: 'supabase-entry.js' },
  bundle: true, format: 'esm', minify: true, target: 'es2020', platform: 'browser',
  outfile: path.join(www, 'vendor', 'supabase.js'),
  logLevel: 'warning',
});
patch('js/auth.js',
  "from 'https://cdn.jsdelivr.net/npm/@supabase/supabase-js/+esm'",
  "from '../vendor/supabase.js'");

// 2) Lucide icons: bundled into one script that exposes the same global (window.lucide) the CDN build did
await build({
  stdin: {
    contents: "import { createIcons, icons } from 'lucide';\n" +
      "window.lucide = { icons, createIcons: (o) => createIcons({ icons, ...(o || {}) }) };",
    resolveDir: root, sourcefile: 'lucide-entry.js',
  },
  bundle: true, format: 'iife', minify: true, target: 'es2020', platform: 'browser',
  outfile: path.join(www, 'vendor', 'lucide.min.js'),
  logLevel: 'warning',
});

const bridge = fs.readFileSync(path.join(root, 'scripts', 'native-bridge.js'), 'utf8')
  .replace('__RECEIPT_BASE__', cfg.receiptBaseUrl);
write('native-bridge.js', bridge);

patch('index.html',
  '<script src="https://unpkg.com/lucide@latest"></script>',
  '<script src="./native-bridge.js"></script>\n  <script src="./vendor/lucide.min.js"></script>');

// 3) Native app: no service worker (assets already ship inside the APK; a cache-first
//    worker would keep serving OLD files after an app update). Clean up any old one.
patch('js/app.js',
  "if ('serviceWorker' in navigator) {\n    navigator.serviceWorker.register('./sw.js', { scope: './' }).catch(console.warn);\n  }",
  "if (window.QS_NATIVE) {\n    if ('serviceWorker' in navigator) navigator.serviceWorker.getRegistrations().then((rs) => rs.forEach((r) => r.unregister())).catch(() => {});\n    if (window.caches) caches.keys().then((ks) => ks.forEach((k) => caches.delete(k))).catch(() => {});\n  } else if ('serviceWorker' in navigator) {\n    navigator.serviceWorker.register('./sw.js', { scope: './' }).catch(console.warn);\n  }");

// 4) Shareable receipt links must point at the hosted receipt page, not https://localhost
patch('js/share.js',
  "new URL('receipt.html', location.href).href",
  "new URL('receipt.html', window.QS_RECEIPT_BASE || location.href).href");

console.log('[prepare-web] www ready');
