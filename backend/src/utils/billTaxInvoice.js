'use strict';

const { COMPANY_LEGAL_NAME, resolveCafeGstin } = require('./cafeTaxIdentity');

const sum = (items, key) => items.reduce((total, item) => total + (item[key] || 0), 0);

function joinAddress(address = {}) {
  return [address.unit, address.floor, address.building, address.street, address.area, address.landmark]
    .map((part) => String(part || '').trim())
    .filter(Boolean)
    .join(', ');
}

/**
 * Describes a till bill in the same shape as a stored tax invoice, so an
 * e-invoice or e-way bill file can be made from it. Every amount and rate comes
 * from the bill, and the seller's details come from the café's own record.
 */
function buildTaxInvoiceFromBill(bill, cafe) {
  const gstin = bill.gstRegistrationNumber || resolveCafeGstin(cafe);
  const gstDetails = cafe?.registrations?.gstDetails || {};
  const address = cafe?.address || {};
  const stateCode = gstin.slice(0, 2);
  const buyerGstin = bill.b2bCustomerGstin || null;
  const buyerStateCode = buyerGstin ? buyerGstin.slice(0, 2) : stateCode;

  const lineItems = (bill.lineItems || []).map((line) => {
    const cgst = line.cgstPaisa || 0;
    const sgst = line.sgstPaisa || 0;
    const igst = line.igstPaisa || 0;
    const total = line.lineTotalPaisa || 0;
    const rate = Number(line.taxRatePercent) || 0;
    const taxable = total - cgst - sgst - igst;
    return {
      description: line.itemNameSnapshot,
      hsnCode: line.hsnSacCode || '996331',
      uqc: 'NOS',
      quantity: line.quantity || 1,
      ratePaisa: line.unitPricePaisa || 0,
      grossAmountPaisa: taxable + (line.discountPaisa || 0),
      discountPaisa: line.discountPaisa || 0,
      taxableAmountPaisa: taxable,
      gstRatePercent: rate,
      cgstRatePercent: igst ? 0 : rate / 2,
      sgstRatePercent: igst ? 0 : rate / 2,
      igstRatePercent: igst ? rate : 0,
      cgstAmountPaisa: cgst,
      sgstAmountPaisa: sgst,
      igstAmountPaisa: igst,
      totalItemAmountPaisa: total,
    };
  });

  return {
    invoiceId: bill.billId,
    invoiceNumber: bill.invoiceNumber || bill.billId,
    invoiceDate: bill.businessDate ? new Date(bill.businessDate) : bill.createdAt,
    cafeId: bill.cafeId,
    placeOfSupply: buyerStateCode,
    supplierDetails: {
      legalName: gstDetails.legalName || cafe?.legalName || COMPANY_LEGAL_NAME,
      tradeName: gstDetails.tradeName || cafe?.name || '',
      gstin,
      address: joinAddress(address),
      city: address.city || '',
      stateCode,
      stateName: address.state || '',
      pin: address.pinCode || '',
    },
    recipientDetails: {
      legalName: bill.b2bCustomerLegalName || bill.customerName || 'Counter Customer',
      gstin: buyerGstin,
      isB2B: Boolean(buyerGstin),
      stateCode: buyerStateCode,
    },
    taxSummary: {
      totalTaxablePaisa: sum(lineItems, 'taxableAmountPaisa'),
      totalCgstPaisa: sum(lineItems, 'cgstAmountPaisa'),
      totalSgstPaisa: sum(lineItems, 'sgstAmountPaisa'),
      totalIgstPaisa: sum(lineItems, 'igstAmountPaisa'),
      roundOffPaisa: (bill.totalPaisa || 0) - sum(lineItems, 'totalItemAmountPaisa'),
      grandTotalPaisa: bill.totalPaisa || 0,
    },
    lineItems,
  };
}

module.exports = { buildTaxInvoiceFromBill };
