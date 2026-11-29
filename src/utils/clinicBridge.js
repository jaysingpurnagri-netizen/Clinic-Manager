import initSqlJs from 'sql.js';
import { buildCsvWithBom, getTodayIsoDate } from './clinicLogic';
import {
  connectSyncWebSocket,
  probeServerAvailable,
  serverClinicAPI,
  syncEvents,
} from './networkSyncClient';

const DB_STORAGE_KEY = 'clinic_manager_sqlite_v1';
const CHANNEL_NAME = 'clinic-manager-sync';

let browserDbPromise = null;
let dbInstance = null;
let SQLRef = null;
let channel = null;

const queueListeners = new Set();
const configListeners = new Set();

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

function persistBrowserDb() {
  if (!dbInstance) return;
  try {
    const exported = dbInstance.export();
    localStorage.setItem(DB_STORAGE_KEY, uint8ToBase64(exported));
  } catch {
    // ignore quota errors
  }
}

async function reloadDbFromStorage() {
  if (!SQLRef) return;
  const saved = localStorage.getItem(DB_STORAGE_KEY);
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
      phone TEXT DEFAULT '',
      address TEXT DEFAULT '',
      consult_fee REAL DEFAULT 300,
      avg_consult_mins INTEGER DEFAULT 10,
      logo_data_url TEXT DEFAULT '',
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

  const cfg = queryOne('SELECT * FROM clinic_config WHERE id = 1');
  if (!cfg) {
    dbInstance.run(
      `INSERT INTO clinic_config (id, clinic_name_en, clinic_name_mr, doctor_name_en, doctor_name_mr, phone, address, consult_fee, avg_consult_mins, logo_data_url, is_setup_complete)
       VALUES (1, 'Sahyadri Health Clinic', 'सह्याद्री हेल्थ क्लिनिक', 'Dr. Rohan Kulkarni (MBBS, MD)', 'डॉ. रोहन कुलकर्णी', '9822011223', 'Station Road, Pune 411001', 300, 10, '', 1)`
    );
  }

  const staffCount = queryOne('SELECT COUNT(*) AS cnt FROM staff');
  if (!staffCount || staffCount.cnt === 0) {
    dbInstance.run(`INSERT INTO staff (name, role, pin) VALUES ('Clinic Owner', 'OWNER', '1234')`);
    dbInstance.run(`INSERT INTO staff (name, role, pin) VALUES ('Dr. Rohan Kulkarni', 'DOCTOR', '2222')`);
    dbInstance.run(`INSERT INTO staff (name, role, pin) VALUES ('Front Desk', 'RECEPTION', '3333')`);
    dbInstance.run(`INSERT INTO staff (name, role, pin) VALUES ('Dispensary', 'PHARMACY', '4444')`);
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

async function ensureBrowserDb() {
  if (dbInstance) return dbInstance;
  if (!browserDbPromise) {
    browserDbPromise = (async () => {
      SQLRef = await initSqlJs({
        locateFile: () => './sql-wasm.wasm',
      });
      const saved = localStorage.getItem(DB_STORAGE_KEY);
      if (saved) {
        try {
          dbInstance = new SQLRef.Database(base64ToUint8(saved));
        } catch {
          dbInstance = new SQLRef.Database();
        }
      } else {
        dbInstance = new SQLRef.Database();
      }
      seedBrowserDatabase();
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
    data_dir: 'Browser Offline SQLite (localStorage)',
    db_path: 'clinic.db (WebAssembly SQLite)',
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
  async getConfig() {
    await ensureBrowserDb();
    return queryConfig();
  },
  async saveConfig(payload) {
    await ensureBrowserDb();
    execSql(
      `UPDATE clinic_config SET
        clinic_name_en = ?, clinic_name_mr = ?, doctor_name_en = ?, doctor_name_mr = ?,
        phone = ?, address = ?, consult_fee = ?, avg_consult_mins = ?, logo_data_url = ?, is_setup_complete = ?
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
    return notifyConfigChange();
  },
  async verifyPin(pin) {
    await ensureBrowserDb();
    const user = queryOne('SELECT id, name, role, pin FROM staff WHERE pin = ?', [String(pin || '').trim()]);
    if (!user) return { ok: false };
    return { ok: true, user };
  },
  async getStaff() {
    await ensureBrowserDb();
    return queryAll('SELECT id, name, role, pin, created_at FROM staff ORDER BY id ASC');
  },
  async saveStaff(staff) {
    await ensureBrowserDb();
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
  },
  async deleteStaff(id) {
    await ensureBrowserDb();
    const target = queryOne('SELECT * FROM staff WHERE id = ?', [id]);
    if (target && target.role === 'OWNER') {
      const owners = queryOne("SELECT COUNT(*) AS cnt FROM staff WHERE role = 'OWNER'");
      if (owners && owners.cnt <= 1) return { ok: false, error: 'LAST_OWNER' };
    }
    execSql('DELETE FROM staff WHERE id = ?', [id]);
    return { ok: true, staff: queryAll('SELECT id, name, role, pin, created_at FROM staff ORDER BY id ASC') };
  },
  async lookupPatientByMobile(mobile) {
    await ensureBrowserDb();
    const patient = queryOne('SELECT * FROM patients WHERE mobile = ?', [String(mobile || '').trim()]);
    if (!patient) return null;
    const pastVisits = queryAll(
      `SELECT id, visit_date, diagnosis, bp, pulse, temp, weight, spo2, medicines_json, advice, followup_days
       FROM prescriptions WHERE patient_id = ? ORDER BY id DESC`,
      [patient.id]
    );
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
      `SELECT p.*, (SELECT COUNT(*) FROM queue_tokens q WHERE q.patient_id = p.id) AS total_visits
       FROM patients p ORDER BY p.id DESC`
    );
  },
  async registerToken(payload) {
    await ensureBrowserDb();
    const mobile = String(payload.mobile || '').trim();
    const visitDate = getTodayIsoDate();
    let patient = queryOne('SELECT * FROM patients WHERE mobile = ?', [mobile]);
    if (patient) {
      execSql('UPDATE patients SET full_name = ?, age = ?, gender = ?, allergies = ? WHERE id = ?', [
        payload.full_name,
        Number(payload.age) || 0,
        payload.gender || 'Male',
        payload.allergies || '',
        patient.id,
      ]);
      patient = queryOne('SELECT * FROM patients WHERE id = ?', [patient.id]);
    } else {
      execSql('INSERT INTO patients (mobile, full_name, age, gender, allergies) VALUES (?, ?, ?, ?, ?)', [
        mobile,
        payload.full_name,
        Number(payload.age) || 0,
        payload.gender || 'Male',
        payload.allergies || '',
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
    const queueState = notifyQueueChange();
    return { token, patient, queueState };
  },
  async getQueueState(visitDate) {
    await ensureBrowserDb();
    return queryQueueState(visitDate || getTodayIsoDate());
  },
  async callNextPatient() {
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
    const next = queryOne(
      "SELECT * FROM queue_tokens WHERE visit_date = ? AND status = 'WAITING' ORDER BY token_number ASC LIMIT 1",
      [visitDate]
    );
    if (next) {
      execSql("UPDATE queue_tokens SET status = 'SERVING', called_at = CURRENT_TIMESTAMP WHERE id = ?", [next.id]);
    }
    return notifyQueueChange();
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
    return notifyQueueChange();
  },
  async getPatientPastVisits(patientId) {
    await ensureBrowserDb();
    return queryAll('SELECT * FROM prescriptions WHERE patient_id = ? ORDER BY id DESC', [patientId]);
  },
  async saveConsultation(payload) {
    await ensureBrowserDb();
    const visitDate = getTodayIsoDate();
    const followupDays = Math.max(0, Number(payload.followup_days) || 0);
    let followupDate = '';
    if (followupDays > 0) {
      const dt = new Date();
      dt.setDate(dt.getDate() + followupDays);
      followupDate = getTodayIsoDate(dt);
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
    const prescription = queryOne('SELECT * FROM prescriptions ORDER BY id DESC LIMIT 1');
    const queueState = notifyQueueChange();
    return { prescription, queueState };
  },
  async getMedicines() {
    await ensureBrowserDb();
    return queryAll('SELECT * FROM medicines ORDER BY name ASC');
  },
  async saveMedicine(med) {
    await ensureBrowserDb();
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
  },
  async deleteMedicine(id) {
    await ensureBrowserDb();
    execSql('DELETE FROM medicines WHERE id = ?', [id]);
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
         AND NOT EXISTS (SELECT 1 FROM bills b WHERE b.queue_id = q.id)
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
      `SELECT b.*, p.full_name, p.mobile FROM bills b JOIN patients p ON p.id = b.patient_id ORDER BY b.id DESC LIMIT 1`
    );
    const queueState = notifyQueueChange();
    return { bill, queueState };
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
  },
  async getOwnerAnalytics() {
    await ensureBrowserDb();
    const dailyFootfall7d = [];
    for (let i = 6; i >= 0; i -= 1) {
      const dt = new Date();
      dt.setDate(dt.getDate() - i);
      const iso = getTodayIsoDate(dt);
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
       ORDER BY bill_date DESC, id DESC`
    );
  },
  async importBranchReport(jsonStr) {
    await ensureBrowserDb();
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
    dbInstance = new SQLRef.Database(new Uint8Array(fileBytes));
    persistBrowserDb();
    notifyQueueChange();
    notifyConfigChange();
    return { ok: true };
  },
  async openDataFolder() {
    return { ok: true, dataDir: 'Browser Offline SQLite (localStorage)' };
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
  async announceTv() {
    return { ok: false };
  },
  signOut() {},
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
};

let cachedUnifiedApi = null;

export function getClinicAPI() {
  if (cachedUnifiedApi) return cachedUnifiedApi;

  if (typeof window !== 'undefined' && window.clinicAPI) {
    const electronApi = window.clinicAPI;
    connectSyncWebSocket('http://127.0.0.1:4545');
    cachedUnifiedApi = {
      ...electronApi,
      signOut: () => {},
      getNetworkInfo: electronApi.getNetworkInfo || (() => browserClinicAPI.getNetworkInfo()),
      announceTv: electronApi.announceTv || (() => browserClinicAPI.announceTv()),
      onDevicesUpdated: syncEvents.onDevicesUpdated,
      onTvAnnounce: syncEvents.onTvAnnounce,
      onStockUpdated: syncEvents.onStockUpdated,
      onUnauthorized: syncEvents.onUnauthorized,
    };
    return cachedUnifiedApi;
  }

  const asyncMethods = [
    'getConfig',
    'saveConfig',
    'verifyPin',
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
    'saveConsultation',
    'getMedicines',
    'saveMedicine',
    'deleteMedicine',
    'getPendingBills',
    'createBill',
    'getTodayBillsAndSummary',
    'getFollowups',
    'markFollowupReminded',
    'getDailySummary',
    'getOwnerAnalytics',
    'getBillsHistory',
    'importBranchReport',
    'exportCsv',
    'createBackup',
    'backupToCustomFolder',
    'restoreBackup',
    'openDataFolder',
    'getNetworkInfo',
    'announceTv',
    'printCurrentPage',
    'savePrescriptionPdf',
  ];

  const gateway = {
    isElectron: false,
    signOut() {
      serverClinicAPI.signOut();
    },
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
    onTvAnnounce: syncEvents.onTvAnnounce,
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
