import React, { useEffect, useRef, useState } from 'react';
import { Volume2, VolumeX, Languages, Sun, Moon, Stethoscope, Clock } from 'lucide-react';
import { translations } from '../i18n/translations';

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
  const lastSpokenRef = useRef(null);

  const clinicTitle =
    lang === 'mr' ? config?.clinic_name_mr || config?.clinic_name_en : config?.clinic_name_en;
  const doctorTitle =
    lang === 'mr' ? config?.doctor_name_mr || config?.doctor_name_en : config?.doctor_name_en;

  const nowServing = queueState?.nowServing || null;
  const waitingList = queueState?.waitingList || [];
  const avgMins = Number(queueState?.avgConsultMins || config?.avg_consult_mins || 10);

  const speakToken = (entry) => {
    if (!entry || typeof window === 'undefined' || !('speechSynthesis' in window)) return;
    try {
      window.speechSynthesis.cancel();
      const text = t.tvSpeechTemplate
        .replace('{token}', String(entry.token_number))
        .replace('{name}', entry.full_name || '');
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
    const key = `${nowServing.id}-${nowServing.token_number}`;
    if (lastSpokenRef.current !== key) {
      lastSpokenRef.current = key;
      if (voiceEnabled) {
        speakToken(nowServing);
      }
    }
  }, [nowServing?.id, nowServing?.token_number, voiceEnabled, lang]);

  useEffect(() => {
    if (!api?.onTvAnnounce) return undefined;
    return api.onTvAnnounce((payload) => {
      if (voiceEnabled && payload?.token_number) {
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
              {doctorTitle} · {t.tvWindowTitle}
            </p>
          </div>
        </div>

        <div className="flex items-center gap-2 shrink-0">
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
                <div className="text-7xl sm:text-9xl font-bold font-mono tabular-nums text-teal-600 dark:text-teal-400 tracking-tight">
                  #{String(nowServing.token_number).padStart(2, '0')}
                </div>
                <div className="mt-4 text-3xl sm:text-4xl font-semibold">
                  {nowServing.full_name}
                </div>
              </>
            ) : (
              <div className="text-2xl text-slate-500 dark:text-slate-400">{t.noActivePatient}</div>
            )}
          </div>

          <div className="pt-4 border-t border-slate-200 dark:border-slate-800 flex items-center justify-between text-sm text-slate-500 dark:text-slate-400">
            <div className="inline-flex items-center gap-2">
              <Clock className="w-4 h-4 text-teal-600 dark:text-teal-400" />
              <span>
                {t.tvEstWait}: ~{(waitingList.length + (nowServing ? 1 : 0)) * avgMins} {t.minsUnit}
              </span>
            </div>
            <span>{t.tvLastUpdated}</span>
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
                  key={item.id}
                  className="flex items-center justify-between px-5 py-4 rounded-xl bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800"
                >
                  <div className="flex items-center gap-4 min-w-0">
                    <span className="text-2xl font-bold font-mono tabular-nums text-teal-600 dark:text-teal-400 shrink-0">
                      #{String(item.token_number).padStart(2, '0')}
                    </span>
                    <span className="text-lg font-medium truncate">{item.full_name}</span>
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
