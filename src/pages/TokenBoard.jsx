import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  Volume2,
  VolumeX,
  Languages,
  Sun,
  Moon,
  Stethoscope,
  Clock,
  ShieldCheck,
  Wifi,
  WifiOff,
  Pin,
  Maximize2,
  Minimize2,
  Lock,
} from 'lucide-react';
import { translations } from '../i18n/translations';
import { buildTvSpeechSteps, formatTvAnnouncementText } from '../utils/clinicLogic';

const VOICE_LANG_STORAGE_KEY = 'clinic_tv_voice_lang';

function readStoredVoiceLangMode() {
  if (typeof window === 'undefined') return 'auto';
  try {
    const val = window.localStorage.getItem(VOICE_LANG_STORAGE_KEY);
    return ['auto', 'en', 'mr', 'both'].includes(val) ? val : 'auto';
  } catch {
    return 'auto';
  }
}

export default function TokenBoard({
  lang,
  onToggleLang,
  darkMode,
  onToggleDark,
  config,
  api,
  queueState,
  onRefreshQueue,
  tvPinned = false,
  onToggleTvPinned,
  onExitTvMode,
  showToast,
}) {
  const t = translations[lang] || translations.en;
  const [voiceEnabled, setVoiceEnabled] = useState(true);
  const [voiceLangMode, setVoiceLangMode] = useState(readStoredVoiceLangMode);
  const [availableVoices, setAvailableVoices] = useState([]);
  const [audioBlocked, setAudioBlocked] = useState(false);
  const [phoneticNotice, setPhoneticNotice] = useState(false);
  const [connStatus, setConnStatus] = useState(() => api?.getConnectionStatus?.() || 'connected');
  const [desktopAutoOpen, setDesktopAutoOpen] = useState(false);
  const [isFullscreen, setIsFullscreen] = useState(false);

  const voicesRef = useRef([]);
  const voiceEnabledRef = useRef(voiceEnabled);
  const voiceLangModeRef = useRef(voiceLangMode);
  const langRef = useRef(lang);

  const mountedServingInitializedRef = useRef(false);
  const lastServingKeyRef = useRef(null);
  const lastAnnounceIdRef = useRef(null);
  const lastSpokenStampRef = useRef({ tokenNumber: '', at: 0 });
  const pendingBlockedEntryRef = useRef(null);
  const speechSeqRef = useRef(0);
  const speechTimerRef = useRef(null);
  const activeUtterancesRef = useRef([]);
  const audioCtxRef = useRef(null);

  voiceEnabledRef.current = voiceEnabled;
  voiceLangModeRef.current = voiceLangMode;
  langRef.current = lang;
  voicesRef.current = availableVoices;

  const clinicTitle =
    lang === 'mr' ? config?.clinic_name_mr || config?.clinic_name_en : config?.clinic_name_en;
  const doctorTitle =
    lang === 'mr' ? config?.doctor_name_mr || config?.doctor_name_en : config?.doctor_name_en;

  const nowServing = queueState?.nowServing || null;
  const waitingList = queueState?.waitingList || [];
  const avgMins = Number(queueState?.avgConsultMins || config?.avg_consult_mins || 10);

  // Persist TV voice language choice ('auto' | 'en' | 'mr' | 'both')
  const handleVoiceLangChange = (nextMode) => {
    const valid = ['auto', 'en', 'mr', 'both'].includes(nextMode) ? nextMode : 'auto';
    setVoiceLangMode(valid);
    voiceLangModeRef.current = valid;
    try {
      window.localStorage.setItem(VOICE_LANG_STORAGE_KEY, valid);
    } catch {
      // ignore storage errors
    }
  };

  // Load browser/Electron OS voices asynchronously via voiceschanged
  useEffect(() => {
    if (typeof window === 'undefined' || !('speechSynthesis' in window)) return undefined;
    const synth = window.speechSynthesis;
    const syncVoices = () => {
      try {
        const list = synth.getVoices() || [];
        voicesRef.current = list;
        setAvailableVoices(list);
      } catch {
        // ignore headless voice query failures
      }
    };
    syncVoices();
    synth.addEventListener?.('voiceschanged', syncVoices);
    return () => {
      synth.removeEventListener?.('voiceschanged', syncVoices);
    };
  }, []);

  // Cleanup active speech timers/utterances on unmount
  useEffect(() => {
    return () => {
      speechSeqRef.current += 1;
      if (speechTimerRef.current) {
        clearTimeout(speechTimerRef.current);
        speechTimerRef.current = null;
      }
      activeUtterancesRef.current = [];
      try {
        window.speechSynthesis?.cancel?.();
      } catch {
        // ignore
      }
    };
  }, []);

  useEffect(() => {
    if (!api?.onConnectionStatus) return undefined;
    return api.onConnectionStatus((status) => {
      setConnStatus(status);
      if (status === 'connected') {
        onRefreshQueue?.();
      }
    });
  }, [api, onRefreshQueue]);

  useEffect(() => {
    if (api?.isElectron && typeof api.getTvPrefs === 'function') {
      api.getTvPrefs().then((prefs) => {
        if (prefs?.ok) {
          setDesktopAutoOpen(Boolean(prefs.autoOpen));
          setIsFullscreen(Boolean(prefs.fullscreen));
        }
      }).catch(() => {});
      return undefined;
    }
    if (typeof document === 'undefined') return undefined;
    const onFsChange = () => setIsFullscreen(Boolean(document.fullscreenElement));
    document.addEventListener('fullscreenchange', onFsChange);
    return () => document.removeEventListener('fullscreenchange', onFsChange);
  }, [api]);

  // Keep Smart TV / Waiting Room display awake while open
  useEffect(() => {
    if (typeof navigator === 'undefined' || !('wakeLock' in navigator)) return undefined;
    let wakeSentinel = null;
    let active = true;
    const requestWake = async () => {
      if (!active || document.visibilityState !== 'visible') return;
      try {
        wakeSentinel = await navigator.wakeLock.request('screen');
      } catch {
        // ignore if unsupported or blocked by policy
      }
    };
    requestWake();
    const onVis = () => {
      if (document.visibilityState === 'visible') requestWake();
    };
    document.addEventListener('visibilitychange', onVis);
    return () => {
      active = false;
      document.removeEventListener('visibilitychange', onVis);
      wakeSentinel?.release?.().catch(() => {});
    };
  }, []);

  const handleToggleAutoOpen = async () => {
    if (api?.isElectron && typeof api.setTvPrefs === 'function') {
      const next = !desktopAutoOpen;
      const res = await api.setTvPrefs({ autoOpen: next });
      if (res?.ok) {
        setDesktopAutoOpen(Boolean(res.autoOpen));
        showToast?.(next ? t.tvAutoSetupSavedToast : t.tvAutoSetupOffToast, 'info');
      }
      return;
    }
    onToggleTvPinned?.();
  };

  const handleToggleFullscreen = async () => {
    if (api?.isElectron && typeof api.setTvPrefs === 'function') {
      const next = !isFullscreen;
      const res = await api.setTvPrefs({ fullscreen: next });
      if (res?.ok) setIsFullscreen(Boolean(res.fullscreen));
      return;
    }
    if (typeof document === 'undefined') return;
    try {
      if (document.fullscreenElement) {
        await document.exitFullscreen();
      } else {
        await document.documentElement.requestFullscreen?.();
      }
    } catch {
      // ignore if TV browser restricts programmatic fullscreen
    }
  };

  const playClinicChime = useCallback(() => {
    if (typeof window === 'undefined') return;
    try {
      const AudioCtx = window.AudioContext || window.webkitAudioContext;
      if (!AudioCtx) return;
      if (!audioCtxRef.current || audioCtxRef.current.state === 'closed') {
        audioCtxRef.current = new AudioCtx();
      }
      const ctx = audioCtxRef.current;
      if (ctx.state === 'suspended') {
        ctx.resume().catch(() => {});
      }
      const now = ctx.currentTime;
      const tones = [
        { freq: 659.25, start: 0, dur: 0.14 },
        { freq: 880, start: 0.15, dur: 0.22 },
      ];
      for (const tone of tones) {
        const osc = ctx.createOscillator();
        const gain = ctx.createGain();
        osc.type = 'sine';
        osc.frequency.setValueAtTime(tone.freq, now + tone.start);
        gain.gain.setValueAtTime(0.0001, now + tone.start);
        gain.gain.exponentialRampToValueAtTime(0.11, now + tone.start + 0.02);
        gain.gain.exponentialRampToValueAtTime(0.0001, now + tone.start + tone.dur);
        osc.connect(gain);
        gain.connect(ctx.destination);
        osc.start(now + tone.start);
        osc.stop(now + tone.start + tone.dur + 0.02);
      }
    } catch {
      // ignore AudioContext restriction on locked TVs
    }
  }, []);

  const speakToken = useCallback((entry, opts = {}) => {
    if (!entry?.token_number) return;
    const isManual = Boolean(opts.manual);
    if (!isManual && !voiceEnabledRef.current) return;

    lastSpokenStampRef.current = {
      tokenNumber: String(entry.token_number),
      at: Date.now(),
    };

    if (typeof window === 'undefined' || !('speechSynthesis' in window)) return;
    const synth = window.speechSynthesis;

    try {
      const voicesNow = voicesRef.current?.length ? voicesRef.current : synth.getVoices?.() || [];
      if (voicesNow.length && voicesNow !== voicesRef.current) {
        voicesRef.current = voicesNow;
        setAvailableVoices(voicesNow);
      }

      const steps = buildTvSpeechSteps({
        tokenNumber: entry.token_number,
        voiceLangMode: voiceLangModeRef.current,
        uiLang: langRef.current,
        voices: voicesNow,
      });

      setPhoneticNotice(steps.some((s) => s.usesPhoneticFallback));

      speechSeqRef.current += 1;
      const runSeq = speechSeqRef.current;

      if (speechTimerRef.current) {
        clearTimeout(speechTimerRef.current);
        speechTimerRef.current = null;
      }
      activeUtterancesRef.current = [];

      const needsCancel = Boolean(synth.speaking || synth.pending);
      if (needsCancel) {
        synth.cancel();
      }

      playClinicChime();

      const speakStepAt = (idx) => {
        if (runSeq !== speechSeqRef.current || idx >= steps.length) {
          activeUtterancesRef.current = [];
          return;
        }
        const step = steps[idx];
        const utterance = new SpeechSynthesisUtterance(step.text);
        utterance.lang = step.speechLang;
        if (step.voice) {
          utterance.voice = step.voice;
        }
        utterance.rate = step.lang === 'mr' ? 0.9 : 0.94;
        utterance.pitch = 1.0;

        activeUtterancesRef.current.push(utterance);

        utterance.onstart = () => {
          if (runSeq === speechSeqRef.current) {
            setAudioBlocked(false);
            pendingBlockedEntryRef.current = null;
          }
        };

        utterance.onend = () => {
          if (runSeq !== speechSeqRef.current) return;
          if (idx + 1 < steps.length) {
            speechTimerRef.current = setTimeout(() => {
              speakStepAt(idx + 1);
            }, 220);
          } else {
            activeUtterancesRef.current = [];
          }
        };

        utterance.onerror = (ev) => {
          if (runSeq !== speechSeqRef.current) return;
          const errCode = String(ev?.error || '').toLowerCase();
          if (errCode === 'not-allowed') {
            setAudioBlocked(true);
            pendingBlockedEntryRef.current = entry;
            return;
          }
          if (idx + 1 < steps.length && errCode !== 'canceled' && errCode !== 'interrupted') {
            speechTimerRef.current = setTimeout(() => {
              speakStepAt(idx + 1);
            }, 180);
          } else {
            activeUtterancesRef.current = [];
          }
        };

        try {
          synth.resume?.();
        } catch {
          // ignore
        }
        synth.speak(utterance);
      };

      // Defer briefly after cancel() or chime so Chromium doesn't drop the new utterance
      speechTimerRef.current = setTimeout(() => {
        speakStepAt(0);
      }, needsCancel ? 85 : 160);
    } catch {
      // ignore speech synthesis errors on headless browsers
    }
  }, [playClinicChime]);

  const handleEnableAudioClick = () => {
    setAudioBlocked(false);
    const target = pendingBlockedEntryRef.current || nowServing;
    pendingBlockedEntryRef.current = null;
    if (target) {
      speakToken(target, { manual: true });
    } else {
      playClinicChime();
    }
  };

  // Speak automatically whenever nowServing changes to a new token / call timestamp
  useEffect(() => {
    const nextKey = nowServing
      ? `serving-${nowServing.token_number}-${nowServing.called_at || ''}`
      : null;

    if (!mountedServingInitializedRef.current) {
      mountedServingInitializedRef.current = true;
      lastServingKeyRef.current = nextKey;
      return;
    }

    if (nextKey && lastServingKeyRef.current !== nextKey) {
      lastServingKeyRef.current = nextKey;
      const recentlySpokenViaEvent =
        lastSpokenStampRef.current.tokenNumber === String(nowServing.token_number) &&
        Date.now() - lastSpokenStampRef.current.at < 4000;
      if (!recentlySpokenViaEvent) {
        speakToken(nowServing);
      }
    } else if (!nextKey) {
      lastServingKeyRef.current = null;
    }
  }, [nowServing?.token_number, nowServing?.called_at, speakToken]);

  // Listen to explicit WS / IPC tv:announce events (Call Next, Select Patient, or Manual "Announce on TV")
  useEffect(() => {
    if (!api?.onTvAnnounce) return undefined;
    return api.onTvAnnounce((payload) => {
      if (!payload?.token_number) return;
      if (payload.announceId && lastAnnounceIdRef.current === payload.announceId) {
        return;
      }
      if (payload.announceId) {
        lastAnnounceIdRef.current = payload.announceId;
      }
      if (payload.force || voiceEnabledRef.current) {
        speakToken(payload, { manual: Boolean(payload.force) });
      }
    });
  }, [api, speakToken]);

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
            onClick={() => nowServing && speakToken(nowServing, { manual: true })}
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
          <select
            aria-label={t.tvVoiceLangAria}
            value={voiceLangMode}
            onChange={(e) => handleVoiceLangChange(e.target.value)}
            className="px-2.5 py-2 text-sm font-medium rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 hover:bg-slate-100 dark:hover:bg-slate-800 focus:outline-none focus:ring-2 focus:ring-teal-500"
          >
            <option value="auto">{t.tvVoiceLangAuto}</option>
            <option value="both">{t.tvVoiceLangBoth}</option>
            <option value="en">{t.tvVoiceLangEn}</option>
            <option value="mr">{t.tvVoiceLangMr}</option>
          </select>
          <button
            type="button"
            onClick={handleToggleAutoOpen}
            className={`inline-flex items-center gap-1.5 px-3 py-2 text-sm font-medium rounded-lg border whitespace-nowrap transition-colors ${
              (api?.isElectron ? desktopAutoOpen : tvPinned)
                ? 'border-teal-500 bg-teal-50 dark:bg-teal-950/60 text-teal-700 dark:text-teal-300'
                : 'border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 hover:bg-slate-100 dark:hover:bg-slate-800'
            }`}
          >
            <Pin className="w-4 h-4 shrink-0" />
            <span>
              {(api?.isElectron ? desktopAutoOpen : tvPinned)
                ? t.tvAutoOpenOn
                : api?.isElectron
                ? t.tvAutoStartLabel
                : t.tvAutoOpenOff}
            </span>
          </button>
          <button
            type="button"
            onClick={handleToggleFullscreen}
            aria-label={isFullscreen ? t.tvExitFullscreenBtn : t.tvFullscreenBtn}
            title={isFullscreen ? t.tvExitFullscreenBtn : t.tvFullscreenBtn}
            className="inline-flex items-center gap-1.5 px-3 py-2 text-sm font-medium rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 hover:bg-slate-100 dark:hover:bg-slate-800 whitespace-nowrap"
          >
            {isFullscreen ? <Minimize2 className="w-4 h-4 text-teal-600 dark:text-teal-400" /> : <Maximize2 className="w-4 h-4 text-teal-600 dark:text-teal-400" />}
            <span className="hidden xl:inline">{isFullscreen ? t.tvExitFullscreenBtn : t.tvFullscreenBtn}</span>
          </button>
          {!api?.isElectron && typeof onExitTvMode === 'function' && (
            <button
              type="button"
              onClick={onExitTvMode}
              title={t.tvExitModeBtn}
              className="inline-flex items-center gap-1.5 px-3 py-2 text-sm font-medium rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 hover:bg-slate-100 dark:hover:bg-slate-800 text-slate-600 dark:text-slate-300 whitespace-nowrap"
            >
              <Lock className="w-3.5 h-3.5" />
              <span className="hidden xl:inline">{t.tvExitModeBtn}</span>
            </button>
          )}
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

      {audioBlocked && (
        <div className="mt-4 px-4 py-3 rounded-xl bg-amber-50 dark:bg-amber-950/60 border border-amber-300 dark:border-amber-800 flex flex-wrap items-center justify-between gap-3">
          <span className="text-sm font-medium text-amber-900 dark:text-amber-200">
            {t.tvAudioEnableBanner}
          </span>
          <button
            type="button"
            onClick={handleEnableAudioClick}
            className="inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded-lg bg-amber-600 hover:bg-amber-700 text-white text-sm font-semibold"
          >
            <Volume2 className="w-4 h-4" />
            <span>{t.tvAudioEnableBtn}</span>
          </button>
        </div>
      )}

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
                  {voiceLangMode === 'both' ? (
                    <span className="space-y-1 block">
                      <span className="block">{formatTvAnnouncementText(nowServing.token_number, 'mr')}</span>
                      <span className="block text-base text-slate-500 dark:text-slate-400">
                        {formatTvAnnouncementText(nowServing.token_number, 'en')}
                      </span>
                    </span>
                  ) : (
                    formatTvAnnouncementText(
                      nowServing.token_number,
                      voiceLangMode === 'en' || voiceLangMode === 'mr' ? voiceLangMode : lang
                    )
                  )}
                </p>
                {phoneticNotice && (
                  <p className="mt-2 text-xs text-slate-400 dark:text-slate-500">
                    {t.tvVoicePhoneticHint}
                  </p>
                )}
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
