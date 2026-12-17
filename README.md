<div align="center">

<img src="web/assets/splash-logo.png" alt="QuickSell POS" height="72" />

# QuickSell POS

The Android register for shops. Fast sales, offline-first, managed from the Back Office.

![Status](https://img.shields.io/badge/status-in%20development-orange?style=flat)
![License](https://img.shields.io/badge/license-proprietary-lightgrey?style=flat)
[![Website](https://img.shields.io/badge/quicksellke.com-0f766e?style=flat&logo=googlechrome&logoColor=white)](https://quicksellke.com)

![Android](https://img.shields.io/badge/Android-3DDC84?style=flat&logo=android&logoColor=white)
![Capacitor](https://img.shields.io/badge/Capacitor-119EFF?style=flat&logo=capacitor&logoColor=white)
![Supabase](https://img.shields.io/badge/Supabase-3ECF8E?style=flat&logo=supabase&logoColor=white)
![JavaScript](https://img.shields.io/badge/JavaScript-F7DF1E?style=flat&logo=javascript&logoColor=black)

</div>

---

## About

QuickSell POS is a point-of-sale platform for shops in Kenya and the wider region, built by **David Nkepe** and **Raphael Nkepe** (founders). This repository is the **Android register** cashiers use at the counter. It pairs with the QuickSell POS **Back Office** at [quicksellke.com](https://quicksellke.com), where owners and managers run the business.

The web app lives in `web/`. Capacitor wraps it, and GitHub Actions builds the APK.

---

## What it does

| Area | Includes |
|---|---|
| Selling | Product catalog, barcode scanning, cart, split payments, change, refunds that return stock |
| Offline | Sales, refunds and shifts work offline and sync when the phone is back online |
| Shifts and cash | Open and close shifts, cash in and out, shift reports |
| Customers | Customer list, credit and remarks |
| Receipts | Print, share as text or PDF, online link. Design comes from the Back Office |
| Printing | Bluetooth, network (WiFi), RawBT or the phone print dialog |
| Security | 4-digit PIN lock, role based menu |
| Shops | Multi-shop and multi-currency |

---

## Tech stack

| Layer | Technology |
|---|---|
| App | Vanilla JavaScript (ES modules), HTML5, CSS, no framework |
| Android | Capacitor 7, a small native plugin for printing |
| Backend | Supabase (PostgreSQL, Auth, Row Level Security) |
| Build | GitHub Actions, esbuild |

---

## Project structure

```text
.
|-- web/                 The app (index.html, js/, css/, assets/)
|-- native/              Launcher icons, splash, printer plugin
|-- scripts/             Build and Android patch scripts
|-- supabase/            SQL to run in the Supabase SQL editor
|-- keystore/            Test signing key (testing only)
|-- native.config.json   App id, orientation, receipt link, target SDK
`-- .github/workflows/   Build Android APK
```

---

## Get an APK

1. Push to GitHub. **Actions** > **Build Android APK** runs on every push, or press **Run workflow**.
2. After about 5 to 8 minutes, download the APK from **Releases**.
3. Install it on the phone (allow "install unknown apps" once).

To update, change the files in `web/`, push, and install the new APK over the old one. Login and offline data are kept.

---

## Before real users

- **Own signing key.** The bundled key is public, so use it for testing only. Run `scripts/make-keystore.sh`, add the 4 secrets it prints to GitHub Actions secrets, and back up `release.jks`.
- **Package name.** `com.quicksell.pos` must never change after install.
- **Receipt link.** Set `receiptBaseUrl` in `native.config.json` to where `receipt.html` is hosted.
- **Database.** Run the files in `supabase/` in order (01 to 06) in the Supabase SQL editor.

---

## Build locally

Needs JDK 21 and the Android SDK.

```bash
npm install
npm run prepare:web
npx cap add android
npm run android:patch
npx cap sync android
cd android && ./gradlew assembleRelease
```

---

## Printing

Settings > Printers > (+). Pick the connection and paper width, press **Test print**, then **SAVE**. Unknown model: choose **Generic ESC/POS**. Direct printing works only in the Android app.

---

## License

Proprietary. Copyright QuickSell POS. All rights reserved. No part of this software may be copied, modified or distributed without written permission from the founders.

---

<div align="center">

**QuickSell POS** &nbsp;|&nbsp; [quicksellke.com](https://quicksellke.com)

Founders: David Nkepe and Raphael Nkepe

</div>
