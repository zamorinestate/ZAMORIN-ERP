'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');
const { MongoMemoryServer } = require('mongodb-memory-server');
const payments = require('../src/services/paymentRequestService');
const { CloudmersiveScanner } = require('../src/services/scanners/CloudmersiveScanner');
const { PassbookService } = require('../src/services/passbookService');
const { PassbookTransaction } = require('../src/models/PassbookTransaction');
const { buildTaxInvoiceFromBill, missingForEInvoice } = require('../src/utils/billTaxInvoice');
const { generateEInvoicePayload } = require('../src/services/gstTaxService');

const ORG = 'ZAMORIN';
const CAFE = 'ZC-0001';
const auth = { organisationId: ORG, userId: 'MST-0001', role: 'MASTER' };

/** Answers outside calls from a list of [pattern, status, body]; anything else fails the test. */
function stubFetch(t, answers) {
  const real = globalThis.fetch;
  const calls = [];
  t.after(() => { globalThis.fetch = real; });
  globalThis.fetch = async (url, options = {}) => {
    const call = `${options.method || 'GET'} ${url}`;
    calls.push({ call, options });
    const answer = answers.find(([pattern]) => pattern.test(call));
    assert.ok(answer, `unexpected outside call: ${call}`);
    return new Response(JSON.stringify(answer[2]), { status: answer[1] });
  };
  return calls;
}

test('a file is clean only when the hosted scanner says so', async (t) => {
  const scanner = new CloudmersiveScanner({ apiKey: 'test' });
  const answer = [/virus\/scan\/file/, 200, { CleanResult: true }];
  const calls = stubFetch(t, [answer]);
  const scan = async () => (await scanner.scanObject({ buffer: Buffer.from('x'), filename: 'Anu passport.pdf' })).status;

  assert.equal(await scan(), 'CLEAN');
  assert.equal(calls[0].options.body.get('inputFile').name, 'upload.pdf');
  answer[2] = { CleanResult: false, FoundViruses: [{ VirusName: 'Eicar' }] };
  assert.equal(await scan(), 'INFECTED');
  answer[2] = {};
  assert.equal(await scan(), 'SCAN_ERROR');
  answer[1] = 401;
  assert.equal(await scan(), 'UNAVAILABLE');
  assert.equal((await new CloudmersiveScanner({ apiKey: '' }).scanObject({ buffer: Buffer.from('x') })).status, 'UNAVAILABLE');
});

test('an e-invoice names the buyer, the state of the café, and other charges', () => {
  const bill = {
    billId: 'BILL-1',
    invoiceNumber: 'P/26/1',
    businessDate: '2026-12-30',
    cafeId: CAFE,
    gstRegistrationNumber: '32AAAAA0000A1Z5',
    b2bCustomerGstin: '29ABCDE1234F1Z5',
    b2bCustomerLegalName: 'Bengaluru Traders',
    totalPaisa: 28600,
    lineItems: [{
      itemNameSnapshot: 'Filter Coffee', quantity: 2, unitPricePaisa: 10000, taxRatePercent: 18,
      cgstPaisa: 1800, sgstPaisa: 1800, lineSubtotalPaisa: 20000, lineTotalPaisa: 23600,
    }],
  };
  const cafe = { name: 'Beach', address: { street: 'Beach Road', city: 'Kozhikode', state: 'Kerala', pinCode: '673032' } };
  assert.deepEqual(missingForEInvoice(buildTaxInvoiceFromBill(bill, cafe)), [
    "the customer's address", "the customer's city", "the customer's PIN code",
  ]);

  Object.assign(bill, { b2bCustomerAddress: 'MG Road', b2bCustomerCity: 'Bengaluru', b2bCustomerPin: '560001' });
  const invoice = buildTaxInvoiceFromBill(bill, cafe);
  assert.deepEqual(missingForEInvoice(invoice), []);
  const payload = generateEInvoicePayload({ taxInvoice: invoice });
  assert.equal(payload.BuyerDtls.Gstin, '29ABCDE1234F1Z5');
  assert.equal(payload.BuyerDtls.Stcd, '29');
  assert.equal(payload.BuyerDtls.Pos, '32');
  assert.equal(payload.BuyerDtls.Loc, 'Bengaluru');
  assert.equal(payload.ValDtls.OthChrg, 50);
  assert.equal(payload.ValDtls.RndOffAmt, 0);
  assert.equal(payload.ValDtls.TotInvVal, 286);
});

