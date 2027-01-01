'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');

const { createApp } = require('../src/server');
const { MongoMemoryServer } = require('mongodb-memory-server');
const mongoose = require('mongoose');
const { Cafe } = require('../src/models/Cafe');
const { Vendor } = require('../src/models/Vendor');
const { InventoryLot } = require('../src/models/InventoryLot');
const { GlobalInventoryItem } = require('../src/models/GlobalInventoryItem');
const { CafeInventoryConfig } = require('../src/models/CafeInventoryConfig');
const { QualityHold } = require('../src/models/QualityHold');
const { RolePermission } = require('../src/models/RolePermission');
const authService = require('../src/services/authService');

function makeRequest({ port, method, path, headers = {}, body = null }) {
  return new Promise((resolve, reject) => {
    const serializedBody = body ? JSON.stringify(body) : null;
    const reqHeaders = { ...headers };
    if (serializedBody) {
      reqHeaders['Content-Type'] = 'application/json';
      reqHeaders['Content-Length'] = Buffer.byteLength(serializedBody);
    }

    const req = http.request(
      {
        hostname: '127.0.0.1',
        port,
        method,
        path,
        headers: reqHeaders,
      },
      (res) => {
        let responseData = '';
        res.on('data', (chunk) => {
          responseData += chunk;
        });
        res.on('end', () => {
          let json = null;
          try {
            json = JSON.parse(responseData);
          } catch (e) {
            json = { raw: responseData };
          }
          resolve({ status: res.statusCode, data: json });
        });
      }
    );

    req.on('error', reject);
    if (serializedBody) req.write(serializedBody);
    req.end();
  });
}

