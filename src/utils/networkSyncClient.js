import { classifyServerProbeResponse, getTodayIsoDate, isExplicitTvRoute } from './clinicLogic';

const DEVICE_STORAGE_KEY = 'clinic_paired_device_v1';
const TV_PINNED_STORAGE_KEY = 'clinic_tv_pinned_v1';

export function isTvDevicePinned() {
  if (typeof window === 'undefined') return false;
  try {
    return window.localStorage.getItem(TV_PINNED_STORAGE_KEY) === '1';
  } catch {
    return false;
  }
}

export function setTvDevicePinned(enabled) {
  if (typeof window === 'undefined') return;
  try {
    if (enabled) window.localStorage.setItem(TV_PINNED_STORAGE_KEY, '1');
    else window.localStorage.removeItem(TV_PINNED_STORAGE_KEY);
  } catch {
    // ignore storage errors
  }
  sendWsHello();
}

let authToken = null;
let pairedCredential = null;
let cachedTvToken = null;
let lastBootstrap = null;
let serverProbePromise = null;
let serverReachable = false;
let staticHostDetected = false;
let wsInstance = null;
let wsReconnectTimer = null;
let wsCustomOrigin = null;
let connectionStatus = 'offline'; // 'connected' | 'reconnecting' | 'offline'

const queueListeners = new Set();
const configListeners = new Set();
const deviceListeners = new Set();
const announceListeners = new Set();
const stockListeners = new Set();
const unauthorizedListeners = new Set();
const connectionStatusListeners = new Set();

function loadStoredDeviceCredential() {
  if (pairedCredential) return pairedCredential;
  if (typeof window === 'undefined') return null;
  try {
    const raw = window.localStorage.getItem(DEVICE_STORAGE_KEY);
    if (raw && raw.includes(':')) {
      pairedCredential = raw.trim();
      return pairedCredential;
    }
  } catch {
    // ignore storage errors
  }
  return null;
}

export function savePairedDeviceCredential(deviceId, deviceSecret) {
  const val = deviceId && deviceSecret ? `${deviceId}:${deviceSecret}` : null;
  pairedCredential = val;
  if (typeof window !== 'undefined') {
    try {
      if (val) window.localStorage.setItem(DEVICE_STORAGE_KEY, val);
      else window.localStorage.removeItem(DEVICE_STORAGE_KEY);
    } catch {
      // ignore
    }
  }
  sendWsHello();
  return val;
}

export function clearPairedDeviceCredential() {
  return savePairedDeviceCredential(null, null);
}

function setConnectionStatus(next) {
  if (connectionStatus === next) return;
  connectionStatus = next;
  connectionStatusListeners.forEach((cb) => cb(connectionStatus));
}

export function getConnectionStatus() {
  return connectionStatus;
}

function detectDeviceType() {
  if (typeof window === 'undefined') return 'PC';
  const params = new URLSearchParams(window.location.search);
  if (params.get('token')) return 'MOBILE';
  if (isExplicitTvRoute(window.location.pathname, window.location.search)) return 'TV';
  if (!params.get('setup') && !params.get('install') && !params.get('demo') && isTvDevicePinned()) return 'TV';
  return 'PC';
}

function sendWsHello() {
  if (!wsInstance || wsInstance.readyState !== WebSocket.OPEN) return;
  try {
    wsInstance.send(
      JSON.stringify({
        type: 'hello',
        deviceType: detectDeviceType(),
        token: authToken,
        deviceCredential: loadStoredDeviceCredential(),
        tvToken: cachedTvToken,
      })
    );
  } catch {
    // ignore
  }
}

