import fs from 'fs';
import os from 'os';
import path from 'path';
import { createRequire } from 'module';
import { fileURLToPath } from 'url';
import initSqlJs from 'sql.js';

const require = createRequire(import.meta.url);
const {
  atomicWriteFileSync,
  checkSqliteIntegrity,
  clearPinLockout,
  createEncryptedBackupBuffer,
  decryptDbBuffer,
  encryptDbBuffer,
  hashPin,
  hasRequiredSqliteTables,
  loadOrCreateKeystore,
  recordSecurityAudit,
  runClinicMigrations,
  validateNewPin,
  verifyPin,
} = require('../server/clinicSecurityDb.cjs');

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PROJECT_ROOT = path.resolve(__dirname, '..');

function parseArgs(argv) {
  let pin = '';
  let dbPath = '';
  for (let i = 0; i < argv.length; i += 1) {
    const arg = String(argv[i] || '').trim();
    if (arg === '--pin' && argv[i + 1]) {
      pin = String(argv[i + 1]).trim();
      i += 1;
    } else if (arg.startsWith('--pin=')) {
      pin = arg.slice('--pin='.length).trim();
    } else if (arg === '--db' && argv[i + 1]) {
      dbPath = String(argv[i + 1]).trim();
      i += 1;
    } else if (arg.startsWith('--db=')) {
      dbPath = arg.slice('--db='.length).trim();
    } else if (/^\d{4,8}$/.test(arg) && !pin) {
      pin = arg;
    }
  }
  return { pin, dbPath };
}

function resolveCandidateDbPaths(explicitPath) {
  if (explicitPath) {
    return [path.resolve(explicitPath)];
  }
  const candidates = [
    path.join(PROJECT_ROOT, 'data', 'clinic.db'),
  ];
  if (process.platform === 'win32') {
    if (process.env.ProgramData) {
      candidates.push(path.join(process.env.ProgramData, 'ClinicManager', 'clinic.db'));
    }
    if (process.env.LOCALAPPDATA) {
      candidates.push(path.join(process.env.LOCALAPPDATA, 'ClinicManager', 'clinic.db'));
    }
    candidates.push('C:\\ClinicManager\\clinic.db');
    if (process.env.APPDATA) {
      candidates.push(path.join(process.env.APPDATA, 'Clinic Manager', 'ClinicManager', 'clinic.db'));
      candidates.push(path.join(process.env.APPDATA, 'clinic-manager', 'ClinicManager', 'clinic.db'));
    }
  } else {
    candidates.push(path.join(os.homedir(), '.config', 'Clinic Manager', 'ClinicManager', 'clinic.db'));
    candidates.push(path.join(os.homedir(), '.config', 'clinic-manager', 'ClinicManager', 'clinic.db'));
  }
  return candidates;
}

