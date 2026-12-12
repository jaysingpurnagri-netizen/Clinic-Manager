import initSqlJs from 'sql.js';
import {
  buildCsvWithBom,
  calculateBillTotal,
  filterGlobalSearchResults,
  generateInstallationCode,
  getTodayIsoDate,
  getUnitMrp,
  isValidInstallationCode,
  isValidIsoDate,
  isValidLogoDataUrl,
  normalizeInstallationCode,
  parseMedicinesJson,
  sanitizeLogoDataUrl,
  validateIndianMobile,
  validateNewStaffPin,
  validateStaffPin,
} from './clinicLogic';
import {
  connectSyncWebSocket,
  getConnectionStatus,
  probeServerAvailable,
  serverClinicAPI,
  syncEvents,
} from './networkSyncClient';

const DB_STORAGE_KEY = 'clinic_manager_sqlite_v1';
const IDB_NAME = 'clinic_manager_idb_v1';
const IDB_STORE = 'sqlite_db';
const IDB_KEY = 'main';
const CHANNEL_NAME = 'clinic-manager-sync';
const MAX_RESTORE_BYTES = 10 * 1024 * 1024;
const REQUIRED_SQLITE_TABLES = [
  'clinic_config',
  'staff',
  'patients',
  'queue_tokens',
  'prescriptions',
  'medicines',
  'bills',
];

let browserDbPromise = null;
let dbInstance = null;
let SQLRef = null;
let channel = null;
const browserLoginFailures = { count: 0, lockedUntil: 0 };
let browserSessionUser = null;

const queueListeners = new Set();
const configListeners = new Set();
const announceListeners = new Set();

function sha256Hex(message) {
  const bytes = new TextEncoder().encode(String(message));
  const K = new Uint32Array([
    0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
    0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
    0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
    0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
    0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
    0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
    0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
    0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
  ]);
  const H = new Uint32Array([
    0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a,
    0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19,
  ]);
  const bitLen = bytes.length * 8;
  const paddedLen = Math.ceil((bytes.length + 9) / 64) * 64;
  const padded = new Uint8Array(paddedLen);
  padded.set(bytes);
  padded[bytes.length] = 0x80;
  const view = new DataView(padded.buffer);
  view.setUint32(paddedLen - 4, bitLen >>> 0, false);
  view.setUint32(paddedLen - 8, Math.floor(bitLen / 0x100000000), false);
  const w = new Uint32Array(64);
  const rotr = (x, n) => (x >>> n) | (x << (32 - n));
  for (let offset = 0; offset < paddedLen; offset += 64) {
    for (let i = 0; i < 16; i += 1) w[i] = view.getUint32(offset + i * 4, false);
    for (let i = 16; i < 64; i += 1) {
      const s0 = rotr(w[i - 15], 7) ^ rotr(w[i - 15], 18) ^ (w[i - 15] >>> 3);
      const s1 = rotr(w[i - 2], 17) ^ rotr(w[i - 2], 19) ^ (w[i - 2] >>> 10);
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0;
    }
    let [a, b, c, d, e, f, g, h] = H;
    for (let i = 0; i < 64; i += 1) {
      const S1 = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25);
      const ch = (e & f) ^ (~e & g);
      const temp1 = (h + S1 + ch + K[i] + w[i]) >>> 0;
      const S0 = rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22);
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const temp2 = (S0 + maj) >>> 0;
      h = g; g = f; f = e; e = (d + temp1) >>> 0;
      d = c; c = b; b = a; a = (temp1 + temp2) >>> 0;
    }
    H[0] = (H[0] + a) >>> 0; H[1] = (H[1] + b) >>> 0; H[2] = (H[2] + c) >>> 0; H[3] = (H[3] + d) >>> 0;
    H[4] = (H[4] + e) >>> 0; H[5] = (H[5] + f) >>> 0; H[6] = (H[6] + g) >>> 0; H[7] = (H[7] + h) >>> 0;
  }
  return Array.from(H).map((x) => x.toString(16).padStart(8, '0')).join('');
}

function randomSaltHex(byteLen = 16) {
  const arr = new Uint8Array(byteLen);
  if (typeof globalThis.crypto?.getRandomValues === 'function') {
    globalThis.crypto.getRandomValues(arr);
  } else {
    for (let i = 0; i < arr.length; i += 1) arr[i] = Math.floor(Math.random() * 256);
  }
  return Array.from(arr).map((b) => b.toString(16).padStart(2, '0')).join('');
}

function timingSafeHexEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i += 1) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return diff === 0;
}

function hashBrowserPin(pin) {
  const clean = String(pin || '').trim();
  const salt = randomSaltHex(16);
  const digest = sha256Hex(`${salt}:${clean}`);
  return `sha256$${salt}$${digest}`;
}

function verifyBrowserPin(pin, stored) {
  const clean = String(pin || '').trim();
  const raw = String(stored || '');
  if (!clean || !raw) return false;
  if (raw.startsWith('sha256$')) {
    const [, salt, hex] = raw.split('$');
    if (!salt || !hex) return false;
    return timingSafeHexEqual(sha256Hex(`${salt}:${clean}`), hex);
  }
  return timingSafeHexEqual(sha256Hex(clean), sha256Hex(raw));
}

function migrateBrowserStaffPins() {
  const rows = queryAll('SELECT id, pin FROM staff');
  for (const r of rows) {
    const raw = String(r.pin || '');
    if (raw && !raw.startsWith('sha256$') && !raw.startsWith('scrypt$')) {
      execSql('UPDATE staff SET pin = ? WHERE id = ?', [hashBrowserPin(raw), r.id]);
    }
  }
}

function hasRequiredBrowserTables(candidate) {
  try {
    const res = candidate.exec("SELECT name FROM sqlite_master WHERE type='table'");
    if (!res.length || !Array.isArray(res[0].values)) return false;
    const names = new Set(res[0].values.map((row) => String(row[0] || '')));
    return REQUIRED_SQLITE_TABLES.every((tbl) => names.has(tbl));
  } catch {
    return false;
  }
}

function getChannel() {
  if (!channel && typeof BroadcastChannel !== 'undefined') {
    channel = new BroadcastChannel(CHANNEL_NAME);
    channel.onmessage = (evt) => {
      if (!evt?.data) return;
      if (evt.data.type === 'queue') {
        reloadDbFromStorage().then(() => {
          const state = queryQueueState();
          queueListeners.forEach((cb) => cb(state));
        });
      } else if (evt.data.type === 'config') {
        reloadDbFromStorage().then(() => {
          const cfg = queryConfig();
          configListeners.forEach((cb) => cb(cfg));
        });
      } else if (evt.data.type === 'tv:announce' && evt.data.payload) {
        announceListeners.forEach((cb) => cb(evt.data.payload));
      }
    };
  }
  return channel;
}

function uint8ToBase64(bytes) {
  let binary = '';
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    const slice = bytes.subarray(i, i + chunkSize);
    binary += String.fromCharCode(...slice);
  }
  return btoa(binary);
}

