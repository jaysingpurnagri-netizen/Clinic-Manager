import React, { useEffect, useState } from 'react';
import { Clock, Languages, Stethoscope, Users, CheckCircle2, AlertTriangle, Wifi, WifiOff } from 'lucide-react';
import { translations } from '../i18n/translations';
import { getPatientQueuePosition } from '../utils/clinicLogic';
import { MobileInstallOptionsCard } from '../components/PWAInstallButton';

export default function PatientLive({
  lang,
  onToggleLang,
  config,
  api,
  queueState,
  tokenNumber,
  onRefreshQueue,
}) {
  const t = translations[lang] || translations.en;
  const [connStatus, setConnStatus] = useState(() => api?.getConnectionStatus?.() || 'connected');
  const clinicTitle =
    lang === 'mr' ? config?.clinic_name_mr || config?.clinic_name_en : config?.clinic_name_en;
  const doctorTitle =
    lang === 'mr' ? config?.doctor_name_mr || config?.doctor_name_en : config?.doctor_name_en;

  useEffect(() => {
    if (!api?.onConnectionStatus) return undefined;
    return api.onConnectionStatus((status) => setConnStatus(status));
  }, [api]);

  useEffect(() => {
    const timer = setInterval(() => {
      onRefreshQueue?.();
    }, 5000);
    return () => clearInterval(timer);
  }, [onRefreshQueue]);

  const entries = queueState?.entries || [];
  const avgMins = Number(queueState?.avgConsultMins || config?.avg_consult_mins || 10);
  const pos = getPatientQueuePosition(entries, Number(tokenNumber), avgMins);

  return (
    <div className="min-h-screen bg-slate-50 dark:bg-slate-950 text-slate-900 dark:text-slate-100 p-4 flex flex-col items-center justify-center">
      <div className="max-w-md w-full bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-2xl p-6 space-y-6">
        <div className="flex items-center justify-between gap-3 border-b border-slate-200 dark:border-slate-800 pb-4">
          <div className="flex items-center gap-2.5 min-w-0">
            <div className="w-9 h-9 rounded-lg bg-teal-600 text-white flex items-center justify-center shrink-0">
              <Stethoscope className="w-5 h-5" />
            </div>
            <div className="min-w-0">
              <h1 className="font-bold text-base truncate">{clinicTitle || t.appName}</h1>
              <p className="text-xs text-slate-500 dark:text-slate-400 truncate">{doctorTitle}</p>
            </div>
          </div>

          <button
            type="button"
            onClick={onToggleLang}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded-lg border border-slate-200 dark:border-slate-700 hover:bg-slate-100 dark:hover:bg-slate-800 shrink-0 whitespace-nowrap"
          >
            <Languages className="w-3.5 h-3.5 text-teal-600 dark:text-teal-400" />
            <span>{t.langToggleLabel}</span>
          </button>
        </div>

        <div className="text-center space-y-2">
          <p className="text-xs font-medium text-slate-500 dark:text-slate-400 uppercase tracking-wider">
            {t.patientLiveYourToken}
          </p>
          <div className="text-6xl font-bold font-mono tabular-nums text-teal-600 dark:text-teal-400">
            #{String(tokenNumber || 0).padStart(2, '0')}
          </div>
          <p className="text-xs text-slate-500 dark:text-slate-400">{t.patientLiveTitle}</p>
        </div>

        {!pos.found ? (
          <div className="p-4 rounded-xl bg-amber-50 dark:bg-amber-950/40 border border-amber-200 dark:border-amber-900 text-amber-800 dark:text-amber-300 text-sm text-center">
            {t.patientLiveNotFound}
          </div>
        ) : pos.status === 'SERVING' ? (
          <div className="p-4 rounded-xl bg-emerald-50 dark:bg-emerald-950/40 border border-emerald-200 dark:border-emerald-900 text-emerald-800 dark:text-emerald-300 text-sm flex items-center gap-3">
            <CheckCircle2 className="w-5 h-5 shrink-0" />
            <span>{t.patientLiveServingNowMsg}</span>
          </div>
        ) : pos.status === 'COMPLETED' || pos.status === 'BILLED' ? (
          <div className="p-4 rounded-xl bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-200 text-sm text-center">
            {t.patientLiveCompletedMsg}
          </div>
        ) : pos.status === 'SKIPPED' ? (
          <div className="p-4 rounded-xl bg-red-50 dark:bg-red-950/40 border border-red-200 dark:border-red-900 text-red-700 dark:text-red-300 text-sm flex items-center gap-3">
            <AlertTriangle className="w-5 h-5 shrink-0" />
            <span>{t.patientLiveSkippedMsg}</span>
          </div>
        ) : (
          <div className="grid grid-cols-3 gap-3 text-center">
            <div className="p-3 rounded-xl bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800">
              <div className="text-xs text-slate-500 dark:text-slate-400 mb-1">
                {t.patientLiveNowServing}
              </div>
              <div className="text-xl font-bold font-mono tabular-nums">
                {pos.nowServingToken ? `#${pos.nowServingToken}` : '-'}
              </div>
            </div>
            <div className="p-3 rounded-xl bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800">
              <div className="text-xs text-slate-500 dark:text-slate-400 mb-1 flex items-center justify-center gap-1">
                <Users className="w-3.5 h-3.5" />
                <span>{t.patientLiveAhead}</span>
              </div>
              <div className="text-xl font-bold font-mono tabular-nums">{pos.aheadCount}</div>
            </div>
            <div className="p-3 rounded-xl bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800">
              <div className="text-xs text-slate-500 dark:text-slate-400 mb-1 flex items-center justify-center gap-1">
                <Clock className="w-3.5 h-3.5" />
                <span>{t.patientLiveEstWait}</span>
              </div>
              <div className="text-xl font-bold font-mono tabular-nums text-teal-600 dark:text-teal-400">
                {pos.estimatedWaitMins} {t.minsUnit}
              </div>
            </div>
          </div>
        )}

        <MobileInstallOptionsCard lang={lang} />

        <div className="flex items-center justify-center gap-2 text-xs text-slate-500 dark:text-slate-400">
          {connStatus === 'connected' ? (
            <Wifi className="w-3.5 h-3.5 text-emerald-500" />
          ) : (
            <WifiOff className="w-3.5 h-3.5 text-amber-500" />
          )}
          <span>
            {connStatus === 'connected'
              ? t.statusConnected
              : connStatus === 'reconnecting'
              ? t.statusReconnecting
              : t.statusOffline}
          </span>
          <span>·</span>
          <span>{t.patientLiveAutoRefresh}</span>
        </div>
      </div>
    </div>
  );
}
