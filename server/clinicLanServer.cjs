const crypto = require('crypto');
const os = require('os');
const express = require('express');
const { WebSocketServer } = require('ws');

const SESSION_SECRET = process.env.SESSION_SECRET || crypto.randomBytes(32).toString('hex');
const SESSION_TTL_HOURS = Math.max(1, Math.min(24, Number(process.env.SESSION_TTL_HOURS) || 8));
const TOKEN_TTL_MS = SESSION_TTL_HOURS * 60 * 60 * 1000;

const SAFE_LOGO_DATA_URL_RE = /^data:image\/(png|jpeg|webp);base64,[A-Za-z0-9+/=]+$/;
const MAX_LOGO_DATA_URL_LENGTH = 1_500_000;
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

function getTodayIsoDate() {
  const now = new Date();
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, '0');
  const d = String(now.getDate()).padStart(2, '0');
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

const INSTALL_CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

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
  if (!cols.includes('installation_code')) {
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
  if (!cols.includes('doctor_reg_no')) {
    execSql("ALTER TABLE clinic_config ADD COLUMN doctor_reg_no TEXT DEFAULT ''");
  }
  if (!cols.includes('rx_header_extra')) {
    execSql("ALTER TABLE clinic_config ADD COLUMN rx_header_extra TEXT DEFAULT ''");
  }
  if (!cols.includes('signature_data_url')) {
    execSql("ALTER TABLE clinic_config ADD COLUMN signature_data_url TEXT DEFAULT ''");
  }
  if (!cols.includes('rx_footer_note')) {
    execSql("ALTER TABLE clinic_config ADD COLUMN rx_footer_note TEXT DEFAULT ''");
  }
  const rxCols = queryAll('PRAGMA table_info(prescriptions)').map((c) => c.name);
  if (rxCols.length > 0 && !rxCols.includes('rx_note')) {
    execSql("ALTER TABLE prescriptions ADD COLUMN rx_note TEXT DEFAULT ''");
  }
}

