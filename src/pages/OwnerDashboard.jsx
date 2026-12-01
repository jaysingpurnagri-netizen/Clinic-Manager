import React, { useEffect, useState } from 'react';
import { BarChart3, Upload, Download, Building2, Pill, IndianRupee, Trash2, KeyRound, Copy } from 'lucide-react';
import { translations } from '../i18n/translations';
import { formatCurrencyINR, formatInstallationCode, getTodayIsoDate, isValidLogoDataUrl } from '../utils/clinicLogic';

export default function OwnerDashboard({ lang, config, api, onConfigUpdated, showToast }) {
  const t = translations[lang] || translations.en;

  const [analytics, setAnalytics] = useState({
    dailyFootfall7d: [],
    revenueSplit: { consultTotal: 0, medTotal: 0, cashTotal: 0, upiTotal: 0 },
    topMedicines: [],
    branchReports: [],
  });

  const loadAnalytics = async () => {
    const data = await api.getOwnerAnalytics();
    if (data && !data.error && Array.isArray(data.dailyFootfall7d)) {
      setAnalytics({
        dailyFootfall7d: data.dailyFootfall7d,
        revenueSplit: data.revenueSplit || { consultTotal: 0, medTotal: 0, cashTotal: 0, upiTotal: 0 },
        topMedicines: Array.isArray(data.topMedicines) ? data.topMedicines : [],
        branchReports: Array.isArray(data.branchReports) ? data.branchReports : [],
      });
    }
  };

  useEffect(() => {
    loadAnalytics();
  }, [api]);

  const dailyFootfall7d = Array.isArray(analytics?.dailyFootfall7d) ? analytics.dailyFootfall7d : [];
  const revenueSplit = analytics?.revenueSplit || { consultTotal: 0, medTotal: 0, cashTotal: 0, upiTotal: 0 };
  const topMedicines = Array.isArray(analytics?.topMedicines) ? analytics.topMedicines : [];
  const branchReports = Array.isArray(analytics?.branchReports) ? analytics.branchReports : [];

  const maxPatients = Math.max(1, ...dailyFootfall7d.map((d) => d.patients || 0));
  const totalRev = (revenueSplit.consultTotal || 0) + (revenueSplit.medTotal || 0);

  const handleExportBranchJson = () => {
    const payload = {
      branch_name: config?.clinic_name_en || 'Clinic Branch',
      report_date: getTodayIsoDate(),
      total_patients: dailyFootfall7d.reduce((s, d) => s + (d.patients || 0), 0),
      total_revenue: totalRev,
      top_medicines: topMedicines,
    };
    const blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `branch-report-${getTodayIsoDate()}.json`;
    a.click();
    URL.revokeObjectURL(url);
  };

  const handleImportBranchJson = async (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    if (file.size > 256 * 1024) {
      showToast(t.invalidJsonError, 'error');
      e.target.value = '';
      return;
    }
    try {
      const text = await file.text();
      JSON.parse(text);
      const res = await api.importBranchReport(text);
      if (!res || res.error || res.ok === false) {
        showToast(res?.error === 'INVALID_JSON' ? t.invalidJsonError : t.genericSaveError, 'error');
      } else {
        await loadAnalytics();
        showToast(t.branchImportedToast, 'success');
      }
    } catch {
      showToast(t.invalidJsonError, 'error');
    } finally {
      e.target.value = '';
    }
  };

  const handleLogoChange = async (e) => {
    let dataUrl = '';
    if (api?.isElectron && !e?.target?.files) {
      const res = await api.uploadLogo();
      if (res?.ok) dataUrl = res.dataUrl;
    } else {
      const file = e?.target?.files?.[0];
      if (!file) return;
      if (!['image/png', 'image/jpeg', 'image/webp'].includes(file.type) || file.size > 1024 * 1024) {
        showToast(t.invalidLogoError, 'error');
        e.target.value = '';
        return;
      }
      dataUrl = await new Promise((resolve) => {
        const reader = new FileReader();
        reader.onload = () => resolve(typeof reader.result === 'string' ? reader.result : '');
        reader.readAsDataURL(file);
      });
      e.target.value = '';
    }
    if (dataUrl) {
      if (!isValidLogoDataUrl(dataUrl)) {
        showToast(t.invalidLogoError, 'error');
        return;
      }
      const updated = await api.saveConfig({ ...config, logo_data_url: dataUrl });
      if (!updated || updated.error || updated.ok === false) {
        showToast(updated?.error === 'INVALID_LOGO' ? t.invalidLogoError : t.genericSaveError, 'error');
        return;
      }
      onConfigUpdated(updated);
      showToast(t.setupSavedToast, 'success');
    }
  };

  const handleRemoveLogo = async () => {
    const updated = await api.saveConfig({ ...config, logo_data_url: '' });
    if (!updated || updated.error || updated.ok === false) {
      showToast(t.genericSaveError, 'error');
      return;
    }
    onConfigUpdated(updated);
    showToast(t.setupSavedToast, 'info');
  };

  const installCodeRaw = String(config?.installation_code || '').trim();
  const installCodeDisplay = formatInstallationCode(installCodeRaw);

  const handleCopyInstallCode = async () => {
    if (!installCodeRaw) return;
    try {
      await navigator.clipboard.writeText(installCodeRaw);
      showToast(t.codeCopiedToast, 'success');
    } catch {
      showToast(installCodeRaw, 'info');
    }
  };

  return (
    <div className="space-y-6">
      <div>
        <h1 className="text-xl font-bold tracking-tight">{t.analyticsTitle}</h1>
        <p className="text-sm text-slate-500 dark:text-slate-400">{t.analyticsSubtitle}</p>
      </div>

      {/* Unique 16-Character Installation Code Card (Device ID & Licensing) */}
      <div
        data-testid="installation-code-card"
        className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-5 flex flex-col md:flex-row md:items-center justify-between gap-4"
      >
        <div className="flex items-start gap-3">
          <div className="w-10 h-10 rounded-lg bg-teal-50 dark:bg-teal-950/60 text-teal-700 dark:text-teal-400 flex items-center justify-center shrink-0">
            <KeyRound className="w-5 h-5" />
          </div>
          <div>
            <h2 className="font-semibold text-base">{t.installationCodeTitle}</h2>
            <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">{t.installationCodeHint}</p>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2.5 shrink-0">
          <div className="px-3.5 py-2 rounded-lg bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800">
            <div className="text-[10px] uppercase tracking-wider text-slate-400 font-semibold">
              {t.licenseStatusLabel}
            </div>
            <div
              data-testid="installation-code-value"
              className="text-sm sm:text-base font-mono font-bold tracking-wider text-teal-700 dark:text-teal-300 tabular-nums"
            >
              {installCodeDisplay || '—'}
            </div>
          </div>
          {installCodeRaw && (
            <button
              type="button"
              onClick={handleCopyInstallCode}
              className="inline-flex items-center gap-1.5 px-3.5 py-2.5 text-xs font-semibold rounded-lg border border-slate-300 dark:border-slate-700 hover:bg-slate-100 dark:hover:bg-slate-800 whitespace-nowrap"
            >
              <Copy className="w-3.5 h-3.5" />
              <span>{t.copyCodeBtn}</span>
            </button>
          )}
        </div>
      </div>

      <div className="grid grid-cols-1 lg:grid-cols-12 gap-6">
        {/* 7-Day Patient Footfall Chart */}
        <div className="lg:col-span-7 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-5">
          <div className="flex items-center gap-2 mb-5">
            <BarChart3 className="w-4 h-4 text-teal-600 dark:text-teal-400" />
            <h2 className="font-semibold text-base">{t.footfall7DayTitle}</h2>
          </div>

          <div className="grid grid-cols-7 gap-3 items-end h-48 pt-6">
            {dailyFootfall7d.map((day) => {
              const heightPct = Math.max(8, Math.round((day.patients / maxPatients) * 100));
              return (
                <div key={day.date} className="flex flex-col items-center h-full justify-end gap-1.5">
                  <span className="text-xs font-mono font-semibold tabular-nums text-slate-700 dark:text-slate-300">
                    {day.patients}
                  </span>
                  <div className="w-full max-w-[40px] bg-slate-100 dark:bg-slate-800 rounded-t-md h-32 flex items-end overflow-hidden">
                    <div
                      className="w-full bg-teal-600 dark:bg-teal-500 rounded-t-md transition-all"
                      style={{ height: `${heightPct}%` }}
                    />
                  </div>
                  <span className="text-[11px] font-mono tabular-nums text-slate-500 dark:text-slate-400">
                    {day.label}
                  </span>
                </div>
              );
            })}
          </div>
        </div>

        {/* Revenue Breakdown */}
        <div className="lg:col-span-5 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-5 space-y-4">
          <div className="flex items-center gap-2">
            <IndianRupee className="w-4 h-4 text-teal-600 dark:text-teal-400" />
            <h2 className="font-semibold text-base">{t.revenueBreakdownTitle}</h2>
          </div>

          <div className="space-y-3 text-sm">
            <div className="flex justify-between py-2 border-b border-slate-200 dark:border-slate-800">
              <span className="text-slate-600 dark:text-slate-400">{t.consultFeeField}</span>
              <span className="font-mono font-semibold tabular-nums">
                {formatCurrencyINR(revenueSplit.consultTotal)}
              </span>
            </div>
            <div className="flex justify-between py-2 border-b border-slate-200 dark:border-slate-800">
              <span className="text-slate-600 dark:text-slate-400">{t.medicineChargeField}</span>
              <span className="font-mono font-semibold tabular-nums">
                {formatCurrencyINR(revenueSplit.medTotal)}
              </span>
            </div>
            <div className="flex justify-between py-2 border-b border-slate-200 dark:border-slate-800">
              <span className="text-slate-600 dark:text-slate-400">{t.cashCollectedLabel}</span>
              <span className="font-mono font-semibold tabular-nums">
                {formatCurrencyINR(revenueSplit.cashTotal)}
              </span>
            </div>
            <div className="flex justify-between py-2">
              <span className="text-slate-600 dark:text-slate-400">{t.upiCollectedLabel}</span>
              <span className="font-mono font-semibold tabular-nums">
                {formatCurrencyINR(revenueSplit.upiTotal)}
              </span>
            </div>
          </div>
        </div>
      </div>

      <div className="grid grid-cols-1 lg:grid-cols-12 gap-6">
        {/* Top Prescribed Medicines */}
        <div className="lg:col-span-6 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-5 space-y-4">
          <div className="flex items-center gap-2">
            <Pill className="w-4 h-4 text-teal-600 dark:text-teal-400" />
            <h2 className="font-semibold text-base">{t.topMedicinesTitle}</h2>
          </div>

          {topMedicines.length === 0 ? (
            <p className="text-sm text-slate-500 dark:text-slate-400 py-4">{t.noData}</p>
          ) : (
            <div className="space-y-2.5">
              {topMedicines.map((med) => (
                <div key={med.name} className="flex items-center justify-between text-sm">
                  <span className="font-medium truncate">{med.name}</span>
                  <span className="font-mono tabular-nums text-xs px-2 py-0.5 rounded bg-slate-100 dark:bg-slate-800">
                    {med.count} {t.prescriptionsUnit}
                  </span>
                </div>
              ))}
            </div>
          )}
        </div>

        {/* Multi-Branch Export/Import & Branding */}
        <div className="lg:col-span-6 space-y-6">
          <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-5 space-y-4">
            <h2 className="font-semibold text-base">{t.branchExportTitle}</h2>
            <div className="flex flex-wrap gap-2">
              <button
                type="button"
                onClick={handleExportBranchJson}
                className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-semibold rounded-lg bg-teal-600 hover:bg-teal-700 text-white whitespace-nowrap"
              >
                <Download className="w-3.5 h-3.5" />
                <span>{t.exportBranchJsonBtn}</span>
              </button>
              <label className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-medium rounded-lg border border-slate-300 dark:border-slate-700 hover:bg-slate-100 dark:hover:bg-slate-800 cursor-pointer whitespace-nowrap">
                <Upload className="w-3.5 h-3.5" />
                <span>{t.importBranchJsonBtn}</span>
                <input type="file" accept=".json" className="hidden" onChange={handleImportBranchJson} />
              </label>
            </div>
            {branchReports.length > 0 && (
              <div className="divide-y divide-slate-200 dark:divide-slate-800 text-xs pt-2">
                {branchReports.map((br) => (
                  <div key={br.id} className="py-2 flex items-center justify-between">
                    <span className="font-medium">
                      {br.branch_name} ({br.report_date})
                    </span>
                    <span className="font-mono tabular-nums">
                      {br.total_patients} {t.patientsUnit} · {formatCurrencyINR(br.total_revenue)}
                    </span>
                  </div>
                ))}
              </div>
            )}
          </div>

          <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-5 flex items-center justify-between gap-4">
            <div className="flex items-center gap-3">
              {config?.logo_data_url ? (
                <img
                  src={config.logo_data_url}
                  alt="Clinic Logo"
                  className="w-12 h-12 rounded-lg object-contain bg-white border border-slate-200 p-1"
                />
              ) : (
                <div className="w-12 h-12 rounded-lg bg-slate-100 dark:bg-slate-800 flex items-center justify-center">
                  <Building2 className="w-5 h-5 text-slate-400" />
                </div>
              )}
              <div>
                <h3 className="font-semibold text-sm">{t.clinicBrandingTitle}</h3>
                <p className="text-xs text-slate-500 dark:text-slate-400">
                  {config?.clinic_name_en}
                </p>
              </div>
            </div>

            <div className="flex items-center gap-2 shrink-0">
              {api?.isElectron ? (
                <button
                  type="button"
                  onClick={() => handleLogoChange()}
                  className="px-3 py-1.5 text-xs font-medium rounded-lg border border-slate-300 dark:border-slate-700 hover:bg-slate-100 dark:hover:bg-slate-800"
                >
                  {t.uploadLogoBtn}
                </button>
              ) : (
                <label className="px-3 py-1.5 text-xs font-medium rounded-lg border border-slate-300 dark:border-slate-700 hover:bg-slate-100 dark:hover:bg-slate-800 cursor-pointer">
                  <span>{t.uploadLogoBtn}</span>
                  <input type="file" accept="image/png,image/jpeg,image/webp" className="hidden" onChange={handleLogoChange} />
                </label>
              )}
              {config?.logo_data_url && (
                <button
                  type="button"
                  aria-label={t.removeLogoBtn}
                  onClick={handleRemoveLogo}
                  className="p-1.5 text-red-600 dark:text-red-400 hover:bg-red-50 dark:hover:bg-red-950/40 rounded-lg"
                >
                  <Trash2 className="w-4 h-4" />
                </button>
              )}
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
