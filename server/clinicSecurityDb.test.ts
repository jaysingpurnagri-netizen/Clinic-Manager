import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import crypto from 'node:crypto';
import { createRequire } from 'node:module';
import express from 'express';
import { WebSocket } from 'ws';

const require = createRequire(import.meta.url);
const initSqlJs = require('sql.js');

const sec = require('./clinicSecurityDb.cjs');
const biz = require('./clinicBusinessLogic.cjs');
const lan = require('./clinicLanServer.cjs');

let cachedSQL: any = null;
async function getSqlEngine() {
  if (!cachedSQL) {
    const wasmPath = path.resolve(process.cwd(), 'node_modules/sql.js/dist/sql-wasm.wasm');
    const wasmBinary = fs.readFileSync(wasmPath);
    cachedSQL = await initSqlJs({ wasmBinary });
  }
  return cachedSQL;
}

function makeTempDir(t: test.TestContext, prefix = 'clinic-test-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // ignore cleanup failures
    }
  });
  return dir;
}

function createMemAdapter(SQL: any, dir: string, dbName = 'clinic.db', encrypted = true) {
  let db = new SQL.Database();
  const keystore = encrypted ? sec.loadOrCreateKeystore(dir) : null;
  const dbPath = path.join(dir, dbName);
  const backupDir = path.join(dir, 'backups');

  const adapter = sec.createDatabaseAdapter({
    getDb: () => db,
    setDb: (next: any) => {
      db = next;
    },
    getDbPath: () => dbPath,
    getDek: () => (keystore ? keystore.dek : null),
    getBackupDir: () => backupDir,
  });

  sec.runClinicMigrations(db);
  adapter.persist();

  return {
    getDb: () => db,
    keystore,
    dbPath,
    backupDir,
    adapter,
  };
}

test('PIN hashing (scrypt$v2), legacy verification, and strong PIN rules', () => {
  const hash = sec.hashPin('592841');
  assert.ok(hash.startsWith('scrypt$v2$'));
  assert.equal(sec.verifyPin('592841', hash), true);
  assert.equal(sec.verifyPin('111111', hash), false);

  // Legacy sha256$ verification
  const salt = 'abcd1234';
  const legacyDigest = crypto.createHash('sha256').update(`${salt}:1234`).digest('hex');
  assert.equal(sec.verifyPin('1234', `sha256$${salt}$${legacyDigest}`), true);
  assert.equal(sec.isLegacyDefaultHash(`sha256$${salt}$${legacyDigest}`), true);

  assert.deepEqual(sec.validateNewPin('1234'), { ok: false, error: 'PIN_TOO_WEAK' });
  assert.deepEqual(sec.validateNewPin('123456'), { ok: false, error: 'PIN_TOO_TRIVIAL' });
  assert.deepEqual(sec.validateNewPin('654321'), { ok: false, error: 'PIN_TOO_TRIVIAL' });
  assert.deepEqual(sec.validateNewPin('888888'), { ok: false, error: 'PIN_TOO_TRIVIAL' });
  assert.deepEqual(sec.validateNewPin('492817'), { ok: true, pin: '492817' });
});

test('runClinicMigrations upgrades legacy plaintext DB non-destructively and flags default PINs', async (t) => {
  const SQL = await getSqlEngine();
  const dir = makeTempDir(t, 'clinic-mig-');
  const legacyDb = new SQL.Database();

  // Simulate pre-hardening database with plaintext PIN & legacy default PIN + orphan duplicate bills
  legacyDb.run(`
    CREATE TABLE clinic_config (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      clinic_name_en TEXT NOT NULL,
      clinic_name_mr TEXT NOT NULL,
      doctor_name_en TEXT NOT NULL,
      doctor_name_mr TEXT NOT NULL,
      phone TEXT DEFAULT '',
      address TEXT DEFAULT '',
      consult_fee REAL DEFAULT 300,
      avg_consult_mins INTEGER DEFAULT 10,
      logo_data_url TEXT DEFAULT '',
      is_setup_complete INTEGER DEFAULT 1
    );
    CREATE TABLE staff (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      role TEXT NOT NULL,
      pin TEXT NOT NULL UNIQUE,
      created_at TEXT DEFAULT CURRENT_TIMESTAMP
    );
    CREATE TABLE patients (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      mobile TEXT NOT NULL UNIQUE,
      full_name TEXT NOT NULL,
      age INTEGER DEFAULT 0,
      gender TEXT DEFAULT 'Male',
      allergies TEXT DEFAULT ''
    );
    CREATE TABLE queue_tokens (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      patient_id INTEGER NOT NULL,
      token_number INTEGER NOT NULL,
      visit_date TEXT NOT NULL,
      complaint TEXT DEFAULT '',
      status TEXT DEFAULT 'COMPLETED'
    );
    CREATE TABLE prescriptions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      queue_id INTEGER,
      patient_id INTEGER NOT NULL,
      visit_date TEXT NOT NULL,
      diagnosis TEXT DEFAULT '',
      medicines_json TEXT DEFAULT '[]',
      medicine_charges REAL DEFAULT 0
    );
    CREATE TABLE medicines (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      batch_no TEXT NOT NULL,
      expiry_date TEXT NOT NULL,
      stock_qty INTEGER DEFAULT 0,
      min_stock INTEGER DEFAULT 15,
      mrp REAL DEFAULT 0,
      supplier TEXT DEFAULT ''
    );
    CREATE TABLE bills (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      queue_id INTEGER,
      prescription_id INTEGER,
      patient_id INTEGER NOT NULL,
      bill_date TEXT NOT NULL,
      consult_fee REAL DEFAULT 300,
      medicine_charges REAL DEFAULT 0,
      discount REAL DEFAULT 0,
      total_amount REAL DEFAULT 300,
      payment_mode TEXT DEFAULT 'Cash'
    );
  `);

  legacyDb.run(`INSERT INTO clinic_config (id, clinic_name_en, clinic_name_mr, doctor_name_en, doctor_name_mr, is_setup_complete) VALUES (1, 'Legacy Care', 'लेगसी केअर', 'Dr. Legacy', 'डॉ. लेगसी', 1)`);
  legacyDb.run(`INSERT INTO staff (name, role, pin) VALUES ('Legacy Owner', 'OWNER', '1234')`);
  legacyDb.run(`INSERT INTO staff (name, role, pin) VALUES ('Strong Doctor', 'DOCTOR', '592841')`);
  legacyDb.run(`INSERT INTO patients (id, mobile, full_name) VALUES (1, '9876543210', 'Existing Patient')`);
  legacyDb.run(`INSERT INTO queue_tokens (id, patient_id, token_number, visit_date, status) VALUES (1, 1, 1, '2026-12-01', 'BILLED')`);
  legacyDb.run(`INSERT INTO prescriptions (id, queue_id, patient_id, visit_date, diagnosis) VALUES (1, 1, 1, '2026-12-01', 'Viral Fever')`);
  legacyDb.run(`INSERT INTO bills (id, queue_id, prescription_id, patient_id, bill_date, total_amount) VALUES (1, 1, 1, 1, '2026-12-01', 300)`);
  legacyDb.run(`INSERT INTO bills (id, queue_id, prescription_id, patient_id, bill_date, total_amount) VALUES (2, 1, 1, 1, '2026-12-01', 300)`);

  sec.runClinicMigrations(legacyDb);

  // Patient, prescription & config preserved intact
  const ptStmt = legacyDb.prepare('SELECT full_name FROM patients WHERE id = 1');
  assert.equal(ptStmt.step(), true);
  assert.equal(ptStmt.getAsObject().full_name, 'Existing Patient');
  ptStmt.free();

  // Plaintext PINs upgraded to scrypt$v2; default PIN flagged must_change_pin=1; strong PIN keeps 0
  const stStmt = legacyDb.prepare('SELECT name, pin, pin_algo, must_change_pin FROM staff ORDER BY id ASC');
  const staffRows: any[] = [];
  while (stStmt.step()) staffRows.push(stStmt.getAsObject());
  stStmt.free();
  assert.equal(staffRows.length, 2);
  assert.ok(String(staffRows[0].pin).startsWith('scrypt$v2$'));
  assert.equal(staffRows[0].must_change_pin, 1);
  assert.equal(sec.verifyPin('1234', staffRows[0].pin), true);
  assert.equal(staffRows[1].must_change_pin, 0);
  assert.equal(sec.verifyPin('592841', staffRows[1].pin), true);

  // Duplicate bill flagged voided non-destructively and warning recorded
  const bStmt = legacyDb.prepare('SELECT id, voided_at, void_reason FROM bills ORDER BY id ASC');
  const billRows: any[] = [];
  while (bStmt.step()) billRows.push(bStmt.getAsObject());
  bStmt.free();
  assert.equal(billRows.length, 2);
  assert.equal(billRows[0].voided_at, '');
  assert.ok(String(billRows[1].voided_at).length > 0);
  assert.equal(billRows[1].void_reason, 'LEGACY_DUPLICATE_PRESERVED_ON_MIGRATION');

  // Lock already-billed prescription
  const rxStmt = legacyDb.prepare('SELECT is_locked FROM prescriptions WHERE id = 1');
  assert.equal(rxStmt.step(), true);
  assert.equal(rxStmt.getAsObject().is_locked, 1);
  rxStmt.free();

  // DB writes cleanly to encrypted CMDB1 on disk and re-opens
  const ks = sec.loadOrCreateKeystore(dir);
  const encBytes = sec.encryptDbBuffer(Buffer.from(legacyDb.export()), ks.dek);
  assert.equal(sec.isEncryptedDbBuffer(encBytes), true);
  assert.equal(sec.isPlainSqliteBuffer(encBytes), false);
  const decrypted = sec.decryptDbBuffer(encBytes, ks.dek);
  assert.equal(sec.isPlainSqliteBuffer(decrypted.sqliteBytes), true);
  legacyDb.close();
});

