import fs from 'fs';
import http from 'http';
import path from 'path';
import { createRequire } from 'module';
import { fileURLToPath } from 'url';
import express from 'express';
import initSqlJs from 'sql.js';

const require = createRequire(import.meta.url);
const {
  applyOwnerPinReset,
  attachClinicSyncServer,
  ensureInstallationCode,
  ensureRxHeaderColumns,
  generateInstallationCode,
  getTodayIsoDate,
  hashPin,
  hasRequiredSqliteTables,
  isValidInstallationCode,
  logSecurityEvent,
  normalizeInstallationCode,
} = require('./server/clinicLanServer.cjs');

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const PORT = Number(process.env.PORT || 3000);
const isProduction = process.env.NODE_ENV === 'production';

const DATA_DIR = path.resolve(__dirname, 'data');
const DB_PATH = path.join(DATA_DIR, 'clinic.db');

let db: any = null;
let SQLRef: any = null;

function saveDbToDisk() {
  if (!db) return;
  fs.mkdirSync(DATA_DIR, { recursive: true });
  const data = db.export();
  fs.writeFileSync(DB_PATH, Buffer.from(data));
}

function queryAll(sql: string, params: any[] = []) {
  const stmt = db.prepare(sql);
  stmt.bind(params);
  const rows: any[] = [];
  while (stmt.step()) {
    rows.push(stmt.getAsObject());
  }
  stmt.free();
  return rows;
}

function queryOne(sql: string, params: any[] = []) {
  const rows = queryAll(sql, params);
  return rows.length > 0 ? rows[0] : null;
}

