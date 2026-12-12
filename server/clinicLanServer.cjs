const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const express = require('express');
const { WebSocketServer } = require('ws');
const {
  atomicWriteFileSync,
  checkPinLockout,
  clearPinLockout,
  getTodayIsoDate,
  hashPin,
  hasRequiredSqliteTables,
  isLegacyDefaultHash,
  isValidIsoDate,
  logSecurityEvent,
  recordPinFailure,
  recordSecurityAudit,
  runClinicMigrations,
  validateLoginPinFormat,
  validateNewPin,
  verifyPin,
} = require('./clinicSecurityDb.cjs');
const {
  BusinessRuleError,
  createBillTx,
  registerTokenTx,
  saveConsultationTx,
  voidBillTx,
} = require('./clinicBusinessLogic.cjs');

const SESSION_IDLE_MS = Math.max(15, Number(process.env.SESSION_IDLE_MINS) || 120) * 60 * 1000;
const SESSION_TTL_HOURS = Math.max(1, Math.min(24, Number(process.env.SESSION_TTL_HOURS) || 8));
const TOKEN_TTL_MS = SESSION_TTL_HOURS * 60 * 60 * 1000;
const TV_TOKEN_TTL_MS = 12 * 60 * 60 * 1000;

const SAFE_LOGO_DATA_URL_RE = /^data:image\/(png|jpeg|webp);base64,[A-Za-z0-9+/=]+$/;
const MAX_LOGO_DATA_URL_LENGTH = 1_500_000;
const MAX_RESTORE_BYTES = 15 * 1024 * 1024;
const INSTALL_CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

function isValidLogoDataUrl(value) {
  if (value === null || value === undefined || value === '') return true;
  if (typeof value !== 'string') return false;
  const trimmed = value.trim();
  if (!trimmed) return true;
  if (trimmed.length > MAX_LOGO_DATA_URL_LENGTH) return false;
  return SAFE_LOGO_DATA_URL_RE.test(trimmed);
}

function sanitizeLogoDataUrl(value) {
  if (typeof value !== 'string') return '';
  const trimmed = value.trim();
  return isValidLogoDataUrl(trimmed) ? trimmed : '';
}

function normalizeInstallationCode(value) {
  return String(value || '')
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, '');
}

function isValidInstallationCode(value) {
  return /^[A-Z0-9]{16}$/.test(normalizeInstallationCode(value));
}

function generateInstallationCode() {
  const bytes = crypto.randomBytes(16);
  let out = '';
  for (let i = 0; i < 16; i += 1) {
    out += INSTALL_CODE_ALPHABET[bytes[i] % INSTALL_CODE_ALPHABET.length];
  }
  return out;
}

function ensureInstallationCode(queryAll, queryOne, execSql, preferredCode = '') {
  const cols = queryAll('PRAGMA table_info(clinic_config)').map((c) => c.name);
  if (cols.length > 0 && !cols.includes('installation_code')) {
    execSql("ALTER TABLE clinic_config ADD COLUMN installation_code TEXT DEFAULT ''");
  }
  const cfg = queryOne('SELECT id, installation_code FROM clinic_config WHERE id = 1');
  if (!cfg) return '';
  if (isValidInstallationCode(cfg.installation_code)) {
    return normalizeInstallationCode(cfg.installation_code);
  }
  const candidate = isValidInstallationCode(preferredCode)
    ? normalizeInstallationCode(preferredCode)
    : generateInstallationCode();
  execSql('UPDATE clinic_config SET installation_code = ? WHERE id = 1', [candidate]);
  return candidate;
}

function ensureRxHeaderColumns(queryAll, execSql) {
  const cols = queryAll('PRAGMA table_info(clinic_config)').map((c) => c.name);
  if (cols.length > 0) {
    if (!cols.includes('doctor_reg_no')) execSql("ALTER TABLE clinic_config ADD COLUMN doctor_reg_no TEXT DEFAULT ''");
    if (!cols.includes('rx_header_extra')) execSql("ALTER TABLE clinic_config ADD COLUMN rx_header_extra TEXT DEFAULT ''");
    if (!cols.includes('signature_data_url')) execSql("ALTER TABLE clinic_config ADD COLUMN signature_data_url TEXT DEFAULT ''");
    if (!cols.includes('rx_footer_note')) execSql("ALTER TABLE clinic_config ADD COLUMN rx_footer_note TEXT DEFAULT ''");
  }
  const rxCols = queryAll('PRAGMA table_info(prescriptions)').map((c) => c.name);
  if (rxCols.length > 0 && !rxCols.includes('rx_note')) {
    execSql("ALTER TABLE prescriptions ADD COLUMN rx_note TEXT DEFAULT ''");
  }
}

function applyOwnerPinReset(queryAll, queryOne, execSql, newPin) {
  const pinCheck = validateNewPin(newPin);
  if (!pinCheck.ok) {
    return { ok: false, error: pinCheck.error || 'INVALID_PIN_FORMAT' };
  }
  const cleanPin = pinCheck.pin;
  const nonOwners = queryAll("SELECT id, name, role, pin FROM staff WHERE role != 'OWNER'");
  if (nonOwners.some((row) => verifyPin(cleanPin, row.pin))) {
    return { ok: false, error: 'DUPLICATE_PIN' };
  }
  const hashed = hashPin(cleanPin);
  const owner = queryOne("SELECT id, name, role FROM staff WHERE role = 'OWNER' ORDER BY id ASC LIMIT 1");
  const nowIso = new Date().toISOString();
  if (owner) {
    execSql(
      "UPDATE staff SET pin = ?, pin_algo = 'scrypt_v2', must_change_pin = 0, failed_attempts = 0, locked_until = 0, updated_at = ? WHERE id = ?",
      [hashed, nowIso, owner.id]
    );
    clearPinLockout(execSql, ['global', 'ipc']);
    execSql('DELETE FROM pin_lockouts');
    recordSecurityAudit(execSql, 'OWNER_PIN_RESET', {
      actorStaffId: owner.id,
      actorRole: 'ADMIN_RECOVERY',
      clientIp: 'local',
      detail: { action: 'updated' },
    });
    return { ok: true, action: 'updated', ownerId: owner.id, ownerName: owner.name };
  }
  execSql(
    "INSERT INTO staff (name, role, pin, pin_algo, must_change_pin, updated_at) VALUES ('Clinic Owner', 'OWNER', ?, 'scrypt_v2', 0, ?)",
    [hashed, nowIso]
  );
  const inserted = queryOne("SELECT id, name, role FROM staff WHERE role = 'OWNER' ORDER BY id DESC LIMIT 1");
  clearPinLockout(execSql, ['global', 'ipc']);
  execSql('DELETE FROM pin_lockouts');
  recordSecurityAudit(execSql, 'OWNER_PIN_RESET', {
    actorStaffId: inserted ? inserted.id : null,
    actorRole: 'ADMIN_RECOVERY',
    clientIp: 'local',
    detail: { action: 'inserted' },
  });
  return {
    ok: true,
    action: 'inserted',
    ownerId: inserted ? inserted.id : null,
    ownerName: inserted ? inserted.name : 'Clinic Owner',
  };
}

function recoverOwnerPinWithCode({
  queryAll,
  queryOne,
  execSql,
  installationCode,
  newPin,
  clientIp = 'local',
  createPreResetBackup = null,
}) {
  const normalizedInput = normalizeInstallationCode(installationCode);
  if (!isValidInstallationCode(normalizedInput)) {
    return { ok: false, status: 400, error: 'INVALID_INSTALLATION_CODE' };
  }

  const cfg = queryOne('SELECT installation_code FROM clinic_config WHERE id = 1');
  const storedCode = normalizeInstallationCode(cfg?.installation_code);
  const inputBuf = Buffer.from(normalizedInput, 'utf8');
  const storedBuf = Buffer.from(storedCode, 'utf8');
  const codeMatches =
    isValidInstallationCode(storedCode) &&
    inputBuf.length === storedBuf.length &&
    crypto.timingSafeEqual(inputBuf, storedBuf);

  if (!codeMatches) {
    return { ok: false, status: 401, error: 'INVALID_INSTALLATION_CODE' };
  }

  const pinCheck = validateNewPin(newPin);
  if (!pinCheck.ok) {
    return { ok: false, status: 400, error: pinCheck.error || 'PIN_TOO_WEAK' };
  }

  const nonOwners = queryAll("SELECT id, pin FROM staff WHERE role != 'OWNER'");
  if (nonOwners.some((row) => verifyPin(pinCheck.pin, row.pin))) {
    return { ok: false, status: 409, error: 'DUPLICATE_PIN' };
  }

  if (typeof createPreResetBackup === 'function') {
    try {
      createPreResetBackup();
    } catch {
      // ignore non-fatal pre-reset backup failure
    }
  }

  const resetRes = applyOwnerPinReset(queryAll, queryOne, execSql, pinCheck.pin);
  if (!resetRes.ok) {
    return {
      ok: false,
      status: resetRes.error === 'DUPLICATE_PIN' ? 409 : 400,
      error: resetRes.error || 'PIN_RESET_FAILED',
    };
  }

  if (resetRes.ownerId) {
    try {
      execSql('UPDATE auth_sessions SET revoked_at = ? WHERE staff_id = ? AND revoked_at = 0', [
        Date.now(),
        resetRes.ownerId,
      ]);
    } catch {
      // ignore if auth_sessions table does not exist in legacy test adapters
    }
  }

  recordSecurityAudit(execSql, 'OWNER_PIN_RECOVERED_WITH_CODE', {
    actorStaffId: resetRes.ownerId || null,
    actorRole: 'OWNER',
    clientIp,
    detail: { action: resetRes.action },
  });

  return {
    ok: true,
    status: 200,
    ownerId: resetRes.ownerId,
    ownerName: resetRes.ownerName,
  };
}

