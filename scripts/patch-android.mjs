// Run AFTER `npx cap add android`. Customises the generated native project:
// icons, white splash, permissions, portrait at start (switchable in Settings) + keyboard resize, version, release signing.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const android = path.join(root, 'android');
const app = path.join(android, 'app');
const res = path.join(app, 'src', 'main', 'res');
const cfg = JSON.parse(fs.readFileSync(path.join(root, 'native.config.json'), 'utf8'));

function die(msg) { console.error(`\n[patch-android] ${msg}\n`); process.exit(1); }
function edit(file, fn) { fs.writeFileSync(file, fn(fs.readFileSync(file, 'utf8'))); }
function must(src, re, what) { if (!re.test(src)) die(`Could not find ${what}. The Capacitor template changed; adjust scripts/patch-android.mjs.`); }

if (!fs.existsSync(android)) die('android/ folder missing. Run `npx cap add android` first.');

// ---- version (versionName from the web app, versionCode always increases) ----
const webCfg = fs.readFileSync(path.join(root, 'web', 'js', 'config.js'), 'utf8');
const versionName = (webCfg.match(/APP_VERSION:\s*'([^']+)'/) || [])[1] || '1.0.0';
const versionCode = parseInt(process.env.QS_VERSION_CODE || String(Math.floor(Date.now() / 60000)), 10);

// ---- target SDK (34 keeps the classic non edge-to-edge layout on Android 15) ----
edit(path.join(android, 'variables.gradle'), (s) => {
  must(s, /targetSdkVersion\s*=\s*\d+/, 'targetSdkVersion in variables.gradle');
  return s.replace(/targetSdkVersion\s*=\s*\d+/, `targetSdkVersion = ${cfg.targetSdk}`);
});

