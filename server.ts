import fs from 'fs';
import http from 'http';
import https from 'https';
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
  isValidInstallationCode,
  logSecurityEvent,
  normalizeInstallationCode,
} = require('./server/clinicLanServer.cjs');
const {
  atomicWriteFileSync,
  checkSqliteIntegrity,
  createDatabaseAdapter,
  createEncryptedBackupBuffer,
  decryptDbBuffer,
  getTodayIsoDate,
  hasRequiredSqliteTables,
  loadOrCreateKeystore,
  pruneBackups,
  runClinicMigrations,
  seedDemoDatabase,
} = require('./server/clinicSecurityDb.cjs');
const { ensureLocalTlsCertificates } = require('./server/clinicTls.cjs');

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const PORT = Number(process.env.PORT || 3000);
const isProduction = process.env.NODE_ENV === 'production';

const DATA_DIR = process.env.CLINIC_DATA_DIR
  ? path.resolve(process.env.CLINIC_DATA_DIR)
  : path.resolve(__dirname, 'data');
const PROD_DB_PATH = path.join(DATA_DIR, 'clinic.db');
const DEMO_DB_PATH = path.join(DATA_DIR, 'clinic-demo.db');
const PROD_BACKUP_DIR = path.join(DATA_DIR, 'backups');
const DEMO_BACKUP_DIR = path.join(DATA_DIR, 'backups-demo');

let appMode: 'production' | 'demo' =
  process.env.CLINIC_MODE === 'demo' ? 'demo' : 'production';
let activeDbPath = appMode === 'demo' ? DEMO_DB_PATH : PROD_DB_PATH;
let activeBackupDir = appMode === 'demo' ? DEMO_BACKUP_DIR : PROD_BACKUP_DIR;
let db: any = null;
let SQLRef: any = null;
let keystore: any = null;