test('SCR-021: Quality & Compliance Master Control & FSMS Integration Suite', async (t) => {
  const mongo = await MongoMemoryServer.create();
  await mongoose.connect(mongo.getUri('quality'));
  const organisationId = 'ORG-ZAMORIN';
  const raw = (model, doc) => model.collection.insertOne({ organisationId, ...doc });
  await raw(Cafe, { cafeId: 'ZC-0001', name: 'Test cafe', status: 'ACTIVE' });
  await raw(Vendor, { vendorId: 'VEN-1', name: 'Test Dairy', gstNumber: '' });
  await raw(GlobalInventoryItem, { itemId: 'ITEM-MILK', name: 'Milk', baseUnit: 'L', status: 'ACTIVE' });
  await raw(CafeInventoryConfig, { cafeId: 'ZC-0001', itemId: 'ITEM-MILK', currentQuantityBase: 10, availableQuantityBase: 10 });
  await raw(InventoryLot, {
    cafeId: 'ZC-0001', itemId: 'ITEM-MILK', lotId: 'LOT-MILK', supplierLot: 'SUP-77', vendorId: 'VEN-1',
    procurementReference: 'PO-1', quantityBase: 10, initialQuantity: 12, status: 'AVAILABLE',
    storageLocation: 'Main Store', receivedAt: new Date(), expiryDate: '2099-01-01',
  });

  const app = createApp({ allowedOrigins: ['*'], production: false });
  const server = http.createServer(app);

  await new Promise((resolve) => {
    server.listen(0, '127.0.0.1', resolve);
  });

  const port = server.address().port;

  t.after(async () => {
    await new Promise((resolve) => server.close(resolve));
    await mongoose.disconnect();
    await mongo.stop();
  });

  const primaryMasterUser = {
    userId: 'MU-PRIMARY-01',
    role: 'MASTER',
    isPrimaryMaster: true,
    organisationId: 'ORG-ZAMORIN',
    email: 'primary@zamorincafe.com',
    fullName: 'Primary Master',
    sessionVersion: 1,
    permissionsVersion: 1,
    assignedCafeIds: ['ZC-0001', 'ZC-0002'],
    accountStatus: 'ACTIVE',
  };

  const ownerUser = {
    userId: 'OU-OWNER-01',
    role: 'OWNER',
    organisationId: 'ORG-ZAMORIN',
    email: 'owner@zamorincafe.com',
    fullName: 'Owner User',
    sessionVersion: 1,
    permissionsVersion: 1,
    assignedCafeIds: ['ZC-0001', 'ZC-0002'],
    accountStatus: 'ACTIVE',
  };

  const staffUser = {
    userId: 'SU-STAFF-01',
    role: 'STAFF',
    organisationId: 'ORG-ZAMORIN',
    email: 'staff@zamorincafe.com',
    fullName: 'Staff User',
    sessionVersion: 1,
    permissionsVersion: 1,
    assignedCafeIds: ['ZC-0001'],
    accountStatus: 'ACTIVE',
  };

  const usersByToken = { token_owner: ownerUser, token_staff: staffUser };
  t.mock.method(authService, 'verifyAccessToken', async (token) => {
    const user = usersByToken[token] || primaryMasterUser;
    return {
      payload: { role: user.role, usv: 1, pv: 1 },
      session: { sessionId: `SS-${user.userId}`, roleSnapshot: user.role, sessionVersion: 0, mfaVerified: true },
      user,
    };
  });

  t.mock.method(RolePermission, 'findEffectiveRules', async ({ role, permissionCode }) => [
    {
      role,
      permissionCode,
      effect: 'ALLOW',
      scope: 'ORGANISATION',
      isCurrentlyEffective: () => true,
    },
  ]);

  const masterHeaders = {
    Authorization: 'Bearer token_master',
    'x-device-id': 'DEV-MASTER-01',
  };

  const ownerHeaders = {
    Authorization: 'Bearer token_owner',
    'x-device-id': 'DEV-OWNER-01',
  };

  const staffHeaders = {
    Authorization: 'Bearer token_staff',
    'x-device-id': 'DEV-STAFF-01',
  };

  await t.test('1. GET /api/v1/quality/overview returns headline KPIs for Master', async () => {
    const res = await makeRequest({
      port,
      method: 'GET',
      path: '/api/v1/quality/overview',
      headers: masterHeaders,
    });

    assert.equal(res.status, 200);
    assert.equal(res.data.success, true);
    assert.equal(res.data.data.kpis.checksDueToday, 3);
    assert.equal(res.data.data.kpis.openNcrs, 0);
    assert.equal(res.data.data.kpis.activeHoldsCount, 0);
    assert.ok(Array.isArray(res.data.data.actionCentreItems));
    assert.deepEqual(res.data.data.actionCentreItems, []);
    assert.equal(await QualityHold.countDocuments({}), 0, 'reading the page must not invent records');
  });

  await t.test('2. GET /api/v1/quality/overview is accessible to OWNER', async () => {
    const res = await makeRequest({
      port,
      method: 'GET',
      path: '/api/v1/quality/overview',
      headers: ownerHeaders,
    });

    assert.equal(res.status, 200);
    assert.equal(res.data.success, true);
  });

  await t.test('3. STAFF is strictly forbidden (403) from Quality endpoints', async () => {
    const res = await makeRequest({
      port,
      method: 'GET',
      path: '/api/v1/quality/overview',
      headers: staffHeaders,
    });

    assert.equal(res.status, 403);
    assert.equal(res.data.error.code, 'ROLE_NOT_ALLOWED');
  });

  await t.test('4. POST /api/v1/quality/checklists submits an inspection with evaluation', async () => {
    const res = await makeRequest({
      port,
      method: 'POST',
      path: '/api/v1/quality/checklists',
      headers: masterHeaders,
      body: {
        cafeId: 'ZC-0001',
        title: 'Opening Hygiene & Food Safety Readiness',
        frequency: 'DAILY',
        templateId: 'QC-TMPL-OPEN-01',
        templateVersion: 'v2.4',
        items: [
          { itemName: 'Uniforms clean & hair restraints worn', isPassed: true },
          { itemName: 'Handwash stations stocked', isPassed: true },
          { itemName: 'Chiller temperature measured at 3.2°C', isPassed: true },
        ],
        overallResult: 'PASSED',
        actionRequired: 'All opening checkpoints verified clear.',
      },
    });

    assert.equal(res.status, 201);
    assert.equal(res.data.success, true);
    assert.ok(res.data.data.checklist.checklistId.startsWith('QC-'));
    assert.equal(res.data.data.checklist.overallResult, 'PASSED');
  });

  await t.test('5. GET /api/v1/quality/templates returns standard versioned templates', async () => {
    const res = await makeRequest({
      port,
      method: 'GET',
      path: '/api/v1/quality/templates',
      headers: masterHeaders,
    });

    assert.equal(res.status, 200);
    assert.equal(res.data.success, true);
    assert.ok(res.data.data.templates.length >= 4);
    assert.ok(res.data.data.templates.some((t) => t.templateId === 'QC-TMPL-OPEN-01'));
  });

  await t.test('6. POST /api/v1/quality/temperatures records reading and flags excursion', async () => {
    const res = await makeRequest({
      port,
      method: 'POST',
      path: '/api/v1/quality/temperatures',
      headers: masterHeaders,
      body: {
        cafeId: 'ZC-0001',
        assetId: 'AST-CHILL-01',
        assetName: 'Main Chiller #1',
        location: 'Espresso Bar',
        readingCelsius: 7.5,
        expectedMinCelsius: 1.0,
        expectedMaxCelsius: 4.0,
        notes: 'Door left open during morning delivery replenishment.',
      },
    });

    assert.equal(res.status, 201);
    assert.equal(res.data.success, true);
    assert.equal(res.data.data.temperature.isExcursion, true);
    assert.equal(res.data.data.temperature.readingCelsius, 7.5);
  });

  await t.test('7. POST /api/v1/quality/holds places lot in quarantine and releases with disposition', async () => {
    const createRes = await makeRequest({
      port,
      method: 'POST',
      path: '/api/v1/quality/holds',
      headers: masterHeaders,
      body: {
        cafeId: 'ZC-0001',
        lotNumber: 'LOT-20260820-CREAM',
        itemName: 'Whipping Cream (12L)',
        quantityHeld: 12,
        unit: 'L',
        reason: 'TEMPERATURE_DEVIATION',
        description: 'Excursion detected on display fridge.',
      },
    });

    assert.equal(createRes.status, 201);
    assert.equal(createRes.data.success, true);
    const holdId = createRes.data.data.hold.holdId;
    assert.ok(holdId.startsWith('QHOLD-'));

    // Release hold
    const releaseRes = await makeRequest({
      port,
      method: 'POST',
      path: `/api/v1/quality/holds/${holdId}/release`,
      headers: masterHeaders,
      body: {
        disposition: 'RELEASE',
        dispositionNotes: 'Acidity test passed; cleared by quality manager.',
      },
    });

    assert.equal(releaseRes.status, 200);
    assert.equal(releaseRes.data.data.hold.status, 'RELEASED');
    assert.equal(releaseRes.data.data.hold.disposition, 'RELEASE');
  });

  await t.test('8. POST /api/v1/quality/ncrs creates Non-Conformance Report', async () => {
    const res = await makeRequest({
      port,
      method: 'POST',
      path: '/api/v1/quality/ncrs',
      headers: masterHeaders,
      body: {
        cafeId: 'ZC-0001',
        title: 'Supplier Packaging Damaged on Coffee Bean Delivery',
        source: 'RECEIVING_INSPECTION',
        severity: 'MAJOR',
        description: 'Two 5kg bags punctured during carrier handling.',
        immediateAction: 'Rejected damaged bags at dock and noted on GRN.',
      },
    });

    assert.equal(res.status, 201);
    assert.equal(res.data.success, true);
    assert.ok(res.data.data.ncr.ncrId.startsWith('NCR-'));
    assert.equal(res.data.data.ncr.severity, 'MAJOR');
  });

  await t.test('9. POST /api/v1/quality/capas creates CAPA and verifies effectiveness', async () => {
    const createRes = await makeRequest({
      port,
      method: 'POST',
      path: '/api/v1/quality/capas',
      headers: masterHeaders,
      body: {
        cafeId: 'ZC-0001',
        title: 'Carrier Inbound Packaging Reinforcement',
        rootCauseMethod: '5_WHY',
        rootCauseAnalysis: 'Carrier stacking boxes above limit; lack of edge protectors.',
        actionPlan: 'Enforce heavy-duty strapping and maximum 4-box stack height with logistics vendor.',
      },
    });

    assert.equal(createRes.status, 201);
    assert.equal(createRes.data.success, true);
    const capaId = createRes.data.data.capa.capaId;

    // Verify effectiveness to close
    const verifyRes = await makeRequest({
      port,
      method: 'POST',
      path: `/api/v1/quality/capas/${capaId}/verify`,
      headers: masterHeaders,
      body: {
        effectiveness: 'EFFECTIVE',
        notes: 'Three subsequent deliveries arrived in perfect condition.',
      },
    });

    assert.equal(verifyRes.status, 200);
    assert.equal(verifyRes.data.data.capa.status, 'CLOSED');
    assert.equal(verifyRes.data.data.capa.effectivenessStatus, 'EFFECTIVE');
  });

  await t.test('7b. a hold on a real batch takes it out of use, and disposing it lowers the stock', async () => {
    const post = (path, body) => makeRequest({ port, method: 'POST', path: `/api/v1/quality${path}`, headers: masterHeaders, body });
    const held = await post('/holds', { cafeId: 'ZC-0001', lotNumber: 'LOT-MILK', reason: 'CONTAMINATION_RISK', description: 'Smells sour' });
    assert.equal(held.status, 201);
    assert.equal(held.data.data.hold.itemName, 'Milk');
    assert.equal(held.data.data.hold.quantityHeld, 10);
    assert.equal((await InventoryLot.findOne({ lotId: 'LOT-MILK' }).lean()).status, 'QUARANTINE');

    const again = await post('/holds', { cafeId: 'ZC-0001', lotNumber: 'LOT-MILK', reason: 'OTHER' });
    assert.equal(again.status, 409);

    const { holdId } = held.data.data.hold;
    assert.equal((await post(`/holds/${holdId}/release`, { disposition: 'DISPOSE' })).status, 400, 'a reason is needed');
    assert.equal((await post(`/holds/${holdId}/release`, { disposition: 'DISPOSE', dispositionNotes: 'Sour' })).status, 200);
    assert.equal((await InventoryLot.findOne({ lotId: 'LOT-MILK' }).lean()).quantityBase, 0);
    assert.equal((await CafeInventoryConfig.findOne({ itemId: 'ITEM-MILK' }).lean()).currentQuantityBase, 0);
    assert.equal((await post(`/holds/${holdId}/release`, { disposition: 'RELEASE', dispositionNotes: 'x' })).status, 409);
  });

  await t.test('9b. a problem report cannot be closed while its corrective action is open', async () => {
    const post = (path, body) => makeRequest({ port, method: 'POST', path: `/api/v1/quality${path}`, headers: masterHeaders, body });
    const { ncrId } = (await post('/ncrs', { cafeId: 'ZC-0001', title: 'Leaking tap', severity: 'MEDIUM' })).data.data.ncr;
    const { capaId } = (await post('/capas', {
      cafeId: 'ZC-0001', ncrId, title: 'Replace tap', rootCauseAnalysis: 'Old washer', actionPlan: 'New tap',
    })).data.data.capa;
    assert.equal((await post(`/ncrs/${ncrId}/close`, { resolutionNotes: 'Done' })).data.error.code, 'CAPA_OPEN');
    assert.equal((await post(`/capas/${capaId}/action`, { actionTakenNotes: 'Fitted' })).data.data.capa.status, 'VERIFICATION');
    assert.equal((await post(`/capas/${capaId}/verify`, { effectiveness: 'NOT_EFFECTIVE' })).data.data.capa.status, 'REMEDIATION');
    await post(`/capas/${capaId}/action`, { actionTakenNotes: 'Fitted again' });
    assert.equal((await post(`/capas/${capaId}/verify`, { effectiveness: 'EFFECTIVE' })).data.data.capa.status, 'CLOSED');
    assert.equal((await post(`/ncrs/${ncrId}/close`, { resolutionNotes: 'Done' })).data.data.ncr.status, 'CLOSED');
  });

  await t.test('10. GET /api/v1/quality/traceability follows a real batch, and invents nothing for an unknown one', async () => {
    const trace = async (lot) => (await makeRequest({
      port, method: 'GET', path: `/api/v1/quality/traceability?lotNumber=${lot}`, headers: masterHeaders,
    })).data.data.trace;

    const found = await trace('SUP-77');
    assert.equal(found.backwardTrace.supplier, 'Test Dairy');
    assert.equal(found.backwardTrace.purchaseOrder, 'PO-1');
    assert.equal(found.forwardTrace.remainingQuantity, 0);
    assert.equal(found.lots.length, 1);
    assert.deepEqual(await trace('LOT-NOT-REAL'), { searchedLot: 'LOT-NOT-REAL', found: false });
  });

  await t.test('11. the compliance register holds only recorded licences and shows what is due', async () => {
    const get = async () => (await makeRequest({
      port, method: 'GET', path: '/api/v1/quality/compliance', headers: masterHeaders,
    })).data.data.compliance;
    assert.deepEqual(await get(), []);

    const inTenDays = new Date(Date.now() + 10 * 86400000).toISOString().slice(0, 10);
    const body = {
      cafeId: 'ZC-0001', licenceType: 'FSSAI_STATE_LICENCE', authority: 'FSSAI', referenceNumber: 'TEST-1',
      issueDate: '2026-01-01', expiryDate: inTenDays,
    };
    const post = () => makeRequest({ port, method: 'POST', path: '/api/v1/quality/licences', headers: masterHeaders, body });
    assert.equal((await post()).status, 201);
    assert.equal((await post()).status, 409);
    const [licence] = await get();
    assert.equal(licence.category, 'STATUTORY_LICENCE');
    assert.equal(licence.status, 'DUE_SOON');
  });

  await t.test('12. GET /api/v1/quality/integrity reports the reading that nobody acted on', async () => {
    const res = await makeRequest({ port, method: 'GET', path: '/api/v1/quality/integrity', headers: masterHeaders });
    assert.equal(res.status, 200);
    const status = Object.fromEntries(res.data.data.checks.map((row) => [row.rule, row.status]));
    assert.equal(status['FSSAI licence'], 'PASS');
    assert.equal(status.Temperatures, 'FAIL');
    assert.equal(res.data.data.allPassed, false);
    assert.ok(res.data.data.integrityScore < 100);
  });
});