test('encrypted backup (.clinicbak) enforces passphrase, checksum verification, and pre-restore rollback', async (t) => {
  const SQL = await getSqlEngine();
  const dir = makeTempDir(t, 'clinic-bak-');
  const ctx = createMemAdapter(SQL, dir, 'clinic.db', true);

  ctx.adapter.execSql(`INSERT INTO patients (mobile, full_name, age) VALUES ('9876500001', 'Before Restore Patient', 40)`);
  const encryptedBackup = ctx.adapter.exportEncryptedBackupBytes('ClinicPass#2026');
  assert.equal(sec.isEncryptedBackupBuffer(encryptedBackup), true);

  // Missing or wrong passphrase must fail
  assert.throws(() => sec.decodeBackupBuffer(encryptedBackup, ctx.keystore!.dek, ''), /BACKUP_PASSPHRASE_REQUIRED/);
  assert.throws(() => sec.decodeBackupBuffer(encryptedBackup, ctx.keystore!.dek, 'WrongPass'), /INVALID_BACKUP_PASSPHRASE/);

  // Tampered payload fails integrity / auth tag check
  const tampered = Buffer.from(encryptedBackup);
  tampered[tampered.length - 4] ^= 0xff;
  assert.throws(() => sec.decodeBackupBuffer(tampered, ctx.keystore!.dek, 'ClinicPass#2026'));

  // Add second patient on live DB, then restore snapshot & verify rollback snapshot created
  ctx.adapter.execSql(`INSERT INTO patients (mobile, full_name, age) VALUES ('9876500002', 'New Unbacked Patient', 29)`);
  const result = ctx.adapter.restoreFromBuffer(SQL, encryptedBackup, 'ClinicPass#2026');
  assert.equal(result.ok, true);
  assert.ok(result.rollbackPath && fs.existsSync(result.rollbackPath));

  const restoredPatient = ctx.adapter.queryOne(`SELECT full_name FROM patients WHERE mobile = '9876500001'`);
  const droppedPatient = ctx.adapter.queryOne(`SELECT full_name FROM patients WHERE mobile = '9876500002'`);
  assert.equal(restoredPatient?.full_name, 'Before Restore Patient');
  assert.equal(droppedPatient, null);

  // Reject corrupt/invalid database upload cleanly without crashing live DB
  assert.throws(() => ctx.adapter.restoreFromBuffer(SQL, Buffer.from('NOT_A_VALID_SQLITE_OR_BAK'), ''));
  assert.equal(ctx.adapter.queryOne(`SELECT COUNT(*) AS cnt FROM patients`)?.cnt, 1);
});

