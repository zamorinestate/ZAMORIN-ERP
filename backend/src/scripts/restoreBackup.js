'use strict';

/**
 * Checks a downloaded backup file, or puts it into a new, empty database.
 *
 *   node src/scripts/restoreBackup.js <file>                     check only
 *   RESTORE_MONGODB_URI=... node src/scripts/restoreBackup.js <file> --restore
 *
 * It uses its own RESTORE_MONGODB_URI, never the live MONGODB_URI, and refuses
 * a database that already holds records.
 */

const fs = require('fs');
const mongoose = require('mongoose');
const { readDatabaseCopy, restoreDatabaseCopy } = require('../services/backupDownloadService');

async function main() {
  const [file, flag] = process.argv.slice(2);
  if (!file) throw new Error('Give the path of the backup file.');
  const open = () => fs.createReadStream(file);
  if (flag !== '--restore') {
    const { manifest, total } = await readDatabaseCopy(open());
    console.log(`Backup of ${manifest.createdAt} is complete: ${total} records.`);
    return;
  }
  if (!process.env.RESTORE_MONGODB_URI) throw new Error('Set RESTORE_MONGODB_URI to the new, empty database.');
  const connection = await mongoose.createConnection(process.env.RESTORE_MONGODB_URI).asPromise();
  try {
    const { manifest, total } = await restoreDatabaseCopy(open, connection.db);
    console.log(`Restored ${total} records from the backup of ${manifest.createdAt}.`);
  } finally {
    await connection.close();
  }
}

main().catch((error) => { console.error(error.message); process.exitCode = 1; });
