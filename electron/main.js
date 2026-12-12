const { app, BrowserWindow, ipcMain, dialog, shell, Menu, safeStorage, screen } = require('electron');
const crypto = require('crypto');
const fs = require('fs');
const http = require('http');
const https = require('https');
const path = require('path');
const express = require('express');
const initSqlJs = require('sql.js');
const {
  applyOwnerPinReset,
  attachClinicSyncServer,
  buildCsvWithBom: sharedBuildCsvWithBom,
  createRelayPrefsManager,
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
  recoverOwnerPinWithCode,
  sanitizeLogoDataUrl,
  sanitizePublicConfig,
  sanitizeQueueForPublic,
  verifyPin,
} = require('../server/clinicLanServer.cjs');
const {
  atomicWriteFileSync,
  checkPinLockout,
  checkSqliteIntegrity,
  clearPinLockout,
  createDatabaseAdapter,
  createEncryptedBackupBuffer,
  decryptDbBuffer,
  getTodayIsoDate,
  isLegacyDefaultHash,
  loadOrCreateKeystore,
  pruneBackups,
  recordPinFailure,
  recordSecurityAudit,
  runClinicMigrations,
  seedDemoDatabase,
  validateLoginPinFormat,
  validateNewPin,
} = require('../server/clinicSecurityDb.cjs');
const {
  BusinessRuleError,
  createBillTx,
  registerTokenTx,
  saveConsultationTx,
  voidBillTx,
} = require('../server/clinicBusinessLogic.cjs');
const { ensureLocalTlsCertificates } = require('../server/clinicTls.cjs');

const isDev = !app.isPackaged;
const LAN_PORT = Number(process.env.CLINIC_LAN_PORT || 4545);
const LAN_HTTPS_PORT = Number(process.env.CLINIC_LAN_HTTPS_PORT || LAN_PORT + 443);
const MAX_RESTORE_BYTES = 15 * 1024 * 1024;
const MAX_LOGO_FILE_BYTES = 1024 * 1024;

let mainWindow = null;
let tvWindow = null;
let db = null;
let SQL = null;
let keystore = null;
let dbAdapter = null;
let lanSync = null;
let lanHttpServer = null;
let lanHttpsServer = null;
let rootCaPath = null;
let suppressLanEmit = false;

let appMode = process.env.CLINIC_MODE === 'demo' ? 'demo' : 'production';
let DATA_DIR = '';
let DB_PATH = '';
let BACKUP_DIR = '';
let EXPORT_DIR = '';
let TV_PREFS_PATH = '';

let activeElectronSession = null;
let electronRelayManager = null;

function getTvPrefsPath() {
  if (!TV_PREFS_PATH && DATA_DIR) {
    TV_PREFS_PATH = path.join(DATA_DIR, 'clinic-tv-prefs.json');
  }
  return TV_PREFS_PATH;
}

function loadTvPrefs() {
  const defaults = { autoOpen: false, fullscreen: false, bounds: null, displayId: null };
  try {
    const filePath = getTvPrefsPath();
    if (!filePath || !fs.existsSync(filePath)) return defaults;
    const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    const b = parsed?.bounds;
    const validBounds =
      b &&
      Number.isFinite(Number(b.x)) &&
      Number.isFinite(Number(b.y)) &&
      Number(b.width) >= 400 &&
      Number(b.height) >= 300
        ? {
            x: Math.round(Number(b.x)),
            y: Math.round(Number(b.y)),
            width: Math.round(Number(b.width)),
            height: Math.round(Number(b.height)),
          }
        : null;
    return {
      autoOpen: Boolean(parsed?.autoOpen),
      fullscreen: Boolean(parsed?.fullscreen),
      bounds: validBounds,
      displayId: parsed?.displayId ?? null,
    };
  } catch {
    return defaults;
  }
}

function saveTvPrefs(patch = {}) {
  const current = loadTvPrefs();
  const next = {
    ...current,
    ...patch,
  };
  try {
    const filePath = getTvPrefsPath();
    if (filePath) {
      atomicWriteFileSync(filePath, JSON.stringify(next, null, 2));
    }
  } catch {
    // ignore non-fatal pref write errors
  }
  return next;
}

function resolveTvWindowBounds() {
  const prefs = loadTvPrefs();
  const displays = screen.getAllDisplays();
  const primary = screen.getPrimaryDisplay();

  if (prefs.bounds) {
    const b = prefs.bounds;
    const cx = b.x + Math.round(b.width / 2);
    const cy = b.y + Math.round(b.height / 2);
    const matched = displays.find((d) => {
      const wa = d.workArea;
      return cx >= wa.x && cx <= wa.x + wa.width && cy >= wa.y && cy <= wa.y + wa.height;
    });
    if (matched) {
      return b;
    }
  }

  const external = displays.find((d) => d.id !== primary.id);
  if (external) {
    const wa = external.workArea;
    return {
      x: wa.x + 24,
      y: wa.y + 24,
      width: Math.max(800, Math.min(1280, wa.width - 48)),
      height: Math.max(600, Math.min(840, wa.height - 48)),
    };
  }

  return { width: 1200, height: 800 };
}

