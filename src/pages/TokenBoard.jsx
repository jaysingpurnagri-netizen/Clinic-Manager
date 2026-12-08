import React, { useEffect, useRef, useState } from 'react';
import { Volume2, VolumeX, Languages, Sun, Moon, Stethoscope, Clock, ShieldCheck, Wifi, WifiOff } from 'lucide-react';
import { translations } from '../i18n/translations';
import { formatTvAnnouncementText } from '../utils/clinicLogic';

export default function TokenBoard({
  lang,
  onToggleLang,
  darkMode,
  onToggleDark,
  config,
  api,
  queueState,
  onRefreshQueue,
}) {
  const t = translations[lang] || translations.en;
  const [voiceEnabled, setVoiceEnabled] = useState(true);
  const [connStatus, setConnStatus] = useState(() => api?.getConnectionStatus?.() || 'connected');
  const lastAnnouncedKeyRef = useRef(null);
  const initialMountRef = useRef(true);

  const clinicTitle =
    lang === 'mr' ? config?.clinic_name_mr || config?.clinic_name_en : config?.clinic_name_en;
  const doctorTitle =
    lang === 'mr' ? config?.doctor_name_mr || config?.doctor_name_en : config?.doctor_name_en;

  const nowServing = queueState?.nowServing || null;
  const waitingList = queueState?.waitingList || [];
  const avgMins = Number(queueState?.avgConsultMins || config?.avg_consult_mins || 10);

  useEffect(() => {
    if (!api?.onConnectionStatus) return undefined;
    return api.onConnectionStatus((status) => setConnStatus(status));
  }, [api]);

  const speakToken = (entry) => {
    if (!entry || typeof window === 'undefined' || !('speechSynthesis' in window)) return;
    try {
      window.speechSynthesis.cancel();
      const text = formatTvAnnouncementText(entry.token_number, lang);
      const utterance = new SpeechSynthesisUtterance(text);
      utterance.lang = lang === 'mr' ? 'mr-IN' : 'en-IN';
      utterance.rate = 0.92;
      window.speechSynthesis.speak(utterance);
    } catch {
      // ignore speech synthesis errors on headless browsers
    }
  };

  useEffect(() => {
    if (!nowServing) return;
    const key = `serving-${nowServing.token_number}-${nowServing.called_at || ''}`;
    if (initialMountRef.current) {
      initialMountRef.current = false;
      lastAnnouncedKeyRef.current = key;
      return;
    }
    if (lastAnnouncedKeyRef.current !== key) {
      lastAnnouncedKeyRef.current = key;
      if (voiceEnabled) {
        speakToken(nowServing);
      }
    }
  }, [nowServing?.token_number, nowServing?.called_at, voiceEnabled, lang]);

  useEffect(() => {
    if (!api?.onTvAnnounce) return undefined;
    return api.onTvAnnounce((payload) => {
      if (!payload?.token_number) return;
      const announceKey = payload.announceId
        ? `id-${payload.announceId}`
        : `manual-${payload.token_number}-${payload.called_at || ''}`;
      if (lastAnnouncedKeyRef.current === announceKey) return;
      lastAnnouncedKeyRef.current = announceKey;
      if (voiceEnabled) {
        speakToken(payload);
      }
    });
  }, [api, voiceEnabled, lang]);

  useEffect(() => {
    const timer = setInterval(() => {
      onRefreshQueue?.();
    }, 5000);
    return () => clearInterval(timer);
  }, [onRefreshQueue]);

  const statusBadge = () => {
    if (connStatus === 'connected') {
      return (
        <span className="inline-flex items-center gap-1.5 text-xs font-medium text-emerald-700 dark:text-emerald-400">
          <span className="h-2 w-2 rounded-full bg-emerald-500" />
          <Wifi className="w-3.5 h-3.5" />
          <span>{t.statusConnected}</span>
        </span>
      );
    }
    if (connStatus === 'reconnecting') {
      return (
        <span className="inline-flex items-center gap-1.5 text-xs font-medium text-amber-700 dark:text-amber-400">
          <span className="h-2 w-2 rounded-full bg-amber-500 animate-pulse" />
          <Wifi className="w-3.5 h-3.5" />
          <span>{t.statusReconnecting}</span>
        </span>
      );
    }
    return (
      <span className="inline-flex items-center gap-1.5 text-xs font-medium text-red-700 dark:text-red-400">
        <span className="h-2 w-2 rounded-full bg-red-500" />
        <WifiOff className="w-3.5 h-3.5" />
        <span>{t.statusOffline}</span>
      </span>
    );
  };

  return (
    <div className="min-h-screen bg-slate-50 text-slate-900 dark:bg-slate-950 dark:text-slate-100 flex flex-col justify-between p-6 md:p-10">
      <header className="flex flex-wrap items-center justify-between gap-4 border-b border-slate-200 dark:border-slate-800 pb-5">
        <div className="flex items-center gap-4">
          {config?.logo_data_url ? (
            <img
              src={config.logo_data_url}
              alt={clinicTitle}
              className="w-12 h-12 rounded-xl object-contain bg-white border border-slate-200 dark:border-slate-700 p-1"
            />
          ) : (
            <div className="w-12 h-12 rounded-xl bg-teal-600 text-white flex items-center justify-center">
              <Stethoscope className="w-6 h-6" />
            </div>
          )}
          <div>
            <h1 className="text-2xl md:text-3xl font-bold tracking-tight">
              {clinicTitle || t.appName}
            </h1>
            <p className="text-sm text-slate-500 dark:text-slate-400">
              {doctorTitle ? `${doctorTitle} · ` : ''}
              {t.tvWindowTitle}
            </p>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2 shrink-0">
          <div className="px-3 py-1.5 rounded-lg border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900">
            {statusBadge()}
          </div>
          <button
            type="button"
            onClick={() => nowServing && speakToken(nowServing)}
            disabled={!nowServing}
            className="inline-flex items-center gap-2 px-3.5 py-2 text-sm font-medium rounded-lg bg-teal-600 hover:bg-teal-500 text-white disabled:opacity-40 whitespace-nowrap"
          >
            <Volume2 className="w-4 h-4" />
            <span>{t.tvVoiceBtn}</span>
          </button>
          <button
            type="button"
            onClick={() => setVoiceEnabled((v) => !v)}
            className="inline-flex items-center gap-1.5 px-3 py-2 text-sm font-medium rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 hover:bg-slate-100 dark:hover:bg-slate-800 whitespace-nowrap"
          >
            {voiceEnabled ? <Volume2 className="w-4 h-4 text-teal-600 dark:text-teal-400" /> : <VolumeX className="w-4 h-4 text-slate-400" />}
            <span>{voiceEnabled ? t.tvMuteVoice : t.tvMutedVoice}</span>
          </button>
          <button
            type="button"
            onClick={onToggleLang}
            className="inline-flex items-center gap-1.5 px-3 py-2 text-sm font-medium rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 hover:bg-slate-100 dark:hover:bg-slate-800 whitespace-nowrap"
          >
            <Languages className="w-4 h-4 text-teal-600 dark:text-teal-400" />
            <span>{t.langToggleLabel}</span>
          </button>
          <button
            type="button"
            onClick={onToggleDark}
            aria-label={darkMode ? t.lightMode : t.darkMode}
            className="p-2 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 hover:bg-slate-100 dark:hover:bg-slate-800"
          >
            {darkMode ? <Sun className="w-4 h-4 text-amber-400" /> : <Moon className="w-4 h-4 text-slate-600" />}
          </button>
        </div>
      </header>

      <main className="flex-1 grid grid-cols-1 lg:grid-cols-12 gap-8 py-8 items-stretch">
        <section className="lg:col-span-7 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-2xl p-8 flex flex-col justify-between">
          <div className="flex items-center justify-between">
            <span className="text-sm font-semibold tracking-wider text-teal-600 dark:text-teal-400 uppercase">
              {t.tvNowServing}
            </span>
            <span className="text-sm text-slate-500 dark:text-slate-400 tabular-nums">
              {t.completedTodayLabel}: {queueState?.completedCount ?? 0}
            </span>
          </div>

          <div className="my-auto py-8 text-center">
            {nowServing ? (
              <>
                <div className="text-8xl sm:text-9xl font-bold font-mono tabular-nums text-teal-600 dark:text-teal-400 tracking-tight">
                  #{String(nowServing.token_number).padStart(2, '0')}
                </div>
                <p className="mt-5 text-lg sm:text-xl font-medium text-slate-600 dark:text-slate-300">
                  {formatTvAnnouncementText(nowServing.token_number, lang)}
                </p>
              </>
            ) : (
              <div className="text-2xl text-slate-500 dark:text-slate-400">{t.noActivePatient}</div>
            )}
          </div>

          <div className="pt-4 border-t border-slate-200 dark:border-slate-800 flex flex-wrap items-center justify-between gap-2 text-sm text-slate-500 dark:text-slate-400">
            <div className="inline-flex items-center gap-2">
              <Clock className="w-4 h-4 text-teal-600 dark:text-teal-400" />
              <span>
                {t.tvEstWait}: ~{(waitingList.length + (nowServing ? 1 : 0)) * avgMins} {t.minsUnit}
              </span>
            </div>
            <span className="inline-flex items-center gap-1.5 text-xs">
              <ShieldCheck className="w-3.5 h-3.5 text-teal-600 dark:text-teal-400" />
              <span>{t.privacyTvNotice}</span>
            </span>
          </div>
        </section>

        <section className="lg:col-span-5 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-2xl p-8 flex flex-col">
          <div className="flex items-center justify-between mb-6">
            <h2 className="text-lg font-semibold tracking-wider uppercase">
              {t.tvUpNext}
            </h2>
            <span className="text-sm text-slate-500 dark:text-slate-400 tabular-nums">
              {waitingList.length} {t.waitingCountLabel}
            </span>
          </div>

          {waitingList.length === 0 ? (
            <div className="flex-1 flex items-center justify-center text-slate-500 dark:text-slate-400 text-lg">
              {t.tvWaitingEmpty}
            </div>
          ) : (
            <div className="space-y-3">
              {waitingList.slice(0, 6).map((item, idx) => (
                <div
                  key={item.id || item.token_number}
                  className="flex items-center justify-between px-5 py-4 rounded-xl bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800"
                >
                  <div className="flex items-center gap-3 min-w-0">
                    <span className="text-2xl font-bold font-mono tabular-nums text-teal-600 dark:text-teal-400 shrink-0">
                      #{String(item.token_number).padStart(2, '0')}
                    </span>
                    <span className="text-sm font-medium text-slate-500 dark:text-slate-400">
                      {t.tokenPrefix}{item.token_number}
                    </span>
                  </div>
                  <span className="text-sm text-slate-500 dark:text-slate-400 tabular-nums shrink-0">
                    ~{(idx + (nowServing ? 1 : 0)) * avgMins} {t.minsUnit}
                  </span>
                </div>
              ))}
            </div>
          )}
        </section>
      </main>
    </div>
  );
}
