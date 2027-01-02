'use strict';

/**
 * One place for cash that leaves the till: voided cash bills, cash refunds,
 * advance refunds and expenses paid from the drawer. Each movement is written
 * to the Cash Book once, and taken off the open register's expected cash, so
 * the end-of-day count matches.
 */

const mongoose = require('mongoose');
const { CashTransaction } = require('../models/CashTransaction');
const { RegisterSession } = require('../models/RegisterSession');
const { SafeCustody } = require('../models/SafeCustody');
const { ApiError } = require('../utils/ApiError');
const { SequenceCounter } = require('../models/SequenceCounter');

function getCashBusinessDate(date = new Date()) {
  const { getIstBusinessDate } = require('./posOrderService');
  if (typeof getIstBusinessDate === 'function') return getIstBusinessDate(date);
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata' }).format(date);
}

/** Every cash entry takes its number from this one sequence. */
async function nextCashTransactionId(organisationId, businessDate, session = null) {
  const datePart = String(businessDate).replace(/-/g, '');
  return SequenceCounter.generateId({
    organisationId,
    sequenceKey: `CASH_TX_${datePart}`,
    prefix: `CT-${datePart}`,
    minimumDigits: 4,
    session,
  });
}

/** Cash actually taken for a bill, in paisa. Card and UPI parts are left out. */
function cashPaidOnBill(bill) {
  const tenders = Array.isArray(bill?.tenders) ? bill.tenders : [];
  if (tenders.length > 0) {
    return tenders
      .filter((t) => String(t.paymentMethod || t.method || '').toUpperCase() === 'CASH')
      .filter((t) => !t.status || String(t.status).toUpperCase() === 'COMPLETED')
      .reduce((sum, t) => sum + (Number(t.amountPaisa) || 0), 0);
  }
  return String(bill?.paymentMethod || '').toUpperCase() === 'CASH' ? Number(bill?.totalPaisa) || 0 : 0;
}

async function recordCashOut({
  organisationId,
  cafeId,
  amountPaisa,
  category,
  description,
  referenceType,
  referenceId,
  userId,
  registerEventType = 'CASH_OUT',
  registerSessionId = null,
  adjustRegister = true,
  session = null,
}) {
  const amount = Math.round(Number(amountPaisa) || 0);
  if (amount <= 0 || mongoose.connection.readyState !== 1) return null;
  const actor = userId || 'SYSTEM';
  const options = session ? { session } : {};

  const existing = await CashTransaction.findOne(
    { organisationId, referenceType, referenceId, category, direction: 'OUT', status: 'POSTED' },
    null,
    options
  );
  if (existing) return existing;

  const businessDate = getCashBusinessDate();
  const entry = new CashTransaction({
    cashTransactionId: await nextCashTransactionId(organisationId, businessDate, session),
    organisationId,
    cafeId,
    businessDate,
    transactionType: 'CASH_OUT',
    direction: 'OUT',
    category,
    amount: amount / 100,
    paymentMethod: 'CASH',
    status: 'POSTED',
    description,
    referenceType,
    referenceId,
    recordedBy: actor,
    createdBy: actor,
  });
  await entry.save(options);

  if (adjustRegister) {
    await changeOpenRegister({
      organisationId, cafeId, registerSessionId, options,
      deltaPaisa: -amount,
      event: { eventType: registerEventType, amountPaisa: amount, reason: description, actorId: actor, reference: referenceId },
    });
  }

  return entry;
}

async function changeOpenRegister({ organisationId, cafeId, registerSessionId, options, deltaPaisa, event }) {
  const filter = registerSessionId
    ? { organisationId, registerSessionId, status: 'OPEN' }
    : { organisationId, cafeId, status: 'OPEN' };
  const register = await RegisterSession.findOne(filter, null, options).sort({ openedAt: -1 });
  if (!register) return;
  register.expectedCashPaisa = Math.max(0, (register.expectedCashPaisa || 0) + deltaPaisa);
  register.cashEvents.push({ ...event, timestamp: new Date() });
  await register.save(options);
}

/**
 * One manual till movement from the Cash Book or the drawer screen: money put in
 * or taken out. Writes the Cash Book entry and moves the till's expected cash in
 * the same step.
 */