function applyOwnerPinReset(queryAll, queryOne, execSql, newPin) {
  const cleanPin = String(newPin || '').trim();
  if (!/^\d{4,6}$/.test(cleanPin)) {
    return { ok: false, error: 'INVALID_PIN_FORMAT' };
  }
  const nonOwners = queryAll("SELECT id, name, role, pin FROM staff WHERE role != 'OWNER'");
  if (nonOwners.some((row) => verifyPin(cleanPin, row.pin))) {
    return { ok: false, error: 'DUPLICATE_PIN' };
  }
  const hashed = hashPin(cleanPin);
  const owner = queryOne("SELECT id, name, role FROM staff WHERE role = 'OWNER' ORDER BY id ASC LIMIT 1");
  if (owner) {
    execSql('UPDATE staff SET pin = ? WHERE id = ?', [hashed, owner.id]);
    return { ok: true, action: 'updated', ownerId: owner.id, ownerName: owner.name };
  }
  execSql("INSERT INTO staff (name, role, pin) VALUES ('Clinic Owner', 'OWNER', ?)", [hashed]);
  const inserted = queryOne("SELECT id, name, role FROM staff WHERE role = 'OWNER' ORDER BY id DESC LIMIT 1");
  return {
    ok: true,
    action: 'inserted',
    ownerId: inserted ? inserted.id : null,
    ownerName: inserted ? inserted.name : 'Clinic Owner',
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

function hashPin(pin) {
  const clean = String(pin || '').trim();
  const salt = crypto.randomBytes(16).toString('hex');
  const derived = crypto.scryptSync(clean, salt, 64).toString('hex');
  return `scrypt$${salt}$${derived}`;
}

function verifyPin(pin, storedValue) {
  const clean = String(pin || '').trim();
  const stored = String(storedValue || '');
  if (!clean || !stored) return false;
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
  // Legacy plaintext comparison using constant-time SHA-256 digest compare
  const a = crypto.createHash('sha256').update(clean).digest();
  const b = crypto.createHash('sha256').update(stored).digest();
  return crypto.timingSafeEqual(a, b);
}

function migrateStaffPins(queryAll, execSql) {
  const rows = queryAll('SELECT id, pin FROM staff');
  for (const row of rows) {
    if (row.pin && !String(row.pin).startsWith('scrypt$')) {
      execSql('UPDATE staff SET pin = ? WHERE id = ?', [hashPin(String(row.pin)), row.id]);
    }
  }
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

function buildCspHeader(isProd) {
  const scriptSrc = isProd
    ? "script-src 'self' 'wasm-unsafe-eval'"
    : "script-src 'self' 'unsafe-inline' 'wasm-unsafe-eval'";
  return [
    "default-src 'self'",
    scriptSrc,
    "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
    "font-src 'self' https://fonts.gstatic.com data:",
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
    const isHttps = Boolean(req.secure || String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim() === 'https');
    if (isHttps) {
      res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
    }
    next();
  };
}

function getClientIp(req) {
  const xff = req.headers?.['x-forwarded-for'];
  if (typeof xff === 'string' && xff.trim()) {
    return xff.split(',')[0].trim();
  }
  return req.ip || req.socket?.remoteAddress || 'unknown';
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
  if (isElectron && (origin === 'file://' || origin === 'null')) return true;
  const cleanOrigin = String(origin).trim().replace(/\/+$/, '');
  const configured = parseConfiguredOrigins();
  if (configured.has(cleanOrigin)) return true;

  let parsedOrigin;
  try {
    parsedOrigin = new URL(cleanOrigin);
  } catch {
    return false;
  }

  const forwardedHost = String(req.headers?.['x-forwarded-host'] || '').split(',')[0].trim();
  const reqHost = forwardedHost || String(req.headers?.host || '').trim();
  if (reqHost && parsedOrigin.host.toLowerCase() === reqHost.toLowerCase()) {
    return true;
  }
  return false;
}

function getLanUrls(port) {
  const urls = [];
  const nets = os.networkInterfaces();
  for (const name of Object.keys(nets)) {
    for (const net of nets[name] || []) {
      const isV4 = net.family === 'IPv4' || net.family === 4;
      if (isV4 && !net.internal && net.address) {
        urls.push(`http://${net.address}:${port}`);
      }
    }
  }
  return Array.from(new Set(urls));
}

function sanitizeQueueForPublic(queueState) {
  if (!queueState) return null;
  const stripEntry = (e) =>
    e
      ? {
          id: e.id,
          token_number: e.token_number,
          visit_date: e.visit_date,
          full_name: e.full_name,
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

function attachClinicSyncServer(app, httpServer, dbAdapter, options = {}) {
  const { queryAll, queryOne, execSql, exportDbBytes, replaceDbBytes, getDataInfo, port = 3000, isElectron = false } = dbAdapter;

  if (typeof app.disable === 'function') {
    app.disable('x-powered-by');
  }

  migrateStaffPins(queryAll, execSql);
  ensureInstallationCode(queryAll, queryOne, execSql, process.env.CLINIC_INSTALL_CODE || '');
  ensureRxHeaderColumns(queryAll, execSql);

  const revokedTokens = new Map(); // jti -> exp
  const loginFailures = new Map(); // ip -> { count, resetAt, lockedUntil }
  const apiRateBuckets = new Map(); // key -> { count, resetAt }

  function checkRateLimit(store, key, maxRequests, windowMs) {
    const now = Date.now();
    const existing = store.get(key);
    if (!existing || existing.resetAt <= now) {
      const next = { count: 1, resetAt: now + windowMs };
      store.set(key, next);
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

  function signSessionToken(user) {
    const jti = crypto.randomUUID();
    const now = Date.now();
    const payload = {
      id: Number(user.id),
      name: String(user.name || ''),
      role: String(user.role || 'RECEPTION'),
      jti,
      iat: now,
      exp: now + TOKEN_TTL_MS,
    };
    const encoded = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
    const sig = crypto.createHmac('sha256', SESSION_SECRET).update(encoded).digest('base64url');
    return `${encoded}.${sig}`;
  }

  function verifySessionToken(authHeader) {
    if (!authHeader || typeof authHeader !== 'string') return null;
    const match = authHeader.match(/^Bearer\s+([A-Za-z0-9_-]+\.[A-Za-z0-9_-]+)$/);
    if (!match) return null;
    const [encoded, sig] = match[1].split('.');
    if (!encoded || !sig) return null;
    const expected = crypto.createHmac('sha256', SESSION_SECRET).update(encoded).digest('base64url');
    const a = Buffer.from(sig);
    const b = Buffer.from(expected);
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
    try {
      const payload = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8'));
      if (!payload || !payload.exp || payload.exp < Date.now()) return null;
      if (payload.jti && revokedTokens.has(payload.jti)) return null;
      const liveStaff = queryOne('SELECT id, name, role FROM staff WHERE id = ?', [Number(payload.id)]);
      if (!liveStaff || liveStaff.role !== payload.role) return null;
      return {
        id: Number(liveStaff.id),
        name: String(liveStaff.name || ''),
        role: String(liveStaff.role),
        jti: payload.jti || null,
        exp: payload.exp,
      };
    } catch {
      return null;
    }
  }

  app.use(securityHeadersMiddleware());

  // Strict CORS + Origin CSRF protection on /api/*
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
      res.setHeader('Vary', 'Origin');
      res.setHeader('Access-Control-Allow-Methods', 'GET, POST, DELETE, OPTIONS');
      res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, X-Requested-With');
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

  app.use('/api', express.json({ limit: '15mb' }));

  const wss = new WebSocketServer({ noServer: true, maxPayload: 64 * 1024 });
  httpServer.on('upgrade', (request, socket, head) => {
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
  const clientMeta = new Map();

  function getDeviceSummary() {
    let pc = 0;
    let tv = 0;
    let mobile = 0;
    const devices = [];
    for (const [ws, meta] of clientMeta.entries()) {
      if (ws.readyState !== 1) continue;
      if (meta.deviceType === 'TV') tv += 1;
      else if (meta.deviceType === 'MOBILE') mobile += 1;
      else pc += 1;
      devices.push({
        id: meta.id,
        deviceType: meta.deviceType,
        role: meta.role || null,
        connectedAt: meta.connectedAt,
      });
    }
    return { pc, tv, mobile, total: pc + tv + mobile, devices };
  }

  function broadcastWs(type, payload, authenticatedOnly = false) {
    const msg = JSON.stringify({ type, payload, ts: Date.now() });
    for (const [ws, meta] of clientMeta.entries()) {
      if (ws.readyState !== 1) continue;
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

  function emitQueueUpdated(extraAnnounce = null) {
    const fullState = getQueueState();
    const publicState = sanitizeQueueForPublic(fullState);
    for (const [ws, meta] of clientMeta.entries()) {
      if (ws.readyState !== 1) continue;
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
    if (extraAnnounce) {
      broadcastWs('tv:announce', {
        token_number: extraAnnounce.token_number,
        full_name: extraAnnounce.full_name || '',
        force: Boolean(extraAnnounce.force),
      });
    }
    options.onQueueChanged?.(fullState);
    return fullState;
  }

  function emitConfigUpdated() {
    const staffCfg = getConfig(false);
    const publicCfg = sanitizePublicConfig(staffCfg);
    for (const [ws, meta] of clientMeta.entries()) {
      if (ws.readyState !== 1) continue;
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
    options.onConfigChanged?.(staffCfg);
    return staffCfg;
  }

  wss.on('connection', (ws) => {
    const meta = {
      id: crypto.randomUUID(),
      deviceType: 'PC',
      role: null,
      user: null,
      connectedAt: new Date().toISOString(),
    };
    clientMeta.set(ws, meta);
    broadcastWs('devices:presence', getDeviceSummary(), true);

    ws.on('message', (raw) => {
      try {
        const msg = JSON.parse(String(raw || '{}'));
        if (msg.type === 'hello') {
          const dt = String(msg.deviceType || 'PC').toUpperCase();
          meta.deviceType = ['PC', 'TV', 'MOBILE'].includes(dt) ? dt : 'PC';
          if (msg.token) {
            const verified = verifySessionToken(`Bearer ${msg.token}`);
            if (verified) {
              meta.user = verified;
              meta.role = verified.role;
            } else {
              meta.user = null;
              meta.role = null;
            }
          } else {
            meta.user = null;
            meta.role = null;
          }
          broadcastWs('devices:presence', getDeviceSummary(), true);
        }
      } catch {
        // ignore malformed client frame
      }
    });

    ws.on('close', () => {
      clientMeta.delete(ws);
      broadcastWs('devices:presence', getDeviceSummary(), true);
    });
  });

  const keepAlive = setInterval(() => {
    const now = Date.now();
    for (const [jti, exp] of revokedTokens.entries()) {
      if (exp < now) revokedTokens.delete(jti);
    }
    for (const [ip, rec] of loginFailures.entries()) {
      if (rec.resetAt <= now && (!rec.lockedUntil || rec.lockedUntil <= now)) {
        loginFailures.delete(ip);
      }
    }
    for (const [key, rec] of apiRateBuckets.entries()) {
      if (rec.resetAt <= now) apiRateBuckets.delete(key);
    }
    for (const [ws] of clientMeta.entries()) {
      if (ws.readyState === 1) {
        try {
          ws.ping();
        } catch {
          // ignore
        }
      }
    }
  }, 25000);
  httpServer.on('close', () => clearInterval(keepAlive));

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
    const cntRow = queryOne('SELECT COUNT(*) AS cnt FROM rx_templates');
    if (!existing || !cntRow || Number(cntRow.cnt) === 0) {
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

  function requireStaff(allowedRoles = null) {
    return (req, res, next) => {
      const user = verifySessionToken(req.headers.authorization);
      if (!user) {
        logSecurityEvent('UNAUTHORIZED_API_ACCESS', { ip: getClientIp(req), method: req.method, path: req.path });
        return res.status(401).json({ ok: false, error: 'UNAUTHORIZED' });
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

  // Minimal public bootstrap for TV (?tv=1), Patient QR (?token=N), and Staff Login screen
  app.get('/api/public/bootstrap', (_req, res) => {
    const config = sanitizePublicConfig(getConfig(false));
    const queueState = sanitizeQueueForPublic(getQueueState());
    res.json({
      ok: true,
      config,
      queueState,
    });
  });

  app.get('/api/config', requireStaff(['OWNER', 'RECEPTION', 'DOCTOR', 'PHARMACY']), (req, res) => {
    const includePrivate = req.staffUser.role === 'OWNER';
    return res.json(getConfig(includePrivate));
  });

  app.get('/api/network-info', requireStaff(['OWNER', 'RECEPTION', 'DOCTOR', 'PHARMACY']), (req, res) => {
    const lanUrls = getLanUrls(port);
    const reqHost = req.get('host');
    const reqProto = req.headers['x-forwarded-proto'] || req.protocol || 'http';
    const currentOrigin = reqHost ? `${reqProto}://${reqHost}` : null;
    res.json({
      ok: true,
      isElectron,
      port,
      lanUrls,
      currentOrigin,
      devices: getDeviceSummary(),
    });
  });

  app.post('/api/auth/login', (req, res) => {
    const ip = getClientIp(req);
    const now = Date.now();
    const failState = loginFailures.get(ip);
    if (failState && failState.lockedUntil && failState.lockedUntil > now) {
      const retryAfterSeconds = Math.max(1, Math.ceil((failState.lockedUntil - now) / 1000));
      res.setHeader('Retry-After', String(retryAfterSeconds));
      logSecurityEvent('AUTH_LOCKED_ATTEMPT', { ip });
      return res.status(429).json({ ok: false, error: 'RATE_LIMITED', retryAfterSeconds });
    }

    const pin = String(req.body?.pin || '').trim();
    if (!/^\d{4,6}$/.test(pin)) {
      recordLoginFailure(ip);
      return res.status(400).json({ ok: false, error: 'INVALID_PIN_FORMAT' });
    }

    const staffRows = queryAll('SELECT id, name, role, pin FROM staff ORDER BY id ASC');
    let matchedUser = null;
    for (const row of staffRows) {
      if (verifyPin(pin, row.pin)) {
        matchedUser = { id: row.id, name: row.name, role: row.role };
        if (!String(row.pin || '').startsWith('scrypt$')) {
          execSql('UPDATE staff SET pin = ? WHERE id = ?', [hashPin(pin), row.id]);
        }
        break;
      }
    }

    if (!matchedUser) {
      const locked = recordLoginFailure(ip);
      if (locked) {
        res.setHeader('Retry-After', String(locked));
        return res.status(429).json({ ok: false, error: 'RATE_LIMITED', retryAfterSeconds: locked });
      }
      return res.status(401).json({ ok: false, error: 'INVALID_PIN' });
    }

    loginFailures.delete(ip);
    const token = signSessionToken(matchedUser);
    return res.json({ ok: true, user: matchedUser, token });
  });

  function recordLoginFailure(ip) {
    const now = Date.now();
    const windowMs = 15 * 60 * 1000;
    const prev = loginFailures.get(ip);
    const state = !prev || prev.resetAt <= now ? { count: 0, resetAt: now + windowMs, lockedUntil: 0 } : prev;
    state.count += 1;
    if (state.count >= 5) {
      state.lockedUntil = now + windowMs;
      loginFailures.set(ip, state);
      logSecurityEvent('AUTH_LOCKOUT', { ip, attempts: state.count });
      return Math.ceil(windowMs / 1000);
    }
    loginFailures.set(ip, state);
    logSecurityEvent('AUTH_FAILED', { ip, attempts: state.count });
    return 0;
  }

  app.post('/api/auth/logout', (req, res) => {
    const user = verifySessionToken(req.headers.authorization);
    if (user && user.jti) {
      revokedTokens.set(user.jti, user.exp);
      for (const [, meta] of clientMeta.entries()) {
        if (meta.user && meta.user.jti === user.jti) {
          meta.user = null;
          meta.role = null;
        }
      }
      broadcastWs('devices:presence', getDeviceSummary(), true);
      logSecurityEvent('AUTH_LOGOUT', { ip: getClientIp(req), role: user.role });
    }
    return res.json({ ok: true });
  });

  app.post('/api/auth/setup', sensitiveRateLimit, (req, res) => {
    const currentCfg = getConfig(false);
    const isFirstRun = !currentCfg || Number(currentCfg.is_setup_complete) === 0;
    if (!isFirstRun) {
      const user = verifySessionToken(req.headers.authorization);
      if (!user || user.role !== 'OWNER') {
        logSecurityEvent('FORBIDDEN_SETUP_ATTEMPT', { ip: getClientIp(req) });
        return res.status(403).json({ ok: false, error: 'OWNER_REQUIRED' });
      }
    }
    const p = req.body || {};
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
    const existingCode = ensureInstallationCode(queryAll, queryOne, execSql, process.env.CLINIC_INSTALL_CODE || '');
    ensureRxHeaderColumns(queryAll, execSql);
    execSql(
      `UPDATE clinic_config SET
        clinic_name_en = ?, clinic_name_mr = ?, doctor_name_en = ?, doctor_name_mr = ?,
        doctor_reg_no = ?, rx_header_extra = ?, rx_footer_note = ?,
        phone = ?, address = ?, consult_fee = ?, avg_consult_mins = ?, logo_data_url = ?, signature_data_url = ?,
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
        existingCode || generateInstallationCode(),
        p.is_setup_complete ? 1 : 0,
      ]
    );
    emitConfigUpdated();
    return res.json(getConfig(true));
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
    const payload = req.body || {};
    const mobile = String(payload.mobile || '').trim();
    const fullName = String(payload.full_name || '').trim().slice(0, 120);
    const age = Math.max(0, Math.min(130, Math.round(Number(payload.age) || 0)));
    const gender = ['Male', 'Female', 'Other'].includes(payload.gender) ? payload.gender : 'Male';
    const allergies = String(payload.allergies || '').trim().slice(0, 250);
    const complaint = String(payload.complaint || '').trim().slice(0, 250);

    if (!/^[6-9]\d{9}$/.test(mobile)) {
      return res.status(400).json({ ok: false, error: 'INVALID_MOBILE' });
    }
    if (!fullName) {
      return res.status(400).json({ ok: false, error: 'NAME_REQUIRED' });
    }

    let patient = queryOne('SELECT * FROM patients WHERE mobile = ?', [mobile]);
    if (patient) {
      execSql('UPDATE patients SET full_name = ?, age = ?, gender = ?, allergies = ? WHERE id = ?', [
        fullName,
        age,
        gender,
        allergies,
        patient.id,
      ]);
      patient = queryOne('SELECT * FROM patients WHERE id = ?', [patient.id]);
    } else {
      execSql('INSERT INTO patients (mobile, full_name, age, gender, allergies) VALUES (?, ?, ?, ?, ?)', [
        mobile,
        fullName,
        age,
        gender,
        allergies,
      ]);
      patient = queryOne('SELECT * FROM patients WHERE mobile = ?', [mobile]);
    }

    const today = getTodayIsoDate();
    const maxRow = queryOne('SELECT COALESCE(MAX(token_number), 0) AS max_tok FROM queue_tokens WHERE visit_date = ?', [today]);
    const nextToken = (maxRow ? Number(maxRow.max_tok) : 0) + 1;

    execSql(
      `INSERT INTO queue_tokens (patient_id, token_number, visit_date, complaint, status) VALUES (?, ?, ?, ?, 'WAITING')`,
      [patient.id, nextToken, today, complaint]
    );
    const createdQueue = queryOne(
      `SELECT q.*, p.full_name, p.mobile, p.age, p.gender, p.allergies
       FROM queue_tokens q JOIN patients p ON p.id = q.patient_id
       WHERE q.visit_date = ? AND q.token_number = ?`,
      [today, nextToken]
    );
    const queueState = emitQueueUpdated();
    return res.json({ token: createdQueue, patient, queueState });
  });

  app.post('/api/queue/call-next', requireStaff(['OWNER', 'RECEPTION', 'DOCTOR']), (req, res) => {
    const today = getTodayIsoDate();
    const targetQueueId = req.body?.targetQueueId ? Number(req.body.targetQueueId) : null;
    if (targetQueueId !== null && (!Number.isInteger(targetQueueId) || targetQueueId <= 0)) {
      return res.status(400).json({ ok: false, error: 'INVALID_ID' });
    }
    const currentServing = queryOne("SELECT * FROM queue_tokens WHERE visit_date = ? AND status = 'SERVING'", [today]);
    if (currentServing) {
      execSql("UPDATE queue_tokens SET status = 'COMPLETED', completed_at = CURRENT_TIMESTAMP WHERE id = ?", [currentServing.id]);
    }
    const nextWaiting = targetQueueId
      ? queryOne('SELECT * FROM queue_tokens WHERE id = ?', [targetQueueId])
      : queryOne("SELECT * FROM queue_tokens WHERE visit_date = ? AND status = 'WAITING' ORDER BY token_number ASC LIMIT 1", [today]);
    if (nextWaiting) {
      execSql("UPDATE queue_tokens SET status = 'SERVING', called_at = CURRENT_TIMESTAMP WHERE id = ?", [nextWaiting.id]);
    }
    const queueState = emitQueueUpdated(nextWaiting ? { token_number: nextWaiting.token_number } : null);
    return res.json(queueState);
  });

  app.post('/api/queue/skip', requireStaff(['OWNER', 'RECEPTION', 'DOCTOR']), (req, res) => {
    const queueId = Number(req.body?.queueId);
    if (!Number.isInteger(queueId) || queueId <= 0) return res.status(400).json({ ok: false, error: 'INVALID_ID' });
    execSql("UPDATE queue_tokens SET status = 'SKIPPED' WHERE id = ?", [queueId]);
    return res.json(emitQueueUpdated());
  });

  app.post('/api/queue/requeue', requireStaff(['OWNER', 'RECEPTION', 'DOCTOR']), (req, res) => {
    const queueId = Number(req.body?.queueId);
    if (!Number.isInteger(queueId) || queueId <= 0) return res.status(400).json({ ok: false, error: 'INVALID_ID' });
    execSql("UPDATE queue_tokens SET status = 'WAITING' WHERE id = ?", [queueId]);
    return res.json(emitQueueUpdated());
  });

  app.post('/api/queue/complete', requireStaff(['OWNER', 'RECEPTION', 'DOCTOR']), (req, res) => {
    const queueId = Number(req.body?.queueId);
    if (!Number.isInteger(queueId) || queueId <= 0) return res.status(400).json({ ok: false, error: 'INVALID_ID' });
    execSql("UPDATE queue_tokens SET status = 'COMPLETED', completed_at = CURRENT_TIMESTAMP WHERE id = ?", [queueId]);
    return res.json(emitQueueUpdated());
  });

  app.post('/api/queue/select-serving', requireStaff(['OWNER', 'RECEPTION', 'DOCTOR']), (req, res) => {
    const queueId = Number(req.body?.queueId);
    if (!Number.isInteger(queueId) || queueId <= 0) return res.status(400).json({ ok: false, error: 'INVALID_ID' });
    const today = getTodayIsoDate();
    const active = queryAll("SELECT id FROM queue_tokens WHERE visit_date = ? AND status = 'SERVING'", [today]);
    for (const row of active) {
      if (row.id !== queueId) {
        execSql("UPDATE queue_tokens SET status = 'WAITING' WHERE id = ?", [row.id]);
      }
    }
    execSql("UPDATE queue_tokens SET status = 'SERVING', called_at = CURRENT_TIMESTAMP WHERE id = ?", [queueId]);
    return res.json(emitQueueUpdated());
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
        id: target.id,
        token_number: target.token_number,
        full_name: target.full_name,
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
    const payload = req.body || {};
    const queueId = Number(payload.queue_id);
    const patientId = Number(payload.patient_id);
    if (!Number.isInteger(queueId) || queueId <= 0 || !Number.isInteger(patientId) || patientId <= 0) {
      return res.status(400).json({ ok: false, error: 'INVALID_PAYLOAD' });
    }
    const patientExists = queryOne('SELECT id FROM patients WHERE id = ?', [patientId]);
    const queueExists = queryOne('SELECT id FROM queue_tokens WHERE id = ?', [queueId]);
    if (!patientExists || !queueExists) {
      return res.status(404).json({ ok: false, error: 'RECORD_NOT_FOUND' });
    }

    const today = getTodayIsoDate();
    const visitDate = isValidIsoDate(payload.visit_date) ? String(payload.visit_date).trim() : today;
    const followupDays = Math.max(0, Math.min(365, Math.round(Number(payload.followup_days) || 0)));
    let followupDate = '';
    if (followupDays > 0) {
      const dt = new Date(`${visitDate}T00:00:00`);
      dt.setDate(dt.getDate() + followupDays);
      const y = dt.getFullYear();
      const m = String(dt.getMonth() + 1).padStart(2, '0');
      const d = String(dt.getDate()).padStart(2, '0');
      followupDate = `${y}-${m}-${d}`;
    }

    let medicineCharges = 0;
    const rawMeds = Array.isArray(payload.medicines) ? payload.medicines.slice(0, 50) : [];
    const rxMeds = rawMeds
      .filter((item) => item && typeof item === 'object' && String(item.medicine_name || '').trim())
      .map((item) => ({
        medicine_name: String(item.medicine_name).trim().slice(0, 120),
        dosage: String(item.dosage || '1-0-1').trim().slice(0, 40) || '1-0-1',
        timing: String(item.timing || 'after_food').trim().slice(0, 40) || 'after_food',
        duration_days: Math.max(1, Math.min(365, Math.round(Number(item.duration_days) || 1))),
        qty: Math.max(1, Math.min(500, Math.round(Number(item.qty) || 1))),
      }));

    for (const item of rxMeds) {
      const medRow = queryOne('SELECT * FROM medicines WHERE LOWER(name) = LOWER(?) LIMIT 1', [item.medicine_name]);
      if (medRow) {
        const newQty = Math.max(0, Number(medRow.stock_qty) - item.qty);
        execSql('UPDATE medicines SET stock_qty = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?', [newQty, medRow.id]);
        medicineCharges += Math.max(0, Number(medRow.mrp) || 0);
      }
    }
    medicineCharges = Math.round(medicineCharges * 100) / 100;

    const existingRx = queryOne('SELECT id FROM prescriptions WHERE queue_id = ?', [queueId]);
    let rxId;
    const bp = String(payload.bp || '').trim().slice(0, 30);
    const pulse = String(payload.pulse || '').trim().slice(0, 30);
    const temp = String(payload.temp || '').trim().slice(0, 30);
    const weight = String(payload.weight || '').trim().slice(0, 30);
    const spo2 = String(payload.spo2 || '').trim().slice(0, 30);
    const diagnosis = String(payload.diagnosis || '').trim().slice(0, 300);
    const advice = String(payload.advice || '').trim().slice(0, 600);
    const rxNote = String(payload.rx_note || '').trim().slice(0, 600);

    if (existingRx) {
      execSql(
        `UPDATE prescriptions SET visit_date = ?, bp = ?, pulse = ?, temp = ?, weight = ?, spo2 = ?, diagnosis = ?,
         medicines_json = ?, advice = ?, rx_note = ?, followup_days = ?, followup_date = ?, medicine_charges = ?
         WHERE id = ?`,
        [visitDate, bp, pulse, temp, weight, spo2, diagnosis, JSON.stringify(rxMeds), advice, rxNote, followupDays, followupDate, medicineCharges, existingRx.id]
      );
      rxId = existingRx.id;
    } else {
      execSql(
        `INSERT INTO prescriptions (queue_id, patient_id, visit_date, bp, pulse, temp, weight, spo2, diagnosis, medicines_json, advice, rx_note, followup_days, followup_date, medicine_charges)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [queueId, patientId, visitDate, bp, pulse, temp, weight, spo2, diagnosis, JSON.stringify(rxMeds), advice, rxNote, followupDays, followupDate, medicineCharges]
      );
      const inserted = queryOne('SELECT id FROM prescriptions WHERE queue_id = ? ORDER BY id DESC LIMIT 1', [queueId]);
      rxId = inserted ? inserted.id : null;
    }

    execSql("UPDATE queue_tokens SET status = 'COMPLETED', completed_at = CURRENT_TIMESTAMP WHERE id = ?", [queueId]);
    const prescription = queryOne('SELECT * FROM prescriptions WHERE id = ?', [rxId]);
    const queueState = emitQueueUpdated();
    broadcastWs('stock:updated', queryAll('SELECT * FROM medicines ORDER BY name ASC'), true);
    return res.json({ ok: true, rxId, prescription, medicineCharges, queueState });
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
    const supplier = String(med.supplier || '').trim().slice(0, 120);

    if (med.id) {
      const id = Number(med.id);
      if (!Number.isInteger(id) || id <= 0) {
        return res.status(400).json({ ok: false, error: 'INVALID_ID' });
      }
      execSql(
        `UPDATE medicines SET name = ?, batch_no = ?, expiry_date = ?, stock_qty = ?, min_stock = ?, mrp = ?, supplier = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?`,
        [name, batchNo, expiryDate, stockQty, minStock, mrp, supplier, id]
      );
    } else {
      execSql(
        `INSERT INTO medicines (name, batch_no, expiry_date, stock_qty, min_stock, mrp, supplier) VALUES (?, ?, ?, ?, ?, ?, ?)`,
        [name, batchNo, expiryDate, stockQty, minStock, mrp, supplier]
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
              rx.id AS prescription_id, rx.diagnosis, COALESCE(rx.medicine_charges, 0) AS medicine_charges
       FROM queue_tokens q
       JOIN patients p ON p.id = q.patient_id
       LEFT JOIN prescriptions rx ON rx.queue_id = q.id
       LEFT JOIN bills b ON b.queue_id = q.id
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
    const payload = req.body || {};
    const patientId = Number(payload.patient_id);
    if (!Number.isInteger(patientId) || patientId <= 0) {
      return res.status(400).json({ ok: false, error: 'INVALID_PATIENT' });
    }
    const patientExists = queryOne('SELECT id FROM patients WHERE id = ?', [patientId]);
    if (!patientExists) {
      return res.status(404).json({ ok: false, error: 'INVALID_PATIENT' });
    }
    const today = getTodayIsoDate();
    const consultFee = Math.max(0, Math.min(1000000, Number(payload.consult_fee) || 0));
    const medicineCharges = Math.max(0, Math.min(1000000, Number(payload.medicine_charges) || 0));
    const discount = Math.max(0, Math.min(1000000, Number(payload.discount) || 0));
    const totalAmount = Math.max(0, Math.round((consultFee + medicineCharges - discount) * 100) / 100);
    const paymentMode = payload.payment_mode === 'UPI / Card' ? 'UPI / Card' : 'Cash';
    const queueId = payload.queue_id ? Number(payload.queue_id) : null;
    const rxId = payload.prescription_id ? Number(payload.prescription_id) : null;

    execSql(
      `INSERT INTO bills (queue_id, prescription_id, patient_id, bill_date, consult_fee, medicine_charges, discount, total_amount, payment_mode)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [queueId, rxId, patientId, today, consultFee, medicineCharges, discount, totalAmount, paymentMode]
    );
    if (queueId) {
      execSql("UPDATE queue_tokens SET status = 'BILLED' WHERE id = ?", [queueId]);
    }
    const latest = queryOne(
      `SELECT b.*, p.full_name, p.mobile FROM bills b JOIN patients p ON p.id = b.patient_id ORDER BY b.id DESC LIMIT 1`
    );
    const queueState = emitQueueUpdated();
    broadcastWs('billing:updated', latest, true);
    return res.json({ bill: latest, queueState });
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
    return res.json({
      date: targetDate,
      patientsSeen: seen ? seen.cnt : 0,
      prescriptionsCount: rxCount ? rxCount.cnt : 0,
      totalRevenue,
      cashRevenue,
      upiRevenue,
    });
  });

  // Owner Analytics & Staff & Export & Backup
  app.get('/api/analytics', requireStaff(['OWNER']), (_req, res) => {
    const dailyFootfall7d = [];
    for (let i = 6; i >= 0; i -= 1) {
      const dt = new Date();
      dt.setDate(dt.getDate() - i);
      const y = dt.getFullYear();
      const m = String(dt.getMonth() + 1).padStart(2, '0');
      const d = String(dt.getDate()).padStart(2, '0');
      const iso = `${y}-${m}-${d}`;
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
    res.json(queryAll('SELECT id, name, role, created_at FROM staff ORDER BY id ASC'));
  });

  app.post('/api/staff', requireStaff(['OWNER']), sensitiveRateLimit, (req, res) => {
    const s = req.body || {};
    const name = String(s.name || '').trim().slice(0, 100);
    const role = ['OWNER', 'DOCTOR', 'RECEPTION', 'PHARMACY'].includes(s.role) ? s.role : 'RECEPTION';
    const pin = String(s.pin || '').trim();
    const staffId = s.id ? Number(s.id) : null;

    if (!name) {
      return res.status(400).json({ ok: false, error: 'INVALID_STAFF_INPUT' });
    }
    if (staffId !== null && (!Number.isInteger(staffId) || staffId <= 0)) {
      return res.status(400).json({ ok: false, error: 'INVALID_ID' });
    }
    if (!staffId && !/^\d{4,6}$/.test(pin)) {
      return res.status(400).json({ ok: false, error: 'INVALID_STAFF_INPUT' });
    }
    if (staffId && pin && !/^\d{4,6}$/.test(pin)) {
      return res.status(400).json({ ok: false, error: 'INVALID_STAFF_INPUT' });
    }

    if (pin) {
      const others = staffId
        ? queryAll('SELECT id, pin FROM staff WHERE id != ?', [staffId])
        : queryAll('SELECT id, pin FROM staff');
      if (others.some((row) => verifyPin(pin, row.pin))) {
        return res.status(409).json({ ok: false, error: 'DUPLICATE_PIN' });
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
    logSecurityEvent('STAFF_UPDATED', { ip: getClientIp(req), targetId: staffId || 'new', role });
    return res.json(queryAll('SELECT id, name, role, created_at FROM staff ORDER BY id ASC'));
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
    logSecurityEvent('STAFF_DELETED', { ip: getClientIp(req), targetId: id });
    return res.json({ ok: true, staff: queryAll('SELECT id, name, role, created_at FROM staff ORDER BY id ASC') });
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
    return res.json({ ok: true, filePath: `clinic-${type}-${stamp}.csv`, csv });
  });

  app.get('/api/backup', requireStaff(['OWNER']), (_req, res) => {
    const bytes = exportDbBytes();
    const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
    res.json({
      ok: true,
      filename: `clinic-backup-${stamp}.db`,
      base64: Buffer.from(bytes).toString('base64'),
    });
  });

  app.post('/api/restore', requireStaff(['OWNER']), sensitiveRateLimit, (req, res) => {
    try {
      const b64 = String(req.body?.base64 || '');
      if (!b64) return res.status(400).json({ ok: false, error: 'NO_DATA' });
      const buf = Buffer.from(b64, 'base64');
      if (buf.length > MAX_RESTORE_BYTES) {
        logSecurityEvent('RESTORE_REJECTED_SIZE', { ip: getClientIp(req), bytes: buf.length });
        return res.status(413).json({ ok: false, error: 'FILE_TOO_LARGE' });
      }
      if (buf.length < 16 || buf.subarray(0, 15).toString('utf8') !== 'SQLite format 3') {
        logSecurityEvent('RESTORE_REJECTED_FORMAT', { ip: getClientIp(req) });
        return res.status(400).json({ ok: false, error: 'INVALID_DB' });
      }
      replaceDbBytes(buf);
      migrateStaffPins(queryAll, execSql);
      ensureInstallationCode(queryAll, queryOne, execSql, process.env.CLINIC_INSTALL_CODE || '');
      ensureRxHeaderColumns(queryAll, execSql);
      ensureRxTemplatesTable();
      emitQueueUpdated();
      emitConfigUpdated();
      logSecurityEvent('DB_RESTORED', { ip: getClientIp(req) });
      return res.json({ ok: true });
    } catch {
      logSecurityEvent('RESTORE_FAILED', { ip: getClientIp(req) });
      return res.status(400).json({ ok: false, error: 'INVALID_DB' });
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
  };
}

module.exports = {
  applyOwnerPinReset,
  attachClinicSyncServer,
  buildCsvWithBom,
  ensureInstallationCode,
  ensureRxHeaderColumns,
  escapeCsvCell,
  generateInstallationCode,
  getLanUrls,
  getTodayIsoDate,
  hasRequiredSqliteTables,
  hashPin,
  isValidInstallationCode,
  isValidIsoDate,
  isValidLogoDataUrl,
  logSecurityEvent,
  migrateStaffPins,
  normalizeInstallationCode,
  sanitizeLogoDataUrl,
  sanitizeQueueForPublic,
  securityHeadersMiddleware,
  verifyPin,
};