test('saveConsultationTx enforces FEFO stock deduction, prevents double-deduction on edit, handles pack unit MRP, and locks after billing', async (t) => {
  const SQL = await getSqlEngine();
  const dir = makeTempDir(t, 'clinic-biz-');
  const ctx = createMemAdapter(SQL, dir);

  ctx.adapter.execSql(
    `INSERT INTO clinic_config (id, clinic_name_en, clinic_name_mr, doctor_name_en, doctor_name_mr, consult_fee, is_setup_complete)
     VALUES (1, 'Test Clinic', 'टेस्ट क्लिनिक', 'Dr. Test', 'डॉ. टेस्ट', 300, 1)`
  );

  // Add expired batch, near-expiry batch (2 tabs, Rs 100 per 10-tab strip = Rs 10/tab), and later-expiry batch (10 tabs, Rs 120 per 10-tab strip = Rs 12/tab)
  ctx.adapter.execSql(
    `INSERT INTO medicines (id, name, batch_no, expiry_date, stock_qty, mrp, units_per_pack) VALUES
     (1, 'Paracetamol 650mg', 'EXP-01', '2020-01-01', 50, 30, 10),
     (2, 'Paracetamol 650mg', 'FEFO-EARLY', '2028-01-01', 2, 100, 10),
     (3, 'Paracetamol 650mg', 'FEFO-LATE', '2029-01-01', 10, 120, 10),
     (4, 'Old Expired Cough', 'EXP-ONLY', '2021-05-01', 20, 90, 1)`
  );

  const { token, patient } = biz.registerTokenTx(ctx.adapter, {
    mobile: '9876543210',
    full_name: 'Asha Kulkarni',
    age: 30,
    gender: 'Female',
    complaint: 'Fever',
  });

  // Save initial consultation consuming 4 tablets of Paracetamol (2 from FEFO-EARLY @10 + 2 from FEFO-LATE @12 = 44)
  // plus 1 external medicine marked dispense_from_clinic: false (Rs 0, zero stock impact)
  const firstSave = biz.saveConsultationTx(ctx.adapter, {
    queue_id: token.id,
    patient_id: patient.id,
    diagnosis: 'Viral Fever',
    medicines: [
      { medicine_name: 'Paracetamol 650mg', dosage: '1-0-1', timing: 'after_food', duration_days: 2, qty: 4, dispense_from_clinic: true },
      { medicine_name: 'External Syrup', dosage: '1-0-1', timing: 'after_food', duration_days: 3, qty: 1, dispense_from_clinic: false },
    ],
  });
  assert.equal(firstSave.medicineCharges, 44);
  assert.equal(ctx.adapter.queryOne('SELECT stock_qty FROM medicines WHERE id = 1')?.stock_qty, 50); // expired untouched
  assert.equal(ctx.adapter.queryOne('SELECT stock_qty FROM medicines WHERE id = 2')?.stock_qty, 0);
  assert.equal(ctx.adapter.queryOne('SELECT stock_qty FROM medicines WHERE id = 3')?.stock_qty, 8);

  // Edit completed prescription to 5 tablets -> must restore 4 first, then deduct 5 (NO double-deduction of 4+5=9!)
  // Cost: 2 * 10 + 3 * 12 = 56
  const editedSave = biz.saveConsultationTx(ctx.adapter, {
    queue_id: token.id,
    patient_id: patient.id,
    diagnosis: 'Viral Fever Updated',
    medicines: [
      { medicine_name: 'Paracetamol 650mg', dosage: '1-0-1', timing: 'after_food', duration_days: 3, qty: 5, dispense_from_clinic: true },
    ],
  });
  assert.equal(editedSave.medicineCharges, 56);
  assert.equal(ctx.adapter.queryOne('SELECT stock_qty FROM medicines WHERE id = 2')?.stock_qty, 0);
  assert.equal(ctx.adapter.queryOne('SELECT stock_qty FROM medicines WHERE id = 3')?.stock_qty, 7);

  // Overselling must fail atomically and preserve stock at 0 & 7
  assert.throws(
    () =>
      biz.saveConsultationTx(ctx.adapter, {
        queue_id: token.id,
        patient_id: patient.id,
        medicines: [{ medicine_name: 'Paracetamol 650mg', qty: 99, dispense_from_clinic: true }],
      }),
    (err: any) => err?.code === 'INSUFFICIENT_STOCK'
  );
  assert.equal(ctx.adapter.queryOne('SELECT stock_qty FROM medicines WHERE id = 3')?.stock_qty, 7);

  // Expired-only stock rejected with EXPIRED_BATCH
  assert.throws(
    () =>
      biz.saveConsultationTx(ctx.adapter, {
        queue_id: token.id,
        patient_id: patient.id,
        medicines: [{ medicine_name: 'Old Expired Cough', qty: 1, dispense_from_clinic: true }],
      }),
    (err: any) => err?.code === 'EXPIRED_BATCH'
  );

  // Invalid discount (> subtotal) rejected
  assert.throws(
    () => biz.createBillTx(ctx.adapter, { queue_id: token.id, patient_id: patient.id, discount: 999 }),
    (err: any) => err?.code === 'INVALID_DISCOUNT'
  );

  // Valid bill uses authoritative prescription medicineCharges (56) + consult_fee (300) - discount (20) = 336
  const { bill } = biz.createBillTx(ctx.adapter, {
    queue_id: token.id,
    patient_id: patient.id,
    consult_fee: 300,
    discount: 20,
    payment_mode: 'UPI / Card',
  });
  assert.equal(bill.total_amount, 336);
  assert.equal(bill.medicine_charges, 56);

  // Duplicate active bill for same queue_id rejected with 409 DUPLICATE_BILL
  assert.throws(
    () => biz.createBillTx(ctx.adapter, { queue_id: token.id, patient_id: patient.id }),
    (err: any) => err?.code === 'DUPLICATE_BILL' && err?.status === 409
  );

  // Prescription locked after billing
  assert.throws(
    () =>
      biz.saveConsultationTx(ctx.adapter, {
        queue_id: token.id,
        patient_id: patient.id,
        diagnosis: 'Tamper attempt',
        medicines: [],
      }),
    (err: any) => err?.code === 'PRESCRIPTION_LOCKED_AFTER_BILLING' && err?.status === 409
  );

  // Owner voiding bill preserves historical record with void_reason and unlocks queue/prescription
  const voided = biz.voidBillTx(ctx.adapter, bill.id, 'Entered wrong payment mode');
  assert.ok(voided.voided_at);
  assert.equal(voided.void_reason, 'Entered wrong payment mode');
  assert.equal(ctx.adapter.queryOne('SELECT status FROM queue_tokens WHERE id = ?', [token.id])?.status, 'COMPLETED');
  assert.equal(ctx.adapter.queryOne('SELECT is_locked FROM prescriptions WHERE queue_id = ?', [token.id])?.is_locked, 0);
});

test('sanitizeQueueForPublic strips all patient PHI fields', () => {
  const projected = lan.sanitizeQueueForPublic({
    date: '2026-12-07',
    avgConsultMins: 10,
    completedCount: 1,
    skippedCount: 0,
    nowServing: { id: 10, token_number: 5, visit_date: '2026-12-07', status: 'SERVING', full_name: 'Secret Name', mobile: '9999999999', complaint: 'Chest pain', allergies: 'Sulfa' },
    waitingList: [{ id: 11, token_number: 6, visit_date: '2026-12-07', status: 'WAITING', full_name: 'Hidden Two', mobile: '8888888888', complaint: 'Fever' }],
    entries: [{ id: 10, token_number: 5, visit_date: '2026-12-07', status: 'SERVING', full_name: 'Secret Name', mobile: '9999999999' }],
  });

  const serialized = JSON.stringify(projected);
  assert.equal(serialized.includes('Secret Name'), false);
  assert.equal(serialized.includes('Hidden Two'), false);
  assert.equal(serialized.includes('9999999999'), false);
  assert.equal(serialized.includes('Chest pain'), false);
  assert.equal(serialized.includes('Sulfa'), false);
  assert.equal(projected.nowServing.token_number, 5);
  assert.equal(projected.waitingList[0].token_number, 6);
});