async function recordTillMovement({
  organisationId, register, direction, transactionType, category, amountPaisa, description, userId,
}) {
  const amount = Math.round(Number(amountPaisa) || 0);
  const isIn = direction === 'IN';
  const { executeTransactionWithRetry } = require('../utils/transactionHelper');

  return executeTransactionWithRetry(async (session) => {
    const options = session ? { session } : {};
    const delta = isIn ? amount : -amount;
    const businessDate = getCashBusinessDate();
    const cashTransactionId = await nextCashTransactionId(organisationId, businessDate, session);

    const updated = await RegisterSession.findOneAndUpdate(
      {
        organisationId,
        registerSessionId: register.registerSessionId,
        status: 'OPEN',
        ...(isIn ? {} : { expectedCashPaisa: { $gte: amount } }),
      },
      {
        $inc: { expectedCashPaisa: delta },
        $push: {
          cashEvents: {
            eventType: isIn ? 'CASH_IN' : 'CASH_OUT',
            amountPaisa: amount,
            reason: description || category,
            actorId: userId,
            reference: cashTransactionId,
            timestamp: new Date(),
          },
        },
      },
      { returnDocument: 'after', ...options }
    );
    if (!updated) {
      throw new ApiError(400, 'INSUFFICIENT_TILL_CASH', 'The till does not hold that much cash, or it was just closed.');
    }

    const entry = new CashTransaction({
      cashTransactionId,
      organisationId,
      cafeId: register.cafeId,
      businessDate,
      transactionType,
      direction: isIn ? 'IN' : 'OUT',
      category,
      amount: amount / 100,
      paymentMethod: 'CASH',
      status: 'POSTED',
      description,
      referenceType: 'REGISTER_SESSION',
      referenceId: register.registerSessionId,
      recordedBy: userId,
      createdBy: userId,
    });
    await entry.save(options);
    return { session: updated, cashTransaction: entry };
  });
}

/**
 * When a master reverses a till movement, the till (if it is still open) and the
 * safe go back to what they were. Other kinds of entry are left alone.
 */
async function undoTillMovement({ cashTransaction, userId, reason }) {
  if (cashTransaction.referenceType !== 'REGISTER_SESSION') return;
  const amountPaisa = Math.round(cashTransaction.amount * 100);
  const wasIn = cashTransaction.direction === 'IN';
  if (cashTransaction.category === 'SAFE_DROP') {
    const safe = await SafeCustody.findOneAndUpdate(
      {
        organisationId: cashTransaction.organisationId,
        cafeId: cashTransaction.cafeId,
        currentBalancePaisa: { $gte: amountPaisa },
      },
      { $inc: { currentBalancePaisa: -amountPaisa }, $set: { lastUpdated: new Date() } }
    );
    if (!safe) {
      throw new ApiError(409, 'SAFE_CASH_ALREADY_MOVED', 'This cash has already left the safe, so the drop cannot be reversed.');
    }
  }
  await changeOpenRegister({
    organisationId: cashTransaction.organisationId,
    cafeId: cashTransaction.cafeId,
    registerSessionId: cashTransaction.referenceId,
    options: {},
    deltaPaisa: wasIn ? -amountPaisa : amountPaisa,
    event: {
      eventType: wasIn ? 'CASH_OUT' : 'CASH_IN',
      amountPaisa,
      reason: `Reversed ${cashTransaction.cashTransactionId}: ${reason}`,
      actorId: userId,
      reference: cashTransaction.cashTransactionId,
    },
  });
}

/** Puts back a cash-out that should not stand, for example when an expense is rejected. */
async function reverseCashOut({ organisationId, category, referenceType, referenceId, userId, reason, adjustRegister = true }) {
  if (mongoose.connection.readyState !== 1) return null;
  const entry = await CashTransaction.findOne({
    organisationId, referenceType, referenceId, category, direction: 'OUT', status: 'POSTED',
  });
  if (!entry) return null;
  await entry.reverse({ userId: userId || 'SYSTEM', reason: reason || 'Reversed' });
  if (adjustRegister) {
    const amountPaisa = Math.round(entry.amount * 100);
    await changeOpenRegister({
      organisationId, cafeId: entry.cafeId, registerSessionId: null, options: {},
      deltaPaisa: amountPaisa,
      event: { eventType: 'CASH_IN', amountPaisa, reason: `Reversed: ${entry.description}`, actorId: userId || 'SYSTEM', reference: referenceId },
    });
  }
  return entry;
}

module.exports = {
  cashPaidOnBill,
  getCashBusinessDate,
  nextCashTransactionId,
  recordCashOut,
  recordTillMovement,
  reverseCashOut,
  undoTillMovement,
};
