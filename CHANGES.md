# Receipt design from the Back Office + a name for every phone (v1.119.0)

## Run first (once, Supabase SQL editor)
`supabase/06_receipt_design_and_auto_pos_name.sql` (the same file is in the Back Office repo as `supabase/migrations/20261213_receipt_design.sql`; running it twice is harmless). Until it is run the app prints exactly as before and phones are not auto-named.
Then deploy the email function from the Back Office repo: `supabase functions deploy send-receipt --no-verify-jwt`.

## Receipt design
- Back Office > Settings > Business settings > **Design receipt** now controls the receipt. The phone fetches the design for its shop (online, then keeps a copy for offline use) whenever the app starts, comes back online or returns to the screen.
- One place decides what a receipt contains: `web/js/receipt-design.js` (`receiptParts`). The phone print dialog, Bluetooth / network / RawBT thermal printing, the Text share and the PDF share all read it, so they cannot drift apart.
- Printed: logo (dithered 1-bit picture sized to the paper, 58 or 80 mm, in text and image print modes), business name, tax PIN, header note, address / phone / customer / cashier switches, product code, product name, line numbers, total products / total quantity, item remarks, payment references, comments space, customer signature line, gross total, tax amount, hide included tax, footer note.
- Online link (`receipt.html`): shows the same design in the **Standard** or **Professional** e-receipt format with the e-receipt logo (teal colours).
- Email (`send-receipt`, in the Back Office repo): same two formats, e-receipt logo, same switches, optional PDF copy attached.
- A shop that never saved a design prints exactly what it printed before (checked).
- `escpos.js`: new `Doc.image()` so logos print in both ESC/POS text mode and image mode.

## Phones name themselves
- Once online and signed in, a phone with no POS name calls `register_pos_terminal_auto` and becomes **POS 01**, **POS 02** ... in its shop (own POS key, linked, logged in the back office POS activity). A toast tells the person and where to rename it.
- Rename later in **Settings > POS device** (up to 8 characters, the back office limit) or in the back office; the newest name wins as before.
- If a POS is unlinked or deleted in the back office, the phone gets a fresh name on the next heartbeat. Entering a POS key still works for a POS an administrator made first.
- `sw.js` v36.

---

# Back Office opens in the phone's browser (v1.118.1)
- The **Back Office** menu item (only for roles with Back Office access) now simply opens `https://quicksellke.com` in the device's own browser. No email is passed and nothing is signed in automatically; the person signs in there themselves.
- Before, it opened in an in-app browser tab. A small native method `openExternal` (in `QSPrinterPlugin.java`) now hands the address to Android's default browser. In a normal browser it opens a new tab.
- The address lives in `web/js/config.js` (`BACKOFFICE_URL`). `sw.js` v35.

---

# Refunds put stock back + reliable "opened by / closed by" (v1.118.0)

## Run first
`supabase/05_refund_stock_and_shift_people.sql` (adds new functions, replaces one trigger function body; touches no table, no sale / shift function). Until it is run the app keeps working the old way.

## 1. Refunds did not restore stock - cause
A sale goes through `process_pos_sale_as`, which takes the stock off `inventory`. A refund was only inserted into `orders` / `order_items` / `payments`: nothing added the stock back to `inventory` (what the POS shows and sells from), and the trigger `fn_deduct_stock_on_order_item` treated the refunded lines like a sale and took them off `products.stock_quantity` a second time. The refund app code also never changed the stock saved on the phone.
- New server function `process_pos_refund_as`: records the refund and returns the stock in ONE transaction; the same refund id is never applied twice (safe to retry / sync again). Server refusals (closed shift, wrong store) are shown to the cashier instead of silently queued.
- The trigger now ADDS stock back to `products.stock_quantity` for refund lines.
- App: `IDB.saveRefundLocally` writes the receipt copy, the waiting refund and the returned stock in one device write, so the item can be sold again immediately, online or offline. Offline refunds sync through the same server function. A refund made in a shift that is still only on the device waits for that shift to sync (before, it could never sync).

## 2. Opened by / closed by - cause
`open_shift` / `close_shift` record `auth.uid()`, the owner of the login session. After a fast PIN unlock (and always when offline) the person at the till is not the session owner, and shifts queued offline were synced under whoever was signed in later.
- New `open_shift_as` / `close_shift_as` take the acting person, check they belong to the store, and then run your existing functions as that person (same method as `process_pos_sale_as`).
- App: opening / closing (online and queued offline) sends the person at the till.
- Existing rule unchanged: only the person who started a shift, or a manager, can close it.

`sw.js` v34.

---

# Sync fixes + clearer server refusals (v1.117.1)
- A sale made in a shift that is still only on the device now waits quietly until that shift has synced (it used to be sent too early and refused).
- When the server refuses an offline shift or a sale, the message now shows the store, cashier, signed-in session and shift ids so the cause can be traced. Each distinct problem is shown once per 10 minutes instead of repeating.

---

