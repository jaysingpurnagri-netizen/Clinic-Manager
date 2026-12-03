const { app, BrowserWindow, ipcMain, dialog, shell, Menu } = require('electron');
const path = require('path');
const fs = require('fs');
const http = require('http');
const express = require('express');
const initSqlJs = require('sql.js');
const {
  applyOwnerPinReset,
  attachClinicSyncServer,
  buildCsvWithBom: sharedBuildCsvWithBom,
  ensureInstallationCode,
  ensureRxHeaderColumns,
  generateInstallationCode,
  getLanUrls,
  hashPin,
  hasRequiredSqliteTables,
  isValidInstallationCode,
  isValidIsoDate,
  isValidLogoDataUrl,
  migrateStaffPins,
  normalizeInstallationCode,
  sanitizeLogoDataUrl,
  verifyPin,
} = require('../server/clinicLanServer.cjs');

const isDev = !app.isPackaged;
const LAN_PORT = Number(process.env.CLINIC_LAN_PORT || 4545);
const MAX_RESTORE_BYTES = 10 * 1024 * 1024;
const MAX_LOGO_FILE_BYTES = 1024 * 1024;
let electronPinFailCount = 0;
let electronPinLockedUntil = 0;
let mainWindow = null;
let tvWindow = null;
let db = null;
let SQL = null;
let lanSync = null;
let lanHttpServer = null;
let suppressLanEmit = false;

function resolveDataDir() {
  const winPreferred = 'C:\\ClinicManager';
  if (process.platform === 'win32') {
    try {
      fs.mkdirSync(winPreferred, { recursive: true });
      return winPreferred;
    } catch {
      const fallback = path.join(app.getPath('userData'), 'ClinicManager');
      fs.mkdirSync(fallback, { recursive: true });
      return fallback;
    }
  }
  const fallback = path.join(app.getPath('userData'), 'ClinicManager');
  fs.mkdirSync(fallback, { recursive: true });
  return fallback;
}

let DATA_DIR = '';
let DB_PATH = '';
let BACKUP_DIR = '';
let EXPORT_DIR = '';

function formatLocalIsoDate(now = new Date()) {
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, '0');
  const d = String(now.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

function getTodayIsoDate() {
  return formatLocalIsoDate(new Date());
}

function saveDbToDisk() {
  if (!db || !DB_PATH) return;
  const data = db.export();
  fs.writeFileSync(DB_PATH, Buffer.from(data));
}

function queryAll(sql, params = []) {
  const stmt = db.prepare(sql);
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
  db.run(sql, params);
  saveDbToDisk();
}

function broadcastEvent(channel, payload) {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send(channel, payload);
  }
  if (tvWindow && !tvWindow.isDestroyed()) {
    tvWindow.webContents.send(channel, payload);
  }
  if (!suppressLanEmit && lanSync) {
    if (channel === 'clinic:queueUpdated') {
      lanSync.emitQueueUpdated();
    } else if (channel === 'clinic:configUpdated') {
      lanSync.emitConfigUpdated();
    }
  }
}