function triggerDownload(filename, content, mimeType) {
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

export function getAuthToken() {
  return authToken;
}

export function setAuthToken(token) {
  authToken = token || null;
  sendWsHello();
}

export function setTvToken(token) {
  if (token && token !== cachedTvToken) {
    cachedTvToken = token;
    sendWsHello();
  }
}

export function connectSyncWebSocket(customOrigin = null) {
  if (typeof window === 'undefined' || typeof WebSocket === 'undefined') return;
  if (customOrigin) wsCustomOrigin = customOrigin;
  const originToUse = customOrigin || wsCustomOrigin;
  if (wsInstance && (wsInstance.readyState === WebSocket.OPEN || wsInstance.readyState === WebSocket.CONNECTING)) {
    return;
  }

  let wsUrl = '';
  if (originToUse) {
    wsUrl = originToUse.replace(/^http/, 'ws') + '/ws';
  } else {
    const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
    wsUrl = `${proto}//${window.location.host}/ws`;
  }

  const wasReconnect = connectionStatus === 'reconnecting';
  try {
    wsInstance = new WebSocket(wsUrl);
  } catch {
    setConnectionStatus('reconnecting');
    return;
  }

  wsInstance.onopen = () => {
    if (wsReconnectTimer) {
      clearTimeout(wsReconnectTimer);
      wsReconnectTimer = null;
    }
    setConnectionStatus('connected');
    sendWsHello();
    if (wasReconnect) {
      serverClinicAPI.getQueueState().then((qState) => {
        if (qState && !qState.error) {
          queueListeners.forEach((cb) => cb(qState));
        }
      }).catch(() => {});
    }
  };

  wsInstance.onmessage = (event) => {
    try {
      const msg = JSON.parse(event.data);
      if (!msg?.type) return;
      if (msg.type === 'queue:updated') {
        queueListeners.forEach((cb) => cb(msg.payload));
      } else if (msg.type === 'config:updated') {
        configListeners.forEach((cb) => cb(msg.payload));
      } else if (msg.type === 'devices:presence') {
        deviceListeners.forEach((cb) => cb(msg.payload));
      } else if (msg.type === 'tv:announce') {
        announceListeners.forEach((cb) => cb(msg.payload));
      } else if (msg.type === 'stock:updated') {
        stockListeners.forEach((cb) => cb(msg.payload));
      }
    } catch {
      // ignore malformed frames
    }
  };

  wsInstance.onclose = (evt) => {
    wsInstance = null;
    if (evt?.code === 4403) {
      clearPairedDeviceCredential();
      authToken = null;
      unauthorizedListeners.forEach((cb) => cb());
    } else if (evt?.code === 4401 && detectDeviceType() !== 'PC') {
      serverClinicAPI.getBootstrapState().catch(() => {});
    }
    setConnectionStatus('reconnecting');
    if (!wsReconnectTimer) {
      wsReconnectTimer = setTimeout(() => {
        wsReconnectTimer = null;
        connectSyncWebSocket(originToUse);
      }, 2500);
    }
  };

  wsInstance.onerror = () => {
    // onclose will schedule reconnect
  };
}

async function attemptBootstrapProbe(timeoutMs = 10000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const devCred = loadStoredDeviceCredential();
    const res = await fetch('/api/public/bootstrap', {
      signal: controller.signal,
      cache: 'no-store',
      headers: {
        Accept: 'application/json',
        ...(devCred ? { 'X-Clinic-Device': devCred } : {}),
      },
    });
    const contentType = res.headers.get('content-type') || '';
    const outcome = classifyServerProbeResponse({
      status: res.status,
      contentType,
      previouslyReachable: serverReachable,
    });
    if (outcome === 'server' && res.ok) {
      const data = await res.json();
      return { outcome: 'server', data };
    }
    return { outcome, data: null };
  } catch {
    return {
      outcome: classifyServerProbeResponse({
        networkError: true,
        previouslyReachable: serverReachable,
      }),
      data: null,
    };
  } finally {
    clearTimeout(timer);
  }
}