test('HTTP + WebSocket integration: First-run enrollment, RBAC, pairing/revocation, token-only WS, and Demo/Prod isolation', async (t) => {
  const SQL = await getSqlEngine();
  const dir = makeTempDir(t, 'clinic-http-');

  let activeMode: 'production' | 'demo' = 'production';
  const prodCtx = createMemAdapter(SQL, dir, 'clinic.db', true);
  const demoCtx = createMemAdapter(SQL, dir, 'clinic-demo.db', true);
  sec.seedDemoDatabase(demoCtx.getDb(), demoCtx.adapter.execSql);
  demoCtx.adapter.persist();

  const currentCtx = () => (activeMode === 'demo' ? demoCtx : prodCtx);

  const app = express();
  const httpServer = http.createServer(app);
  const sockets = new Set<WebSocket>();

  t.after(async () => {
    for (const s of sockets) {
      try {
        s.terminate();
      } catch {
        // ignore
      }
    }
    await new Promise<void>((resolve) => {
      httpServer.closeAllConnections?.();
      httpServer.close(() => resolve());
    });
  });

  lan.attachClinicSyncServer(
    app,
    httpServer,
    {
      queryAll: (sql: string, params?: any[]) => currentCtx().adapter.queryAll(sql, params),
      queryOne: (sql: string, params?: any[]) => currentCtx().adapter.queryOne(sql, params),
      execSql: (sql: string, params?: any[]) => currentCtx().adapter.execSql(sql, params),
      runInTransaction: (fn: () => any) => currentCtx().adapter.runInTransaction(fn),
      exportDbBytes: () => Buffer.from(currentCtx().getDb().export()),
      exportEncryptedBackupBytes: (pass?: string) => currentCtx().adapter.exportEncryptedBackupBytes(pass),
      restoreFromBuffer: (buf: Buffer, pass?: string) => currentCtx().adapter.restoreFromBuffer(SQL, buf, pass),
      replaceDbBytes: () => {},
      getDataInfo: () => ({ mode: activeMode, dbPath: currentCtx().dbPath }),
      port: 0,
      isElectron: false,
    },
    {
      sessionSecret: prodCtx.keystore!.sessionSecret,
      isProduction: false,
      getAppMode: () => activeMode,
      switchAppMode: async (nextMode: 'production' | 'demo') => {
        activeMode = nextMode;
        return { ok: true, mode: activeMode };
      },
    }
  );

  await new Promise<void>((resolve) => httpServer.listen(0, '127.0.0.1', () => resolve()));
  const addr = httpServer.address() as any;
  const baseUrl = `http://127.0.0.1:${addr.port}`;
  const wsUrl = `ws://127.0.0.1:${addr.port}/ws`;

  // 1. Fresh Production bootstrap: isFirstRun=true, zero staff, zero patients
  const boot1 = await fetch(`${baseUrl}/api/public/bootstrap`).then((r) => r.json());
  assert.equal(boot1.ok, true);
  assert.equal(boot1.mode, 'production');
  assert.equal(boot1.isFirstRun, true);
  assert.equal(boot1.queueState.entries.length, 0);
  assert.ok(boot1.tvToken);

  // Unauthenticated staff endpoints rejected with 401
  const unauthStaffRes = await fetch(`${baseUrl}/api/queue/full`);
  assert.equal(unauthStaffRes.status, 401);

  // 2. Weak default PIN setup rejected
  const weakSetup = await fetch(`${baseUrl}/api/auth/setup`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      clinic_name_en: 'Care Polyclinic',
      doctor_name_en: 'Dr. Joshi',
      owner_pin: '1234',
    }),
  });
  assert.equal(weakSetup.status, 400);

  // 3. Valid Owner enrollment succeeds and returns authenticated Owner session
  const setupRes = await fetch(`${baseUrl}/api/auth/setup`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      clinic_name_en: 'Care Polyclinic',
      doctor_name_en: 'Dr. Joshi',
      owner_name: 'Dr. Joshi',
      owner_pin: '592841',
    }),
  }).then((r) => r.json());
  assert.equal(setupRes.clinic_name_en, 'Care Polyclinic');
  assert.equal(setupRes.user.role, 'OWNER');
  assert.ok(setupRes.token);

  const ownerAuth = { Authorization: `Bearer ${setupRes.token}`, 'Content-Type': 'application/json' };

  // Create Receptionist with strong PIN, login as Receptionist, verify RBAC blocks Owner-only routes with 403
  const createStaffRes = await fetch(`${baseUrl}/api/staff`, {
    method: 'POST',
    headers: ownerAuth,
    body: JSON.stringify({ name: 'Reception One', role: 'RECEPTION', pin: '739184' }),
  });
  assert.equal(createStaffRes.status, 200);

  const recLogin = await fetch(`${baseUrl}/api/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ pin: '739184' }),
  }).then((r) => r.json());
  assert.equal(recLogin.ok, true);
  assert.equal(recLogin.user.role, 'RECEPTION');

  const recAnalytics = await fetch(`${baseUrl}/api/analytics`, {
    headers: { Authorization: `Bearer ${recLogin.token}` },
  });
  assert.equal(recAnalytics.status, 403);

  // 4. Device pairing code generation -> redemption -> revocation closes active WS & blocks session
  const pairCreate = await fetch(`${baseUrl}/api/pairing/create`, {
    method: 'POST',
    headers: ownerAuth,
    body: JSON.stringify({ label: 'Front Desk Tablet', deviceType: 'PC' }),
  }).then((r) => r.json());
  assert.equal(pairCreate.ok, true);
  assert.ok(pairCreate.code);

  const redeemed = await fetch(`${baseUrl}/api/pairing/redeem`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ code: pairCreate.code }),
  }).then((r) => r.json());
  assert.equal(redeemed.ok, true);
  assert.ok(redeemed.deviceId);

  // Connect unauthenticated WS and expect rejection for invalid token
  await new Promise<void>((resolve) => {
    const badWs = new WebSocket(wsUrl);
    sockets.add(badWs);
    badWs.on('open', () => {
      badWs.send(JSON.stringify({ type: 'hello', deviceType: 'PC', token: 'forged.token' }));
    });
    badWs.on('close', (code) => {
      assert.equal(code, 4401);
      resolve();
    });
  });

  // Connect Public TV WebSocket with tvToken -> issue token with patient PHI -> verify WS only pushes token_number (NO PHI!)
  const tvMessages: any[] = [];
  const tvWs = new WebSocket(wsUrl);
  sockets.add(tvWs);
  await new Promise<void>((resolve, reject) => {
    tvWs.on('open', () => {
      tvWs.send(JSON.stringify({ type: 'hello', deviceType: 'TV', tvToken: boot1.tvToken }));
    });
    tvWs.on('message', (data) => {
      const parsed = JSON.parse(String(data));
      tvMessages.push(parsed);
      if (parsed.type === 'queue:updated' && parsed.payload?.entries?.length === 0) {
        resolve();
      }
    });
    tvWs.on('error', reject);
  });

  // Issue token as Receptionist
  await fetch(`${baseUrl}/api/queue/issue`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${recLogin.token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      mobile: '9822001122',
      full_name: 'Private Patient X',
      age: 45,
      gender: 'Male',
      complaint: 'Migraine',
    }),
  }).then((r) => r.json());

  await new Promise((r) => setTimeout(r, 80));
  const tvRawAll = JSON.stringify(tvMessages);
  assert.equal(tvRawAll.includes('Private Patient X'), false);
  assert.equal(tvRawAll.includes('9822001122'), false);
  assert.equal(tvRawAll.includes('Migraine'), false);
  assert.ok(tvMessages.some((m) => m.type === 'queue:updated' && m.payload?.waitingList?.[0]?.token_number === 1));

  // Public bootstrap confirms zero PHI leak
  const bootAfterIssue = await fetch(`${baseUrl}/api/public/bootstrap`).then((r) => r.json());
  const bootRaw = JSON.stringify(bootAfterIssue);
  assert.equal(bootRaw.includes('Private Patient X'), false);
  assert.equal(bootRaw.includes('9822001122'), false);
  assert.equal(bootAfterIssue.queueState.waitingList[0].token_number, 1);

  // Revoke paired device
  const revokeRes = await fetch(`${baseUrl}/api/pairing/devices/${redeemed.deviceId}`, {
    method: 'DELETE',
    headers: ownerAuth,
  }).then((r) => r.json());
  assert.equal(revokeRes.ok, true);

  // 5. Switch Production -> Demo mode and back; verify data remains completely isolated
  const toDemo = await fetch(`${baseUrl}/api/mode`, {
    method: 'POST',
    headers: ownerAuth,
    body: JSON.stringify({ mode: 'demo' }),
  }).then((r) => r.json());
  assert.equal(toDemo.ok, true);
  assert.equal(toDemo.mode, 'demo');

  const demoBoot = await fetch(`${baseUrl}/api/public/bootstrap`).then((r) => r.json());
  assert.equal(demoBoot.mode, 'demo');
  assert.ok(demoBoot.config.clinic_name_en.includes('Demo'));

  const toProd = await fetch(`${baseUrl}/api/mode`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ mode: 'production' }),
  }).then((r) => r.json());
  assert.equal(toProd.ok, true);
  assert.equal(toProd.mode, 'production');

  const prodCheck = await fetch(`${baseUrl}/api/public/bootstrap`).then((r) => r.json());
  assert.equal(prodCheck.config.clinic_name_en, 'Care Polyclinic');

  // 6. Owner PIN recovery resets Owner PIN while keeping Production patients intact
  const resetOut = lan.applyOwnerPinReset(
    (s: string, p?: any[]) => prodCtx.adapter.queryAll(s, p),
    (s: string, p?: any[]) => prodCtx.adapter.queryOne(s, p),
    (s: string, p?: any[]) => prodCtx.adapter.execSql(s, p),
    '948271'
  );
  assert.equal(resetOut.ok, true);
  assert.equal(prodCtx.adapter.queryOne('SELECT COUNT(*) AS cnt FROM patients')?.cnt, 1);

  const loginAfterReset = await fetch(`${baseUrl}/api/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ pin: '948271' }),
  }).then((r) => r.json());
  assert.equal(loginAfterReset.ok, true);
  assert.equal(loginAfterReset.user.role, 'OWNER');

  // 7. Persistent DB lockout on repeated wrong PINs
  for (let i = 0; i < 5; i += 1) {
    await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ pin: '112233' }),
    });
  }
  const lockedAttempt = await fetch(`${baseUrl}/api/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ pin: '948271' }),
  });
  assert.equal(lockedAttempt.status, 429);
});

test('loadOrCreateKeystore creates portable v2 keystore and auto-upgrades legacy v1 keystore', (t) => {
  const dir = makeTempDir(t, 'clinic-ks-');
  const first = sec.loadOrCreateKeystore(dir);
  assert.equal(first.mode, 'node_keystore_portable');
  const ksJson = JSON.parse(fs.readFileSync(first.keystorePath, 'utf8'));
  assert.equal(ksJson.v, 2);
  assert.ok(ksJson.wrapSecret);

  const reloaded = sec.loadOrCreateKeystore(dir);
  assert.equal(Buffer.compare(first.dek, reloaded.dek), 0);
  assert.equal(first.sessionSecret, reloaded.sessionSecret);

  // Simulate legacy v1 hostname-bound keystore created on the same host
  const legacyDir = makeTempDir(t, 'clinic-ks-v1-');
  const legacyDek = crypto.randomBytes(32);
  const legacySession = crypto.randomBytes(32);
  const saltHex = crypto.randomBytes(16).toString('hex');
  const hostSeed = `clinic-node:${os.hostname()}:${os.homedir()}:${process.platform}`;
  const hostWk = crypto.scryptSync(hostSeed, Buffer.from(saltHex, 'hex'), 32, { N: 16384, r: 8, p: 1 });
  const wrap = (buf: Buffer) => {
    const iv = crypto.randomBytes(12);
    const c = crypto.createCipheriv('aes-256-gcm', hostWk, iv);
    const ct = Buffer.concat([c.update(buf), c.final()]);
    return { iv: iv.toString('hex'), tag: c.getAuthTag().toString('hex'), ct: ct.toString('hex') };
  };
  fs.writeFileSync(
    path.join(legacyDir, 'clinic.keystore.json'),
    JSON.stringify({
      v: 1,
      mode: 'node_keystore',
      nodeSalt: saltHex,
      nodeWrapped: wrap(legacyDek),
      sessionWrapped: wrap(legacySession),
    }),
    'utf8'
  );

  const upgraded = sec.loadOrCreateKeystore(legacyDir);
  assert.equal(upgraded.mode, 'node_keystore_portable');
  assert.equal(Buffer.compare(upgraded.dek, legacyDek), 0);
  assert.equal(upgraded.sessionSecret, legacySession.toString('hex'));

  const upgradedJson = JSON.parse(fs.readFileSync(path.join(legacyDir, 'clinic.keystore.json'), 'utf8'));
  assert.equal(upgradedJson.v, 2);
  assert.ok(upgradedJson.wrapSecret);

  // Unreadable v1 keystore with no encrypted DB recovers cleanly
  const orphanDir = makeTempDir(t, 'clinic-ks-orphan-');
  fs.writeFileSync(
    path.join(orphanDir, 'clinic.keystore.json'),
    JSON.stringify({
      v: 1,
      mode: 'node_keystore',
      nodeSalt: saltHex,
      nodeWrapped: { iv: '00'.repeat(12), tag: '00'.repeat(16), ct: '00'.repeat(32) },
    }),
    'utf8'
  );
  const recovered = sec.loadOrCreateKeystore(orphanDir);
  assert.equal(recovered.mode, 'node_keystore_portable');
  assert.equal(recovered.dek.length, 32);
});

test('electron/main.js and server.ts only import defined helpers from server modules', () => {
  const biz = require('./clinicBusinessLogic.cjs');
  const tls = require('./clinicTls.cjs');
  const modules: Record<string, Record<string, any>> = {
    'clinicLanServer.cjs': lan,
    'clinicSecurityDb.cjs': sec,
    'clinicBusinessLogic.cjs': biz,
    'clinicTls.cjs': tls,
  };

  for (const fileRel of ['electron/main.js', 'server.ts']) {
    const src = fs.readFileSync(path.resolve(process.cwd(), fileRel), 'utf8');
    const regex = /const\s*\{([^}]+)\}\s*=\s*require\(['"](?:\.\.\/|\.\/)server\/([^'"]+)['"]\)/g;
    let match: RegExpExecArray | null;
    let count = 0;
    while ((match = regex.exec(src)) !== null) {
      count += 1;
      const modName = match[2];
      const mod = modules[modName];
      assert.ok(mod, `Expected module map for ${modName}`);
      const names = match[1]
        .split(',')
        .map((part) => part.trim().split(':')[0].trim())
        .filter(Boolean);
      for (const name of names) {
        assert.notEqual(mod[name], undefined, `${fileRel} imports undefined "${name}" from ${modName}`);
      }
    }
    assert.ok(count > 0, `Expected require imports in ${fileRel}`);
  }
});

test('Auth session persistence (HttpOnly cookie), must_change_pin gating, CSRF guard, and hosted-preview login', async (t) => {
  const SQL = await getSqlEngine();
  const dir = makeTempDir(t, 'clinic-auth-sess-');
  const ctx = createMemAdapter(SQL, dir, 'clinic.db', true);

  const app = express();
  const httpServer = http.createServer(app);
  t.after(async () => {
    await new Promise<void>((resolve) => {
      httpServer.closeAllConnections?.();
      httpServer.close(() => resolve());
    });
  });

  lan.attachClinicSyncServer(
    app,
    httpServer,
    {
      queryAll: (sql: string, params?: any[]) => ctx.adapter.queryAll(sql, params),
      queryOne: (sql: string, params?: any[]) => ctx.adapter.queryOne(sql, params),
      execSql: (sql: string, params?: any[]) => ctx.adapter.execSql(sql, params),
      runInTransaction: (fn: () => any) => ctx.adapter.runInTransaction(fn),
      exportDbBytes: () => Buffer.from(ctx.getDb().export()),
      exportEncryptedBackupBytes: (pass?: string) => ctx.adapter.exportEncryptedBackupBytes(pass),
      restoreFromBuffer: (buf: Buffer, pass?: string) => ctx.adapter.restoreFromBuffer(SQL, buf, pass),
      replaceDbBytes: () => {},
      getDataInfo: () => ({ mode: 'production', dbPath: ctx.dbPath }),
      port: 0,
      isElectron: false,
    },
    {
      sessionSecret: ctx.keystore!.sessionSecret,
      isProduction: true,
      isHostedPreview: true,
      getAppMode: () => 'production',
      switchAppMode: async () => ({ ok: true, mode: 'production' }),
    }
  );

  await new Promise<void>((resolve) => httpServer.listen(0, '127.0.0.1', () => resolve()));
  const addr = httpServer.address() as any;
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  // 1. Setup Owner and verify Set-Cookie + /api/auth/session restoration
  const setupResp = await fetch(`${baseUrl}/api/auth/setup`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Forwarded-Proto': 'https' },
    body: JSON.stringify({
      clinic_name_en: 'Session Clinic',
      doctor_name_en: 'Dr. Session',
      owner_name: 'Owner',
      owner_pin: '592841',
    }),
  });
  assert.equal(setupResp.status, 200);
  const setupCookieHeader = setupResp.headers.get('set-cookie') || '';
  assert.ok(setupCookieHeader.includes('clinic_session='));
  assert.ok(setupCookieHeader.includes('HttpOnly'));
  assert.ok(setupCookieHeader.includes('SameSite=None'));
  assert.ok(setupCookieHeader.includes('Partitioned'));
  const cookiePair = setupCookieHeader.split(';')[0];

  // Restoring session with HttpOnly cookie restores user + token
  const restored = await fetch(`${baseUrl}/api/auth/session`, {
    headers: { Cookie: cookiePair },
  }).then((r) => r.json());
  assert.equal(restored.ok, true);
  assert.equal(restored.authenticated, true);
  assert.equal(restored.user.role, 'OWNER');
  assert.ok(restored.token);

  // Cookie-authenticated mutation without X-Requested-With / Origin is blocked by CSRF guard
  const csrfBlocked = await fetch(`${baseUrl}/api/queue/issue`, {
    method: 'POST',
    headers: { Cookie: cookiePair, 'Content-Type': 'application/json' },
    body: JSON.stringify({ mobile: '9876543210', full_name: 'Test' }),
  });
  assert.equal(csrfBlocked.status, 403);
  const csrfJson = await csrfBlocked.json();
  assert.equal(csrfJson.error, 'CSRF_CHECK_FAILED');

  // 2. Seed a staff user with must_change_pin=1 and verify gating until PIN rotation
  ctx.adapter.execSql(
    "INSERT INTO staff (name, role, pin, pin_algo, must_change_pin) VALUES ('Legacy Nurse', 'RECEPTION', ?, 'scrypt_v2', 1)",
    [sec.hashPin('719352')]
  );
  const nurseLoginRes = await fetch(`${baseUrl}/api/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ pin: '719352' }),
  });
  assert.equal(nurseLoginRes.status, 200);
  const nurseCookie = (nurseLoginRes.headers.get('set-cookie') || '').split(';')[0];
  const nurseLogin = await nurseLoginRes.json();
  assert.equal(nurseLogin.ok, true);
  assert.equal(nurseLogin.user.must_change_pin, true);

  // Access to clinical routes is blocked with 403 PIN_CHANGE_REQUIRED before rotating PIN
  const gatedRes = await fetch(`${baseUrl}/api/patients`, {
    headers: { Authorization: `Bearer ${nurseLogin.token}` },
  });
  assert.equal(gatedRes.status, 403);
  assert.equal((await gatedRes.json()).error, 'PIN_CHANGE_REQUIRED');

  // Complete forced PIN rotation via /api/auth/change-pin
  const rotatedRes = await fetch(`${baseUrl}/api/auth/change-pin`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-Requested-With': 'ClinicManagerSPA',
      Cookie: nurseCookie,
    },
    body: JSON.stringify({ currentPin: '719352', newPin: '846291' }),
  });
  assert.equal(rotatedRes.status, 200);
  const rotatedJson = await rotatedRes.json();
  assert.equal(rotatedJson.ok, true);
  assert.equal(rotatedJson.user.must_change_pin, false);
  assert.ok(rotatedJson.token);
  assert.notEqual(rotatedJson.token, nurseLogin.token);

  // Old token is revoked, new token succeeds
  const oldTokenAttempt = await fetch(`${baseUrl}/api/patients`, {
    headers: { Authorization: `Bearer ${nurseLogin.token}` },
  });
  assert.equal(oldTokenAttempt.status, 401);

  const newTokenAttempt = await fetch(`${baseUrl}/api/patients`, {
    headers: { Authorization: `Bearer ${rotatedJson.token}` },
  });
  assert.equal(newTokenAttempt.status, 200);

  // 3. Logout revokes session & clears cookie
  const logoutRes = await fetch(`${baseUrl}/api/auth/logout`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${rotatedJson.token}`,
      'X-Requested-With': 'ClinicManagerSPA',
    },
  });
  assert.equal(logoutRes.status, 200);
  assert.ok((logoutRes.headers.get('set-cookie') || '').includes('Max-Age=0'));

  const postLogoutCheck = await fetch(`${baseUrl}/api/auth/session`, {
    headers: { Authorization: `Bearer ${rotatedJson.token}` },
  }).then((r) => r.json());
  assert.equal(postLogoutCheck.ok, false);
  assert.equal(postLogoutCheck.authenticated, false);
});

test('Public queue mirror relay enforces secret ownership and strips patient PHI', async (t) => {
  const SQL = await getSqlEngine();
  const dir = makeTempDir(t, 'clinic-mirror-relay-');
  const ctx = createMemAdapter(SQL, dir, 'clinic.db', true);

  const app = express();
  const httpServer = http.createServer(app);
  t.after(async () => {
    await new Promise<void>((resolve) => {
      httpServer.closeAllConnections?.();
      httpServer.close(() => resolve());
    });
  });

  lan.attachClinicSyncServer(
    app,
    httpServer,
    {
      queryAll: (sql: string, params?: any[]) => ctx.adapter.queryAll(sql, params),
      queryOne: (sql: string, params?: any[]) => ctx.adapter.queryOne(sql, params),
      execSql: (sql: string, params?: any[]) => ctx.adapter.execSql(sql, params),
      runInTransaction: (fn: () => any) => ctx.adapter.runInTransaction(fn),
      exportDbBytes: () => Buffer.from(ctx.getDb().export()),
      exportEncryptedBackupBytes: (pass?: string) => ctx.adapter.exportEncryptedBackupBytes(pass),
      restoreFromBuffer: (buf: Buffer, pass?: string) => ctx.adapter.restoreFromBuffer(SQL, buf, pass),
      replaceDbBytes: () => {},
      getDataInfo: () => ({ mode: 'production', dbPath: ctx.dbPath, data_dir: dir }),
      port: 0,
      isElectron: false,
    },
    {
      sessionSecret: ctx.keystore!.sessionSecret,
      isProduction: true,
      isHostedPreview: true,
      getAppMode: () => 'production',
      switchAppMode: async () => ({ ok: true, mode: 'production' }),
    }
  );

  await new Promise<void>((resolve) => httpServer.listen(0, '127.0.0.1', () => resolve()));
  const addr = httpServer.address() as any;
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  const missingResp = await fetch(`${baseUrl}/api/public/mirror/NONEXISTENT9999`);
  assert.equal(missingResp.status, 404);

  const mirrorId = 'MIRROR1234567890';
  const mirrorSecret = 'super_secret_mirror_key_24_chars_plus';

  const pushResp = await fetch(`${baseUrl}/api/public/mirror/push`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      mirrorId,
      mirrorSecret,
      config: {
        id: 1,
        clinic_name_en: 'Seva Clinic',
        doctor_name_en: 'Dr. Deshmukh',
        avg_consult_mins: 12,
        address: 'Private Street 9',
        phone: '9876543210',
        is_setup_complete: 1,
      },
      queueState: {
        date: '2026-12-08',
        nowServing: {
          id: 1,
          token_number: 5,
          visit_date: '2026-12-08',
          status: 'SERVING',
          full_name: 'Secret Patient Name',
          mobile: '9999988888',
          complaint: 'Chest pain',
          diagnosis: 'Private diagnosis',
        },
        waitingList: [
          {
            id: 2,
            token_number: 6,
            visit_date: '2026-12-08',
            status: 'WAITING',
            full_name: 'Waiting Patient',
            mobile: '8888877777',
            allergies: 'Penicillin',
          },
        ],
        entries: [
          {
            id: 1,
            token_number: 5,
            visit_date: '2026-12-08',
            status: 'SERVING',
            full_name: 'Secret Patient Name',
          },
          {
            id: 2,
            token_number: 6,
            visit_date: '2026-12-08',
            status: 'WAITING',
            full_name: 'Waiting Patient',
          },
        ],
        completedCount: 4,
        skippedCount: 0,
        avgConsultMins: 12,
      },
    }),
  });
  assert.equal(pushResp.status, 200);
  const pushJson = await pushResp.json();
  assert.equal(pushJson.ok, true);
  assert.equal(pushJson.mirrorId, mirrorId);

  const readResp = await fetch(`${baseUrl}/api/public/mirror/${mirrorId}`);
  assert.equal(readResp.status, 200);
  const readJson = await readResp.json();
  assert.equal(readJson.ok, true);
  assert.equal(readJson.queueState.nowServing.token_number, 5);
  assert.equal(readJson.queueState.waitingList.length, 1);
  assert.equal(readJson.queueState.waitingList[0].token_number, 6);

  // Verify zero PHI leaked in mirror response
  const rawBody = JSON.stringify(readJson);
  assert.equal(rawBody.includes('Secret Patient Name'), false);
  assert.equal(rawBody.includes('Waiting Patient'), false);
  assert.equal(rawBody.includes('9999988888'), false);
  assert.equal(rawBody.includes('Chest pain'), false);
  assert.equal(rawBody.includes('Penicillin'), false);
  assert.equal(rawBody.includes('Private Street 9'), false);

  // Wrong secret on existing mirrorId must be rejected with 403
  const hijackResp = await fetch(`${baseUrl}/api/public/mirror/push`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      mirrorId,
      mirrorSecret: 'wrong_secret_mirror_key_over_24_chars',
      config: {},
      queueState: {},
    }),
  });
  assert.equal(hijackResp.status, 403);
});

test('Owner PIN recovery verifies 16-char installation code, revokes sessions, writes backup, and enforces lockout', async (t) => {
  const SQL = await getSqlEngine();
  const dir = makeTempDir(t, 'clinic-owner-recover-');
  const ctx = createMemAdapter(SQL, dir, 'clinic.db', true);

  const app = express();
  app.use(express.json({ limit: '1mb' }));
  const httpServer = http.createServer(app);
  t.after(async () => {
    await new Promise<void>((resolve) => {
      httpServer.closeAllConnections?.();
      httpServer.close(() => resolve());
    });
  });

  lan.attachClinicSyncServer(
    app,
    httpServer,
    {
      queryAll: (sql: string, params?: any[]) => ctx.adapter.queryAll(sql, params),
      queryOne: (sql: string, params?: any[]) => ctx.adapter.queryOne(sql, params),
      execSql: (sql: string, params?: any[]) => ctx.adapter.execSql(sql, params),
      runInTransaction: (fn: () => any) => ctx.adapter.runInTransaction(fn),
      exportDbBytes: () => Buffer.from(ctx.getDb().export()),
      exportEncryptedBackupBytes: (pass?: string) => ctx.adapter.exportEncryptedBackupBytes(pass),
      restoreFromBuffer: (buf: Buffer, pass?: string) => ctx.adapter.restoreFromBuffer(SQL, buf, pass),
      replaceDbBytes: () => {},
      getDataInfo: () => ({ mode: 'production', dbPath: ctx.dbPath, data_dir: dir }),
      port: 0,
      isElectron: false,
    },
    {
      sessionSecret: ctx.keystore!.sessionSecret,
      isProduction: true,
      isHostedPreview: true,
      getAppMode: () => 'production',
      switchAppMode: async () => ({ ok: true, mode: 'production' }),
    }
  );

  await new Promise<void>((resolve) => httpServer.listen(0, '127.0.0.1', () => resolve()));
  const addr = httpServer.address() as any;
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  // Setup clinic and capture 16-char installation code from authenticated /api/config
  const setupRes = await fetch(`${baseUrl}/api/auth/setup`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'ClinicManagerSPA' },
    body: JSON.stringify({
      clinic_name_en: 'Recovery Test Clinic',
      doctor_name_en: 'Dr. Test',
      owner_name: 'Owner Test',
      owner_pin: '592841',
    }),
  });
  assert.equal(setupRes.status, 200);
  const setupJson = await setupRes.json();
  const oldOwnerToken = setupJson.token;
  assert.ok(oldOwnerToken);

  const publicBoot = await fetch(`${baseUrl}/api/public/bootstrap`).then((r) => r.json());
  assert.equal(publicBoot.config.installation_code, undefined);

  const ownerConfig = await fetch(`${baseUrl}/api/config`, {
    headers: { Authorization: `Bearer ${oldOwnerToken}` },
  }).then((r) => r.json());
  const installCode = String(ownerConfig.installation_code || '');
  assert.match(installCode, /^[A-Z0-9]{16}$/);

  // Seed another staff role so duplicate-PIN check is verified
  ctx.adapter.execSql(
    "INSERT INTO staff (name, role, pin, pin_algo, must_change_pin) VALUES ('Reception', 'RECEPTION', ?, 'scrypt_v2', 0)",
    [sec.hashPin('739184')]
  );

  // Wrong 16-char code fails with 401
  const badCodeRes = await fetch(`${baseUrl}/api/auth/recover-owner-pin`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'ClinicManagerSPA' },
    body: JSON.stringify({ installationCode: 'AAAA-BBBB-CCCC-DDDD', newPin: '648293' }),
  });
  assert.equal(badCodeRes.status, 401);
  assert.equal((await badCodeRes.json()).error, 'INVALID_INSTALLATION_CODE');

  // Trivial PIN rejected even with valid 16-char code
  const trivialRes = await fetch(`${baseUrl}/api/auth/recover-owner-pin`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'ClinicManagerSPA' },
    body: JSON.stringify({ installationCode: installCode, newPin: '123456' }),
  });
  assert.equal(trivialRes.status, 400);
  assert.equal((await trivialRes.json()).error, 'PIN_TOO_TRIVIAL');

  // Duplicate PIN with another staff role rejected with 409
  const dupRes = await fetch(`${baseUrl}/api/auth/recover-owner-pin`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'ClinicManagerSPA' },
    body: JSON.stringify({ installationCode: installCode, newPin: '739184' }),
  });
  assert.equal(dupRes.status, 409);
  assert.equal((await dupRes.json()).error, 'DUPLICATE_PIN');

  // Valid formatted/lowercase 16-char installation code succeeds, writes pre-reset backup, and revokes old session
  const formattedCode = `${installCode.slice(0, 4)}-${installCode.slice(4, 8)}-${installCode.slice(8, 12)}-${installCode.slice(12, 16)}`.toLowerCase();
  const okRes = await fetch(`${baseUrl}/api/auth/recover-owner-pin`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'ClinicManagerSPA' },
    body: JSON.stringify({ installationCode: formattedCode, newPin: '648293' }),
  });
  assert.equal(okRes.status, 200);
  assert.equal((await okRes.json()).ok, true);

  const backups = fs.readdirSync(path.join(dir, 'backups')).filter((f) => f.startsWith('pre-pin-reset-') && f.endsWith('.clinicbak'));
  assert.ok(backups.length >= 1);

  // Old owner session token is revoked
  const oldSessionCheck = await fetch(`${baseUrl}/api/auth/session`, {
    headers: { Authorization: `Bearer ${oldOwnerToken}` },
  }).then((r) => r.json());
  assert.equal(oldSessionCheck.authenticated, false);

  // Old PIN rejected, new PIN signs in immediately
  const oldLoginRes = await fetch(`${baseUrl}/api/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ pin: '592841' }),
  });
  assert.equal(oldLoginRes.status, 401);

  const newLoginRes = await fetch(`${baseUrl}/api/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ pin: '648293' }),
  });
  assert.equal(newLoginRes.status, 200);
  const newLoginJson = await newLoginRes.json();
  assert.equal(newLoginJson.ok, true);
  assert.equal(newLoginJson.user.role, 'OWNER');

  // Repeated invalid installation code attempts trigger lockout (429 RATE_LIMITED)
  let gotLocked = false;
  for (let i = 0; i < 6; i += 1) {
    const attempt = await fetch(`${baseUrl}/api/auth/recover-owner-pin`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'ClinicManagerSPA' },
      body: JSON.stringify({ installationCode: 'ZZZZ-YYYY-XXXX-WWWW', newPin: '951753' }),
    });
    if (attempt.status === 429) {
      gotLocked = true;
      break;
    }
  }
  assert.equal(gotLocked, true);
});