function initSchemaAndSeed() {
  db.run(`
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
      is_setup_complete INTEGER DEFAULT 0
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
      completed_at TEXT,
      FOREIGN KEY (patient_id) REFERENCES patients(id)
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
      created_at TEXT DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (patient_id) REFERENCES patients(id)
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
      created_at TEXT DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (patient_id) REFERENCES patients(id)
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

  ensureRxTemplatesTable();

  const cfgCols = queryAll('PRAGMA table_info(clinic_config)').map((c) => c.name);
  if (!cfgCols.includes('installation_code')) {
    db.run("ALTER TABLE clinic_config ADD COLUMN installation_code TEXT DEFAULT ''");
  }
  ensureRxHeaderColumns(queryAll, execSql);

  let developerCopyCode = normalizeInstallationCode(process.env.CLINIC_INSTALL_CODE || '');
  if (!isValidInstallationCode(developerCopyCode)) {
    try {
      const manifestPath = path.join(__dirname, '..', 'build', 'copy-manifest.json');
      if (fs.existsSync(manifestPath)) {
        const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
        if (isValidInstallationCode(manifest?.developerCopyCode)) {
          developerCopyCode = normalizeInstallationCode(manifest.developerCopyCode);
        }
      }
    } catch {
      // ignore missing/invalid copy manifest
    }
  }
  const initialInstallCode = isValidInstallationCode(developerCopyCode)
    ? developerCopyCode
    : generateInstallationCode();

  const cfg = queryOne('SELECT * FROM clinic_config WHERE id = 1');
  if (!cfg) {
    db.run(
      `INSERT INTO clinic_config (id, clinic_name_en, clinic_name_mr, doctor_name_en, doctor_name_mr, phone, address, consult_fee, avg_consult_mins, logo_data_url, installation_code, is_setup_complete)
       VALUES (1, 'Sahyadri Health Clinic', 'सह्याद्री हेल्थ क्लिनिक', 'Dr. Rohan Kulkarni (MBBS, MD)', 'डॉ. रोहन कुलकर्णी', '9822011223', 'Station Road, Pune 411001', 300, 10, '', ?, 0)`,
      [initialInstallCode]
    );
  } else {
    ensureInstallationCode(queryAll, queryOne, execSql, developerCopyCode);
  }

  const staffCount = queryOne('SELECT COUNT(*) AS cnt FROM staff');
  if (!staffCount || staffCount.cnt === 0) {
    db.run(`INSERT INTO staff (name, role, pin) VALUES ('Clinic Owner', 'OWNER', ?)`, [hashPin('1234')]);
    db.run(`INSERT INTO staff (name, role, pin) VALUES ('Dr. Rohan Kulkarni', 'DOCTOR', ?)`, [hashPin('2222')]);
    db.run(`INSERT INTO staff (name, role, pin) VALUES ('Front Desk', 'RECEPTION', ?)`, [hashPin('3333')]);
    db.run(`INSERT INTO staff (name, role, pin) VALUES ('Dispensary', 'PHARMACY', ?)`, [hashPin('4444')]);
  }
  migrateStaffPins(queryAll, execSql);

  const medCount = queryOne('SELECT COUNT(*) AS cnt FROM medicines');
  if (!medCount || medCount.cnt === 0) {
    const sampleMeds = [
      ['Paracetamol 650mg', 'PCM-204', '2027-08-15', 140, 25, 32, 'Cipla Medicos'],
      ['Azithromycin 500mg', 'AZM-112', '2027-05-20', 48, 20, 118, 'Sun Pharma'],
      ['Amoxicillin + Clav 625', 'AMC-884', '2026-12-18', 11, 15, 195, 'Alkem Dist'],
      ['Pantoprazole 40mg', 'PAN-509', '2027-10-01', 90, 20, 85, 'Torrent Pharma'],
      ['Cetirizine 10mg', 'CTZ-301', '2027-03-10', 120, 20, 28, 'Mankind'],
      ['ORS Electrolyte Sachet', 'ORS-019', '2026-11-10', 8, 15, 22, 'FDC Limited'],
    ];
    for (const m of sampleMeds) {
      db.run(
        `INSERT INTO medicines (name, batch_no, expiry_date, stock_qty, min_stock, mrp, supplier) VALUES (?, ?, ?, ?, ?, ?, ?)`,
        m
      );
    }
  }

  saveDbToDisk();
}

function ensureRxTemplatesTable() {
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

function getEnrichedPatientVisits(patientId) {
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

function getQueueState(visitDate = getTodayIsoDate()) {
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

function buildCsvWithBom(headers, rows) {
  return sharedBuildCsvWithBom(headers, rows);
}

async function initDatabase() {
  DATA_DIR = resolveDataDir();
  DB_PATH = path.join(DATA_DIR, 'clinic.db');
  BACKUP_DIR = path.join(DATA_DIR, 'backups');
  EXPORT_DIR = path.join(DATA_DIR, 'exports');

  fs.mkdirSync(BACKUP_DIR, { recursive: true });
  fs.mkdirSync(EXPORT_DIR, { recursive: true });

  SQL = await initSqlJs({
    locateFile: (file) => {
      const unpacked = path.join(__dirname.replace('app.asar', 'app.asar.unpacked'), '..', 'node_modules', 'sql.js', 'dist', file);
      if (fs.existsSync(unpacked)) return unpacked;
      return path.join(__dirname, '..', 'node_modules', 'sql.js', 'dist', file);
    },
  });

  if (fs.existsSync(DB_PATH)) {
    const fileBuffer = fs.readFileSync(DB_PATH);
    db = new SQL.Database(fileBuffer);
  } else {
    db = new SQL.Database();
  }

  initSchemaAndSeed();

  // Create daily auto-backup on launch if not already present today
  const todayStamp = getTodayIsoDate().replace(/-/g, '');
  const autoBackupPath = path.join(BACKUP_DIR, `auto-${todayStamp}.db`);
  if (!fs.existsSync(autoBackupPath)) {
    fs.writeFileSync(autoBackupPath, Buffer.from(db.export()));
  }
}

function registerIpcHandlers() {
  ipcMain.handle('clinic:getConfig', () => {
    const cfg = queryOne('SELECT * FROM clinic_config WHERE id = 1');
    return {
      ...cfg,
      logo_data_url: sanitizeLogoDataUrl(cfg?.logo_data_url),
      signature_data_url: sanitizeLogoDataUrl(cfg?.signature_data_url),
      data_dir: DATA_DIR,
      db_path: DB_PATH,
    };
  });

  ipcMain.handle('clinic:saveConfig', (_event, payload) => {
    const p = payload || {};
    const clinicNameEn = String(p.clinic_name_en || '').trim().slice(0, 120);
    const doctorNameEn = String(p.doctor_name_en || '').trim().slice(0, 120);
    if (!clinicNameEn || !doctorNameEn) {
      return { ok: false, error: 'CLINIC_AND_DOCTOR_REQUIRED' };
    }
    if (!isValidLogoDataUrl(p.logo_data_url)) {
      return { ok: false, error: 'INVALID_LOGO' };
    }
    if (!isValidLogoDataUrl(p.signature_data_url)) {
      return { ok: false, error: 'INVALID_SIGNATURE' };
    }
    const existingCode = ensureInstallationCode(queryAll, queryOne, execSql);
    ensureRxHeaderColumns(queryAll, execSql);
    execSql(
      `UPDATE clinic_config SET
        clinic_name_en = ?,
        clinic_name_mr = ?,
        doctor_name_en = ?,
        doctor_name_mr = ?,
        doctor_reg_no = ?,
        rx_header_extra = ?,
        rx_footer_note = ?,
        phone = ?,
        address = ?,
        consult_fee = ?,
        avg_consult_mins = ?,
        logo_data_url = ?,
        signature_data_url = ?,
        installation_code = ?,
        is_setup_complete = ?
      WHERE id = 1`,
      [
        clinicNameEn,
        String(p.clinic_name_mr || '').trim().slice(0, 120),
        doctorNameEn,
        String(p.doctor_name_mr || '').trim().slice(0, 120),
        String(p.doctor_reg_no || '').trim().slice(0, 80),
        String(p.rx_header_extra || '').trim().slice(0, 300),
        String(p.rx_footer_note || '').trim().slice(0, 500),
        String(p.phone || '').trim().slice(0, 30),
        String(p.address || '').trim().slice(0, 250),
        Math.max(0, Math.min(100000, Number(p.consult_fee) || 300)),
        Math.max(1, Math.min(120, Number(p.avg_consult_mins) || 10)),
        sanitizeLogoDataUrl(p.logo_data_url),
        sanitizeLogoDataUrl(p.signature_data_url),
        existingCode || generateInstallationCode(),
        p.is_setup_complete ? 1 : 0,
      ]
    );
    const updated = { ...queryOne('SELECT * FROM clinic_config WHERE id = 1'), data_dir: DATA_DIR, db_path: DB_PATH };
    broadcastEvent('clinic:configUpdated', updated);
    return updated;
  });

  ipcMain.handle('clinic:verifyPin', (_event, pin) => {
    const now = Date.now();
    if (electronPinLockedUntil > now) {
      return { ok: false, error: 'RATE_LIMITED' };
    }
    const cleanPin = String(pin || '').trim();
    if (!/^\d{4,6}$/.test(cleanPin)) {
      electronPinFailCount += 1;
      if (electronPinFailCount >= 5) {
        electronPinLockedUntil = now + 60 * 1000;
        electronPinFailCount = 0;
        return { ok: false, error: 'RATE_LIMITED' };
      }
      return { ok: false };
    }
    const rows = queryAll('SELECT id, name, role, pin FROM staff ORDER BY id ASC');
    let matchedUser = null;
    for (const row of rows) {
      if (verifyPin(cleanPin, row.pin)) {
        matchedUser = { id: row.id, name: row.name, role: row.role };
        if (!String(row.pin || '').startsWith('scrypt$')) {
          execSql('UPDATE staff SET pin = ? WHERE id = ?', [hashPin(cleanPin), row.id]);
        }
        break;
      }
    }
    if (!matchedUser) {
      electronPinFailCount += 1;
      if (electronPinFailCount >= 5) {
        electronPinLockedUntil = now + 60 * 1000;
        electronPinFailCount = 0;
        return { ok: false, error: 'RATE_LIMITED' };
      }
      return { ok: false };
    }
    electronPinFailCount = 0;
    electronPinLockedUntil = 0;
    return { ok: true, user: matchedUser };
  });

  ipcMain.handle('clinic:getStaff', () => {
    return queryAll('SELECT id, name, role, created_at FROM staff ORDER BY id ASC');
  });

  ipcMain.handle('clinic:saveStaff', (_event, staff) => {
    const s = staff || {};
    const name = String(s.name || '').trim().slice(0, 100);
    const role = ['OWNER', 'DOCTOR', 'RECEPTION', 'PHARMACY'].includes(s.role) ? s.role : 'RECEPTION';
    const pin = String(s.pin || '').trim();
    const staffId = s.id ? Number(s.id) : null;
    if (!name) {
      return { ok: false, error: 'INVALID_STAFF_INPUT' };
    }
    if (!staffId && !/^\d{4,6}$/.test(pin)) {
      return { ok: false, error: 'INVALID_STAFF_INPUT' };
    }
    if (staffId && pin && !/^\d{4,6}$/.test(pin)) {
      return { ok: false, error: 'INVALID_STAFF_INPUT' };
    }
    if (pin) {
      const others = staffId
        ? queryAll('SELECT id, pin FROM staff WHERE id != ?', [staffId])
        : queryAll('SELECT id, pin FROM staff');
      if (others.some((row) => verifyPin(pin, row.pin))) {
        return { ok: false, error: 'DUPLICATE_PIN' };
      }
    }
    if (staffId) {
      if (pin) {
        execSql('UPDATE staff SET name = ?, role = ?, pin = ? WHERE id = ?', [name, role, hashPin(pin), staffId]);
      } else {
        execSql('UPDATE staff SET name = ?, role = ? WHERE id = ?', [name, role, staffId]);
      }
    } else {
      execSql('INSERT INTO staff (name, role, pin) VALUES (?, ?, ?)', [name, role, hashPin(pin)]);
    }
    return queryAll('SELECT id, name, role, created_at FROM staff ORDER BY id ASC');
  });

  ipcMain.handle('clinic:deleteStaff', (_event, id) => {
    const staffId = Number(id);
    if (!Number.isInteger(staffId) || staffId <= 0) {
      return { ok: false, error: 'INVALID_ID' };
    }
    const target = queryOne('SELECT id, role FROM staff WHERE id = ?', [staffId]);
    if (target && target.role === 'OWNER') {
      const owners = queryOne("SELECT COUNT(*) AS cnt FROM staff WHERE role = 'OWNER'");
      if (owners && owners.cnt <= 1) {
        return { ok: false, error: 'LAST_OWNER' };
      }
    }
    execSql('DELETE FROM staff WHERE id = ?', [staffId]);
    return { ok: true, staff: queryAll('SELECT id, name, role, created_at FROM staff ORDER BY id ASC') };
  });

  ipcMain.handle('clinic:lookupPatientByMobile', (_event, mobile) => {
    const clean = String(mobile || '').trim();
    const patient = queryOne('SELECT * FROM patients WHERE mobile = ?', [clean]);
    if (!patient) return null;
    const visits = getEnrichedPatientVisits(patient.id);
    const totalCount = queryOne('SELECT COUNT(*) AS cnt FROM queue_tokens WHERE patient_id = ?', [patient.id]);
    return {
      patient,
      totalVisits: totalCount ? totalCount.cnt : visits.length,
      pastVisits: visits,
    };
  });

  ipcMain.handle('clinic:getPatients', () => {
    return queryAll(
      `SELECT p.*,
              (SELECT COUNT(*) FROM queue_tokens q WHERE q.patient_id = p.id) AS total_visits,
              (SELECT MAX(visit_date) FROM queue_tokens q WHERE q.patient_id = p.id) AS last_visit_date
       FROM patients p ORDER BY p.id DESC`
    );
  });

  ipcMain.handle('clinic:registerToken', (_event, payload) => {
    const mobile = String(payload.mobile || '').trim();
    const visitDate = getTodayIsoDate();
    let patient = queryOne('SELECT * FROM patients WHERE mobile = ?', [mobile]);

    if (patient) {
      execSql(
        'UPDATE patients SET full_name = ?, age = ?, gender = ?, allergies = ? WHERE id = ?',
        [payload.full_name, Number(payload.age) || 0, payload.gender || 'Male', payload.allergies || '', patient.id]
      );
      patient = queryOne('SELECT * FROM patients WHERE id = ?', [patient.id]);
    } else {
      execSql(
        'INSERT INTO patients (mobile, full_name, age, gender, allergies) VALUES (?, ?, ?, ?, ?)',
        [mobile, payload.full_name, Number(payload.age) || 0, payload.gender || 'Male', payload.allergies || '']
      );
      patient = queryOne('SELECT * FROM patients WHERE mobile = ?', [mobile]);
    }

    const maxRow = queryOne('SELECT COALESCE(MAX(token_number), 0) AS max_token FROM queue_tokens WHERE visit_date = ?', [
      visitDate,
    ]);
    const nextToken = (maxRow ? Number(maxRow.max_token) : 0) + 1;

    execSql(
      `INSERT INTO queue_tokens (patient_id, token_number, visit_date, complaint, status)
       VALUES (?, ?, ?, ?, 'WAITING')`,
      [patient.id, nextToken, visitDate, payload.complaint || '']
    );

    const token = queryOne(
      `SELECT q.*, p.full_name, p.mobile, p.age, p.gender, p.allergies
       FROM queue_tokens q JOIN patients p ON p.id = q.patient_id
       WHERE q.visit_date = ? AND q.token_number = ?`,
      [visitDate, nextToken]
    );
    const queueState = getQueueState(visitDate);
    broadcastEvent('clinic:queueUpdated', queueState);
    return { token, patient, queueState };
  });

  ipcMain.handle('clinic:getQueueState', (_event, visitDate) => {
    return getQueueState(visitDate || getTodayIsoDate());
  });

  ipcMain.handle('clinic:callNextPatient', (_event, targetQueueId = null) => {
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
    const queueState = getQueueState(visitDate);
    broadcastEvent('clinic:queueUpdated', queueState);
    return queueState;
  });

  ipcMain.handle('clinic:skipToken', (_event, queueId) => {
    execSql("UPDATE queue_tokens SET status = 'SKIPPED' WHERE id = ?", [queueId]);
    const queueState = getQueueState();
    broadcastEvent('clinic:queueUpdated', queueState);
    return queueState;
  });

  ipcMain.handle('clinic:requeueToken', (_event, queueId) => {
    execSql("UPDATE queue_tokens SET status = 'WAITING' WHERE id = ?", [queueId]);
    const queueState = getQueueState();
    broadcastEvent('clinic:queueUpdated', queueState);
    return queueState;
  });

  ipcMain.handle('clinic:completeToken', (_event, queueId) => {
    execSql("UPDATE queue_tokens SET status = 'COMPLETED', completed_at = CURRENT_TIMESTAMP WHERE id = ?", [queueId]);
    const queueState = getQueueState();
    broadcastEvent('clinic:queueUpdated', queueState);
    return queueState;
  });

  ipcMain.handle('clinic:selectServingToken', (_event, queueId) => {
    const visitDate = getTodayIsoDate();
    const active = queryAll("SELECT id FROM queue_tokens WHERE visit_date = ? AND status = 'SERVING'", [visitDate]);
    for (const row of active) {
      if (row.id !== queueId) {
        execSql("UPDATE queue_tokens SET status = 'WAITING' WHERE id = ?", [row.id]);
      }
    }
    execSql("UPDATE queue_tokens SET status = 'SERVING', called_at = CURRENT_TIMESTAMP WHERE id = ?", [queueId]);
    const queueState = getQueueState(visitDate);
    broadcastEvent('clinic:queueUpdated', queueState);
    return queueState;
  });

  ipcMain.handle('clinic:getPatientPastVisits', (_event, patientId) => {
    return getEnrichedPatientVisits(Number(patientId));
  });

  ipcMain.handle('clinic:getRxTemplates', () => {
    ensureRxTemplatesTable();
    return queryAll('SELECT * FROM rx_templates ORDER BY id DESC');
  });

  ipcMain.handle('clinic:saveRxTemplate', (_event, payload) => {
    ensureRxTemplatesTable();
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
    const templates = queryAll('SELECT * FROM rx_templates ORDER BY id DESC');
    return { ok: true, template: templates[0] || null, templates };
  });

  ipcMain.handle('clinic:deleteRxTemplate', (_event, id) => {
    ensureRxTemplatesTable();
    execSql('DELETE FROM rx_templates WHERE id = ?', [Number(id)]);
    return { ok: true, templates: queryAll('SELECT * FROM rx_templates ORDER BY id DESC') };
  });

  ipcMain.handle('clinic:saveConsultation', (_event, payload) => {
    const queueId = payload?.queue_id ? Number(payload.queue_id) : null;
    const patientId = Number(payload?.patient_id);
    if (!patientId) {
      return { ok: false, error: 'INVALID_PAYLOAD' };
    }
    const today = getTodayIsoDate();
    const visitDate = isValidIsoDate(payload.visit_date) ? String(payload.visit_date).trim() : today;
    const followupDays = Math.max(0, Number(payload.followup_days) || 0);
    let followupDate = '';
    if (followupDays > 0) {
      const dt = new Date(`${visitDate}T00:00:00`);
      dt.setDate(dt.getDate() + followupDays);
      followupDate = formatLocalIsoDate(dt);
    }

    const meds = Array.isArray(payload.medicines) ? payload.medicines : [];
    let calculatedMedCharges = 0;

    for (const med of meds) {
      const medName = String(med?.medicine_name || '').trim();
      if (!medName) continue;
      const inv = queryOne('SELECT * FROM medicines WHERE LOWER(name) = LOWER(?) LIMIT 1', [medName]);
      const qty = Math.max(1, Number(med.qty) || 1);
      if (inv) {
        calculatedMedCharges += Math.max(0, Number(inv.mrp) || 0);
        const newQty = Math.max(0, Number(inv.stock_qty) - qty);
        execSql('UPDATE medicines SET stock_qty = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?', [newQty, inv.id]);
      }
    }
    const roundedMedCharges = Math.round(calculatedMedCharges * 100) / 100;

    const existingRx = queueId ? queryOne('SELECT id FROM prescriptions WHERE queue_id = ?', [queueId]) : null;
    let rxId;
    if (existingRx) {
      execSql(
        `UPDATE prescriptions SET visit_date = ?, bp = ?, pulse = ?, temp = ?, weight = ?, spo2 = ?, diagnosis = ?,
         medicines_json = ?, advice = ?, rx_note = ?, followup_days = ?, followup_date = ?, medicine_charges = ?
         WHERE id = ?`,
        [
          visitDate,
          String(payload.bp || ''),
          String(payload.pulse || ''),
          String(payload.temp || ''),
          String(payload.weight || ''),
          String(payload.spo2 || ''),
          String(payload.diagnosis || ''),
          JSON.stringify(meds),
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
      execSql(
        `INSERT INTO prescriptions (
          queue_id, patient_id, visit_date, bp, pulse, temp, weight, spo2,
          diagnosis, medicines_json, advice, rx_note, followup_days, followup_date, medicine_charges
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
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
          JSON.stringify(meds),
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
      execSql("UPDATE queue_tokens SET status = 'COMPLETED', completed_at = CURRENT_TIMESTAMP WHERE id = ?", [
        queueId,
      ]);
    }

    const lastRx = queryOne('SELECT * FROM prescriptions WHERE id = ?', [rxId]);
    const queueState = getQueueState(today);
    broadcastEvent('clinic:queueUpdated', queueState);
    return { ok: true, rxId, prescription: lastRx, medicineCharges: roundedMedCharges, queueState };
  });

  ipcMain.handle('clinic:getMedicines', () => {
    return queryAll('SELECT * FROM medicines ORDER BY name ASC');
  });

  ipcMain.handle('clinic:saveMedicine', (_event, med) => {
    const m = med || {};
    const name = String(m.name || '').trim();
    const batchNo = String(m.batch_no || '').trim();
    if (!name || !batchNo) {
      return { ok: false, error: 'INVALID_MEDICINE' };
    }
    if (m.id) {
      execSql(
        `UPDATE medicines SET name = ?, batch_no = ?, expiry_date = ?, stock_qty = ?, min_stock = ?, mrp = ?, supplier = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?`,
        [
          name,
          batchNo,
          String(m.expiry_date || ''),
          Math.max(0, Number(m.stock_qty) || 0),
          Math.max(0, Number(m.min_stock) || 15),
          Math.max(0, Number(m.mrp) || 0),
          String(m.supplier || '').trim(),
          Number(m.id),
        ]
      );
    } else {
      execSql(
        `INSERT INTO medicines (name, batch_no, expiry_date, stock_qty, min_stock, mrp, supplier) VALUES (?, ?, ?, ?, ?, ?, ?)`,
        [
          name,
          batchNo,
          String(m.expiry_date || ''),
          Math.max(0, Number(m.stock_qty) || 0),
          Math.max(0, Number(m.min_stock) || 15),
          Math.max(0, Number(m.mrp) || 0),
          String(m.supplier || '').trim(),
        ]
      );
    }
    return queryAll('SELECT * FROM medicines ORDER BY name ASC');
  });

  ipcMain.handle('clinic:deleteMedicine', (_event, id) => {
    execSql('DELETE FROM medicines WHERE id = ?', [id]);
    return queryAll('SELECT * FROM medicines ORDER BY name ASC');
  });

  ipcMain.handle('clinic:getPendingBills', () => {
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
         AND NOT EXISTS (SELECT 1 FROM bills b WHERE b.queue_id = q.id)
       ORDER BY q.token_number ASC`,
      [visitDate]
    );
    return rows.map((r) => ({
      ...r,
      default_consult_fee: Number(cfg.consult_fee) || 300,
      medicine_charges: Number(r.medicine_charges) || 0,
    }));
  });

  ipcMain.handle('clinic:createBill', (_event, payload) => {
    const patientId = Number(payload?.patient_id);
    if (!Number.isInteger(patientId) || patientId <= 0) {
      return { ok: false, error: 'INVALID_PATIENT' };
    }
    const billDate = getTodayIsoDate();
    const consultFee = Math.max(0, Number(payload.consult_fee) || 0);
    const medicineCharges = Math.max(0, Number(payload.medicine_charges) || 0);
    const discount = Math.max(0, Number(payload.discount) || 0);
    const totalAmount = Math.max(0, Math.round((consultFee + medicineCharges - discount) * 100) / 100);

    execSql(
      `INSERT INTO bills (queue_id, prescription_id, patient_id, bill_date, consult_fee, medicine_charges, discount, total_amount, payment_mode)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        payload.queue_id || null,
        payload.prescription_id || null,
        patientId,
        billDate,
        consultFee,
        medicineCharges,
        discount,
        totalAmount,
        payload.payment_mode || 'Cash',
      ]
    );

    if (payload.queue_id) {
      execSql("UPDATE queue_tokens SET status = 'BILLED' WHERE id = ?", [payload.queue_id]);
    }

    const bill = queryOne(
      `SELECT b.*, p.full_name, p.mobile
       FROM bills b JOIN patients p ON p.id = b.patient_id
       ORDER BY b.id DESC LIMIT 1`
    );
    const queueState = getQueueState(billDate);
    broadcastEvent('clinic:queueUpdated', queueState);
    return { bill, queueState };
  });

  ipcMain.handle('clinic:getTodayBillsAndSummary', (_event, date) => {
    const targetDate = date || getTodayIsoDate();
    const bills = queryAll(
      `SELECT b.*, p.full_name, p.mobile
       FROM bills b JOIN patients p ON p.id = b.patient_id
       WHERE b.bill_date = ? ORDER BY b.id DESC`,
      [targetDate]
    );
    let totalCollected = 0;
    let cashCollected = 0;
    let upiCollected = 0;
    for (const b of bills) {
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
        billsCount: bills.length,
      },
    };
  });

  ipcMain.handle('clinic:getFollowups', () => {
    return queryAll(
      `SELECT rx.id, rx.patient_id, rx.visit_date, rx.diagnosis, rx.followup_days, rx.followup_date, rx.followup_reminded,
              p.full_name, p.mobile
       FROM prescriptions rx
       JOIN patients p ON p.id = rx.patient_id
       WHERE rx.followup_days > 0 AND rx.followup_date != ''
       ORDER BY rx.followup_date ASC`
    );
  });

  ipcMain.handle('clinic:markFollowupReminded', (_event, rxId) => {
    execSql('UPDATE prescriptions SET followup_reminded = 1 WHERE id = ?', [rxId]);
    return { ok: true };
  });

  ipcMain.handle('clinic:getDailySummary', (_event, date) => {
    const targetDate = date || getTodayIsoDate();
    const seen = queryOne(
      "SELECT COUNT(*) AS cnt FROM queue_tokens WHERE visit_date = ? AND status IN ('COMPLETED', 'BILLED', 'SERVING')",
      [targetDate]
    );
    const rxCount = queryOne('SELECT COUNT(*) AS cnt FROM prescriptions WHERE visit_date = ?', [targetDate]);
    const bills = queryAll('SELECT total_amount, payment_mode FROM bills WHERE bill_date = ?', [targetDate]);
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
  });

  ipcMain.handle('clinic:getOwnerAnalytics', () => {
    const dailyFootfall7d = [];
    for (let i = 6; i >= 0; i -= 1) {
      const dt = new Date();
      dt.setDate(dt.getDate() - i);
      const iso = formatLocalIsoDate(dt);
      const row = queryOne('SELECT COUNT(*) AS cnt FROM queue_tokens WHERE visit_date = ?', [iso]);
      const rev = queryOne('SELECT COALESCE(SUM(total_amount), 0) AS total FROM bills WHERE bill_date = ?', [iso]);
      dailyFootfall7d.push({
        date: iso,
        label: iso.slice(5),
        patients: row ? Number(row.cnt) : 0,
        revenue: rev ? Number(rev.total) : 0,
      });
    }

    const allBills = queryAll('SELECT consult_fee, medicine_charges, total_amount, payment_mode FROM bills');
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
        // ignore invalid json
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
  });

  ipcMain.handle('clinic:getBillsHistory', () => {
    return queryAll(
      `SELECT id, bill_date, consult_fee, medicine_charges, discount, total_amount, payment_mode
       FROM bills
       ORDER BY bill_date DESC, id DESC`
    );
  });

  ipcMain.handle('clinic:importBranchReport', (_event, jsonStr) => {
    try {
      const text = String(jsonStr || '{}');
      if (text.length > 256 * 1024) {
        return { ok: false, error: 'INVALID_JSON' };
      }
      const parsed = JSON.parse(text);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        return { ok: false, error: 'INVALID_JSON' };
      }
      const branchName = String(parsed.branch_name || 'Branch Clinic').trim().slice(0, 120);
      const reportDate = isValidIsoDate(parsed.report_date) ? String(parsed.report_date) : getTodayIsoDate();
      const totalPatients = Math.max(0, Math.min(1000000, Math.round(Number(parsed.total_patients) || 0)));
      const totalRevenue = Math.max(0, Math.min(1000000000, Number(parsed.total_revenue) || 0));
      const cleanSummary = JSON.stringify({
        branch_name: branchName,
        report_date: reportDate,
        total_patients: totalPatients,
        total_revenue: totalRevenue,
      });
      execSql(
        'INSERT INTO branch_reports (branch_name, report_date, total_patients, total_revenue, raw_json) VALUES (?, ?, ?, ?, ?)',
        [branchName, reportDate, totalPatients, totalRevenue, cleanSummary]
      );
      return queryAll('SELECT * FROM branch_reports ORDER BY id DESC');
    } catch {
      return { ok: false, error: 'INVALID_JSON' };
    }
  });

  ipcMain.handle('clinic:exportCsv', (_event, rawType) => {
    const type = String(rawType || '').trim();
    if (!['patients', 'prescriptions', 'stock', 'billing'].includes(type)) {
      return { ok: false, error: 'INVALID_EXPORT_TYPE' };
    }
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

    const baseExportDir = path.resolve(EXPORT_DIR);
    const outPath = path.resolve(baseExportDir, `${type}-${stamp}.csv`);
    if (!outPath.startsWith(baseExportDir + path.sep)) {
      return { ok: false, error: 'INVALID_PATH' };
    }
    fs.writeFileSync(outPath, csv, 'utf8');
    return { ok: true, filePath: outPath, csv };
  });

  ipcMain.handle('clinic:createBackup', () => {
    const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
    const outPath = path.join(BACKUP_DIR, `clinic-backup-${stamp}.db`);
    fs.writeFileSync(outPath, Buffer.from(db.export()));
    return { ok: true, filePath: outPath };
  });

  ipcMain.handle('clinic:backupToCustomFolder', async () => {
    const res = await dialog.showOpenDialog(mainWindow, {
      properties: ['openDirectory'],
      title: 'Select Backup Destination (USB / Folder)',
    });
    if (res.canceled || !res.filePaths.length) return { ok: false, canceled: true };
    const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
    const outPath = path.join(res.filePaths[0], `clinic-backup-${stamp}.db`);
    fs.writeFileSync(outPath, Buffer.from(db.export()));
    return { ok: true, filePath: outPath };
  });

  ipcMain.handle('clinic:restoreBackup', async () => {
    const res = await dialog.showOpenDialog(mainWindow, {
      properties: ['openFile'],
      filters: [{ name: 'SQLite Database', extensions: ['db', 'sqlite'] }],
    });
    if (res.canceled || !res.filePaths.length) return { ok: false, canceled: true };
    try {
      const stat = fs.statSync(res.filePaths[0]);
      if (stat.size > MAX_RESTORE_BYTES) {
        return { ok: false, error: 'FILE_TOO_LARGE' };
      }
      const buf = fs.readFileSync(res.filePaths[0]);
      if (buf.length < 16 || buf.subarray(0, 15).toString('utf8') !== 'SQLite format 3') {
        return { ok: false, error: 'INVALID_DB' };
      }
      const candidate = new SQL.Database(buf);
      if (!hasRequiredSqliteTables(candidate)) {
        candidate.close();
        return { ok: false, error: 'INVALID_DB' };
      }
      db = candidate;
      migrateStaffPins(queryAll, execSql);
      ensureInstallationCode(queryAll, queryOne, execSql);
      ensureRxHeaderColumns(queryAll, execSql);
      ensureRxTemplatesTable();
      saveDbToDisk();
      broadcastEvent('clinic:queueUpdated', getQueueState());
      broadcastEvent('clinic:configUpdated', { ...queryOne('SELECT * FROM clinic_config WHERE id = 1'), data_dir: DATA_DIR, db_path: DB_PATH });
      return { ok: true, filePath: res.filePaths[0] };
    } catch {
      return { ok: false, error: 'INVALID_DB' };
    }
  });

  ipcMain.handle('clinic:openDataFolder', () => {
    shell.openPath(DATA_DIR);
    return { ok: true, dataDir: DATA_DIR };
  });

  ipcMain.handle('clinic:uploadLogo', async () => {
    const res = await dialog.showOpenDialog(mainWindow, {
      properties: ['openFile'],
      filters: [{ name: 'Images', extensions: ['png', 'jpg', 'jpeg', 'webp'] }],
    });
    if (res.canceled || !res.filePaths.length) return { ok: false, canceled: true };
    const stat = fs.statSync(res.filePaths[0]);
    if (stat.size > MAX_LOGO_FILE_BYTES) {
      return { ok: false, error: 'INVALID_LOGO' };
    }
    const ext = path.extname(res.filePaths[0]).slice(1).toLowerCase() || 'png';
    if (!['png', 'jpg', 'jpeg', 'webp'].includes(ext)) {
      return { ok: false, error: 'INVALID_LOGO' };
    }
    const b64 = fs.readFileSync(res.filePaths[0]).toString('base64');
    return { ok: true, dataUrl: `data:image/${ext === 'jpg' ? 'jpeg' : ext};base64,${b64}` };
  });

  ipcMain.handle('clinic:openTvWindow', () => {
    if (tvWindow && !tvWindow.isDestroyed()) {
      tvWindow.focus();
      return { ok: true };
    }
    tvWindow = new BrowserWindow({
      width: 1200,
      height: 800,
      title: 'Clinic Manager - Waiting Room Token Display',
      webPreferences: {
        preload: path.join(__dirname, 'preload.js'),
        contextIsolation: true,
        nodeIntegration: false,
      },
    });
    tvWindow.setMenuBarVisibility(false);
    if (isDev) {
      tvWindow.loadURL('http://localhost:3000/?tv=1');
    } else {
      tvWindow.loadFile(path.join(__dirname, '..', 'dist', 'index.html'), { query: { tv: '1' } });
    }
    tvWindow.on('closed', () => {
      tvWindow = null;
    });
    return { ok: true };
  });

  ipcMain.handle('clinic:printCurrentPage', () => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.print({ silent: false, printBackground: true });
    }
    return { ok: true };
  });

  ipcMain.handle('clinic:savePrescriptionPdf', async (_event, suggestedName) => {
    if (!mainWindow || mainWindow.isDestroyed()) return { ok: false };
    const safeStem =
      String(suggestedName || 'prescription')
        .replace(/[^A-Za-z0-9_-]/g, '-')
        .replace(/-+/g, '-')
        .replace(/^-|-$/g, '')
        .slice(0, 60) || 'prescription';
    const baseExportDir = path.resolve(EXPORT_DIR);
    const defaultTarget = path.resolve(baseExportDir, `${safeStem}.pdf`);
    const resolvedDefault = defaultTarget.startsWith(baseExportDir + path.sep)
      ? defaultTarget
      : path.join(baseExportDir, 'prescription.pdf');
    const res = await dialog.showSaveDialog(mainWindow, {
      defaultPath: resolvedDefault,
      filters: [{ name: 'PDF Document', extensions: ['pdf'] }],
    });
    if (res.canceled || !res.filePath) return { ok: false, canceled: true };
    const pdfBuffer = await mainWindow.webContents.printToPDF({
      printBackground: true,
      pageSize: 'A4',
    });
    fs.writeFileSync(res.filePath, pdfBuffer);
    return { ok: true, filePath: res.filePath };
  });

  ipcMain.handle('clinic:getNetworkInfo', () => {
    const lanUrls = getLanUrls(LAN_PORT);
    return {
      ok: true,
      isElectron: true,
      port: LAN_PORT,
      lanUrls,
      currentOrigin: lanUrls[0] || `http://localhost:${LAN_PORT}`,
      devices: lanSync ? lanSync.getDeviceSummary() : { pc: 1, tv: tvWindow ? 1 : 0, mobile: 0, total: 1, devices: [] },
    };
  });

  ipcMain.handle('clinic:announceTv', () => {
    const state = getQueueState();
    if (state.nowServing && lanSync) {
      lanSync.broadcastWs('tv:announce', {
        id: state.nowServing.id,
        token_number: state.nowServing.token_number,
        full_name: state.nowServing.full_name,
        force: true,
      });
    }
    return { ok: Boolean(state.nowServing) };
  });
}

