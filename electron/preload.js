const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('clinicAPI', {
  isElectron: true,
  getConfig: () => ipcRenderer.invoke('clinic:getConfig'),
  saveConfig: (payload) => ipcRenderer.invoke('clinic:saveConfig', payload),
  verifyPin: (pin) => ipcRenderer.invoke('clinic:verifyPin', pin),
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
  saveConsultation: (payload) => ipcRenderer.invoke('clinic:saveConsultation', payload),
  getMedicines: () => ipcRenderer.invoke('clinic:getMedicines'),
  saveMedicine: (med) => ipcRenderer.invoke('clinic:saveMedicine', med),
  deleteMedicine: (id) => ipcRenderer.invoke('clinic:deleteMedicine', id),
  getPendingBills: () => ipcRenderer.invoke('clinic:getPendingBills'),
  createBill: (payload) => ipcRenderer.invoke('clinic:createBill', payload),
  getTodayBillsAndSummary: (date) => ipcRenderer.invoke('clinic:getTodayBillsAndSummary', date),
  getFollowups: () => ipcRenderer.invoke('clinic:getFollowups'),
  markFollowupReminded: (rxId) => ipcRenderer.invoke('clinic:markFollowupReminded', rxId),
  getDailySummary: (date) => ipcRenderer.invoke('clinic:getDailySummary', date),
  getOwnerAnalytics: () => ipcRenderer.invoke('clinic:getOwnerAnalytics'),
  getBillsHistory: () => ipcRenderer.invoke('clinic:getBillsHistory'),
  globalSearch: (query, role) => ipcRenderer.invoke('clinic:globalSearch', { query, role }),
  importBranchReport: (jsonStr) => ipcRenderer.invoke('clinic:importBranchReport', jsonStr),
  exportCsv: (type) => ipcRenderer.invoke('clinic:exportCsv', type),
  createBackup: () => ipcRenderer.invoke('clinic:createBackup'),
  backupToCustomFolder: () => ipcRenderer.invoke('clinic:backupToCustomFolder'),
  restoreBackup: () => ipcRenderer.invoke('clinic:restoreBackup'),
  openDataFolder: () => ipcRenderer.invoke('clinic:openDataFolder'),
  uploadLogo: () => ipcRenderer.invoke('clinic:uploadLogo'),
  openTvWindow: () => ipcRenderer.invoke('clinic:openTvWindow'),
  getNetworkInfo: () => ipcRenderer.invoke('clinic:getNetworkInfo'),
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
});
