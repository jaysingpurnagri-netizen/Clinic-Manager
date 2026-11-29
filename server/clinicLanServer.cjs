const crypto = require('crypto');
const os = require('os');
const express = require('express');
const { WebSocketServer } = require('ws');

const SESSION_SECRET = process.env.SESSION_SECRET || crypto.randomBytes(32).toString('hex');
const TOKEN_TTL_MS = 24 * 60 * 60 * 1000;

function getTodayIsoDate() {
  const now = new Date();
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, '0');
  const d = String(now.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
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

function signSessionToken(user) {
  const payload = {
    id: Number(user.id),
    name: String(user.name || ''),
    role: String(user.role || 'RECEPTION'),
    exp: Date.now() + TOKEN_TTL_MS,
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
    return { id: payload.id, name: payload.name, role: payload.role };
  } catch {
    return null;
  }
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

function attachClinicSyncServer(app, httpServer, dbAdapter, options = {}) {
  const { queryAll, queryOne, execSql, exportDbBytes, replaceDbBytes, getDataInfo, port = 3000, isElectron = false } = dbAdapter;

  app.use(express.json({ limit: '15mb' }));

  const wss = new WebSocketServer({ noServer: true });
  httpServer.on('upgrade', (request, socket, head) => {
    let pathname = '';
    try {
      pathname = new URL(request.url || '/', 'http://localhost').pathname;
    } catch {
      pathname = '';
    }
    if (pathname === '/ws') {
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

  function broadcastWs(type, payload) {
    const msg = JSON.stringify({ type, payload, ts: Date.now() });
    for (const [ws] of clientMeta.entries()) {
      if (ws.readyState === 1) {
        try {
          ws.send(msg);
        } catch {
          // ignore closed socket
        }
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

  function getConfig() {
    const cfg = queryOne('SELECT * FROM clinic_config WHERE id = 1');
    const info = getDataInfo ? getDataInfo() : {};
    return cfg ? { ...cfg, ...info } : null;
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
      broadcastWs('tv:announce', extraAnnounce);
    }
    options.onQueueChanged?.(fullState);
    return fullState;
  }

  function emitConfigUpdated() {
    const cfg = getConfig();
    broadcastWs('config:updated', cfg);
    options.onConfigChanged?.(cfg);
    return cfg;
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
    broadcastWs('devices:presence', getDeviceSummary());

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
            }
          } else {
            meta.user = null;
            meta.role = null;
          }
          broadcastWs('devices:presence', getDeviceSummary());
        }
      } catch {
        // ignore malformed client frame
      }
    });

    ws.on('close', () => {
      clientMeta.delete(ws);
      broadcastWs('devices:presence', getDeviceSummary());
    });
  });

  const keepAlive = setInterval(() => {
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

  function requireStaff(allowedRoles = null) {
    return (req, res, next) => {
      const user = verifySessionToken(req.headers.authorization);
      if (!user) {
        return res.status(401).json({ ok: false, error: 'UNAUTHORIZED' });
      }
      if (Array.isArray(allowedRoles) && !allowedRoles.includes(user.role)) {
        return res.status(403).json({ ok: false, error: 'FORBIDDEN' });
      }
      req.staffUser = user;
      return next();
    };
  }

  // Public bootstrap for TV (?tv=1), Patient QR (?token=N), and Staff Login screen
  app.get('/api/public/bootstrap', (_req, res) => {
    const config = getConfig();
    const queueState = sanitizeQueueForPublic(getQueueState());
    res.json({
      ok: true,
      config,
      queueState,
      devices: getDeviceSummary(),
    });
  });

  app.get('/api/network-info', (req, res) => {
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
    const pin = String(req.body?.pin || '').trim();
    if (!/^\d{4,6}$/.test(pin)) {
      return res.status(400).json({ ok: false, error: 'INVALID_PIN_FORMAT' });
    }
    const user = queryOne('SELECT id, name, role FROM staff WHERE pin = ?', [pin]);
    if (!user) {
      return res.status(401).json({ ok: false, error: 'INVALID_PIN' });
    }
    const token = signSessionToken(user);
    return res.json({ ok: true, user, token });
  });

  app.post('/api/auth/setup', (req, res) => {
    const currentCfg = getConfig();
    const isFirstRun = !currentCfg || Number(currentCfg.is_setup_complete) === 0;
    if (!isFirstRun) {
      const user = verifySessionToken(req.headers.authorization);
      if (!user || user.role !== 'OWNER') {
        return res.status(403).json({ ok: false, error: 'OWNER_REQUIRED' });
      }
    }
    const p = req.body || {};
    if (!String(p.clinic_name_en || '').trim() || !String(p.doctor_name_en || '').trim()) {
      return res.status(400).json({ ok: false, error: 'CLINIC_AND_DOCTOR_REQUIRED' });
    }
    execSql(
      `UPDATE clinic_config SET
        clinic_name_en = ?, clinic_name_mr = ?, doctor_name_en = ?, doctor_name_mr = ?,
        phone = ?, address = ?, consult_fee = ?, avg_consult_mins = ?, logo_data_url = ?, is_setup_complete = ?
      WHERE id = 1`,
      [
        String(p.clinic_name_en || '').trim(),
        String(p.clinic_name_mr || '').trim(),
        String(p.doctor_name_en || '').trim(),
        String(p.doctor_name_mr || '').trim(),
        String(p.phone || '').trim(),
        String(p.address || '').trim(),
        Math.max(0, Number(p.consult_fee) || 300),
        Math.max(1, Number(p.avg_consult_mins) || 10),
        String(p.logo_data_url || ''),
        p.is_setup_complete ? 1 : 0,
      ]
    );
    const updated = emitConfigUpdated();
    return res.json(updated);
  });

  // Full queue for authenticated staff
  app.get('/api/queue/full', requireStaff(['OWNER', 'RECEPTION', 'DOCTOR', 'PHARMACY']), (_req, res) => {
    res.json(getQueueState());
  });

  app.get('/api/patients/lookup', requireStaff(['OWNER', 'RECEPTION', 'DOCTOR']), (req, res) => {
    const mobile = String(req.query.mobile || '').trim();
    if (!mobile) return res.json(null);
    const patient = queryOne('SELECT * FROM patients WHERE mobile = ?', [mobile]);
    if (!patient) return res.json(null);
    const pastVisits = queryAll(
      `SELECT id, visit_date, diagnosis, bp, pulse, temp, weight, spo2, medicines_json, advice, followup_days
       FROM prescriptions WHERE patient_id = ? ORDER BY id DESC`,
      [patient.id]
    );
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
    const fullName = String(payload.full_name || '').trim();
    const age = Number(payload.age) || 0;
    const gender = ['Male', 'Female', 'Other'].includes(payload.gender) ? payload.gender : 'Male';
    const allergies = String(payload.allergies || '').trim();
    const complaint = String(payload.complaint || '').trim();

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
    if (!queueId) return res.status(400).json({ ok: false, error: 'INVALID_ID' });
    execSql("UPDATE queue_tokens SET status = 'SKIPPED' WHERE id = ?", [queueId]);
    return res.json(emitQueueUpdated());
  });

  app.post('/api/queue/requeue', requireStaff(['OWNER', 'RECEPTION', 'DOCTOR']), (req, res) => {
    const queueId = Number(req.body?.queueId);
    if (!queueId) return res.status(400).json({ ok: false, error: 'INVALID_ID' });
    execSql("UPDATE queue_tokens SET status = 'WAITING' WHERE id = ?", [queueId]);
    return res.json(emitQueueUpdated());
  });

  app.post('/api/queue/complete', requireStaff(['OWNER', 'RECEPTION', 'DOCTOR']), (req, res) => {
    const queueId = Number(req.body?.queueId);
    if (!queueId) return res.status(400).json({ ok: false, error: 'INVALID_ID' });
    execSql("UPDATE queue_tokens SET status = 'COMPLETED', completed_at = CURRENT_TIMESTAMP WHERE id = ?", [queueId]);
    return res.json(emitQueueUpdated());
  });

  app.post('/api/queue/select-serving', requireStaff(['OWNER', 'RECEPTION', 'DOCTOR']), (req, res) => {
    const queueId = Number(req.body?.queueId);
    if (!queueId) return res.status(400).json({ ok: false, error: 'INVALID_ID' });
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
    const visits = queryAll('SELECT * FROM prescriptions WHERE patient_id = ? ORDER BY id DESC', [patientId]);
    res.json(visits);
  });

  app.post('/api/tv/announce', requireStaff(['OWNER', 'RECEPTION', 'DOCTOR']), (req, res) => {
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

  // Doctor consultation
  app.get('/api/consult/:queueId', requireStaff(['OWNER', 'DOCTOR']), (req, res) => {
    const queueId = Number(req.params.queueId);
    const queueEntry = queryOne(
      `SELECT q.*, p.full_name, p.mobile, p.age, p.gender, p.allergies
       FROM queue_tokens q JOIN patients p ON p.id = q.patient_id WHERE q.id = ?`,
      [queueId]
    );
    if (!queueEntry) return res.json(null);
    const pastVisits = queryAll('SELECT * FROM prescriptions WHERE patient_id = ? ORDER BY id DESC', [queueEntry.patient_id]);
    const existingRx = queryOne('SELECT * FROM prescriptions WHERE queue_id = ?', [queueId]);
    const medicines = queryAll('SELECT * FROM medicines ORDER BY name ASC');
    return res.json({ queueEntry, pastVisits, existingRx, medicines });
  });

  app.post('/api/consult/save', requireStaff(['OWNER', 'DOCTOR']), (req, res) => {
    const payload = req.body || {};
    const queueId = Number(payload.queue_id);
    const patientId = Number(payload.patient_id);
    if (!queueId || !patientId) return res.status(400).json({ ok: false, error: 'INVALID_PAYLOAD' });

    const today = getTodayIsoDate();
    const followupDays = Math.max(0, Number(payload.followup_days) || 0);
    let followupDate = '';
    if (followupDays > 0) {
      const dt = new Date();
      dt.setDate(dt.getDate() + followupDays);
      const y = dt.getFullYear();
      const m = String(dt.getMonth() + 1).padStart(2, '0');
      const d = String(dt.getDate()).padStart(2, '0');
      followupDate = `${y}-${m}-${d}`;
    }

    let medicineCharges = 0;
    const rxMeds = Array.isArray(payload.medicines) ? payload.medicines : [];
    for (const item of rxMeds) {
      const medName = String(item.medicine_name || '').trim();
      if (!medName) continue;
      const medRow = queryOne('SELECT * FROM medicines WHERE LOWER(name) = LOWER(?) LIMIT 1', [medName]);
      if (medRow) {
        const qtyToDeduct = Math.max(1, Number(item.qty) || 1);
        const newQty = Math.max(0, Number(medRow.stock_qty) - qtyToDeduct);
        execSql('UPDATE medicines SET stock_qty = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?', [newQty, medRow.id]);
        medicineCharges += (Number(medRow.mrp) || 0) * (qtyToDeduct / 10);
      }
    }
    medicineCharges = Math.round(medicineCharges);

    const existingRx = queryOne('SELECT id FROM prescriptions WHERE queue_id = ?', [queueId]);
    let rxId;
    if (existingRx) {
      execSql(
        `UPDATE prescriptions SET bp = ?, pulse = ?, temp = ?, weight = ?, spo2 = ?, diagnosis = ?,
         medicines_json = ?, advice = ?, followup_days = ?, followup_date = ?, medicine_charges = ?
         WHERE id = ?`,
        [
          String(payload.bp || ''),
          String(payload.pulse || ''),
          String(payload.temp || ''),
          String(payload.weight || ''),
          String(payload.spo2 || ''),
          String(payload.diagnosis || ''),
          JSON.stringify(rxMeds),
          String(payload.advice || ''),
          followupDays,
          followupDate,
          medicineCharges,
          existingRx.id,
        ]
      );
      rxId = existingRx.id;
    } else {
      execSql(
        `INSERT INTO prescriptions (queue_id, patient_id, visit_date, bp, pulse, temp, weight, spo2, diagnosis, medicines_json, advice, followup_days, followup_date, medicine_charges)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          queueId,
          patientId,
          today,
          String(payload.bp || ''),
          String(payload.pulse || ''),
          String(payload.temp || ''),
          String(payload.weight || ''),
          String(payload.spo2 || ''),
          String(payload.diagnosis || ''),
          JSON.stringify(rxMeds),
          String(payload.advice || ''),
          followupDays,
          followupDate,
          medicineCharges,
        ]
      );
      const inserted = queryOne('SELECT id FROM prescriptions WHERE queue_id = ? ORDER BY id DESC LIMIT 1', [queueId]);
      rxId = inserted ? inserted.id : null;
    }

    execSql("UPDATE queue_tokens SET status = 'COMPLETED', completed_at = CURRENT_TIMESTAMP WHERE id = ?", [queueId]);
    const prescription = queryOne('SELECT * FROM prescriptions WHERE id = ?', [rxId]);
    const queueState = emitQueueUpdated();
    broadcastWs('stock:updated', queryAll('SELECT * FROM medicines ORDER BY name ASC'));
    return res.json({ ok: true, rxId, prescription, medicineCharges, queueState });
  });

  // Pharmacy Stock
  app.get('/api/medicines', requireStaff(['OWNER', 'DOCTOR', 'PHARMACY']), (_req, res) => {
    res.json(queryAll('SELECT * FROM medicines ORDER BY name ASC'));
  });

  app.post('/api/medicines', requireStaff(['OWNER', 'DOCTOR', 'PHARMACY']), (req, res) => {
    const med = req.body || {};
    if (!String(med.name || '').trim() || !String(med.batch_no || '').trim()) {
      return res.status(400).json({ ok: false, error: 'INVALID_MEDICINE' });
    }
    if (med.id) {
      execSql(
        `UPDATE medicines SET name = ?, batch_no = ?, expiry_date = ?, stock_qty = ?, min_stock = ?, mrp = ?, supplier = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?`,
        [
          String(med.name).trim(),
          String(med.batch_no).trim(),
          String(med.expiry_date || ''),
          Math.max(0, Number(med.stock_qty) || 0),
          Math.max(0, Number(med.min_stock) || 15),
          Math.max(0, Number(med.mrp) || 0),
          String(med.supplier || '').trim(),
          Number(med.id),
        ]
      );
    } else {
      execSql(
        `INSERT INTO medicines (name, batch_no, expiry_date, stock_qty, min_stock, mrp, supplier) VALUES (?, ?, ?, ?, ?, ?, ?)`,
        [
          String(med.name).trim(),
          String(med.batch_no).trim(),
          String(med.expiry_date || ''),
          Math.max(0, Number(med.stock_qty) || 0),
          Math.max(0, Number(med.min_stock) || 15),
          Math.max(0, Number(med.mrp) || 0),
          String(med.supplier || '').trim(),
        ]
      );
    }
    const list = queryAll('SELECT * FROM medicines ORDER BY name ASC');
    broadcastWs('stock:updated', list);
    return res.json(list);
  });

  app.delete('/api/medicines/:id', requireStaff(['OWNER', 'PHARMACY']), (req, res) => {
    execSql('DELETE FROM medicines WHERE id = ?', [Number(req.params.id)]);
    const list = queryAll('SELECT * FROM medicines ORDER BY name ASC');
    broadcastWs('stock:updated', list);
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
    const targetDate = String(req.query.date || getTodayIsoDate());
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
    res.json({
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
    const today = getTodayIsoDate();
    const consultFee = Math.max(0, Number(payload.consult_fee) || 0);
    const medicineCharges = Math.max(0, Number(payload.medicine_charges) || 0);
    const discount = Math.max(0, Number(payload.discount) || 0);
    const totalAmount = Math.max(0, consultFee + medicineCharges - discount);
    const paymentMode = payload.payment_mode === 'UPI / Card' ? 'UPI / Card' : 'Cash';
    const queueId = payload.queue_id ? Number(payload.queue_id) : null;

    execSql(
      `INSERT INTO bills (queue_id, prescription_id, patient_id, bill_date, consult_fee, medicine_charges, discount, total_amount, payment_mode)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        queueId,
        payload.prescription_id ? Number(payload.prescription_id) : null,
        Number(payload.patient_id),
        today,
        consultFee,
        medicineCharges,
        discount,
        totalAmount,
        paymentMode,
      ]
    );
    if (queueId) {
      execSql("UPDATE queue_tokens SET status = 'BILLED' WHERE id = ?", [queueId]);
    }
    const latest = queryOne(
      `SELECT b.*, p.full_name, p.mobile FROM bills b JOIN patients p ON p.id = b.patient_id ORDER BY b.id DESC LIMIT 1`
    );
    const queueState = emitQueueUpdated();
    broadcastWs('billing:updated', latest);
    return res.json({ bill: latest, queueState });
  });

  // Follow-ups & Daily summary
  app.get('/api/followups', requireStaff(['OWNER', 'RECEPTION', 'DOCTOR']), (_req, res) => {
    const rows = queryAll(
      `SELECT rx.id, rx.visit_date, rx.diagnosis, rx.followup_days, rx.followup_date, rx.followup_reminded,
              p.full_name, p.mobile
       FROM prescriptions rx
       JOIN patients p ON p.id = rx.patient_id
       WHERE rx.followup_days > 0
       ORDER BY rx.followup_date ASC, rx.id DESC`
    );
    res.json(rows);
  });

  app.post('/api/followups/remind', requireStaff(['OWNER', 'RECEPTION', 'DOCTOR']), (req, res) => {
    const rxId = Number(req.body?.rxId);
    if (!rxId) return res.status(400).json({ ok: false });
    execSql('UPDATE prescriptions SET followup_reminded = 1 WHERE id = ?', [rxId]);
    return res.json({ ok: true });
  });

  app.get('/api/summary', requireStaff(['OWNER', 'RECEPTION', 'DOCTOR']), (req, res) => {
    const targetDate = String(req.query.date || getTodayIsoDate());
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
    res.json({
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

  app.post('/api/analytics/branch', requireStaff(['OWNER']), (req, res) => {
    try {
      const jsonStr = String(req.body?.jsonStr || '{}');
      const parsed = JSON.parse(jsonStr);
      execSql(
        'INSERT INTO branch_reports (branch_name, report_date, total_patients, total_revenue, raw_json) VALUES (?, ?, ?, ?, ?)',
        [
          String(parsed.branch_name || 'Branch Clinic'),
          String(parsed.report_date || getTodayIsoDate()),
          Number(parsed.total_patients) || 0,
          Number(parsed.total_revenue) || 0,
          jsonStr,
        ]
      );
      return res.json(queryAll('SELECT * FROM branch_reports ORDER BY id DESC'));
    } catch {
      return res.status(400).json({ ok: false, error: 'INVALID_JSON' });
    }
  });

  app.get('/api/staff', requireStaff(['OWNER']), (_req, res) => {
    res.json(queryAll('SELECT id, name, role, pin, created_at FROM staff ORDER BY id ASC'));
  });

  app.post('/api/staff', requireStaff(['OWNER']), (req, res) => {
    const s = req.body || {};
    const name = String(s.name || '').trim();
    const role = ['OWNER', 'DOCTOR', 'RECEPTION', 'PHARMACY'].includes(s.role) ? s.role : 'RECEPTION';
    const pin = String(s.pin || '').trim();
    if (!name || !/^\d{4,6}$/.test(pin)) {
      return res.status(400).json({ ok: false, error: 'INVALID_STAFF_INPUT' });
    }
    if (s.id) {
      execSql('UPDATE staff SET name = ?, role = ?, pin = ? WHERE id = ?', [name, role, pin, Number(s.id)]);
    } else {
      execSql('INSERT INTO staff (name, role, pin) VALUES (?, ?, ?)', [name, role, pin]);
    }
    return res.json(queryAll('SELECT id, name, role, pin, created_at FROM staff ORDER BY id ASC'));
  });

  app.delete('/api/staff/:id', requireStaff(['OWNER']), (req, res) => {
    const id = Number(req.params.id);
    const target = queryOne('SELECT * FROM staff WHERE id = ?', [id]);
    if (target && target.role === 'OWNER') {
      const owners = queryOne("SELECT COUNT(*) AS cnt FROM staff WHERE role = 'OWNER'");
      if (owners && owners.cnt <= 1) return res.json({ ok: false, error: 'LAST_OWNER' });
    }
    execSql('DELETE FROM staff WHERE id = ?', [id]);
    return res.json({ ok: true, staff: queryAll('SELECT id, name, role, pin, created_at FROM staff ORDER BY id ASC') });
  });

  app.get('/api/export/:type', requireStaff(['OWNER']), (req, res) => {
    const type = String(req.params.type || 'billing');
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
    res.json({ ok: true, filePath: `clinic-${type}-${stamp}.csv`, csv });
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

  app.post('/api/restore', requireStaff(['OWNER']), (req, res) => {
    try {
      const b64 = String(req.body?.base64 || '');
      if (!b64) return res.status(400).json({ ok: false, error: 'NO_DATA' });
      const buf = Buffer.from(b64, 'base64');
      replaceDbBytes(buf);
      emitQueueUpdated();
      emitConfigUpdated();
      return res.json({ ok: true });
    } catch {
      return res.status(400).json({ ok: false, error: 'INVALID_DB' });
    }
  });

  return {
    getDeviceSummary,
    emitQueueUpdated,
    emitConfigUpdated,
    broadcastWs,
  };
}

module.exports = {
  attachClinicSyncServer,
  getLanUrls,
  getTodayIsoDate,
  sanitizeQueueForPublic,
};
