'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { resolveEffectiveCafeScope, assertCafeHeaderAllowed } = require('../src/utils/cafeScope');

const request = (role, headers, query = {}) => ({
  auth: { role, isPrimaryMaster: role === 'MASTER', assignedCafeIds: role === 'MASTER' ? [] : ['ZC-0001'], primaryCafeId: role === 'MASTER' ? null : 'ZC-0001' },
  headers,
  query,
});

test('a hand-written café header cannot open another café', () => {
  for (const role of ['CAFE_ADMIN', 'STAFF', 'OWNER', 'VENDOR']) {
    for (const query of [{}, { cafeId: 'ALL' }, { cafeId: 'ZC-0002' }]) {
      const headers = { 'x-workspace': 'CAFE_OPERATIONS', 'x-cafe-id': 'zc-0002' };
      assert.throws(() => resolveEffectiveCafeScope(request(role, headers, query)), { code: 'CROSS_CAFE_RESOURCE_DENIED' }, role);
    }
    assert.throws(() => assertCafeHeaderAllowed(request(role, { 'x-cafe-id': 'ZC-0002' })), { code: 'CROSS_CAFE_RESOURCE_DENIED' }, role);
  }
});

test('the header still works for a person\'s own café and for the master', () => {
  const headers = (cafeId) => ({ 'x-workspace': 'CAFE_OPERATIONS', 'x-cafe-id': cafeId });
  assert.equal(resolveEffectiveCafeScope(request('CAFE_ADMIN', headers('ZC-0001'))), 'ZC-0001');
  assert.equal(resolveEffectiveCafeScope(request('CAFE_ADMIN', {})), 'ZC-0001');
  assert.equal(resolveEffectiveCafeScope(request('MASTER', headers('ZC-0002'))), 'ZC-0002');
  assert.doesNotThrow(() => assertCafeHeaderAllowed(request('CAFE_ADMIN', {})));
});