function escapeCsvCell(value) {
  const isNum = typeof value === 'number';
  let str = value === null || value === undefined ? '' : String(value);
  if (!isNum && /^[=+\-@\t\r]/.test(str)) {
    str = `'${str}`;
  }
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

function migrateStaffPins(queryAll, execSql) {
  const rows = queryAll('SELECT id, pin, must_change_pin FROM staff');
  for (const row of rows) {
    const rawPin = String(row.pin || '');
    const isLegacyPlain = rawPin && !rawPin.startsWith('scrypt$');
    const isDefault = isLegacyDefaultHash(rawPin);
    if (isLegacyPlain || (isDefault && Number(row.must_change_pin) !== 1)) {
      const nextHash = isLegacyPlain ? hashPin(rawPin) : rawPin;
      const nextAlgo = nextHash.startsWith('scrypt$v2$') ? 'scrypt_v2' : 'scrypt_v1';
      execSql(
        'UPDATE staff SET pin = ?, pin_algo = ?, must_change_pin = CASE WHEN must_change_pin = 1 OR ? = 1 THEN 1 ELSE 0 END WHERE id = ?',
        [nextHash, nextAlgo, isDefault ? 1 : 0, row.id]
      );
    }
  }
}

function buildCspHeader(isProd) {
  const scriptSrc = isProd
    ? "script-src 'self' 'wasm-unsafe-eval'"
    : "script-src 'self' 'unsafe-inline' 'wasm-unsafe-eval'";
  return [
    "default-src 'self'",
    scriptSrc,
    "style-src 'self' 'unsafe-inline'",
    "font-src 'self' data:",
    "img-src 'self' data: blob:",
    "connect-src 'self' ws: wss:",
    "object-src 'none'",
    "base-uri 'self'",
    "form-action 'self'",
    "frame-ancestors 'self' https://aistudio.google.com https://*.ai.studio https://*.google.com",
  ].join('; ');
}

function securityHeadersMiddleware(options = {}) {
  const isProd = options.isProduction ?? process.env.NODE_ENV === 'production';
  const csp = buildCspHeader(isProd);
  return (req, res, next) => {
    res.setHeader('Content-Security-Policy', csp);
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
    res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=(), payment=(), usb=()');
    res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
    if (req.secure) {
      res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
    }
    next();
  };
}

function getClientIp(req) {
  return String(req?.socket?.remoteAddress || req?.ip || 'unknown').trim();
}

function isLoopbackIp(rawIp) {
  const ip = String(rawIp || '').trim().toLowerCase();
  return (
    ip === '127.0.0.1' ||
    ip === '::1' ||
    ip === '::ffff:127.0.0.1' ||
    ip === 'localhost'
  );
}

function parseConfiguredOrigins() {
  const raw = String(process.env.ALLOWED_ORIGINS || '').trim();
  if (!raw) return new Set();
  return new Set(
    raw
      .split(',')
      .map((s) => s.trim().replace(/\/+$/, ''))
      .filter(Boolean)
  );
}

function isAllowedOrigin(origin, req, isElectron) {
  if (!origin) return true;
  if (isElectron && origin === 'file://') return true;
  const cleanOrigin = String(origin).trim().replace(/\/+$/, '');
  const configured = parseConfiguredOrigins();
  if (configured.has(cleanOrigin)) return true;

  let parsedOrigin;
  try {
    parsedOrigin = new URL(cleanOrigin);
  } catch {
    return false;
  }

  const reqHost = String(req.headers?.host || '').trim();
  if (reqHost && parsedOrigin.host.toLowerCase() === reqHost.toLowerCase()) {
    return true;
  }
  const forwardedHost = String(req.headers?.['x-forwarded-host'] || '').split(',')[0].trim();
  if (forwardedHost && parsedOrigin.host.toLowerCase() === forwardedHost.toLowerCase()) {
    return true;
  }

  const kService = String(process.env.K_SERVICE || '').trim().toLowerCase();
  const originHost = parsedOrigin.hostname.toLowerCase();
  if (
    kService &&
    parsedOrigin.protocol === 'https:' &&
    originHost.endsWith('.run.app') &&
    (originHost === kService || originHost.startsWith(`${kService}-`))
  ) {
    return true;
  }

  const secFetchSite = String(req.headers?.['sec-fetch-site'] || '').trim().toLowerCase();
  if (secFetchSite === 'same-origin') {
    return true;
  }
  return false;
}

function getLanUrls(port, protocol = 'http') {
  const urls = [];
  const nets = os.networkInterfaces();
  for (const name of Object.keys(nets)) {
    for (const net of nets[name] || []) {
      const isV4 = net.family === 'IPv4' || net.family === 4;
      if (isV4 && !net.internal && net.address) {
        urls.push(`${protocol}://${net.address}:${port}`);
      }
    }
  }
  return Array.from(new Set(urls));
}

// Privacy-preserving public projection: NEVER exposes patient names, mobile, allergies, or complaints
function sanitizeQueueForPublic(queueState) {
  if (!queueState) return null;
  const stripEntry = (e) =>
    e
      ? {
          id: e.id,
          token_number: e.token_number,
          visit_date: e.visit_date,
          status: e.status,
          called_at: e.called_at || null,
        }
      : null;

  return {
    date: queueState.date,
    entries: (queueState.entries || []).map(stripEntry),
    nowServing: stripEntry(queueState.nowServing),
    waitingList: (queueState.waitingList || []).map(stripEntry),
    completedCount: queueState.completedCount || 0,
    skippedCount: queueState.skippedCount || 0,
    avgConsultMins: queueState.avgConsultMins || 10,
  };
}

function sanitizePublicConfig(cfg) {
  if (!cfg) return null;
  return {
    id: cfg.id,
    clinic_name_en: cfg.clinic_name_en,
    clinic_name_mr: cfg.clinic_name_mr,
    doctor_name_en: cfg.doctor_name_en,
    doctor_name_mr: cfg.doctor_name_mr,
    consult_fee: cfg.consult_fee,
    avg_consult_mins: cfg.avg_consult_mins,
    logo_data_url: sanitizeLogoDataUrl(cfg.logo_data_url),
    is_setup_complete: cfg.is_setup_complete,
  };
}

function sha256Hex(val) {
  return crypto.createHash('sha256').update(String(val || '')).digest('hex');
}

function normalizeRelayOrigin(rawUrl) {
  const str = String(rawUrl || '').trim();
  if (!str) return '';
  try {
    const parsed = new URL(str);
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return '';
    if (parsed.username || parsed.password) return '';
    return parsed.origin;
  } catch {
    return '';
  }
}

function createRelayPrefsManager(getDataDirFn) {
  let cached = null;
  let lastPushAt = 0;
  let lastError = '';
  let pushInFlight = false;
  let pendingSnapshot = null;

  const getPath = () => {
    const dir = typeof getDataDirFn === 'function' ? getDataDirFn() : '';
    return dir ? path.join(dir, 'clinic-relay-prefs.json') : '';
  };

  const load = () => {
    if (cached) return cached;
    const defaults = {
      enabled: false,
      relayUrl: '',
      mirrorId: crypto.randomBytes(8).toString('hex').toUpperCase(),
      mirrorSecret: crypto.randomBytes(24).toString('hex'),
    };
    try {
      const p = getPath();
      if (p && fs.existsSync(p)) {
        const parsed = JSON.parse(fs.readFileSync(p, 'utf8'));
        const next = {
          enabled: Boolean(parsed?.enabled),
          relayUrl: normalizeRelayOrigin(parsed?.relayUrl || ''),
          mirrorId: /^[A-Z0-9_-]{12,32}$/i.test(String(parsed?.mirrorId || ''))
            ? String(parsed.mirrorId).toUpperCase()
            : defaults.mirrorId,
          mirrorSecret:
            typeof parsed?.mirrorSecret === 'string' && parsed.mirrorSecret.length >= 24
              ? parsed.mirrorSecret
              : defaults.mirrorSecret,
        };
        cached = next;
        return cached;
      }
    } catch {
      // fall back to fresh defaults
    }
    cached = defaults;
    return cached;
  };

  const save = (patch = {}) => {
    const current = load();
    const next = { ...current };
    if (typeof patch.enabled === 'boolean') next.enabled = patch.enabled;
    if (patch.relayUrl !== undefined) {
      const clean = normalizeRelayOrigin(patch.relayUrl);
      if (String(patch.relayUrl || '').trim() && !clean) {
        return { ok: false, error: 'INVALID_RELAY_URL' };
      }
      next.relayUrl = clean;
    }
    if (patch.rotateMirror === true) {
      next.mirrorId = crypto.randomBytes(8).toString('hex').toUpperCase();
      next.mirrorSecret = crypto.randomBytes(24).toString('hex');
    }
    cached = next;
    try {
      const p = getPath();
      if (p) {
        fs.mkdirSync(path.dirname(p), { recursive: true });
        fs.writeFileSync(p, JSON.stringify(next, null, 2), { mode: 0o600 });
      }
    } catch {
      // ignore disk write error
    }
    return {
      ok: true,
      enabled: next.enabled,
      relayUrl: next.relayUrl,
      mirrorId: next.mirrorId,
      lastPushAt,
      lastError,
    };
  };

  const getPublicSummary = () => {
    const cur = load();
    return {
      ok: true,
      enabled: Boolean(cur.enabled),
      relayUrl: cur.relayUrl || '',
      mirrorId: cur.mirrorId,
      lastPushAt,
      lastError,
    };
  };

  const pushSnapshot = async (rawConfig, rawQueueState, { force = false } = {}) => {
    const cur = load();
    if ((!cur.enabled && !force) || !cur.relayUrl) {
      return { ok: false, error: 'RELAY_NOT_CONFIGURED' };
    }
    if (typeof fetch !== 'function') {
      lastError = 'FETCH_UNAVAILABLE';
      return { ok: false, error: 'FETCH_UNAVAILABLE' };
    }
    const sanitized = {
      mirrorId: cur.mirrorId,
      mirrorSecret: cur.mirrorSecret,
      config: sanitizePublicConfig(rawConfig || {}),
      queueState: sanitizeQueueForPublic(rawQueueState || {}),
    };
    if (pushInFlight && !force) {
      pendingSnapshot = sanitized;
      return { ok: true, queued: true };
    }
    pushInFlight = true;
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 5000);
      try {
        const res = await fetch(`${cur.relayUrl}/api/public/mirror/push`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(sanitized),
          signal: controller.signal,
        });
        const data = await res.json().catch(() => null);
        if (!res.ok || !data?.ok) {
          lastError = data?.error || `HTTP_${res.status}`;
          return { ok: false, error: lastError };
        }
        lastPushAt = Date.now();
        lastError = '';
        return { ok: true, mirrorId: cur.mirrorId, updatedAt: lastPushAt };
      } finally {
        clearTimeout(timer);
      }
    } catch (err) {
      lastError = err?.message || 'NETWORK_ERROR';
      return { ok: false, error: lastError };
    } finally {
      pushInFlight = false;
      if (pendingSnapshot) {
        const nextSnap = pendingSnapshot;
        pendingSnapshot = null;
        void pushSnapshot(nextSnap.config, nextSnap.queueState);
      }
    }
  };

  return { load, save, getPublicSummary, pushSnapshot };
}