// ---- app/build.gradle: version + signing ----
edit(path.join(app, 'build.gradle'), (s) => {
  must(s, /versionCode\s+\d+/, 'versionCode');
  must(s, /versionName\s+"[^"]*"/, 'versionName');
  must(s, /buildTypes\s*\{\s*release\s*\{/, 'buildTypes { release {');
  s = s.replace(/versionCode\s+\d+/, `versionCode ${versionCode}`)
       .replace(/versionName\s+"[^"]*"/, `versionName "${versionName}"`);
  const signing = `signingConfigs {
        release {
            storeFile file(System.getenv("QS_KEYSTORE_PATH") ?: "../../keystore/qspos-test.jks")
            storePassword System.getenv("QS_KEYSTORE_PASSWORD") ?: "qspos-test-123"
            keyAlias System.getenv("QS_KEY_ALIAS") ?: "qspos"
            keyPassword System.getenv("QS_KEY_PASSWORD") ?: "qspos-test-123"
        }
    }
    `;
  s = s.replace(/buildTypes\s*\{\s*release\s*\{/, (m) => signing + m + '\n            signingConfig signingConfigs.release');
  return s;
});

// ---- AndroidManifest ----
edit(path.join(app, 'src', 'main', 'AndroidManifest.xml'), (s) => {
  must(s, /<activity/, '<activity> in AndroidManifest.xml');
  must(s, /<\/manifest>/, '</manifest> in AndroidManifest.xml');
  s = s.replace('<activity',
    `<activity\n            android:screenOrientation="${cfg.orientation}"\n            android:windowSoftInputMode="adjustResize"`);
  const perms = ['VIBRATE', 'ACCESS_NETWORK_STATE', 'CAMERA']
    .filter((p) => !s.includes(`android.permission.${p}"`))
    .map((p) => `    <uses-permission android:name="android.permission.${p}" />`).join('\n');
  const feat = s.includes('android.hardware.camera"') ? '' :
    '\n    <uses-feature android:name="android.hardware.camera" android:required="false" />';
  // Bluetooth printing: classic permissions only up to Android 11, "Nearby devices" (BLUETOOTH_CONNECT) from Android 12
  const bt = [
    ['android.permission.BLUETOOTH', ' android:maxSdkVersion="30"'],
    ['android.permission.BLUETOOTH_ADMIN', ' android:maxSdkVersion="30"'],
    ['android.permission.BLUETOOTH_CONNECT', ''],
    ['android.permission.INTERNET', ''],
  ].filter(([n]) => !s.includes(`"${n}"`))
    .map(([n, extra]) => `    <uses-permission android:name="${n}"${extra} />`).join('\n');
  const btFeat = s.includes('android.hardware.bluetooth"') ? '' :
    '\n    <uses-feature android:name="android.hardware.bluetooth" android:required="false" />';
  return s.replace('</manifest>', `${perms}${bt ? '\n' + bt : ''}${feat}${btFeat}\n</manifest>`);
});

// ---- icons: replace adaptive icon with our PNG launcher icons ----
for (const d of fs.readdirSync(res).filter((n) => n.startsWith('mipmap-'))) {
  if (d.startsWith('mipmap-anydpi')) fs.rmSync(path.join(res, d), { recursive: true, force: true });
  else for (const f of ['ic_launcher.png', 'ic_launcher_round.png', 'ic_launcher_foreground.png']) fs.rmSync(path.join(res, d, f), { force: true });
}
fs.cpSync(path.join(root, 'native', 'res'), res, { recursive: true, filter: (p) => !p.includes(`${path.sep}splash`) });

// ---- splash: plain white (the app draws its own splash screen) ----
const whiteSplash = path.join(root, 'native', 'res', 'splash', 'splash.png');
(function walk(dir) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walk(p);
    else if (e.name === 'splash.png') fs.copyFileSync(whiteSplash, p);
  }
})(res);

// ---- MainActivity: tells the page how much of it sits under the status / navigation bar ----
const javaDir = path.join(app, 'src', 'main', 'java', ...cfg.appId.split('.'));
if (!fs.existsSync(path.join(javaDir, 'MainActivity.java'))) die(`MainActivity.java not found in ${javaDir}`);
// native printing plugin (Bluetooth / network / RawBT): see native/java/QSPrinterPlugin.java and web/js/printing.js
fs.writeFileSync(path.join(javaDir, 'QSPrinterPlugin.java'),
  fs.readFileSync(path.join(root, 'native', 'java', 'QSPrinterPlugin.java'), 'utf8').replace('__APP_ID__', cfg.appId));
if (!fs.existsSync(path.join(javaDir, 'MainActivity.java'))) die(`MainActivity.java not found in ${javaDir}`);
fs.writeFileSync(path.join(javaDir, 'MainActivity.java'), `package ${cfg.appId};

import android.content.pm.ActivityInfo;
import android.os.Bundle;
import android.view.View;
import android.webkit.JavascriptInterface;
import android.webkit.WebView;
import com.getcapacitor.BridgeActivity;

public class MainActivity extends BridgeActivity {
  private volatile float topDp = 0f;
  private volatile float bottomDp = 0f;
  private boolean hooked = false;

  @Override
  public void onCreate(Bundle savedInstanceState) {
    registerPlugin(QSPrinterPlugin.class);   // must come before super.onCreate
    super.onCreate(savedInstanceState);
    // tablets (smallest side 600dp or more) open in landscape; phones keep the portrait start. The app's Orientation setting takes over from the web page.
    if (getResources().getConfiguration().smallestScreenWidthDp >= 600) setRequestedOrientation(ActivityInfo.SCREEN_ORIENTATION_SENSOR_LANDSCAPE);
    hook();
  }

  @Override
  public void onResume() {
    super.onResume();
    hook();
  }

  private int barPx(String name) {
    int id = getResources().getIdentifier(name, "dimen", "android");
    return id > 0 ? getResources().getDimensionPixelSize(id) : 0;
  }

  private void measure(WebView wv) {
    int[] loc = new int[2];
    wv.getLocationInWindow(loc);
    View decor = getWindow().getDecorView();
    float d = getResources().getDisplayMetrics().density;
    int topOverlap = Math.max(0, barPx("status_bar_height") - loc[1]);
    int navTop = decor.getHeight() - barPx("navigation_bar_height");
    int bottomOverlap = Math.max(0, Math.min(barPx("navigation_bar_height"), (loc[1] + wv.getHeight()) - navTop));
    topDp = topOverlap / d;
    bottomDp = bottomOverlap / d;
  }

  private void hook() {
    if (hooked || getBridge() == null || getBridge().getWebView() == null) return;
    final WebView wv = getBridge().getWebView();
    hooked = true;
    wv.addJavascriptInterface(new Object() {
      @JavascriptInterface public float top() { return topDp; }
      @JavascriptInterface public float bottom() { return bottomDp; }
    }, "QSInsets");
    wv.addJavascriptInterface(new Object() {
      // Settings > Software customization > Orientation: portrait | landscape | auto (rotates with the phone)
      @JavascriptInterface public void setOrientation(final String mode) {
        runOnUiThread(() -> {
          int v = ActivityInfo.SCREEN_ORIENTATION_PORTRAIT;
          if ("landscape".equals(mode)) v = ActivityInfo.SCREEN_ORIENTATION_SENSOR_LANDSCAPE;
          else if ("auto".equals(mode)) v = ActivityInfo.SCREEN_ORIENTATION_FULL_SENSOR;
          setRequestedOrientation(v);
        });
      }
    }, "QSOrientation");
    wv.addOnLayoutChangeListener((v, l, t, r, b, ol, ot, or, ob) -> measure(wv));
    wv.post(() -> measure(wv));
  }
}
`);

console.log(`[patch-android] ${cfg.appId}  v${versionName} (code ${versionCode})  targetSdk ${cfg.targetSdk}`);
