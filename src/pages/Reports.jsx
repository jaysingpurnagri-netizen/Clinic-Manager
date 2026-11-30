import React, { useEffect, useMemo, useState } from 'react';
import { BarChart3, Download, IndianRupee, Printer, Receipt, TrendingUp, Calendar } from 'lucide-react';
import { translations } from '../i18n/translations';
import { buildCsvWithBom, computeRevenueReport, formatCurrencyINR, getTodayIsoDate } from '../utils/clinicLogic';

export default function Reports({ lang, config, api, showToast }) {
  const t = translations[lang] || translations.en;

  const [periodMode, setPeriodMode] = useState('monthly');
  const [bills, setBills] = useState([]);
  const [loading, setLoading] = useState(true);
  const [selectedKey, setSelectedKey] = useState(null);

  const loadBills = async () => {
    setLoading(true);
    try {
      const rows = await api.getBillsHistory();
      setBills(Array.isArray(rows) ? rows : []);
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    loadBills();
  }, [api]);

  const report = useMemo(() => {
    return computeRevenueReport(bills, periodMode);
  }, [bills, periodMode]);

  useEffect(() => {
    if (report.buckets.length > 0) {
      setSelectedKey(report.buckets[report.buckets.length - 1].key);
    } else {
      setSelectedKey(null);
    }
  }, [periodMode, report.buckets.length]);

  const activeBucket = useMemo(() => {
    return (
      report.buckets.find((b) => b.key === selectedKey) ||
      report.buckets[report.buckets.length - 1] ||
      null
    );
  }, [report.buckets, selectedKey]);

  const maxRevenue = useMemo(() => {
    return Math.max(1, ...report.buckets.map((b) => b.totalRevenue || 0));
  }, [report.buckets]);

  const yTicks = useMemo(() => {
    const top = Math.max(100, Math.ceil(maxRevenue / 100) * 100);
    return [top, Math.round(top * 0.5), 0];
  }, [maxRevenue]);

  const chartScaleMax = yTicks[0] || 1;

  const handleExportCsv = () => {
    const csv = buildCsvWithBom(
      [
        t.periodColumn,
        t.billsColumn,
        t.consultFeeField,
        t.medicineChargeField,
        t.cashCollectedLabel,
        t.upiCollectedLabel,
        t.totalRevenueColumn,
      ],
      report.buckets.map((b) => [
        b.label,
        b.billCount,
        b.consultTotal,
        b.medicineTotal,
        b.cashTotal,
        b.upiTotal,
        b.totalRevenue,
      ])
    );
    const blob = new Blob([csv], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `revenue-report-${periodMode}-${getTodayIsoDate()}.csv`;
    a.click();
    URL.revokeObjectURL(url);
    showToast?.(t.csvExportedToast, 'success');
  };

  const clinicTitle =
    lang === 'mr' ? config?.clinic_name_mr || config?.clinic_name_en : config?.clinic_name_en;

  return (
    <div className="space-y-6">
      {/* Header & Controls */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
        <div>
          <h1 className="text-xl font-bold tracking-tight">{t.reportsTitle}</h1>
          <p className="text-sm text-slate-500 dark:text-slate-400">{t.reportsSubtitle}</p>
        </div>

        <div className="flex flex-wrap items-center gap-2 no-print">
          <div
            role="group"
            aria-label={t.reportsTitle}
            className="inline-flex items-center p-1 rounded-lg bg-slate-200/70 dark:bg-slate-800 border border-slate-200 dark:border-slate-700"
          >
            <button
              type="button"
              aria-pressed={periodMode === 'monthly'}
              onClick={() => setPeriodMode('monthly')}
              className={`px-3 py-1.5 text-xs font-semibold rounded-md transition-colors whitespace-nowrap ${
                periodMode === 'monthly'
                  ? 'bg-white dark:bg-slate-900 text-teal-700 dark:text-teal-300 shadow-xs'
                  : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-100'
              }`}
            >
              {t.periodMonthly}
            </button>
            <button
              type="button"
              aria-pressed={periodMode === 'weekly'}
              onClick={() => setPeriodMode('weekly')}
              className={`px-3 py-1.5 text-xs font-semibold rounded-md transition-colors whitespace-nowrap ${
                periodMode === 'weekly'
                  ? 'bg-white dark:bg-slate-900 text-teal-700 dark:text-teal-300 shadow-xs'
                  : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-100'
              }`}
            >
              {t.periodWeekly}
            </button>
          </div>

          <button
            type="button"
            onClick={handleExportCsv}
            className="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-medium rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 hover:bg-slate-100 dark:hover:bg-slate-800 whitespace-nowrap"
          >
            <Download className="w-3.5 h-3.5 text-teal-600 dark:text-teal-400" />
            <span>{t.exportReportCsv}</span>
          </button>

          <button
            type="button"
            onClick={() => api.printCurrentPage?.()}
            className="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-medium rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 hover:bg-slate-100 dark:hover:bg-slate-800 whitespace-nowrap"
          >
            <Printer className="w-3.5 h-3.5 text-slate-600 dark:text-slate-400" />
            <span>{t.printReportBtn}</span>
          </button>
        </div>
      </div>

      {/* Print-only Header */}
      <div className="hidden print-only border-b border-slate-300 pb-3 mb-4">
        <div className="text-lg font-bold">{clinicTitle || t.appName}</div>
        <div className="text-xs text-slate-600">
          {t.reportsTitle} ({periodMode === 'monthly' ? t.last6MonthsLabel : t.last8WeeksLabel})
        </div>
      </div>

      {/* KPI Summary Strip */}
      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
        <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-4">
          <div className="flex items-center justify-between text-xs text-slate-500 dark:text-slate-400 mb-1">
            <span>{t.totalPeriodRevenue}</span>
            <IndianRupee className="w-4 h-4 text-teal-600 dark:text-teal-400" />
          </div>
          <div className="text-2xl font-bold font-mono tabular-nums text-slate-900 dark:text-slate-100">
            {formatCurrencyINR(report.totalRevenue)}
          </div>
          <div className="text-xs text-slate-500 dark:text-slate-400 mt-1">
            {periodMode === 'monthly' ? t.last6MonthsLabel : t.last8WeeksLabel}
          </div>
        </div>

        <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-4">
          <div className="flex items-center justify-between text-xs text-slate-500 dark:text-slate-400 mb-1">
            <span>{t.avgPerPeriod}</span>
            <TrendingUp className="w-4 h-4 text-teal-600 dark:text-teal-400" />
          </div>
          <div className="text-2xl font-bold font-mono tabular-nums text-slate-900 dark:text-slate-100">
            {formatCurrencyINR(report.averageRevenue)}
          </div>
          <div className="text-xs text-slate-500 dark:text-slate-400 mt-1">
            {t.reportsTotalBillsLabel}: <span className="font-mono font-semibold">{report.totalBills}</span>
          </div>
        </div>

        <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-4">
          <div className="flex items-center justify-between text-xs text-slate-500 dark:text-slate-400 mb-1">
            <span>{t.consultFeeField} / {t.medicineChargeField}</span>
            <Receipt className="w-4 h-4 text-amber-500" />
          </div>
          <div className="text-lg font-bold font-mono tabular-nums text-slate-900 dark:text-slate-100">
            {formatCurrencyINR(report.consultTotal)}
          </div>
          <div className="text-xs text-slate-500 dark:text-slate-400 mt-1">
            {t.medicineChargeField}:{' '}
            <span className="font-mono font-semibold text-slate-700 dark:text-slate-300">
              {formatCurrencyINR(report.medicineTotal)}
            </span>
          </div>
        </div>

        <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-4">
          <div className="flex items-center justify-between text-xs text-slate-500 dark:text-slate-400 mb-1">
            <span>{t.peakPeriodLabel}</span>
            <Calendar className="w-4 h-4 text-teal-600 dark:text-teal-400" />
          </div>
          <div className="text-lg font-bold font-mono tabular-nums text-slate-900 dark:text-slate-100 truncate">
            {report.peakBucket ? formatCurrencyINR(report.peakBucket.totalRevenue) : formatCurrencyINR(0)}
          </div>
          <div className="text-xs text-slate-500 dark:text-slate-400 mt-1 truncate">
            {report.peakBucket
              ? `${report.peakBucket.label} (${report.peakBucket.billCount} ${t.billsColumn})`
              : `${t.cashCollectedLabel}: ${formatCurrencyINR(report.cashTotal)}`}
          </div>
        </div>
      </div>

      {/* Bar Chart Card */}
      <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-5 space-y-5">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
          <div className="flex items-center gap-2">
            <BarChart3 className="w-4 h-4 text-teal-600 dark:text-teal-400" />
            <h2 className="font-semibold text-base">
              {t.revenueTrendChartTitle} ({periodMode === 'monthly' ? t.last6MonthsLabel : t.last8WeeksLabel})
            </h2>
          </div>

          <div className="flex items-center gap-4 text-xs text-slate-600 dark:text-slate-400">
            <span className="inline-flex items-center gap-1.5">
              <span className="w-3 h-3 rounded-xs bg-teal-600 dark:bg-teal-500 inline-block" />
              <span>{t.consultFeeField}</span>
            </span>
            <span className="inline-flex items-center gap-1.5">
              <span className="w-3 h-3 rounded-xs bg-amber-500 inline-block" />
              <span>{t.medicineChargeField}</span>
            </span>
          </div>
        </div>

        {loading ? (
          <div className="h-64 flex items-center justify-center text-sm text-slate-500 dark:text-slate-400">
            {t.loadingText}
          </div>
        ) : (
          <div className="space-y-4">
            <div className="flex gap-3 items-stretch">
              {/* Y-Axis Labels aligned to bar track (pt-11=44px above, pb-6=24px below) */}
              <div className="flex flex-col justify-between text-[11px] font-mono tabular-nums text-slate-400 dark:text-slate-500 pt-11 pb-6 pr-1 text-right shrink-0 w-16">
                {yTicks.map((val) => (
                  <span key={val} className="leading-none -translate-y-1/2">
                    {formatCurrencyINR(val)}
                  </span>
                ))}
              </div>

              {/* Bars Area */}
              <div className="relative flex-1 min-w-0">
                {/* Horizontal Reference Lines aligned to h-44 bar track */}
                <div className="absolute inset-x-0 top-11 bottom-6 flex flex-col justify-between pointer-events-none">
                  {yTicks.map((val) => (
                    <div
                      key={val}
                      className="w-full border-b border-dashed border-slate-200 dark:border-slate-800"
                    />
                  ))}
                </div>

                <div
                  className={`relative grid gap-3 items-end h-64 pt-5 ${
                    report.buckets.length === 6 ? 'grid-cols-6' : 'grid-cols-8'
                  }`}
                >
                  {report.buckets.map((bucket) => {
                    const totalPct =
                      bucket.totalRevenue > 0
                        ? Math.max(4, Math.min(100, Math.round((bucket.totalRevenue / chartScaleMax) * 100)))
                        : 0;
                    const consultShare =
                      bucket.totalRevenue > 0
                        ? Math.round((bucket.consultTotal / bucket.totalRevenue) * 100)
                        : 100;
                    const medShare = Math.max(0, 100 - consultShare);
                    const isSelected = activeBucket?.key === bucket.key;

                    return (
                      <button
                        key={bucket.key}
                        type="button"
                        onClick={() => setSelectedKey(bucket.key)}
                        aria-label={`${bucket.label}: ${formatCurrencyINR(bucket.totalRevenue)}`}
                        className={`group flex flex-col items-center h-full justify-end gap-1.5 rounded-lg px-1 py-0.5 transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-teal-500 ${
                          isSelected ? 'bg-slate-50 dark:bg-slate-800/50' : 'hover:bg-slate-50/70 dark:hover:bg-slate-800/30'
                        }`}
                      >
                        <span className="text-[11px] font-mono font-semibold tabular-nums text-slate-700 dark:text-slate-300 truncate max-w-full">
                          {formatCurrencyINR(bucket.totalRevenue)}
                        </span>

                        <div className="w-full max-w-[48px] h-44 bg-slate-100/80 dark:bg-slate-800/60 rounded-t-md flex flex-col justify-end overflow-hidden border border-transparent group-hover:border-slate-300 dark:group-hover:border-slate-700">
                          {totalPct > 0 ? (
                            <div
                              className="w-full flex flex-col justify-end rounded-t-md overflow-hidden transition-all duration-300"
                              style={{ height: `${totalPct}%` }}
                            >
                              {medShare > 0 && (
                                <div
                                  className="w-full bg-amber-500"
                                  style={{ height: `${medShare}%` }}
                                />
                              )}
                              <div
                                className="w-full bg-teal-600 dark:bg-teal-500"
                                style={{ height: `${consultShare}%` }}
                              />
                            </div>
                          ) : (
                            <div className="w-full h-1 bg-slate-200 dark:bg-slate-700" />
                          )}
                        </div>

                        <span
                          className={`text-[11px] font-mono tabular-nums truncate max-w-full ${
                            isSelected
                              ? 'font-bold text-teal-700 dark:text-teal-300'
                              : 'text-slate-500 dark:text-slate-400'
                          }`}
                        >
                          {bucket.shortLabel}
                        </span>
                      </button>
                    );
                  })}
                </div>
              </div>
            </div>

            {/* Selected Bar Detail Strip */}
            {activeBucket && (
              <div className="flex flex-wrap items-center justify-between gap-3 pt-3 border-t border-slate-200 dark:border-slate-800 text-xs text-slate-600 dark:text-slate-400">
                <div>
                  <span className="font-semibold text-slate-900 dark:text-slate-100">
                    {t.selectedPeriodLabel}: {activeBucket.label}
                  </span>
                  <span className="mx-2" aria-hidden="true">
                    ·
                  </span>
                  <span>
                    {activeBucket.billCount} {t.billsColumn}
                  </span>
                </div>
                <div className="flex flex-wrap items-center gap-4 font-mono tabular-nums">
                  <span>
                    {t.consultFeeField}: {formatCurrencyINR(activeBucket.consultTotal)}
                  </span>
                  <span>
                    {t.medicineChargeField}: {formatCurrencyINR(activeBucket.medicineTotal)}
                  </span>
                  <span>
                    {t.cashCollectedLabel}: {formatCurrencyINR(activeBucket.cashTotal)}
                  </span>
                  <span>
                    {t.upiCollectedLabel}: {formatCurrencyINR(activeBucket.upiTotal)}
                  </span>
                  <span className="font-bold text-teal-700 dark:text-teal-300">
                    {t.totalRowLabel}: {formatCurrencyINR(activeBucket.totalRevenue)}
                  </span>
                </div>
              </div>
            )}

            {report.totalBills === 0 && (
              <p className="text-xs text-slate-500 dark:text-slate-400 text-center pt-1">
                {t.noRevenuePeriodHint}
              </p>
            )}
          </div>
        )}
      </div>

      {/* Period Breakdown Table */}
      <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl overflow-hidden">
        <div className="px-5 py-4 border-b border-slate-200 dark:border-slate-800 flex items-center justify-between">
          <h2 className="font-semibold text-base">{t.periodBreakdownTitle}</h2>
          <span className="text-xs text-slate-500 dark:text-slate-400">
            {periodMode === 'monthly' ? t.last6MonthsLabel : t.last8WeeksLabel}
          </span>
        </div>

        <div className="overflow-x-auto">
          <table className="w-full text-sm text-left">
            <thead className="bg-slate-50 dark:bg-slate-800/60 text-xs uppercase text-slate-500 dark:text-slate-400">
              <tr>
                <th className="px-5 py-3 font-semibold">{t.periodColumn}</th>
                <th className="px-4 py-3 font-semibold text-right">{t.billsColumn}</th>
                <th className="px-4 py-3 font-semibold text-right">{t.consultFeeField}</th>
                <th className="px-4 py-3 font-semibold text-right">{t.medicineChargeField}</th>
                <th className="px-4 py-3 font-semibold text-right">{t.cashCollectedLabel}</th>
                <th className="px-4 py-3 font-semibold text-right">{t.upiCollectedLabel}</th>
                <th className="px-5 py-3 font-semibold text-right">{t.totalRevenueColumn}</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-200 dark:divide-slate-800">
              {[...report.buckets].reverse().map((bucket) => {
                const isSelected = activeBucket?.key === bucket.key;
                return (
                  <tr
                    key={bucket.key}
                    onClick={() => setSelectedKey(bucket.key)}
                    className={`cursor-pointer transition-colors ${
                      isSelected
                        ? 'bg-teal-50/60 dark:bg-teal-950/30'
                        : 'hover:bg-slate-50 dark:hover:bg-slate-800/40'
                    }`}
                  >
                    <td className="px-5 py-3 font-medium text-slate-900 dark:text-slate-100 whitespace-nowrap">
                      {bucket.label}
                    </td>
                    <td className="px-4 py-3 text-right font-mono tabular-nums text-slate-600 dark:text-slate-300">
                      {bucket.billCount}
                    </td>
                    <td className="px-4 py-3 text-right font-mono tabular-nums">
                      {formatCurrencyINR(bucket.consultTotal)}
                    </td>
                    <td className="px-4 py-3 text-right font-mono tabular-nums">
                      {formatCurrencyINR(bucket.medicineTotal)}
                    </td>
                    <td className="px-4 py-3 text-right font-mono tabular-nums">
                      {formatCurrencyINR(bucket.cashTotal)}
                    </td>
                    <td className="px-4 py-3 text-right font-mono tabular-nums">
                      {formatCurrencyINR(bucket.upiTotal)}
                    </td>
                    <td className="px-5 py-3 text-right font-mono font-semibold tabular-nums text-teal-700 dark:text-teal-300">
                      {formatCurrencyINR(bucket.totalRevenue)}
                    </td>
                  </tr>
                );
              })}
            </tbody>
            <tfoot className="bg-slate-50 dark:bg-slate-800/60 border-t border-slate-200 dark:border-slate-800 font-semibold">
              <tr>
                <td className="px-5 py-3">{t.totalRowLabel}</td>
                <td className="px-4 py-3 text-right font-mono tabular-nums">{report.totalBills}</td>
                <td className="px-4 py-3 text-right font-mono tabular-nums">
                  {formatCurrencyINR(report.consultTotal)}
                </td>
                <td className="px-4 py-3 text-right font-mono tabular-nums">
                  {formatCurrencyINR(report.medicineTotal)}
                </td>
                <td className="px-4 py-3 text-right font-mono tabular-nums">
                  {formatCurrencyINR(report.cashTotal)}
                </td>
                <td className="px-4 py-3 text-right font-mono tabular-nums">
                  {formatCurrencyINR(report.upiTotal)}
                </td>
                <td className="px-5 py-3 text-right font-mono tabular-nums text-teal-700 dark:text-teal-300">
                  {formatCurrencyINR(report.totalRevenue)}
                </td>
              </tr>
            </tfoot>
          </table>
        </div>
      </div>
    </div>
  );
}