function startElectronLanServer() {
  const lanApp = express();
  lanApp.disable('x-powered-by');
  lanHttpServer = http.createServer(lanApp);

  lanSync = attachClinicSyncServer(
    lanApp,
    lanHttpServer,
    {
      queryAll,
      queryOne,
      execSql,
      exportDbBytes: () => db.export(),
      replaceDbBytes: (buf) => {
        const candidate = new SQL.Database(new Uint8Array(buf));
        if (!hasRequiredSqliteTables(candidate)) {
          candidate.close();
          throw new Error('INVALID_DB');
        }
        db = candidate;
        saveDbToDisk();
      },
      getDataInfo: () => ({ data_dir: DATA_DIR, db_path: DB_PATH }),
      port: LAN_PORT,
      isElectron: true,
    },
    {
      onQueueChanged: (fullState) => {
        suppressLanEmit = true;
        try {
          if (mainWindow && !mainWindow.isDestroyed()) {
            mainWindow.webContents.send('clinic:queueUpdated', fullState);
          }
          if (tvWindow && !tvWindow.isDestroyed()) {
            tvWindow.webContents.send('clinic:queueUpdated', fullState);
          }
        } finally {
          suppressLanEmit = false;
        }
      },
      onConfigChanged: (cfg) => {
        suppressLanEmit = true;
        try {
          if (mainWindow && !mainWindow.isDestroyed()) {
            mainWindow.webContents.send('clinic:configUpdated', cfg);
          }
          if (tvWindow && !tvWindow.isDestroyed()) {
            tvWindow.webContents.send('clinic:configUpdated', cfg);
          }
        } finally {
          suppressLanEmit = false;
        }
      },
    }
  );

  const distDir = path.join(__dirname, '..', 'dist');
  if (fs.existsSync(distDir)) {
    lanApp.use(express.static(distDir, { dotfiles: 'ignore' }));
    lanApp.get('*', (_req, res) => {
      res.sendFile(path.join(distDir, 'index.html'));
    });
  }

  lanHttpServer.on('error', () => {
    // Fallback gracefully if port is already occupied
  });

  lanHttpServer.listen(LAN_PORT, '0.0.0.0');
}