test('with a database', async (t) => {
  const mongod = await MongoMemoryServer.create();
  t.after(async () => { await mongoose.disconnect(); await mongod.stop(); });
  await mongoose.connect(mongod.getUri());

  await t.test('an online payment settles one bill of the same amount, once', async (t) => {
    const keys = ['RAZORPAY_KEY_ID', 'RAZORPAY_KEY_SECRET'];
    const before = keys.map((key) => process.env[key]);
    t.after(() => keys.forEach((key, i) => {
      if (before[i] === undefined) delete process.env[key];
      else process.env[key] = before[i];
    }));
    keys.forEach((key) => { process.env[key] = 'test'; });

    const link = { id: 'plink_1', short_url: 'https://rzp.io/i/x', status: 'created', amount_paid: 0 };
    stubFetch(t, [
      [/POST .*\/payments\/qr_codes$/, 400, { error: { description: 'not enabled' } }],
      [/POST .*\/payment_links$/, 200, link],
      [/GET .*\/payment_links\/plink_1$/, 200, link],
    ]);

    const request = await payments.createPaymentRequest({
      organisationId: ORG, cafeId: CAFE, amountPaisa: 25000, preferUpi: true, userId: 'STF-0001',
    });
    assert.equal(request.kind, 'LINK');
    const claim = (amountPaisa, billId, claimKey) => payments.claimForBill({
      organisationId: ORG, cafeId: CAFE, billId, claimKey, tender: { paymentRequestId: request._id, amountPaisa },
    });

    assert.equal((await payments.refresh(request)).status, 'WAITING');
    await assert.rejects(claim(25000, 'B1', 'K1'), { code: 'PAYMENT_NOT_CONFIRMED' });

    Object.assign(link, { status: 'paid', amount_paid: 25000, payments: [{ payment_id: 'pay_1', method: 'upi' }] });
    assert.equal((await payments.refresh(request)).status, 'PAID');
    assert.equal((await payments.listUnused({ organisationId: ORG, cafeId: CAFE })).length, 1);
    await assert.rejects(claim(99900, 'B1', 'K1'), { code: 'PAYMENT_AMOUNT_DIFFERS' });
    assert.equal((await claim(25000, 'B1', 'K1')).paymentId, 'pay_1');
    await claim(25000, 'B1', 'K1');
    await assert.rejects(claim(25000, 'B2', 'K2'), { code: 'PAYMENT_ALREADY_USED' });
    assert.equal((await payments.listUnused({ organisationId: ORG, cafeId: CAFE })).length, 0);
  });

  await t.test('a bank statement is matched to the book and never counted twice', async () => {
    const account = await PassbookService.createAccount({ accountName: 'Main', accountNumber: '123456', openingBalance: 1000 }, auth);
    const { accountId } = account;
    await PassbookService.postTransaction({
      accountId, direction: 'CREDIT', amount: 500, postingDate: '2026-12-02', narration: 'Card settlement',
    }, auth);
    const rows = [
      { date: '2026-12-01', narration: 'Rent', reference: 'R1', debit: 300, credit: 0, balance: 700 },
      { date: '2026-12-03', narration: 'Settlement', reference: 'R2', debit: 0, credit: 500, balance: 1200 },
    ];
    const load = (lines) => PassbookService.commitStatementImport({
      accountId, fileName: 'dec.csv', rows: lines, openingBalance: 1000, closingBalance: lines.at(-1).balance,
    }, auth);

    const first = await load(rows);
    assert.equal(first.matchedRowCount, 1);
    assert.equal(first.unmatchedRowCount, 1);
    await assert.rejects(load(rows), { code: 'STATEMENT_ALREADY_IMPORTED' });

    const later = { date: '2026-12-04', narration: 'Fee', reference: 'R3', debit: 10, credit: 0, balance: 1190 };
    const second = await load([...rows, later]);
    assert.equal(second.rowCount, 1);
    assert.equal(second.skippedRowCount, 2);

    const rent = first.rows.find((row) => row.narration === 'Rent');
    await PassbookService.addStatementRowToBook(first.importSessionId, rent.rowId, {}, auth);
    await assert.rejects(PassbookService.addStatementRowToBook(first.importSessionId, rent.rowId, {}, auth), { code: 'ROW_NOT_OPEN' });
    assert.equal(await PassbookTransaction.countDocuments({ accountId, direction: 'DEBIT', amountPaisa: 30000 }), 1);
  });
});