# Instant sales and shifts + refund maths fix (v1.117.0)

## Why it was still slow
Wifi / mobile data with NO working internet looks "online" to the phone (`navigator.onLine` stays true), so the app waited for the server - up to the 7-10 s timeouts - before saving a shift or a sale on the device. That wait was the lag, offline or online.

## What changed
- **`js/net.js` (new) - instant connection answer.** The app remembers what the server last did (every request reports back from `auth.js`). `Net.up()` / `Net.confirmed()` answer instantly and never wait. While the connection is down a tiny 2.5 s check runs every 4 s; the moment the server answers, `qs:net-up` fires and everything saved on the device is sent.
- **Sales save first, send after.** A sale is written to the device in ONE transaction (stock + the sale waiting to sync + its receipt copy, `IDB.saveSaleLocally`; before: three separate writes, plus a wait for the server when "online"). The cashier waits a few milliseconds, online or offline. The send to the server starts in the background right away and a sale saved during a running sync is sent as soon as it ends. If the server refuses a sale, the cashier gets a clear message (`qs:sale-rejected`); the sale stays saved on the device, it is never lost.
- **Opening / closing a shift is instant when the server was not heard from in the last 45 s** (opens on the device, queued, synced later). When the connection is good it still talks to the server (4 s / 8 s limit, then falls back to the device). The blocking "Shift opened offline" dialog is now a short toast.
- **Refunds** use the same rule (instant on the device when the server is not reachable; items and payments sent together otherwise).
- **Receipt view**: cashier / customer names come from the device first (no server lookup per receipt); item details are fetched only when missing, with a 5 s limit.
- Sync: no 30 s poll while the connection is known to be down; the shift-history refresh no longer runs after every sale.

## Loading indicators (only where time is needed)
`UI.busy(task, 'label')` shows a spinner only if the task is still running after 300 ms, so instant actions show nothing. Used for: opening shift, closing shift, syncing sales before closing, refunds, paid in / out. The CHARGE button locks immediately and shows a spinner only after 250 ms. Cash management, shift list and shift detail show a small spinner while their first data loads.

## Refund accounting fixed (cash management)
A refund is stored as its own order with a positive total and a positive cash payment. The old maths added it to gross sales and cash sales AND to the refund totals, so the two cancelled and a refund changed nothing. Now a refund is only subtracted: net sales = sales - discounts - refunds, expected cash = opening + cash sales - cash refunds + paid in - paid out. Pending (not yet synced) refunds lower the Shift popup's total sales and expected cash too. Figures saved on the device by the previous version are ignored and rebuilt.
Note: the Shift popup's online totals still come from the server function `get_shift_state` (not in this repo). If it also ignores refunds, Cash management (which recalculates from the orders) will be right and the popup will differ - that function needs the same rule.

`sw.js` v32.

---

# Speed + offline shifts and receipts (v1.116.0)

## Run first (optional, recommended)
`supabase/04_speed_indexes.sql` - six `create index if not exists` lines. Nothing is changed or deleted; it only makes the shift and receipt screens answer faster as your data grows. No other SQL is needed.

## 1. Shifts opened offline now show everything in Cash management
- New `js/shift-report.js`: sales made on this device that have not synced yet are added to the shift figures (sales, payment types, discounts, expected cash). A shift opened offline therefore shows its real sales instead of zeros. The same numbers are used by the Shift popup and by the offline shift-close message.
- The shift number of an offline shift shows "Pending sync" until the server gives the real one (then it is remembered, no more lookup on every refresh).
- Cash entries (paid in / out) and the cash drawer report are kept on the device with the last synced figures, so they still open offline.

## 2. Last 10 shifts saved on the device (per store)
- `idb.js`: `upsertShiftHistory` / `replaceShiftHistory` keep the newest 10 shifts per store in ONE small transaction (no more "read everything, clear, write everything").
- A shift opened offline is no longer listed twice once it syncs; waiting offline shifts stay on top of the server list.
- The shift list opens instantly from the device and updates itself when the server answers.
- Background refresh of this list: was a server query every 30 s, now only after something really synced (or every 10 min at most).

## 3. Opened by / Closed by
- Names are saved with each shift and remembered on the device (`qs_pos_person_names`), also for people who only appear as an id in the server list. Shift list, Cash management, the Shift popup and the printed shift report all show who opened and who closed it, online and offline.

## 4. Receipts saved on the device (newest 50)
- `idb.js`: `saveReceipt` keeps the newest 50 (by time) and drops older ones in the same transaction; an index on `created_at` makes it cheap. Before, receipts were never removed and were read back in random order.
- Every sale (online or offline) and refund is saved. Past receipts / Refunds open instantly from the device, then refresh from the server. Offline sales still waiting to sync stay visible in the list even when you are back online.
- Online list asks for the newest 100 receipts (was 300 rows every time); choosing a day still shows up to 300.