function getAppIconPath() {
  const iconFile = process.platform === 'win32' ? 'icon.ico' : 'icon.png';
  const candidate = path.join(__dirname, '..', 'build', iconFile);
  return fs.existsSync(candidate) ? candidate : undefined;
}

function createMainWindow() {
  Menu.setApplicationMenu(null);
  mainWindow = new BrowserWindow({
    width: 1400,
    height: 900,
    minWidth: 1024,
    minHeight: 700,
    title: 'Clinic Manager',
    icon: getAppIconPath(),
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });

  if (isDev) {
    const devUrl = process.env.CLINIC_DEV_URL || 'http://localhost:3000';
    mainWindow.webContents.on('did-fail-load', (_event, _errorCode, _errorDesc, validatedURL) => {
      if (!mainWindow || mainWindow.isDestroyed() || !validatedURL.startsWith(devUrl)) return;
      const distIndex = path.join(__dirname, '..', 'dist', 'index.html');
      if (fs.existsSync(distIndex)) {
        mainWindow.loadFile(distIndex);
      }
    });
    mainWindow.loadURL(devUrl);
  } else {
    mainWindow.loadFile(path.join(__dirname, '..', 'dist', 'index.html'));
  }

  mainWindow.on('closed', () => {
    mainWindow = null;
    if (tvWindow && !tvWindow.isDestroyed()) {
      tvWindow.close();
    }
  });
}