function openOrFocusTvWindow({ focus = true } = {}) {
  if (tvWindow && !tvWindow.isDestroyed()) {
    if (focus) tvWindow.focus();
    return { ok: true };
  }
  const prefs = loadTvPrefs();
  const bounds = resolveTvWindowBounds();
  tvWindow = new BrowserWindow({
    ...bounds,
    title: 'Clinic Manager - Waiting Room Token Display',
    icon: getAppIconPath(),
    webPreferences: {
      preload: path.join(__dirname, 'preloadTv.js'),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });
  tvWindow.setMenuBarVisibility(false);

  let saveTimer = null;
  const scheduleBoundsSave = () => {
    if (saveTimer) clearTimeout(saveTimer);
    saveTimer = setTimeout(() => {
      if (!tvWindow || tvWindow.isDestroyed()) return;
      const isFull = tvWindow.isFullScreen();
      const b = tvWindow.getBounds();
      const disp = screen.getDisplayMatching(b);
      saveTvPrefs({
        fullscreen: isFull,
        bounds: isFull ? loadTvPrefs().bounds : b,
        displayId: disp?.id ?? null,
      });
    }, 300);
  };

  tvWindow.on('moved', scheduleBoundsSave);
  tvWindow.on('resized', scheduleBoundsSave);
  tvWindow.on('enter-full-screen', () => saveTvPrefs({ fullscreen: true }));
  tvWindow.on('leave-full-screen', () => saveTvPrefs({ fullscreen: false }));
  tvWindow.once('ready-to-show', () => {
    if (!tvWindow || tvWindow.isDestroyed()) return;
    if (prefs.fullscreen) {
      tvWindow.setFullScreen(true);
    }
    if (!focus && mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.focus();
    }
  });

  if (isDev) {
    tvWindow.loadURL('http://localhost:3000/?tv=1');
  } else {
    tvWindow.loadFile(path.join(__dirname, '..', 'dist', 'index.html'), { query: { tv: '1' } });
  }
  tvWindow.on('closed', () => {
    if (saveTimer) clearTimeout(saveTimer);
    tvWindow = null;
  });
  return { ok: true };
}

function isWritableDirectory(dirPath) {
  try {
    fs.mkdirSync(dirPath, { recursive: true });
    const probe = path.join(dirPath, `.write-test-${process.pid}-${Date.now()}`);
    fs.writeFileSync(probe, '');
    fs.unlinkSync(probe);
    return true;
  } catch {
    return false;
  }
}

function resolveDataDir() {
  if (process.platform === 'win32') {
    const legacyDir = 'C:\\ClinicManager';
    // Preserve existing legacy clinic installations untouched when writable
    if (fs.existsSync(path.join(legacyDir, 'clinic.db')) && isWritableDirectory(legacyDir)) {
      return legacyDir;
    }
    const programDataBase = process.env.PROGRAMDATA
      ? path.join(process.env.PROGRAMDATA, 'ClinicManager')
      : path.join(app.getPath('userData'), 'ClinicManager');
    if (isWritableDirectory(programDataBase)) {
      return programDataBase;
    }
    const fallback = path.join(app.getPath('userData'), 'ClinicManager');
    fs.mkdirSync(fallback, { recursive: true });
    return fallback;
  }
  const fallback = path.join(app.getPath('userData'), 'ClinicManager');
  fs.mkdirSync(fallback, { recursive: true });
  return fallback;
}

function updateActivePathsForMode(mode) {
  appMode = mode === 'demo' ? 'demo' : 'production';
  DB_PATH = path.join(DATA_DIR, appMode === 'demo' ? 'clinic-demo.db' : 'clinic.db');
  BACKUP_DIR = path.join(DATA_DIR, appMode === 'demo' ? 'backups-demo' : 'backups');
  EXPORT_DIR = path.join(DATA_DIR, appMode === 'demo' ? 'exports-demo' : 'exports');
  fs.mkdirSync(BACKUP_DIR, { recursive: true });
  fs.mkdirSync(EXPORT_DIR, { recursive: true });
}

function queryAll(sql, params = []) {
  return dbAdapter.queryAll(sql, params);
}

function queryOne(sql, params = []) {
  return dbAdapter.queryOne(sql, params);
}

function execSql(sql, params = []) {
  return dbAdapter.execSql(sql, params);
}

function isFromMainWindow(event) {
  return Boolean(mainWindow && !mainWindow.isDestroyed() && event?.sender === mainWindow.webContents);
}

function isFromTvWindow(event) {
  return Boolean(tvWindow && !tvWindow.isDestroyed() && event?.sender === tvWindow.webContents);
}

function requireElectronRole(event, allowedRoles = null, { allowDuringPinChange = false } = {}) {
  if (!isFromMainWindow(event)) {
    return { ok: false, error: 'FORBIDDEN' };
  }
  if (!activeElectronSession) {
    return { ok: false, error: 'UNAUTHORIZED' };
  }
  const live = queryOne('SELECT id, name, role, must_change_pin FROM staff WHERE id = ?', [activeElectronSession.id]);
  if (!live) {
    activeElectronSession = null;
    return { ok: false, error: 'UNAUTHORIZED' };
  }
  activeElectronSession = {
    id: Number(live.id),
    name: String(live.name),
    role: String(live.role),
    must_change_pin: Number(live.must_change_pin) === 1,
  };
  if (activeElectronSession.must_change_pin && !allowDuringPinChange) {
    return { ok: false, error: 'PIN_CHANGE_REQUIRED' };
  }
  if (Array.isArray(allowedRoles) && !allowedRoles.includes(activeElectronSession.role)) {
    return { ok: false, error: 'FORBIDDEN' };
  }
  return { ok: true, user: activeElectronSession };
}

function getPreferredInstallCode() {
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
  return developerCopyCode;
}

function initializeDatabaseInstance(targetPath, mode) {
  let instance = null;
  let wasPlaintext = false;
  let preMigBytes = null;

  if (fs.existsSync(targetPath)) {
    const fileBuffer = fs.readFileSync(targetPath);
    const decrypted = decryptDbBuffer(fileBuffer, keystore.dek);
    wasPlaintext = decrypted.wasPlaintext;
    preMigBytes = decrypted.sqliteBytes;
    instance = new SQL.Database(new Uint8Array(decrypted.sqliteBytes));
    if (!hasRequiredSqliteTables(instance) || !checkSqliteIntegrity(instance)) {
      instance.close();
      throw new Error(`CORRUPTED_DATABASE:${targetPath}`);
    }
  } else {
    instance = new SQL.Database();
  }

  const backupDir = path.join(DATA_DIR, mode === 'demo' ? 'backups-demo' : 'backups');
  fs.mkdirSync(backupDir, { recursive: true });
  if (wasPlaintext && preMigBytes) {
    const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
    const migBak = path.join(backupDir, `pre-migration-${stamp}.clinicbak`);
    atomicWriteFileSync(migBak, createEncryptedBackupBuffer(preMigBytes, keystore.dek));
  }

  runClinicMigrations(instance);

  const qAll = (sql, params = []) => {
    const stmt = instance.prepare(sql);
    stmt.bind(params);
    const rows = [];
    while (stmt.step()) rows.push(stmt.getAsObject());
    stmt.free();
    return rows;
  };
  const qOne = (sql, params = []) => {
    const rows = qAll(sql, params);
    return rows.length > 0 ? rows[0] : null;
  };
  const exSql = (sql, params = []) => {
    instance.run(sql, params);
  };

  if (mode === 'demo') {
    seedDemoDatabase(instance, exSql);
  } else {
    // Production mode: NEVER inject default PINs or sample patient records
    const preferredCode = getPreferredInstallCode();
    const initialInstallCode = isValidInstallationCode(preferredCode) ? preferredCode : generateInstallationCode();
    const cfg = qOne('SELECT * FROM clinic_config WHERE id = 1');
    if (!cfg) {
      instance.run(
        `INSERT INTO clinic_config (
           id, clinic_name_en, clinic_name_mr, doctor_name_en, doctor_name_mr,
           phone, address, consult_fee, avg_consult_mins, logo_data_url,
           installation_code, is_setup_complete
         ) VALUES (1, '', '', '', '', '', '', 300, 10, '', ?, 0)`,
        [initialInstallCode]
      );
    } else {
      ensureInstallationCode(qAll, qOne, exSql, preferredCode);
    }
    ensureRxHeaderColumns(qAll, exSql);
  }

  return instance;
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
       rx.medicine_charges,
       rx.is_locked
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
       medicine_charges,
       is_locked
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

function ensureRxTemplatesTable() {
  const existing = queryOne("SELECT name FROM sqlite_master WHERE type='table' AND name='rx_templates'");
  if (!existing) {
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
  }
}

function broadcastEvent(channel, fullPayload, publicPayload = null) {
  if (mainWindow && !mainWindow.isDestroyed()) {
    const payloadForMain =
      channel === 'clinic:queueUpdated' && !activeElectronSession
        ? publicPayload || sanitizeQueueForPublic(fullPayload)
        : fullPayload;
    mainWindow.webContents.send(channel, payloadForMain);
  }
  if (tvWindow && !tvWindow.isDestroyed()) {
    if (channel === 'clinic:queueUpdated') {
      tvWindow.webContents.send(channel, publicPayload || sanitizeQueueForPublic(fullPayload));
    } else if (channel === 'clinic:configUpdated') {
      tvWindow.webContents.send(channel, publicPayload || sanitizePublicConfig(fullPayload));
    } else if (channel === 'clinic:tvAnnounce') {
      tvWindow.webContents.send(channel, fullPayload);
    }
  }
  if (!suppressLanEmit && lanSync) {
    if (channel === 'clinic:queueUpdated') {
      lanSync.emitQueueUpdated();
    } else if (channel === 'clinic:configUpdated') {
      lanSync.emitConfigUpdated();
    }
  }
  if (!suppressLanEmit && electronRelayManager && db && dbAdapter) {
    if (channel === 'clinic:queueUpdated') {
      const cfg = queryOne('SELECT * FROM clinic_config WHERE id = 1');
      void electronRelayManager.pushSnapshot(
        sanitizePublicConfig(cfg || {}),
        publicPayload || sanitizeQueueForPublic(fullPayload)
      );
    } else if (channel === 'clinic:configUpdated') {
      void electronRelayManager.pushSnapshot(
        publicPayload || sanitizePublicConfig(fullPayload),
        sanitizeQueueForPublic(getQueueState())
      );
    }
  }
}

function handleRuleFailure(err) {
  if (err instanceof BusinessRuleError) {
    return { ok: false, error: err.code, ...err.meta };
  }
  if (String(err?.message || '').includes('UNIQUE constraint failed')) {
    return { ok: false, error: 'DUPLICATE_RECORD' };
  }
  return { ok: false, error: err?.message || 'SERVER_ERROR' };
}

function isFirstRunState() {
  const cfg = queryOne('SELECT is_setup_complete FROM clinic_config WHERE id = 1');
  const owners = queryOne("SELECT COUNT(*) AS cnt FROM staff WHERE role = 'OWNER'");
  return !cfg || Number(cfg.is_setup_complete) === 0 || Number(owners?.cnt || 0) === 0;
}

function getBootstrapPayload() {
  const cfg = queryOne('SELECT * FROM clinic_config WHERE id = 1');
  return {
    ok: true,
    mode: appMode,
    isFirstRun: isFirstRunState(),
    isLoopback: true,
    requireSetupClaimCode: false,
    requireDevicePairing: false,
    isDevicePaired: true,
    tlsEnabled: Boolean(lanHttpsServer),
    httpsPort: lanHttpsServer ? LAN_HTTPS_PORT : null,
    config: sanitizePublicConfig(cfg),
    queueState: sanitizeQueueForPublic(getQueueState()),
    hasElectronSession: Boolean(activeElectronSession),
  };
}

async function switchElectronMode(targetMode) {
  const nextMode = targetMode === 'demo' ? 'demo' : 'production';
  if (nextMode === appMode) return { ok: true, mode: appMode };
  const prevDb = db;
  updateActivePathsForMode(nextMode);
  db = initializeDatabaseInstance(DB_PATH, nextMode);
  activeElectronSession = null;
  dbAdapter.persist();
  if (prevDb) {
    try {
      prevDb.close();
    } catch {
      // ignore
    }
  }
  const fullState = getQueueState();
  const cfg = queryOne('SELECT * FROM clinic_config WHERE id = 1');
  broadcastEvent('clinic:queueUpdated', fullState, sanitizeQueueForPublic(fullState));
  broadcastEvent('clinic:configUpdated', sanitizePublicConfig(cfg), sanitizePublicConfig(cfg));
  return { ok: true, mode: appMode };
}

async function initDatabase() {
  DATA_DIR = resolveDataDir();
  electronRelayManager = createRelayPrefsManager(() => DATA_DIR);
  updateActivePathsForMode(appMode);
  keystore = loadOrCreateKeystore(DATA_DIR, safeStorage);

  SQL = await initSqlJs({
    locateFile: (file) => {
      const unpacked = path.join(
        __dirname.replace('app.asar', 'app.asar.unpacked'),
        '..',
        'node_modules',
        'sql.js',
        'dist',
        file
      );
      if (fs.existsSync(unpacked)) return unpacked;
      return path.join(__dirname, '..', 'node_modules', 'sql.js', 'dist', file);
    },
  });

  db = initializeDatabaseInstance(DB_PATH, appMode);
  dbAdapter = createDatabaseAdapter({
    getDb: () => db,
    setDb: (nextDb) => {
      db = nextDb;
    },
    getDbPath: () => DB_PATH,
    getBackupDir: () => BACKUP_DIR,
    getDek: () => keystore.dek,
  });

  dbAdapter.persist();

  const todayStamp = getTodayIsoDate().replace(/-/g, '');
  const autoBackupPath = path.join(BACKUP_DIR, `auto-${todayStamp}.clinicbak`);
  if (!fs.existsSync(autoBackupPath)) {
    atomicWriteFileSync(autoBackupPath, dbAdapter.exportEncryptedBackupBytes());
    pruneBackups(BACKUP_DIR);
  }
}

function registerIpcHandlers() {
  ipcMain.handle('clinic:getBootstrapState', () => {
    return getBootstrapPayload();
  });

  ipcMain.handle('clinic:getConfig', (event) => {
    const cfg = queryOne('SELECT * FROM clinic_config WHERE id = 1');
    if (isFromTvWindow(event) || !activeElectronSession) {
      return sanitizePublicConfig(cfg);
    }
    const base = {
      ...cfg,
      logo_data_url: sanitizeLogoDataUrl(cfg?.logo_data_url),
      signature_data_url: sanitizeLogoDataUrl(cfg?.signature_data_url),
      mode: appMode,
    };
    if (activeElectronSession.role === 'OWNER') {
      return {
        ...base,
        data_dir: DATA_DIR,
        db_path: DB_PATH,
      };
    }
    return base;
  });

  ipcMain.handle('clinic:saveConfig', (event, payload) => {
    if (!isFromMainWindow(event)) return { ok: false, error: 'FORBIDDEN' };
    const p = payload || {};
    const firstRun = isFirstRunState();
    const ownerCheck = queryOne("SELECT COUNT(*) AS cnt FROM staff WHERE role = 'OWNER'");
    const hasOwner = Number(ownerCheck?.cnt || 0) > 0;

    if (!firstRun) {
      const auth = requireElectronRole(event, ['OWNER']);
      if (!auth.ok) return auth;
    }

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

    let ownerPin = '';
    let ownerName = '';
    if (!hasOwner) {
      ownerName = String(p.owner_name || doctorNameEn || 'Clinic Owner').trim().slice(0, 100);
      const pinCheck = validateNewPin(p.owner_pin);
      if (!pinCheck.ok) {
        return { ok: false, error: pinCheck.error || 'PIN_TOO_WEAK' };
      }
      ownerPin = pinCheck.pin;
    }

    let createdOwner = null;
    try {
      dbAdapter.runInTransaction(() => {
        const existingCode = ensureInstallationCode(queryAll, queryOne, execSql, getPreferredInstallCode());
        ensureRxHeaderColumns(queryAll, execSql);
        const installCode = existingCode || generateInstallationCode();

        const cfgExists = queryOne('SELECT id FROM clinic_config WHERE id = 1');
        if (!cfgExists) {
          execSql(
            `INSERT INTO clinic_config (
               id, clinic_name_en, clinic_name_mr, doctor_name_en, doctor_name_mr,
               doctor_reg_no, rx_header_extra, rx_footer_note, phone, address,
               consult_fee, avg_consult_mins, logo_data_url, signature_data_url,
               installation_code, is_setup_complete
             ) VALUES (1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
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
              installCode,
              1,
            ]
          );
        } else {
          execSql(
            `UPDATE clinic_config SET
              clinic_name_en = ?, clinic_name_mr = ?, doctor_name_en = ?, doctor_name_mr = ?,
              doctor_reg_no = ?, rx_header_extra = ?, rx_footer_note = ?, phone = ?, address = ?,
              consult_fee = ?, avg_consult_mins = ?, logo_data_url = ?, signature_data_url = ?,
              installation_code = ?, is_setup_complete = ?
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
              installCode,
              p.is_setup_complete === 0 ? 0 : 1,
            ]
          );
        }

        if (!hasOwner && ownerPin) {
          execSql(
            `INSERT INTO staff (name, role, pin, pin_algo, must_change_pin, updated_at)
             VALUES (?, 'OWNER', ?, 'scrypt_v2', 0, ?)`,
            [ownerName, hashPin(ownerPin), new Date().toISOString()]
          );
          createdOwner = queryOne("SELECT id, name, role FROM staff WHERE role = 'OWNER' ORDER BY id DESC LIMIT 1");
          activeElectronSession = createdOwner ? { ...createdOwner, must_change_pin: false } : null;
          recordSecurityAudit(execSql, 'INITIAL_OWNER_ENROLLED', {
            actorStaffId: createdOwner?.id || null,
            actorRole: 'OWNER',
            clientIp: 'electron-host',
            detail: { ownerName },
          });
        } else {
          recordSecurityAudit(execSql, 'CLINIC_CONFIG_UPDATED', {
            actorStaffId: activeElectronSession?.id || null,
            actorRole: activeElectronSession?.role || 'OWNER',
            clientIp: 'electron-host',
          });
        }
      });
    } catch (err) {
      return handleRuleFailure(err);
    }

    const updated = {
      ...queryOne('SELECT * FROM clinic_config WHERE id = 1'),
      data_dir: DATA_DIR,
      db_path: DB_PATH,
      mode: appMode,
    };
    broadcastEvent('clinic:configUpdated', updated, sanitizePublicConfig(updated));
    if (createdOwner) {
      return { ...updated, user: { ...createdOwner, must_change_pin: false } };
    }
    return updated;
  });

  ipcMain.handle('clinic:verifyPin', (event, pin) => {
    if (!isFromMainWindow(event)) return { ok: false, error: 'FORBIDDEN' };
    const lockKeys = ['electron', 'global'];
    const lockedSec = checkPinLockout(queryOne, lockKeys);
    if (lockedSec > 0) {
      return { ok: false, error: 'RATE_LIMITED', retryAfterSeconds: lockedSec };
    }
    const cleanPin = String(pin || '').trim();
    if (!validateLoginPinFormat(cleanPin)) {
      const failLock = recordPinFailure(queryOne, execSql, lockKeys);
      recordSecurityAudit(execSql, 'AUTH_FAILED', { clientIp: 'electron-host', detail: { reason: 'FORMAT' } });
      if (failLock > 0) {
        return { ok: false, error: 'RATE_LIMITED', retryAfterSeconds: failLock };
      }
      return { ok: false, error: 'INVALID_PIN_FORMAT' };
    }

    const rows = queryAll('SELECT id, name, role, pin, must_change_pin FROM staff ORDER BY id ASC');
    let matchedRow = null;
    for (const row of rows) {
      if (verifyPin(cleanPin, row.pin)) {
        matchedRow = row;
        break;
      }
    }
    if (!matchedRow) {
      const failLock = recordPinFailure(queryOne, execSql, lockKeys);
      recordSecurityAudit(execSql, 'AUTH_FAILED', { clientIp: 'electron-host', detail: { reason: 'BAD_PIN' } });
      if (failLock > 0) {
        return { ok: false, error: 'RATE_LIMITED', retryAfterSeconds: failLock };
      }
      return { ok: false, error: 'INVALID_PIN' };
    }

    if (!String(matchedRow.pin || '').startsWith('scrypt$v2$')) {
      execSql("UPDATE staff SET pin = ?, pin_algo = 'scrypt_v2', updated_at = ? WHERE id = ?", [
        hashPin(cleanPin),
        new Date().toISOString(),
        matchedRow.id,
      ]);
    }
    clearPinLockout(execSql, lockKeys);
    const mustChangePin = Number(matchedRow.must_change_pin) === 1 || isLegacyDefaultHash(matchedRow.pin);
    activeElectronSession = {
      id: Number(matchedRow.id),
      name: String(matchedRow.name),
      role: String(matchedRow.role),
      must_change_pin: mustChangePin,
    };
    recordSecurityAudit(execSql, 'AUTH_SUCCESS', {
      actorStaffId: activeElectronSession.id,
      actorRole: activeElectronSession.role,
      clientIp: 'electron-host',
      detail: { mustChangePin },
    });
    return { ok: true, user: activeElectronSession };
  });

  ipcMain.handle('clinic:changeOwnPin', (event, { currentPin, newPin } = {}) => {
    const auth = requireElectronRole(event, null, { allowDuringPinChange: true });
    if (!auth.ok) return auth;
    const check = validateNewPin(newPin);
    if (!check.ok) {
      return { ok: false, error: check.error || 'PIN_TOO_WEAK' };
    }
    const selfRow = queryOne('SELECT id, name, role, pin FROM staff WHERE id = ?', [auth.user.id]);
    if (!selfRow || !verifyPin(String(currentPin || '').trim(), selfRow.pin)) {
      return { ok: false, error: 'INVALID_CURRENT_PIN' };
    }
    if (verifyPin(check.pin, selfRow.pin)) {
      return { ok: false, error: 'PIN_MUST_DIFFER' };
    }
    const others = queryAll('SELECT id, pin FROM staff WHERE id != ?', [selfRow.id]);
    if (others.some((row) => verifyPin(check.pin, row.pin))) {
      return { ok: false, error: 'DUPLICATE_PIN' };
    }
    execSql("UPDATE staff SET pin = ?, pin_algo = 'scrypt_v2', must_change_pin = 0, updated_at = ? WHERE id = ?", [
      hashPin(check.pin),
      new Date().toISOString(),
      selfRow.id,
    ]);
    activeElectronSession = {
      id: Number(selfRow.id),
      name: String(selfRow.name),
      role: String(selfRow.role),
      must_change_pin: false,
    };
    recordSecurityAudit(execSql, 'STAFF_PIN_ROTATED', {
      actorStaffId: selfRow.id,
      actorRole: selfRow.role,
      clientIp: 'electron-host',
    });
    return { ok: true, user: activeElectronSession };
  });

  ipcMain.handle('clinic:recoverOwnerPinWithCode', (event, { installationCode, newPin } = {}) => {
    if (!isFromMainWindow(event)) return { ok: false, error: 'FORBIDDEN' };
    const lockKeys = ['recover-ipc', 'recover-global'];
    const lockedSec = checkPinLockout(queryOne, lockKeys);
    if (lockedSec > 0) {
      return { ok: false, error: 'RATE_LIMITED', retryAfterSeconds: lockedSec };
    }

    const result = recoverOwnerPinWithCode({
      queryAll,
      queryOne,
      execSql,
      installationCode,
      newPin,
      clientIp: 'electron-host',
      createPreResetBackup: () => {
        const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
        atomicWriteFileSync(
          path.join(BACKUP_DIR, `pre-pin-reset-${stamp}.clinicbak`),
          dbAdapter.exportEncryptedBackupBytes()
        );
      },
    });

    if (!result.ok) {
      if (result.error === 'INVALID_INSTALLATION_CODE') {
        const failLock = recordPinFailure(queryOne, execSql, lockKeys);
        recordSecurityAudit(execSql, 'OWNER_PIN_RECOVERY_FAILED', {
          clientIp: 'electron-host',
          detail: { reason: 'INVALID_INSTALLATION_CODE' },
        });
        if (failLock > 0) {
          return { ok: false, error: 'RATE_LIMITED', retryAfterSeconds: failLock };
        }
      }
      return { ok: false, error: result.error };
    }

    activeElectronSession = null;
    return { ok: true };
  });

  ipcMain.handle('clinic:signOut', (event) => {
    if (!isFromMainWindow(event)) return { ok: false };
    if (activeElectronSession) {
      recordSecurityAudit(execSql, 'AUTH_LOGOUT', {
        actorStaffId: activeElectronSession.id,
        actorRole: activeElectronSession.role,
        clientIp: 'electron-host',
      });
    }
    activeElectronSession = null;
    return { ok: true };
  });

  ipcMain.handle('clinic:getSession', (event) => {
    if (!isFromMainWindow(event) || !activeElectronSession) {
      return { ok: false, authenticated: false, user: null };
    }
    const liveStaff = queryOne('SELECT id, name, role, must_change_pin FROM staff WHERE id = ?', [
      Number(activeElectronSession.id),
    ]);
    if (!liveStaff || liveStaff.role !== activeElectronSession.role) {
      activeElectronSession = null;
      return { ok: false, authenticated: false, user: null };
    }
    activeElectronSession = {
      id: Number(liveStaff.id),
      name: String(liveStaff.name),
      role: String(liveStaff.role),
      must_change_pin: Number(liveStaff.must_change_pin) === 1,
    };
    return { ok: true, authenticated: true, user: activeElectronSession };
  });

  ipcMain.handle('clinic:setAppMode', async (event, mode) => {
    if (!isFromMainWindow(event)) return { ok: false, error: 'FORBIDDEN' };
    const nextMode = mode === 'demo' ? 'demo' : 'production';
    const allowHostSwitch = isFirstRunState() || appMode === 'demo' || nextMode === 'demo';
    if (!allowHostSwitch) {
      const auth = requireElectronRole(event, ['OWNER']);
      if (!auth.ok) return auth;
    }
    return switchElectronMode(nextMode);
  });

  ipcMain.handle('clinic:getSetupClaimToken', (event) => {
    const auth = requireElectronRole(event, ['OWNER']);
    if (!auth.ok && !isFirstRunState()) return { ok: false, error: 'FORBIDDEN' };
    if (!isFromMainWindow(event)) return { ok: false, error: 'FORBIDDEN' };
    return { ok: true, code: lanSync ? lanSync.getSetupClaimToken() : '' };
  });

  ipcMain.handle('clinic:getStaff', (event) => {
    const auth = requireElectronRole(event, ['OWNER']);
    if (!auth.ok) return auth;
    return queryAll('SELECT id, name, role, must_change_pin, created_at FROM staff ORDER BY id ASC');
  });

  ipcMain.handle('clinic:saveStaff', (event, staff) => {
    const auth = requireElectronRole(event, ['OWNER']);
    if (!auth.ok) return auth;
    const s = staff || {};
    const name = String(s.name || '').trim().slice(0, 100);
    const role = ['OWNER', 'DOCTOR', 'RECEPTION', 'PHARMACY'].includes(s.role) ? s.role : 'RECEPTION';
    const rawPin = String(s.pin || '').trim();
    const staffId = s.id ? Number(s.id) : null;
    if (!name) return { ok: false, error: 'INVALID_STAFF_INPUT' };

    if (!staffId || rawPin) {
      const pinCheck = validateNewPin(rawPin);
      if (!pinCheck.ok) {
        return { ok: false, error: pinCheck.error || 'PIN_TOO_WEAK' };
      }
      const others = staffId
        ? queryAll('SELECT id, pin FROM staff WHERE id != ?', [staffId])
        : queryAll('SELECT id, pin FROM staff');
      if (others.some((row) => verifyPin(pinCheck.pin, row.pin))) {
        return { ok: false, error: 'DUPLICATE_PIN' };
      }
    }

    const nowIso = new Date().toISOString();
    if (staffId) {
      if (rawPin) {
        execSql(
          "UPDATE staff SET name = ?, role = ?, pin = ?, pin_algo = 'scrypt_v2', must_change_pin = 0, updated_at = ? WHERE id = ?",
          [name, role, hashPin(rawPin), nowIso, staffId]
        );
      } else {
        execSql('UPDATE staff SET name = ?, role = ?, updated_at = ? WHERE id = ?', [name, role, nowIso, staffId]);
      }
    } else {
      execSql(
        "INSERT INTO staff (name, role, pin, pin_algo, must_change_pin, updated_at) VALUES (?, ?, ?, 'scrypt_v2', 0, ?)",
        [name, role, hashPin(rawPin), nowIso]
      );
    }
    recordSecurityAudit(execSql, 'STAFF_UPDATED', {
      actorStaffId: auth.user.id,
      actorRole: auth.user.role,
      clientIp: 'electron-host',
      detail: { targetId: staffId || 'new', role },
    });
    return queryAll('SELECT id, name, role, must_change_pin, created_at FROM staff ORDER BY id ASC');
  });

  ipcMain.handle('clinic:deleteStaff', (event, id) => {
    const auth = requireElectronRole(event, ['OWNER']);
    if (!auth.ok) return auth;
    const staffId = Number(id);
    if (!Number.isInteger(staffId) || staffId <= 0) {
      return { ok: false, error: 'INVALID_ID' };
    }
    const target = queryOne('SELECT id, role FROM staff WHERE id = ?', [staffId]);
    if (target && target.role === 'OWNER') {
      const owners = queryOne("SELECT COUNT(*) AS cnt FROM staff WHERE role = 'OWNER'");
      if (owners && owners.cnt <= 1) return { ok: false, error: 'LAST_OWNER' };
    }
    execSql('DELETE FROM staff WHERE id = ?', [staffId]);
    execSql('UPDATE auth_sessions SET revoked_at = ? WHERE staff_id = ? AND revoked_at = 0', [Date.now(), staffId]);
    recordSecurityAudit(execSql, 'STAFF_DELETED', {
      actorStaffId: auth.user.id,
      actorRole: auth.user.role,
      clientIp: 'electron-host',
      detail: { targetId: staffId },
    });
    return { ok: true, staff: queryAll('SELECT id, name, role, must_change_pin, created_at FROM staff ORDER BY id ASC') };
  });

  ipcMain.handle('clinic:lookupPatientByMobile', (event, mobile) => {
    const auth = requireElectronRole(event, ['OWNER', 'RECEPTION', 'DOCTOR']);
    if (!auth.ok) return auth;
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

  ipcMain.handle('clinic:getPatients', (event) => {
    const auth = requireElectronRole(event, ['OWNER', 'RECEPTION', 'DOCTOR']);
    if (!auth.ok) return auth;
    return queryAll(
      `SELECT p.*,
              (SELECT COUNT(*) FROM queue_tokens q WHERE q.patient_id = p.id) AS total_visits,
              (SELECT MAX(visit_date) FROM queue_tokens q WHERE q.patient_id = p.id) AS last_visit_date
       FROM patients p ORDER BY p.id DESC`
    );
  });

  ipcMain.handle('clinic:registerToken', (event, payload) => {
    const auth = requireElectronRole(event, ['OWNER', 'RECEPTION', 'DOCTOR']);
    if (!auth.ok) return auth;
    try {
      const { token, patient } = registerTokenTx(dbAdapter, payload);
      const queueState = getQueueState(getTodayIsoDate());
      broadcastEvent('clinic:queueUpdated', queueState, sanitizeQueueForPublic(queueState));
      return { token, patient, queueState };
    } catch (err) {
      return handleRuleFailure(err);
    }
  });

  ipcMain.handle('clinic:getQueueState', (event, visitDate) => {
    const state = getQueueState(visitDate || getTodayIsoDate());
    if (isFromTvWindow(event) || !activeElectronSession) {
      return sanitizeQueueForPublic(state);
    }
    return state;
  });

  ipcMain.handle('clinic:callNextPatient', (event, targetQueueId = null) => {
    const auth = requireElectronRole(event, ['OWNER', 'RECEPTION', 'DOCTOR']);
    if (!auth.ok) return auth;
    const visitDate = getTodayIsoDate();
    const next = dbAdapter.runInTransaction(() => {
      const current = queryOne(
        "SELECT * FROM queue_tokens WHERE visit_date = ? AND status = 'SERVING' ORDER BY token_number ASC LIMIT 1",
        [visitDate]
      );
      if (current) {
        execSql("UPDATE queue_tokens SET status = 'COMPLETED', completed_at = CURRENT_TIMESTAMP WHERE id = ?", [
          current.id,
        ]);
      }
      const n = targetQueueId
        ? queryOne('SELECT * FROM queue_tokens WHERE id = ?', [Number(targetQueueId)])
        : queryOne(
            "SELECT * FROM queue_tokens WHERE visit_date = ? AND status = 'WAITING' ORDER BY token_number ASC LIMIT 1",
            [visitDate]
          );
      if (n) {
        execSql("UPDATE queue_tokens SET status = 'SERVING', called_at = CURRENT_TIMESTAMP WHERE id = ?", [n.id]);
      }
      return n;
    });
    const queueState = getQueueState(visitDate);
    broadcastEvent('clinic:queueUpdated', queueState, sanitizeQueueForPublic(queueState));
    if (next) {
      const announcePayload = {
        announceId: crypto.randomUUID(),
        id: next.id,
        token_number: next.token_number,
        force: false,
      };
      broadcastEvent('clinic:tvAnnounce', announcePayload, announcePayload);
      if (lanSync) lanSync.broadcastWs('tv:announce', announcePayload);
    }
    return queueState;
  });

  ipcMain.handle('clinic:skipToken', (event, queueId) => {
    const auth = requireElectronRole(event, ['OWNER', 'RECEPTION', 'DOCTOR']);
    if (!auth.ok) return auth;
    execSql("UPDATE queue_tokens SET status = 'SKIPPED' WHERE id = ? AND status != 'BILLED'", [queueId]);
    const queueState = getQueueState();
    broadcastEvent('clinic:queueUpdated', queueState, sanitizeQueueForPublic(queueState));
    return queueState;
  });

  ipcMain.handle('clinic:requeueToken', (event, queueId) => {
    const auth = requireElectronRole(event, ['OWNER', 'RECEPTION', 'DOCTOR']);
    if (!auth.ok) return auth;
    execSql("UPDATE queue_tokens SET status = 'WAITING' WHERE id = ? AND status != 'BILLED'", [queueId]);
    const queueState = getQueueState();
    broadcastEvent('clinic:queueUpdated', queueState, sanitizeQueueForPublic(queueState));
    return queueState;
  });

  ipcMain.handle('clinic:completeToken', (event, queueId) => {
    const auth = requireElectronRole(event, ['OWNER', 'RECEPTION', 'DOCTOR']);
    if (!auth.ok) return auth;
    execSql("UPDATE queue_tokens SET status = 'COMPLETED', completed_at = CURRENT_TIMESTAMP WHERE id = ? AND status != 'BILLED'", [queueId]);
    const queueState = getQueueState();
    broadcastEvent('clinic:queueUpdated', queueState, sanitizeQueueForPublic(queueState));
    return queueState;
  });

  ipcMain.handle('clinic:selectServingToken', (event, queueId) => {
    const auth = requireElectronRole(event, ['OWNER', 'RECEPTION', 'DOCTOR']);
    if (!auth.ok) return auth;
    const visitDate = getTodayIsoDate();
    const selected = dbAdapter.runInTransaction(() => {
      const active = queryAll("SELECT id FROM queue_tokens WHERE visit_date = ? AND status = 'SERVING'", [visitDate]);
      for (const row of active) {
        if (row.id !== queueId) {
          execSql("UPDATE queue_tokens SET status = 'WAITING' WHERE id = ?", [row.id]);
        }
      }
      execSql("UPDATE queue_tokens SET status = 'SERVING', called_at = CURRENT_TIMESTAMP WHERE id = ? AND status != 'BILLED'", [queueId]);
      return queryOne('SELECT id, token_number FROM queue_tokens WHERE id = ?', [queueId]);
    });
    const queueState = getQueueState(visitDate);
    broadcastEvent('clinic:queueUpdated', queueState, sanitizeQueueForPublic(queueState));
    if (selected) {
      const announcePayload = {
        announceId: crypto.randomUUID(),
        id: selected.id,
        token_number: selected.token_number,
        force: false,
      };
      broadcastEvent('clinic:tvAnnounce', announcePayload, announcePayload);
      if (lanSync) lanSync.broadcastWs('tv:announce', announcePayload);
    }
    return queueState;
  });

  ipcMain.handle('clinic:getPatientPastVisits', (event, patientId) => {
    const auth = requireElectronRole(event, ['OWNER', 'RECEPTION', 'DOCTOR']);
    if (!auth.ok) return [];
    return getEnrichedPatientVisits(Number(patientId));
  });

  ipcMain.handle('clinic:getRxTemplates', (event) => {
    const auth = requireElectronRole(event, ['OWNER', 'DOCTOR']);
    if (!auth.ok) return auth;
    ensureRxTemplatesTable();
    return queryAll('SELECT * FROM rx_templates ORDER BY id DESC');
  });

  ipcMain.handle('clinic:saveRxTemplate', (event, payload) => {
    const auth = requireElectronRole(event, ['OWNER', 'DOCTOR']);
    if (!auth.ok) return auth;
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
    if (!name || meds.length === 0) return { ok: false, error: 'INVALID_TEMPLATE' };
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

  ipcMain.handle('clinic:deleteRxTemplate', (event, id) => {
    const auth = requireElectronRole(event, ['OWNER', 'DOCTOR']);
    if (!auth.ok) return auth;
    ensureRxTemplatesTable();
    execSql('DELETE FROM rx_templates WHERE id = ?', [Number(id)]);
    return { ok: true, templates: queryAll('SELECT * FROM rx_templates ORDER BY id DESC') };
  });

  ipcMain.handle('clinic:getConsultationDetails', (event, queueId) => {
    const auth = requireElectronRole(event, ['OWNER', 'DOCTOR']);
    if (!auth.ok) return auth;
    const qId = Number(queueId);
    if (!Number.isInteger(qId) || qId <= 0) {
      return { ok: false, error: 'INVALID_ID' };
    }
    const queueEntry = queryOne(
      `SELECT q.*, p.full_name, p.mobile, p.age, p.gender, p.allergies
       FROM queue_tokens q JOIN patients p ON p.id = q.patient_id WHERE q.id = ?`,
      [qId]
    );
    if (!queueEntry) return null;
    const pastVisits = getEnrichedPatientVisits(queueEntry.patient_id);
    const existingRx = queryOne('SELECT * FROM prescriptions WHERE queue_id = ?', [qId]);
    const medicines = queryAll('SELECT * FROM medicines ORDER BY name ASC');
    return { queueEntry, pastVisits, existingRx, medicines };
  });

  ipcMain.handle('clinic:saveConsultation', (event, payload) => {
    const auth = requireElectronRole(event, ['OWNER', 'DOCTOR']);
    if (!auth.ok) return auth;
    try {
      const result = saveConsultationTx(dbAdapter, payload);
      const queueState = getQueueState(getTodayIsoDate());
      broadcastEvent('clinic:queueUpdated', queueState, sanitizeQueueForPublic(queueState));
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send('clinic:stockUpdated', result.medicines);
      }
      if (lanSync) {
        lanSync.broadcastWs('stock:updated', result.medicines, true);
      }
      return {
        ok: true,
        rxId: result.rxId,
        prescription: result.prescription,
        medicineCharges: result.medicineCharges,
        queueState,
      };
    } catch (err) {
      return handleRuleFailure(err);
    }
  });

  ipcMain.handle('clinic:getMedicines', (event) => {
    const auth = requireElectronRole(event, ['OWNER', 'DOCTOR', 'PHARMACY']);
    if (!auth.ok) return auth;
    return queryAll('SELECT * FROM medicines ORDER BY name ASC');
  });

  ipcMain.handle('clinic:saveMedicine', (event, med) => {
    const auth = requireElectronRole(event, ['OWNER', 'DOCTOR', 'PHARMACY']);
    if (!auth.ok) return auth;
    const m = med || {};
    const name = String(m.name || '').trim().slice(0, 120);
    const batchNo = String(m.batch_no || '').trim().slice(0, 60);
    const expiryDate = m.expiry_date ? String(m.expiry_date).trim().slice(0, 20) : '';
    if (!name || !batchNo) return { ok: false, error: 'INVALID_MEDICINE' };
    if (expiryDate && !isValidIsoDate(expiryDate)) return { ok: false, error: 'INVALID_DATE' };

    const stockQty = Math.max(0, Math.min(1000000, Math.round(Number(m.stock_qty) || 0)));
    const minStock = Math.max(0, Math.min(100000, Math.round(Number(m.min_stock) || 15)));
    const mrp = Math.max(0, Math.min(1000000, Number(m.mrp) || 0));
    const unitsPerPack = Math.max(1, Math.min(1000, Math.round(Number(m.units_per_pack) || 1)));
    const supplier = String(m.supplier || '').trim().slice(0, 120);

    if (m.id) {
      execSql(
        `UPDATE medicines SET name = ?, batch_no = ?, expiry_date = ?, stock_qty = ?, min_stock = ?, mrp = ?, units_per_pack = ?, supplier = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?`,
        [name, batchNo, expiryDate, stockQty, minStock, mrp, unitsPerPack, supplier, Number(m.id)]
      );
    } else {
      execSql(
        `INSERT INTO medicines (name, batch_no, expiry_date, stock_qty, min_stock, mrp, units_per_pack, supplier) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        [name, batchNo, expiryDate, stockQty, minStock, mrp, unitsPerPack, supplier]
      );
    }
    const list = queryAll('SELECT * FROM medicines ORDER BY name ASC');
    if (lanSync) lanSync.broadcastWs('stock:updated', list, true);
    return list;
  });

  ipcMain.handle('clinic:deleteMedicine', (event, id) => {
    const auth = requireElectronRole(event, ['OWNER', 'PHARMACY']);
    if (!auth.ok) return auth;
    execSql('DELETE FROM medicines WHERE id = ?', [Number(id)]);
    const list = queryAll('SELECT * FROM medicines ORDER BY name ASC');
    if (lanSync) lanSync.broadcastWs('stock:updated', list, true);
    return list;
  });

  ipcMain.handle('clinic:getPendingBills', (event) => {
    const auth = requireElectronRole(event, ['OWNER', 'RECEPTION', 'PHARMACY']);
    if (!auth.ok) return auth;
    const visitDate = getTodayIsoDate();
    const cfg = queryOne('SELECT consult_fee FROM clinic_config WHERE id = 1') || { consult_fee: 300 };
    const rows = queryAll(
      `SELECT q.id AS queue_id, q.token_number, q.visit_date, q.complaint, q.patient_id,
              p.full_name, p.mobile,
              rx.id AS prescription_id, rx.diagnosis, rx.medicines_json, COALESCE(rx.medicine_charges, 0) AS medicine_charges
       FROM queue_tokens q
       JOIN patients p ON p.id = q.patient_id
       LEFT JOIN prescriptions rx ON rx.queue_id = q.id
       LEFT JOIN bills b ON b.queue_id = q.id AND (b.voided_at IS NULL OR b.voided_at = '')
       WHERE q.visit_date = ? AND q.status = 'COMPLETED' AND b.id IS NULL
       ORDER BY q.token_number ASC`,
      [visitDate]
    );
    return rows.map((r) => ({
      ...r,
      default_consult_fee: Number(cfg.consult_fee) || 300,
      medicine_charges: Number(r.medicine_charges) || 0,
    }));
  });

  ipcMain.handle('clinic:createBill', (event, payload) => {
    const auth = requireElectronRole(event, ['OWNER', 'RECEPTION', 'PHARMACY']);
    if (!auth.ok) return auth;
    try {
      const { bill } = createBillTx(dbAdapter, payload);
      const queueState = getQueueState(getTodayIsoDate());
      broadcastEvent('clinic:queueUpdated', queueState, sanitizeQueueForPublic(queueState));
      if (lanSync) lanSync.broadcastWs('billing:updated', bill, true);
      return { bill, queueState };
    } catch (err) {
      return handleRuleFailure(err);
    }
  });

  ipcMain.handle('clinic:voidBill', (event, { billId, reason } = {}) => {
    const auth = requireElectronRole(event, ['OWNER']);
    if (!auth.ok) return auth;
    try {
      const bill = voidBillTx(dbAdapter, billId, reason);
      recordSecurityAudit(execSql, 'BILL_VOIDED', {
        actorStaffId: auth.user.id,
        actorRole: auth.user.role,
        clientIp: 'electron-host',
        detail: { billId: bill.id, reason: bill.void_reason },
      });
      const queueState = getQueueState(getTodayIsoDate());
      broadcastEvent('clinic:queueUpdated', queueState, sanitizeQueueForPublic(queueState));
      return { ok: true, bill, queueState };
    } catch (err) {
      return handleRuleFailure(err);
    }
  });

  ipcMain.handle('clinic:getTodayBillsAndSummary', (event, date) => {
    const auth = requireElectronRole(event, ['OWNER', 'RECEPTION', 'PHARMACY']);
    if (!auth.ok) return auth;
    const targetDate = date || getTodayIsoDate();
    const bills = queryAll(
      `SELECT b.*, p.full_name, p.mobile
       FROM bills b JOIN patients p ON p.id = b.patient_id
       WHERE b.bill_date = ? AND (b.voided_at IS NULL OR b.voided_at = '')
       ORDER BY b.id DESC`,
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

  ipcMain.handle('clinic:getFollowups', (event) => {
    const auth = requireElectronRole(event, ['OWNER', 'RECEPTION', 'DOCTOR']);
    if (!auth.ok) return auth;
    return queryAll(
      `SELECT rx.id, rx.patient_id, rx.visit_date, rx.diagnosis, rx.followup_days, rx.followup_date, rx.followup_reminded,
              p.full_name, p.mobile
       FROM prescriptions rx
       JOIN patients p ON p.id = rx.patient_id
       WHERE rx.followup_days > 0 AND rx.followup_date != ''
       ORDER BY rx.followup_date ASC`
    );
  });

  ipcMain.handle('clinic:markFollowupReminded', (event, rxId) => {
    const auth = requireElectronRole(event, ['OWNER', 'RECEPTION', 'DOCTOR']);
    if (!auth.ok) return auth;
    execSql('UPDATE prescriptions SET followup_reminded = 1 WHERE id = ?', [Number(rxId)]);
    return { ok: true };
  });

  ipcMain.handle('clinic:getDailySummary', (event, date) => {
    const auth = requireElectronRole(event, ['OWNER', 'RECEPTION', 'DOCTOR']);
    if (!auth.ok) return auth;
    const targetDate = date || getTodayIsoDate();
    const seen = queryOne(
      "SELECT COUNT(*) AS cnt FROM queue_tokens WHERE visit_date = ? AND status IN ('COMPLETED', 'BILLED', 'SERVING')",
      [targetDate]
    );
    const rxCount = queryOne('SELECT COUNT(*) AS cnt FROM prescriptions WHERE visit_date = ?', [targetDate]);
    const bills = queryAll(
      "SELECT total_amount, payment_mode FROM bills WHERE bill_date = ? AND (voided_at IS NULL OR voided_at = '')",
      [targetDate]
    );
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
      totalRevenue: Math.round(totalRevenue * 100) / 100,
      cashRevenue: Math.round(cashRevenue * 100) / 100,
      upiRevenue: Math.round(upiRevenue * 100) / 100,
    };
  });

  ipcMain.handle('clinic:getOwnerAnalytics', (event) => {
    const auth = requireElectronRole(event, ['OWNER']);
    if (!auth.ok) return auth;
    const dailyFootfall7d = [];
    for (let i = 6; i >= 0; i -= 1) {
      const dt = new Date();
      dt.setDate(dt.getDate() - i);
      const iso = getTodayIsoDate(dt);
      const row = queryOne('SELECT COUNT(*) AS cnt FROM queue_tokens WHERE visit_date = ?', [iso]);
      const rev = queryOne(
        "SELECT COALESCE(SUM(total_amount), 0) AS total FROM bills WHERE bill_date = ? AND (voided_at IS NULL OR voided_at = '')",
        [iso]
      );
      dailyFootfall7d.push({
        date: iso,
        label: iso.slice(5),
        patients: row ? Number(row.cnt) : 0,
        revenue: rev ? Number(rev.total) : 0,
      });
    }

    const allBills = queryAll(
      "SELECT consult_fee, medicine_charges, total_amount, payment_mode FROM bills WHERE voided_at IS NULL OR voided_at = ''"
    );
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

  ipcMain.handle('clinic:getBillsHistory', (event) => {
    const auth = requireElectronRole(event, ['OWNER']);
    if (!auth.ok) return auth;
    return queryAll(
      `SELECT id, bill_date, consult_fee, medicine_charges, discount, total_amount, payment_mode
       FROM bills
       WHERE voided_at IS NULL OR voided_at = ''
       ORDER BY bill_date DESC, id DESC`
    );
  });

  ipcMain.handle('clinic:globalSearch', (event, { query = '' } = {}) => {
    const auth = requireElectronRole(event, ['OWNER', 'DOCTOR', 'RECEPTION', 'PHARMACY']);
    if (!auth.ok) return { patients: [], medicines: [], bills: [], totals: { patients: 0, medicines: 0, bills: 0 } };
    const role = auth.user.role;
    const rawQuery = String(query || '').trim().slice(0, 100).toLowerCase();
    const q = rawQuery.startsWith('#') ? rawQuery.slice(1).trim() : rawQuery;

    const scoreMatch = (fields, term) => {
      if (!term) return 1;
      let best = 0;
      for (const f of fields) {
        const text = String(f.value || '').toLowerCase();
        if (!text) continue;
        if (text === term) best = Math.max(best, f.weight + 100);
        else if (text.startsWith(term)) best = Math.max(best, f.weight + 50);
        else if (text.includes(term)) best = Math.max(best, f.weight);
      }
      return best;
    };

    const limit = rawQuery ? 8 : 4;
    let patients = [];
    let totalPatients = 0;
    if (['OWNER', 'DOCTOR', 'RECEPTION'].includes(role)) {
      const all = queryAll(
        `SELECT p.*, (SELECT COUNT(*) FROM queue_tokens q WHERE q.patient_id = p.id) AS total_visits,
                (SELECT MAX(visit_date) FROM queue_tokens q WHERE q.patient_id = p.id) AS last_visit_date
         FROM patients p ORDER BY p.id DESC`
      );
      const scored = all
        .map((p, idx) => ({
          item: p,
          idx,
          score: rawQuery
            ? scoreMatch(
                [
                  { value: p.full_name, weight: 30 },
                  { value: p.mobile, weight: 25 },
                  { value: p.allergies || '', weight: 10 },
                  { value: String(p.id), weight: 15 },
                ],
                q
              )
            : 1,
        }))
        .filter((e) => e.score > 0);
      if (rawQuery) scored.sort((a, b) => b.score - a.score || a.idx - b.idx);
      totalPatients = scored.length;
      patients = scored.slice(0, limit).map((e) => e.item);
    }

    let medicines = [];
    let totalMedicines = 0;
    if (['OWNER', 'DOCTOR', 'PHARMACY'].includes(role)) {
      const all = queryAll('SELECT * FROM medicines ORDER BY name ASC');
      const scored = all
        .map((m, idx) => ({
          item: m,
          idx,
          score: rawQuery
            ? scoreMatch(
                [
                  { value: m.name, weight: 30 },
                  { value: m.batch_no, weight: 20 },
                  { value: m.supplier || '', weight: 10 },
                  { value: String(m.id), weight: 10 },
                ],
                q
              )
            : 1,
        }))
        .filter((e) => e.score > 0);
      if (rawQuery) scored.sort((a, b) => b.score - a.score || a.idx - b.idx);
      totalMedicines = scored.length;
      medicines = scored.slice(0, limit).map((e) => e.item);
    }

    let bills = [];
    let totalBills = 0;
    if (['OWNER', 'RECEPTION', 'PHARMACY'].includes(role)) {
      const all = queryAll(
        `SELECT b.*, p.full_name, p.mobile
         FROM bills b JOIN patients p ON p.id = b.patient_id
         WHERE b.voided_at IS NULL OR b.voided_at = ''
         ORDER BY b.bill_date DESC, b.id DESC`
      );
      const scored = all
        .map((b, idx) => ({
          item: b,
          idx,
          score: rawQuery
            ? scoreMatch(
                [
                  { value: `#${b.id}`, weight: 35 },
                  { value: String(b.id), weight: 32 },
                  { value: b.full_name, weight: 28 },
                  { value: b.mobile || '', weight: 24 },
                  { value: b.payment_mode, weight: 15 },
                  { value: b.bill_date, weight: 12 },
                ],
                q
              )
            : 1,
        }))
        .filter((e) => e.score > 0);
      if (rawQuery) scored.sort((a, b) => b.score - a.score || a.idx - b.idx);
      totalBills = scored.length;
      bills = scored.slice(0, limit).map((e) => e.item);
    }

    return {
      patients,
      medicines,
      bills,
      totals: { patients: totalPatients, medicines: totalMedicines, bills: totalBills },
    };
  });

  ipcMain.handle('clinic:importBranchReport', (event, jsonStr) => {
    const auth = requireElectronRole(event, ['OWNER']);
    if (!auth.ok) return auth;
    try {
      const text = String(jsonStr || '{}');
      if (text.length > 256 * 1024) return { ok: false, error: 'INVALID_JSON' };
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

  ipcMain.handle('clinic:exportCsv', (event, rawType) => {
    const auth = requireElectronRole(event, ['OWNER']);
    if (!auth.ok) return auth;
    const type = String(rawType || '').trim();
    if (!['patients', 'prescriptions', 'stock', 'billing'].includes(type)) {
      return { ok: false, error: 'INVALID_EXPORT_TYPE' };
    }
    let csv = '';
    const stamp = getTodayIsoDate();
    if (type === 'patients') {
      const rows = queryAll('SELECT id, mobile, full_name, age, gender, allergies, created_at FROM patients ORDER BY id DESC');
      csv = sharedBuildCsvWithBom(
        ['ID', 'Mobile', 'Full Name', 'Age', 'Gender', 'Allergies', 'Registered At'],
        rows.map((r) => [r.id, r.mobile, r.full_name, r.age, r.gender, r.allergies, r.created_at])
      );
    } else if (type === 'prescriptions') {
      const rows = queryAll(
        `SELECT rx.id, rx.visit_date, p.full_name, p.mobile, rx.diagnosis, rx.bp, rx.temp, rx.medicines_json, rx.advice, rx.followup_days
         FROM prescriptions rx JOIN patients p ON p.id = rx.patient_id ORDER BY rx.id DESC`
      );
      csv = sharedBuildCsvWithBom(
        ['ID', 'Visit Date', 'Patient Name', 'Mobile', 'Diagnosis', 'BP', 'Temp', 'Medicines', 'Advice', 'Followup Days'],
        rows.map((r) => [r.id, r.visit_date, r.full_name, r.mobile, r.diagnosis, r.bp, r.temp, r.medicines_json, r.advice, r.followup_days])
      );
    } else if (type === 'stock') {
      const rows = queryAll('SELECT id, name, batch_no, expiry_date, stock_qty, min_stock, mrp, units_per_pack, supplier FROM medicines ORDER BY name ASC');
      csv = sharedBuildCsvWithBom(
        ['ID', 'Medicine Name', 'Batch No', 'Expiry Date', 'Stock Qty', 'Min Stock', 'MRP (INR)', 'Units/Pack', 'Supplier'],
        rows.map((r) => [r.id, r.name, r.batch_no, r.expiry_date, r.stock_qty, r.min_stock, r.mrp, r.units_per_pack || 1, r.supplier])
      );
    } else {
      const rows = queryAll(
        `SELECT b.id, b.bill_date, p.full_name, p.mobile, b.consult_fee, b.medicine_charges, b.discount, b.total_amount, b.payment_mode, b.voided_at, b.void_reason
         FROM bills b JOIN patients p ON p.id = b.patient_id ORDER BY b.id DESC`
      );
      csv = sharedBuildCsvWithBom(
        ['Bill ID', 'Date', 'Patient Name', 'Mobile', 'Consult Fee', 'Medicine Charges', 'Discount', 'Total Amount', 'Payment Mode', 'Voided At', 'Void Reason'],
        rows.map((r) => [r.id, r.bill_date, r.full_name, r.mobile, r.consult_fee, r.medicine_charges, r.discount, r.total_amount, r.payment_mode, r.voided_at || '', r.void_reason || ''])
      );
    }

    const baseExportDir = path.resolve(EXPORT_DIR);
    const outPath = path.resolve(baseExportDir, `${type}-${stamp}.csv`);
    if (!outPath.startsWith(baseExportDir + path.sep)) return { ok: false, error: 'INVALID_PATH' };
    atomicWriteFileSync(outPath, csv);
    return { ok: true, filePath: outPath, csv };
  });

  ipcMain.handle('clinic:createBackup', (event, passphrase = '') => {
    const auth = requireElectronRole(event, ['OWNER']);
    if (!auth.ok) return auth;
    const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
    const outPath = path.join(BACKUP_DIR, `clinic-backup-${stamp}.clinicbak`);
    const encBytes = dbAdapter.exportEncryptedBackupBytes(String(passphrase || '').trim());
    atomicWriteFileSync(outPath, encBytes);
    pruneBackups(BACKUP_DIR);
    recordSecurityAudit(execSql, 'BACKUP_EXPORTED', {
      actorStaffId: auth.user.id,
      actorRole: auth.user.role,
      clientIp: 'electron-host',
      detail: { encrypted: true, withPassphrase: Boolean(passphrase) },
    });
    return { ok: true, encrypted: true, filePath: outPath };
  });

  ipcMain.handle('clinic:backupToCustomFolder', async (event, passphrase = '') => {
    const auth = requireElectronRole(event, ['OWNER']);
    if (!auth.ok) return auth;
    const res = await dialog.showOpenDialog(mainWindow, {
      properties: ['openDirectory'],
      title: 'Select Encrypted Backup Destination (USB / Folder)',
    });
    if (res.canceled || !res.filePaths.length) return { ok: false, canceled: true };
    const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
    const outPath = path.join(res.filePaths[0], `clinic-backup-${stamp}.clinicbak`);
    const encBytes = dbAdapter.exportEncryptedBackupBytes(String(passphrase || '').trim());
    atomicWriteFileSync(outPath, encBytes);
    recordSecurityAudit(execSql, 'BACKUP_EXPORTED', {
      actorStaffId: auth.user.id,
      actorRole: auth.user.role,
      clientIp: 'electron-host',
      detail: { customFolder: true, withPassphrase: Boolean(passphrase) },
    });
    return { ok: true, encrypted: true, filePath: outPath };
  });

  ipcMain.handle('clinic:restoreBackup', async (event, passphrase = '') => {
    const auth = requireElectronRole(event, ['OWNER']);
    if (!auth.ok) return auth;
    const res = await dialog.showOpenDialog(mainWindow, {
      properties: ['openFile'],
      filters: [{ name: 'Clinic Manager Backups', extensions: ['clinicbak', 'db', 'sqlite'] }],
    });
    if (res.canceled || !res.filePaths.length) return { ok: false, canceled: true };
    try {
      const stat = fs.statSync(res.filePaths[0]);
      if (stat.size > MAX_RESTORE_BYTES) return { ok: false, error: 'FILE_TOO_LARGE' };
      const buf = fs.readFileSync(res.filePaths[0]);
      dbAdapter.restoreFromBuffer(SQL, buf, String(passphrase || '').trim());
      execSql('UPDATE auth_sessions SET revoked_at = ? WHERE revoked_at = 0', [Date.now()]);
      migrateStaffPins(queryAll, execSql);
      ensureInstallationCode(queryAll, queryOne, execSql, getPreferredInstallCode());
      ensureRxHeaderColumns(queryAll, execSql);
      ensureRxTemplatesTable();
      activeElectronSession = null;
      recordSecurityAudit(execSql, 'DB_RESTORED', {
        actorStaffId: auth.user.id,
        actorRole: auth.user.role,
        clientIp: 'electron-host',
      });
      const fullState = getQueueState();
      const cfg = queryOne('SELECT * FROM clinic_config WHERE id = 1');
      broadcastEvent('clinic:queueUpdated', fullState, sanitizeQueueForPublic(fullState));
      broadcastEvent('clinic:configUpdated', sanitizePublicConfig(cfg), sanitizePublicConfig(cfg));
      return { ok: true, filePath: res.filePaths[0] };
    } catch (err) {
      const code = String(err?.message || 'INVALID_DB');
      return {
        ok: false,
        error: ['BACKUP_PASSPHRASE_REQUIRED', 'INVALID_BACKUP_PASSPHRASE', 'BACKUP_CHECKSUM_MISMATCH', 'INVALID_BACKUP_FORMAT', 'INVALID_DB'].includes(code)
          ? code
          : 'INVALID_DB',
      };
    }
  });

  ipcMain.handle('clinic:openDataFolder', (event) => {
    const auth = requireElectronRole(event, ['OWNER']);
    if (!auth.ok) return auth;
    shell.openPath(DATA_DIR);
    return { ok: true, dataDir: DATA_DIR };
  });

  ipcMain.handle('clinic:uploadLogo', async (event) => {
    if (!isFromMainWindow(event)) return { ok: false, error: 'FORBIDDEN' };
    if (!isFirstRunState()) {
      const auth = requireElectronRole(event, ['OWNER']);
      if (!auth.ok) return auth;
    }
    const res = await dialog.showOpenDialog(mainWindow, {
      properties: ['openFile'],
      filters: [{ name: 'Images', extensions: ['png', 'jpg', 'jpeg', 'webp'] }],
    });
    if (res.canceled || !res.filePaths.length) return { ok: false, canceled: true };
    const stat = fs.statSync(res.filePaths[0]);
    if (stat.size > MAX_LOGO_FILE_BYTES) return { ok: false, error: 'INVALID_LOGO' };
    const ext = path.extname(res.filePaths[0]).slice(1).toLowerCase() || 'png';
    if (!['png', 'jpg', 'jpeg', 'webp'].includes(ext)) return { ok: false, error: 'INVALID_LOGO' };
    const b64 = fs.readFileSync(res.filePaths[0]).toString('base64');
    return { ok: true, dataUrl: `data:image/${ext === 'jpg' ? 'jpeg' : ext};base64,${b64}` };
  });

  ipcMain.handle('clinic:openTvWindow', (event) => {
    const auth = requireElectronRole(event, ['OWNER', 'RECEPTION', 'DOCTOR']);
    if (!auth.ok) return auth;
    return openOrFocusTvWindow({ focus: true });
  });

  ipcMain.handle('clinic:getTvPrefs', (event) => {
    if (!isFromTvWindow(event) && !isFromMainWindow(event)) {
      return { ok: false, error: 'FORBIDDEN' };
    }
    const prefs = loadTvPrefs();
    return {
      ok: true,
      autoOpen: Boolean(prefs.autoOpen),
      fullscreen: Boolean(prefs.fullscreen),
      hasExternalDisplay: screen.getAllDisplays().length > 1,
    };
  });

  ipcMain.handle('clinic:setTvPrefs', (event, patch = {}) => {
    const allowedFromTv = isFromTvWindow(event);
    const auth = allowedFromTv ? { ok: true } : requireElectronRole(event, ['OWNER', 'RECEPTION', 'DOCTOR']);
    if (!auth.ok) return auth;
    const update = {};
    if (typeof patch?.autoOpen === 'boolean') update.autoOpen = patch.autoOpen;
    if (typeof patch?.fullscreen === 'boolean') update.fullscreen = patch.fullscreen;
    const saved = saveTvPrefs(update);
    if (typeof update.fullscreen === 'boolean' && tvWindow && !tvWindow.isDestroyed()) {
      tvWindow.setFullScreen(update.fullscreen);
    }
    return {
      ok: true,
      autoOpen: Boolean(saved.autoOpen),
      fullscreen: Boolean(saved.fullscreen),
      hasExternalDisplay: screen.getAllDisplays().length > 1,
    };
  });

  ipcMain.handle('clinic:printCurrentPage', (event) => {
    const auth = requireElectronRole(event, ['OWNER', 'RECEPTION', 'DOCTOR', 'PHARMACY']);
    if (!auth.ok) return auth;
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.print({ silent: false, printBackground: true });
    }
    return { ok: true };
  });

  ipcMain.handle('clinic:savePrescriptionPdf', async (event, suggestedName) => {
    const auth = requireElectronRole(event, ['OWNER', 'DOCTOR', 'RECEPTION']);
    if (!auth.ok) return auth;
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
    const pdfBuffer = await mainWindow.webContents.printToPDF({ printBackground: true, pageSize: 'A4' });
    atomicWriteFileSync(res.filePath, pdfBuffer);
    return { ok: true, filePath: res.filePath };
  });

  ipcMain.handle('clinic:getNetworkInfo', (event) => {
    const auth = requireElectronRole(event, ['OWNER', 'RECEPTION', 'DOCTOR', 'PHARMACY']);
    if (!auth.ok) return auth;
    const httpUrls = getLanUrls(LAN_PORT, 'http');
    const httpsUrls = lanHttpsServer ? getLanUrls(LAN_HTTPS_PORT, 'https') : [];
    const lanUrls = httpsUrls.length > 0 ? [...httpsUrls, ...httpUrls] : httpUrls;
    return {
      ok: true,
      isElectron: true,
      mode: appMode,
      port: LAN_PORT,
      httpsPort: lanHttpsServer ? LAN_HTTPS_PORT : null,
      tlsEnabled: Boolean(lanHttpsServer),
      lanUrls,
      httpUrls,
      httpsUrls,
      currentOrigin: lanUrls[0] || `http://localhost:${LAN_PORT}`,
      devices: lanSync ? lanSync.getDeviceSummary() : { pc: 1, tv: tvWindow ? 1 : 0, mobile: 0, total: 1, devices: [] },
    };
  });

  ipcMain.handle('clinic:getRelayPrefs', (event) => {
    const auth = requireElectronRole(event, ['OWNER', 'RECEPTION', 'DOCTOR', 'PHARMACY']);
    if (!auth.ok) return auth;
    return electronRelayManager
      ? electronRelayManager.getPublicSummary()
      : { ok: false, error: 'RELAY_NOT_INITIALIZED' };
  });

  ipcMain.handle('clinic:setRelayPrefs', async (event, patch = {}) => {
    const auth = requireElectronRole(event, ['OWNER', 'RECEPTION']);
    if (!auth.ok) return auth;
    if (!electronRelayManager) return { ok: false, error: 'RELAY_NOT_INITIALIZED' };
    const saved = electronRelayManager.save({
      enabled: patch?.enabled,
      relayUrl: patch?.relayUrl,
      rotateMirror: patch?.rotateMirror,
    });
    if (!saved.ok) return saved;
    if (saved.enabled && saved.relayUrl) {
      const cfg = queryOne('SELECT * FROM clinic_config WHERE id = 1');
      await electronRelayManager.pushSnapshot(
        sanitizePublicConfig(cfg || {}),
        sanitizeQueueForPublic(getQueueState())
      );
    }
    return electronRelayManager.getPublicSummary();
  });

  ipcMain.handle('clinic:testRelayPush', async (event) => {
    const auth = requireElectronRole(event, ['OWNER', 'RECEPTION']);
    if (!auth.ok) return auth;
    if (!electronRelayManager) return { ok: false, error: 'RELAY_NOT_INITIALIZED' };
    const cfg = queryOne('SELECT * FROM clinic_config WHERE id = 1');
    const pushed = await electronRelayManager.pushSnapshot(
      sanitizePublicConfig(cfg || {}),
      sanitizeQueueForPublic(getQueueState()),
      { force: true }
    );
    return {
      ...electronRelayManager.getPublicSummary(),
      ok: pushed.ok,
      error: pushed.error || '',
    };
  });

  ipcMain.handle('clinic:createPairingCode', (event, { label, deviceType } = {}) => {
    const auth = requireElectronRole(event, ['OWNER']);
    if (!auth.ok) return auth;
    const cleanLabel = String(label || 'Clinic Workstation').trim().slice(0, 80);
    const dt = ['PC', 'TV', 'MOBILE'].includes(String(deviceType || 'PC').toUpperCase())
      ? String(deviceType).toUpperCase()
      : 'PC';
    const rawCode = crypto.randomBytes(4).toString('hex').toUpperCase();
    const expiresAt = Date.now() + 10 * 60 * 1000;
    const codeHash = crypto.createHash('sha256').update(rawCode).digest('hex');
    execSql(
      `INSERT INTO pairing_codes (code_hash, device_type, label, created_by, expires_at, redeemed_at)
       VALUES (?, ?, ?, ?, ?, 0)`,
      [codeHash, dt, cleanLabel, auth.user.id, expiresAt]
    );
    recordSecurityAudit(execSql, 'PAIRING_CODE_CREATED', {
      actorStaffId: auth.user.id,
      actorRole: auth.user.role,
      clientIp: 'electron-host',
      detail: { label: cleanLabel, deviceType: dt },
    });
    return { ok: true, code: rawCode, label: cleanLabel, deviceType: dt, expiresAt };
  });

  ipcMain.handle('clinic:listPairedDevices', (event) => {
    const auth = requireElectronRole(event, ['OWNER']);
    if (!auth.ok) return auth;
    const paired = queryAll(
      'SELECT id, label, device_type, created_at, last_seen_at, revoked_at FROM paired_devices ORDER BY created_at DESC'
    );
    return {
      ok: true,
      paired,
      activeSummary: lanSync ? lanSync.getDeviceSummary() : { pc: 1, tv: tvWindow ? 1 : 0, mobile: 0, total: 1, devices: [] },
    };
  });

  ipcMain.handle('clinic:revokePairedDevice', (event, deviceId) => {
    const auth = requireElectronRole(event, ['OWNER']);
    if (!auth.ok) return auth;
    const id = String(deviceId || '').trim();
    if (!id) return { ok: false, error: 'INVALID_ID' };
    const now = Date.now();
    dbAdapter.runInTransaction(() => {
      execSql('UPDATE paired_devices SET revoked_at = ? WHERE id = ?', [now, id]);
      execSql('UPDATE auth_sessions SET revoked_at = ? WHERE device_id = ? AND revoked_at = 0', [now, id]);
      recordSecurityAudit(execSql, 'DEVICE_REVOKED', {
        actorStaffId: auth.user.id,
        actorRole: auth.user.role,
        clientIp: 'electron-host',
        detail: { deviceId: id },
      });
    });
    return { ok: true };
  });

  ipcMain.handle('clinic:getSecurityAuditLog', (event) => {
    const auth = requireElectronRole(event, ['OWNER']);
    if (!auth.ok) return auth;
    const events = queryAll('SELECT * FROM security_audit_log ORDER BY id DESC LIMIT 100');
    const warnings = queryAll('SELECT * FROM migration_warnings ORDER BY id DESC LIMIT 50');
    return { ok: true, events, warnings };
  });

  ipcMain.handle('clinic:announceTv', (event) => {
    const auth = requireElectronRole(event, ['OWNER', 'RECEPTION', 'DOCTOR']);
    if (!auth.ok) return auth;
    const state = getQueueState();
    if (state.nowServing) {
      const announcePayload = {
        announceId: crypto.randomUUID(),
        id: state.nowServing.id,
        token_number: state.nowServing.token_number,
        force: true,
      };
      broadcastEvent('clinic:tvAnnounce', announcePayload, announcePayload);
      if (lanSync) {
        lanSync.broadcastWs('tv:announce', announcePayload);
      }
    }
    return { ok: Boolean(state.nowServing) };
  });
}

function startElectronLanServer() {
  const lanApp = express();
  lanApp.disable('x-powered-by');
  lanHttpServer = http.createServer(lanApp);

  try {
    const tlsInfo = ensureLocalTlsCertificates(DATA_DIR);
    if (tlsInfo.ok) {
      rootCaPath = tlsInfo.caCertPath || null;
      lanHttpsServer = https.createServer({ key: tlsInfo.key, cert: tlsInfo.cert }, lanApp);
    }
  } catch {
    lanHttpsServer = null;
  }

  lanSync = attachClinicSyncServer(
    lanApp,
    lanHttpServer,
    {
      queryAll,
      queryOne,
      execSql,
      runInTransaction: dbAdapter.runInTransaction,
      exportDbBytes: () => db.export(),
      exportEncryptedBackupBytes: dbAdapter.exportEncryptedBackupBytes,
      restoreFromBuffer: (buf, passphrase = '') => dbAdapter.restoreFromBuffer(SQL, buf, passphrase),
      getDataInfo: () => ({ data_dir: DATA_DIR, db_path: DB_PATH, mode: appMode }),
      port: LAN_PORT,
      httpsPort: lanHttpsServer ? LAN_HTTPS_PORT : null,
      isElectron: true,
    },
    {
      isProduction: app.isPackaged,
      sessionSecret: keystore.sessionSecret,
      httpsServer: lanHttpsServer,
      getRootCaPath: () => rootCaPath,
      getAppMode: () => appMode,
      switchAppMode: switchElectronMode,
      onQueueChanged: (fullState, publicState) => {
        suppressLanEmit = true;
        try {
          if (mainWindow && !mainWindow.isDestroyed()) {
            mainWindow.webContents.send('clinic:queueUpdated', activeElectronSession ? fullState : publicState);
          }
          if (tvWindow && !tvWindow.isDestroyed()) {
            tvWindow.webContents.send('clinic:queueUpdated', publicState);
          }
          if (electronRelayManager) {
            const cfg = queryOne('SELECT * FROM clinic_config WHERE id = 1');
            void electronRelayManager.pushSnapshot(sanitizePublicConfig(cfg || {}), publicState);
          }
        } finally {
          suppressLanEmit = false;
        }
      },
      onConfigChanged: (cfg, publicCfg) => {
        suppressLanEmit = true;
        try {
          if (mainWindow && !mainWindow.isDestroyed()) {
            mainWindow.webContents.send('clinic:configUpdated', activeElectronSession ? cfg : publicCfg);
          }
          if (tvWindow && !tvWindow.isDestroyed()) {
            tvWindow.webContents.send('clinic:configUpdated', publicCfg);
          }
          if (electronRelayManager) {
            void electronRelayManager.pushSnapshot(publicCfg, sanitizeQueueForPublic(getQueueState()));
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
    // Fallback gracefully if port is occupied
  });
  lanHttpServer.listen(LAN_PORT, '0.0.0.0');

  if (lanHttpsServer) {
    lanHttpsServer.on('error', () => {
      lanHttpsServer = null;
    });
    lanHttpsServer.listen(LAN_HTTPS_PORT, '0.0.0.0');
  }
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

  const distIndex = path.join(__dirname, '..', 'dist', 'index.html');
  if (isDev) {
    const devUrl = process.env.CLINIC_DEV_URL || 'http://localhost:3000';
    mainWindow.webContents.on('did-fail-load', (_event, _errorCode, _errorDesc, validatedURL) => {
      if (!mainWindow || mainWindow.isDestroyed() || !validatedURL.startsWith(devUrl)) return;
      if (fs.existsSync(distIndex)) {
        mainWindow.loadFile(distIndex);
      }
    });
    mainWindow.loadURL(devUrl);
  } else if (fs.existsSync(distIndex)) {
    mainWindow.loadFile(distIndex);
  } else {
    throw new Error(`MISSING_FRONTEND_BUNDLE:${distIndex}`);
  }

  mainWindow.on('closed', () => {
    mainWindow = null;
    activeElectronSession = null;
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
  const pinCheck = validateNewPin(rawPin);
  if (!pinCheck.ok) {
    dialog.showMessageBoxSync({
      type: 'error',
      title: 'Clinic Manager — Owner PIN Reset',
      message: 'Invalid PIN. Provide a 6 to 8 digit non-trivial numeric PIN (example: --reset-owner-pin=592841).',
    });
    return;
  }
  const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
  atomicWriteFileSync(path.join(BACKUP_DIR, `pre-pin-reset-${stamp}.clinicbak`), dbAdapter.exportEncryptedBackupBytes());

  const res = applyOwnerPinReset(queryAll, queryOne, execSql, pinCheck.pin);
  if (res.ok) {
    dialog.showMessageBoxSync({
      type: 'info',
      title: 'Clinic Manager — Owner PIN Reset Complete',
      message: 'Owner / Admin PIN updated cleanly without deleting any patients, prescriptions, inventory, or bills.',
      detail: `Database: ${DB_PATH}\nYou can now sign in with the new 6-8 digit Owner PIN.`,
    });
  } else {
    dialog.showMessageBoxSync({
      type: 'error',
      title: 'Clinic Manager — Owner PIN Reset Failed',
      message:
        res.error === 'DUPLICATE_PIN'
          ? 'This PIN is already assigned to another staff role. Choose a different 6-8 digit PIN.'
          : `Could not reset Owner PIN (${res.error || 'UNKNOWN_ERROR'}).`,
    });
  }
}

const gotSingleInstanceLock =
  typeof app.requestSingleInstanceLock === 'function' ? app.requestSingleInstanceLock() : true;

if (!gotSingleInstanceLock) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.focus();
    }
  });

  app.whenReady()
    .then(async () => {
      await initDatabase();
      handleCliOwnerPinReset();
      registerIpcHandlers();
      try {
        startElectronLanServer();
      } catch (lanErr) {
        console.warn('[Clinic Manager] LAN sync server warning:', lanErr?.message || lanErr);
      }
      createMainWindow();
      const tvPrefs = loadTvPrefs();
      if (tvPrefs.autoOpen) {
        openOrFocusTvWindow({ focus: false });
      }
    })
    .catch((err) => {
      const detail = err?.stack || err?.message || String(err);
      console.error('[Clinic Manager] Startup error:', detail);
      try {
        dialog.showErrorBox(
          'Clinic Manager — Startup Error',
          `Clinic Manager could not start cleanly.\n\n${err?.message || err}`
        );
      } catch {
        // ignore if dialog cannot open
      }
      app.exit(1);
    });
}

app.on('window-all-closed', () => {
  if (lanHttpServer) {
    try {
      lanHttpServer.close();
    } catch {
      // ignore
    }
  }
  if (lanHttpsServer) {
    try {
      lanHttpsServer.close();
    } catch {
      // ignore
    }
  }
  if (process.platform !== 'darwin') {
    app.quit();
  }
});
