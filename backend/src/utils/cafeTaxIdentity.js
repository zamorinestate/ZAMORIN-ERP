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

// Other made-up company details that earlier versions stored by default.
const SAMPLE_COMPANY_DETAILS = new Set([
  'U55101KA2024PTC189201', 'UDYAM-KR-03-0019284',
  '+91 80 4123 9876', '+91 80 4123 9800', '+91 98450 12345',
  'CORPORATE@ZAMORIN.CAFE', 'SUPPORT@ZAMORIN.CAFE', 'HTTPS://ZAMORIN.CAFE',
]);
const COMPANY_LEGAL_NAME = 'Zamorin Estate Pvt. Ltd.';
const isSampleLegalName = (value) => /^ZAMORIN SPECIALITY COFFEE & KITCHENS P/.test(clean(value));
const own = (value) => (SAMPLE_COMPANY_DETAILS.has(clean(value)) ? '' : value);

/** Drops the sample details from a stored company identity. */
function withoutSampleTaxIds(identity) {
  if (!identity) return identity;
  return {
    ...identity,
    legalName: isSampleLegalName(identity.legalName) ? COMPANY_LEGAL_NAME : identity.legalName,
    cin: own(identity.cin),
    udyamNumber: own(identity.udyamNumber),
    registeredAddress: clean(identity.registeredAddress?.line1) === '12TH MAIN ROAD, 5TH BLOCK'
      ? { line1: '', line2: '', city: '', state: '', stateCode: '', pincode: '', country: 'India' }
      : identity.registeredAddress,
    contact: identity.contact
      ? Object.fromEntries(Object.entries(identity.contact).map(([key, value]) => [key, own(value)]))
      : identity.contact,
    banking: clean(identity.banking?.accountNumberMasked) === 'XXXX-XXXX-8921'
      ? { accountName: '', bankName: '', accountNumberMasked: '', ifsc: '' }
      : identity.banking,
    pan: SAMPLE_COMPANY_PANS.has(clean(identity.pan)) ? '' : identity.pan,
    gstin: (identity.gstin || []).filter((entry) => !SAMPLE_COMPANY_GSTINS.has(clean(entry?.number))),
    licences: (identity.licences || []).filter((entry) => !SAMPLE_FSSAI_NUMBERS.has(clean(entry?.number))),
  };
}

module.exports = { COMPANY_LEGAL_NAME, isSampleLegalName, resolveCafeGstin, resolveCafeFssai, withoutSampleTaxIds };