async function main() {
  const { pin, dbPath: explicitDbPath } = parseArgs(process.argv.slice(2));
  const pinCheck = validateNewPin(pin);
  if (!pinCheck.ok) {
    console.error('Usage: npm run reset-owner-pin -- <6-to-8-digit-NEW_PIN> [--db <path-to-clinic.db>]');
    console.error('Rule : Must be 6 to 8 non-trivial digits (cannot be sequential, repeating, or 123456).');
    console.error('Example: npm run reset-owner-pin -- 492817');
    process.exit(1);
  }

  const candidates = resolveCandidateDbPaths(explicitDbPath);
  const targetDbPath = candidates.find((p) => fs.existsSync(p));
  if (!targetDbPath) {
    console.error('Could not find clinic.db at any standard location:');
    for (const c of candidates) {
      console.error(`  - ${c}`);
    }
    console.error('Pass the database path explicitly with --db "<full-path-to-clinic.db>".');
    process.exit(1);
  }

  const dataDir = path.dirname(targetDbPath);
  let keystore;
  try {
    keystore = loadOrCreateKeystore(dataDir, null);
  } catch (err) {
    if (String(err?.message || '').includes('ELECTRON_KEYSTORE_REQUIRES_DESKTOP_RUNTIME')) {
      console.error('This clinic database is encrypted with Windows DPAPI via the Desktop app.');
      console.error(`Run: "Clinic Manager.exe" --reset-owner-pin=${pinCheck.pin}`);
      process.exit(1);
    }
    throw err;
  }

  const SQL = await initSqlJs({
    locateFile: (file) => path.join(PROJECT_ROOT, 'node_modules', 'sql.js', 'dist', file),
  });

  const originalBytes = fs.readFileSync(targetDbPath);
  const { sqliteBytes } = decryptDbBuffer(originalBytes, keystore.dek);
  const db = new SQL.Database(new Uint8Array(sqliteBytes));
  if (!hasRequiredSqliteTables(db) || !checkSqliteIntegrity(db)) {
    db.close();
    console.error(`Invalid or corrupted Clinic Manager database file: ${targetDbPath}`);
    process.exit(1);
  }

  runClinicMigrations(db);

  const queryAll = (sql, params = []) => {
    const stmt = db.prepare(sql);
    stmt.bind(params);
    const rows = [];
    while (stmt.step()) {
      rows.push(stmt.getAsObject());
    }
    stmt.free();
    return rows;
  };
  const queryOne = (sql, params = []) => {
    const rows = queryAll(sql, params);
    return rows.length > 0 ? rows[0] : null;
  };
  const execSql = (sql, params = []) => {
    db.run(sql, params);
  };

  const nonOwners = queryAll("SELECT id, pin FROM staff WHERE role != 'OWNER'");
  if (nonOwners.some((row) => verifyPin(pinCheck.pin, row.pin))) {
    db.close();
    console.error('Owner PIN reset failed: DUPLICATE_PIN (choose a PIN not used by another staff role).');
    process.exit(1);
  }

  const backupDir = path.join(dataDir, 'backups');
  fs.mkdirSync(backupDir, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
  const backupPath = path.join(backupDir, `pre-pin-reset-${stamp}.clinicbak`);
  atomicWriteFileSync(backupPath, createEncryptedBackupBuffer(sqliteBytes, keystore.dek));

  const patientCount = queryOne('SELECT COUNT(*) AS cnt FROM patients')?.cnt ?? 0;
  const rxCount = queryOne('SELECT COUNT(*) AS cnt FROM prescriptions')?.cnt ?? 0;
  const billCount = queryOne('SELECT COUNT(*) AS cnt FROM bills')?.cnt ?? 0;

  const hashed = hashPin(pinCheck.pin);
  const owner = queryOne("SELECT id, name FROM staff WHERE role = 'OWNER' ORDER BY id ASC LIMIT 1");
  let action = 'updated';
  let ownerName = owner?.name || 'Clinic Owner';
  if (owner) {
    execSql(
      "UPDATE staff SET pin = ?, pin_algo = 'scrypt_v2', must_change_pin = 0, failed_attempts = 0, locked_until = 0, updated_at = ? WHERE id = ?",
      [hashed, new Date().toISOString(), owner.id]
    );
  } else {
    action = 'inserted';
    execSql(
      "INSERT INTO staff (name, role, pin, pin_algo, must_change_pin, updated_at) VALUES ('Clinic Owner', 'OWNER', ?, 'scrypt_v2', 0, ?)",
      [hashed, new Date().toISOString()]
    );
  }

  clearPinLockout(execSql, ['global', 'ipc']);
  execSql('DELETE FROM pin_lockouts');
  recordSecurityAudit(execSql, 'OWNER_PIN_RESET_VIA_CLI', {
    actorStaffId: owner?.id || null,
    actorRole: 'CLI',
    clientIp: 'local-cli',
    detail: { action },
  });

  const updatedPlain = Buffer.from(db.export());
  atomicWriteFileSync(targetDbPath, encryptDbBuffer(updatedPlain, keystore.dek));
  db.close();

  console.log('Owner PIN updated successfully without deleting any clinic data.');
  console.log(`Database : ${targetDbPath}`);
  console.log(`Backup   : ${backupPath}`);
  console.log(`Account  : ${ownerName} (${action})`);
  console.log(`Preserved: ${patientCount} patients, ${rxCount} prescriptions, ${billCount} bills`);
}

main().catch((err) => {
  console.error('Owner PIN reset error:', err?.message || err);
  process.exit(1);
});