export async function probeServerAvailable() {
  if (typeof window === 'undefined' || window.clinicAPI?.isElectron) return false;
  if (serverReachable) return true;
  if (staticHostDetected) return false;
  if (serverProbePromise) return serverProbePromise;

  serverProbePromise = (async () => {
    let result = await attemptBootstrapProbe(10000);
    if (result.outcome === 'retry') {
      await new Promise((resolve) => setTimeout(resolve, 450));
      result = await attemptBootstrapProbe(10000);
    }

    if (result.outcome === 'server' && result.data) {
      lastBootstrap = result.data;
      if (result.data?.tvToken) cachedTvToken = result.data.tvToken;
      serverReachable = true;
      connectSyncWebSocket();
      return true;
    }

    if (result.outcome === 'static_host') {
      staticHostDetected = true;
      return false;
    }

    serverProbePromise = null;
    return false;
  })();

  return serverProbePromise;
}

export function isSyncServerActive() {
  return serverReachable;
}

async function apiFetch(url, options = {}) {
  const headers = {
    'Content-Type': 'application/json',
    'X-Requested-With': 'ClinicManagerSPA',
    ...(options.headers || {}),
  };
  if (authToken) {
    headers.Authorization = `Bearer ${authToken}`;
  }
  const devCred = loadStoredDeviceCredential();
  if (devCred) {
    headers['X-Clinic-Device'] = devCred;
  }
  try {
    const res = await fetch(url, {
      ...options,
      cache: options.cache || 'no-store',
      credentials: options.credentials || 'same-origin',
      headers,
    });
    const rawText = await res.text();
    let data = null;
    if (rawText) {
      try {
        data = JSON.parse(rawText);
      } catch {
        data = null;
      }
    }
    const isAuthProbe =
      url.endsWith('/api/auth/login') ||
      url.endsWith('/api/auth/change-pin') ||
      url.endsWith('/api/auth/session') ||
      url.endsWith('/api/auth/recover-owner-pin');
    if (res.status === 401 && !isAuthProbe) {
      authToken = null;
      unauthorizedListeners.forEach((cb) => cb());
    }
    if (!res.ok) {
      return data && typeof data === 'object'
        ? { ...data, ok: false, status: res.status }
        : { ok: false, error: 'SERVER_ERROR', status: res.status };
    }
    return data !== null ? data : { ok: true };
  } catch {
    setConnectionStatus('offline');
    return { ok: false, error: 'NETWORK_ERROR' };
  }
}

export const syncEvents = {
  onQueueUpdated(cb) {
    queueListeners.add(cb);
    return () => queueListeners.delete(cb);
  },
  onConfigUpdated(cb) {
    configListeners.add(cb);
    return () => configListeners.delete(cb);
  },
  onDevicesUpdated(cb) {
    deviceListeners.add(cb);
    return () => deviceListeners.delete(cb);
  },
  onTvAnnounce(cb) {
    announceListeners.add(cb);
    return () => announceListeners.delete(cb);
  },
  onStockUpdated(cb) {
    stockListeners.add(cb);
    return () => stockListeners.delete(cb);
  },
  onUnauthorized(cb) {
    unauthorizedListeners.add(cb);
    return () => unauthorizedListeners.delete(cb);
  },
  onConnectionStatus(cb) {
    connectionStatusListeners.add(cb);
    cb(connectionStatus);
    return () => connectionStatusListeners.delete(cb);
  },
};

