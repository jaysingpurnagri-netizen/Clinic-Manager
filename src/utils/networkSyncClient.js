import { getTodayIsoDate } from './clinicLogic';

let authToken = null;
let serverProbePromise = null;
let serverReachable = false;
let wsInstance = null;
let wsReconnectTimer = null;

const queueListeners = new Set();
const configListeners = new Set();
const deviceListeners = new Set();
const announceListeners = new Set();
const stockListeners = new Set();
const unauthorizedListeners = new Set();

function detectDeviceType() {
  if (typeof window === 'undefined') return 'PC';
  const params = new URLSearchParams(window.location.search);
  if (params.get('tv') === '1') return 'TV';
  if (params.get('token')) return 'MOBILE';
  return 'PC';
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
  if (wsInstance && wsInstance.readyState === WebSocket.OPEN) {
    wsInstance.send(
      JSON.stringify({
        type: 'hello',
        deviceType: detectDeviceType(),
        token: authToken,
      })
    );
  }
}

export function connectSyncWebSocket(customOrigin = null) {
  if (typeof window === 'undefined' || typeof WebSocket === 'undefined') return;
  if (wsInstance && (wsInstance.readyState === WebSocket.OPEN || wsInstance.readyState === WebSocket.CONNECTING)) {
    return;
  }

  let wsUrl = '';
  if (customOrigin) {
    wsUrl = customOrigin.replace(/^http/, 'ws') + '/ws';
  } else {
    const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
    wsUrl = `${proto}//${window.location.host}/ws`;
  }

  try {
    wsInstance = new WebSocket(wsUrl);
  } catch {
    return;
  }

  wsInstance.onopen = () => {
    if (wsReconnectTimer) {
      clearTimeout(wsReconnectTimer);
      wsReconnectTimer = null;
    }
    try {
      wsInstance.send(
        JSON.stringify({
          type: 'hello',
          deviceType: detectDeviceType(),
          token: authToken,
        })
      );
    } catch {
      // ignore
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

  wsInstance.onclose = () => {
    wsInstance = null;
    if (!wsReconnectTimer) {
      wsReconnectTimer = setTimeout(() => {
        wsReconnectTimer = null;
        connectSyncWebSocket(customOrigin);
      }, 2500);
    }
  };

  wsInstance.onerror = () => {
    // onclose will schedule reconnect
  };
}

export async function probeServerAvailable() {
  if (typeof window === 'undefined' || window.clinicAPI?.isElectron) return false;
  if (serverProbePromise) return serverProbePromise;

  serverProbePromise = (async () => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 2000);
    try {
      const res = await fetch('/api/public/bootstrap', {
        signal: controller.signal,
        headers: { Accept: 'application/json' },
      });
      const contentType = res.headers.get('content-type') || '';
      if (res.ok && contentType.includes('application/json')) {
        serverReachable = true;
        connectSyncWebSocket();
        return true;
      }
      serverReachable = false;
      return false;
    } catch {
      serverReachable = false;
      return false;
    } finally {
      clearTimeout(timer);
    }
  })();

  return serverProbePromise;
}

export function isSyncServerActive() {
  return serverReachable;
}

async function apiFetch(url, options = {}) {
  const headers = {
    'Content-Type': 'application/json',
    ...(options.headers || {}),
  };
  if (authToken) {
    headers.Authorization = `Bearer ${authToken}`;
  }
  try {
    const res = await fetch(url, { ...options, headers });
    const rawText = await res.text();
    let data = null;
    if (rawText) {
      try {
        data = JSON.parse(rawText);
      } catch {
        data = null;
      }
    }
    if (res.status === 401 && !url.endsWith('/api/auth/login')) {
      authToken = null;
      unauthorizedListeners.forEach((cb) => cb());
    }
    if (!res.ok) {
      return data && typeof data === 'object'
        ? data
        : { ok: false, error: 'SERVER_ERROR', status: res.status };
    }
    return data !== null ? data : { ok: true };
  } catch {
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
};

export const serverClinicAPI = {
  isElectron: false,
  isNetworkSynced: true,

  async getConfig() {
    if (authToken) {
      const cfg = await apiFetch('/api/config');
      if (cfg && !cfg.error) return cfg;
    }
    const boot = await apiFetch('/api/public/bootstrap');
    return boot?.config || null;
  },
  async saveConfig(payload) {
    return apiFetch('/api/auth/setup', {
      method: 'POST',
      body: JSON.stringify(payload),
    });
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
  signOut() {
    const tokenToRevoke = authToken;
    setAuthToken(null);
    if (tokenToRevoke) {
      fetch('/api/auth/logout', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${tokenToRevoke}`,
        },
      }).catch(() => {});
    }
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
    const boot = await apiFetch('/api/public/bootstrap');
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
  async createBackup() {
    const res = await apiFetch('/api/backup');
    if (res?.ok && res.base64) {
      const bytes = base64ToUint8(res.base64);
      triggerDownload(res.filename || 'clinic-backup.db', new Blob([bytes], { type: 'application/octet-stream' }));
      return { ok: true, filePath: res.filename };
    }
    return res;
  },
  async backupToCustomFolder() {
    return this.createBackup();
  },
  async restoreBackup(fileBytes) {
    if (!fileBytes) return { ok: false, canceled: true };
    const base64 = uint8ToBase64(new Uint8Array(fileBytes));
    return apiFetch('/api/restore', { method: 'POST', body: JSON.stringify({ base64 }) });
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
  ...syncEvents,
};