function base64ToUint8(b64) {
  const binary = atob(b64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

let idbWriteQueue = Promise.resolve({ ok: true });
let lastPersistResult = { ok: true };

function openBrowserIdb() {
  return new Promise((resolve, reject) => {
    if (typeof indexedDB === 'undefined') {
      reject(new Error('INDEXEDDB_UNAVAILABLE'));
      return;
    }
    const req = indexedDB.open(IDB_NAME, 1);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(IDB_STORE)) {
        db.createObjectStore(IDB_STORE);
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error || new Error('INDEXEDDB_OPEN_FAILED'));
  });
}

async function readDbFromIndexedDb() {
  try {
    const db = await openBrowserIdb();
    return await new Promise((resolve, reject) => {
      const tx = db.transaction(IDB_STORE, 'readonly');
      const store = tx.objectStore(IDB_STORE);
      const getReq = store.get(IDB_KEY);
      getReq.onsuccess = () => {
        const val = getReq.result;
        if (val instanceof Uint8Array) resolve(val);
        else if (val instanceof ArrayBuffer) resolve(new Uint8Array(val));
        else resolve(null);
      };
      getReq.onerror = () => reject(getReq.error || new Error('INDEXEDDB_READ_FAILED'));
      tx.oncomplete = () => db.close();
      tx.onabort = () => db.close();
    });
  } catch {
    return null;
  }
}

async function writeDbToIndexedDb(bytes) {
  const db = await openBrowserIdb();
  return await new Promise((resolve, reject) => {
    const tx = db.transaction(IDB_STORE, 'readwrite');
    const store = tx.objectStore(IDB_STORE);
    store.put(bytes, IDB_KEY);
    tx.oncomplete = () => {
      db.close();
      resolve(true);
    };
    tx.onerror = () => {
      db.close();
      reject(tx.error || new Error('INDEXEDDB_WRITE_FAILED'));
    };
    tx.onabort = () => {
      db.close();
      reject(tx.error || new Error('INDEXEDDB_ABORTED'));
    };
  });
}

function persistBrowserDb() {
  if (!dbInstance) return Promise.resolve({ ok: true });
  const exported = dbInstance.export();
  let lsSaved = false;
  if (exported.length <= 2_400_000) {
    try {
      localStorage.setItem(DB_STORAGE_KEY, uint8ToBase64(exported));
      lsSaved = true;
    } catch {
      lsSaved = false;
    }
  }
  const job = idbWriteQueue
    .catch(() => ({ ok: true }))
    .then(async () => {
      try {
        await writeDbToIndexedDb(exported);
        lastPersistResult = { ok: true };
        return lastPersistResult;
      } catch (err) {
        if (lsSaved) {
          lastPersistResult = { ok: true };
          return lastPersistResult;
        }
        lastPersistResult = {
          ok: false,
          error: 'BROWSER_STORAGE_FAILED',
          detail: err?.message || 'Storage quota exceeded',
        };
        return lastPersistResult;
      }
    });
  idbWriteQueue = job;
  return job;
}

async function flushBrowserPersist() {
  const res = await idbWriteQueue;
  return res || lastPersistResult;
}

async function reloadDbFromStorage() {
  if (!SQLRef) return;
  const idbBytes = await readDbFromIndexedDb();
  if (idbBytes && idbBytes.length > 0) {
    dbInstance = new SQLRef.Database(idbBytes);
    return;
  }
  let saved = null;
  try {
    saved = localStorage.getItem(DB_STORAGE_KEY);
  } catch {
    saved = null;
  }
  if (saved) {
    dbInstance = new SQLRef.Database(base64ToUint8(saved));
  }
}

function queryAll(sql, params = []) {
  const stmt = dbInstance.prepare(sql);
  stmt.bind(params);
  const rows = [];
  while (stmt.step()) {
    rows.push(stmt.getAsObject());
  }
  stmt.free();
  return rows;
}

function queryOne(sql, params = []) {
  const rows = queryAll(sql, params);
  return rows.length > 0 ? rows[0] : null;
}

function execSql(sql, params = []) {
  dbInstance.run(sql, params);
  persistBrowserDb();
}

function seedBrowserDatabase() {
  dbInstance.run(`
    CREATE TABLE IF NOT EXISTS clinic_config (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      clinic_name_en TEXT NOT NULL,
      clinic_name_mr TEXT NOT NULL,
      doctor_name_en TEXT NOT NULL,
      doctor_name_mr TEXT NOT NULL,
      doctor_reg_no TEXT DEFAULT '',
      rx_header_extra TEXT DEFAULT '',
      rx_footer_note TEXT DEFAULT '',
      phone TEXT DEFAULT '',
      address TEXT DEFAULT '',
      consult_fee REAL DEFAULT 300,
      avg_consult_mins INTEGER DEFAULT 10,
      logo_data_url TEXT DEFAULT '',
      signature_data_url TEXT DEFAULT '',
      installation_code TEXT DEFAULT '',
      is_setup_complete INTEGER DEFAULT 1
    );
    CREATE TABLE IF NOT EXISTS staff (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      role TEXT NOT NULL,
      pin TEXT NOT NULL UNIQUE,
      created_at TEXT DEFAULT CURRENT_TIMESTAMP
    );
    CREATE TABLE IF NOT EXISTS patients (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      mobile TEXT NOT NULL UNIQUE,
      full_name TEXT NOT NULL,
      age INTEGER DEFAULT 0,
      gender TEXT DEFAULT 'Male',
      allergies TEXT DEFAULT '',
      created_at TEXT DEFAULT CURRENT_TIMESTAMP
    );
    CREATE TABLE IF NOT EXISTS queue_tokens (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      patient_id INTEGER NOT NULL,
      token_number INTEGER NOT NULL,
      visit_date TEXT NOT NULL,
      complaint TEXT DEFAULT '',
      status TEXT DEFAULT 'WAITING',
      created_at TEXT DEFAULT CURRENT_TIMESTAMP,
      called_at TEXT,
      completed_at TEXT
    );
    CREATE TABLE IF NOT EXISTS prescriptions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      queue_id INTEGER,
      patient_id INTEGER NOT NULL,
      visit_date TEXT NOT NULL,
      bp TEXT DEFAULT '',
      pulse TEXT DEFAULT '',
      temp TEXT DEFAULT '',
      weight TEXT DEFAULT '',
      spo2 TEXT DEFAULT '',
      diagnosis TEXT DEFAULT '',
      medicines_json TEXT DEFAULT '[]',
      advice TEXT DEFAULT '',
      rx_note TEXT DEFAULT '',
      followup_days INTEGER DEFAULT 0,
      followup_date TEXT DEFAULT '',
      followup_reminded INTEGER DEFAULT 0,
      medicine_charges REAL DEFAULT 0,
      created_at TEXT DEFAULT CURRENT_TIMESTAMP
    );
    CREATE TABLE IF NOT EXISTS medicines (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      batch_no TEXT NOT NULL,
      expiry_date TEXT NOT NULL,
      stock_qty INTEGER DEFAULT 0,
      min_stock INTEGER DEFAULT 15,
      mrp REAL DEFAULT 0,
      supplier TEXT DEFAULT '',
      updated_at TEXT DEFAULT CURRENT_TIMESTAMP
    );
    CREATE TABLE IF NOT EXISTS bills (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      queue_id INTEGER,
      prescription_id INTEGER,
      patient_id INTEGER NOT NULL,
      bill_date TEXT NOT NULL,
      consult_fee REAL DEFAULT 0,
      medicine_charges REAL DEFAULT 0,
      discount REAL DEFAULT 0,
      total_amount REAL DEFAULT 0,
      payment_mode TEXT DEFAULT 'Cash',
      created_at TEXT DEFAULT CURRENT_TIMESTAMP
    );
    CREATE TABLE IF NOT EXISTS branch_reports (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      branch_name TEXT NOT NULL,
      report_date TEXT NOT NULL,
      total_patients INTEGER DEFAULT 0,
      total_revenue REAL DEFAULT 0,
      raw_json TEXT DEFAULT '{}',
      imported_at TEXT DEFAULT CURRENT_TIMESTAMP
    );
  `);

  ensureBrowserRxTemplatesTable();

  const cfgCols = queryAll('PRAGMA table_info(clinic_config)').map((c) => c.name);
  if (!cfgCols.includes('installation_code')) {
    dbInstance.run("ALTER TABLE clinic_config ADD COLUMN installation_code TEXT DEFAULT ''");
  }
  if (!cfgCols.includes('doctor_reg_no')) {
    dbInstance.run("ALTER TABLE clinic_config ADD COLUMN doctor_reg_no TEXT DEFAULT ''");
  }
  if (!cfgCols.includes('rx_header_extra')) {
    dbInstance.run("ALTER TABLE clinic_config ADD COLUMN rx_header_extra TEXT DEFAULT ''");
  }
  if (!cfgCols.includes('signature_data_url')) {
    dbInstance.run("ALTER TABLE clinic_config ADD COLUMN signature_data_url TEXT DEFAULT ''");
  }
  if (!cfgCols.includes('rx_footer_note')) {
    dbInstance.run("ALTER TABLE clinic_config ADD COLUMN rx_footer_note TEXT DEFAULT ''");
  }
  const staffCols = queryAll('PRAGMA table_info(staff)').map((c) => c.name);
  if (staffCols.length > 0 && !staffCols.includes('must_change_pin')) {
    dbInstance.run('ALTER TABLE staff ADD COLUMN must_change_pin INTEGER DEFAULT 0');
  }
  const rxCols = queryAll('PRAGMA table_info(prescriptions)').map((c) => c.name);
  if (rxCols.length > 0 && !rxCols.includes('rx_note')) {
    dbInstance.run("ALTER TABLE prescriptions ADD COLUMN rx_note TEXT DEFAULT ''");
  }
  if (rxCols.length > 0 && !rxCols.includes('dispensed_batches')) {
    dbInstance.run("ALTER TABLE prescriptions ADD COLUMN dispensed_batches TEXT DEFAULT '[]'");
  }
  if (rxCols.length > 0 && !rxCols.includes('is_locked')) {
    dbInstance.run('ALTER TABLE prescriptions ADD COLUMN is_locked INTEGER DEFAULT 0');
  }
  const medCols = queryAll('PRAGMA table_info(medicines)').map((c) => c.name);
  if (medCols.length > 0 && !medCols.includes('units_per_pack')) {
    dbInstance.run('ALTER TABLE medicines ADD COLUMN units_per_pack INTEGER DEFAULT 1');
  }
  const billCols = queryAll('PRAGMA table_info(bills)').map((c) => c.name);
  if (billCols.length > 0 && !billCols.includes('voided_at')) {
    dbInstance.run("ALTER TABLE bills ADD COLUMN voided_at TEXT DEFAULT ''");
  }
  if (billCols.length > 0 && !billCols.includes('void_reason')) {
    dbInstance.run("ALTER TABLE bills ADD COLUMN void_reason TEXT DEFAULT ''");
  }
  if (billCols.length > 0 && !billCols.includes('bill_items_json')) {
    dbInstance.run("ALTER TABLE bills ADD COLUMN bill_items_json TEXT DEFAULT '[]'");
  }

  const cfg = queryOne('SELECT * FROM clinic_config WHERE id = 1');
  if (!cfg) {
    dbInstance.run(
      `INSERT INTO clinic_config (id, clinic_name_en, clinic_name_mr, doctor_name_en, doctor_name_mr, phone, address, consult_fee, avg_consult_mins, logo_data_url, installation_code, is_setup_complete)
       VALUES (1, 'Sahyadri Health Clinic', 'सह्याद्री हेल्थ क्लिनिक', 'Dr. Rohan Kulkarni (MBBS, MD)', 'डॉ. रोहन कुलकर्णी', '9822011223', 'Station Road, Pune 411001', 300, 10, '', ?, 1)`,
      [generateInstallationCode()]
    );
  } else if (!isValidInstallationCode(cfg.installation_code)) {
    execSql('UPDATE clinic_config SET installation_code = ? WHERE id = 1', [generateInstallationCode()]);
  }

  const staffCount = queryOne('SELECT COUNT(*) AS cnt FROM staff');
  if (!staffCount || staffCount.cnt === 0) {
    dbInstance.run(`INSERT INTO staff (name, role, pin) VALUES (?, 'OWNER', ?)`, ['Clinic Owner', hashBrowserPin('1234')]);
    dbInstance.run(`INSERT INTO staff (name, role, pin) VALUES (?, 'DOCTOR', ?)`, ['Dr. Rohan Kulkarni', hashBrowserPin('2222')]);
    dbInstance.run(`INSERT INTO staff (name, role, pin) VALUES (?, 'RECEPTION', ?)`, ['Front Desk', hashBrowserPin('3333')]);
    dbInstance.run(`INSERT INTO staff (name, role, pin) VALUES (?, 'PHARMACY', ?)`, ['Dispensary', hashBrowserPin('4444')]);
  } else {
    migrateBrowserStaffPins();
  }

  const medCount = queryOne('SELECT COUNT(*) AS cnt FROM medicines');
  if (!medCount || medCount.cnt === 0) {
    const meds = [
      ['Paracetamol 650mg', 'PCM-204', '2027-08-15', 140, 25, 32, 'Cipla Medicos'],
      ['Azithromycin 500mg', 'AZM-112', '2027-05-20', 48, 20, 118, 'Sun Pharma'],
      ['Amoxicillin + Clav 625', 'AMC-884', '2026-12-18', 11, 15, 195, 'Alkem Dist'],
      ['Pantoprazole 40mg', 'PAN-509', '2027-10-01', 90, 20, 85, 'Torrent Pharma'],
      ['Cetirizine 10mg', 'CTZ-301', '2027-03-10', 120, 20, 28, 'Mankind'],
      ['ORS Electrolyte Sachet', 'ORS-019', '2026-11-10', 8, 15, 22, 'FDC Limited'],
    ];
    for (const m of meds) {
      dbInstance.run(
        `INSERT INTO medicines (name, batch_no, expiry_date, stock_qty, min_stock, mrp, supplier) VALUES (?, ?, ?, ?, ?, ?, ?)`,
        m
      );
    }
  }

  const patientCount = queryOne('SELECT COUNT(*) AS cnt FROM patients');
  if (!patientCount || patientCount.cnt === 0) {
    const today = getTodayIsoDate();
    const yestDate = new Date();
    yestDate.setDate(yestDate.getDate() - 1);
    const yesterday = getTodayIsoDate(yestDate);

    const followDate = new Date();
    followDate.setDate(followDate.getDate() + 3);
    const followupIso = getTodayIsoDate(followDate);

    dbInstance.run(
      `INSERT INTO patients (mobile, full_name, age, gender, allergies) VALUES ('9876543210', 'Priya Joshi', 34, 'Female', 'Penicillin')`
    );
    dbInstance.run(
      `INSERT INTO patients (mobile, full_name, age, gender, allergies) VALUES ('9823456789', 'Suresh Patil', 52, 'Male', '')`
    );
    dbInstance.run(
      `INSERT INTO patients (mobile, full_name, age, gender, allergies) VALUES ('9765432109', 'Meera Deshpande', 28, 'Female', 'Sulfa drugs')`
    );

    // Seed yesterday completed & billed
    dbInstance.run(
      `INSERT INTO queue_tokens (patient_id, token_number, visit_date, complaint, status) VALUES (1, 1, ?, 'Seasonal cold & fever', 'BILLED')`,
      [yesterday]
    );
    dbInstance.run(
      `INSERT INTO prescriptions (queue_id, patient_id, visit_date, bp, pulse, temp, weight, spo2, diagnosis, medicines_json, advice, followup_days, followup_date, medicine_charges)
       VALUES (1, 1, ?, '118/76', '82', '100.2', '58', '99', 'Acute Upper Respiratory Infection', ?, 'Warm water gargles and 2 days rest.', 4, ?, 117)`,
      [
        yesterday,
        JSON.stringify([
          { medicine_name: 'Paracetamol 650mg', dosage: '1-0-1', timing: 'after_food', duration_days: 3, qty: 6 },
          { medicine_name: 'Pantoprazole 40mg', dosage: '1-0-0', timing: 'before_food', duration_days: 5, qty: 5 },
        ]),
        followupIso,
      ]
    );
    dbInstance.run(
      `INSERT INTO bills (queue_id, prescription_id, patient_id, bill_date, consult_fee, medicine_charges, discount, total_amount, payment_mode)
       VALUES (1, 1, 1, ?, 300, 117, 0, 417, 'UPI / Card')`,
      [yesterday]
    );

    // Seed today's active queue
    dbInstance.run(
      `INSERT INTO queue_tokens (patient_id, token_number, visit_date, complaint, status) VALUES (2, 1, ?, 'Throat pain & mild fever', 'COMPLETED')`,
      [today]
    );
    dbInstance.run(
      `INSERT INTO prescriptions (queue_id, patient_id, visit_date, bp, pulse, temp, weight, spo2, diagnosis, medicines_json, advice, followup_days, followup_date, medicine_charges)
       VALUES (2, 2, ?, '126/84', '86', '99.6', '72', '98', 'Viral Pharyngitis', ?, 'Avoid cold drinks.', 5, ?, 150)`,
      [
        today,
        JSON.stringify([
          { medicine_name: 'Paracetamol 650mg', dosage: '1-0-1', timing: 'after_food', duration_days: 5, qty: 10 },
          { medicine_name: 'Azithromycin 500mg', dosage: '1-0-0', timing: 'after_food', duration_days: 3, qty: 3 },
        ]),
        followupIso,
      ]
    );
    dbInstance.run(
      `INSERT INTO queue_tokens (patient_id, token_number, visit_date, complaint, status) VALUES (1, 2, ?, 'Follow-up cough review', 'SERVING')`,
      [today]
    );
    dbInstance.run(
      `INSERT INTO queue_tokens (patient_id, token_number, visit_date, complaint, status) VALUES (3, 3, ?, 'Migraine headache', 'WAITING')`,
      [today]
    );
  }

  persistBrowserDb();
}

function ensureBrowserRxTemplatesTable() {
  const existing = queryOne("SELECT name FROM sqlite_master WHERE type='table' AND name='rx_templates'");
  execSql(`
    CREATE TABLE IF NOT EXISTS rx_templates (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      diagnosis TEXT DEFAULT '',
      medicines_json TEXT DEFAULT '[]',
      advice TEXT DEFAULT '',
      followup_days INTEGER DEFAULT 0,
      created_at TEXT DEFAULT CURRENT_TIMESTAMP
    )
  `);
  if (!existing) {
    const defaults = [
      {
        name: 'Viral Fever & Body Ache',
        diagnosis: 'Acute Viral Pyrexia',
        medicines: [
          { medicine_name: 'Paracetamol 650mg', dosage: '1-0-1', timing: 'after_food', duration_days: 3, qty: 6 },
          { medicine_name: 'Pantoprazole 40mg', dosage: '1-0-0', timing: 'before_food', duration_days: 3, qty: 3 },
        ],
        advice: 'Plenty of oral fluids and complete rest.',
        followup_days: 3,
      },
      {
        name: 'Upper Respiratory Infection',
        diagnosis: 'Acute Upper Respiratory Infection',
        medicines: [
          { medicine_name: 'Azithromycin 500mg', dosage: '1-0-0', timing: 'after_food', duration_days: 3, qty: 3 },
          { medicine_name: 'Cetirizine 10mg', dosage: '0-0-1', timing: 'at_night', duration_days: 5, qty: 5 },
          { medicine_name: 'Paracetamol 650mg', dosage: '1-0-1', timing: 'after_food', duration_days: 3, qty: 6 },
        ],
        advice: 'Warm salt water gargles twice daily; avoid cold beverages.',
        followup_days: 4,
      },
      {
        name: 'Acute Gastritis / Acidity',
        diagnosis: 'Acid Peptic Disease / Gastritis',
        medicines: [
          { medicine_name: 'Pantoprazole 40mg', dosage: '1-0-0', timing: 'before_food', duration_days: 7, qty: 7 },
        ],
        advice: 'Avoid spicy/oily food and eat small frequent meals.',
        followup_days: 7,
      },
    ];
    for (const tpl of defaults) {
      execSql(
        `INSERT INTO rx_templates (name, diagnosis, medicines_json, advice, followup_days) VALUES (?, ?, ?, ?, ?)`,
        [tpl.name, tpl.diagnosis, JSON.stringify(tpl.medicines), tpl.advice, tpl.followup_days]
      );
    }
  }
}

function getBrowserEnrichedVisits(patientId) {
  const queueVisits = queryAll(
    `SELECT
       q.id AS queue_id,
       q.patient_id,
       q.token_number,
       COALESCE(NULLIF(rx.visit_date, ''), q.visit_date) AS visit_date,
       q.complaint AS symptoms,
       q.status AS visit_status,
       rx.id AS prescription_id,
       rx.bp,
       rx.pulse,
       rx.temp,
       rx.weight,
       rx.spo2,
       rx.diagnosis,
       rx.medicines_json,
       rx.advice,
       rx.rx_note,
       rx.followup_days,
       rx.medicine_charges
     FROM queue_tokens q
     LEFT JOIN prescriptions rx ON rx.queue_id = q.id
     WHERE q.patient_id = ?
     ORDER BY q.visit_date DESC, q.id DESC`,
    [patientId]
  );
  const orphanRx = queryAll(
    `SELECT
       NULL AS queue_id,
       patient_id,
       NULL AS token_number,
       visit_date,
       '' AS symptoms,
       'COMPLETED' AS visit_status,
       id AS prescription_id,
       bp,
       pulse,
       temp,
       weight,
       spo2,
       diagnosis,
       medicines_json,
       advice,
       rx_note,
       followup_days,
       medicine_charges
     FROM prescriptions
     WHERE patient_id = ? AND queue_id IS NULL
     ORDER BY visit_date DESC, id DESC`,
    [patientId]
  );
  return [...queueVisits, ...orphanRx]
    .map((row) => ({
      ...row,
      id: row.prescription_id ? `rx-${row.prescription_id}` : `q-${row.queue_id}`,
    }))
    .sort((a, b) => String(b.visit_date || '').localeCompare(String(a.visit_date || '')));
}

async function ensureBrowserDb() {
  if (dbInstance) return dbInstance;
  if (!browserDbPromise) {
    browserDbPromise = (async () => {
      SQLRef = await initSqlJs({
        locateFile: () => '/sql-wasm.wasm',
      });
      const idbBytes = await readDbFromIndexedDb();
      if (idbBytes && idbBytes.length > 0) {
        try {
          dbInstance = new SQLRef.Database(idbBytes);
        } catch {
          dbInstance = new SQLRef.Database();
        }
      } else {
        let saved = null;
        try {
          saved = localStorage.getItem(DB_STORAGE_KEY);
        } catch {
          saved = null;
        }
        if (saved) {
          try {
            dbInstance = new SQLRef.Database(base64ToUint8(saved));
          } catch {
            dbInstance = new SQLRef.Database();
          }
        } else {
          dbInstance = new SQLRef.Database();
        }
      }
      seedBrowserDatabase();
      await flushBrowserPersist();
      getChannel();
      return dbInstance;
    })();
  }
  return browserDbPromise;
}

function queryConfig() {
  const cfg = queryOne('SELECT * FROM clinic_config WHERE id = 1');
  return {
    ...cfg,
    logo_data_url: sanitizeLogoDataUrl(cfg?.logo_data_url),
    signature_data_url: sanitizeLogoDataUrl(cfg?.signature_data_url),
    data_dir: 'Browser Offline SQLite (IndexedDB)',
    db_path: 'clinic.db (Browser IndexedDB SQLite)',
  };
}

function queryQueueState(visitDate = getTodayIsoDate()) {
  const cfg = queryOne('SELECT avg_consult_mins FROM clinic_config WHERE id = 1') || { avg_consult_mins: 10 };
  const entries = queryAll(
    `SELECT q.*, p.full_name, p.mobile, p.age, p.gender, p.allergies
     FROM queue_tokens q
     JOIN patients p ON p.id = q.patient_id
     WHERE q.visit_date = ?
     ORDER BY q.token_number ASC`,
    [visitDate]
  );
  const nowServing = entries.find((e) => e.status === 'SERVING') || null;
  const waitingList = entries.filter((e) => e.status === 'WAITING');
  const completedCount = entries.filter((e) => e.status === 'COMPLETED' || e.status === 'BILLED').length;
  const skippedCount = entries.filter((e) => e.status === 'SKIPPED').length;
  return {
    date: visitDate,
    entries,
    nowServing,
    waitingList,
    completedCount,
    skippedCount,
    avgConsultMins: Number(cfg.avg_consult_mins) || 10,
  };
}

function notifyQueueChange() {
  const state = queryQueueState();
  queueListeners.forEach((cb) => cb(state));
  getChannel()?.postMessage({ type: 'queue' });
  return state;
}

function notifyConfigChange() {
  const cfg = queryConfig();
  configListeners.forEach((cb) => cb(cfg));
  getChannel()?.postMessage({ type: 'config' });
  return cfg;
}

function notifyTvAnnounce(tokenEntry, force = false) {
  if (!tokenEntry?.token_number) return;
  const payload = {
    announceId: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
    id: tokenEntry.id || null,
    token_number: tokenEntry.token_number,
    force: Boolean(force),
  };
  announceListeners.forEach((cb) => cb(payload));
  getChannel()?.postMessage({ type: 'tv:announce', payload });
}

function triggerBrowserDownload(filename, content, mimeType) {
  const blob = content instanceof Blob ? content : new Blob([content], { type: mimeType });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  URL.revokeObjectURL(url);
}

const browserClinicAPI = {
  isElectron: false,
  async getBootstrapState() {
    await ensureBrowserDb();
    return {
      ok: true,
      mode: 'browser',
      isFirstRun: false,
      isLoopback: true,
      requireSetupClaimCode: false,
      requireDevicePairing: false,
      isDevicePaired: true,
      tlsEnabled: false,
      config: queryConfig(),
      queueState: queryQueueState(),
    };
  },
  getLastBootstrap() {
    return null;
  },
  async setAppMode() {
    return { ok: true, mode: 'browser' };
  },
  async getConfig() {
    await ensureBrowserDb();
    return queryConfig();
  },
  async saveConfig(payload) {
    await ensureBrowserDb();
    if (payload?.logo_data_url && !isValidLogoDataUrl(payload.logo_data_url)) {
      return { ok: false, error: 'INVALID_LOGO' };
    }
    if (payload?.signature_data_url && !isValidLogoDataUrl(payload.signature_data_url)) {
      return { ok: false, error: 'INVALID_SIGNATURE' };
    }
    const currentCfg = queryOne('SELECT installation_code FROM clinic_config WHERE id = 1');
    const keepInstallCode = isValidInstallationCode(currentCfg?.installation_code)
      ? normalizeInstallationCode(currentCfg.installation_code)
      : generateInstallationCode();
    execSql(
      `UPDATE clinic_config SET
        clinic_name_en = ?, clinic_name_mr = ?, doctor_name_en = ?, doctor_name_mr = ?,
        doctor_reg_no = ?, rx_header_extra = ?, rx_footer_note = ?,
        phone = ?, address = ?, consult_fee = ?, avg_consult_mins = ?, logo_data_url = ?, signature_data_url = ?,
        installation_code = ?, is_setup_complete = ?
      WHERE id = 1`,
      [
        String(payload?.clinic_name_en || '').trim().slice(0, 140),
        String(payload?.clinic_name_mr || '').trim().slice(0, 140),
        String(payload?.doctor_name_en || '').trim().slice(0, 140),
        String(payload?.doctor_name_mr || '').trim().slice(0, 140),
        String(payload?.doctor_reg_no || '').trim().slice(0, 80),
        String(payload?.rx_header_extra || '').trim().slice(0, 300),
        String(payload?.rx_footer_note || '').trim().slice(0, 500),
        String(payload?.phone || '').trim().slice(0, 24),
        String(payload?.address || '').trim().slice(0, 240),
        Math.max(0, Number(payload?.consult_fee) || 300),
        Math.max(1, Math.min(120, Number(payload?.avg_consult_mins) || 10)),
        sanitizeLogoDataUrl(payload?.logo_data_url || ''),
        sanitizeLogoDataUrl(payload?.signature_data_url || ''),
        keepInstallCode,
        payload?.is_setup_complete ? 1 : 0,
      ]
    );
    const persisted = await flushBrowserPersist();
    if (!persisted.ok) {
      return { ok: false, error: 'BROWSER_STORAGE_FAILED' };
    }
    return { ok: true, ...notifyConfigChange() };
  },
  async verifyPin(pin) {
    await ensureBrowserDb();
    const now = Date.now();
    if (browserLoginFailures.lockedUntil > now) {
      return { ok: false, error: 'RATE_LIMITED' };
    }
    const cleanPin = String(pin || '').trim();
    if (!validateStaffPin(cleanPin)) {
      browserLoginFailures.count += 1;
      if (browserLoginFailures.count >= 5) {
        browserLoginFailures.lockedUntil = now + 5 * 60 * 1000;
        browserLoginFailures.count = 0;
        return { ok: false, error: 'RATE_LIMITED' };
      }
      return { ok: false, error: 'INVALID_PIN' };
    }
    const staffRows = queryAll('SELECT id, name, role, pin, COALESCE(must_change_pin, 0) AS must_change_pin FROM staff');
    const matched = staffRows.find((row) => verifyBrowserPin(cleanPin, row.pin));
    if (!matched) {
      browserLoginFailures.count += 1;
      if (browserLoginFailures.count >= 5) {
        browserLoginFailures.lockedUntil = now + 5 * 60 * 1000;
        browserLoginFailures.count = 0;
        return { ok: false, error: 'RATE_LIMITED' };
      }
      return { ok: false, error: 'INVALID_PIN' };
    }
    browserLoginFailures.count = 0;
    browserLoginFailures.lockedUntil = 0;
    if (!String(matched.pin || '').startsWith('sha256$')) {
      execSql('UPDATE staff SET pin = ? WHERE id = ?', [hashBrowserPin(cleanPin), matched.id]);
      await flushBrowserPersist();
    }
    const userObj = {
      id: matched.id,
      name: matched.name,
      role: matched.role,
      must_change_pin: Number(matched.must_change_pin) === 1,
    };
    browserSessionUser = userObj;
    return { ok: true, user: userObj };
  },
  async getSession() {
    await ensureBrowserDb();
    if (!browserSessionUser) return { ok: false, authenticated: false, user: null };
    return { ok: true, authenticated: true, user: browserSessionUser };
  },
  async getStaff() {
    await ensureBrowserDb();
    return queryAll('SELECT id, name, role, COALESCE(must_change_pin, 0) AS must_change_pin, created_at FROM staff ORDER BY id ASC');
  },
  async changeOwnPin(currentPin, newPin) {
    await ensureBrowserDb();
    const check = validateNewStaffPin(newPin);
    if (!check.ok) {
      return { ok: false, error: check.error || 'PIN_TOO_WEAK' };
    }
    const cleanCurrent = String(currentPin || '').trim();
    const rows = queryAll('SELECT id, name, role, pin FROM staff');
    const target = browserSessionUser
      ? rows.find((r) => r.id === browserSessionUser.id && verifyBrowserPin(cleanCurrent, r.pin))
      : rows.find((r) => verifyBrowserPin(cleanCurrent, r.pin));
    if (!target) {
      return { ok: false, error: 'INVALID_CURRENT_PIN' };
    }
    if (verifyBrowserPin(check.pin, target.pin)) {
      return { ok: false, error: 'PIN_MUST_DIFFER' };
    }
    if (rows.some((r) => r.id !== target.id && verifyBrowserPin(check.pin, r.pin))) {
      return { ok: false, error: 'DUPLICATE_PIN' };
    }
    execSql('UPDATE staff SET pin = ?, must_change_pin = 0 WHERE id = ?', [hashBrowserPin(check.pin), target.id]);
    const persisted = await flushBrowserPersist();
    if (!persisted.ok) {
      return { ok: false, error: 'BROWSER_STORAGE_FAILED' };
    }
    const updatedUser = { id: target.id, name: target.name, role: target.role, must_change_pin: false };
    browserSessionUser = updatedUser;
    return { ok: true, user: updatedUser };
  },
  async recoverOwnerPinWithCode(installationCode, newPin) {
    await ensureBrowserDb();
    const now = Date.now();
    if (browserLoginFailures.lockedUntil > now) {
      return {
        ok: false,
        error: 'RATE_LIMITED',
        retryAfterSeconds: Math.max(1, Math.ceil((browserLoginFailures.lockedUntil - now) / 1000)),
      };
    }

    const normalizedInput = normalizeInstallationCode(installationCode);
    const cfg = queryOne('SELECT installation_code FROM clinic_config WHERE id = 1');
    const storedCode = normalizeInstallationCode(cfg?.installation_code);
    const matches =
      isValidInstallationCode(normalizedInput) &&
      isValidInstallationCode(storedCode) &&
      timingSafeHexEqual(normalizedInput, storedCode);

    if (!matches) {
      browserLoginFailures.count += 1;
      if (browserLoginFailures.count >= 5) {
        browserLoginFailures.lockedUntil = now + 5 * 60 * 1000;
        browserLoginFailures.count = 0;
        return { ok: false, error: 'RATE_LIMITED', retryAfterSeconds: 300 };
      }
      return { ok: false, error: 'INVALID_INSTALLATION_CODE' };
    }

    const check = validateNewStaffPin(newPin);
    if (!check.ok) {
      return { ok: false, error: check.error || 'PIN_TOO_WEAK' };
    }

    const nonOwners = queryAll("SELECT id, pin FROM staff WHERE role != 'OWNER'");
    if (nonOwners.some((r) => verifyBrowserPin(check.pin, r.pin))) {
      return { ok: false, error: 'DUPLICATE_PIN' };
    }

    const owner = queryOne("SELECT id, name, role FROM staff WHERE role = 'OWNER' ORDER BY id ASC LIMIT 1");
    if (owner) {
      execSql('UPDATE staff SET pin = ?, must_change_pin = 0 WHERE id = ?', [hashBrowserPin(check.pin), owner.id]);
    } else {
      execSql("INSERT INTO staff (name, role, pin, must_change_pin) VALUES ('Clinic Owner', 'OWNER', ?, 0)", [
        hashBrowserPin(check.pin),
      ]);
    }

    const persisted = await flushBrowserPersist();
    if (!persisted.ok) {
      return { ok: false, error: 'BROWSER_STORAGE_FAILED' };
    }

    browserLoginFailures.count = 0;
    browserLoginFailures.lockedUntil = 0;
    browserSessionUser = null;
    return { ok: true };
  },
  async createPairingCode() {
    return { ok: false, error: 'SERVER_REQUIRED' };
  },
  async redeemPairingCode() {
    return { ok: false, error: 'SERVER_REQUIRED' };
  },
  async listPairedDevices() {
    return { ok: true, paired: [], activeSummary: { pc: 1, tv: 0, mobile: 0, total: 1, devices: [] } };
  },
  async revokePairedDevice() {
    return { ok: true };
  },
  async getSecurityAuditLog() {
    return { ok: true, events: [], warnings: [] };
  },
  async saveStaff(staff) {
    await ensureBrowserDb();
    const s = staff || {};
    const name = String(s.name || '').trim().slice(0, 120);
    const role = ['OWNER', 'DOCTOR', 'RECEPTION', 'PHARMACY'].includes(s.role) ? s.role : 'RECEPTION';
    const pin = String(s.pin || '').trim();
    const staffId = s.id ? Number(s.id) : null;
    if (!name) {
      return { ok: false, error: 'INVALID_STAFF_INPUT' };
    }
    if ((!staffId || pin)) {
      const check = validateNewStaffPin(pin);
      if (!check.ok) {
        return { ok: false, error: check.error };
      }
    }
    if (pin) {
      const existingRows = queryAll('SELECT id, pin FROM staff');
      const conflict = existingRows.find((row) => row.id !== staffId && verifyBrowserPin(pin, row.pin));
      if (conflict) {
        return { ok: false, error: 'DUPLICATE_PIN' };
      }
    }
    if (staffId) {
      if (pin) {
        execSql('UPDATE staff SET name = ?, role = ?, pin = ?, must_change_pin = 0 WHERE id = ?', [
          name,
          role,
          hashBrowserPin(pin),
          staffId,
        ]);
      } else {
        execSql('UPDATE staff SET name = ?, role = ? WHERE id = ?', [name, role, staffId]);
      }
    } else {
      execSql('INSERT INTO staff (name, role, pin, must_change_pin) VALUES (?, ?, ?, 0)', [name, role, hashBrowserPin(pin)]);
    }
    const persisted = await flushBrowserPersist();
    if (!persisted.ok) {
      return { ok: false, error: 'BROWSER_STORAGE_FAILED' };
    }
    return queryAll('SELECT id, name, role, COALESCE(must_change_pin, 0) AS must_change_pin, created_at FROM staff ORDER BY id ASC');
  },
  async deleteStaff(id) {
    await ensureBrowserDb();
    const target = queryOne('SELECT id, role FROM staff WHERE id = ?', [id]);
    if (target && target.role === 'OWNER') {
      const owners = queryOne("SELECT COUNT(*) AS cnt FROM staff WHERE role = 'OWNER'");
      if (owners && owners.cnt <= 1) return { ok: false, error: 'LAST_OWNER' };
    }
    execSql('DELETE FROM staff WHERE id = ?', [id]);
    const persisted = await flushBrowserPersist();
    if (!persisted.ok) {
      return { ok: false, error: 'BROWSER_STORAGE_FAILED' };
    }
    return { ok: true, staff: queryAll('SELECT id, name, role, created_at FROM staff ORDER BY id ASC') };
  },
  async lookupPatientByMobile(mobile) {
    await ensureBrowserDb();
    const patient = queryOne('SELECT * FROM patients WHERE mobile = ?', [String(mobile || '').trim()]);
    if (!patient) return null;
    const pastVisits = getBrowserEnrichedVisits(patient.id);
    const totalCount = queryOne('SELECT COUNT(*) AS cnt FROM queue_tokens WHERE patient_id = ?', [patient.id]);
    return {
      patient,
      totalVisits: totalCount ? totalCount.cnt : pastVisits.length,
      pastVisits,
    };
  },
  async getPatients() {
    await ensureBrowserDb();
    return queryAll(
      `SELECT p.*,
              (SELECT COUNT(*) FROM queue_tokens q WHERE q.patient_id = p.id) AS total_visits,
              (SELECT MAX(visit_date) FROM queue_tokens q WHERE q.patient_id = p.id) AS last_visit_date
       FROM patients p ORDER BY p.id DESC`
    );
  },
  async registerToken(payload) {
    await ensureBrowserDb();
    const mobile = String(payload?.mobile || '').trim();
    const fullName = String(payload?.full_name || '').trim().slice(0, 120);
    if (!validateIndianMobile(mobile)) {
      return { ok: false, error: 'INVALID_MOBILE' };
    }
    if (!fullName) {
      return { ok: false, error: 'NAME_REQUIRED' };
    }
    const visitDate = getTodayIsoDate();
    let patient = queryOne('SELECT * FROM patients WHERE mobile = ?', [mobile]);
    if (patient) {
      execSql('UPDATE patients SET full_name = ?, age = ?, gender = ?, allergies = ? WHERE id = ?', [
        fullName,
        Math.max(0, Math.min(130, Number(payload.age) || 0)),
        payload.gender || 'Male',
        String(payload.allergies || '').slice(0, 240),
        patient.id,
      ]);
      patient = queryOne('SELECT * FROM patients WHERE id = ?', [patient.id]);
    } else {
      execSql('INSERT INTO patients (mobile, full_name, age, gender, allergies) VALUES (?, ?, ?, ?, ?)', [
        mobile,
        fullName,
        Math.max(0, Math.min(130, Number(payload.age) || 0)),
        payload.gender || 'Male',
        String(payload.allergies || '').slice(0, 240),
      ]);
      patient = queryOne('SELECT * FROM patients WHERE mobile = ?', [mobile]);
    }
    const maxRow = queryOne(
      'SELECT COALESCE(MAX(token_number), 0) AS max_token FROM queue_tokens WHERE visit_date = ?',
      [visitDate]
    );
    const nextToken = (maxRow ? Number(maxRow.max_token) : 0) + 1;
    execSql(
      `INSERT INTO queue_tokens (patient_id, token_number, visit_date, complaint, status) VALUES (?, ?, ?, ?, 'WAITING')`,
      [patient.id, nextToken, visitDate, payload.complaint || '']
    );
    const token = queryOne(
      `SELECT q.*, p.full_name, p.mobile, p.age, p.gender, p.allergies
       FROM queue_tokens q JOIN patients p ON p.id = q.patient_id
       WHERE q.visit_date = ? AND q.token_number = ?`,
      [visitDate, nextToken]
    );
    const persisted = await flushBrowserPersist();
    if (!persisted.ok) {
      return { ok: false, error: 'BROWSER_STORAGE_FAILED' };
    }
    const queueState = notifyQueueChange();
    return { token, patient, queueState };
  },
  async getQueueState(visitDate) {
    await ensureBrowserDb();
    return queryQueueState(visitDate || getTodayIsoDate());
  },
  async callNextPatient(targetQueueId = null) {
    await ensureBrowserDb();
    const visitDate = getTodayIsoDate();
    const current = queryOne(
      "SELECT * FROM queue_tokens WHERE visit_date = ? AND status = 'SERVING' ORDER BY token_number ASC LIMIT 1",
      [visitDate]
    );
    if (current) {
      execSql("UPDATE queue_tokens SET status = 'COMPLETED', completed_at = CURRENT_TIMESTAMP WHERE id = ?", [
        current.id,
      ]);
    }
    const next = targetQueueId
      ? queryOne('SELECT * FROM queue_tokens WHERE id = ?', [Number(targetQueueId)])
      : queryOne(
          "SELECT * FROM queue_tokens WHERE visit_date = ? AND status = 'WAITING' ORDER BY token_number ASC LIMIT 1",
          [visitDate]
        );
    if (next) {
      execSql("UPDATE queue_tokens SET status = 'SERVING', called_at = CURRENT_TIMESTAMP WHERE id = ?", [next.id]);
    }
    const queueState = notifyQueueChange();
    if (next) {
      notifyTvAnnounce(next, false);
    }
    return queueState;
  },
  async skipToken(queueId) {
    await ensureBrowserDb();
    execSql("UPDATE queue_tokens SET status = 'SKIPPED' WHERE id = ?", [queueId]);
    return notifyQueueChange();
  },
  async requeueToken(queueId) {
    await ensureBrowserDb();
    execSql("UPDATE queue_tokens SET status = 'WAITING' WHERE id = ?", [queueId]);
    return notifyQueueChange();
  },
  async completeToken(queueId) {
    await ensureBrowserDb();
    execSql("UPDATE queue_tokens SET status = 'COMPLETED', completed_at = CURRENT_TIMESTAMP WHERE id = ?", [queueId]);
    return notifyQueueChange();
  },
  async selectServingToken(queueId) {
    await ensureBrowserDb();
    const visitDate = getTodayIsoDate();
    const active = queryAll("SELECT id FROM queue_tokens WHERE visit_date = ? AND status = 'SERVING'", [visitDate]);
    for (const row of active) {
      if (row.id !== queueId) {
        execSql("UPDATE queue_tokens SET status = 'WAITING' WHERE id = ?", [row.id]);
      }
    }
    execSql("UPDATE queue_tokens SET status = 'SERVING', called_at = CURRENT_TIMESTAMP WHERE id = ?", [queueId]);
    const selected = queryOne('SELECT id, token_number FROM queue_tokens WHERE id = ?', [queueId]);
    const queueState = notifyQueueChange();
    if (selected) {
      notifyTvAnnounce(selected, false);
    }
    return queueState;
  },
  async getPatientPastVisits(patientId) {
    await ensureBrowserDb();
    return getBrowserEnrichedVisits(Number(patientId));
  },
  async getRxTemplates() {
    await ensureBrowserDb();
    ensureBrowserRxTemplatesTable();
    return queryAll('SELECT * FROM rx_templates ORDER BY id DESC');
  },
  async saveRxTemplate(payload) {
    await ensureBrowserDb();
    ensureBrowserRxTemplatesTable();
    const name = String(payload?.name || '').trim().slice(0, 120);
    const diagnosis = String(payload?.diagnosis || '').trim().slice(0, 240);
    const advice = String(payload?.advice || '').trim().slice(0, 500);
    const followupDays = Math.max(0, Math.min(365, Number(payload?.followup_days) || 0));
    const meds = (Array.isArray(payload?.medicines) ? payload.medicines : [])
      .filter((m) => m && typeof m === 'object' && String(m.medicine_name || '').trim())
      .map((m) => ({
        medicine_name: String(m.medicine_name).trim(),
        dosage: String(m.dosage || '1-0-1').trim() || '1-0-1',
        timing: String(m.timing || 'after_food').trim() || 'after_food',
        duration_days: Math.max(1, Number(m.duration_days) || 1),
        qty: Math.max(1, Number(m.qty) || 1),
      }));
    if (!name || meds.length === 0) {
      return { ok: false, error: 'INVALID_TEMPLATE' };
    }
    if (payload.id) {
      execSql(
        `UPDATE rx_templates SET name = ?, diagnosis = ?, medicines_json = ?, advice = ?, followup_days = ? WHERE id = ?`,
        [name, diagnosis, JSON.stringify(meds), advice, followupDays, Number(payload.id)]
      );
    } else {
      execSql(
        `INSERT INTO rx_templates (name, diagnosis, medicines_json, advice, followup_days) VALUES (?, ?, ?, ?, ?)`,
        [name, diagnosis, JSON.stringify(meds), advice, followupDays]
      );
    }
    const persisted = await flushBrowserPersist();
    if (!persisted.ok) {
      return { ok: false, error: 'BROWSER_STORAGE_FAILED' };
    }
    const templates = queryAll('SELECT * FROM rx_templates ORDER BY id DESC');
    return { ok: true, template: templates[0] || null, templates };
  },
  async deleteRxTemplate(id) {
    await ensureBrowserDb();
    ensureBrowserRxTemplatesTable();
    execSql('DELETE FROM rx_templates WHERE id = ?', [Number(id)]);
    const persisted = await flushBrowserPersist();
    if (!persisted.ok) {
      return { ok: false, error: 'BROWSER_STORAGE_FAILED' };
    }
    return { ok: true, templates: queryAll('SELECT * FROM rx_templates ORDER BY id DESC') };
  },
  async getConsultationDetails(queueId) {
    await ensureBrowserDb();
    const qId = Number(queueId);
    if (!Number.isInteger(qId) || qId <= 0) return null;
    const queueEntry = queryOne(
      `SELECT q.*, p.full_name, p.mobile, p.age, p.gender, p.allergies
       FROM queue_tokens q JOIN patients p ON p.id = q.patient_id WHERE q.id = ?`,
      [qId]
    );
    if (!queueEntry) return null;
    const pastVisits = getBrowserEnrichedVisits(queueEntry.patient_id);
    const existingRx = queryOne('SELECT * FROM prescriptions WHERE queue_id = ?', [qId]);
    const medicines = queryAll('SELECT * FROM medicines ORDER BY name ASC');
    return { queueEntry, pastVisits, existingRx, medicines };
  },
  async saveConsultation(payload) {
    await ensureBrowserDb();
    const queueId = payload?.queue_id ? Number(payload.queue_id) : null;
    const patientId = Number(payload?.patient_id);
    if (!patientId) {
      return { ok: false, error: 'INVALID_PAYLOAD' };
    }
    const today = getTodayIsoDate();
    const visitDate = /^\d{4}-\d{2}-\d{2}$/.test(String(payload.visit_date || '').trim())
      ? String(payload.visit_date).trim()
      : today;
    const followupDays = Math.max(0, Number(payload.followup_days) || 0);
    let followupDate = '';
    if (followupDays > 0) {
      const dt = new Date(`${visitDate}T00:00:00`);
      dt.setDate(dt.getDate() + followupDays);
      followupDate = getTodayIsoDate(dt);
    }

    const existingRx = queueId ? queryOne('SELECT * FROM prescriptions WHERE queue_id = ?', [queueId]) : null;
    if (existingRx && Number(existingRx.is_locked) === 1) {
      return { ok: false, error: 'PRESCRIPTION_LOCKED_AFTER_BILLING' };
    }
    if (queueId) {
      const activeBill = queryOne(
        "SELECT id FROM bills WHERE queue_id = ? AND COALESCE(voided_at, '') = '' LIMIT 1",
        [queueId]
      );
      if (activeBill) {
        return { ok: false, error: 'PRESCRIPTION_LOCKED_AFTER_BILLING' };
      }
    }

    const snapshotBytes = dbInstance.export();
    try {
      dbInstance.run('BEGIN TRANSACTION');
      if (existingRx) {
        const prevBatches = parseMedicinesJson(existingRx.dispensed_batches || '[]');
        let restoredFromBatches = false;
        if (existingRx.dispensed_batches) {
          try {
            const rawBatches = JSON.parse(existingRx.dispensed_batches);
            if (Array.isArray(rawBatches) && rawBatches.length > 0) {
              restoredFromBatches = true;
              for (const b of rawBatches) {
                const q = Math.max(0, Math.round(Number(b.qty) || 0));
                if (b.medicine_id && q > 0) {
                  dbInstance.run('UPDATE medicines SET stock_qty = stock_qty + ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?', [q, Number(b.medicine_id)]);
                }
              }
            }
          } catch {
            // ignore parse error
          }
        }
        if (!restoredFromBatches) {
          void prevBatches;
          const legacyLines = parseMedicinesJson(existingRx.medicines_json || '[]');
          for (const oldMed of legacyLines) {
            if (oldMed.dispense_from_clinic === false) continue;
            const inv = queryOne('SELECT id FROM medicines WHERE LOWER(name) = LOWER(?) LIMIT 1', [oldMed.medicine_name]);
            if (inv) {
              dbInstance.run('UPDATE medicines SET stock_qty = stock_qty + ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?', [
                Math.max(1, Math.round(Number(oldMed.qty) || 1)),
                inv.id,
              ]);
            }
          }
        }
      }

      const rawMeds = Array.isArray(payload.medicines) ? payload.medicines : [];
      const normalizedMeds = [];
      const dispensedBatches = [];
      let calculatedMedCharges = 0;

      for (const raw of rawMeds) {
        const medName = String(raw?.medicine_name || '').trim();
        if (!medName) continue;
        const dosageStr = String(raw.dosage || '1-0-1').trim() || '1-0-1';
        const timingStr = String(raw.timing || 'after_food').trim() || 'after_food';
        const durDays = Math.max(1, Math.round(Number(raw.duration_days) || 1));
        const qty = Math.max(1, Math.round(Number(raw.qty) || 1));
        const allBatches = queryAll('SELECT * FROM medicines WHERE LOWER(name) = LOWER(?) ORDER BY expiry_date ASC, id ASC', [medName]);
        const dispenseFromClinic =
          raw.dispense_from_clinic !== undefined ? Boolean(raw.dispense_from_clinic) : allBatches.length > 0;

        if (!dispenseFromClinic) {
          normalizedMeds.push({
            medicine_id: null,
            medicine_name: medName,
            dosage: dosageStr,
            timing: timingStr,
            duration_days: durDays,
            qty,
            dispense_from_clinic: false,
            unit_price: 0,
            line_total: 0,
          });
          continue;
        }

        if (allBatches.length === 0) {
          dbInstance.run('ROLLBACK');
          return { ok: false, error: 'MEDICINE_NOT_IN_STOCK', medicineName: medName, available: 0, requested: qty };
        }
        const validBatches = allBatches.filter((b) => !b.expiry_date || b.expiry_date >= today);
        if (validBatches.length === 0) {
          dbInstance.run('ROLLBACK');
          return { ok: false, error: 'EXPIRED_BATCH', medicineName: medName, available: 0, requested: qty };
        }
        const totalAvail = validBatches.reduce((sum, b) => sum + Math.max(0, Number(b.stock_qty) || 0), 0);
        if (totalAvail < qty) {
          dbInstance.run('ROLLBACK');
          return { ok: false, error: 'INSUFFICIENT_STOCK', medicineName: medName, available: totalAvail, requested: qty };
        }

        let rem = qty;
        let lineTotal = 0;
        let primaryId = null;
        for (const batch of validBatches) {
          if (rem <= 0) break;
          const avail = Math.max(0, Number(batch.stock_qty) || 0);
          if (avail <= 0) continue;
          const take = Math.min(avail, rem);
          if (!primaryId) primaryId = batch.id;
          const unitPrice = getUnitMrp(batch);
          dbInstance.run('UPDATE medicines SET stock_qty = stock_qty - ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?', [take, batch.id]);
          dispensedBatches.push({ medicine_id: batch.id, batch_no: batch.batch_no, qty: take, unit_price: unitPrice });
          lineTotal += unitPrice * take;
          rem -= take;
        }
        const roundedLineTotal = Math.round(lineTotal * 100) / 100;
        calculatedMedCharges += roundedLineTotal;
        normalizedMeds.push({
          medicine_id: primaryId,
          medicine_name: medName,
          dosage: dosageStr,
          timing: timingStr,
          duration_days: durDays,
          qty,
          dispense_from_clinic: true,
          unit_price: Math.round((roundedLineTotal / qty) * 100) / 100,
          line_total: roundedLineTotal,
        });
      }

      const roundedMedCharges = Math.round(calculatedMedCharges * 100) / 100;
      let rxId;
      if (existingRx) {
        dbInstance.run(
          `UPDATE prescriptions SET visit_date = ?, bp = ?, pulse = ?, temp = ?, weight = ?, spo2 = ?, diagnosis = ?,
           medicines_json = ?, dispensed_batches = ?, advice = ?, rx_note = ?, followup_days = ?, followup_date = ?, medicine_charges = ?
           WHERE id = ?`,
          [
            visitDate,
            String(payload.bp || ''),
            String(payload.pulse || ''),
            String(payload.temp || ''),
            String(payload.weight || ''),
            String(payload.spo2 || ''),
            String(payload.diagnosis || ''),
            JSON.stringify(normalizedMeds),
            JSON.stringify(dispensedBatches),
            String(payload.advice || ''),
            String(payload.rx_note || '').trim().slice(0, 600),
            followupDays,
            followupDate,
            roundedMedCharges,
            existingRx.id,
          ]
        );
        rxId = existingRx.id;
      } else {
        dbInstance.run(
          `INSERT INTO prescriptions (
            queue_id, patient_id, visit_date, bp, pulse, temp, weight, spo2,
            diagnosis, medicines_json, dispensed_batches, advice, rx_note, followup_days, followup_date, medicine_charges
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          [
            queueId,
            patientId,
            visitDate,
            String(payload.bp || ''),
            String(payload.pulse || ''),
            String(payload.temp || ''),
            String(payload.weight || ''),
            String(payload.spo2 || ''),
            String(payload.diagnosis || ''),
            JSON.stringify(normalizedMeds),
            JSON.stringify(dispensedBatches),
            String(payload.advice || ''),
            String(payload.rx_note || '').trim().slice(0, 600),
            followupDays,
            followupDate,
            roundedMedCharges,
          ]
        );
        const inserted = queryOne('SELECT id FROM prescriptions ORDER BY id DESC LIMIT 1');
        rxId = inserted ? inserted.id : null;
      }
      if (queueId) {
        dbInstance.run("UPDATE queue_tokens SET status = 'COMPLETED', completed_at = CURRENT_TIMESTAMP WHERE id = ?", [
          queueId,
        ]);
      }
      dbInstance.run('COMMIT');
      persistBrowserDb();
      const persisted = await flushBrowserPersist();
      if (!persisted.ok) {
        return { ok: false, error: 'BROWSER_STORAGE_FAILED' };
      }
      const prescription = queryOne('SELECT * FROM prescriptions WHERE id = ?', [rxId]);
      const queueState = notifyQueueChange();
      return { ok: true, rxId, prescription, medicineCharges: roundedMedCharges, queueState };
    } catch (err) {
      try {
        dbInstance.run('ROLLBACK');
      } catch {
        dbInstance = new SQLRef.Database(snapshotBytes);
      }
      return { ok: false, error: err?.message || 'SAVE_CONSULT_FAILED' };
    }
  },
  async getMedicines() {
    await ensureBrowserDb();
    return queryAll('SELECT * FROM medicines ORDER BY name ASC');
  },
  async saveMedicine(med) {
    await ensureBrowserDb();
    const m = med || {};
    const name = String(m.name || '').trim();
    const batchNo = String(m.batch_no || '').trim();
    const expiryDate = String(m.expiry_date || '').trim();
    if (!name || !batchNo || !isValidIsoDate(expiryDate)) {
      return { ok: false, error: 'INVALID_MEDICINE' };
    }
    const unitsPerPack = Math.max(1, Math.min(1000, Math.round(Number(m.units_per_pack) || 1)));
    if (m.id) {
      execSql(
        `UPDATE medicines SET name = ?, batch_no = ?, expiry_date = ?, stock_qty = ?, min_stock = ?, mrp = ?, units_per_pack = ?, supplier = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?`,
        [
          name,
          batchNo,
          expiryDate,
          Math.max(0, Number(m.stock_qty) || 0),
          Math.max(0, Number(m.min_stock) || 15),
          Math.max(0, Number(m.mrp) || 0),
          unitsPerPack,
          String(m.supplier || '').trim(),
          Number(m.id),
        ]
      );
    } else {
      execSql(
        `INSERT INTO medicines (name, batch_no, expiry_date, stock_qty, min_stock, mrp, units_per_pack, supplier) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          name,
          batchNo,
          expiryDate,
          Math.max(0, Number(m.stock_qty) || 0),
          Math.max(0, Number(m.min_stock) || 15),
          Math.max(0, Number(m.mrp) || 0),
          unitsPerPack,
          String(m.supplier || '').trim(),
        ]
      );
    }
    const persisted = await flushBrowserPersist();
    if (!persisted.ok) {
      return { ok: false, error: 'BROWSER_STORAGE_FAILED' };
    }
    return queryAll('SELECT * FROM medicines ORDER BY name ASC');
  },
  async deleteMedicine(id) {
    await ensureBrowserDb();
    execSql('DELETE FROM medicines WHERE id = ?', [id]);
    const persisted = await flushBrowserPersist();
    if (!persisted.ok) {
      return { ok: false, error: 'BROWSER_STORAGE_FAILED' };
    }
    return queryAll('SELECT * FROM medicines ORDER BY name ASC');
  },
  async getPendingBills() {
    await ensureBrowserDb();
    const visitDate = getTodayIsoDate();
    const cfg = queryOne('SELECT consult_fee FROM clinic_config WHERE id = 1') || { consult_fee: 300 };
    const rows = queryAll(
      `SELECT q.id AS queue_id, q.token_number, q.visit_date, q.complaint, q.patient_id,
              p.full_name, p.mobile,
              rx.id AS prescription_id, rx.diagnosis, rx.medicine_charges
       FROM queue_tokens q
       JOIN patients p ON p.id = q.patient_id
       LEFT JOIN prescriptions rx ON rx.queue_id = q.id
       WHERE q.visit_date = ? AND q.status = 'COMPLETED'
         AND NOT EXISTS (SELECT 1 FROM bills b WHERE b.queue_id = q.id AND COALESCE(b.voided_at, '') = '')
       ORDER BY q.token_number ASC`,
      [visitDate]
    );
    return rows.map((r) => ({
      ...r,
      default_consult_fee: Number(cfg.consult_fee) || 300,
      medicine_charges: Number(r.medicine_charges) || 0,
    }));
  },
  async createBill(payload) {
    await ensureBrowserDb();
    const patientId = Number(payload?.patient_id);
    if (!Number.isInteger(patientId) || patientId <= 0) {
      return { ok: false, error: 'INVALID_PATIENT' };
    }
    const queueId = payload.queue_id ? Number(payload.queue_id) : null;
    if (queueId) {
      const existingBill = queryOne(
        "SELECT id FROM bills WHERE queue_id = ? AND COALESCE(voided_at, '') = '' LIMIT 1",
        [queueId]
      );
      if (existingBill) {
        return { ok: false, error: 'DUPLICATE_BILL' };
      }
    }
    const billDate = getTodayIsoDate();
    const consultFee = Number(payload.consult_fee);
    if (!Number.isFinite(consultFee) || consultFee < 0) {
      return { ok: false, error: 'INVALID_CONSULT_FEE' };
    }
    let medicineCharges = Math.max(0, Number(payload.medicine_charges) || 0);
    let billItemsJson = '[]';
    if (payload.prescription_id) {
      const rx = queryOne('SELECT * FROM prescriptions WHERE id = ?', [Number(payload.prescription_id)]);
      if (rx) {
        if (payload.medicine_charges === undefined) {
          medicineCharges = Math.max(0, Number(rx.medicine_charges) || 0);
        }
        billItemsJson = rx.medicines_json || '[]';
      }
    }
    const discount = Number(payload.discount) || 0;
    const subtotal = consultFee + medicineCharges;
    if (discount < 0 || discount > subtotal) {
      return { ok: false, error: 'INVALID_DISCOUNT', subtotal, discount };
    }
    const { grandTotal } = calculateBillTotal(consultFee, medicineCharges, discount);
    execSql(
      `INSERT INTO bills (queue_id, prescription_id, patient_id, bill_date, consult_fee, medicine_charges, discount, total_amount, payment_mode, bill_items_json)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        queueId,
        payload.prescription_id || null,
        patientId,
        billDate,
        consultFee,
        medicineCharges,
        discount,
        grandTotal,
        payload.payment_mode || 'Cash',
        billItemsJson,
      ]
    );
    if (payload.prescription_id) {
      execSql('UPDATE prescriptions SET is_locked = 1 WHERE id = ?', [Number(payload.prescription_id)]);
    }
    if (queueId) {
      execSql("UPDATE queue_tokens SET status = 'BILLED' WHERE id = ?", [queueId]);
      execSql('UPDATE prescriptions SET is_locked = 1 WHERE queue_id = ?', [queueId]);
    }
    const persisted = await flushBrowserPersist();
    if (!persisted.ok) {
      return { ok: false, error: 'BROWSER_STORAGE_FAILED' };
    }
    const bill = queryOne(
      `SELECT b.*, p.full_name, p.mobile FROM bills b JOIN patients p ON p.id = b.patient_id ORDER BY b.id DESC LIMIT 1`
    );
    const queueState = notifyQueueChange();
    return { ok: true, bill, queueState };
  },
  async voidBill(billId, reason) {
    await ensureBrowserDb();
    const id = Number(billId);
    const cleanReason = String(reason || '').trim();
    if (!cleanReason) {
      return { ok: false, error: 'VOID_REASON_REQUIRED' };
    }
    const existing = queryOne('SELECT * FROM bills WHERE id = ?', [id]);
    if (!existing) return { ok: false, error: 'NOT_FOUND' };
    if (existing.voided_at) return { ok: false, error: 'ALREADY_VOIDED' };
    const ts = new Date().toISOString();
    execSql('UPDATE bills SET voided_at = ?, void_reason = ? WHERE id = ?', [ts, cleanReason.slice(0, 240), id]);
    if (existing.queue_id) {
      execSql("UPDATE queue_tokens SET status = 'COMPLETED' WHERE id = ? AND status = 'BILLED'", [existing.queue_id]);
      execSql('UPDATE prescriptions SET is_locked = 0 WHERE queue_id = ?', [existing.queue_id]);
    }
    const bill = queryOne('SELECT b.*, p.full_name, p.mobile FROM bills b JOIN patients p ON p.id = b.patient_id WHERE b.id = ?', [id]);
    const queueState = notifyQueueChange();
    return { ok: true, bill, queueState };
  },
  async getTodayBillsAndSummary(date) {
    await ensureBrowserDb();
    const targetDate = date || getTodayIsoDate();
    const bills = queryAll(
      `SELECT b.*, p.full_name, p.mobile FROM bills b JOIN patients p ON p.id = b.patient_id WHERE b.bill_date = ? ORDER BY b.id DESC`,
      [targetDate]
    );
    let totalCollected = 0;
    let cashCollected = 0;
    let upiCollected = 0;
    let billsCount = 0;
    for (const b of bills) {
      if (b.voided_at) continue;
      billsCount += 1;
      const amt = Number(b.total_amount) || 0;
      totalCollected += amt;
      if (b.payment_mode === 'Cash') cashCollected += amt;
      else upiCollected += amt;
    }
    return {
      bills,
      summary: {
        totalCollected: Math.round(totalCollected * 100) / 100,
        cashCollected: Math.round(cashCollected * 100) / 100,
        upiCollected: Math.round(upiCollected * 100) / 100,
        billsCount,
      },
    };
  },
  async getFollowups() {
    await ensureBrowserDb();
    return queryAll(
      `SELECT rx.id, rx.patient_id, rx.visit_date, rx.diagnosis, rx.followup_days, rx.followup_date, rx.followup_reminded,
              p.full_name, p.mobile
       FROM prescriptions rx JOIN patients p ON p.id = rx.patient_id
       WHERE rx.followup_days > 0 AND rx.followup_date != ''
       ORDER BY rx.followup_date ASC`
    );
  },
  async markFollowupReminded(rxId) {
    await ensureBrowserDb();
    execSql('UPDATE prescriptions SET followup_reminded = 1 WHERE id = ?', [rxId]);
    return { ok: true };
  },
  async getDailySummary(date) {
    await ensureBrowserDb();
    const targetDate = date || getTodayIsoDate();
    const seen = queryOne(
      "SELECT COUNT(*) AS cnt FROM queue_tokens WHERE visit_date = ? AND status IN ('COMPLETED', 'BILLED', 'SERVING')",
      [targetDate]
    );
    const rxCount = queryOne('SELECT COUNT(*) AS cnt FROM prescriptions WHERE visit_date = ?', [targetDate]);
    const bills = queryAll("SELECT total_amount, payment_mode FROM bills WHERE bill_date = ? AND COALESCE(voided_at, '') = ''", [targetDate]);
    let totalRevenue = 0;
    let cashRevenue = 0;
    let upiRevenue = 0;
    for (const b of bills) {
      const amt = Number(b.total_amount) || 0;
      totalRevenue += amt;
      if (b.payment_mode === 'Cash') cashRevenue += amt;
      else upiRevenue += amt;
    }
    return {
      date: targetDate,
      patientsSeen: seen ? seen.cnt : 0,
      prescriptionsCount: rxCount ? rxCount.cnt : 0,
      totalRevenue,
      cashRevenue,
      upiRevenue,
    };
  },
  async getOwnerAnalytics() {
    await ensureBrowserDb();
    const dailyFootfall7d = [];
    for (let i = 6; i >= 0; i -= 1) {
      const dt = new Date();
      dt.setDate(dt.getDate() - i);
      const iso = getTodayIsoDate(dt);
      const row = queryOne('SELECT COUNT(*) AS cnt FROM queue_tokens WHERE visit_date = ?', [iso]);
      const rev = queryOne("SELECT COALESCE(SUM(total_amount), 0) AS total FROM bills WHERE bill_date = ? AND COALESCE(voided_at, '') = ''", [iso]);
      dailyFootfall7d.push({
        date: iso,
        label: iso.slice(5),
        patients: row ? Number(row.cnt) : 0,
        revenue: rev ? Number(rev.total) : 0,
      });
    }
    const allBills = queryAll("SELECT consult_fee, medicine_charges, total_amount, payment_mode FROM bills WHERE COALESCE(voided_at, '') = ''");
    let consultTotal = 0;
    let medTotal = 0;
    let cashTotal = 0;
    let upiTotal = 0;
    for (const b of allBills) {
      consultTotal += Number(b.consult_fee) || 0;
      medTotal += Number(b.medicine_charges) || 0;
      if (b.payment_mode === 'Cash') cashTotal += Number(b.total_amount) || 0;
      else upiTotal += Number(b.total_amount) || 0;
    }
    const rxRows = queryAll('SELECT medicines_json FROM prescriptions');
    const medCounts = {};
    for (const r of rxRows) {
      try {
        const list = JSON.parse(r.medicines_json || '[]');
        for (const item of list) {
          const name = item.medicine_name || 'Unknown';
          medCounts[name] = (medCounts[name] || 0) + 1;
        }
      } catch {
        // ignore
      }
    }
    const topMedicines = Object.entries(medCounts)
      .map(([name, count]) => ({ name, count }))
      .sort((a, b) => b.count - a.count)
      .slice(0, 8);
    const branchReports = queryAll('SELECT * FROM branch_reports ORDER BY id DESC');
    return {
      dailyFootfall7d,
      revenueSplit: { consultTotal, medTotal, cashTotal, upiTotal },
      topMedicines,
      branchReports,
    };
  },
  async getBillsHistory() {
    await ensureBrowserDb();
    return queryAll(
      `SELECT id, bill_date, consult_fee, medicine_charges, discount, total_amount, payment_mode
       FROM bills
       WHERE COALESCE(voided_at, '') = ''
       ORDER BY bill_date DESC, id DESC`
    );
  },
  async globalSearch(query = '', role = 'OWNER') {
    await ensureBrowserDb();
    const patients = queryAll(
      `SELECT p.*,
              (SELECT COUNT(*) FROM queue_tokens q WHERE q.patient_id = p.id) AS total_visits,
              (SELECT MAX(visit_date) FROM queue_tokens q WHERE q.patient_id = p.id) AS last_visit_date
       FROM patients p
       ORDER BY p.id DESC`
    );
    const medicines = queryAll('SELECT * FROM medicines ORDER BY name ASC');
    const bills = queryAll(
      `SELECT b.*, p.full_name, p.mobile
       FROM bills b
       JOIN patients p ON p.id = b.patient_id
       ORDER BY b.bill_date DESC, b.id DESC`
    );
    return filterGlobalSearchResults({ query, patients, medicines, bills, role });
  },
  async importBranchReport(jsonStr) {
    await ensureBrowserDb();
    const raw = String(jsonStr || '{}');
    if (raw.length > 256 * 1024) {
      return { ok: false, error: 'FILE_TOO_LARGE' };
    }
    try {
      const parsed = JSON.parse(raw);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        return { ok: false, error: 'INVALID_JSON' };
      }
      execSql(
        'INSERT INTO branch_reports (branch_name, report_date, total_patients, total_revenue, raw_json) VALUES (?, ?, ?, ?, ?)',
        [
          String(parsed.branch_name || 'Branch Clinic').trim().slice(0, 120),
          String(parsed.report_date || getTodayIsoDate()).trim().slice(0, 20),
          Math.max(0, Number(parsed.total_patients) || 0),
          Math.max(0, Number(parsed.total_revenue) || 0),
          raw,
        ]
      );
      return queryAll('SELECT * FROM branch_reports ORDER BY id DESC');
    } catch {
      return { ok: false, error: 'INVALID_JSON' };
    }
  },
  async exportCsv(type) {
    await ensureBrowserDb();
    let csv = '';
    const stamp = getTodayIsoDate();
    if (type === 'patients') {
      const rows = queryAll('SELECT id, mobile, full_name, age, gender, allergies, created_at FROM patients ORDER BY id DESC');
      csv = buildCsvWithBom(
        ['ID', 'Mobile', 'Full Name', 'Age', 'Gender', 'Allergies', 'Registered At'],
        rows.map((r) => [r.id, r.mobile, r.full_name, r.age, r.gender, r.allergies, r.created_at])
      );
    } else if (type === 'prescriptions') {
      const rows = queryAll(
        `SELECT rx.id, rx.visit_date, p.full_name, p.mobile, rx.diagnosis, rx.bp, rx.temp, rx.medicines_json, rx.advice, rx.followup_days
         FROM prescriptions rx JOIN patients p ON p.id = rx.patient_id ORDER BY rx.id DESC`
      );
      csv = buildCsvWithBom(
        ['ID', 'Visit Date', 'Patient Name', 'Mobile', 'Diagnosis', 'BP', 'Temp', 'Medicines', 'Advice', 'Followup Days'],
        rows.map((r) => [r.id, r.visit_date, r.full_name, r.mobile, r.diagnosis, r.bp, r.temp, r.medicines_json, r.advice, r.followup_days])
      );
    } else if (type === 'stock') {
      const rows = queryAll('SELECT id, name, batch_no, expiry_date, stock_qty, min_stock, mrp, supplier FROM medicines ORDER BY name ASC');
      csv = buildCsvWithBom(
        ['ID', 'Medicine Name', 'Batch No', 'Expiry Date', 'Stock Qty', 'Min Stock', 'MRP (INR)', 'Supplier'],
        rows.map((r) => [r.id, r.name, r.batch_no, r.expiry_date, r.stock_qty, r.min_stock, r.mrp, r.supplier])
      );
    } else {
      const rows = queryAll(
        `SELECT b.id, b.bill_date, p.full_name, p.mobile, b.consult_fee, b.medicine_charges, b.discount, b.total_amount, b.payment_mode
         FROM bills b JOIN patients p ON p.id = b.patient_id ORDER BY b.id DESC`
      );
      csv = buildCsvWithBom(
        ['Bill ID', 'Date', 'Patient Name', 'Mobile', 'Consult Fee', 'Medicine Charges', 'Discount', 'Total Amount', 'Payment Mode'],
        rows.map((r) => [r.id, r.bill_date, r.full_name, r.mobile, r.consult_fee, r.medicine_charges, r.discount, r.total_amount, r.payment_mode])
      );
    }
    triggerBrowserDownload(`clinic-${type}-${stamp}.csv`, csv, 'text/csv;charset=utf-8;');
    return { ok: true, filePath: `clinic-${type}-${stamp}.csv`, csv };
  },
  async createBackup() {
    await ensureBrowserDb();
    const bytes = dbInstance.export();
    const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
    const filename = `clinic-backup-${stamp}.db`;
    triggerBrowserDownload(filename, new Blob([bytes], { type: 'application/octet-stream' }));
    return { ok: true, filePath: filename };
  },
  async backupToCustomFolder() {
    return this.createBackup();
  },
  async restoreBackup(fileBytes) {
    await ensureBrowserDb();
    if (!fileBytes) return { ok: false, canceled: true };
    try {
      const bytes = new Uint8Array(fileBytes);
      if (bytes.length > MAX_RESTORE_BYTES) return { ok: false, error: 'FILE_TOO_LARGE' };
      if (bytes.length < 16) return { ok: false, error: 'INVALID_DB' };
      const candidate = new SQLRef.Database(bytes);
      if (!hasRequiredBrowserTables(candidate)) {
        candidate.close();
        return { ok: false, error: 'INVALID_DB' };
      }
      dbInstance = candidate;
      migrateBrowserStaffPins();
      persistBrowserDb();
      const persisted = await flushBrowserPersist();
      if (!persisted.ok) {
        return { ok: false, error: 'BROWSER_STORAGE_FAILED' };
      }
      notifyQueueChange();
      notifyConfigChange();
      return { ok: true };
    } catch {
      return { ok: false, error: 'INVALID_DB' };
    }
  },
  async openDataFolder() {
    return { ok: true, dataDir: 'Browser Offline SQLite (IndexedDB)' };
  },
  async getNetworkInfo() {
    return {
      ok: true,
      isElectron: false,
      lanUrls: [],
      currentOrigin: typeof window !== 'undefined' ? window.location.origin : '',
      devices: { pc: 1, tv: 0, mobile: 0, total: 1, devices: [] },
    };
  },
  async getPublicMirror(mirrorId) {
    return serverClinicAPI.getPublicMirror(mirrorId);
  },
  async getRelayPrefs() {
    return { ok: true, enabled: false, relayUrl: '', mirrorId: '' };
  },
  async setRelayPrefs() {
    return { ok: false, error: 'SERVER_REQUIRED' };
  },
  async testRelayPush() {
    return { ok: false, error: 'SERVER_REQUIRED' };
  },
  async announceTv() {
    await ensureBrowserDb();
    const state = queryQueueState();
    const target = state?.nowServing || null;
    if (target) {
      notifyTvAnnounce(target, true);
    }
    return { ok: Boolean(target), nowServing: target };
  },
  async signOut() {
    browserSessionUser = null;
    return { ok: true };
  },
  async printCurrentPage() {
    window.print();
    return { ok: true };
  },
  async savePrescriptionPdf() {
    window.print();
    return { ok: true };
  },
  onQueueUpdated(cb) {
    getChannel();
    queueListeners.add(cb);
    return () => queueListeners.delete(cb);
  },
  onConfigUpdated(cb) {
    getChannel();
    configListeners.add(cb);
    return () => configListeners.delete(cb);
  },
  onTvAnnounce(cb) {
    getChannel();
    announceListeners.add(cb);
    return () => announceListeners.delete(cb);
  },
};

let cachedUnifiedApi = null;

export function getClinicAPI() {
  if (cachedUnifiedApi) return cachedUnifiedApi;

  if (typeof window !== 'undefined' && window.clinicAPI) {
    const electronApi = window.clinicAPI;
    cachedUnifiedApi = {
      ...electronApi,
      signOut: () => electronApi.signOut?.(),
      getNetworkInfo: electronApi.getNetworkInfo || (() => browserClinicAPI.getNetworkInfo()),
      getPublicMirror: electronApi.getPublicMirror || ((id) => browserClinicAPI.getPublicMirror(id)),
      getRelayPrefs: electronApi.getRelayPrefs || (() => browserClinicAPI.getRelayPrefs()),
      setRelayPrefs: electronApi.setRelayPrefs || ((patch) => browserClinicAPI.setRelayPrefs(patch)),
      testRelayPush: electronApi.testRelayPush || (() => browserClinicAPI.testRelayPush()),
      announceTv: electronApi.announceTv || (() => browserClinicAPI.announceTv()),
      getConsultationDetails: electronApi.getConsultationDetails || ((qId) => browserClinicAPI.getConsultationDetails(qId)),
      getTvPrefs: electronApi.getTvPrefs || (async () => ({ ok: true, autoOpen: false, fullscreen: false, hasExternalDisplay: false })),
      setTvPrefs: electronApi.setTvPrefs || (async () => ({ ok: false })),
      getConnectionStatus: electronApi.getConnectionStatus || (() => 'connected'),
      onConnectionStatus: electronApi.onConnectionStatus,
      onDevicesUpdated: electronApi.onDevicesUpdated || syncEvents.onDevicesUpdated,
      onTvAnnounce: electronApi.onTvAnnounce || syncEvents.onTvAnnounce,
      onStockUpdated: electronApi.onStockUpdated || syncEvents.onStockUpdated,
      onUnauthorized: electronApi.onUnauthorized || syncEvents.onUnauthorized,
    };
    return cachedUnifiedApi;
  }

  const asyncMethods = [
    'getBootstrapState',
    'getSession',
    'setAppMode',
    'getConfig',
    'saveConfig',
    'verifyPin',
    'changeOwnPin',
    'recoverOwnerPinWithCode',
    'createPairingCode',
    'redeemPairingCode',
    'listPairedDevices',
    'revokePairedDevice',
    'getSecurityAuditLog',
    'getStaff',
    'saveStaff',
    'deleteStaff',
    'lookupPatientByMobile',
    'getPatients',
    'registerToken',
    'getQueueState',
    'callNextPatient',
    'skipToken',
    'requeueToken',
    'completeToken',
    'selectServingToken',
    'getPatientPastVisits',
    'getRxTemplates',
    'saveRxTemplate',
    'deleteRxTemplate',
    'getConsultationDetails',
    'saveConsultation',
    'getMedicines',
    'saveMedicine',
    'deleteMedicine',
    'getPendingBills',
    'createBill',
    'voidBill',
    'getTodayBillsAndSummary',
    'getFollowups',
    'markFollowupReminded',
    'getDailySummary',
    'getOwnerAnalytics',
    'getBillsHistory',
    'globalSearch',
    'importBranchReport',
    'exportCsv',
    'createBackup',
    'backupToCustomFolder',
    'restoreBackup',
    'openDataFolder',
    'getNetworkInfo',
    'getRelayPrefs',
    'setRelayPrefs',
    'testRelayPush',
    'announceTv',
    'printCurrentPage',
    'savePrescriptionPdf',
  ];

  const gateway = {
    isElectron: false,
    async signOut() {
      await serverClinicAPI.signOut();
      await browserClinicAPI.signOut();
    },
    getLastBootstrap() {
      return serverClinicAPI.getLastBootstrap();
    },
    getPublicMirror(mirrorId) {
      return serverClinicAPI.getPublicMirror(mirrorId);
    },
    getConnectionStatus,
    onConnectionStatus: syncEvents.onConnectionStatus,
    onQueueUpdated(cb) {
      const u1 = syncEvents.onQueueUpdated(cb);
      const u2 = browserClinicAPI.onQueueUpdated(cb);
      return () => {
        u1();
        u2();
      };
    },
    onConfigUpdated(cb) {
      const u1 = syncEvents.onConfigUpdated(cb);
      const u2 = browserClinicAPI.onConfigUpdated(cb);
      return () => {
        u1();
        u2();
      };
    },
    onDevicesUpdated: syncEvents.onDevicesUpdated,
    onTvAnnounce(cb) {
      const u1 = syncEvents.onTvAnnounce(cb);
      const u2 = browserClinicAPI.onTvAnnounce(cb);
      return () => {
        u1();
        u2();
      };
    },
    onStockUpdated: syncEvents.onStockUpdated,
    onUnauthorized: syncEvents.onUnauthorized,
  };

  for (const method of asyncMethods) {
    gateway[method] = async (...args) => {
      const hasServer = await probeServerAvailable();
      const target = hasServer && typeof serverClinicAPI[method] === 'function' ? serverClinicAPI : browserClinicAPI;
      return target[method](...args);
    };
  }

  cachedUnifiedApi = gateway;
  return cachedUnifiedApi;
}