export const serverClinicAPI = {
  isElectron: false,
  isNetworkSynced: true,

  async getBootstrapState() {
    const boot = await apiFetch('/api/public/bootstrap');
    if (boot && boot.ok) {
      lastBootstrap = boot;
      if (boot.tvToken) setTvToken(boot.tvToken);
      connectSyncWebSocket();
    }
    return boot;
  },
  getLastBootstrap() {
    return lastBootstrap;
  },
  async setAppMode(mode) {
    const res = await apiFetch('/api/mode', {
      method: 'POST',
      body: JSON.stringify({ mode }),
    });
    if (res?.ok) {
      setAuthToken(null);
      await this.getBootstrapState();
    }
    return res;
  },
  async getConfig() {
    if (authToken) {
      const cfg = await apiFetch('/api/config');
      if (cfg && !cfg.error) return cfg;
    }
    const boot = await this.getBootstrapState();
    return boot?.config || null;
  },
  async saveConfig(payload) {
    const res = await apiFetch('/api/auth/setup', {
      method: 'POST',
      body: JSON.stringify(payload),
    });
    if (res?.token) {
      setAuthToken(res.token);
    }
    if (!res?.error) {
      await this.getBootstrapState();
    }
    return res;
  },
  async getSession() {
    const res = await apiFetch('/api/auth/session');
    if (res?.ok && res.user) {
      if (res.token) setAuthToken(res.token);
      return res;
    }
    if (authToken) {
      setAuthToken(null);
    }
    return { ok: false, authenticated: false, user: null };
  },
  async verifyPin(pin) {
    const res = await apiFetch('/api/auth/login', {
      method: 'POST',
      body: JSON.stringify({ pin }),
    });
    if (res?.ok && res.token) {
      setAuthToken(res.token);
    }
    return res;
  },
  async changeOwnPin(currentPin, newPin) {
    const res = await apiFetch('/api/auth/change-pin', {
      method: 'POST',
      body: JSON.stringify({ currentPin, newPin }),
    });
    if (res?.ok && res.token) {
      setAuthToken(res.token);
    }
    return res;
  },
  async recoverOwnerPinWithCode(installationCode, newPin) {
    const res = await apiFetch('/api/auth/recover-owner-pin', {
      method: 'POST',
      body: JSON.stringify({ installationCode, newPin }),
    });
    if (res?.ok) {
      setAuthToken(null);
    }
    return res;
  },
  async signOut() {
    const tokenToRevoke = authToken;
    setAuthToken(null);
    try {
      await fetch('/api/auth/logout', {
        method: 'POST',
        credentials: 'same-origin',
        headers: {
          'Content-Type': 'application/json',
          'X-Requested-With': 'ClinicManagerSPA',
          ...(tokenToRevoke ? { Authorization: `Bearer ${tokenToRevoke}` } : {}),
        },
      });
    } catch {
      // ignore network failure during logout cleanup
    }
  },
  async createPairingCode(label, deviceType = 'PC') {
    return apiFetch('/api/pairing/create', {
      method: 'POST',
      body: JSON.stringify({ label, deviceType }),
    });
  },
  async redeemPairingCode(code, label = '') {
    const res = await apiFetch('/api/pairing/redeem', {
      method: 'POST',
      body: JSON.stringify({ code, label }),
    });
    if (res?.ok && res.deviceId && res.deviceSecret) {
      savePairedDeviceCredential(res.deviceId, res.deviceSecret);
      await this.getBootstrapState();
    }
    return res;
  },
  async listPairedDevices() {
    return apiFetch('/api/pairing/devices');
  },
  async revokePairedDevice(deviceId) {
    return apiFetch(`/api/pairing/devices/${encodeURIComponent(deviceId)}`, {
      method: 'DELETE',
    });
  },
  async getSecurityAuditLog() {
    return apiFetch('/api/security/audit');
  },
  async getStaff() {
    const res = await apiFetch('/api/staff');
    return Array.isArray(res) ? res : [];
  },
  async saveStaff(staff) {
    return apiFetch('/api/staff', { method: 'POST', body: JSON.stringify(staff) });
  },
  async deleteStaff(id) {
    return apiFetch(`/api/staff/${encodeURIComponent(id)}`, { method: 'DELETE' });
  },
  async lookupPatientByMobile(mobile) {
    return apiFetch(`/api/patients/lookup?mobile=${encodeURIComponent(mobile)}`);
  },
  async getPatients() {
    const res = await apiFetch('/api/patients');
    return Array.isArray(res) ? res : [];
  },
  async registerToken(payload) {
    return apiFetch('/api/queue/issue', { method: 'POST', body: JSON.stringify(payload) });
  },
  async getQueueState() {
    if (authToken) {
      const full = await apiFetch('/api/queue/full');
      if (full && !full.error) return full;
    }
    const boot = await this.getBootstrapState();
    if (boot?.config) {
      configListeners.forEach((cb) => cb(boot.config));
    }
    return boot?.queueState || null;
  },
  async callNextPatient(targetQueueId = null) {
    return apiFetch('/api/queue/call-next', {
      method: 'POST',
      body: JSON.stringify({ targetQueueId }),
    });
  },
  async skipToken(queueId) {
    return apiFetch('/api/queue/skip', { method: 'POST', body: JSON.stringify({ queueId }) });
  },
  async requeueToken(queueId) {
    return apiFetch('/api/queue/requeue', { method: 'POST', body: JSON.stringify({ queueId }) });
  },
  async completeToken(queueId) {
    return apiFetch('/api/queue/complete', { method: 'POST', body: JSON.stringify({ queueId }) });
  },
  async selectServingToken(queueId) {
    return apiFetch('/api/queue/select-serving', { method: 'POST', body: JSON.stringify({ queueId }) });
  },
  async getPatientPastVisits(patientId) {
    const res = await apiFetch(`/api/patients/${encodeURIComponent(patientId)}/visits`);
    return Array.isArray(res) ? res : [];
  },
  async getConsultationDetails(queueId) {
    return apiFetch(`/api/consult/${encodeURIComponent(queueId)}`);
  },
  async getRxTemplates() {
    const res = await apiFetch('/api/rx-templates');
    return Array.isArray(res) ? res : [];
  },
  async saveRxTemplate(payload) {
    return apiFetch('/api/rx-templates', { method: 'POST', body: JSON.stringify(payload) });
  },
  async deleteRxTemplate(id) {
    return apiFetch(`/api/rx-templates/${encodeURIComponent(id)}`, { method: 'DELETE' });
  },
  async saveConsultation(payload) {
    return apiFetch('/api/consult/save', { method: 'POST', body: JSON.stringify(payload) });
  },
  async getMedicines() {
    const res = await apiFetch('/api/medicines');
    return Array.isArray(res) ? res : [];
  },
  async saveMedicine(med) {
    return apiFetch('/api/medicines', { method: 'POST', body: JSON.stringify(med) });
  },
  async deleteMedicine(id) {
    return apiFetch(`/api/medicines/${encodeURIComponent(id)}`, { method: 'DELETE' });
  },
  async getPendingBills() {
    const res = await apiFetch('/api/bills/pending');
    return Array.isArray(res) ? res : [];
  },
  async createBill(payload) {
    return apiFetch('/api/bills', { method: 'POST', body: JSON.stringify(payload) });
  },
  async voidBill(billId, reason) {
    return apiFetch(`/api/bills/${encodeURIComponent(billId)}/void`, {
      method: 'POST',
      body: JSON.stringify({ reason }),
    });
  },
  async getTodayBillsAndSummary(date) {
    const q = date ? `?date=${encodeURIComponent(date)}` : '';
    const res = await apiFetch(`/api/bills/today${q}`);
    return res && !res.error && Array.isArray(res.bills)
      ? res
      : { bills: [], summary: { totalCollected: 0, cashCollected: 0, upiCollected: 0, billsCount: 0 } };
  },
  async getFollowups() {
    const res = await apiFetch('/api/followups');
    return Array.isArray(res) ? res : [];
  },
  async markFollowupReminded(rxId) {
    return apiFetch('/api/followups/remind', { method: 'POST', body: JSON.stringify({ rxId }) });
  },
  async getDailySummary(date) {
    const q = `?date=${encodeURIComponent(date || getTodayIsoDate())}`;
    const res = await apiFetch(`/api/summary${q}`);
    return res && !res.error && typeof res.patientsSeen === 'number' ? res : null;
  },
  async getOwnerAnalytics() {
    const res = await apiFetch('/api/analytics');
    return res && !res.error && Array.isArray(res.dailyFootfall7d) ? res : null;
  },
  async getBillsHistory() {
    const res = await apiFetch('/api/reports/bills');
    return Array.isArray(res) ? res : [];
  },
  async globalSearch(query = '') {
    const res = await apiFetch(`/api/search?q=${encodeURIComponent(String(query || ''))}`);
    return res && !res.error && Array.isArray(res.patients)
      ? res
      : { patients: [], medicines: [], bills: [], totals: { patients: 0, medicines: 0, bills: 0 } };
  },
  async importBranchReport(jsonStr) {
    return apiFetch('/api/analytics/branch', { method: 'POST', body: JSON.stringify({ jsonStr }) });
  },
  async exportCsv(type) {
    const res = await apiFetch(`/api/export/${encodeURIComponent(type)}`);
    if (res?.ok && res.csv) {
      triggerDownload(res.filePath || `clinic-${type}.csv`, res.csv, 'text/csv;charset=utf-8;');
    }
    return res;
  },
  async createBackup(passphrase = '') {
    const cleanPass = String(passphrase || '').trim();
    const res = cleanPass
      ? await apiFetch('/api/backup', { method: 'POST', body: JSON.stringify({ passphrase: cleanPass }) })
      : await apiFetch('/api/backup');
    if (res?.ok && res.base64) {
      const bytes = base64ToUint8(res.base64);
      triggerDownload(
        res.filename || 'clinic-backup.clinicbak',
        new Blob([bytes], { type: 'application/octet-stream' })
      );
      return { ok: true, filePath: res.filename };
    }
    return res;
  },
  async backupToCustomFolder(passphrase = '') {
    return this.createBackup(passphrase);
  },
  async restoreBackup(fileBytes, passphrase = '') {
    if (!fileBytes) return { ok: false, canceled: true };
    const base64 = uint8ToBase64(new Uint8Array(fileBytes));
    return apiFetch('/api/restore', {
      method: 'POST',
      body: JSON.stringify({ base64, passphrase: String(passphrase || '').trim() }),
    });
  },
  async openDataFolder() {
    return { ok: true, dataDir: 'Host Clinic Sync Server (data/clinic.db)' };
  },
  async getNetworkInfo() {
    if (!authToken) {
      return { ok: false, error: 'UNAUTHORIZED' };
    }
    return apiFetch('/api/network-info');
  },
  async getPublicMirror(mirrorId) {
    const cleanId = String(mirrorId || '').trim().toUpperCase();
    if (!cleanId) return { ok: false, error: 'INVALID_MIRROR_ID' };
    try {
      const res = await fetch(`/api/public/mirror/${encodeURIComponent(cleanId)}`, {
        headers: { Accept: 'application/json' },
      });
      const data = await res.json().catch(() => null);
      if (!res.ok || !data?.ok) {
        return data && typeof data === 'object'
          ? { ...data, ok: false, status: res.status }
          : { ok: false, error: 'MIRROR_NOT_FOUND', status: res.status };
      }
      return data;
    } catch {
      return { ok: false, error: 'NETWORK_ERROR' };
    }
  },
  async getRelayPrefs() {
    return apiFetch('/api/relay-prefs');
  },
  async setRelayPrefs(patch) {
    return apiFetch('/api/relay-prefs', {
      method: 'POST',
      body: JSON.stringify(patch || {}),
    });
  },
  async testRelayPush() {
    return apiFetch('/api/relay-prefs/test', { method: 'POST' });
  },
  async announceTv() {
    return apiFetch('/api/tv/announce', { method: 'POST' });
  },
  async printCurrentPage() {
    window.print();
    return { ok: true };
  },
  async savePrescriptionPdf() {
    window.print();
    return { ok: true };
  },
  getConnectionStatus,
  ...syncEvents,
};