function initializeDatabaseFile(targetPath: string, mode: 'production' | 'demo') {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  let instance: any = null;
  let wasPlaintext = false;
  let preMigBytes: Buffer | null = null;

  if (fs.existsSync(targetPath)) {
    const fileBuf = fs.readFileSync(targetPath);
    const decrypted = decryptDbBuffer(fileBuf, keystore.dek);
    wasPlaintext = decrypted.wasPlaintext;
    preMigBytes = decrypted.sqliteBytes;
    instance = new SQLRef.Database(new Uint8Array(decrypted.sqliteBytes));
    if (!hasRequiredSqliteTables(instance) || !checkSqliteIntegrity(instance)) {
      instance.close();
      throw new Error(`CORRUPTED_DATABASE:${targetPath}`);
    }
  } else {
    instance = new SQLRef.Database();
  }

  // Create pre-migration backup when upgrading legacy plaintext DB
  const backupDir = mode === 'demo' ? DEMO_BACKUP_DIR : PROD_BACKUP_DIR;
  fs.mkdirSync(backupDir, { recursive: true });
  if (wasPlaintext && preMigBytes) {
    const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
    const migBak = path.join(backupDir, `pre-migration-${stamp}.clinicbak`);
    atomicWriteFileSync(migBak, createEncryptedBackupBuffer(preMigBytes, keystore.dek));
  }

  runClinicMigrations(instance);

  const qAll = (sql: string, params: any[] = []) => {
    const stmt = instance.prepare(sql);
    stmt.bind(params);
    const rows: any[] = [];
    while (stmt.step()) rows.push(stmt.getAsObject());
    stmt.free();
    return rows;
  };
  const qOne = (sql: string, params: any[] = []) => {
    const rows = qAll(sql, params);
    return rows.length > 0 ? rows[0] : null;
  };
  const exSql = (sql: string, params: any[] = []) => {
    instance.run(sql, params);
  };

  if (mode === 'demo') {
    seedDemoDatabase(instance, exSql);
  } else {
    // Production mode: NEVER inject default PINs or sample patient records
    const preferredCode = normalizeInstallationCode(process.env.CLINIC_INSTALL_CODE || '');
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

async function startServer() {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  keystore = loadOrCreateKeystore(DATA_DIR, null);

  SQLRef = await initSqlJs({
    locateFile: (file: string) => path.join(__dirname, 'node_modules', 'sql.js', 'dist', file),
  });

  db = initializeDatabaseFile(activeDbPath, appMode);

  const adapter = createDatabaseAdapter({
    getDb: () => db,
    setDb: (nextDb: any) => {
      db = nextDb;
    },
    getDbPath: () => activeDbPath,
    getBackupDir: () => activeBackupDir,
    getDek: () => keystore.dek,
  });

  adapter.persist();

  // Daily encrypted auto-backup on boot
  const todayStamp = getTodayIsoDate().replace(/-/g, '');
  const autoBakPath = path.join(activeBackupDir, `auto-${todayStamp}.clinicbak`);
  if (!fs.existsSync(autoBakPath)) {
    atomicWriteFileSync(autoBakPath, adapter.exportEncryptedBackupBytes());
    pruneBackups(activeBackupDir);
  }

  const resetOwnerPinEnv = String(process.env.RESET_OWNER_PIN || '').trim();
  if (resetOwnerPinEnv) {
    const snapPath = path.join(
      activeBackupDir,
      `pre-pin-reset-${new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19)}.clinicbak`
    );
    atomicWriteFileSync(snapPath, adapter.exportEncryptedBackupBytes());
    const resetResult = applyOwnerPinReset(adapter.queryAll, adapter.queryOne, adapter.execSql, resetOwnerPinEnv);
    logSecurityEvent('OWNER_PIN_RESET_VIA_ENV', {
      ok: resetResult.ok,
      action: resetResult.ok ? resetResult.action : resetResult.error,
    });
    if (resetResult.ok) {
      console.log('[Clinic Manager] Owner PIN updated via RESET_OWNER_PIN without deleting clinic data.');
    } else {
      console.warn('[Clinic Manager] RESET_OWNER_PIN skipped:', resetResult.error);
    }
  }

  const app = express();
  app.set('trust proxy', 1);
  app.disable('x-powered-by');

  const httpServer = http.createServer(app);
  let httpsServer: https.Server | null = null;
  let rootCaPath: string | null = null;
  const httpsPort = process.env.CLINIC_HTTPS_PORT
    ? Number(process.env.CLINIC_HTTPS_PORT)
    : process.env.ENABLE_LAN_HTTPS === 'true'
    ? PORT + 443
    : null;

  if (httpsPort) {
    try {
      const tlsInfo = ensureLocalTlsCertificates(DATA_DIR);
      if (tlsInfo.ok) {
        rootCaPath = tlsInfo.caCertPath || null;
        httpsServer = https.createServer({ key: tlsInfo.key, cert: tlsInfo.cert }, app);
      }
    } catch (err) {
      console.warn('[Clinic Manager] Optional LAN HTTPS disabled:', (err as Error)?.message || err);
    }
  }

  const sync = attachClinicSyncServer(
    app,
    httpServer,
    {
      queryAll: adapter.queryAll,
      queryOne: adapter.queryOne,
      execSql: adapter.execSql,
      runInTransaction: adapter.runInTransaction,
      exportDbBytes: () => db.export(),
      exportEncryptedBackupBytes: adapter.exportEncryptedBackupBytes,
      restoreFromBuffer: (buf: Buffer, passphrase = '') => adapter.restoreFromBuffer(SQLRef, buf, passphrase),
      getDataInfo: () => ({ db_path: activeDbPath, data_dir: DATA_DIR, mode: appMode }),
      port: PORT,
      httpsPort: httpsServer ? httpsPort : null,
      isElectron: false,
    },
    {
      isProduction,
      sessionSecret: keystore.sessionSecret,
      httpsServer,
      getRootCaPath: () => rootCaPath,
      getAppMode: () => appMode,
      switchAppMode: async (nextMode: 'production' | 'demo') => {
        if (nextMode === appMode) return { ok: true, mode: appMode };
        const prevDb = db;
        const nextPath = nextMode === 'demo' ? DEMO_DB_PATH : PROD_DB_PATH;
        const nextBackupDir = nextMode === 'demo' ? DEMO_BACKUP_DIR : PROD_BACKUP_DIR;
        const nextDb = initializeDatabaseFile(nextPath, nextMode);
        appMode = nextMode;
        activeDbPath = nextPath;
        activeBackupDir = nextBackupDir;
        db = nextDb;
        adapter.persist();
        if (prevDb) {
          try {
            prevDb.close();
          } catch {
            // ignore
          }
        }
        return { ok: true, mode: appMode };
      },
    }
  );

  app.get('/sql-wasm.wasm', (_req, res, next) => {
    const wasmPublicPath = path.join(__dirname, 'public', 'sql-wasm.wasm');
    const wasmDistPath = path.join(__dirname, 'node_modules', 'sql.js', 'dist', 'sql-wasm.wasm');
    const target = fs.existsSync(wasmPublicPath) ? wasmPublicPath : wasmDistPath;
    if (!fs.existsSync(target)) return next();
    res.setHeader('Content-Type', 'application/wasm');
    res.setHeader('Cache-Control', 'public, max-age=86400');
    return res.sendFile(target);
  });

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
    console.log(`Clinic Manager Server (${appMode.toUpperCase()}) listening on http://0.0.0.0:${PORT}`);
    if (sync?.getSetupClaimToken) {
      const ownerCnt = adapter.queryOne("SELECT COUNT(*) AS cnt FROM staff WHERE role = 'OWNER'")?.cnt || 0;
      if (Number(ownerCnt) === 0) {
        console.log(`[Clinic Manager] First-Run Remote Setup Claim Code: ${sync.getSetupClaimToken()}`);
      }
    }
  });

  if (httpsServer && httpsPort) {
    httpsServer.listen(httpsPort, '0.0.0.0', () => {
      console.log(`Clinic Manager LAN HTTPS listening on https://0.0.0.0:${httpsPort}`);
    });
  }
}

startServer().catch((err) => {
  console.error('Failed to start Clinic Manager server:', err);
  process.exit(1);
});
