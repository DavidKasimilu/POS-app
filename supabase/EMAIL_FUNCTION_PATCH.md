# Emailed receipts: customer details and remarks

The app sends receipts by calling your Supabase Edge Function `send-receipt` (`share.js > emailReceipt`).
That function is not part of this repository, so it could not be edited here. It receives only `{ order_id, email }`
and builds the email itself, so the customer block and the remarks must be added inside it.

Paste the function's code (`supabase/functions/send-receipt/index.ts`, or from Supabase > Edge Functions) and I will
patch it exactly. Until then, this is the change to make. It reads from the database, so nothing the app sends
needs to change.

```ts
// 1) where you load the order, also load the customer, and make sure items include "remark"
const { data: cust } = order.customer_id
  ? await admin.from('customers').select('name,phone,email,address,city').eq('id', order.customer_id).maybeSingle()
  : { data: null };
const { data: items } = await admin.from('order_items')
  .select('product_name,quantity,unit_price,total,remark').eq('order_id', order.id);

// 2) small helpers (esc = your existing HTML-escape function)
const addr = [cust?.address, cust?.city].filter(Boolean).join(', ');
const customerHtml = cust?.name ? `
  <div style="margin:12px 0;padding:10px 0;border-top:1px solid #e2e8f0;font-size:14px;line-height:1.6">
    <b>Customer: ${esc(cust.name)}</b>
    ${cust.phone ? `<br>Phone: ${esc(cust.phone)}` : ''}
    ${addr ? `<br>Address: ${esc(addr)}` : ''}
    ${cust.email ? `<br>Email: ${esc(cust.email)}` : ''}
  </div>` : '';
const remarkHtml = (i: { remark?: string | null }) =>
  i.remark ? `<div style="font-size:12px;color:#6b7280;font-style:italic">Remark: ${esc(i.remark)}</div>` : '';

// 3) put ${customerHtml} above the item list, and ${remarkHtml(item)} under each item's name
```

Run `02_public_receipt_with_customer.sql` as well if your email contains a "view online" link: that page then shows the
same details.
