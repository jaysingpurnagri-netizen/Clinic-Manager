import fs from 'fs';
import os from 'os';
import path from 'path';
import { createRequire } from 'module';
import { fileURLToPath } from 'url';
import initSqlJs from 'sql.js';

const require = createRequire(import.meta.url);
const { applyOwnerPinReset, hasRequiredSqliteTables } = require('../server/clinicLanServer.cjs');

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
    } else if (/^\d{4,6}$/.test(arg) && !pin) {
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
  if (!/^\d{4,6}$/.test(pin)) {
    console.error('Usage: npm run reset-owner-pin -- <4-to-6-digit-NEW_PIN> [--db <path-to-clinic.db>]');
    console.error('Example: npm run reset-owner-pin -- 5678');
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

  const SQL = await initSqlJs({
    locateFile: (file) => path.join(PROJECT_ROOT, 'node_modules', 'sql.js', 'dist', file),
  });

  const originalBytes = fs.readFileSync(targetDbPath);
  const db = new SQL.Database(new Uint8Array(originalBytes));
  if (!hasRequiredSqliteTables(db)) {
    db.close();
    console.error(`Invalid Clinic Manager database file: ${targetDbPath}`);
    process.exit(1);
  }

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
    fs.writeFileSync(targetDbPath, Buffer.from(db.export()));
  };

  const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
  const backupPath = `${targetDbPath}.pre-pin-reset-${stamp}.bak`;
  fs.writeFileSync(backupPath, originalBytes);

  const patientCount = queryOne('SELECT COUNT(*) AS cnt FROM patients')?.cnt ?? 0;
  const rxCount = queryOne('SELECT COUNT(*) AS cnt FROM prescriptions')?.cnt ?? 0;
  const billCount = queryOne('SELECT COUNT(*) AS cnt FROM bills')?.cnt ?? 0;

  const result = applyOwnerPinReset(queryAll, queryOne, execSql, pin);
  db.close();

  if (!result.ok) {
    console.error(`Owner PIN reset failed: ${result.error}`);
    process.exit(1);
  }

  console.log('Owner PIN updated successfully without deleting any clinic data.');
  console.log(`Database : ${targetDbPath}`);
  console.log(`Backup   : ${backupPath}`);
  console.log(`Account  : ${result.ownerName} (${result.action})`);
  console.log(`Preserved: ${patientCount} patients, ${rxCount} prescriptions, ${billCount} bills`);
}

main().catch((err) => {
  console.error('Owner PIN reset error:', err?.message || err);
  process.exit(1);
});