function attachClinicSyncServer(app, httpServer, dbAdapter, options = {}) {
  const {
    queryAll,
    queryOne,
    execSql,
    runInTransaction,
    exportDbBytes,
    exportEncryptedBackupBytes,
    restoreFromBuffer,
    replaceDbBytes,
    getDataInfo,
    port = 3000,
    httpsPort = null,
    isElectron = false,
  } = dbAdapter;

  const adapter = {
    queryAll,
    queryOne,
    execSql,
    runInTransaction:
      typeof runInTransaction === 'function'
        ? runInTransaction
        : (fn) => fn(),
  };

  const sessionSecret = String(options.sessionSecret || process.env.SESSION_SECRET || crypto.randomBytes(32).toString('hex'));
  const setupClaimToken = String(options.setupClaimToken || crypto.randomBytes(12).toString('hex').slice(0, 12).toUpperCase());

  if (typeof app.disable === 'function') {
    app.disable('x-powered-by');
  }

  migrateStaffPins(queryAll, execSql);
  ensureInstallationCode(queryAll, queryOne, execSql, process.env.CLINIC_INSTALL_CODE || '');
  ensureRxHeaderColumns(queryAll, execSql);

  const apiRateBuckets = new Map();
  const lastSeenUpdateCache = new Map();

  function checkRateLimit(store, key, maxRequests, windowMs) {
    const now = Date.now();
    const existing = store.get(key);
    if (!existing || existing.resetAt <= now) {
      store.set(key, { count: 1, resetAt: now + windowMs });
      return { allowed: true, retryAfterSeconds: 0 };
    }
    if (existing.count >= maxRequests) {
      return {
        allowed: false,
        retryAfterSeconds: Math.max(1, Math.ceil((existing.resetAt - now) / 1000)),
      };
    }
    existing.count += 1;
    return { allowed: true, retryAfterSeconds: 0 };
  }

  function signTokenPayload(payloadObj) {
    const encoded = Buffer.from(JSON.stringify(payloadObj), 'utf8').toString('base64url');
    const sig = crypto.createHmac('sha256', sessionSecret).update(encoded).digest('base64url');
    return `${encoded}.${sig}`;
  }

  function verifySignedPayload(rawToken) {
    if (!rawToken || typeof rawToken !== 'string') return null;
    const parts = rawToken.split('.');
    if (parts.length !== 2) return null;
    const [encoded, sig] = parts;
    if (!encoded || !sig) return null;
    const expected = crypto.createHmac('sha256', sessionSecret).update(encoded).digest('base64url');
    const a = Buffer.from(sig);
    const b = Buffer.from(expected);
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
    try {
      return JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8'));
    } catch {
      return null;
    }
  }

  function createStaffSession(user, deviceId = '') {
    const jti = crypto.randomUUID();
    const now = Date.now();
    const exp = now + TOKEN_TTL_MS;
    execSql(
      `INSERT INTO auth_sessions (jti, staff_id, role, device_id, issued_at, last_seen_at, expires_at, revoked_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, 0)`,
      [jti, Number(user.id), String(user.role), String(deviceId || ''), now, now, exp]
    );
    return signTokenPayload({
      kind: 'staff',
      id: Number(user.id),
      name: String(user.name || ''),
      role: String(user.role || 'RECEPTION'),
      deviceId: String(deviceId || ''),
      jti,
      iat: now,
      exp,
    });
  }

  const SESSION_COOKIE_NAME = 'clinic_session';
  const TOKEN_TTL_SECONDS = Math.floor(TOKEN_TTL_MS / 1000);

  function parseCookieMap(cookieHeader) {
    const out = {};
    const raw = String(cookieHeader || '');
    if (!raw) return out;
    for (const part of raw.split(';')) {
      const idx = part.indexOf('=');
      if (idx <= 0) continue;
      const k = part.slice(0, idx).trim();
      const v = part.slice(idx + 1).trim();
      if (!k) continue;
      try {
        out[k] = decodeURIComponent(v);
      } catch {
        out[k] = v;
      }
    }
    return out;
  }

  function isSecureRequest(req) {
    if (req?.secure) return true;
    const forwardedProto = String(req?.headers?.['x-forwarded-proto'] || '').split(',')[0].trim().toLowerCase();
    return forwardedProto === 'https';
  }

  function setSessionCookie(req, res, token) {
    if (!res || typeof res.setHeader !== 'function' || !token) return;
    const baseParts = [
      `${SESSION_COOKIE_NAME}=${encodeURIComponent(token)}`,
      'Path=/api',
      'HttpOnly',
      `Max-Age=${TOKEN_TTL_SECONDS}`,
    ];
    if (isSecureRequest(req)) {
      baseParts.push('Secure', 'SameSite=None', 'Partitioned');
    } else {
      baseParts.push('SameSite=Lax');
    }
    res.setHeader('Set-Cookie', baseParts.join('; '));
  }

  function clearSessionCookie(req, res) {
    if (!res || typeof res.setHeader !== 'function') return;
    const baseParts = [
      `${SESSION_COOKIE_NAME}=`,
      'Path=/api',
      'HttpOnly',
      'Max-Age=0',
    ];
    if (isSecureRequest(req)) {
      baseParts.push('Secure', 'SameSite=None', 'Partitioned');
    } else {
      baseParts.push('SameSite=Lax');
    }
    res.setHeader('Set-Cookie', baseParts.join('; '));
  }

  function extractTokenFromRequest(req) {
    const authHeader = req?.headers?.authorization;
    if (authHeader && typeof authHeader === 'string') {
      const match = authHeader.match(/^Bearer\s+([A-Za-z0-9_-]+\.[A-Za-z0-9_-]+)$/);
      if (match) return { token: match[1], source: 'bearer' };
    }
    const cookies = parseCookieMap(req?.headers?.cookie);
    const cookieToken = cookies[SESSION_COOKIE_NAME];
    if (cookieToken && /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(cookieToken)) {
      return { token: cookieToken, source: 'cookie' };
    }
    return { token: null, source: null };
  }

  function verifySessionToken(reqOrHeader) {
    let rawToken = null;
    let source = 'bearer';
    if (typeof reqOrHeader === 'string') {
      const match = reqOrHeader.match(/^Bearer\s+([A-Za-z0-9_-]+\.[A-Za-z0-9_-]+)$/);
      rawToken = match ? match[1] : null;
    } else if (reqOrHeader && typeof reqOrHeader === 'object') {
      const extracted = extractTokenFromRequest(reqOrHeader);
      rawToken = extracted.token;
      source = extracted.source || 'bearer';
    }
    if (!rawToken) return null;
    const payload = verifySignedPayload(rawToken);
    if (!payload || payload.kind !== 'staff' || !payload.jti) return null;
    const now = Date.now();
    if (!payload.exp || payload.exp < now) return null;

    const sess = queryOne('SELECT * FROM auth_sessions WHERE jti = ?', [payload.jti]);
    if (!sess || Number(sess.revoked_at) > 0 || Number(sess.expires_at) < now) return null;
    if (now - Number(sess.last_seen_at || 0) > SESSION_IDLE_MS) {
      execSql('UPDATE auth_sessions SET revoked_at = ? WHERE jti = ?', [now, payload.jti]);
      return null;
    }

    if (sess.device_id) {
      const dev = queryOne('SELECT revoked_at FROM paired_devices WHERE id = ?', [sess.device_id]);
      if (!dev || Number(dev.revoked_at) > 0) {
        return null;
      }
    }

    const liveStaff = queryOne('SELECT id, name, role, must_change_pin FROM staff WHERE id = ?', [Number(payload.id)]);
    if (!liveStaff || liveStaff.role !== payload.role) return null;

    // Throttle disk persistence of last_seen_at to at most once every 60 seconds per session
    const prevCached = lastSeenUpdateCache.get(payload.jti) || Number(sess.last_seen_at || 0);
    if (now - prevCached > 60 * 1000) {
      lastSeenUpdateCache.set(payload.jti, now);
      try {
        execSql('UPDATE auth_sessions SET last_seen_at = ? WHERE jti = ?', [now, payload.jti]);
      } catch {
        // ignore idle touch errors
      }
    }

    return {
      id: Number(liveStaff.id),
      name: String(liveStaff.name || ''),
      role: String(liveStaff.role),
      must_change_pin: Number(liveStaff.must_change_pin) === 1,
      deviceId: sess.device_id || '',
      jti: payload.jti,
      exp: Number(sess.expires_at),
      token: rawToken,
      authSource: source,
    };
  }

  function signTvDisplayToken() {
    const now = Date.now();
    return signTokenPayload({
      kind: 'tv',
      iat: now,
      exp: now + TV_TOKEN_TTL_MS,
    });
  }

  function verifyTvDisplayToken(rawToken) {
    const payload = verifySignedPayload(rawToken);
    return Boolean(payload && payload.kind === 'tv' && Number(payload.exp) >= Date.now());
  }

  function verifyPairedDeviceCredential(headerVal) {
    const raw = String(headerVal || '').trim();
    if (!raw || !raw.includes(':')) return null;
    const sep = raw.indexOf(':');
    const deviceId = raw.slice(0, sep).trim();
    const secret = raw.slice(sep + 1).trim();
    if (!deviceId || !secret) return null;
    const row = queryOne('SELECT * FROM paired_devices WHERE id = ? AND revoked_at = 0', [deviceId]);
    if (!row) return null;
    const expectedHash = Buffer.from(String(row.secret_hash || ''), 'hex');
    const actualHash = Buffer.from(sha256Hex(secret), 'hex');
    if (expectedHash.length !== actualHash.length || !crypto.timingSafeEqual(expectedHash, actualHash)) {
      return null;
    }
    return {
      id: row.id,
      label: row.label,
      deviceType: row.device_type,
    };
  }

  function revokeSessionByJti(jti) {
    if (!jti) return;
    execSql('UPDATE auth_sessions SET revoked_at = ? WHERE jti = ?', [Date.now(), jti]);
  }

  app.use(securityHeadersMiddleware({ isProduction: options.isProduction }));

  app.use('/api', (req, res, next) => {
    const origin = req.headers.origin;
    if (origin && !isAllowedOrigin(origin, req, isElectron)) {
      logSecurityEvent('CORS_ORIGIN_BLOCKED', {
        ip: getClientIp(req),
        method: req.method,
        path: req.path,
        origin,
      });
      return res.status(403).json({ ok: false, error: 'ORIGIN_NOT_ALLOWED' });
    }
    if (origin) {
      res.setHeader('Access-Control-Allow-Origin', origin);
      res.setHeader('Access-Control-Allow-Credentials', 'true');
      res.setHeader('Vary', 'Origin');
      res.setHeader('Access-Control-Allow-Methods', 'GET, POST, DELETE, OPTIONS');
      res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, X-Requested-With, X-Clinic-Device');
      res.setHeader('Access-Control-Max-Age', '600');
    }
    if (req.method === 'OPTIONS') {
      return res.status(204).end();
    }
    if (['POST', 'PUT', 'PATCH', 'DELETE'].includes(req.method)) {
      const fetchSite = String(req.headers['sec-fetch-site'] || '').toLowerCase();
      if (fetchSite === 'cross-site' && !origin) {
        logSecurityEvent('CSRF_CROSS_SITE_BLOCKED', { ip: getClientIp(req), path: req.path });
        return res.status(403).json({ ok: false, error: 'CROSS_SITE_BLOCKED' });
      }
    }

    const ip = getClientIp(req);
    const generalLimit = checkRateLimit(apiRateBuckets, `api:${ip}`, 240, 60 * 1000);
    if (!generalLimit.allowed) {
      res.setHeader('Retry-After', String(generalLimit.retryAfterSeconds));
      logSecurityEvent('API_RATE_LIMIT', { ip, path: req.path });
      return res.status(429).json({
        ok: false,
        error: 'RATE_LIMITED',
        retryAfterSeconds: generalLimit.retryAfterSeconds,
      });
    }
    return next();
  });

  app.use('/api', express.json({ limit: '20mb' }));

  const wss = new WebSocketServer({ noServer: true, maxPayload: 64 * 1024 });

  function attachUpgradeHandler(serverInstance) {
    if (!serverInstance || typeof serverInstance.on !== 'function') return;
    serverInstance.on('upgrade', (request, socket, head) => {
      let pathname = '';
      try {
        pathname = new URL(request.url || '/', 'http://localhost').pathname;
      } catch {
        pathname = '';
      }
      if (pathname === '/ws') {
        const origin = request.headers.origin;
        if (origin && !isAllowedOrigin(origin, request, isElectron)) {
          logSecurityEvent('WS_ORIGIN_BLOCKED', { origin, remote: request.socket?.remoteAddress || 'unknown' });
          socket.write('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
          socket.destroy();
          return;
        }
        wss.handleUpgrade(request, socket, head, (ws) => {
          wss.emit('connection', ws, request);
        });
      }
    });
  }

  attachUpgradeHandler(httpServer);
  if (options.httpsServer) {
    attachUpgradeHandler(options.httpsServer);
  }

  const clientMeta = new Map();

  function getDeviceSummary() {
    let pc = 0;
    let tv = 0;
    let mobile = 0;
    const devices = [];
    for (const [ws, meta] of clientMeta.entries()) {
      if (ws.readyState !== 1 || !meta.authenticated) continue;
      if (meta.deviceType === 'TV') tv += 1;
      else if (meta.deviceType === 'MOBILE') mobile += 1;
      else pc += 1;
      devices.push({
        id: meta.id,
        deviceType: meta.deviceType,
        deviceId: meta.deviceId || null,
        role: meta.role || null,
        connectedAt: meta.connectedAt,
      });
    }
    return { pc, tv, mobile, total: pc + tv + mobile, devices };
  }

  function broadcastWs(type, payload, authenticatedOnly = false) {
    const msg = JSON.stringify({ type, payload, ts: Date.now() });
    for (const [ws, meta] of clientMeta.entries()) {
      if (ws.readyState !== 1 || !meta.authenticated) continue;
      if (authenticatedOnly && !meta.user) continue;
      try {
        ws.send(msg);
      } catch {
        // ignore closed socket
      }
    }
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

  function getConfig(includePrivate = false) {
    const cfg = queryOne('SELECT * FROM clinic_config WHERE id = 1');
    if (!cfg) return null;
    const safeCfg = {
      ...cfg,
      logo_data_url: sanitizeLogoDataUrl(cfg.logo_data_url),
      signature_data_url: sanitizeLogoDataUrl(cfg.signature_data_url),
    };
    if (!includePrivate) return safeCfg;
    const info = getDataInfo ? getDataInfo() : {};
    return { ...safeCfg, ...info };
  }

  const relayManager = createRelayPrefsManager(() => (typeof getDataInfo === 'function' ? getDataInfo()?.data_dir : ''));

  function emitQueueUpdated(extraAnnounce = null) {
    const fullState = getQueueState();
    const publicState = sanitizeQueueForPublic(fullState);
    for (const [ws, meta] of clientMeta.entries()) {
      if (ws.readyState !== 1 || !meta.authenticated) continue;
      const isAuthenticatedStaff = Boolean(meta.user);
      try {
        ws.send(
          JSON.stringify({
            type: 'queue:updated',
            payload: isAuthenticatedStaff ? fullState : publicState,
            ts: Date.now(),
          })
        );
      } catch {
        // ignore
      }
    }
    if (extraAnnounce && extraAnnounce.token_number) {
      // Token-only voice announcement on public LAN WebSocket (NO full_name!)
      broadcastWs('tv:announce', {
        announceId: crypto.randomUUID(),
        id: extraAnnounce.id || null,
        token_number: extraAnnounce.token_number,
        force: Boolean(extraAnnounce.force),
      });
    }
    options.onQueueChanged?.(fullState, publicState);
    if (!isElectron) {
      void relayManager.pushSnapshot(getConfig(false), publicState);
    }
    return fullState;
  }

  function emitConfigUpdated() {
    const staffCfg = getConfig(false);
    const publicCfg = sanitizePublicConfig(staffCfg);
    for (const [ws, meta] of clientMeta.entries()) {
      if (ws.readyState !== 1 || !meta.authenticated) continue;
      try {
        ws.send(
          JSON.stringify({
            type: 'config:updated',
            payload: meta.user ? staffCfg : publicCfg,
            ts: Date.now(),
          })
        );
      } catch {
        // ignore
      }
    }
    options.onConfigChanged?.(staffCfg, publicCfg);
    if (!isElectron) {
      void relayManager.pushSnapshot(publicCfg, sanitizeQueueForPublic(getQueueState()));
    }
    return staffCfg;
  }

  wss.on('connection', (ws, request) => {
    const remoteIp = String(request?.socket?.remoteAddress || 'unknown');
    const meta = {
      id: crypto.randomUUID(),
      remoteIp,
      deviceType: 'PC',
      deviceId: '',
      role: null,
      user: null,
      authenticated: false,
      isAlive: true,
      connectedAt: new Date().toISOString(),
    };
    clientMeta.set(ws, meta);

    // Require authentication hello frame within 5 seconds
    const authTimeout = setTimeout(() => {
      if (!meta.authenticated && ws.readyState === 1) {
        logSecurityEvent('WS_AUTH_TIMEOUT', { ip: remoteIp });
        try {
          ws.close(4401, 'AUTH_REQUIRED');
        } catch {
          ws.terminate();
        }
      }
    }, 5000);

    ws.on('pong', () => {
      meta.isAlive = true;
    });

    ws.on('message', (raw) => {
      try {
        const msg = JSON.parse(String(raw || '{}'));
        if (msg.type === 'hello') {
          const dt = String(msg.deviceType || 'PC').toUpperCase();
          meta.deviceType = ['PC', 'TV', 'MOBILE'].includes(dt) ? dt : 'PC';

          let authenticated = false;
          if (msg.token) {
            const verified = verifySessionToken(`Bearer ${msg.token}`);
            if (verified) {
              meta.user = verified;
              meta.role = verified.role;
              meta.deviceId = verified.deviceId || '';
              authenticated = true;
            }
          }

          if (!authenticated && msg.deviceCredential) {
            const paired = verifyPairedDeviceCredential(msg.deviceCredential);
            if (paired) {
              meta.deviceId = paired.id;
              authenticated = true;
            }
          }

          if (!authenticated && msg.tvToken && verifyTvDisplayToken(msg.tvToken)) {
            meta.user = null;
            meta.role = 'PUBLIC_DISPLAY';
            authenticated = true;
          }

          if (!authenticated && isLoopbackIp(remoteIp) && (meta.deviceType === 'TV' || meta.deviceType === 'MOBILE')) {
            meta.user = null;
            meta.role = 'PUBLIC_DISPLAY';
            authenticated = true;
          }

          if (!authenticated) {
            logSecurityEvent('WS_AUTH_REJECTED', { ip: remoteIp, deviceType: meta.deviceType });
            ws.close(4401, 'UNAUTHORIZED');
            return;
          }

          meta.authenticated = true;
          clearTimeout(authTimeout);
          broadcastWs('devices:presence', getDeviceSummary(), true);

          // Push immediate initial snapshot for authenticated WS connection
          const fullState = getQueueState();
          ws.send(
            JSON.stringify({
              type: 'queue:updated',
              payload: meta.user ? fullState : sanitizeQueueForPublic(fullState),
              ts: Date.now(),
            })
          );
        }
      } catch {
        // ignore malformed client frame
      }
    });

    ws.on('close', () => {
      clearTimeout(authTimeout);
      clientMeta.delete(ws);
      broadcastWs('devices:presence', getDeviceSummary(), true);
    });
  });

  const keepAlive = setInterval(() => {
    const now = Date.now();
    for (const [key, rec] of apiRateBuckets.entries()) {
      if (rec.resetAt <= now) apiRateBuckets.delete(key);
    }
    for (const [jti, ts] of lastSeenUpdateCache.entries()) {
      if (now - ts > SESSION_IDLE_MS) lastSeenUpdateCache.delete(jti);
    }
    for (const [ws, meta] of clientMeta.entries()) {
      if (ws.readyState !== 1) continue;
      if (!meta.isAlive) {
        ws.terminate();
        continue;
      }
      meta.isAlive = false;
      try {
        ws.ping();
      } catch {
        // ignore
      }
    }
  }, 25000);
  httpServer.on('close', () => clearInterval(keepAlive));
  if (options.httpsServer) {
    options.httpsServer.on('close', () => clearInterval(keepAlive));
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

  ensureRxTemplatesTable();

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

  function isSafeCookieMutation(req) {
    const hasCustomHeader = Boolean(String(req.headers['x-requested-with'] || '').trim());
    if (hasCustomHeader) return true;
    const origin = req.headers.origin;
    if (origin && isAllowedOrigin(origin, req, isElectron)) return true;
    return false;
  }

  function requireStaff(allowedRoles = null, { allowDuringPinChange = false } = {}) {
    return (req, res, next) => {
      const user = verifySessionToken(req);
      if (!user) {
        logSecurityEvent('UNAUTHORIZED_API_ACCESS', { ip: getClientIp(req), method: req.method, path: req.path });
        return res.status(401).json({ ok: false, error: 'UNAUTHORIZED' });
      }
      if (user.authSource === 'cookie' && ['POST', 'PUT', 'PATCH', 'DELETE'].includes(req.method) && !isSafeCookieMutation(req)) {
        logSecurityEvent('CSRF_COOKIE_BLOCKED', { ip: getClientIp(req), method: req.method, path: req.path });
        return res.status(403).json({ ok: false, error: 'CSRF_CHECK_FAILED' });
      }
      if (user.must_change_pin && !allowDuringPinChange) {
        return res.status(403).json({ ok: false, error: 'PIN_CHANGE_REQUIRED' });
      }
      if (Array.isArray(allowedRoles) && !allowedRoles.includes(user.role)) {
        logSecurityEvent('FORBIDDEN_API_ACCESS', {
          ip: getClientIp(req),
          role: user.role,
          method: req.method,
          path: req.path,
        });
        return res.status(403).json({ ok: false, error: 'FORBIDDEN' });
      }
      req.staffUser = user;
      return next();
    };
  }

  function sensitiveRateLimit(req, res, next) {
    const ip = getClientIp(req);
    const limit = checkRateLimit(apiRateBuckets, `sensitive:${ip}`, 30, 15 * 60 * 1000);
    if (!limit.allowed) {
      res.setHeader('Retry-After', String(limit.retryAfterSeconds));
      logSecurityEvent('SENSITIVE_RATE_LIMIT', { ip, path: req.path });
      return res.status(429).json({
        ok: false,
        error: 'RATE_LIMITED',
        retryAfterSeconds: limit.retryAfterSeconds,
      });
    }
    return next();
  }

  function handleRuleError(res, err) {
    if (err instanceof BusinessRuleError) {
      return res.status(err.status).json({ ok: false, error: err.code, ...err.meta });
    }
    if (String(err?.message || '').includes('UNIQUE constraint failed')) {
      return res.status(409).json({ ok: false, error: 'DUPLICATE_RECORD' });
    }
    throw err;
  }

  function getAppMode() {
    return typeof options.getAppMode === 'function' ? options.getAppMode() : 'production';
  }

  app.get('/api/health', (_req, res) => {
    res.json({ ok: true, mode: getAppMode() });
  });

  function getRequestHostContext(req) {
    const ip = getClientIp(req);
    const isLoopback = isLoopbackIp(ip);
    const isHostedPreview = Boolean(options.isHostedPreview ?? process.env.K_SERVICE);
    return {
      ip,
      isLoopback,
      isHostedPreview,
      isHostAccess: isLoopback || isHostedPreview,
    };
  }

  // Minimal public bootstrap for TV (?tv=1), Patient QR (?token=N), Setup Wizard, and Staff Login screen
  app.get('/api/public/bootstrap', (req, res) => {
    const { isLoopback, isHostedPreview, isHostAccess } = getRequestHostContext(req);
    const cfgRow = getConfig(false);
    const ownerRow = queryOne("SELECT COUNT(*) AS cnt FROM staff WHERE role = 'OWNER'");
    const isFirstRun = !cfgRow || Number(cfgRow.is_setup_complete) === 0 || Number(ownerRow?.cnt || 0) === 0;
    const devCred = req.headers['x-clinic-device'];
    const isDevicePaired = isHostAccess || Boolean(verifyPairedDeviceCredential(devCred));
    const config = sanitizePublicConfig(cfgRow);
    const queueState = sanitizeQueueForPublic(getQueueState());

    res.json({
      ok: true,
      mode: getAppMode(),
      isFirstRun,
      isLoopback,
      isHostedPreview,
      requireSetupClaimCode: isFirstRun && !isHostAccess,
      requireDevicePairing: !isHostAccess && !isDevicePaired,
      isDevicePaired,
      tlsEnabled: Boolean(options.httpsServer),
      httpsPort: httpsPort || null,
      tvToken: signTvDisplayToken(),
      config,
      queueState,
    });
  });

  function ensurePublicMirrorTable() {
    execSql(`
      CREATE TABLE IF NOT EXISTS public_queue_mirrors (
        mirror_id TEXT PRIMARY KEY,
        secret_hash TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        updated_at INTEGER NOT NULL
      )
    `);
  }

  // Token-only mobile-data queue relay (allows off-Wi-Fi patient tracking with zero PHI)
  app.post('/api/public/mirror/push', (req, res) => {
    const mirrorId = String(req.body?.mirrorId || '').trim().toUpperCase();
    const mirrorSecret = String(req.body?.mirrorSecret || '').trim();
    if (!/^[A-Z0-9_-]{12,32}$/.test(mirrorId) || mirrorSecret.length < 24) {
      return res.status(400).json({ ok: false, error: 'INVALID_MIRROR_CREDENTIALS' });
    }
    ensurePublicMirrorTable();
    const secretHash = sha256Hex(mirrorSecret);
    const existing = queryOne('SELECT secret_hash FROM public_queue_mirrors WHERE mirror_id = ?', [mirrorId]);
    if (existing) {
      const expected = Buffer.from(String(existing.secret_hash || ''), 'hex');
      const actual = Buffer.from(secretHash, 'hex');
      if (expected.length !== actual.length || !crypto.timingSafeEqual(expected, actual)) {
        return res.status(403).json({ ok: false, error: 'INVALID_MIRROR_SECRET' });
      }
    }

    const safeConfig = sanitizePublicConfig(req.body?.config || {}) || {};
    const safeQueue = sanitizeQueueForPublic(req.body?.queueState || {}) || {
      date: getTodayIsoDate(),
      entries: [],
      nowServing: null,
      waitingList: [],
      completedCount: 0,
      skippedCount: 0,
      avgConsultMins: Number(safeConfig.avg_consult_mins) || 10,
    };
    const now = Date.now();
    const payloadJson = JSON.stringify({ config: safeConfig, queueState: safeQueue });
    if (payloadJson.length > 2 * 1024 * 1024) {
      return res.status(413).json({ ok: false, error: 'PAYLOAD_TOO_LARGE' });
    }

    execSql(
      `INSERT INTO public_queue_mirrors (mirror_id, secret_hash, payload_json, updated_at)
       VALUES (?, ?, ?, ?)
       ON CONFLICT(mirror_id) DO UPDATE SET
         payload_json = excluded.payload_json,
         updated_at = excluded.updated_at`,
      [mirrorId, secretHash, payloadJson, now]
    );
    // Prune stale mirrors older than 14 days
    execSql('DELETE FROM public_queue_mirrors WHERE updated_at < ?', [now - 14 * 24 * 60 * 60 * 1000]);
    return res.json({ ok: true, mirrorId, updatedAt: now });
  });

  app.get('/api/public/mirror/:mirrorId', (req, res) => {
    const mirrorId = String(req.params.mirrorId || '').trim().toUpperCase();
    if (!/^[A-Z0-9_-]{12,32}$/.test(mirrorId)) {
      return res.status(400).json({ ok: false, error: 'INVALID_MIRROR_ID' });
    }
    ensurePublicMirrorTable();
    const row = queryOne('SELECT payload_json, updated_at FROM public_queue_mirrors WHERE mirror_id = ?', [mirrorId]);
    if (!row) {
      return res.status(404).json({ ok: false, error: 'MIRROR_NOT_FOUND' });
    }
    let parsed = {};
    try {
      parsed = JSON.parse(row.payload_json || '{}');
    } catch {
      parsed = {};
    }
    return res.json({
      ok: true,
      mirrorId,
      config: sanitizePublicConfig(parsed.config || {}),
      queueState: sanitizeQueueForPublic(parsed.queueState || {}),
      updatedAt: Number(row.updated_at) || Date.now(),
    });
  });

  app.get('/api/relay-prefs', requireStaff(['OWNER', 'RECEPTION', 'DOCTOR', 'PHARMACY']), (_req, res) => {
    return res.json(relayManager.getPublicSummary());
  });

  app.post('/api/relay-prefs', requireStaff(['OWNER', 'RECEPTION']), async (req, res) => {
    const saved = relayManager.save({
      enabled: typeof req.body?.enabled === 'boolean' ? req.body.enabled : undefined,
      relayUrl: req.body?.relayUrl,
      rotateMirror: req.body?.rotateMirror === true,
    });
    if (!saved.ok) {
      return res.status(400).json(saved);
    }
    if (saved.enabled && saved.relayUrl) {
      await relayManager.pushSnapshot(getConfig(false), sanitizeQueueForPublic(getQueueState()));
    }
    return res.json(relayManager.getPublicSummary());
  });

  app.post('/api/relay-prefs/test', requireStaff(['OWNER', 'RECEPTION']), async (_req, res) => {
    const pushed = await relayManager.pushSnapshot(getConfig(false), sanitizeQueueForPublic(getQueueState()), {
      force: true,
    });
    return res.status(pushed.ok ? 200 : 400).json({
      ...relayManager.getPublicSummary(),
      testOk: Boolean(pushed.ok),
      testError: pushed.error || '',
    });
  });

  // Download Clinic Local Root CA for LAN HTTPS device trust
  app.get('/api/certs/root.crt', (_req, res) => {
    const caPath = typeof options.getRootCaPath === 'function' ? options.getRootCaPath() : null;
    if (!caPath || !fs.existsSync(caPath)) {
      return res.status(404).json({ ok: false, error: 'CA_CERT_NOT_AVAILABLE' });
    }
    res.setHeader('Content-Type', 'application/x-x509-ca-cert');
    res.setHeader('Content-Disposition', 'attachment; filename="clinic-manager-root-ca.crt"');
    return res.send(fs.readFileSync(caPath));
  });

  app.get('/api/config', requireStaff(['OWNER', 'RECEPTION', 'DOCTOR', 'PHARMACY']), (req, res) => {
    const includePrivate = req.staffUser.role === 'OWNER';
    return res.json(getConfig(includePrivate));
  });

  app.get('/api/network-info', requireStaff(['OWNER', 'RECEPTION', 'DOCTOR', 'PHARMACY']), (req, res) => {
    const httpUrls = getLanUrls(port, 'http');
    const httpsUrls = httpsPort ? getLanUrls(httpsPort, 'https') : [];
    const reqHost = req.get('host');
    const reqProto = req.secure ? 'https' : 'http';
    const currentOrigin = reqHost ? `${reqProto}://${reqHost}` : null;
    res.json({
      ok: true,
      isElectron,
      mode: getAppMode(),
      port,
      httpsPort: httpsPort || null,
      tlsEnabled: Boolean(options.httpsServer),
      lanUrls: httpsUrls.length > 0 ? [...httpsUrls, ...httpUrls] : httpUrls,
      httpUrls,
      httpsUrls,
      currentOrigin,
      devices: getDeviceSummary(),
    });
  });

  // Mode switcher (Production vs Demo) with strict isolation
  app.post('/api/mode', sensitiveRateLimit, async (req, res) => {
    const targetMode = req.body?.mode === 'demo' ? 'demo' : req.body?.mode === 'production' ? 'production' : '';
    if (!targetMode) {
      return res.status(400).json({ ok: false, error: 'INVALID_MODE' });
    }
    if (typeof options.switchAppMode !== 'function') {
      return res.status(501).json({ ok: false, error: 'MODE_SWITCH_NOT_SUPPORTED' });
    }

    const { isHostAccess } = getRequestHostContext(req);
    const currentMode = getAppMode();
    const ownerRow = queryOne("SELECT COUNT(*) AS cnt FROM staff WHERE role = 'OWNER'");
    const isFirstRun = Number(ownerRow?.cnt || 0) === 0;
    const user = verifySessionToken(req);
    if (user?.authSource === 'cookie' && !isSafeCookieMutation(req)) {
      return res.status(403).json({ ok: false, error: 'CSRF_CHECK_FAILED' });
    }

    const canSwitchUnauthOnHost =
      isHostAccess && (isFirstRun || currentMode === 'demo' || targetMode === 'demo');
    if (!canSwitchUnauthOnHost && (!user || user.role !== 'OWNER')) {
      return res.status(403).json({ ok: false, error: 'OWNER_REQUIRED' });
    }

    if (user?.jti) {
      revokeSessionByJti(user.jti);
    }
    clearSessionCookie(req, res);

    const result = await options.switchAppMode(targetMode);
    if (!result || !result.ok) {
      return res.status(500).json({ ok: false, error: result?.error || 'MODE_SWITCH_FAILED' });
    }
    emitQueueUpdated();
    emitConfigUpdated();
    return res.json({ ok: true, mode: getAppMode() });
  });

  // Restore active verified session on page reload without storing tokens in localStorage
  app.get('/api/auth/session', (req, res) => {
    const user = verifySessionToken(req);
    if (!user) {
      if (parseCookieMap(req.headers.cookie)[SESSION_COOKIE_NAME]) {
        clearSessionCookie(req, res);
      }
      return res.json({ ok: false, authenticated: false, user: null });
    }
    return res.json({
      ok: true,
      authenticated: true,
      user: {
        id: user.id,
        name: user.name,
        role: user.role,
        must_change_pin: Boolean(user.must_change_pin),
      },
      token: user.token,
    });
  });

  app.post('/api/auth/login', (req, res) => {
    const { ip, isHostAccess } = getRequestHostContext(req);
    const lockKeys = [`ip:${ip}`, 'global'];
    const lockedSec = checkPinLockout(queryOne, lockKeys);
    if (lockedSec > 0) {
      res.setHeader('Retry-After', String(lockedSec));
      logSecurityEvent('AUTH_LOCKED_ATTEMPT', { ip });
      return res.status(429).json({ ok: false, error: 'RATE_LIMITED', retryAfterSeconds: lockedSec });
    }

    let pairedDevice = null;
    if (!isHostAccess) {
      pairedDevice = verifyPairedDeviceCredential(req.headers['x-clinic-device']);
      if (!pairedDevice) {
        logSecurityEvent('AUTH_DEVICE_NOT_PAIRED', { ip });
        return res.status(403).json({ ok: false, error: 'DEVICE_PAIRING_REQUIRED' });
      }
    }

    const pin = String(req.body?.pin || '').trim();
    if (!validateLoginPinFormat(pin)) {
      const failLock = recordPinFailure(queryOne, execSql, lockKeys);
      recordSecurityAudit(execSql, 'AUTH_FAILED', { clientIp: ip, detail: { reason: 'FORMAT' } });
      if (failLock > 0) {
        res.setHeader('Retry-After', String(failLock));
        return res.status(429).json({ ok: false, error: 'RATE_LIMITED', retryAfterSeconds: failLock });
      }
      return res.status(400).json({ ok: false, error: 'INVALID_PIN_FORMAT' });
    }

    const staffRows = queryAll('SELECT id, name, role, pin, must_change_pin FROM staff ORDER BY id ASC');
    let matchedRow = null;
    for (const row of staffRows) {
      if (verifyPin(pin, row.pin)) {
        matchedRow = row;
        break;
      }
    }

    if (!matchedRow) {
      const failLock = recordPinFailure(queryOne, execSql, lockKeys);
      recordSecurityAudit(execSql, 'AUTH_FAILED', { clientIp: ip, detail: { reason: 'BAD_PIN' } });
      if (failLock > 0) {
        res.setHeader('Retry-After', String(failLock));
        return res.status(429).json({ ok: false, error: 'RATE_LIMITED', retryAfterSeconds: failLock });
      }
      return res.status(401).json({ ok: false, error: 'INVALID_PIN' });
    }

    // Upgrade non-v2 PIN hashes silently on successful login
    if (!String(matchedRow.pin || '').startsWith('scrypt$v2$')) {
      execSql("UPDATE staff SET pin = ?, pin_algo = 'scrypt_v2', updated_at = ? WHERE id = ?", [
        hashPin(pin),
        new Date().toISOString(),
        matchedRow.id,
      ]);
    }
    if (pairedDevice) {
      execSql('UPDATE paired_devices SET last_seen_at = CURRENT_TIMESTAMP WHERE id = ?', [pairedDevice.id]);
    }

    clearPinLockout(execSql, lockKeys);
    const mustChangePin = Number(matchedRow.must_change_pin) === 1 || isLegacyDefaultHash(matchedRow.pin);
    const matchedUser = {
      id: Number(matchedRow.id),
      name: String(matchedRow.name),
      role: String(matchedRow.role),
      must_change_pin: mustChangePin,
    };
    const token = createStaffSession(matchedUser, pairedDevice ? pairedDevice.id : '');
    setSessionCookie(req, res, token);
    recordSecurityAudit(execSql, 'AUTH_SUCCESS', {
      actorStaffId: matchedUser.id,
      actorRole: matchedUser.role,
      clientIp: ip,
      detail: { deviceId: pairedDevice?.id || 'host', mustChangePin },
    });
    return res.json({ ok: true, user: matchedUser, token });
  });

  app.post('/api/auth/change-pin', requireStaff(null, { allowDuringPinChange: true }), sensitiveRateLimit, (req, res) => {
    const currentPin = String(req.body?.currentPin || '').trim();
    const newPinCheck = validateNewPin(req.body?.newPin);
    if (!newPinCheck.ok) {
      return res.status(400).json({ ok: false, error: newPinCheck.error || 'PIN_TOO_WEAK' });
    }

    const selfRow = queryOne('SELECT id, name, role, pin FROM staff WHERE id = ?', [req.staffUser.id]);
    if (!selfRow || !verifyPin(currentPin, selfRow.pin)) {
      return res.status(401).json({ ok: false, error: 'INVALID_CURRENT_PIN' });
    }
    if (verifyPin(newPinCheck.pin, selfRow.pin)) {
      return res.status(400).json({ ok: false, error: 'PIN_MUST_DIFFER' });
    }
    const others = queryAll('SELECT id, pin FROM staff WHERE id != ?', [selfRow.id]);
    if (others.some((row) => verifyPin(newPinCheck.pin, row.pin))) {
      return res.status(409).json({ ok: false, error: 'DUPLICATE_PIN' });
    }

    execSql(
      "UPDATE staff SET pin = ?, pin_algo = 'scrypt_v2', must_change_pin = 0, updated_at = ? WHERE id = ?",
      [hashPin(newPinCheck.pin), new Date().toISOString(), selfRow.id]
    );
    // Revoke all previous sessions for this user and issue a fresh rotated session
    execSql(
      'UPDATE auth_sessions SET revoked_at = ? WHERE staff_id = ? AND revoked_at = 0',
      [Date.now(), selfRow.id]
    );
    const updatedUser = {
      id: Number(selfRow.id),
      name: String(selfRow.name),
      role: String(selfRow.role),
      must_change_pin: false,
    };
    const nextToken = createStaffSession(updatedUser, req.staffUser.deviceId || '');
    setSessionCookie(req, res, nextToken);
    recordSecurityAudit(execSql, 'STAFF_PIN_ROTATED', {
      actorStaffId: selfRow.id,
      actorRole: selfRow.role,
      clientIp: getClientIp(req),
      detail: {},
    });
    return res.json({
      ok: true,
      user: updatedUser,
      token: nextToken,
    });
  });

  app.post('/api/auth/recover-owner-pin', sensitiveRateLimit, (req, res) => {
    const { ip, isHostAccess } = getRequestHostContext(req);
    const lockKeys = [`recover-ip:${ip}`, 'recover-global'];
    const lockedSec = checkPinLockout(queryOne, lockKeys);
    if (lockedSec > 0) {
      res.setHeader('Retry-After', String(lockedSec));
      logSecurityEvent('RECOVERY_LOCKED_ATTEMPT', { ip });
      return res.status(429).json({ ok: false, error: 'RATE_LIMITED', retryAfterSeconds: lockedSec });
    }

    if (!isHostAccess) {
      const pairedDevice = verifyPairedDeviceCredential(req.headers['x-clinic-device']);
      if (!pairedDevice) {
        logSecurityEvent('RECOVERY_DEVICE_NOT_PAIRED', { ip });
        return res.status(403).json({ ok: false, error: 'DEVICE_PAIRING_REQUIRED' });
      }
    }

    const result = recoverOwnerPinWithCode({
      queryAll,
      queryOne,
      execSql,
      installationCode: req.body?.installationCode,
      newPin: req.body?.newPin,
      clientIp: ip,
      createPreResetBackup: () => {
        const dataInfo = typeof getDataInfo === 'function' ? getDataInfo() : null;
        const dataDir = dataInfo?.data_dir || (dataInfo?.dbPath ? path.dirname(dataInfo.dbPath) : '');
        if (dataDir && typeof exportEncryptedBackupBytes === 'function') {
          const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
          const backupPath = path.join(dataDir, 'backups', `pre-pin-reset-${stamp}.clinicbak`);
          atomicWriteFileSync(backupPath, exportEncryptedBackupBytes(''));
        }
      },
    });

    if (!result.ok) {
      if (result.error === 'INVALID_INSTALLATION_CODE') {
        const failLock = recordPinFailure(queryOne, execSql, lockKeys);
        recordSecurityAudit(execSql, 'OWNER_PIN_RECOVERY_FAILED', {
          clientIp: ip,
          detail: { reason: 'INVALID_INSTALLATION_CODE' },
        });
        if (failLock > 0) {
          res.setHeader('Retry-After', String(failLock));
          return res.status(429).json({ ok: false, error: 'RATE_LIMITED', retryAfterSeconds: failLock });
        }
      }
      return res.status(result.status || 400).json({ ok: false, error: result.error });
    }

    clearSessionCookie(req, res);
    for (const [, meta] of clientMeta.entries()) {
      if (meta.user && Number(meta.user.id) === Number(result.ownerId)) {
        meta.user = null;
        meta.role = null;
      }
    }
    return res.json({ ok: true });
  });

  app.post('/api/auth/logout', (req, res) => {
    const user = verifySessionToken(req);
    if (user?.authSource === 'cookie' && !isSafeCookieMutation(req)) {
      return res.status(403).json({ ok: false, error: 'CSRF_CHECK_FAILED' });
    }
    if (user && user.jti) {
      revokeSessionByJti(user.jti);
      for (const [, meta] of clientMeta.entries()) {
        if (meta.user && meta.user.jti === user.jti) {
          meta.user = null;
          meta.role = null;
        }
      }
      broadcastWs('devices:presence', getDeviceSummary(), true);
      recordSecurityAudit(execSql, 'AUTH_LOGOUT', {
        actorStaffId: user.id,
        actorRole: user.role,
        clientIp: getClientIp(req),
      });
    }
    clearSessionCookie(req, res);
    return res.json({ ok: true });
  });

  app.post('/api/auth/setup', sensitiveRateLimit, (req, res) => {
    const { ip, isHostAccess } = getRequestHostContext(req);
    const currentCfg = getConfig(false);
    const ownerRow = queryOne("SELECT COUNT(*) AS cnt FROM staff WHERE role = 'OWNER'");
    const hasOwner = Number(ownerRow?.cnt || 0) > 0;
    const isFirstRun = !currentCfg || Number(currentCfg.is_setup_complete) === 0 || !hasOwner;
    const p = req.body || {};

    let signedInOwner = null;
    if (!isFirstRun) {
      signedInOwner = verifySessionToken(req);
      if (signedInOwner?.authSource === 'cookie' && !isSafeCookieMutation(req)) {
        return res.status(403).json({ ok: false, error: 'CSRF_CHECK_FAILED' });
      }
      if (!signedInOwner || signedInOwner.role !== 'OWNER') {
        logSecurityEvent('FORBIDDEN_SETUP_ATTEMPT', { ip });
        return res.status(403).json({ ok: false, error: 'OWNER_REQUIRED' });
      }
    } else if (!isHostAccess) {
      const providedClaim = String(p.setup_claim_code || '').trim().toUpperCase();
      if (!providedClaim || providedClaim !== setupClaimToken) {
        logSecurityEvent('SETUP_CLAIM_CODE_INVALID', { ip });
        return res.status(403).json({ ok: false, error: 'SETUP_CLAIM_CODE_REQUIRED' });
      }
    }

    const clinicNameEn = String(p.clinic_name_en || '').trim().slice(0, 120);
    const doctorNameEn = String(p.doctor_name_en || '').trim().slice(0, 120);
    if (!clinicNameEn || !doctorNameEn) {
      return res.status(400).json({ ok: false, error: 'CLINIC_AND_DOCTOR_REQUIRED' });
    }
    if (!isValidLogoDataUrl(p.logo_data_url)) {
      return res.status(400).json({ ok: false, error: 'INVALID_LOGO' });
    }
    if (!isValidLogoDataUrl(p.signature_data_url)) {
      return res.status(400).json({ ok: false, error: 'INVALID_SIGNATURE' });
    }

    // Validate initial Owner PIN enrollment when no owner exists yet
    let ownerName = '';
    let ownerPin = '';
    if (!hasOwner) {
      ownerName = String(p.owner_name || doctorNameEn || 'Clinic Owner').trim().slice(0, 100);
      const pinCheck = validateNewPin(p.owner_pin);
      if (!pinCheck.ok) {
        return res.status(400).json({ ok: false, error: pinCheck.error || 'PIN_TOO_WEAK' });
      }
      ownerPin = pinCheck.pin;
    }

    let createdOwner = null;
    try {
      adapter.runInTransaction(() => {
        const existingCode = ensureInstallationCode(queryAll, queryOne, execSql, process.env.CLINIC_INSTALL_CODE || '');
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
              doctor_reg_no = ?, rx_header_extra = ?, rx_footer_note = ?,
              phone = ?, address = ?, consult_fee = ?, avg_consult_mins = ?,
              logo_data_url = ?, signature_data_url = ?,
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
          const hashed = hashPin(ownerPin);
          execSql(
            `INSERT INTO staff (name, role, pin, pin_algo, must_change_pin, updated_at)
             VALUES (?, 'OWNER', ?, 'scrypt_v2', 0, ?)`,
            [ownerName, hashed, new Date().toISOString()]
          );
          createdOwner = queryOne("SELECT id, name, role FROM staff WHERE role = 'OWNER' ORDER BY id DESC LIMIT 1");
          recordSecurityAudit(execSql, 'INITIAL_OWNER_ENROLLED', {
            actorStaffId: createdOwner?.id || null,
            actorRole: 'OWNER',
            clientIp: ip,
            detail: { ownerName },
          });
        } else {
          recordSecurityAudit(execSql, 'CLINIC_CONFIG_UPDATED', {
            actorStaffId: signedInOwner?.id || null,
            actorRole: signedInOwner?.role || 'OWNER',
            clientIp: ip,
          });
        }
      });
    } catch (err) {
      return handleRuleError(res, err);
    }

    emitConfigUpdated();
    const fullCfg = getConfig(true);
    if (createdOwner) {
      const token = createStaffSession({ ...createdOwner, must_change_pin: false });
      setSessionCookie(req, res, token);
      return res.json({
        ...fullCfg,
        user: { ...createdOwner, must_change_pin: false },
        token,
      });
    }
    return res.json(fullCfg);
  });

  // Device Pairing Endpoints (LAN RBAC)
  app.post('/api/pairing/create', requireStaff(['OWNER']), sensitiveRateLimit, (req, res) => {
    const label = String(req.body?.label || 'Clinic Workstation').trim().slice(0, 80);
    const dt = String(req.body?.deviceType || 'PC').toUpperCase();
    const deviceType = ['PC', 'TV', 'MOBILE'].includes(dt) ? dt : 'PC';
    const rawCode = crypto.randomBytes(4).toString('hex').toUpperCase(); // 8 hex chars
    const expiresAt = Date.now() + 10 * 60 * 1000;
    execSql(
      `INSERT INTO pairing_codes (code_hash, device_type, label, created_by, expires_at, redeemed_at)
       VALUES (?, ?, ?, ?, ?, 0)`,
      [sha256Hex(rawCode), deviceType, label, req.staffUser.id, expiresAt]
    );
    recordSecurityAudit(execSql, 'PAIRING_CODE_CREATED', {
      actorStaffId: req.staffUser.id,
      actorRole: req.staffUser.role,
      clientIp: getClientIp(req),
      detail: { label, deviceType },
    });
    return res.json({
      ok: true,
      code: rawCode,
      label,
      deviceType,
      expiresAt,
    });
  });

  app.post('/api/pairing/redeem', sensitiveRateLimit, (req, res) => {
    const ip = getClientIp(req);
    const code = String(req.body?.code || '').trim().toUpperCase().replace(/[^A-Z0-9]/g, '');
    const customLabel = String(req.body?.label || '').trim().slice(0, 80);
    if (!code || code.length < 6) {
      return res.status(400).json({ ok: false, error: 'INVALID_PAIRING_CODE' });
    }
    const codeHash = sha256Hex(code);
    const now = Date.now();
    const codeRow = queryOne(
      'SELECT * FROM pairing_codes WHERE code_hash = ? AND redeemed_at = 0 AND expires_at >= ?',
      [codeHash, now]
    );
    if (!codeRow) {
      recordSecurityAudit(execSql, 'PAIRING_REDEEM_FAILED', { clientIp: ip });
      return res.status(400).json({ ok: false, error: 'INVALID_OR_EXPIRED_PAIRING_CODE' });
    }

    const deviceId = crypto.randomUUID();
    const deviceSecret = crypto.randomBytes(24).toString('hex');
    const finalLabel = customLabel || codeRow.label || 'LAN Workstation';

    adapter.runInTransaction(() => {
      execSql('UPDATE pairing_codes SET redeemed_at = ? WHERE code_hash = ?', [now, codeHash]);
      execSql(
        `INSERT INTO paired_devices (id, label, device_type, secret_hash, pairing_code_used)
         VALUES (?, ?, ?, ?, ?)`,
        [deviceId, finalLabel, codeRow.device_type || 'PC', sha256Hex(deviceSecret), codeHash.slice(0, 12)]
      );
      recordSecurityAudit(execSql, 'DEVICE_PAIRED', {
        clientIp: ip,
        detail: { deviceId, label: finalLabel, deviceType: codeRow.device_type },
      });
    });

    return res.json({
      ok: true,
      deviceId,
      deviceSecret,
      label: finalLabel,
      deviceType: codeRow.device_type || 'PC',
    });
  });

  app.get('/api/pairing/devices', requireStaff(['OWNER']), (_req, res) => {
    const paired = queryAll(
      'SELECT id, label, device_type, created_at, last_seen_at, revoked_at FROM paired_devices ORDER BY created_at DESC'
    );
    return res.json({
      ok: true,
      paired,
      activeSummary: getDeviceSummary(),
    });
  });

  app.delete('/api/pairing/devices/:id', requireStaff(['OWNER']), sensitiveRateLimit, (req, res) => {
    const deviceId = String(req.params.id || '').trim();
    if (!deviceId) return res.status(400).json({ ok: false, error: 'INVALID_ID' });
    const now = Date.now();
    adapter.runInTransaction(() => {
      execSql('UPDATE paired_devices SET revoked_at = ? WHERE id = ?', [now, deviceId]);
      execSql('UPDATE auth_sessions SET revoked_at = ? WHERE device_id = ? AND revoked_at = 0', [now, deviceId]);
      recordSecurityAudit(execSql, 'DEVICE_REVOKED', {
        actorStaffId: req.staffUser.id,
        actorRole: req.staffUser.role,
        clientIp: getClientIp(req),
        detail: { deviceId },
      });
    });
    for (const [ws, meta] of clientMeta.entries()) {
      if (meta.deviceId === deviceId) {
        try {
          ws.close(4403, 'DEVICE_REVOKED');
        } catch {
          ws.terminate();
        }
      }
    }
    return res.json({ ok: true });
  });

  app.get('/api/security/audit', requireStaff(['OWNER']), (_req, res) => {
    const events = queryAll('SELECT * FROM security_audit_log ORDER BY id DESC LIMIT 100');
    const warnings = queryAll('SELECT * FROM migration_warnings ORDER BY id DESC LIMIT 50');
    return res.json({ ok: true, events, warnings });
  });

  // Full queue for authenticated staff
  app.get('/api/queue/full', requireStaff(['OWNER', 'RECEPTION', 'DOCTOR', 'PHARMACY']), (_req, res) => {
    res.json(getQueueState());
  });

  app.get('/api/patients', requireStaff(['OWNER', 'RECEPTION', 'DOCTOR']), (_req, res) => {
    const rows = queryAll(
      `SELECT p.*,
              (SELECT COUNT(*) FROM queue_tokens q WHERE q.patient_id = p.id) AS total_visits,
              (SELECT MAX(visit_date) FROM queue_tokens q WHERE q.patient_id = p.id) AS last_visit_date
       FROM patients p
       ORDER BY p.id DESC`
    );
    res.json(rows);
  });

  app.get('/api/patients/lookup', requireStaff(['OWNER', 'RECEPTION', 'DOCTOR']), (req, res) => {
    const mobile = String(req.query.mobile || '').trim();
    if (!/^[6-9]\d{9}$/.test(mobile)) return res.json(null);
    const patient = queryOne('SELECT * FROM patients WHERE mobile = ?', [mobile]);
    if (!patient) return res.json(null);
    const pastVisits = getEnrichedPatientVisits(patient.id);
    const totalCount = queryOne('SELECT COUNT(*) AS cnt FROM queue_tokens WHERE patient_id = ?', [patient.id]);
    return res.json({
      patient,
      pastVisits,
      totalVisits: totalCount ? totalCount.cnt : 0,
    });
  });

  app.post('/api/queue/issue', requireStaff(['OWNER', 'RECEPTION', 'DOCTOR']), (req, res) => {
    try {
      const { token, patient } = registerTokenTx(adapter, req.body || {});
      const queueState = emitQueueUpdated();
      return res.json({ token, patient, queueState });
    } catch (err) {
      return handleRuleError(res, err);
    }
  });

  app.post('/api/queue/call-next', requireStaff(['OWNER', 'RECEPTION', 'DOCTOR']), (req, res) => {
    const today = getTodayIsoDate();
    const targetQueueId = req.body?.targetQueueId ? Number(req.body.targetQueueId) : null;
    if (targetQueueId !== null && (!Number.isInteger(targetQueueId) || targetQueueId <= 0)) {
      return res.status(400).json({ ok: false, error: 'INVALID_ID' });
    }
    const nextWaiting = adapter.runInTransaction(() => {
      const currentServing = queryOne("SELECT * FROM queue_tokens WHERE visit_date = ? AND status = 'SERVING'", [today]);
      if (currentServing) {
        execSql("UPDATE queue_tokens SET status = 'COMPLETED', completed_at = CURRENT_TIMESTAMP WHERE id = ?", [
          currentServing.id,
        ]);
      }
      const next = targetQueueId
        ? queryOne('SELECT * FROM queue_tokens WHERE id = ?', [targetQueueId])
        : queryOne("SELECT * FROM queue_tokens WHERE visit_date = ? AND status = 'WAITING' ORDER BY token_number ASC LIMIT 1", [today]);
      if (next) {
        execSql("UPDATE queue_tokens SET status = 'SERVING', called_at = CURRENT_TIMESTAMP WHERE id = ?", [next.id]);
      }
      return next;
    });
    const queueState = emitQueueUpdated(nextWaiting ? { id: nextWaiting.id, token_number: nextWaiting.token_number } : null);
    return res.json(queueState);
  });

  app.post('/api/queue/skip', requireStaff(['OWNER', 'RECEPTION', 'DOCTOR']), (req, res) => {
    const queueId = Number(req.body?.queueId);
    if (!Number.isInteger(queueId) || queueId <= 0) return res.status(400).json({ ok: false, error: 'INVALID_ID' });
    execSql("UPDATE queue_tokens SET status = 'SKIPPED' WHERE id = ? AND status != 'BILLED'", [queueId]);
    return res.json(emitQueueUpdated());
  });

  app.post('/api/queue/requeue', requireStaff(['OWNER', 'RECEPTION', 'DOCTOR']), (req, res) => {
    const queueId = Number(req.body?.queueId);
    if (!Number.isInteger(queueId) || queueId <= 0) return res.status(400).json({ ok: false, error: 'INVALID_ID' });
    execSql("UPDATE queue_tokens SET status = 'WAITING' WHERE id = ? AND status != 'BILLED'", [queueId]);
    return res.json(emitQueueUpdated());
  });

  app.post('/api/queue/complete', requireStaff(['OWNER', 'RECEPTION', 'DOCTOR']), (req, res) => {
    const queueId = Number(req.body?.queueId);
    if (!Number.isInteger(queueId) || queueId <= 0) return res.status(400).json({ ok: false, error: 'INVALID_ID' });
    execSql("UPDATE queue_tokens SET status = 'COMPLETED', completed_at = CURRENT_TIMESTAMP WHERE id = ? AND status != 'BILLED'", [queueId]);
    return res.json(emitQueueUpdated());
  });

  app.post('/api/queue/select-serving', requireStaff(['OWNER', 'RECEPTION', 'DOCTOR']), (req, res) => {
    const queueId = Number(req.body?.queueId);
    if (!Number.isInteger(queueId) || queueId <= 0) return res.status(400).json({ ok: false, error: 'INVALID_ID' });
    const today = getTodayIsoDate();
    const selected = adapter.runInTransaction(() => {
      const active = queryAll("SELECT id FROM queue_tokens WHERE visit_date = ? AND status = 'SERVING'", [today]);
      for (const row of active) {
        if (row.id !== queueId) {
          execSql("UPDATE queue_tokens SET status = 'WAITING' WHERE id = ?", [row.id]);
        }
      }
      execSql("UPDATE queue_tokens SET status = 'SERVING', called_at = CURRENT_TIMESTAMP WHERE id = ? AND status != 'BILLED'", [queueId]);
      return queryOne('SELECT id, token_number FROM queue_tokens WHERE id = ?', [queueId]);
    });
    return res.json(
      emitQueueUpdated(selected ? { id: selected.id, token_number: selected.token_number } : null)
    );
  });

  app.get('/api/patients/:patientId/visits', requireStaff(['OWNER', 'RECEPTION', 'DOCTOR']), (req, res) => {
    const patientId = Number(req.params.patientId);
    if (!Number.isInteger(patientId) || patientId <= 0) {
      return res.json([]);
    }
    return res.json(getEnrichedPatientVisits(patientId));
  });

  app.post('/api/tv/announce', requireStaff(['OWNER', 'RECEPTION', 'DOCTOR']), (_req, res) => {
    const state = getQueueState();
    const target = state.nowServing || null;
    if (target) {
      broadcastWs('tv:announce', {
        announceId: crypto.randomUUID(),
        id: target.id,
        token_number: target.token_number,
        force: true,
      });
    }
    res.json({ ok: Boolean(target), nowServing: sanitizeQueueForPublic(state)?.nowServing || null });
  });

  // Frequently Used Prescription Templates
  app.get('/api/rx-templates', requireStaff(['OWNER', 'DOCTOR']), (_req, res) => {
    ensureRxTemplatesTable();
    res.json(queryAll('SELECT * FROM rx_templates ORDER BY id DESC'));
  });

  app.post('/api/rx-templates', requireStaff(['OWNER', 'DOCTOR']), (req, res) => {
    ensureRxTemplatesTable();
    const body = req.body || {};
    const name = String(body.name || '').trim().slice(0, 120);
    const diagnosis = String(body.diagnosis || '').trim().slice(0, 240);
    const advice = String(body.advice || '').trim().slice(0, 500);
    const followupDays = Math.max(0, Math.min(365, Math.round(Number(body.followup_days) || 0)));
    const rawMeds = Array.isArray(body.medicines) ? body.medicines.slice(0, 40) : [];
    const medicines = rawMeds
      .filter((m) => m && typeof m === 'object' && String(m.medicine_name || '').trim())
      .map((m) => ({
        medicine_name: String(m.medicine_name).trim().slice(0, 120),
        dosage: String(m.dosage || '1-0-1').trim().slice(0, 40) || '1-0-1',
        timing: String(m.timing || 'after_food').trim().slice(0, 40) || 'after_food',
        duration_days: Math.max(1, Math.min(365, Math.round(Number(m.duration_days) || 1))),
        qty: Math.max(1, Math.min(500, Math.round(Number(m.qty) || 1))),
      }));

    if (!name || medicines.length === 0) {
      return res.status(400).json({ ok: false, error: 'INVALID_TEMPLATE' });
    }

    if (body.id) {
      const id = Number(body.id);
      if (!Number.isInteger(id) || id <= 0) {
        return res.status(400).json({ ok: false, error: 'INVALID_ID' });
      }
      execSql(
        `UPDATE rx_templates SET name = ?, diagnosis = ?, medicines_json = ?, advice = ?, followup_days = ? WHERE id = ?`,
        [name, diagnosis, JSON.stringify(medicines), advice, followupDays, id]
      );
    } else {
      execSql(
        `INSERT INTO rx_templates (name, diagnosis, medicines_json, advice, followup_days) VALUES (?, ?, ?, ?, ?)`,
        [name, diagnosis, JSON.stringify(medicines), advice, followupDays]
      );
    }
    const templates = queryAll('SELECT * FROM rx_templates ORDER BY id DESC');
    const template = templates[0] || null;
    return res.json({ ok: true, template, templates });
  });

  app.delete('/api/rx-templates/:id', requireStaff(['OWNER', 'DOCTOR']), (req, res) => {
    ensureRxTemplatesTable();
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id <= 0) {
      return res.status(400).json({ ok: false, error: 'INVALID_ID' });
    }
    execSql('DELETE FROM rx_templates WHERE id = ?', [id]);
    const templates = queryAll('SELECT * FROM rx_templates ORDER BY id DESC');
    return res.json({ ok: true, templates });
  });

  // Doctor consultation
  app.get('/api/consult/:queueId', requireStaff(['OWNER', 'DOCTOR']), (req, res) => {
    const queueId = Number(req.params.queueId);
    if (!Number.isInteger(queueId) || queueId <= 0) {
      return res.status(400).json({ ok: false, error: 'INVALID_ID' });
    }
    const queueEntry = queryOne(
      `SELECT q.*, p.full_name, p.mobile, p.age, p.gender, p.allergies
       FROM queue_tokens q JOIN patients p ON p.id = q.patient_id WHERE q.id = ?`,
      [queueId]
    );
    if (!queueEntry) return res.json(null);
    const pastVisits = getEnrichedPatientVisits(queueEntry.patient_id);
    const existingRx = queryOne('SELECT * FROM prescriptions WHERE queue_id = ?', [queueId]);
    const medicines = queryAll('SELECT * FROM medicines ORDER BY name ASC');
    return res.json({ queueEntry, pastVisits, existingRx, medicines });
  });

  app.post('/api/consult/save', requireStaff(['OWNER', 'DOCTOR']), (req, res) => {
    try {
      const result = saveConsultationTx(adapter, req.body || {});
      const queueState = emitQueueUpdated();
      broadcastWs('stock:updated', result.medicines, true);
      return res.json({
        ok: true,
        rxId: result.rxId,
        prescription: result.prescription,
        medicineCharges: result.medicineCharges,
        queueState,
      });
    } catch (err) {
      return handleRuleError(res, err);
    }
  });

  // Pharmacy Stock
  app.get('/api/medicines', requireStaff(['OWNER', 'DOCTOR', 'PHARMACY']), (_req, res) => {
    res.json(queryAll('SELECT * FROM medicines ORDER BY name ASC'));
  });

  app.post('/api/medicines', requireStaff(['OWNER', 'DOCTOR', 'PHARMACY']), (req, res) => {
    const med = req.body || {};
    const name = String(med.name || '').trim().slice(0, 120);
    const batchNo = String(med.batch_no || '').trim().slice(0, 60);
    const expiryDate = med.expiry_date ? String(med.expiry_date).trim().slice(0, 20) : '';
    if (!name || !batchNo) {
      return res.status(400).json({ ok: false, error: 'INVALID_MEDICINE' });
    }
    if (expiryDate && !isValidIsoDate(expiryDate)) {
      return res.status(400).json({ ok: false, error: 'INVALID_DATE' });
    }
    const stockQty = Math.max(0, Math.min(1000000, Math.round(Number(med.stock_qty) || 0)));
    const minStock = Math.max(0, Math.min(100000, Math.round(Number(med.min_stock) || 15)));
    const mrp = Math.max(0, Math.min(1000000, Number(med.mrp) || 0));
    const unitsPerPack = Math.max(1, Math.min(1000, Math.round(Number(med.units_per_pack) || 1)));
    const supplier = String(med.supplier || '').trim().slice(0, 120);

    if (med.id) {
      const id = Number(med.id);
      if (!Number.isInteger(id) || id <= 0) {
        return res.status(400).json({ ok: false, error: 'INVALID_ID' });
      }
      execSql(
        `UPDATE medicines SET name = ?, batch_no = ?, expiry_date = ?, stock_qty = ?, min_stock = ?, mrp = ?, units_per_pack = ?, supplier = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?`,
        [name, batchNo, expiryDate, stockQty, minStock, mrp, unitsPerPack, supplier, id]
      );
    } else {
      execSql(
        `INSERT INTO medicines (name, batch_no, expiry_date, stock_qty, min_stock, mrp, units_per_pack, supplier) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        [name, batchNo, expiryDate, stockQty, minStock, mrp, unitsPerPack, supplier]
      );
    }
    const list = queryAll('SELECT * FROM medicines ORDER BY name ASC');
    broadcastWs('stock:updated', list, true);
    return res.json(list);
  });

  app.delete('/api/medicines/:id', requireStaff(['OWNER', 'PHARMACY']), (req, res) => {
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id <= 0) {
      return res.status(400).json({ ok: false, error: 'INVALID_ID' });
    }
    execSql('DELETE FROM medicines WHERE id = ?', [id]);
    const list = queryAll('SELECT * FROM medicines ORDER BY name ASC');
    broadcastWs('stock:updated', list, true);
    return res.json(list);
  });

  // Billing
  app.get('/api/bills/pending', requireStaff(['OWNER', 'RECEPTION', 'PHARMACY']), (_req, res) => {
    const today = getTodayIsoDate();
    const cfg = queryOne('SELECT consult_fee FROM clinic_config WHERE id = 1') || { consult_fee: 300 };
    const rows = queryAll(
      `SELECT q.id AS queue_id, q.token_number, q.visit_date, q.complaint, p.id AS patient_id, p.full_name, p.mobile,
              rx.id AS prescription_id, rx.diagnosis, rx.medicines_json, COALESCE(rx.medicine_charges, 0) AS medicine_charges
       FROM queue_tokens q
       JOIN patients p ON p.id = q.patient_id
       LEFT JOIN prescriptions rx ON rx.queue_id = q.id
       LEFT JOIN bills b ON b.queue_id = q.id AND (b.voided_at IS NULL OR b.voided_at = '')
       WHERE q.visit_date = ? AND q.status = 'COMPLETED' AND b.id IS NULL
       ORDER BY q.token_number ASC`,
      [today]
    );
    res.json(
      rows.map((r) => ({
        ...r,
        default_consult_fee: Number(cfg.consult_fee) || 300,
        medicine_charges: Number(r.medicine_charges) || 0,
      }))
    );
  });

  app.get('/api/bills/today', requireStaff(['OWNER', 'RECEPTION', 'PHARMACY']), (req, res) => {
    const rawDate = req.query.date ? String(req.query.date).trim() : '';
    if (rawDate && !isValidIsoDate(rawDate)) {
      return res.status(400).json({ ok: false, error: 'INVALID_DATE' });
    }
    const targetDate = rawDate || getTodayIsoDate();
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
    return res.json({
      bills,
      summary: {
        totalCollected: Math.round(totalCollected * 100) / 100,
        cashCollected: Math.round(cashCollected * 100) / 100,
        upiCollected: Math.round(upiCollected * 100) / 100,
        billsCount: bills.length,
      },
    });
  });

  app.post('/api/bills', requireStaff(['OWNER', 'RECEPTION', 'PHARMACY']), (req, res) => {
    try {
      const { bill } = createBillTx(adapter, req.body || {});
      const queueState = emitQueueUpdated();
      broadcastWs('billing:updated', bill, true);
      return res.json({ bill, queueState });
    } catch (err) {
      return handleRuleError(res, err);
    }
  });

  app.post('/api/bills/:id/void', requireStaff(['OWNER']), sensitiveRateLimit, (req, res) => {
    try {
      const bill = voidBillTx(adapter, req.params.id, req.body?.reason || '');
      recordSecurityAudit(execSql, 'BILL_VOIDED', {
        actorStaffId: req.staffUser.id,
        actorRole: req.staffUser.role,
        clientIp: getClientIp(req),
        detail: { billId: bill.id, reason: bill.void_reason },
      });
      const queueState = emitQueueUpdated();
      broadcastWs('billing:updated', bill, true);
      return res.json({ ok: true, bill, queueState });
    } catch (err) {
      return handleRuleError(res, err);
    }
  });

  // Follow-ups & Daily summary
  app.get('/api/followups', requireStaff(['OWNER', 'RECEPTION', 'DOCTOR']), (_req, res) => {
    const rows = queryAll(
      `SELECT rx.id, rx.patient_id, rx.visit_date, rx.diagnosis, rx.followup_days, rx.followup_date, rx.followup_reminded,
              p.full_name, p.mobile
       FROM prescriptions rx
       JOIN patients p ON p.id = rx.patient_id
       WHERE rx.followup_days > 0 AND rx.followup_date != ''
       ORDER BY rx.followup_date ASC, rx.id DESC`
    );
    res.json(rows);
  });

  app.post('/api/followups/remind', requireStaff(['OWNER', 'RECEPTION', 'DOCTOR']), (req, res) => {
    const rxId = Number(req.body?.rxId);
    if (!Number.isInteger(rxId) || rxId <= 0) return res.status(400).json({ ok: false, error: 'INVALID_ID' });
    execSql('UPDATE prescriptions SET followup_reminded = 1 WHERE id = ?', [rxId]);
    return res.json({ ok: true });
  });

  app.get('/api/summary', requireStaff(['OWNER', 'RECEPTION', 'DOCTOR']), (req, res) => {
    const rawDate = req.query.date ? String(req.query.date).trim() : '';
    if (rawDate && !isValidIsoDate(rawDate)) {
      return res.status(400).json({ ok: false, error: 'INVALID_DATE' });
    }
    const targetDate = rawDate || getTodayIsoDate();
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
    return res.json({
      date: targetDate,
      patientsSeen: seen ? seen.cnt : 0,
      prescriptionsCount: rxCount ? rxCount.cnt : 0,
      totalRevenue: Math.round(totalRevenue * 100) / 100,
      cashRevenue: Math.round(cashRevenue * 100) / 100,
      upiRevenue: Math.round(upiRevenue * 100) / 100,
    });
  });

  // Owner Analytics & Staff & Export & Backup
  app.get('/api/analytics', requireStaff(['OWNER']), (_req, res) => {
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
        // ignore
      }
    }
    const topMedicines = Object.entries(medCounts)
      .map(([name, count]) => ({ name, count }))
      .sort((a, b) => b.count - a.count)
      .slice(0, 8);

    const branchReports = queryAll('SELECT * FROM branch_reports ORDER BY id DESC');
    res.json({
      dailyFootfall7d,
      revenueSplit: { consultTotal, medTotal, cashTotal, upiTotal },
      topMedicines,
      branchReports,
    });
  });

  app.get('/api/reports/bills', requireStaff(['OWNER']), (_req, res) => {
    const bills = queryAll(
      `SELECT id, bill_date, consult_fee, medicine_charges, discount, total_amount, payment_mode
       FROM bills
       WHERE voided_at IS NULL OR voided_at = ''
       ORDER BY bill_date DESC, id DESC`
    );
    res.json(bills);
  });

  app.get('/api/search', requireStaff(['OWNER', 'DOCTOR', 'RECEPTION', 'PHARMACY']), (req, res) => {
    const role = String(req.staffUser?.role || '').toUpperCase();
    const rawQuery = String(req.query.q || '').trim().slice(0, 100).toLowerCase();
    const normalizedIdQuery = rawQuery.startsWith('#') ? rawQuery.slice(1).trim() : rawQuery;
    const limit = Math.max(1, Math.min(20, Number(req.query.limit) || (rawQuery ? 8 : 4)));

    const canPatients = role === 'OWNER' || role === 'DOCTOR' || role === 'RECEPTION';
    const canMedicines = role === 'OWNER' || role === 'DOCTOR' || role === 'PHARMACY';
    const canBills = role === 'OWNER' || role === 'RECEPTION' || role === 'PHARMACY';

    const scoreMatch = (fields, q) => {
      if (!q) return 1;
      let best = 0;
      for (const f of fields) {
        const text = String(f.value || '').toLowerCase();
        if (!text) continue;
        if (text === q) best = Math.max(best, f.weight + 100);
        else if (text.startsWith(q)) best = Math.max(best, f.weight + 50);
        else if (text.includes(q)) best = Math.max(best, f.weight);
      }
      return best;
    };

    let patients = [];
    let totalPatients = 0;
    if (canPatients) {
      const allPatients = queryAll(
        `SELECT p.*,
                (SELECT COUNT(*) FROM queue_tokens q WHERE q.patient_id = p.id) AS total_visits,
                (SELECT MAX(visit_date) FROM queue_tokens q WHERE q.patient_id = p.id) AS last_visit_date
         FROM patients p
         ORDER BY p.id DESC`
      );
      const q = normalizedIdQuery || rawQuery;
      const scored = allPatients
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
    if (canMedicines) {
      const allMeds = queryAll('SELECT * FROM medicines ORDER BY name ASC');
      const q = normalizedIdQuery || rawQuery;
      const scored = allMeds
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
    if (canBills) {
      const allBills = queryAll(
        `SELECT b.*, p.full_name, p.mobile
         FROM bills b
         JOIN patients p ON p.id = b.patient_id
         WHERE b.voided_at IS NULL OR b.voided_at = ''
         ORDER BY b.bill_date DESC, b.id DESC`
      );
      const q = rawQuery.startsWith('#') ? normalizedIdQuery || rawQuery : rawQuery;
      const scored = allBills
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
                  { value: String(b.total_amount), weight: 10 },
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

    return res.json({
      patients,
      medicines,
      bills,
      totals: {
        patients: totalPatients,
        medicines: totalMedicines,
        bills: totalBills,
      },
    });
  });

  app.post('/api/analytics/branch', requireStaff(['OWNER']), sensitiveRateLimit, (req, res) => {
    try {
      const jsonStr = String(req.body?.jsonStr || '{}');
      if (jsonStr.length > 256 * 1024) {
        return res.status(400).json({ ok: false, error: 'INVALID_JSON' });
      }
      const parsed = JSON.parse(jsonStr);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        return res.status(400).json({ ok: false, error: 'INVALID_JSON' });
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
      return res.json(queryAll('SELECT * FROM branch_reports ORDER BY id DESC'));
    } catch {
      return res.status(400).json({ ok: false, error: 'INVALID_JSON' });
    }
  });

  app.get('/api/staff', requireStaff(['OWNER']), (_req, res) => {
    res.json(queryAll('SELECT id, name, role, must_change_pin, created_at FROM staff ORDER BY id ASC'));
  });

  app.post('/api/staff', requireStaff(['OWNER']), sensitiveRateLimit, (req, res) => {
    const s = req.body || {};
    const name = String(s.name || '').trim().slice(0, 100);
    const role = ['OWNER', 'DOCTOR', 'RECEPTION', 'PHARMACY'].includes(s.role) ? s.role : 'RECEPTION';
    const rawPin = String(s.pin || '').trim();
    const staffId = s.id ? Number(s.id) : null;

    if (!name) {
      return res.status(400).json({ ok: false, error: 'INVALID_STAFF_INPUT' });
    }
    if (staffId !== null && (!Number.isInteger(staffId) || staffId <= 0)) {
      return res.status(400).json({ ok: false, error: 'INVALID_ID' });
    }
    if (!staffId || rawPin) {
      const check = validateNewPin(rawPin);
      if (!check.ok) {
        return res.status(400).json({ ok: false, error: check.error || 'PIN_TOO_WEAK' });
      }
      const others = staffId
        ? queryAll('SELECT id, pin FROM staff WHERE id != ?', [staffId])
        : queryAll('SELECT id, pin FROM staff');
      if (others.some((row) => verifyPin(check.pin, row.pin))) {
        return res.status(409).json({ ok: false, error: 'DUPLICATE_PIN' });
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
      actorStaffId: req.staffUser.id,
      actorRole: req.staffUser.role,
      clientIp: getClientIp(req),
      detail: { targetId: staffId || 'new', role },
    });
    return res.json(queryAll('SELECT id, name, role, must_change_pin, created_at FROM staff ORDER BY id ASC'));
  });

  app.delete('/api/staff/:id', requireStaff(['OWNER']), sensitiveRateLimit, (req, res) => {
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id <= 0) {
      return res.status(400).json({ ok: false, error: 'INVALID_ID' });
    }
    const target = queryOne('SELECT id, role FROM staff WHERE id = ?', [id]);
    if (target && target.role === 'OWNER') {
      const owners = queryOne("SELECT COUNT(*) AS cnt FROM staff WHERE role = 'OWNER'");
      if (owners && owners.cnt <= 1) return res.json({ ok: false, error: 'LAST_OWNER' });
    }
    execSql('DELETE FROM staff WHERE id = ?', [id]);
    execSql('UPDATE auth_sessions SET revoked_at = ? WHERE staff_id = ? AND revoked_at = 0', [Date.now(), id]);
    recordSecurityAudit(execSql, 'STAFF_DELETED', {
      actorStaffId: req.staffUser.id,
      actorRole: req.staffUser.role,
      clientIp: getClientIp(req),
      detail: { targetId: id },
    });
    return res.json({ ok: true, staff: queryAll('SELECT id, name, role, must_change_pin, created_at FROM staff ORDER BY id ASC') });
  });

  app.get('/api/export/:type', requireStaff(['OWNER']), (req, res) => {
    const type = String(req.params.type || '').trim();
    if (!['patients', 'prescriptions', 'stock', 'billing'].includes(type)) {
      return res.status(400).json({ ok: false, error: 'INVALID_EXPORT_TYPE' });
    }
    const stamp = getTodayIsoDate();
    let csv = '';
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
      const rows = queryAll('SELECT id, name, batch_no, expiry_date, stock_qty, min_stock, mrp, units_per_pack, supplier FROM medicines ORDER BY name ASC');
      csv = buildCsvWithBom(
        ['ID', 'Medicine Name', 'Batch No', 'Expiry Date', 'Stock Qty', 'Min Stock', 'MRP (INR)', 'Units/Pack', 'Supplier'],
        rows.map((r) => [r.id, r.name, r.batch_no, r.expiry_date, r.stock_qty, r.min_stock, r.mrp, r.units_per_pack || 1, r.supplier])
      );
    } else {
      const rows = queryAll(
        `SELECT b.id, b.bill_date, p.full_name, p.mobile, b.consult_fee, b.medicine_charges, b.discount, b.total_amount, b.payment_mode, b.voided_at, b.void_reason
         FROM bills b JOIN patients p ON p.id = b.patient_id ORDER BY b.id DESC`
      );
      csv = buildCsvWithBom(
        ['Bill ID', 'Date', 'Patient Name', 'Mobile', 'Consult Fee', 'Medicine Charges', 'Discount', 'Total Amount', 'Payment Mode', 'Voided At', 'Void Reason'],
        rows.map((r) => [r.id, r.bill_date, r.full_name, r.mobile, r.consult_fee, r.medicine_charges, r.discount, r.total_amount, r.payment_mode, r.voided_at || '', r.void_reason || ''])
      );
    }
    return res.json({ ok: true, filePath: `clinic-${type}-${stamp}.csv`, csv });
  });

  function buildBackupPayload(req, passphrase = '') {
    const bytes = typeof exportEncryptedBackupBytes === 'function'
      ? exportEncryptedBackupBytes(passphrase)
      : exportDbBytes();
    const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
    const isEncrypted = typeof exportEncryptedBackupBytes === 'function';
    recordSecurityAudit(execSql, 'BACKUP_EXPORTED', {
      actorStaffId: req.staffUser.id,
      actorRole: req.staffUser.role,
      clientIp: getClientIp(req),
      detail: { encrypted: isEncrypted, withPassphrase: Boolean(passphrase) },
    });
    return {
      ok: true,
      encrypted: isEncrypted,
      filename: `clinic-backup-${stamp}.${isEncrypted ? 'clinicbak' : 'db'}`,
      base64: Buffer.from(bytes).toString('base64'),
    };
  }

  app.get('/api/backup', requireStaff(['OWNER']), (req, res) => {
    res.json(buildBackupPayload(req, ''));
  });

  app.post('/api/backup', requireStaff(['OWNER']), (req, res) => {
    const passphrase = String(req.body?.passphrase || '').trim();
    res.json(buildBackupPayload(req, passphrase));
  });

  app.post('/api/restore', requireStaff(['OWNER']), sensitiveRateLimit, (req, res) => {
    const ip = getClientIp(req);
    try {
      const b64 = String(req.body?.base64 || '');
      const passphrase = String(req.body?.passphrase || '').trim();
      if (!b64) return res.status(400).json({ ok: false, error: 'NO_DATA' });
      const buf = Buffer.from(b64, 'base64');
      if (buf.length > MAX_RESTORE_BYTES) {
        logSecurityEvent('RESTORE_REJECTED_SIZE', { ip, bytes: buf.length });
        return res.status(413).json({ ok: false, error: 'FILE_TOO_LARGE' });
      }
      if (typeof restoreFromBuffer === 'function') {
        restoreFromBuffer(buf, passphrase);
      } else {
        replaceDbBytes(buf);
        runClinicMigrations(dbAdapter);
      }
      // Revoke pre-restore sessions on restored DB so stale tokens can't persist
      execSql('UPDATE auth_sessions SET revoked_at = ? WHERE revoked_at = 0', [Date.now()]);
      migrateStaffPins(queryAll, execSql);
      ensureInstallationCode(queryAll, queryOne, execSql, process.env.CLINIC_INSTALL_CODE || '');
      ensureRxHeaderColumns(queryAll, execSql);
      ensureRxTemplatesTable();
      emitQueueUpdated();
      emitConfigUpdated();
      clearSessionCookie(req, res);
      recordSecurityAudit(execSql, 'DB_RESTORED', {
        actorStaffId: req.staffUser.id,
        actorRole: req.staffUser.role,
        clientIp: ip,
      });
      return res.json({ ok: true });
    } catch (err) {
      const code = String(err?.message || 'INVALID_DB');
      logSecurityEvent('RESTORE_FAILED', { ip, code });
      const mapped = [
        'BACKUP_PASSPHRASE_REQUIRED',
        'INVALID_BACKUP_PASSPHRASE',
        'BACKUP_CHECKSUM_MISMATCH',
        'INVALID_BACKUP_FORMAT',
        'INVALID_DB',
      ].includes(code)
        ? code
        : 'INVALID_DB';
      return res.status(400).json({ ok: false, error: mapped });
    }
  });

  app.use('/api', (err, req, res, _next) => {
    if (err && (err.type === 'entity.parse.failed' || err instanceof SyntaxError)) {
      return res.status(400).json({ ok: false, error: 'INVALID_JSON' });
    }
    if (err && err.type === 'entity.too.large') {
      return res.status(413).json({ ok: false, error: 'PAYLOAD_TOO_LARGE' });
    }
    logSecurityEvent('API_UNHANDLED_ERROR', { ip: getClientIp(req), path: req.path });
    return res.status(500).json({ ok: false, error: 'SERVER_ERROR' });
  });

  return {
    getDeviceSummary,
    emitQueueUpdated,
    emitConfigUpdated,
    broadcastWs,
    getSetupClaimToken: () => setupClaimToken,
  };
}

module.exports = {
  applyOwnerPinReset,
  attachClinicSyncServer,
  buildCsvWithBom,
  buildCspHeader,
  createRelayPrefsManager,
  ensureInstallationCode,
  ensureRxHeaderColumns,
  escapeCsvCell,
  generateInstallationCode,
  getLanUrls,
  getTodayIsoDate,
  hasRequiredSqliteTables,
  hashPin,
  isAllowedOrigin,
  isLoopbackIp,
  isValidInstallationCode,
  isValidIsoDate,
  isValidLogoDataUrl,
  logSecurityEvent,
  migrateStaffPins,
  normalizeInstallationCode,
  normalizeRelayOrigin,
  recoverOwnerPinWithCode,
  sanitizeLogoDataUrl,
  sanitizePublicConfig,
  sanitizeQueueForPublic,
  securityHeadersMiddleware,
  verifyPin,
};
