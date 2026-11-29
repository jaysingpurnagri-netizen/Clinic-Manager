import React, { useEffect, useState } from 'react';
import {
  Database,
  FolderOpen,
  HardDriveDownload,
  Upload,
  FileSpreadsheet,
  KeyRound,
  Plus,
  Trash2,
  Settings,
} from 'lucide-react';
import { translations } from '../i18n/translations';

export default function DataSettings({ lang, config, api, onOpenSetup, showToast }) {
  const t = translations[lang] || translations.en;

  const [staffList, setStaffList] = useState([]);
  const [staffName, setStaffName] = useState('');
  const [staffRole, setStaffRole] = useState('RECEPTION');
  const [staffPin, setStaffPin] = useState('');

  const loadStaff = async () => {
    const list = await api.getStaff();
    setStaffList(Array.isArray(list) ? list : []);
  };

  useEffect(() => {
    loadStaff();
  }, [api]);

  const handleBackupNow = async () => {
    const res = await api.createBackup();
    if (res?.ok) {
      showToast(`${t.backupSuccessToast} (${res.filePath})`, 'success');
    }
  };

  const handleBackupUsb = async () => {
    const res = await api.backupToCustomFolder();
    if (res?.ok) {
      showToast(`${t.backupSuccessToast} (${res.filePath})`, 'success');
    }
  };

  const handleRestoreElectron = async () => {
    const res = await api.restoreBackup();
    if (res?.ok) {
      showToast(t.restoreSuccessToast, 'success');
      setTimeout(() => window.location.reload(), 800);
    }
  };

  const handleRestoreBrowserFile = async (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    const buf = await file.arrayBuffer();
    const res = await api.restoreBackup(buf);
    if (res?.ok) {
      showToast(t.restoreSuccessToast, 'success');
      setTimeout(() => window.location.reload(), 800);
    }
    e.target.value = '';
  };

  const handleExportCsv = async (type) => {
    const res = await api.exportCsv(type);
    if (res?.ok) {
      showToast(`${t.csvExportedToast} (${res.filePath})`, 'success');
    }
  };

  const handleSaveStaff = async (e) => {
    e.preventDefault();
    if (!staffName.trim() || !/^\d{4,6}$/.test(staffPin.trim())) {
      showToast(t.pinFormatError, 'error');
      return;
    }
    const updated = await api.saveStaff({
      name: staffName.trim(),
      role: staffRole,
      pin: staffPin.trim(),
    });
    if (Array.isArray(updated)) {
      setStaffList(updated);
      setStaffName('');
      setStaffPin('');
      showToast(t.staffSavedToast, 'success');
    }
  };

  const handleDeleteStaff = async (id) => {
    const res = await api.deleteStaff(id);
    if (res?.ok === false && res.error === 'LAST_OWNER') {
      showToast(t.cannotDeleteLastOwner, 'error');
      return;
    }
    if (Array.isArray(res?.staff)) {
      setStaffList(res.staff);
    }
  };

  const roleLabel = (role) => {
    if (role === 'OWNER') return t.roleOwner;
    if (role === 'DOCTOR') return t.roleDoctor;
    if (role === 'PHARMACY') return t.rolePharmacy;
    return t.roleReception;
  };

  return (
    <div className="space-y-6">
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
        <div>
          <h1 className="text-xl font-bold tracking-tight">{t.settingsTitle}</h1>
          <p className="text-sm text-slate-500 dark:text-slate-400">{t.settingsSubtitle}</p>
        </div>

        <button
          type="button"
          onClick={onOpenSetup}
          className="inline-flex items-center gap-2 px-4 py-2 text-sm font-medium rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 hover:bg-slate-100 dark:hover:bg-slate-800 whitespace-nowrap self-start sm:self-auto"
        >
          <Settings className="w-4 h-4 text-teal-600 dark:text-teal-400" />
          <span>{t.runSetupWizardLink}</span>
        </button>
      </div>

      <div className="grid grid-cols-1 lg:grid-cols-12 gap-6 items-start">
        {/* Backup & Restore */}
        <div className="lg:col-span-6 space-y-6">
          <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-5 space-y-4">
            <div className="flex items-center gap-2 border-b border-slate-200 dark:border-slate-800 pb-3">
              <Database className="w-4 h-4 text-teal-600 dark:text-teal-400" />
              <h2 className="font-semibold text-base">{t.dataFolderTitle}</h2>
            </div>

            <div className="p-3 rounded-lg bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800 text-xs font-mono break-all text-slate-600 dark:text-slate-300">
              {config?.db_path || 'clinic.db'}
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
              <button
                type="button"
                onClick={handleBackupNow}
                className="inline-flex items-center justify-center gap-2 px-4 py-2.5 text-sm font-semibold rounded-lg bg-teal-600 hover:bg-teal-700 text-white whitespace-nowrap"
              >
                <HardDriveDownload className="w-4 h-4" />
                <span>{t.backupNowBtn}</span>
              </button>

              <button
                type="button"
                onClick={handleBackupUsb}
                className="inline-flex items-center justify-center gap-2 px-4 py-2.5 text-sm font-medium rounded-lg border border-slate-300 dark:border-slate-700 hover:bg-slate-100 dark:hover:bg-slate-800 whitespace-nowrap"
              >
                <FolderOpen className="w-4 h-4" />
                <span>{t.backupUsbBtn}</span>
              </button>

              {api?.isElectron ? (
                <button
                  type="button"
                  onClick={handleRestoreElectron}
                  className="inline-flex items-center justify-center gap-2 px-4 py-2.5 text-sm font-medium rounded-lg border border-slate-300 dark:border-slate-700 hover:bg-slate-100 dark:hover:bg-slate-800 whitespace-nowrap"
                >
                  <Upload className="w-4 h-4" />
                  <span>{t.restoreBackupBtn}</span>
                </button>
              ) : (
                <label className="inline-flex items-center justify-center gap-2 px-4 py-2.5 text-sm font-medium rounded-lg border border-slate-300 dark:border-slate-700 hover:bg-slate-100 dark:hover:bg-slate-800 cursor-pointer whitespace-nowrap">
                  <Upload className="w-4 h-4" />
                  <span>{t.restoreBackupBtn}</span>
                  <input type="file" accept=".db,.sqlite" className="hidden" onChange={handleRestoreBrowserFile} />
                </label>
              )}

              <button
                type="button"
                onClick={() => api.openDataFolder().then((r) => showToast(r?.dataDir || 'OK', 'info'))}
                className="inline-flex items-center justify-center gap-2 px-4 py-2.5 text-sm font-medium rounded-lg border border-slate-300 dark:border-slate-700 hover:bg-slate-100 dark:hover:bg-slate-800 whitespace-nowrap"
              >
                <FolderOpen className="w-4 h-4" />
                <span>{t.openFolderBtn}</span>
              </button>
            </div>
          </div>

          {/* UTF-8 BOM CSV Exports */}
          <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-5 space-y-4">
            <div className="flex items-center gap-2 border-b border-slate-200 dark:border-slate-800 pb-3">
              <FileSpreadsheet className="w-4 h-4 text-teal-600 dark:text-teal-400" />
              <h2 className="font-semibold text-base">{t.csvExportTitle}</h2>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
              <button
                type="button"
                onClick={() => handleExportCsv('patients')}
                className="px-4 py-2.5 text-sm font-medium rounded-lg border border-slate-300 dark:border-slate-700 hover:bg-slate-100 dark:hover:bg-slate-800 text-left flex items-center justify-between"
              >
                <span>{t.exportPatientsCsv}</span>
                <FileSpreadsheet className="w-4 h-4 text-teal-600 dark:text-teal-400" />
              </button>
              <button
                type="button"
                onClick={() => handleExportCsv('prescriptions')}
                className="px-4 py-2.5 text-sm font-medium rounded-lg border border-slate-300 dark:border-slate-700 hover:bg-slate-100 dark:hover:bg-slate-800 text-left flex items-center justify-between"
              >
                <span>{t.exportPrescriptionsCsv}</span>
                <FileSpreadsheet className="w-4 h-4 text-teal-600 dark:text-teal-400" />
              </button>
              <button
                type="button"
                onClick={() => handleExportCsv('stock')}
                className="px-4 py-2.5 text-sm font-medium rounded-lg border border-slate-300 dark:border-slate-700 hover:bg-slate-100 dark:hover:bg-slate-800 text-left flex items-center justify-between"
              >
                <span>{t.exportStockCsv}</span>
                <FileSpreadsheet className="w-4 h-4 text-teal-600 dark:text-teal-400" />
              </button>
              <button
                type="button"
                onClick={() => handleExportCsv('billing')}
                className="px-4 py-2.5 text-sm font-medium rounded-lg border border-slate-300 dark:border-slate-700 hover:bg-slate-100 dark:hover:bg-slate-800 text-left flex items-center justify-between"
              >
                <span>{t.exportBillingCsv}</span>
                <FileSpreadsheet className="w-4 h-4 text-teal-600 dark:text-teal-400" />
              </button>
            </div>
          </div>
        </div>

        {/* Staff PIN Management */}
        <div className="lg:col-span-6 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-5 space-y-5">
          <div className="flex items-center gap-2 border-b border-slate-200 dark:border-slate-800 pb-3">
            <KeyRound className="w-4 h-4 text-teal-600 dark:text-teal-400" />
            <h2 className="font-semibold text-base">{t.staffPinsTitle}</h2>
          </div>

          <form onSubmit={handleSaveStaff} className="grid grid-cols-1 sm:grid-cols-12 gap-2.5 items-end">
            <div className="sm:col-span-5">
              <label htmlFor="staff-name" className="block text-xs font-medium mb-1">
                {t.staffNameLabel}
              </label>
              <input
                id="staff-name"
                type="text"
                value={staffName}
                onChange={(e) => setStaffName(e.target.value)}
                className="w-full px-3 py-2 text-sm rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950"
              />
            </div>
            <div className="sm:col-span-4">
              <label htmlFor="staff-role" className="block text-xs font-medium mb-1">
                {t.staffRoleLabel}
              </label>
              <select
                id="staff-role"
                value={staffRole}
                onChange={(e) => setStaffRole(e.target.value)}
                className="w-full px-2.5 py-2 text-sm rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950"
              >
                <option value="OWNER">{t.roleOwner}</option>
                <option value="DOCTOR">{t.roleDoctor}</option>
                <option value="RECEPTION">{t.roleReception}</option>
                <option value="PHARMACY">{t.rolePharmacy}</option>
              </select>
            </div>
            <div className="sm:col-span-3">
              <label htmlFor="staff-pin" className="block text-xs font-medium mb-1">
                {t.staffPinLabel}
              </label>
              <input
                id="staff-pin"
                type="text"
                inputMode="numeric"
                maxLength={6}
                value={staffPin}
                onChange={(e) => setStaffPin(e.target.value.replace(/\D/g, '').slice(0, 6))}
                className="w-full px-3 py-2 text-sm font-mono tabular-nums rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950"
              />
            </div>
            <div className="sm:col-span-12">
              <button
                type="submit"
                className="inline-flex items-center gap-1.5 px-4 py-2 text-sm font-semibold rounded-lg bg-teal-600 hover:bg-teal-700 text-white"
              >
                <Plus className="w-4 h-4" />
                <span>{t.addStaffBtn}</span>
              </button>
            </div>
          </form>

          <div className="divide-y divide-slate-200 dark:divide-slate-800 text-sm">
            {staffList.map((s) => (
              <div key={s.id} className="py-2.5 flex items-center justify-between">
                <div>
                  <div className="font-semibold">{s.name}</div>
                  <div className="text-xs text-slate-500 dark:text-slate-400">
                    {roleLabel(s.role)} · PIN: <span className="font-mono tabular-nums">{s.pin}</span>
                  </div>
                </div>
                <button
                  type="button"
                  aria-label={`${t.delete} ${s.name}`}
                  onClick={() => handleDeleteStaff(s.id)}
                  className="p-1.5 text-red-600 dark:text-red-400 hover:bg-red-50 dark:hover:bg-red-950/40 rounded-lg"
                >
                  <Trash2 className="w-4 h-4" />
                </button>
              </div>
            ))}
          </div>
        </div>
      </div>
    </div>
  );
}
