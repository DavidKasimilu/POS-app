// Shared by the customer screens and the offline sync queue.
// birthday / note / photo_url are newer columns. If the database has not been updated yet (see
// supabase/01_customers_and_remarks.sql) the save is retried WITHOUT them so the customer is never lost and the
// sync queue is never blocked by a "column does not exist" error.
export const NEW_CUSTOMER_COLS = ['birthday', 'note', 'photo_url'];

const isMissingColumn = (err) => !!err && (
  err.code === 'PGRST204' || err.code === '42703' || /could not find the .* column|column .* does not exist|schema cache/i.test(String(err.message || '')));

export function stripNewCustomerCols(row) {
  const out = { ...row };
  NEW_CUSTOMER_COLS.forEach((k) => { delete out[k]; });
  return out;
}

// returns { error, degraded } - degraded=true means it was saved without the newer columns
export async function upsertCustomerRow(supabase, row) {
  let { error } = await supabase.from('customers').upsert([row], { onConflict: 'id' });
  if (error && isMissingColumn(error)) {
    ({ error } = await supabase.from('customers').upsert([stripNewCustomerCols(row)], { onConflict: 'id' }));
    return { error, degraded: !error };
  }
  return { error, degraded: false };
}
