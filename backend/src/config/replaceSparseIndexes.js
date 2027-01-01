'use strict';

/**
 * Older databases hold unique "sparse" indexes that treat an empty value as a
 * real one, so a second record without that value was refused. Each is replaced
 * by a partial index of the same fields. The new index is built before the old
 * one is removed, so duplicates stay blocked throughout. Safe to run every start.
 */
const REPLACEMENTS = [
  ['Bill', 'org_invoice_number_unique', 'org_invoice_number_unique_v2'],
  ['Bill', 'org_cafe_sale_attempt_unique', 'org_cafe_sale_attempt_unique_v2'],
  ['WalletLedger', 'org_idempotency_idx', 'org_idempotency_idx_v2'],
  ['ChannelOrder', 'organisationId_1_cafeId_1_idempotencyKey_1', 'org_cafe_idempotency_v2'],
  ['AdvanceShippingNotice', 'org_vendor_vendorRef_unique', 'org_vendor_vendorRef_unique_v2'],
  ['PersonalLedger', 'org_idempotency_key', 'org_idempotency_key_v2'],
  ['PersonalLedger', 'org_external_reference_unique', 'org_external_reference_unique_v2'],
];

async function replaceSparseIndexes({ logger = console } = {}) {
  const replaced = [];
  for (const [modelName, oldName, newName] of REPLACEMENTS) {
    try {
      const model = require(`../models/${modelName}`)[modelName];
      const existing = await model.collection.indexes().catch((error) => {
        if (error?.codeName === 'NamespaceNotFound') return [];
        throw error;
      });
      if (!existing.some((index) => index.name === oldName)) continue;
      if (!existing.some((index) => index.name === newName)) {
        const [fields, options] = model.schema.indexes().find(([, o]) => o.name === newName);
        const { background: _background, ...indexOptions } = options;
        await model.collection.createIndex(fields, indexOptions);
      }
      await model.collection.dropIndex(oldName);
      replaced.push(oldName);
    } catch (error) {
      logger.error(`Index ${oldName} on ${modelName} could not be replaced: ${error.message}`);
    }
  }
  return replaced;
}

module.exports = { REPLACEMENTS, replaceSparseIndexes };
