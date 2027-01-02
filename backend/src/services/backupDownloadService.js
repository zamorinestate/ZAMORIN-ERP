'use strict';

/**
 * A full copy of the database as one file the Primary Master keeps.
 *
 * The file is gzip-compressed text. Line 1 describes the backup, every further
 * line is one record ({ c: collection, d: record }) in MongoDB Extended JSON so
 * dates, ids and uploaded files keep their exact type, and the last line holds
 * the totals and a SHA-256 of everything before it.
 *
 * Records are streamed one at a time, so memory use stays small.
 */

const crypto = require('crypto');
const readline = require('readline');
const zlib = require('zlib');
const { once } = require('events');
const mongoose = require('mongoose');

const { ApiError } = require('../utils/ApiError');
const auditService = require('./auditService');

const FORMAT = 'zamorin-backup';
const FORMAT_VERSION = 1;

// Short-lived sign-in material. Useless after a restore and unsafe to keep.
const SKIPPED_COLLECTIONS = new Set([
  'sessions',
  'operator_sessions',
  'password_reset_challenges',
  'attendance_qr_challenges',
  'guest_verification_challenges',
  'idempotency_records',
]);

const { EJSON } = mongoose.mongo.BSON;

async function listBackedUpCollections(db) {
  const all = await db.listCollections({}, { nameOnly: false }).toArray();
  return all
    .filter((c) => c.type !== 'view' && !c.name.startsWith('system.') && !SKIPPED_COLLECTIONS.has(c.name))
    .map((c) => c.name)
    .sort();
}

async function writeDatabaseCopy(db, output, { organisationId, actorUserId, createdAt = new Date() } = {}) {
  const hash = crypto.createHash('sha256');
  const gzip = zlib.createGzip();
  const failed = new Promise((_, reject) => {
    gzip.once('error', reject);
    output.once('error', reject);
    output.once('close', () => {
      if (!output.writableFinished) reject(new Error('The download was interrupted.'));
    });
  });
  failed.catch(() => {});
  gzip.pipe(output);

  const write = async (line) => {
    const text = `${line}\n`;
    hash.update(text);
    if (!gzip.write(text)) await Promise.race([once(gzip, 'drain'), failed]);
  };

  const counts = {};
  let total = 0;
  const finished = once(output, 'finish');
  finished.catch(() => {});

  const names = await listBackedUpCollections(db);
  await write(JSON.stringify({
    format: FORMAT, version: FORMAT_VERSION, organisationId, createdAt: createdAt.toISOString(), createdBy: actorUserId, collections: names,
  }));
  for (const name of names) {
    counts[name] = 0;
    const cursor = db.collection(name).find({}, { promoteValues: false, batchSize: 200 });
    try {
      for await (const doc of cursor) {
        await write(`{"c":${JSON.stringify(name)},"d":${EJSON.stringify(doc, { relaxed: false })}}`);
        counts[name] += 1;
        total += 1;
      }
    } finally {
      await cursor.close();
    }
  }
  const sha256 = hash.digest('hex');
  gzip.end(`${JSON.stringify({ end: true, total, counts, sha256 })}\n`);
  await Promise.race([finished, failed]);
  return { total, counts, sha256 };
}

/**
 * Reads a backup file and checks it is complete and unchanged.
 * `onDocument(collection, document)` is called for each record when given.
 */
async function readDatabaseCopy(input, { onDocument = null } = {}) {
  const gunzip = zlib.createGunzip();
  const damaged = (why) => new ApiError(400, 'BACKUP_FILE_DAMAGED', `This backup file is not usable: ${why}`);
  let failure = null;
  input.once('error', (e) => { failure = e; gunzip.destroy(); });
  gunzip.once('error', (e) => { failure = e; });
  const lines = readline.createInterface({ input: input.pipe(gunzip), crlfDelay: Infinity });

  const hash = crypto.createHash('sha256');
  const counts = {};
  let total = 0;
  let manifest = null;
  let summary = null;
  try {
    for await (const line of lines) {
      if (summary) throw damaged('there is extra data after the end.');
      let row;
      try { row = JSON.parse(line); } catch { throw damaged('it is cut short or changed.'); }
      if (!manifest) {
        if (row.format !== FORMAT || row.version !== FORMAT_VERSION) throw damaged('it is not a Zamorin backup.');
        manifest = row;
      } else if (row.end === true) {
        summary = row;
        continue;
      } else {
        counts[row.c] = (counts[row.c] || 0) + 1;
        total += 1;
        if (onDocument) await onDocument(row.c, EJSON.deserialize(row.d, { relaxed: false }));
      }
      hash.update(`${line}\n`);
    }
  } catch (error) {
    if (error instanceof ApiError) throw error;
    failure = failure || error;
  }
  if (failure) throw damaged('it is cut short or is not a backup file.');
  if (!summary) throw damaged('it is cut short.');
  if (summary.total !== total || summary.sha256 !== hash.digest('hex')) throw damaged('its contents were changed.');
  return { manifest, total, counts };
}

/** Puts a checked backup into an EMPTY database. Never writes over existing records. */
async function restoreDatabaseCopy(openInput, db) {
  const checked = await readDatabaseCopy(openInput());
  for (const name of Object.keys(checked.counts)) {
    if (await db.collection(name).findOne({}, { projection: { _id: 1 } })) {
      throw new ApiError(409, 'RESTORE_TARGET_NOT_EMPTY', `The database already has records in "${name}". Restore only into a new, empty database.`);
    }
  }
  let batchName = null;
  let batch = [];
  const flush = async () => {
    if (batch.length) await db.collection(batchName).insertMany(batch, { ordered: true });
    batch = [];
  };
  await readDatabaseCopy(openInput(), {
    onDocument: async (name, doc) => {
      if (name !== batchName || batch.length >= 200) { await flush(); batchName = name; }
      batch.push(doc);
    },
  });
  await flush();
  return checked;
}

async function downloadBackup({ actor = {}, output }) {
  if (!actor.isPrimaryMaster) {
    throw new ApiError(403, 'INSUFFICIENT_PERMISSIONS', 'Only the Primary Master can download a backup.');
  }
  if (mongoose.connection.readyState !== 1) {
    throw new ApiError(503, 'DATABASE_OFFLINE', 'The database is not reachable. Try again in a minute.');
  }
  const audit = (action, result, metadata) => auditService.recordAuditEvent({
    organisationId: actor.organisationId,
    cafeId: 'ENTERPRISE',
    actorUserId: actor.userId,
    actorRole: actor.role || 'MASTER',
    module: 'BACKUP_RECOVERY',
    action,
    entityType: 'DATABASE',
    entityId: 'FULL_COPY',
    result,
    metadata,
  });
  // Recorded before any data leaves, so a download can never go unrecorded.
  await audit('DOWNLOAD_BACKUP_STARTED', 'SUCCESS', {});
  const result = await writeDatabaseCopy(mongoose.connection.db, output, {
    organisationId: actor.organisationId, actorUserId: actor.userId,
  });
  await audit('DOWNLOAD_BACKUP', 'SUCCESS', { total: result.total, sha256: result.sha256 }).catch(() => {});
  return result;
}

module.exports = { downloadBackup, writeDatabaseCopy, readDatabaseCopy, restoreDatabaseCopy, SKIPPED_COLLECTIONS };
