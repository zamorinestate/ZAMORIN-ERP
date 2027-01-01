'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const cafeCrypto = require('../src/services/cafeAccessCryptoService');
const { PosOrderService } = require('../src/services/posOrderService');
const { resolveCafeGstin, withoutSampleTaxIds } = require('../src/utils/cafeTaxIdentity');

test('café PINs work in production without café-specific server keys', (t) => {
  const names = ['NODE_ENV', 'MFA_ENCRYPTION_KEY', 'CAFE_ACCESS_PIN_ENCRYPTION_KEY', 'CAFE_ACCESS_PIN_LOOKUP_PEPPER'];
  const saved = Object.fromEntries(names.map((name) => [name, process.env[name]]));
  t.after(() => {
    for (const name of names) {
      if (saved[name] === undefined) delete process.env[name];
      else process.env[name] = saved[name];
    }
  });
  process.env.NODE_ENV = 'production';
  process.env.MFA_ENCRYPTION_KEY = 'ab'.repeat(32);
  delete process.env.CAFE_ACCESS_PIN_ENCRYPTION_KEY;
  delete process.env.CAFE_ACCESS_PIN_LOOKUP_PEPPER;

  assert.equal(cafeCrypto.decryptCafePin(cafeCrypto.encryptCafePin('482913')), '482913');

  process.env.CAFE_ACCESS_PIN_ENCRYPTION_KEY = 'not-a-key';
  assert.throws(() => cafeCrypto.encryptCafePin('482913'));
});

test('a café without a GST number charges no GST', () => {
  const lineItems = [{ unitPricePaisa: 10000, quantity: 1, taxRatePercent: 5 }];
  const unregistered = PosOrderService.calculateTotals({ lineItems, chargesGst: false });
  assert.equal(unregistered.totalPaisa, 10000);
  const registered = PosOrderService.calculateTotals({ lineItems, chargesGst: true });
  assert.equal(registered.totalPaisa, 10500);
});

test('GST numbers come from the café, and stored sample numbers are dropped', () => {
  assert.equal(resolveCafeGstin({ registrations: { gstin: '32aaaaa0000a1z5' } }), '32AAAAA0000A1Z5');
  assert.equal(resolveCafeGstin({}), '');
  assert.deepEqual(withoutSampleTaxIds({ gstin: [{ number: '29AABCT1332L1ZV' }] }).gstin, []);
});

test('every popup that is added to the page starts open', () => {
  const root = path.join(__dirname, '../../frontend/src/js');
  const closed = [];
  for (const file of fs.readdirSync(root, { recursive: true })) {
    if (!file.endsWith('.js')) continue;
    const source = fs.readFileSync(path.join(root, file), 'utf8');
    if (/class="modal-backdrop"|className\s*=\s*["']modal-backdrop["']/.test(source)) closed.push(file);
  }
  assert.deepEqual(closed, [], 'app.css hides .modal-backdrop unless it also has the "open" class');
});
