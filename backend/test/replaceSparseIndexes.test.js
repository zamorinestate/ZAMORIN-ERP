'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');
const { MongoMemoryServer } = require('mongodb-memory-server');
const { REPLACEMENTS, replaceSparseIndexes } = require('../src/config/replaceSparseIndexes');

test('old sparse unique indexes are swapped so several records without a value can be saved', async (t) => {
  const mongod = await MongoMemoryServer.create();
  t.after(async () => { await mongoose.disconnect(); await mongod.stop(); });
  for (const [name] of REPLACEMENTS) require(`../src/models/${name}`);
  await mongoose.connect(mongod.getUri(), { autoIndex: false, autoCreate: false });

  assert.deepEqual(await replaceSparseIndexes(), [], 'an empty database needs nothing');

  const wallet = mongoose.model('WalletLedger').collection;
  await wallet.createIndex({ organisationId: 1, idempotencyKey: 1 }, { unique: true, sparse: true, name: 'org_idempotency_idx' });
  const ledger = mongoose.model('PersonalLedger').collection;
  await ledger.createIndex({ organisationId: 1, idempotencyKey: 1 }, { unique: true, sparse: true, name: 'org_idempotency_key' });
  await ledger.createIndex({ organisationId: 1, externalReference: 1 }, { unique: true, sparse: true, name: 'org_external_reference_unique' });

  assert.equal((await replaceSparseIndexes()).length, 3);
  assert.deepEqual(await replaceSparseIndexes(), [], 'a second start changes nothing');

  await wallet.insertMany([{ organisationId: 'O', idempotencyKey: null }, { organisationId: 'O', idempotencyKey: null }]);
  await ledger.insertMany([1, 2].map(() => ({ organisationId: 'O', idempotencyKey: null, externalReference: null })));
  await wallet.insertOne({ organisationId: 'O', idempotencyKey: 'K1' });
  await assert.rejects(wallet.insertOne({ organisationId: 'O', idempotencyKey: 'K1' }), { code: 11000 });
});

test('every replacement index exists in its model and is partial', () => {
  for (const [name, , newName] of REPLACEMENTS) {
    const found = require(`../src/models/${name}`)[name].schema.indexes().find(([, options]) => options.name === newName);
    assert.ok(found?.[1].unique && found[1].partialFilterExpression, `${name} ${newName}`);
  }
});