## 5. General speed
- Cash management: opens at once from saved figures, then fetches fresh ones. Orders + payments come in ONE request (was 1 + one per 100 orders), shift number / orders / cash entries are requested together (was one after another).
- Every server request is cut off after 20 s (uploads 90 s) and shift / sale calls after 7-10 s, then the action is saved on the device. Before, a weak connection could freeze the screen for minutes.
- Starting the app shows the last known shift immediately instead of waiting for the server.
- Several screens asking for the shift at the same time now share one request.
- A sale: stock is updated in one transaction (was one per line), no full catalog reload and redraw after every sale.
- Background sync: nothing runs while the app is in the background; the 4 catalog tables are fetched together; screens redraw only when something really changed (before: every 30 s regardless); nothing happens when there is nothing to sync. The "last synced" mark only moves forward when all tables answered.
- Sync is safer: a sale the server already has is not retried forever; a shift close the server already has no longer blocks the queue.
- `sw.js` v31 (new file added to the cache list).

---

# Optional closing cash + real printer support (v1.115.0)

## Run first
`supabase/03_optional_closing_cash.sql` - lets a shift close without a cash count (safe: only relaxes NOT NULL, never rewrites `close_shift`).
If closing without a count still fails with "The server still requires a cash count", send the output of STEP 1 in that file.

## 1. Shift end: cash counted is optional
- `js/cash-mgmt.js` (Cash management > Shift end) and `js/shift.js` (Shift popup > Close shift): an empty "Actual cash amount" closes the shift (sends `p_actual_cash = null`).
- The difference shows "-", the closing message says "Cash count: skipped", the printed shift report omits the Actual / Difference lines.

## 2. Printing
Printers saved in Settings > Printers are now real. Each printer has a **connection**:
| Connection | What it does |
|---|---|
| Bluetooth printer | Pick a paired printer; ESC/POS bytes go straight to it. No print dialog. |
| Network / WiFi | IP + port (9100); raw ESC/POS over TCP. |
| RawBT app | Hands ESC/POS to the RawBT app. |
| Phone print dialog | The previous behaviour (also the fallback, and what the web/PWA version uses). |

- New: `js/escpos.js` (layout model, ESC/POS text + image encoders, HTML-report -> text), `js/printing.js` (printer registry, model list, dispatch, retry / fallback dialog), `native/java/QSPrinterPlugin.java` (Bluetooth SPP, TCP, RawBT).
- `js/receipt.js`: receipts have an ESC/POS version; `printReceipt(..., { auto: true })` is used right after a sale (only printers with "Automatically print receipt"). Shift report, cash drawer report and refunds list print as text on thermal printers.
- Printer options: model (generic + EPSON, Star, SUNMI incl. built-in, Xprinter, Rongta, Munbyn, HPRT, Gprinter, Goojprt, Citizen, Posiflex, Blue Bamboo, Bixolon, Scangle, Zebra*), paper 58/80mm, characters per line, text or image print mode, styled header, cut paper, open cash drawer, auto print.
- If a printer cannot be reached the cashier gets Retry / Phone print / Close instead of a lost receipt.
- `scripts/patch-android.mjs`: Bluetooth permissions (Nearby devices on Android 12+), registers the printer plugin. `scripts/native-bridge.js`: exposes it as `window.QS_PRINTER`.
- `sw.js` (v29): new files added to the cache list.

*Zebra ZQ110 speaks ZPL/CPCL, not ESC/POS: it can only use the phone print dialog. Star printers must be in ESC/POS emulation mode.

---

# Customer screens, receipt customer details and remarks

## Run first
1. `supabase/01_customers_and_remarks.sql` (adds birthday / note / photo to customers, `remark` to order lines).
2. `supabase/02_public_receipt_with_customer.sql` (online receipt page shows customer + remarks; read its header first).
3. Email: see `supabase/EMAIL_FUNCTION_PATCH.md` (the `send-receipt` function is not in this repo).

## App changes (web/)
- `js/customers.js` (new): Select customer, Customer profile, Create / Edit customer (with photo sheet), Purchase history.
- `js/customer-db.js` (new): customer saves fall back safely if the SQL above has not been run yet (never blocks the sync queue).
- `index.html`: old customer modals replaced by the new screens (section 13).
- `css/mobile-screens.css`: styles for the new screens (`.cu-*`, `.cp-*`).
- `js/cart.js`: `Cart.setCustomer()`; `js/pos-layout.js`: remark shown under the item on the ticket.
- Customer icon becomes a user-check (tick) once a customer is on the receipt: main POS bar, View Items, Payment, tablet.
- `js/app.js`: receipt view shows Customer / Address / Phone / Email and item remarks; remarks and a customer snapshot are
  saved with the sale; Android back button knows the new screens; tapping a receipt in a customer's history opens it.
- `js/receipt.js`, `js/share.js`, `receipt.html`: print, Text, PDF, online link show customer details and remarks.
- `js/sync.js`: remarks and customers sync (online and offline queue).
- `sw.js`: new files added to the cache list (v28).
