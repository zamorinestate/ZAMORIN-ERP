'use strict';

/** Converts kitchen quantities (18 g, 200 ml, 2 pcs) into the unit an item is stocked in. */
const UNITS = {
  MG: ['MASS', 0.001], G: ['MASS', 1], GM: ['MASS', 1], GMS: ['MASS', 1], GRAM: ['MASS', 1], GRAMS: ['MASS', 1],
  KG: ['MASS', 1000], KGS: ['MASS', 1000], KILOGRAM: ['MASS', 1000], KILOGRAMS: ['MASS', 1000],
  ML: ['VOLUME', 1], MILLILITRE: ['VOLUME', 1], MILLILITER: ['VOLUME', 1],
  L: ['VOLUME', 1000], LTR: ['VOLUME', 1000], LITRE: ['VOLUME', 1000], LITER: ['VOLUME', 1000],
  LITRES: ['VOLUME', 1000], LITERS: ['VOLUME', 1000],
  DOZEN: ['COUNT', 12],
};
const COUNT_WORDS = new Set(['UNIT', 'UNITS', 'PC', 'PCS', 'PIECE', 'PIECES', 'NOS', 'NO', 'EACH', 'EA', 'PORTION', 'PORTIONS']);

function describe(unit) {
  const key = String(unit || 'UNIT').trim().toUpperCase().replace(/\./g, '');
  if (UNITS[key]) return UNITS[key];
  return COUNT_WORDS.has(key) ? ['COUNT', 1] : [key, 1];
}

/** True when a quantity in `from` can be expressed in `to` (grams and kilograms, but not grams and litres). */
function unitsMatch(from, to) {
  return describe(from)[0] === describe(to)[0];
}

/** Quantity expressed in `to`. Units that cannot be converted are left as they are. */
function convertQuantity(quantity, from, to) {
  const [fromKind, fromFactor] = describe(from);
  const [toKind, toFactor] = describe(to);
  const value = Number(quantity) || 0;
  return fromKind === toKind ? (value * fromFactor) / toFactor : value;
}

module.exports = { convertQuantity, unitsMatch };
