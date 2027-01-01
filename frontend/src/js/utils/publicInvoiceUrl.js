// The link behind the code printed on a bill. It opens the customer's own copy without signing in.
export function publicInvoiceUrl(bill) {
  if (bill?.softCopyUrl || bill?.invoiceUrl) return bill.softCopyUrl || bill.invoiceUrl;
  const origin = typeof window !== "undefined" ? window.location?.origin : "";
  return bill?.publicInvoiceRef && origin ? `${origin}/qr/v1/inv/${bill.publicInvoiceRef}` : "";
}