function execSql(sql: string, params: any[] = []) {
  db.run(sql, params);
  saveDbToDisk();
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

  const cfgCols = queryAll('PRAGMA table_info(clinic_config)').map((c: any) => c.name);
  if (!cfgCols.includes('installation_code')) {
    db.run("ALTER TABLE clinic_config ADD COLUMN installation_code TEXT DEFAULT ''");
  }
  ensureRxHeaderColumns(queryAll, execSql);

  const preferredCode = normalizeInstallationCode(process.env.CLINIC_INSTALL_CODE || '');
  const initialInstallCode = isValidInstallationCode(preferredCode) ? preferredCode : generateInstallationCode();

  const cfg = queryOne('SELECT * FROM clinic_config WHERE id = 1');
  if (!cfg) {
    db.run(
      `INSERT INTO clinic_config (id, clinic_name_en, clinic_name_mr, doctor_name_en, doctor_name_mr, phone, address, consult_fee, avg_consult_mins, logo_data_url, installation_code, is_setup_complete)
       VALUES (1, 'Sahyadri Health Clinic', 'सह्याद्री हेल्थ क्लिनिक', 'Dr. Rohan Kulkarni (MBBS, MD)', 'डॉ. रोहन कुलकर्णी', '9822011223', 'Station Road, Pune 411001', 300, 10, '', ?, 1)`,
      [initialInstallCode]
    );
  } else {
    ensureInstallationCode(queryAll, queryOne, execSql, preferredCode);
  }

  const staffCount = queryOne('SELECT COUNT(*) AS cnt FROM staff');
  if (!staffCount || staffCount.cnt === 0) {
    const ownerInitialPin = /^\d{4,6}$/.test(String(process.env.OWNER_PIN || '').trim())
      ? String(process.env.OWNER_PIN).trim()
      : '1234';
    db.run(`INSERT INTO staff (name, role, pin) VALUES (?, 'OWNER', ?)`, ['Clinic Owner', hashPin(ownerInitialPin)]);
    db.run(`INSERT INTO staff (name, role, pin) VALUES (?, 'DOCTOR', ?)`, ['Dr. Rohan Kulkarni', hashPin('2222')]);
    db.run(`INSERT INTO staff (name, role, pin) VALUES (?, 'RECEPTION', ?)`, ['Front Desk', hashPin('3333')]);
    db.run(`INSERT INTO staff (name, role, pin) VALUES (?, 'PHARMACY', ?)`, ['Dispensary', hashPin('4444')]);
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
      db.run(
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
    const y = yestDate.getFullYear();
    const m = String(yestDate.getMonth() + 1).padStart(2, '0');
    const d = String(yestDate.getDate()).padStart(2, '0');
    const yesterday = `${y}-${m}-${d}`;

    const followDate = new Date();
    followDate.setDate(followDate.getDate() + 3);
    const fy = followDate.getFullYear();
    const fm = String(followDate.getMonth() + 1).padStart(2, '0');
    const fd = String(followDate.getDate()).padStart(2, '0');
    const followupIso = `${fy}-${fm}-${fd}`;

    db.run(`INSERT INTO patients (mobile, full_name, age, gender, allergies) VALUES ('9876543210', 'Priya Joshi', 34, 'Female', 'Penicillin')`);
    db.run(`INSERT INTO patients (mobile, full_name, age, gender, allergies) VALUES ('9823456789', 'Suresh Patil', 52, 'Male', '')`);
    db.run(`INSERT INTO patients (mobile, full_name, age, gender, allergies) VALUES ('9765432109', 'Meera Deshpande', 28, 'Female', 'Sulfa drugs')`);

    db.run(`INSERT INTO queue_tokens (patient_id, token_number, visit_date, complaint, status) VALUES (1, 1, ?, 'Seasonal cold & fever', 'BILLED')`, [yesterday]);
    db.run(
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
    db.run(
      `INSERT INTO bills (queue_id, prescription_id, patient_id, bill_date, consult_fee, medicine_charges, discount, total_amount, payment_mode)
       VALUES (1, 1, 1, ?, 300, 117, 0, 417, 'UPI / Card')`,
      [yesterday]
    );

    db.run(`INSERT INTO queue_tokens (patient_id, token_number, visit_date, complaint, status) VALUES (2, 1, ?, 'Hypertension checkup', 'BILLED')`, [today]);
    db.run(
      `INSERT INTO bills (queue_id, prescription_id, patient_id, bill_date, consult_fee, medicine_charges, discount, total_amount, payment_mode)
       VALUES (2, NULL, 2, ?, 300, 0, 0, 300, 'Cash')`,
      [today]
    );
    db.run(`INSERT INTO queue_tokens (patient_id, token_number, visit_date, complaint, status) VALUES (1, 2, ?, 'Follow-up cough review', 'SERVING')`, [today]);
    db.run(`INSERT INTO queue_tokens (patient_id, token_number, visit_date, complaint, status) VALUES (3, 3, ?, 'Migraine headache', 'WAITING')`, [today]);
  }

  saveDbToDisk();
}

async function startServer() {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  SQLRef = await initSqlJs({
    locateFile: (file: string) => path.join(__dirname, 'node_modules', 'sql.js', 'dist', file),
  });

  if (fs.existsSync(DB_PATH)) {
    db = new SQLRef.Database(fs.readFileSync(DB_PATH));
  } else {
    db = new SQLRef.Database();
  }
  initSchemaAndSeed();

  const resetOwnerPinEnv = String(process.env.RESET_OWNER_PIN || '').trim();
  if (resetOwnerPinEnv) {
    if (/^\d{4,6}$/.test(resetOwnerPinEnv)) {
      if (fs.existsSync(DB_PATH)) {
        const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
        fs.copyFileSync(DB_PATH, path.join(DATA_DIR, `clinic-pre-pin-reset-${stamp}.db.bak`));
      }
      const resetResult = applyOwnerPinReset(queryAll, queryOne, execSql, resetOwnerPinEnv);
      logSecurityEvent('OWNER_PIN_RESET_VIA_ENV', {
        ok: resetResult.ok,
        action: resetResult.ok ? resetResult.action : resetResult.error,
      });
      if (resetResult.ok) {
        console.log('[Clinic Manager] Owner PIN updated via RESET_OWNER_PIN without deleting clinic data.');
      } else {
        console.warn('[Clinic Manager] RESET_OWNER_PIN skipped:', resetResult.error);
      }
    } else {
      console.warn('[Clinic Manager] RESET_OWNER_PIN ignored: PIN must be 4-6 numeric digits.');
    }
  }

  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', true);

  if (isProduction && process.env.FORCE_HTTPS === 'true') {
    app.use((req, res, next) => {
      const proto = String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim();
      const host = String(req.headers.host || '').split(':')[0];
      const isLocal = host === 'localhost' || host === '127.0.0.1';
      if (proto === 'http' && !isLocal && req.headers.host) {
        return res.redirect(301, `https://${req.headers.host}${req.originalUrl}`);
      }
      return next();
    });
  }

  const httpServer = http.createServer(app);

  attachClinicSyncServer(
    app,
    httpServer,
    {
      queryAll,
      queryOne,
      execSql,
      exportDbBytes: () => db.export(),
      replaceDbBytes: (buf: Buffer) => {
        const candidate = new SQLRef.Database(new Uint8Array(buf));
        if (!hasRequiredSqliteTables(candidate)) {
          candidate.close();
          throw new Error('INVALID_DB');
        }
        db = candidate;
        saveDbToDisk();
      },
      getDataInfo: () => ({ db_path: DB_PATH, data_dir: DATA_DIR }),
      port: PORT,
      isElectron: false,
    },
    {}
  );

  if (!isProduction) {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: {
        middlewareMode: true,
        allowedHosts: true,
        hmr: process.env.DISABLE_HMR !== 'true',
        ws: {
          server: httpServer,
          path: '/__vite_ws',
        },
      },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distDir = path.resolve(__dirname, 'dist');
    app.use(express.static(distDir, { dotfiles: 'ignore' }));
    app.get('*', (_req, res) => {
      res.sendFile(path.join(distDir, 'index.html'));
    });
  }

  app.use((_err: unknown, req: express.Request, res: express.Response, _next: express.NextFunction) => {
    logSecurityEvent('UNHANDLED_HTTP_ERROR', { path: req.path, method: req.method });
    if (res.headersSent) return;
    res.status(500).send('Internal Server Error');
  });

  httpServer.listen(PORT, '0.0.0.0', () => {
    console.log(`Clinic Manager Sync Server listening on http://0.0.0.0:${PORT}`);
  });
}

startServer().catch((err) => {
  console.error('Failed to start Clinic Manager server:', err);
  process.exit(1);
});
