const { app, BrowserWindow, ipcMain, dialog, shell, Menu } = require('electron');
const path = require('path');
const fs = require('fs');
const http = require('http');
const express = require('express');
const initSqlJs = require('sql.js');
const { attachClinicSyncServer, getLanUrls } = require('../server/clinicLanServer.cjs');

const isDev = !app.isPackaged;
const LAN_PORT = Number(process.env.CLINIC_LAN_PORT || 4545);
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

function getTodayIsoDate() {
  const now = new Date();
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, '0');
  const d = String(now.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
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
      phone TEXT DEFAULT '',
      address TEXT DEFAULT '',
      consult_fee REAL DEFAULT 300,
      avg_consult_mins INTEGER DEFAULT 10,
      logo_data_url TEXT DEFAULT '',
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

  const cfg = queryOne('SELECT * FROM clinic_config WHERE id = 1');
  if (!cfg) {
    db.run(
      `INSERT INTO clinic_config (id, clinic_name_en, clinic_name_mr, doctor_name_en, doctor_name_mr, phone, address, consult_fee, avg_consult_mins, logo_data_url, is_setup_complete)
       VALUES (1, 'Sahyadri Health Clinic', 'सह्याद्री हेल्थ क्लिनिक', 'Dr. Rohan Kulkarni (MBBS, MD)', 'डॉ. रोहन कुलकर्णी', '9822011223', 'Station Road, Pune 411001', 300, 10, '', 0)`
    );
  }

  const staffCount = queryOne('SELECT COUNT(*) AS cnt FROM staff');
  if (!staffCount || staffCount.cnt === 0) {
    db.run(`INSERT INTO staff (name, role, pin) VALUES ('Clinic Owner', 'OWNER', '1234')`);
    db.run(`INSERT INTO staff (name, role, pin) VALUES ('Dr. Rohan Kulkarni', 'DOCTOR', '2222')`);
    db.run(`INSERT INTO staff (name, role, pin) VALUES ('Front Desk', 'RECEPTION', '3333')`);
    db.run(`INSERT INTO staff (name, role, pin) VALUES ('Dispensary', 'PHARMACY', '4444')`);
  }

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

function escapeCsvCell(value) {
  const str = value === null || value === undefined ? '' : String(value);
  if (str.includes('"') || str.includes(',') || str.includes('\n') || str.includes('\r')) {
    return `"${str.replace(/"/g, '""')}"`;
  }
  return str;
}

function buildCsvWithBom(headers, rows) {
  const BOM = '\uFEFF';
  const headerLine = headers.map(escapeCsvCell).join(',');
  const bodyLines = rows.map((row) => row.map(escapeCsvCell).join(','));
  return BOM + [headerLine, ...bodyLines].join('\r\n');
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
    return { ...cfg, data_dir: DATA_DIR, db_path: DB_PATH };
  });

  ipcMain.handle('clinic:saveConfig', (_event, payload) => {
    execSql(
      `UPDATE clinic_config SET
        clinic_name_en = ?,
        clinic_name_mr = ?,
        doctor_name_en = ?,
        doctor_name_mr = ?,
        phone = ?,
        address = ?,
        consult_fee = ?,
        avg_consult_mins = ?,
        logo_data_url = ?,
        is_setup_complete = ?
      WHERE id = 1`,
      [
        payload.clinic_name_en || '',
        payload.clinic_name_mr || '',
        payload.doctor_name_en || '',
        payload.doctor_name_mr || '',
        payload.phone || '',
        payload.address || '',
        Number(payload.consult_fee) || 300,
        Number(payload.avg_consult_mins) || 10,
        payload.logo_data_url || '',
        payload.is_setup_complete ? 1 : 0,
      ]
    );
    const updated = { ...queryOne('SELECT * FROM clinic_config WHERE id = 1'), data_dir: DATA_DIR, db_path: DB_PATH };
    broadcastEvent('clinic:configUpdated', updated);
    return updated;
  });

  ipcMain.handle('clinic:verifyPin', (_event, pin) => {
    const user = queryOne('SELECT id, name, role, pin FROM staff WHERE pin = ?', [String(pin || '').trim()]);
    if (!user) return { ok: false };
    return { ok: true, user };
  });

  ipcMain.handle('clinic:getStaff', () => {
    return queryAll('SELECT id, name, role, pin, created_at FROM staff ORDER BY id ASC');
  });

  ipcMain.handle('clinic:saveStaff', (_event, staff) => {
    if (staff.id) {
      execSql('UPDATE staff SET name = ?, role = ?, pin = ? WHERE id = ?', [
        staff.name,
        staff.role,
        String(staff.pin),
        staff.id,
      ]);
    } else {
      execSql('INSERT INTO staff (name, role, pin) VALUES (?, ?, ?)', [
        staff.name,
        staff.role,
        String(staff.pin),
      ]);
    }
    return queryAll('SELECT id, name, role, pin, created_at FROM staff ORDER BY id ASC');
  });

  ipcMain.handle('clinic:deleteStaff', (_event, id) => {
    const target = queryOne('SELECT * FROM staff WHERE id = ?', [id]);
    if (target && target.role === 'OWNER') {
      const owners = queryOne("SELECT COUNT(*) AS cnt FROM staff WHERE role = 'OWNER'");
      if (owners && owners.cnt <= 1) {
        return { ok: false, error: 'LAST_OWNER' };
      }
    }
    execSql('DELETE FROM staff WHERE id = ?', [id]);
    return { ok: true, staff: queryAll('SELECT id, name, role, pin, created_at FROM staff ORDER BY id ASC') };
  });

  ipcMain.handle('clinic:lookupPatientByMobile', (_event, mobile) => {
    const clean = String(mobile || '').trim();
    const patient = queryOne('SELECT * FROM patients WHERE mobile = ?', [clean]);
    if (!patient) return null;
    const visits = queryAll(
      `SELECT id, visit_date, diagnosis, bp, pulse, temp, weight, spo2, medicines_json, advice, followup_days
       FROM prescriptions WHERE patient_id = ? ORDER BY id DESC`,
      [patient.id]
    );
    const totalCount = queryOne('SELECT COUNT(*) AS cnt FROM queue_tokens WHERE patient_id = ?', [patient.id]);
    return {
      patient,
      totalVisits: totalCount ? totalCount.cnt : visits.length,
      pastVisits: visits,
    };
  });

  ipcMain.handle('clinic:getPatients', () => {
    return queryAll(
      `SELECT p.*, (SELECT COUNT(*) FROM queue_tokens q WHERE q.patient_id = p.id) AS total_visits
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

  ipcMain.handle('clinic:callNextPatient', () => {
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
    const next = queryOne(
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
    return queryAll(
      `SELECT * FROM prescriptions WHERE patient_id = ? ORDER BY id DESC`,
      [patientId]
    );
  });

  ipcMain.handle('clinic:saveConsultation', (_event, payload) => {
    const visitDate = getTodayIsoDate();
    const followupDays = Math.max(0, Number(payload.followup_days) || 0);
    let followupDate = '';
    if (followupDays > 0) {
      const dt = new Date();
      dt.setDate(dt.getDate() + followupDays);
      followupDate = dt.toISOString().slice(0, 10);
    }

    const meds = Array.isArray(payload.medicines) ? payload.medicines : [];
    let calculatedMedCharges = 0;

    for (const med of meds) {
      const inv = queryOne('SELECT * FROM medicines WHERE LOWER(name) = LOWER(?) LIMIT 1', [med.medicine_name]);
      const qty = Math.max(1, Number(med.qty) || 1);
      if (inv) {
        calculatedMedCharges += Number(inv.mrp || 0);
        const newQty = Math.max(0, Number(inv.stock_qty) - qty);
        execSql('UPDATE medicines SET stock_qty = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?', [newQty, inv.id]);
      }
    }

    execSql(
      `INSERT INTO prescriptions (
        queue_id, patient_id, visit_date, bp, pulse, temp, weight, spo2,
        diagnosis, medicines_json, advice, followup_days, followup_date, medicine_charges
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        payload.queue_id || null,
        payload.patient_id,
        visitDate,
        payload.bp || '',
        payload.pulse || '',
        payload.temp || '',
        payload.weight || '',
        payload.spo2 || '',
        payload.diagnosis || '',
        JSON.stringify(meds),
        payload.advice || '',
        followupDays,
        followupDate,
        Math.round(calculatedMedCharges * 100) / 100,
      ]
    );

    if (payload.queue_id) {
      execSql("UPDATE queue_tokens SET status = 'COMPLETED', completed_at = CURRENT_TIMESTAMP WHERE id = ?", [
        payload.queue_id,
      ]);
    }

    const lastRx = queryOne('SELECT * FROM prescriptions ORDER BY id DESC LIMIT 1');
    const queueState = getQueueState(visitDate);
    broadcastEvent('clinic:queueUpdated', queueState);
    return { prescription: lastRx, queueState };
  });

  ipcMain.handle('clinic:getMedicines', () => {
    return queryAll('SELECT * FROM medicines ORDER BY name ASC');
  });

  ipcMain.handle('clinic:saveMedicine', (_event, med) => {
    if (med.id) {
      execSql(
        `UPDATE medicines SET name = ?, batch_no = ?, expiry_date = ?, stock_qty = ?, min_stock = ?, mrp = ?, supplier = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?`,
        [
          med.name,
          med.batch_no,
          med.expiry_date,
          Number(med.stock_qty) || 0,
          Number(med.min_stock) || 15,
          Number(med.mrp) || 0,
          med.supplier || '',
          med.id,
        ]
      );
    } else {
      execSql(
        `INSERT INTO medicines (name, batch_no, expiry_date, stock_qty, min_stock, mrp, supplier) VALUES (?, ?, ?, ?, ?, ?, ?)`,
        [
          med.name,
          med.batch_no,
          med.expiry_date,
          Number(med.stock_qty) || 0,
          Number(med.min_stock) || 15,
          Number(med.mrp) || 0,
          med.supplier || '',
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
        payload.patient_id,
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
      const iso = dt.toISOString().slice(0, 10);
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
    const parsed = JSON.parse(jsonStr);
    execSql(
      'INSERT INTO branch_reports (branch_name, report_date, total_patients, total_revenue, raw_json) VALUES (?, ?, ?, ?, ?)',
      [
        parsed.branch_name || 'Branch Clinic',
        parsed.report_date || getTodayIsoDate(),
        Number(parsed.total_patients) || 0,
        Number(parsed.total_revenue) || 0,
        jsonStr,
      ]
    );
    return queryAll('SELECT * FROM branch_reports ORDER BY id DESC');
  });

  ipcMain.handle('clinic:exportCsv', (_event, type) => {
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

    const outPath = path.join(EXPORT_DIR, `${type}-${stamp}.csv`);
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
    const buf = fs.readFileSync(res.filePaths[0]);
    db = new SQL.Database(buf);
    saveDbToDisk();
    broadcastEvent('clinic:queueUpdated', getQueueState());
    return { ok: true, filePath: res.filePaths[0] };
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
    const ext = path.extname(res.filePaths[0]).slice(1).toLowerCase() || 'png';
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
    const res = await dialog.showSaveDialog(mainWindow, {
      defaultPath: path.join(EXPORT_DIR, `${suggestedName || 'prescription'}.pdf`),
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
        db = new SQL.Database(new Uint8Array(buf));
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
    lanApp.use(express.static(distDir));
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
    mainWindow.loadURL('http://localhost:3000');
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

app.whenReady().then(async () => {
  await initDatabase();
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
