import React, { useEffect, useState } from 'react';
import { CalendarClock, MessageCircle, Copy, Share2, CheckCircle2, Users, FileText, IndianRupee } from 'lucide-react';
import { translations } from '../i18n/translations';
import { formatCurrencyINR, sanitizeIndianPhoneDigits } from '../utils/clinicLogic';

export default function RemindersAndSummary({ lang, config, api, showToast }) {
  const t = translations[lang] || translations.en;

  const [followups, setFollowups] = useState([]);
  const [summary, setSummary] = useState({
    date: '',
    patientsSeen: 0,
    prescriptionsCount: 0,
    totalRevenue: 0,
    cashRevenue: 0,
    upiRevenue: 0,
  });

  const loadAll = async () => {
    const [fList, daily] = await Promise.all([api.getFollowups(), api.getDailySummary()]);
    setFollowups(Array.isArray(fList) ? fList : []);
    if (daily && !daily.error && typeof daily.patientsSeen === 'number') setSummary(daily);
  };

  useEffect(() => {
    loadAll();
  }, [api]);

  const clinicTitle =
    lang === 'mr' ? config?.clinic_name_mr || config?.clinic_name_en : config?.clinic_name_en;
  const doctorTitle =
    lang === 'mr' ? config?.doctor_name_mr || config?.doctor_name_en : config?.doctor_name_en;

  const sendWhatsAppReminder = async (item) => {
    const cleanDigits = sanitizeIndianPhoneDigits(item.mobile);
    if (!cleanDigits) {
      showToast(t.mobileInvalidError, 'error');
      return;
    }
    const msg =
      lang === 'mr'
        ? `नमस्कार ${item.full_name}, ${clinicTitle} मधून स्मरणपत्र: तुमची पुढील तपासणी ${item.followup_date} रोजी आहे (${doctorTitle}).`
        : `Hello ${item.full_name}, reminder from ${clinicTitle}: your follow-up visit with ${doctorTitle} is due on ${item.followup_date}.`;
    const win = window.open(
      `https://wa.me/91${cleanDigits}?text=${encodeURIComponent(msg)}`,
      '_blank',
      'noopener,noreferrer'
    );
    if (!win) {
      showToast(t.popupBlockedToast, 'info');
    }
    const res = await api.markFollowupReminded(item.id);
    if (res?.error || res?.ok === false) {
      showToast(t.genericSaveError, 'error');
      return;
    }
    await loadAll();
  };

  const buildDailySummaryText = () => {
    if (lang === 'mr') {
      return [
        `*${clinicTitle} - दैनंदिन अहवाल (${summary.date})*`,
        `${t.totalPatientsSeenLabel}: ${summary.patientsSeen}`,
        `${t.prescriptionsIssuedLabel}: ${summary.prescriptionsCount}`,
        `${t.revenueCollectedLabel}: ${formatCurrencyINR(summary.totalRevenue)} (${t.cashCollectedLabel}: ${formatCurrencyINR(summary.cashRevenue)}, ${t.upiCollectedLabel}: ${formatCurrencyINR(summary.upiRevenue)})`,
      ].join('\n');
    }
    return [
      `*${clinicTitle} - Daily Summary (${summary.date})*`,
      `${t.totalPatientsSeenLabel}: ${summary.patientsSeen}`,
      `${t.prescriptionsIssuedLabel}: ${summary.prescriptionsCount}`,
      `${t.revenueCollectedLabel}: ${formatCurrencyINR(summary.totalRevenue)} (${t.cashCollectedLabel}: ${formatCurrencyINR(summary.cashRevenue)}, ${t.upiCollectedLabel}: ${formatCurrencyINR(summary.upiRevenue)})`,
    ].join('\n');
  };

  const handleCopySummary = async () => {
    try {
      await navigator.clipboard.writeText(buildDailySummaryText());
      showToast(t.summaryCopiedToast, 'success');
    } catch {
      showToast(t.summaryCopiedToast, 'info');
    }
  };

  const handleShareSummaryWhatsApp = () => {
    const text = buildDailySummaryText();
    const win = window.open(`https://wa.me/?text=${encodeURIComponent(text)}`, '_blank', 'noopener,noreferrer');
    if (!win) {
      showToast(t.popupBlockedToast, 'info');
    }
  };

  return (
    <div className="space-y-6">
      <div>
        <h1 className="text-xl font-bold tracking-tight">{t.remindersTitle}</h1>
        <p className="text-sm text-slate-500 dark:text-slate-400">{t.remindersSubtitle}</p>
      </div>

      <div className="grid grid-cols-1 lg:grid-cols-12 gap-6 items-start">
        {/* Upcoming Follow-ups */}
        <div className="lg:col-span-7 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-5 space-y-4">
          <div className="flex items-center gap-2 border-b border-slate-200 dark:border-slate-800 pb-3">
            <CalendarClock className="w-4 h-4 text-teal-600 dark:text-teal-400" />
            <h2 className="font-semibold text-base">{t.upcomingFollowupsTitle}</h2>
          </div>

          {followups.length === 0 ? (
            <p className="text-sm text-slate-500 dark:text-slate-400 py-8 text-center">
              {t.noFollowupsText}
            </p>
          ) : (
            <div className="divide-y divide-slate-200 dark:divide-slate-800">
              {followups.map((item) => (
                <div
                  key={item.id}
                  className="py-3 flex flex-col sm:flex-row sm:items-center justify-between gap-3"
                >
                  <div>
                    <div className="font-semibold text-sm">{item.full_name}</div>
                    <div className="text-xs text-slate-500 dark:text-slate-400 flex flex-wrap items-center gap-2">
                      <span className="font-mono tabular-nums">{item.mobile}</span>
                      <span>·</span>
                      <span>{item.diagnosis || '-'}</span>
                      <span>·</span>
                      <span className="font-mono tabular-nums text-teal-700 dark:text-teal-400">
                        {t.followupDueLabel}: {item.followup_date}
                      </span>
                    </div>
                  </div>

                  <div className="flex items-center gap-2 shrink-0">
                    {item.followup_reminded ? (
                      <span className="inline-flex items-center gap-1 text-xs font-medium text-emerald-600 dark:text-emerald-400">
                        <CheckCircle2 className="w-3.5 h-3.5" />
                        <span>{t.remindedBadge}</span>
                      </span>
                    ) : null}
                    <button
                      type="button"
                      onClick={() => sendWhatsAppReminder(item)}
                      className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-semibold rounded-lg border border-emerald-300 dark:border-emerald-800 text-emerald-700 dark:text-emerald-300 hover:bg-emerald-50 dark:hover:bg-emerald-950/40 whitespace-nowrap"
                    >
                      <MessageCircle className="w-3.5 h-3.5" />
                      <span>{t.sendWhatsAppReminderBtn}</span>
                    </button>
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>

        {/* Daily Clinic Summary */}
        <div className="lg:col-span-5 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-5 space-y-5">
          <div className="flex items-center justify-between border-b border-slate-200 dark:border-slate-800 pb-3">
            <h2 className="font-semibold text-base">{t.dailySummaryTitle}</h2>
            <span className="text-xs font-mono tabular-nums text-slate-500">{summary.date}</span>
          </div>

          <div className="space-y-3">
            <div className="flex items-center justify-between p-3 rounded-lg bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800">
              <div className="flex items-center gap-2.5 text-sm">
                <Users className="w-4 h-4 text-teal-600 dark:text-teal-400" />
                <span>{t.totalPatientsSeenLabel}</span>
              </div>
              <span className="text-lg font-bold font-mono tabular-nums">{summary.patientsSeen}</span>
            </div>

            <div className="flex items-center justify-between p-3 rounded-lg bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800">
              <div className="flex items-center gap-2.5 text-sm">
                <FileText className="w-4 h-4 text-teal-600 dark:text-teal-400" />
                <span>{t.prescriptionsIssuedLabel}</span>
              </div>
              <span className="text-lg font-bold font-mono tabular-nums">
                {summary.prescriptionsCount}
              </span>
            </div>

            <div className="flex items-center justify-between p-3 rounded-lg bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800">
              <div className="flex items-center gap-2.5 text-sm">
                <IndianRupee className="w-4 h-4 text-teal-600 dark:text-teal-400" />
                <span>{t.revenueCollectedLabel}</span>
              </div>
              <span className="text-lg font-bold font-mono tabular-nums text-teal-600 dark:text-teal-400">
                {formatCurrencyINR(summary.totalRevenue)}
              </span>
            </div>
          </div>

          <div className="flex flex-wrap gap-2 pt-2">
            <button
              type="button"
              onClick={handleShareSummaryWhatsApp}
              className="flex-1 inline-flex items-center justify-center gap-1.5 px-4 py-2 text-xs font-semibold rounded-lg bg-teal-600 hover:bg-teal-700 text-white whitespace-nowrap"
            >
              <Share2 className="w-3.5 h-3.5" />
              <span>{t.shareSummaryWhatsAppBtn}</span>
            </button>
            <button
              type="button"
              onClick={handleCopySummary}
              className="inline-flex items-center justify-center gap-1.5 px-4 py-2 text-xs font-medium rounded-lg border border-slate-300 dark:border-slate-700 hover:bg-slate-100 dark:hover:bg-slate-800 whitespace-nowrap"
            >
              <Copy className="w-3.5 h-3.5" />
              <span>{t.copySummaryBtn}</span>
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
