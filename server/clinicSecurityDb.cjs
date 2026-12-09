const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');

const ENCRYPTED_DB_MAGIC = Buffer.from('CMDB1', 'utf8'); // 5 bytes
const ENCRYPTED_BAK_MAGIC = Buffer.from('CMBK1', 'utf8'); // 5 bytes
const SQLITE_MAGIC = 'SQLite format 3';

const REQUIRED_SQLITE_TABLES = [
  'clinic_config',
  'staff',
  'patients',
  'queue_tokens',
  'prescriptions',
  'medicines',
  'bills',
];

const KNOWN_LEGACY_DEFAULT_PINS = ['1234', '2222', '3333', '4444', '0000', '1111', '123456', '000000', '111111', '654321'];

function logSecurityEvent(event, details = {}) {
  try {
    console.warn(
      JSON.stringify({
        level: 'SECURITY',
        ts: new Date().toISOString(),
        event,
        ...details,
      })
    );
  } catch {
    // ignore logging failure
  }
}

function getTodayIsoDate(dateObj = new Date()) {
  const y = dateObj.getFullYear();
  const m = String(dateObj.getMonth() + 1).padStart(2, '0');
  const d = String(dateObj.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

function isValidIsoDate(value) {
  const str = String(value || '').trim();
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(str);
  if (!match) return false;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const dt = new Date(Date.UTC(year, month - 1, day));
  return (
    dt.getUTCFullYear() === year &&
    dt.getUTCMonth() === month - 1 &&
    dt.getUTCDate() === day
  );
}

// ============================================================================
// Strong PIN Validation & Hashing (scrypt v2 + legacy verification)
// ============================================================================

function isTrivialPin(pin) {
  const clean = String(pin || '').trim();
  if (!clean) return true;
  if (KNOWN_LEGACY_DEFAULT_PINS.includes(clean)) return true;
  if (/^(\d)\1+$/.test(clean)) return true; // all identical digits (e.g. 222222)
  // Ascending or descending consecutive digits
  let asc = true;
  let desc = true;
  for (let i = 1; i < clean.length; i += 1) {
    const prev = Number(clean[i - 1]);
    const curr = Number(clean[i]);
    if (curr !== (prev + 1) % 10) asc = false;
    if (curr !== (prev + 9) % 10) desc = false;
  }
  return asc || desc;
}

function validateNewPin(pin) {
  const clean = String(pin || '').trim();
  if (!/^\d{6,8}$/.test(clean)) {
    return { ok: false, error: 'PIN_TOO_WEAK' };
  }
  if (isTrivialPin(clean)) {
    return { ok: false, error: 'PIN_TOO_TRIVIAL' };
  }
  return { ok: true, pin: clean };
}

function validateLoginPinFormat(pin) {
  const clean = String(pin || '').trim();
  return /^\d{4,8}$/.test(clean);
}

function hashPin(pin) {
  const clean = String(pin || '').trim();
  const salt = crypto.randomBytes(16).toString('hex');
  const N = 16384;
  const r = 8;
  const p = 1;
  const derived = crypto.scryptSync(clean, salt, 64, { N, r, p }).toString('hex');
  return `scrypt$v2$${N}$${r}$${p}$${salt}$${derived}`;
}

function verifyPin(pin, storedValue) {
  const clean = String(pin || '').trim();
  const stored = String(storedValue || '');
  if (!clean || !stored) return false;

  if (stored.startsWith('scrypt$v2$')) {
    const parts = stored.split('$');
    if (parts.length !== 7) return false;
    const [, , nStr, rStr, pStr, salt, hexHash] = parts;
    const N = Number(nStr);
    const r = Number(rStr);
    const p = Number(pStr);
    if (!salt || !hexHash || !N || !r || !p) return false;
    try {
      const derived = crypto.scryptSync(clean, salt, 64, { N, r, p });
      const expected = Buffer.from(hexHash, 'hex');
      if (derived.length !== expected.length) return false;
      return crypto.timingSafeEqual(derived, expected);
    } catch {
      return false;
    }
  }

  if (stored.startsWith('scrypt$')) {
    const parts = stored.split('$');
    if (parts.length !== 3) return false;
    const [, salt, hexHash] = parts;
    if (!salt || !hexHash) return false;
    try {
      const derived = crypto.scryptSync(clean, salt, 64);
      const expected = Buffer.from(hexHash, 'hex');
      if (derived.length !== expected.length) return false;
      return crypto.timingSafeEqual(derived, expected);
    } catch {
      return false;
    }
  }

  if (stored.startsWith('sha256$')) {
    const parts = stored.split('$');
    if (parts.length !== 3) return false;
    const [, salt, hexHash] = parts;
    if (!salt || !hexHash) return false;
    try {
      const derived = crypto.createHash('sha256').update(`${salt}:${clean}`).digest();
      const expected = Buffer.from(hexHash, 'hex');
      if (derived.length !== expected.length) return false;
      return crypto.timingSafeEqual(derived, expected);
    } catch {
      return false;
    }
  }

  // Legacy plaintext comparison using constant-time SHA-256 digest compare
  const a = crypto.createHash('sha256').update(clean).digest();
  const b = crypto.createHash('sha256').update(stored).digest();
  return crypto.timingSafeEqual(a, b);
}

function isLegacyDefaultHash(storedHash) {
  for (const candidate of KNOWN_LEGACY_DEFAULT_PINS) {
    if (verifyPin(candidate, storedHash)) return true;
  }
  return false;
}

// ============================================================================
// Atomic Disk Persistence & At-Rest AES-256-GCM Encryption
// ============================================================================

function atomicWriteFileSync(targetPath, dataBuffer) {
  const dir = path.dirname(targetPath);
  fs.mkdirSync(dir, { recursive: true });
  const tmpPath = `${targetPath}.${process.pid}.${Date.now()}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  let fd = null;
  try {
    fd = fs.openSync(tmpPath, 'w', 0o600);
    const buf = Buffer.isBuffer(dataBuffer) ? dataBuffer : Buffer.from(dataBuffer);
    let offset = 0;
    while (offset < buf.length) {
      offset += fs.writeSync(fd, buf, offset, buf.length - offset);
    }
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = null;
    fs.renameSync(tmpPath, targetPath);
  } catch (err) {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {
        // ignore close error
      }
    }
    try {
      if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
    } catch {
      // ignore cleanup error
    }
    throw err;
  }
}

function getMachineBindingSeed() {
  const envKey = String(process.env.CLINIC_DB_KEY || '').trim();
  if (envKey) return `env:${envKey}`;
  return `clinic-node:${os.hostname()}:${os.homedir()}:${process.platform}`;
}

function deriveWrappingKey(saltHex) {
  return crypto.scryptSync(getMachineBindingSeed(), Buffer.from(saltHex, 'hex'), 32, { N: 16384, r: 8, p: 1 });
}

function derivePortableWrappingKey(wrapSecret, saltHex) {
  return crypto.scryptSync(String(wrapSecret), Buffer.from(saltHex, 'hex'), 32, { N: 16384, r: 8, p: 1 });
}

function hasEncryptedDatabaseInDir(dataDir) {
  for (const name of ['clinic.db', 'clinic-demo.db']) {
    const candidate = path.join(dataDir, name);
    try {
      if (!fs.existsSync(candidate)) continue;
      const stat = fs.statSync(candidate);
      if (stat.size <= 36) continue;
      const fd = fs.openSync(candidate, 'r');
      try {
        const head = Buffer.alloc(5);
        fs.readSync(fd, head, 0, 5, 0);
        if (head.equals(ENCRYPTED_DB_MAGIC)) return true;
      } finally {
        fs.closeSync(fd);
      }
    } catch {
      // ignore inspection error
    }
  }
  return false;
}

function wrapDekWithPassphrase(dekBuffer, keyBuffer) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', keyBuffer, iv);
  const encrypted = Buffer.concat([cipher.update(dekBuffer), cipher.final()]);
  const tag = cipher.getAuthTag();
  return {
    iv: iv.toString('hex'),
    tag: tag.toString('hex'),
    ct: encrypted.toString('hex'),
  };
}

function unwrapDekWithPassphrase(wrapped, keyBuffer) {
  const iv = Buffer.from(wrapped.iv, 'hex');
  const tag = Buffer.from(wrapped.tag, 'hex');
  const ct = Buffer.from(wrapped.ct, 'hex');
  const decipher = crypto.createDecipheriv('aes-256-gcm', keyBuffer, iv);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(ct), decipher.final()]);
}

function loadOrCreateKeystore(dataDir, electronSafeStorage = null) {
  fs.mkdirSync(dataDir, { recursive: true });
  const keystorePath = path.join(dataDir, 'clinic.keystore.json');
  const envKey = String(process.env.CLINIC_DB_KEY || '').trim();

  if (envKey) {
    const dek = crypto.createHash('sha256').update(`clinic-master:${envKey}`).digest();
    const sessionSecret = crypto.createHmac('sha256', dek).update('session-secret').digest('hex');
    return { dek, sessionSecret, mode: 'env_key', keystorePath };
  }

  const canUseDpapi =
    Boolean(electronSafeStorage) &&
    typeof electronSafeStorage.isEncryptionAvailable === 'function' &&
    electronSafeStorage.isEncryptionAvailable();

  let shouldRegenerate = !fs.existsSync(keystorePath);

  if (!shouldRegenerate) {
    let raw = null;
    try {
      raw = JSON.parse(fs.readFileSync(keystorePath, 'utf8'));
    } catch (parseErr) {
      if (!hasEncryptedDatabaseInDir(dataDir)) {
        shouldRegenerate = true;
      } else {
        throw parseErr;
      }
    }

    if (!shouldRegenerate && raw) {
      let dek = null;
      let sessionSecret = '';
      let usedLegacyHostKey = false;

      if (raw.mode === 'electron_dpapi' && canUseDpapi && raw.dpapiBlob) {
        const hex = electronSafeStorage.decryptString(Buffer.from(raw.dpapiBlob, 'base64'));
        dek = Buffer.from(hex, 'hex');
        if (raw.sessionDpapiBlob) {
          sessionSecret = electronSafeStorage.decryptString(Buffer.from(raw.sessionDpapiBlob, 'base64'));
        }
      } else if (raw.nodeWrapped && raw.nodeSalt) {
        try {
          const wk = raw.wrapSecret
            ? derivePortableWrappingKey(raw.wrapSecret, raw.nodeSalt)
            : deriveWrappingKey(raw.nodeSalt);
          if (!raw.wrapSecret) usedLegacyHostKey = true;
          dek = unwrapDekWithPassphrase(raw.nodeWrapped, wk);
          if (raw.sessionWrapped) {
            sessionSecret = unwrapDekWithPassphrase(raw.sessionWrapped, wk).toString('hex');
          }
        } catch (unwrapErr) {
          if (!hasEncryptedDatabaseInDir(dataDir)) {
            shouldRegenerate = true;
          } else {
            throw unwrapErr;
          }
        }
      } else if (raw.mode === 'electron_dpapi' && !canUseDpapi) {
        if (!hasEncryptedDatabaseInDir(dataDir)) {
          shouldRegenerate = true;
        } else {
          throw new Error('ELECTRON_KEYSTORE_REQUIRES_DESKTOP_RUNTIME');
        }
      }

      if (!shouldRegenerate) {
        if (!dek || dek.length !== 32) {
          throw new Error('INVALID_KEYSTORE');
        }

        if (!sessionSecret) {
          sessionSecret = crypto.createHmac('sha256', dek).update('session-secret-v1').digest('hex');
        }

        if (canUseDpapi && !raw.dpapiBlob) {
          raw.mode = 'electron_dpapi';
          raw.dpapiBlob = electronSafeStorage.encryptString(dek.toString('hex')).toString('base64');
          if (!raw.sessionDpapiBlob) {
            raw.sessionDpapiBlob = electronSafeStorage.encryptString(sessionSecret).toString('base64');
          }
          atomicWriteFileSync(keystorePath, Buffer.from(JSON.stringify(raw, null, 2), 'utf8'));
        } else if (!canUseDpapi && usedLegacyHostKey) {
          // Upgrade legacy hostname-bound v1 keystore to container-portable v2 format without altering DEK
          const wrapSecret = crypto.randomBytes(32).toString('hex');
          const nodeSalt = raw.nodeSalt || crypto.randomBytes(16).toString('hex');
          const portableWk = derivePortableWrappingKey(wrapSecret, nodeSalt);
          const sessionBuf = /^[0-9a-f]{64}$/i.test(sessionSecret)
            ? Buffer.from(sessionSecret, 'hex')
            : crypto.createHash('sha256').update(sessionSecret).digest();
          const upgraded = {
            ...raw,
            v: 2,
            mode: 'node_keystore_portable',
            nodeSalt,
            wrapSecret,
            nodeWrapped: wrapDekWithPassphrase(dek, portableWk),
            sessionWrapped: wrapDekWithPassphrase(sessionBuf, portableWk),
          };
          atomicWriteFileSync(keystorePath, Buffer.from(JSON.stringify(upgraded, null, 2), 'utf8'));
          return { dek, sessionSecret: sessionBuf.toString('hex'), mode: upgraded.mode, keystorePath };
        }

        return { dek, sessionSecret, mode: raw.mode, keystorePath };
      }
    }
  }

  // Create fresh 256-bit DEK and 256-bit persistent session secret (container-portable)
  const dek = crypto.randomBytes(32);
  const sessionSecretBuf = crypto.randomBytes(32);
  const nodeSalt = crypto.randomBytes(16).toString('hex');
  const wrapSecret = crypto.randomBytes(32).toString('hex');
  const wk = derivePortableWrappingKey(wrapSecret, nodeSalt);

  const payload = {
    v: 2,
    mode: canUseDpapi ? 'electron_dpapi' : 'node_keystore_portable',
    createdAt: new Date().toISOString(),
    nodeSalt,
    wrapSecret: canUseDpapi ? null : wrapSecret,
    nodeWrapped: canUseDpapi ? null : wrapDekWithPassphrase(dek, wk),
    sessionWrapped: canUseDpapi ? null : wrapDekWithPassphrase(sessionSecretBuf, wk),
    dpapiBlob: canUseDpapi ? electronSafeStorage.encryptString(dek.toString('hex')).toString('base64') : null,
    sessionDpapiBlob: canUseDpapi
      ? electronSafeStorage.encryptString(sessionSecretBuf.toString('hex')).toString('base64')
      : null,
  };
  atomicWriteFileSync(keystorePath, Buffer.from(JSON.stringify(payload, null, 2), 'utf8'));

  return {
    dek,
    sessionSecret: sessionSecretBuf.toString('hex'),
    mode: payload.mode,
    keystorePath,
  };
}

function isEncryptedDbBuffer(buf) {
  return Buffer.isBuffer(buf) && buf.length > 36 && buf.subarray(0, 5).equals(ENCRYPTED_DB_MAGIC);
}

function isPlainSqliteBuffer(buf) {
  return Buffer.isBuffer(buf) && buf.length >= 16 && buf.subarray(0, 15).toString('utf8') === SQLITE_MAGIC;
}

function encryptDbBuffer(sqliteBytes, dek) {
  const plain = Buffer.isBuffer(sqliteBytes) ? sqliteBytes : Buffer.from(sqliteBytes);
  const iv = crypto.randomBytes(12);
  const header = Buffer.concat([ENCRYPTED_DB_MAGIC, Buffer.from([1, 0])]); // 7 bytes
  const cipher = crypto.createCipheriv('aes-256-gcm', dek, iv);
  cipher.setAAD(header);
  const ct = Buffer.concat([cipher.update(plain), cipher.final()]);
  const tag = cipher.getAuthTag();
  return Buffer.concat([header, iv, tag, ct]);
}

function decryptDbBuffer(fileBuf, dek) {
  if (isPlainSqliteBuffer(fileBuf)) {
    return { sqliteBytes: fileBuf, wasPlaintext: true };
  }
  if (!isEncryptedDbBuffer(fileBuf)) {
    throw new Error('INVALID_DB_FORMAT');
  }
  const header = fileBuf.subarray(0, 7);
  const iv = fileBuf.subarray(7, 19);
  const tag = fileBuf.subarray(19, 35);
  const ct = fileBuf.subarray(35);
  const decipher = crypto.createDecipheriv('aes-256-gcm', dek, iv);
  decipher.setAAD(header);
  decipher.setAuthTag(tag);
  const sqliteBytes = Buffer.concat([decipher.update(ct), decipher.final()]);
  if (!isPlainSqliteBuffer(sqliteBytes)) {
    throw new Error('DECRYPTED_DB_NOT_SQLITE');
  }
  return { sqliteBytes, wasPlaintext: false };
}

// ============================================================================
// Encrypted Backup Container (.clinicbak) + Legacy .db Validation
// ============================================================================

function createEncryptedBackupBuffer(sqliteBytes, dek, passphrase = '') {
  const plain = Buffer.isBuffer(sqliteBytes) ? sqliteBytes : Buffer.from(sqliteBytes);
  const sha256 = crypto.createHash('sha256').update(plain).digest('hex');
  const envelopeJson = Buffer.from(
    JSON.stringify({
      format: 'clinic-manager-backup-v1',
      createdAt: new Date().toISOString(),
      sha256,
      sqliteBase64: plain.toString('base64'),
    }),
    'utf8'
  );

  const cleanPass = String(passphrase || '').trim();
  const mode = cleanPass ? 1 : 0;
  const salt = crypto.randomBytes(16);
  const encKey = cleanPass
    ? crypto.scryptSync(cleanPass, salt, 32, { N: 16384, r: 8, p: 1 })
    : dek;
  const iv = crypto.randomBytes(12);
  const header = Buffer.concat([ENCRYPTED_BAK_MAGIC, Buffer.from([1, mode]), salt]); // 5 + 2 + 16 = 23 bytes
  const cipher = crypto.createCipheriv('aes-256-gcm', encKey, iv);
  cipher.setAAD(header);
  const ct = Buffer.concat([cipher.update(envelopeJson), cipher.final()]);
  const tag = cipher.getAuthTag();
  return Buffer.concat([header, iv, tag, ct]);
}

function isEncryptedBackupBuffer(buf) {
  return Buffer.isBuffer(buf) && buf.length > 52 && buf.subarray(0, 5).equals(ENCRYPTED_BAK_MAGIC);
}

function decodeBackupBuffer(rawBuf, dek, passphrase = '') {
  const buf = Buffer.isBuffer(rawBuf) ? rawBuf : Buffer.from(rawBuf);
  if (isPlainSqliteBuffer(buf)) {
    return { sqliteBytes: buf, format: 'legacy_sqlite' };
  }
  if (!isEncryptedBackupBuffer(buf)) {
    throw new Error('INVALID_BACKUP_FORMAT');
  }
  const mode = buf[6];
  const salt = buf.subarray(7, 23);
  const header = buf.subarray(0, 23);
  const iv = buf.subarray(23, 35);
  const tag = buf.subarray(35, 51);
  const ct = buf.subarray(51);

  let encKey;
  if (mode === 1) {
    const cleanPass = String(passphrase || '').trim();
    if (!cleanPass) throw new Error('BACKUP_PASSPHRASE_REQUIRED');
    encKey = crypto.scryptSync(cleanPass, salt, 32, { N: 16384, r: 8, p: 1 });
  } else {
    encKey = dek;
  }

  let jsonBytes;
  try {
    const decipher = crypto.createDecipheriv('aes-256-gcm', encKey, iv);
    decipher.setAAD(header);
    decipher.setAuthTag(tag);
    jsonBytes = Buffer.concat([decipher.update(ct), decipher.final()]);
  } catch {
    throw new Error(mode === 1 ? 'INVALID_BACKUP_PASSPHRASE' : 'BACKUP_DECRYPT_FAILED');
  }

  const parsed = JSON.parse(jsonBytes.toString('utf8'));
  if (!parsed || parsed.format !== 'clinic-manager-backup-v1' || !parsed.sqliteBase64) {
    throw new Error('INVALID_BACKUP_FORMAT');
  }
  const sqliteBytes = Buffer.from(parsed.sqliteBase64, 'base64');
  const actualHash = crypto.createHash('sha256').update(sqliteBytes).digest('hex');
  if (parsed.sha256 && actualHash !== parsed.sha256) {
    throw new Error('BACKUP_CHECKSUM_MISMATCH');
  }
  if (!isPlainSqliteBuffer(sqliteBytes)) {
    throw new Error('INVALID_DB');
  }
  return { sqliteBytes, format: 'encrypted_clinicbak' };
}

function hasRequiredSqliteTables(candidateDb) {
  try {
    const res = candidateDb.exec("SELECT name FROM sqlite_master WHERE type='table'");
    if (!res || !res.length || !Array.isArray(res[0].values)) return false;
    const names = new Set(res[0].values.map((row) => String(row[0] || '')));
    return REQUIRED_SQLITE_TABLES.every((tbl) => names.has(tbl));
  } catch {
    return false;
  }
}

function checkSqliteIntegrity(candidateDb) {
  try {
    const res = candidateDb.exec('PRAGMA integrity_check');
    if (!res || !res.length || !res[0].values || !res[0].values.length) return false;
    const val = String(res[0].values[0][0] || '').toLowerCase();
    return val === 'ok';
  } catch {
    return false;
  }
}

function pruneBackups(backupDir, { maxAutoDaily = 30, maxPreRestore = 10, maxPreMigration = 10 } = {}) {
  try {
    if (!fs.existsSync(backupDir)) return;
    const entries = fs.readdirSync(backupDir, { withFileTypes: true })
      .filter((e) => e.isFile())
      .map((e) => {
        const fullPath = path.join(backupDir, e.name);
        const st = fs.statSync(fullPath);
        return { name: e.name, fullPath, mtimeMs: st.mtimeMs };
      })
      .sort((a, b) => b.mtimeMs - a.mtimeMs);

    const prunePrefix = (prefix, maxKeep) => {
      const matched = entries.filter((f) => f.name.startsWith(prefix));
      for (let i = maxKeep; i < matched.length; i += 1) {
        try {
          fs.unlinkSync(matched[i].fullPath);
        } catch {
          // ignore
        }
      }
    };

    prunePrefix('auto-', maxAutoDaily);
    prunePrefix('pre-restore-', maxPreRestore);
    prunePrefix('pre-migration-', maxPreMigration);
  } catch {
    // ignore backup pruning errors
  }
}

// ============================================================================
// Database Schema, Non-Destructive Migrations & Foreign Keys
// ============================================================================

function ensureBaseTables(db) {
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
      pin_algo TEXT DEFAULT 'scrypt',
      must_change_pin INTEGER DEFAULT 0,
      failed_attempts INTEGER DEFAULT 0,
      locked_until INTEGER DEFAULT 0,
      updated_at TEXT DEFAULT '',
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
      FOREIGN KEY (patient_id) REFERENCES patients(id) ON DELETE RESTRICT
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
      is_locked INTEGER DEFAULT 0,
      updated_at TEXT DEFAULT '',
      created_at TEXT DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (queue_id) REFERENCES queue_tokens(id) ON DELETE SET NULL,
      FOREIGN KEY (patient_id) REFERENCES patients(id) ON DELETE RESTRICT
    );

    CREATE TABLE IF NOT EXISTS medicines (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      batch_no TEXT NOT NULL,
      expiry_date TEXT NOT NULL,
      stock_qty INTEGER DEFAULT 0,
      min_stock INTEGER DEFAULT 15,
      mrp REAL DEFAULT 0,
      units_per_pack INTEGER DEFAULT 1,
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
      bill_items_json TEXT DEFAULT '[]',
      voided_at TEXT DEFAULT '',
      void_reason TEXT DEFAULT '',
      created_at TEXT DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (queue_id) REFERENCES queue_tokens(id) ON DELETE RESTRICT,
      FOREIGN KEY (prescription_id) REFERENCES prescriptions(id) ON DELETE RESTRICT,
      FOREIGN KEY (patient_id) REFERENCES patients(id) ON DELETE RESTRICT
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

    CREATE TABLE IF NOT EXISTS rx_templates (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      diagnosis TEXT DEFAULT '',
      medicines_json TEXT DEFAULT '[]',
      advice TEXT DEFAULT '',
      followup_days INTEGER DEFAULT 0,
      created_at TEXT DEFAULT CURRENT_TIMESTAMP
    );
  `);
}

function dbQueryAll(db, sql, params = []) {
  const stmt = db.prepare(sql);
  stmt.bind(params);
  const rows = [];
  while (stmt.step()) {
    rows.push(stmt.getAsObject());
  }
  stmt.free();
  return rows;
}

function dbQueryOne(db, sql, params = []) {
  const rows = dbQueryAll(db, sql, params);
  return rows.length > 0 ? rows[0] : null;
}

function addColumnIfMissing(db, tableName, colName, colDef) {
  const cols = dbQueryAll(db, `PRAGMA table_info(${tableName})`).map((c) => c.name);
  if (cols.length > 0 && !cols.includes(colName)) {
    db.run(`ALTER TABLE ${tableName} ADD COLUMN ${colName} ${colDef}`);
  }
}

function runClinicMigrations(db) {
  db.run('PRAGMA foreign_keys = OFF;');
  ensureBaseTables(db);

  db.run(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      version INTEGER PRIMARY KEY,
      name TEXT NOT NULL,
      applied_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS migration_warnings (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      version INTEGER NOT NULL,
      detail TEXT NOT NULL,
      created_at TEXT DEFAULT CURRENT_TIMESTAMP
    );
  `);

  const applied = new Set(
    dbQueryAll(db, 'SELECT version FROM schema_migrations').map((r) => Number(r.version))
  );

  const migrations = [
    {
      version: 1,
      name: 'security_columns_and_audit_tables',
      run: () => {
        addColumnIfMissing(db, 'clinic_config', 'doctor_reg_no', "TEXT DEFAULT ''");
        addColumnIfMissing(db, 'clinic_config', 'rx_header_extra', "TEXT DEFAULT ''");
        addColumnIfMissing(db, 'clinic_config', 'rx_footer_note', "TEXT DEFAULT ''");
        addColumnIfMissing(db, 'clinic_config', 'signature_data_url', "TEXT DEFAULT ''");
        addColumnIfMissing(db, 'clinic_config', 'installation_code', "TEXT DEFAULT ''");

        addColumnIfMissing(db, 'staff', 'pin_algo', "TEXT DEFAULT 'scrypt'");
        addColumnIfMissing(db, 'staff', 'must_change_pin', 'INTEGER DEFAULT 0');
        addColumnIfMissing(db, 'staff', 'failed_attempts', 'INTEGER DEFAULT 0');
        addColumnIfMissing(db, 'staff', 'locked_until', 'INTEGER DEFAULT 0');
        addColumnIfMissing(db, 'staff', 'updated_at', "TEXT DEFAULT ''");

        // Upgrade any plaintext PINs to scrypt v2 and flag legacy default PINs for mandatory rotation
        const staffRows = dbQueryAll(db, 'SELECT id, pin FROM staff');
        for (const row of staffRows) {
          const rawPin = String(row.pin || '');
          let currentHash = rawPin;
          let algo = rawPin.startsWith('scrypt$v2$')
            ? 'scrypt_v2'
            : rawPin.startsWith('scrypt$')
            ? 'scrypt_v1'
            : rawPin.startsWith('sha256$')
            ? 'legacy_sha256'
            : 'legacy_plain';

          if (algo === 'legacy_plain' && rawPin) {
            currentHash = hashPin(rawPin);
            algo = 'scrypt_v2';
          }
          const isDefaultPin = isLegacyDefaultHash(currentHash) ? 1 : 0;
          db.run(
            'UPDATE staff SET pin = ?, pin_algo = ?, must_change_pin = CASE WHEN must_change_pin = 1 OR ? = 1 THEN 1 ELSE 0 END WHERE id = ?',
            [currentHash, algo, isDefaultPin, row.id]
          );
        }

        db.run(`
          CREATE TABLE IF NOT EXISTS auth_sessions (
            jti TEXT PRIMARY KEY,
            staff_id INTEGER NOT NULL,
            role TEXT NOT NULL,
            device_id TEXT DEFAULT '',
            issued_at INTEGER NOT NULL,
            last_seen_at INTEGER NOT NULL,
            expires_at INTEGER NOT NULL,
            revoked_at INTEGER DEFAULT 0
          );

          CREATE TABLE IF NOT EXISTS paired_devices (
            id TEXT PRIMARY KEY,
            label TEXT DEFAULT '',
            device_type TEXT DEFAULT 'PC',
            secret_hash TEXT NOT NULL,
            pairing_code_used TEXT DEFAULT '',
            created_at TEXT DEFAULT CURRENT_TIMESTAMP,
            last_seen_at TEXT DEFAULT CURRENT_TIMESTAMP,
            revoked_at INTEGER DEFAULT 0
          );

          CREATE TABLE IF NOT EXISTS pairing_codes (
            code_hash TEXT PRIMARY KEY,
            device_type TEXT DEFAULT 'PC',
            label TEXT DEFAULT '',
            created_by INTEGER,
            expires_at INTEGER NOT NULL,
            redeemed_at INTEGER DEFAULT 0
          );

          CREATE TABLE IF NOT EXISTS pin_lockouts (
            lock_key TEXT PRIMARY KEY,
            fail_count INTEGER DEFAULT 0,
            locked_until INTEGER DEFAULT 0,
            updated_at INTEGER NOT NULL
          );

          CREATE TABLE IF NOT EXISTS security_audit_log (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            event_type TEXT NOT NULL,
            actor_staff_id INTEGER,
            actor_role TEXT DEFAULT '',
            client_ip TEXT DEFAULT '',
            detail_json TEXT DEFAULT '{}',
            created_at TEXT DEFAULT CURRENT_TIMESTAMP
          );
        `);
      },
    },
    {
      version: 2,
      name: 'clinical_and_billing_integrity_columns',
      run: () => {
        addColumnIfMissing(db, 'medicines', 'units_per_pack', 'INTEGER DEFAULT 1');
        addColumnIfMissing(db, 'prescriptions', 'rx_note', "TEXT DEFAULT ''");
        addColumnIfMissing(db, 'prescriptions', 'is_locked', 'INTEGER DEFAULT 0');
        addColumnIfMissing(db, 'prescriptions', 'updated_at', "TEXT DEFAULT ''");
        addColumnIfMissing(db, 'bills', 'bill_items_json', "TEXT DEFAULT '[]'");
        addColumnIfMissing(db, 'bills', 'voided_at', "TEXT DEFAULT ''");
        addColumnIfMissing(db, 'bills', 'void_reason', "TEXT DEFAULT ''");

        // Lock prescriptions that already have a bill
        db.run(`
          UPDATE prescriptions
          SET is_locked = 1
          WHERE queue_id IN (
            SELECT queue_id FROM bills WHERE queue_id IS NOT NULL AND (voided_at IS NULL OR voided_at = '')
          )
        `);
      },
    },
    {
      version: 3,
      name: 'unique_active_bill_per_queue',
      run: () => {
        const dupGroups = dbQueryAll(
          db,
          `SELECT queue_id, MIN(id) AS keep_id, COUNT(*) AS cnt
           FROM bills
           WHERE queue_id IS NOT NULL AND (voided_at IS NULL OR voided_at = '')
           GROUP BY queue_id
           HAVING COUNT(*) > 1`
        );
        for (const grp of dupGroups) {
          db.run(
            `UPDATE bills
             SET voided_at = ?, void_reason = 'LEGACY_DUPLICATE_PRESERVED_ON_MIGRATION'
             WHERE queue_id = ? AND id != ? AND (voided_at IS NULL OR voided_at = '')`,
            [new Date().toISOString(), grp.queue_id, grp.keep_id]
          );
          db.run(
            `INSERT INTO migration_warnings (version, detail) VALUES (3, ?)`,
            [`Detected ${grp.cnt} legacy duplicate bills for queue_id=${grp.queue_id}; kept bill id=${grp.keep_id} and marked duplicates voided without deleting records.`]
          );
        }
        db.run(`
          CREATE UNIQUE INDEX IF NOT EXISTS idx_bills_unique_active_queue
          ON bills(queue_id)
          WHERE queue_id IS NOT NULL AND (voided_at IS NULL OR voided_at = '')
        `);
      },
    },
    {
      version: 4,
      name: 'enforce_foreign_keys_on_clinical_tables',
      run: () => {
        const rxTableSql = dbQueryOne(db, "SELECT sql FROM sqlite_master WHERE type='table' AND name='prescriptions'")?.sql || '';
        const billsTableSql = dbQueryOne(db, "SELECT sql FROM sqlite_master WHERE type='table' AND name='bills'")?.sql || '';

        if (!rxTableSql.includes('REFERENCES queue_tokens')) {
          addColumnIfMissing(db, 'prescriptions', 'bp', "TEXT DEFAULT ''");
          addColumnIfMissing(db, 'prescriptions', 'pulse', "TEXT DEFAULT ''");
          addColumnIfMissing(db, 'prescriptions', 'temp', "TEXT DEFAULT ''");
          addColumnIfMissing(db, 'prescriptions', 'weight', "TEXT DEFAULT ''");
          addColumnIfMissing(db, 'prescriptions', 'spo2', "TEXT DEFAULT ''");
          addColumnIfMissing(db, 'prescriptions', 'advice', "TEXT DEFAULT ''");
          addColumnIfMissing(db, 'prescriptions', 'followup_days', 'INTEGER DEFAULT 0');
          addColumnIfMissing(db, 'prescriptions', 'followup_date', "TEXT DEFAULT ''");
          addColumnIfMissing(db, 'prescriptions', 'followup_reminded', 'INTEGER DEFAULT 0');
          addColumnIfMissing(db, 'prescriptions', 'created_at', "TEXT DEFAULT ''");

          // Nullify dangling queue_id references if any exist in legacy data, logging warning instead of deleting
          const orphanRx = dbQueryAll(
            db,
            `SELECT id, queue_id FROM prescriptions WHERE queue_id IS NOT NULL AND queue_id NOT IN (SELECT id FROM queue_tokens)`
          );
          for (const orx of orphanRx) {
            db.run('UPDATE prescriptions SET queue_id = NULL WHERE id = ?', [orx.id]);
            db.run('INSERT INTO migration_warnings (version, detail) VALUES (4, ?)', [
              `Cleared orphan queue_id=${orx.queue_id} on prescription id=${orx.id} while keeping medical record.`,
            ]);
          }

          db.run(`
            CREATE TABLE prescriptions_new (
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
              is_locked INTEGER DEFAULT 0,
              updated_at TEXT DEFAULT '',
              created_at TEXT DEFAULT CURRENT_TIMESTAMP,
              FOREIGN KEY (queue_id) REFERENCES queue_tokens(id) ON DELETE SET NULL,
              FOREIGN KEY (patient_id) REFERENCES patients(id) ON DELETE RESTRICT
            );
            INSERT INTO prescriptions_new (
              id, queue_id, patient_id, visit_date, bp, pulse, temp, weight, spo2,
              diagnosis, medicines_json, advice, rx_note, followup_days, followup_date,
              followup_reminded, medicine_charges, is_locked, updated_at, created_at
            )
            SELECT
              id, queue_id, patient_id, visit_date, bp, pulse, temp, weight, spo2,
              diagnosis, medicines_json, advice, COALESCE(rx_note, ''), followup_days, followup_date,
              followup_reminded, medicine_charges, COALESCE(is_locked, 0), COALESCE(updated_at, ''), created_at
            FROM prescriptions;
            DROP TABLE prescriptions;
            ALTER TABLE prescriptions_new RENAME TO prescriptions;
          `);
        }

        if (!billsTableSql.includes('REFERENCES queue_tokens')) {
          addColumnIfMissing(db, 'bills', 'created_at', "TEXT DEFAULT ''");
          const orphanBillQueue = dbQueryAll(
            db,
            `SELECT id, queue_id FROM bills WHERE queue_id IS NOT NULL AND queue_id NOT IN (SELECT id FROM queue_tokens)`
          );
          for (const ob of orphanBillQueue) {
            db.run('UPDATE bills SET queue_id = NULL WHERE id = ?', [ob.id]);
            db.run('INSERT INTO migration_warnings (version, detail) VALUES (4, ?)', [
              `Cleared orphan queue_id=${ob.queue_id} on bill id=${ob.id} while keeping financial record.`,
            ]);
          }
          const orphanBillRx = dbQueryAll(
            db,
            `SELECT id, prescription_id FROM bills WHERE prescription_id IS NOT NULL AND prescription_id NOT IN (SELECT id FROM prescriptions)`
          );
          for (const ob of orphanBillRx) {
            db.run('UPDATE bills SET prescription_id = NULL WHERE id = ?', [ob.id]);
            db.run('INSERT INTO migration_warnings (version, detail) VALUES (4, ?)', [
              `Cleared orphan prescription_id=${ob.prescription_id} on bill id=${ob.id} while keeping financial record.`,
            ]);
          }

          db.run(`
            CREATE TABLE bills_new (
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
              bill_items_json TEXT DEFAULT '[]',
              voided_at TEXT DEFAULT '',
              void_reason TEXT DEFAULT '',
              created_at TEXT DEFAULT CURRENT_TIMESTAMP,
              FOREIGN KEY (queue_id) REFERENCES queue_tokens(id) ON DELETE RESTRICT,
              FOREIGN KEY (prescription_id) REFERENCES prescriptions(id) ON DELETE RESTRICT,
              FOREIGN KEY (patient_id) REFERENCES patients(id) ON DELETE RESTRICT
            );
            INSERT INTO bills_new (
              id, queue_id, prescription_id, patient_id, bill_date, consult_fee,
              medicine_charges, discount, total_amount, payment_mode, bill_items_json,
              voided_at, void_reason, created_at
            )
            SELECT
              id, queue_id, prescription_id, patient_id, bill_date, consult_fee,
              medicine_charges, discount, total_amount, payment_mode, COALESCE(bill_items_json, '[]'),
              COALESCE(voided_at, ''), COALESCE(void_reason, ''), created_at
            FROM bills;
            DROP TABLE bills;
            ALTER TABLE bills_new RENAME TO bills;
            CREATE UNIQUE INDEX IF NOT EXISTS idx_bills_unique_active_queue
            ON bills(queue_id)
            WHERE queue_id IS NOT NULL AND (voided_at IS NULL OR voided_at = '');
          `);
        }
      },
    },
    {
      version: 5,
      name: 'public_queue_mirrors_table',
      run: () => {
        db.run(`
          CREATE TABLE IF NOT EXISTS public_queue_mirrors (
            mirror_id TEXT PRIMARY KEY,
            secret_hash TEXT NOT NULL,
            payload_json TEXT NOT NULL,
            updated_at INTEGER NOT NULL
          );
        `);
      },
    },
  ];

  for (const mig of migrations) {
    if (applied.has(mig.version)) continue;
    db.run('BEGIN IMMEDIATE;');
    try {
      mig.run();
      db.run('INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?)', [
        mig.version,
        mig.name,
        new Date().toISOString(),
      ]);
      db.run('COMMIT;');
    } catch (err) {
      try {
        db.run('ROLLBACK;');
      } catch {
        // ignore rollback error
      }
      throw err;
    }
  }

  db.run('PRAGMA foreign_keys = ON;');
  if (!checkSqliteIntegrity(db)) {
    throw new Error('POST_MIGRATION_INTEGRITY_FAILED');
  }
}

// ============================================================================
// Persistent Lockout & Security Audit Log Helpers
// ============================================================================

function recordSecurityAudit(execSql, eventType, { actorStaffId = null, actorRole = '', clientIp = '', detail = {} } = {}) {
  try {
    execSql(
      `INSERT INTO security_audit_log (event_type, actor_staff_id, actor_role, client_ip, detail_json)
       VALUES (?, ?, ?, ?, ?)`,
      [
        String(eventType || 'EVENT').slice(0, 80),
        actorStaffId ? Number(actorStaffId) : null,
        String(actorRole || '').slice(0, 30),
        String(clientIp || '').slice(0, 80),
        JSON.stringify(detail || {}).slice(0, 1000),
      ]
    );
  } catch {
    // ignore if log table not yet ready
  }
}

function checkPinLockout(queryOne, keys = []) {
  const now = Date.now();
  let maxRetry = 0;
  for (const key of keys) {
    if (!key) continue;
    try {
      const row = queryOne('SELECT locked_until FROM pin_lockouts WHERE lock_key = ?', [key]);
      if (row && Number(row.locked_until) > now) {
        const sec = Math.max(1, Math.ceil((Number(row.locked_until) - now) / 1000));
        if (sec > maxRetry) maxRetry = sec;
      }
    } catch {
      // ignore if table missing
    }
  }
  return maxRetry;
}

function recordPinFailure(queryOne, execSql, keys = []) {
  const now = Date.now();
  let maxLockSec = 0;
  for (const key of keys) {
    if (!key) continue;
    try {
      const prev = queryOne('SELECT fail_count, locked_until, updated_at FROM pin_lockouts WHERE lock_key = ?', [key]);
      const stale = !prev || now - Number(prev.updated_at || 0) > 30 * 60 * 1000;
      const failCount = (stale ? 0 : Number(prev.fail_count || 0)) + 1;
      let lockMs = 0;
      if (failCount >= 10) lockMs = 15 * 60 * 1000;
      else if (failCount >= 7) lockMs = 5 * 60 * 1000;
      else if (failCount >= 5) lockMs = 60 * 1000;
      const lockedUntil = lockMs > 0 ? now + lockMs : 0;
      execSql(
        `INSERT INTO pin_lockouts (lock_key, fail_count, locked_until, updated_at)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(lock_key) DO UPDATE SET fail_count = excluded.fail_count, locked_until = excluded.locked_until, updated_at = excluded.updated_at`,
        [key, failCount, lockedUntil, now]
      );
      if (lockMs > 0) {
        maxLockSec = Math.max(maxLockSec, Math.ceil(lockMs / 1000));
      }
    } catch {
      // ignore
    }
  }
  return maxLockSec;
}

function clearPinLockout(execSql, keys = []) {
  for (const key of keys) {
    if (!key) continue;
    try {
      execSql('DELETE FROM pin_lockouts WHERE lock_key = ?', [key]);
    } catch {
      // ignore
    }
  }
}

// ============================================================================
// Transactional DB Adapter Factory (Atomic Save Only Once Per Mutation/Tx)
// ============================================================================

function createDatabaseAdapter({ getDb, setDb, dbPath, getDbPath, getDek, backupDir, getBackupDir }) {
  let txDepth = 0;

  function resolveDbPath() {
    return typeof getDbPath === 'function' ? getDbPath() : dbPath;
  }

  function resolveBackupDir() {
    return typeof getBackupDir === 'function' ? getBackupDir() : backupDir;
  }

  function persist() {
    const db = getDb();
    const targetPath = resolveDbPath();
    if (!db || !targetPath) return;
    const sqliteBytes = Buffer.from(db.export());
    const dek = typeof getDek === 'function' ? getDek() : null;
    const outBytes = dek ? encryptDbBuffer(sqliteBytes, dek) : sqliteBytes;
    atomicWriteFileSync(targetPath, outBytes);
  }

  function queryAll(sql, params = []) {
    const db = getDb();
    return dbQueryAll(db, sql, params);
  }

  function queryOne(sql, params = []) {
    const db = getDb();
    return dbQueryOne(db, sql, params);
  }

  function execSql(sql, params = []) {
    const db = getDb();
    db.run(sql, params);
    if (txDepth === 0) {
      persist();
    }
  }

  function runInTransaction(fn) {
    const db = getDb();
    const isOuter = txDepth === 0;
    if (isOuter) {
      db.run('BEGIN IMMEDIATE;');
    } else {
      db.run(`SAVEPOINT sp_${txDepth};`);
    }
    txDepth += 1;
    try {
      const result = fn();
      txDepth -= 1;
      if (isOuter) {
        db.run('COMMIT;');
        persist();
      } else {
        db.run(`RELEASE SAVEPOINT sp_${txDepth};`);
      }
      return result;
    } catch (err) {
      txDepth -= 1;
      try {
        if (isOuter) {
          db.run('ROLLBACK;');
        } else {
          db.run(`ROLLBACK TO SAVEPOINT sp_${txDepth};`);
        }
      } catch {
        // ignore rollback error
      }
      throw err;
    }
  }

  function exportEncryptedBackupBytes(passphrase = '') {
    const db = getDb();
    const sqliteBytes = Buffer.from(db.export());
    const dek = typeof getDek === 'function' ? getDek() : null;
    if (!dek) return sqliteBytes;
    return createEncryptedBackupBuffer(sqliteBytes, dek, passphrase);
  }

  function restoreFromBuffer(SQL, rawBuf, passphrase = '') {
    const dek = typeof getDek === 'function' ? getDek() : null;
    const decoded = decodeBackupBuffer(rawBuf, dek, passphrase);
    const candidate = new SQL.Database(new Uint8Array(decoded.sqliteBytes));
    try {
      if (!hasRequiredSqliteTables(candidate) || !checkSqliteIntegrity(candidate)) {
        candidate.close();
        throw new Error('INVALID_DB');
      }
    } catch (err) {
      try {
        candidate.close();
      } catch {
        // ignore
      }
      throw err;
    }

    // Save pre-restore rollback snapshot on disk before swapping live DB
    const prevDb = getDb();
    const bDir = resolveBackupDir();
    let rollbackPath = '';
    if (prevDb && bDir) {
      fs.mkdirSync(bDir, { recursive: true });
      const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
      rollbackPath = path.join(bDir, `pre-restore-${stamp}.clinicbak`);
      const snapBytes = exportEncryptedBackupBytes();
      atomicWriteFileSync(rollbackPath, snapBytes);
    }

    try {
      runClinicMigrations(candidate);
      setDb(candidate);
      persist();
      if (prevDb) {
        try {
          prevDb.close();
        } catch {
          // ignore
        }
      }
      if (bDir) {
        pruneBackups(bDir);
      }
      return { ok: true, format: decoded.format, rollbackPath };
    } catch (err) {
      try {
        candidate.close();
      } catch {
        // ignore
      }
      if (prevDb) {
        setDb(prevDb);
      }
      throw err;
    }
  }

  return {
    persist,
    queryAll,
    queryOne,
    execSql,
    runInTransaction,
    exportEncryptedBackupBytes,
    restoreFromBuffer,
  };
}

// ============================================================================
// Demo Data Seeding Helper (Strictly for Demo Mode Only)
// ============================================================================

function seedDemoDatabase(db, execSql) {
  db.run(`
    INSERT OR IGNORE INTO clinic_config (
      id, clinic_name_en, clinic_name_mr, doctor_name_en, doctor_name_mr,
      doctor_reg_no, rx_header_extra, rx_footer_note, phone, address,
      consult_fee, avg_consult_mins, logo_data_url, signature_data_url,
      installation_code, is_setup_complete
    ) VALUES (
      1,
      'Sahyadri Health Clinic (Demo)',
      'सह्याद्री हेल्थ क्लिनिक (डेमो)',
      'Dr. Rohan Kulkarni (MBBS, MD)',
      'डॉ. रोहन कुलकर्णी',
      'MMC-2026-DEMO',
      'OPD: Mon–Sat 10 AM – 2 PM & 5 PM – 8 PM',
      'Demo clinic sample prescription note.',
      '9822011223',
      'Station Road, Pune 411001',
      300,
      10,
      '',
      '',
      'DEMOCLINIC202601',
      1
    )
  `);

  const staffCount = dbQueryOne(db, 'SELECT COUNT(*) AS cnt FROM staff');
  if (!staffCount || staffCount.cnt === 0) {
    // Demo mode accounts use distinct non-production demo codes clearly labeled in Demo UI
    db.run(`INSERT INTO staff (name, role, pin, pin_algo, must_change_pin) VALUES ('Demo Owner', 'OWNER', ?, 'scrypt_v2', 0)`, [hashPin('810101')]);
    db.run(`INSERT INTO staff (name, role, pin, pin_algo, must_change_pin) VALUES ('Dr. Rohan Kulkarni', 'DOCTOR', ?, 'scrypt_v2', 0)`, [hashPin('820202')]);
    db.run(`INSERT INTO staff (name, role, pin, pin_algo, must_change_pin) VALUES ('Demo Reception', 'RECEPTION', ?, 'scrypt_v2', 0)`, [hashPin('830303')]);
    db.run(`INSERT INTO staff (name, role, pin, pin_algo, must_change_pin) VALUES ('Demo Pharmacy', 'PHARMACY', ?, 'scrypt_v2', 0)`, [hashPin('840404')]);
  }

  const medCount = dbQueryOne(db, 'SELECT COUNT(*) AS cnt FROM medicines');
  if (!medCount || medCount.cnt === 0) {
    const meds = [
      ['Paracetamol 650mg', 'PCM-204', '2027-08-15', 140, 25, 4, 1, 'Cipla Medicos'],
      ['Azithromycin 500mg', 'AZM-112', '2027-05-20', 48, 20, 24, 1, 'Sun Pharma'],
      ['Amoxicillin + Clav 625', 'AMC-884', '2026-12-18', 11, 15, 20, 1, 'Alkem Dist'],
      ['Pantoprazole 40mg', 'PAN-509', '2027-10-01', 90, 20, 9, 1, 'Torrent Pharma'],
      ['Cetirizine 10mg', 'CTZ-301', '2027-03-10', 120, 20, 3, 1, 'Mankind'],
      ['ORS Electrolyte Sachet', 'ORS-019', '2026-11-10', 8, 15, 22, 1, 'FDC Limited'],
    ];
    for (const m of meds) {
      db.run(
        `INSERT INTO medicines (name, batch_no, expiry_date, stock_qty, min_stock, mrp, units_per_pack, supplier)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        m
      );
    }
  }

  const patientCount = dbQueryOne(db, 'SELECT COUNT(*) AS cnt FROM patients');
  if (!patientCount || patientCount.cnt === 0) {
    const today = getTodayIsoDate();
    const yestDate = new Date();
    yestDate.setDate(yestDate.getDate() - 1);
    const yesterday = getTodayIsoDate(yestDate);

    const followDate = new Date();
    followDate.setDate(followDate.getDate() + 3);
    const followupIso = getTodayIsoDate(followDate);

    db.run(`INSERT INTO patients (mobile, full_name, age, gender, allergies) VALUES ('9876543210', 'Sample Patient A (Demo)', 34, 'Female', 'Penicillin')`);
    db.run(`INSERT INTO patients (mobile, full_name, age, gender, allergies) VALUES ('9823456789', 'Sample Patient B (Demo)', 52, 'Male', '')`);
    db.run(`INSERT INTO patients (mobile, full_name, age, gender, allergies) VALUES ('9765432109', 'Sample Patient C (Demo)', 28, 'Female', 'Sulfa drugs')`);

    db.run(`INSERT INTO queue_tokens (patient_id, token_number, visit_date, complaint, status) VALUES (1, 1, ?, 'Seasonal cold & fever', 'BILLED')`, [yesterday]);
    db.run(
      `INSERT INTO prescriptions (queue_id, patient_id, visit_date, bp, pulse, temp, weight, spo2, diagnosis, medicines_json, advice, followup_days, followup_date, medicine_charges, is_locked)
       VALUES (1, 1, ?, '118/76', '82', '100.2', '58', '99', 'Acute Upper Respiratory Infection', ?, 'Warm water gargles and 2 days rest.', 4, ?, 69, 1)`,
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
       VALUES (1, 1, 1, ?, 300, 69, 0, 369, 'UPI / Card')`,
      [yesterday]
    );

    db.run(`INSERT INTO queue_tokens (patient_id, token_number, visit_date, complaint, status) VALUES (2, 1, ?, 'Routine BP checkup', 'COMPLETED')`, [today]);
    db.run(
      `INSERT INTO prescriptions (queue_id, patient_id, visit_date, bp, pulse, temp, weight, spo2, diagnosis, medicines_json, advice, followup_days, followup_date, medicine_charges, is_locked)
       VALUES (2, 2, ?, '126/84', '86', '99.6', '72', '98', 'Viral Pharyngitis', ?, 'Avoid cold drinks.', 5, ?, 112, 0)`,
      [
        today,
        JSON.stringify([
          { medicine_name: 'Paracetamol 650mg', dosage: '1-0-1', timing: 'after_food', duration_days: 5, qty: 10 },
          { medicine_name: 'Azithromycin 500mg', dosage: '1-0-0', timing: 'after_food', duration_days: 3, qty: 3 },
        ]),
        followupIso,
      ]
    );
    db.run(`INSERT INTO queue_tokens (patient_id, token_number, visit_date, complaint, status) VALUES (1, 2, ?, 'Follow-up cough review', 'SERVING')`, [today]);
    db.run(`INSERT INTO queue_tokens (patient_id, token_number, visit_date, complaint, status) VALUES (3, 3, ?, 'Migraine headache', 'WAITING')`, [today]);
  }
  if (typeof execSql === 'function') {
    execSql('SELECT 1');
  }
}

module.exports = {
  ENCRYPTED_BAK_MAGIC,
  ENCRYPTED_DB_MAGIC,
  KNOWN_LEGACY_DEFAULT_PINS,
  REQUIRED_SQLITE_TABLES,
  atomicWriteFileSync,
  checkPinLockout,
  checkSqliteIntegrity,
  clearPinLockout,
  createDatabaseAdapter,
  createEncryptedBackupBuffer,
  decodeBackupBuffer,
  decryptDbBuffer,
  encryptDbBuffer,
  ensureBaseTables,
  getTodayIsoDate,
  hashPin,
  hasRequiredSqliteTables,
  isEncryptedBackupBuffer,
  isEncryptedDbBuffer,
  isLegacyDefaultHash,
  isPlainSqliteBuffer,
  isTrivialPin,
  isValidIsoDate,
  loadOrCreateKeystore,
  logSecurityEvent,
  pruneBackups,
  recordPinFailure,
  recordSecurityAudit,
  runClinicMigrations,
  seedDemoDatabase,
  validateLoginPinFormat,
  validateNewPin,
  verifyPin,
};
