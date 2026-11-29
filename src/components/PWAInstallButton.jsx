import React, { useEffect, useState } from 'react';
import { MonitorDown, X } from 'lucide-react';
import { translations } from '../i18n/translations';
import { useOnlineStatus, usePWAInstall } from '../hooks/usePWAInstall';

export function PWAInstallButton({ lang = 'en', compact = false }) {
  const t = translations[lang] || translations.en;
  const { isInstallable, isInstalled, isIOS, install } = usePWAInstall();
  const [showGuide, setShowGuide] = useState(false);

  useEffect(() => {
    if (!showGuide) return undefined;
    const onKeyDown = (e) => {
      if (e.key === 'Escape') setShowGuide(false);
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [showGuide]);

  if (isInstalled) {
    return null;
  }

  const handleClick = async () => {
    if (isInstallable) {
      const accepted = await install();
      if (accepted) return;
    }
    setShowGuide(true);
  };

  return (
    <>
      <button
        type="button"
        onClick={handleClick}
        title={t.installDesktopBtn}
        className={`inline-flex items-center gap-1.5 font-semibold rounded-lg bg-teal-600 hover:bg-teal-700 text-white transition-colors whitespace-nowrap ${
          compact ? 'px-2.5 py-1.5 text-xs' : 'px-3 py-1.5 text-xs sm:text-sm'
        }`}
      >
        <MonitorDown className="w-3.5 h-3.5 shrink-0" />
        <span className={compact ? 'hidden 2xl:inline' : ''}>{t.installDesktopBtn}</span>
      </button>

      {showGuide && (
        <div
          role="dialog"
          aria-modal="true"
          aria-labelledby="install-guide-title"
          onClick={(e) => {
            if (e.target === e.currentTarget) setShowGuide(false);
          }}
          className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/60 p-4"
        >
          <div className="w-full max-w-md rounded-xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 p-6 shadow-xl space-y-4">
            <div className="flex items-start justify-between gap-3">
              <div className="flex items-center gap-2.5">
                <div className="w-9 h-9 rounded-lg bg-teal-50 dark:bg-teal-950/60 text-teal-700 dark:text-teal-400 flex items-center justify-center shrink-0">
                  <MonitorDown className="w-5 h-5" />
                </div>
                <h3 id="install-guide-title" className="text-base font-bold text-slate-900 dark:text-slate-100">
                  {t.installModalTitle}
                </h3>
              </div>
              <button
                type="button"
                aria-label={t.close}
                onClick={() => setShowGuide(false)}
                className="p-1 rounded-lg text-slate-500 hover:bg-slate-100 dark:hover:bg-slate-800"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <p className="text-sm text-slate-600 dark:text-slate-300">{t.installModalDesc}</p>

            <div className="rounded-lg bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800 p-3.5 text-xs leading-relaxed text-slate-700 dark:text-slate-300">
              {isIOS ? t.installIosSteps : t.installChromeSteps}
            </div>

            <div className="flex justify-end">
              <button
                type="button"
                onClick={() => setShowGuide(false)}
                className="px-4 py-2 text-sm font-medium rounded-lg bg-slate-100 dark:bg-slate-800 hover:bg-slate-200 dark:hover:bg-slate-700 text-slate-800 dark:text-slate-200"
              >
                {t.close}
              </button>
            </div>
          </div>
        </div>
      )}
    </>
  );
}

export function OfflineIndicator({ lang = 'en' }) {
  const t = translations[lang] || translations.en;
  const isOnline = useOnlineStatus();
  const isElectron = typeof window !== 'undefined' && Boolean(window.clinicAPI?.isElectron);

  if (isElectron || isOnline) return null;

  return (
    <div
      role="status"
      className="fixed bottom-4 left-4 z-50 flex items-center gap-2 rounded-lg bg-amber-600 px-3 py-1.5 text-xs font-medium text-white shadow-lg no-print"
    >
      <span className="h-2 w-2 rounded-full bg-white animate-pulse" />
      <span>{t.offlineModeBanner}</span>
    </div>
  );
}
