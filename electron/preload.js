const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('clinicAPI', {
  isElectron: true,
  getBootstrapState: () => ipcRenderer.invoke('clinic:getBootstrapState'),
  getConfig: () => ipcRenderer.invoke('clinic:getConfig'),
  saveConfig: (payload) => ipcRenderer.invoke('clinic:saveConfig', payload),
  verifyPin: (pin) => ipcRenderer.invoke('clinic:verifyPin', pin),
  getSession: () => ipcRenderer.invoke('clinic:getSession'),
  changeOwnPin: (currentPin, newPin) => ipcRenderer.invoke('clinic:changeOwnPin', { currentPin, newPin }),
  recoverOwnerPinWithCode: (installationCode, newPin) =>
    ipcRenderer.invoke('clinic:recoverOwnerPinWithCode', { installationCode, newPin }),
  signOut: () => ipcRenderer.invoke('clinic:signOut'),
  setAppMode: (mode) => ipcRenderer.invoke('clinic:setAppMode', mode),
  getSetupClaimToken: () => ipcRenderer.invoke('clinic:getSetupClaimToken'),
  getStaff: () => ipcRenderer.invoke('clinic:getStaff'),
  saveStaff: (staff) => ipcRenderer.invoke('clinic:saveStaff', staff),
  deleteStaff: (id) => ipcRenderer.invoke('clinic:deleteStaff', id),
  lookupPatientByMobile: (mobile) => ipcRenderer.invoke('clinic:lookupPatientByMobile', mobile),
  getPatients: () => ipcRenderer.invoke('clinic:getPatients'),
  registerToken: (payload) => ipcRenderer.invoke('clinic:registerToken', payload),
  getQueueState: (visitDate) => ipcRenderer.invoke('clinic:getQueueState', visitDate),
  callNextPatient: (targetQueueId = null) => ipcRenderer.invoke('clinic:callNextPatient', targetQueueId),
  skipToken: (queueId) => ipcRenderer.invoke('clinic:skipToken', queueId),
  requeueToken: (queueId) => ipcRenderer.invoke('clinic:requeueToken', queueId),
  completeToken: (queueId) => ipcRenderer.invoke('clinic:completeToken', queueId),
  selectServingToken: (queueId) => ipcRenderer.invoke('clinic:selectServingToken', queueId),
  getPatientPastVisits: (patientId) => ipcRenderer.invoke('clinic:getPatientPastVisits', patientId),
  getRxTemplates: () => ipcRenderer.invoke('clinic:getRxTemplates'),
  saveRxTemplate: (payload) => ipcRenderer.invoke('clinic:saveRxTemplate', payload),
  deleteRxTemplate: (id) => ipcRenderer.invoke('clinic:deleteRxTemplate', id),
  getConsultationDetails: (queueId) => ipcRenderer.invoke('clinic:getConsultationDetails', queueId),
  saveConsultation: (payload) => ipcRenderer.invoke('clinic:saveConsultation', payload),
  getMedicines: () => ipcRenderer.invoke('clinic:getMedicines'),
  saveMedicine: (med) => ipcRenderer.invoke('clinic:saveMedicine', med),
  deleteMedicine: (id) => ipcRenderer.invoke('clinic:deleteMedicine', id),
  getPendingBills: () => ipcRenderer.invoke('clinic:getPendingBills'),
  createBill: (payload) => ipcRenderer.invoke('clinic:createBill', payload),
  voidBill: (billId, reason) => ipcRenderer.invoke('clinic:voidBill', { billId, reason }),
  getTodayBillsAndSummary: (date) => ipcRenderer.invoke('clinic:getTodayBillsAndSummary', date),
  getFollowups: () => ipcRenderer.invoke('clinic:getFollowups'),
  markFollowupReminded: (rxId) => ipcRenderer.invoke('clinic:markFollowupReminded', rxId),
  getDailySummary: (date) => ipcRenderer.invoke('clinic:getDailySummary', date),
  getOwnerAnalytics: () => ipcRenderer.invoke('clinic:getOwnerAnalytics'),
  getBillsHistory: () => ipcRenderer.invoke('clinic:getBillsHistory'),
  globalSearch: (query, role) => ipcRenderer.invoke('clinic:globalSearch', { query, role }),
  importBranchReport: (jsonStr) => ipcRenderer.invoke('clinic:importBranchReport', jsonStr),
  exportCsv: (type) => ipcRenderer.invoke('clinic:exportCsv', type),
  createBackup: (passphrase = '') => ipcRenderer.invoke('clinic:createBackup', passphrase),
  backupToCustomFolder: (passphrase = '') => ipcRenderer.invoke('clinic:backupToCustomFolder', passphrase),
  restoreBackup: (_fileBytes, passphrase = '') => ipcRenderer.invoke('clinic:restoreBackup', passphrase),
  openDataFolder: () => ipcRenderer.invoke('clinic:openDataFolder'),
  uploadLogo: () => ipcRenderer.invoke('clinic:uploadLogo'),
  openTvWindow: () => ipcRenderer.invoke('clinic:openTvWindow'),
  getTvPrefs: () => ipcRenderer.invoke('clinic:getTvPrefs'),
  setTvPrefs: (patch) => ipcRenderer.invoke('clinic:setTvPrefs', patch),
  getNetworkInfo: () => ipcRenderer.invoke('clinic:getNetworkInfo'),
  getRelayPrefs: () => ipcRenderer.invoke('clinic:getRelayPrefs'),
  setRelayPrefs: (patch) => ipcRenderer.invoke('clinic:setRelayPrefs', patch),
  testRelayPush: () => ipcRenderer.invoke('clinic:testRelayPush'),
  createPairingCode: (label, deviceType = 'PC') => ipcRenderer.invoke('clinic:createPairingCode', { label, deviceType }),
  listPairedDevices: () => ipcRenderer.invoke('clinic:listPairedDevices'),
  revokePairedDevice: (deviceId) => ipcRenderer.invoke('clinic:revokePairedDevice', deviceId),
  getSecurityAuditLog: () => ipcRenderer.invoke('clinic:getSecurityAuditLog'),
  announceTv: () => ipcRenderer.invoke('clinic:announceTv'),
  printCurrentPage: () => ipcRenderer.invoke('clinic:printCurrentPage'),
  savePrescriptionPdf: (suggestedName) => ipcRenderer.invoke('clinic:savePrescriptionPdf', suggestedName),
  onQueueUpdated: (callback) => {
    const handler = (_event, state) => callback(state);
    ipcRenderer.on('clinic:queueUpdated', handler);
    return () => ipcRenderer.removeListener('clinic:queueUpdated', handler);
  },
  onConfigUpdated: (callback) => {
    const handler = (_event, cfg) => callback(cfg);
    ipcRenderer.on('clinic:configUpdated', handler);
    return () => ipcRenderer.removeListener('clinic:configUpdated', handler);
  },
  onTvAnnounce: (callback) => {
    const handler = (_event, payload) => callback(payload);
    ipcRenderer.on('clinic:tvAnnounce', handler);
    return () => ipcRenderer.removeListener('clinic:tvAnnounce', handler);
  },
  onDevicesUpdated: (callback) => {
    const handler = (_event, payload) => callback(payload);
    ipcRenderer.on('clinic:devicesUpdated', handler);
    return () => ipcRenderer.removeListener('clinic:devicesUpdated', handler);
  },
  onStockUpdated: (callback) => {
    const handler = (_event, payload) => callback(payload);
    ipcRenderer.on('clinic:stockUpdated', handler);
    return () => ipcRenderer.removeListener('clinic:stockUpdated', handler);
  },
  onUnauthorized: (callback) => {
    const handler = () => callback();
    ipcRenderer.on('clinic:unauthorized', handler);
    return () => ipcRenderer.removeListener('clinic:unauthorized', handler);
  },
});
