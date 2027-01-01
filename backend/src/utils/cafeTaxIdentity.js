'use strict';

// Sample tax numbers that earlier versions stored by default. They belong to
// nobody, so they must never be printed on a receipt, invoice or report.
const SAMPLE_COMPANY_GSTINS = new Set(['29AABCT1332L1ZV', '32AABCZ1234M1Z8']);
const SAMPLE_COMPANY_PANS = new Set(['AABCT1332L']);
const SAMPLE_FSSAI_NUMBERS = new Set(['10024043000192', '11223344556677']);

const clean = (value) => (typeof value === 'string' ? value.trim().toUpperCase() : '');

/** The café's own GST number, or '' when the café is not registered. */
function resolveCafeGstin(cafe) {
  return (
    clean(cafe?.registrations?.gstin) ||
    clean(cafe?.registrations?.gstDetails?.gstin) ||
    clean(cafe?.taxAndCommercial?.gstin) ||
    clean(cafe?.gstin)
  );
}

/** The café's own food licence number, or '' when none is recorded. */
function resolveCafeFssai(cafe) {
  return (
    clean(cafe?.registrations?.fssai?.number) ||
    clean(cafe?.fssaiLicenseNumber) ||
    clean(cafe?.fssai)
  );
}

/** Drops the sample numbers from a stored company identity. */
function withoutSampleTaxIds(identity) {
  if (!identity) return identity;
  return {
    ...identity,
    pan: SAMPLE_COMPANY_PANS.has(clean(identity.pan)) ? '' : identity.pan,
    gstin: (identity.gstin || []).filter((entry) => !SAMPLE_COMPANY_GSTINS.has(clean(entry?.number))),
    licences: (identity.licences || []).filter((entry) => !SAMPLE_FSSAI_NUMBERS.has(clean(entry?.number))),
  };
}

module.exports = { resolveCafeGstin, resolveCafeFssai, withoutSampleTaxIds };