app.on('web-contents-created', (_event, contents) => {
  contents.setWindowOpenHandler(({ url }) => {
    if (url.startsWith('https://wa.me/')) {
      shell.openExternal(url);
    }
    return { action: 'deny' };
  });
  contents.on('will-navigate', (navEvent, targetUrl) => {
    const allowedLocal =
      targetUrl.startsWith('file://') ||
      targetUrl.startsWith('http://localhost:3000') ||
      targetUrl.startsWith('http://127.0.0.1:3000');
    if (!allowedLocal) {
      navEvent.preventDefault();
    }
  });
});

function handleCliOwnerPinReset() {
  const idx = process.argv.findIndex((a) => a === '--reset-owner-pin' || a.startsWith('--reset-owner-pin='));
  if (idx === -1) return;
  const flag = process.argv[idx];
  const rawPin = flag.includes('=')
    ? flag.slice('--reset-owner-pin='.length)
    : process.argv[idx + 1] || '';
  const newPin = String(rawPin).trim();
  if (!/^\d{4,6}$/.test(newPin)) {
    dialog.showMessageBoxSync({
      type: 'error',
      title: 'Clinic Manager — Owner PIN Reset',
      message: 'Invalid PIN format. Provide a 4 to 6 digit numeric PIN (example: --reset-owner-pin=5678).',
    });
    return;
  }
  if (fs.existsSync(DB_PATH)) {
    const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
    fs.copyFileSync(DB_PATH, path.join(BACKUP_DIR, `pre-pin-reset-${stamp}.db.bak`));
  }
  const res = applyOwnerPinReset(queryAll, queryOne, execSql, newPin);
  if (res.ok) {
    dialog.showMessageBoxSync({
      type: 'info',
      title: 'Clinic Manager — Owner PIN Reset Complete',
      message: 'Owner / Admin PIN updated cleanly without deleting any patients, prescriptions, inventory, or bills.',
      detail: `Database: ${DB_PATH}\nYou can now sign in with the new Owner PIN.`,
    });
  } else {
    dialog.showMessageBoxSync({
      type: 'error',
      title: 'Clinic Manager — Owner PIN Reset Failed',
      message:
        res.error === 'DUPLICATE_PIN'
          ? 'This PIN is already assigned to another staff role. Choose a different 4-6 digit PIN.'
          : `Could not reset Owner PIN (${res.error || 'UNKNOWN_ERROR'}).`,
    });
  }
}

app.whenReady().then(async () => {
  await initDatabase();
  handleCliOwnerPinReset();
  registerIpcHandlers();
  startElectronLanServer();
  createMainWindow();
});

app.on('window-all-closed', () => {
  if (lanHttpServer) {
    try {
      lanHttpServer.close();
    } catch {
      // ignore
    }
  }
  if (process.platform !== 'darwin') {
    app.quit();
  }
});
