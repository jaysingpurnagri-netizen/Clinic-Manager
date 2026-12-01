import React, { useEffect, useState } from 'react';
import { MonitorDown, Smartphone, Share, Download, CheckCircle2, X, Monitor } from 'lucide-react';
import { translations } from '../i18n/translations';
import { useOnlineStatus, usePWAInstall } from '../hooks/usePWAInstall';

export function MobileInstallGuideModal({ lang = 'en', open, onClose, initialPlatform = null }) {
  const t = translations[lang] || translations.en;
  const { isInstallable, isInstalled, platform, isInsecureLan, install } = usePWAInstall();
  const [selectedTab, setSelectedTab] = useState(initialPlatform || platform || 'android');

  useEffect(() => {
    if (open) {
      setSelectedTab(initialPlatform || (platform === 'desktop' ? 'android' : platform));
    }
  }, [open, initialPlatform, platform]);

  useEffect(() => {
    if (!open) return undefined;
    const onKeyDown = (e) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [open, onClose]);

  if (!open) return null;

  const tabs = [
    { id: 'android', label: t.installAndroidTab, icon: Smartphone },
    { id: 'ios', label: t.installIosTab, icon: Share },
    { id: 'desktop', label: t.installDesktopTab, icon: Monitor },
  ];

  const handleNativeInstall = async () => {
    const accepted = await install();
    if (accepted) onClose();
  };

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-labelledby="install-guide-title"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
      className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/60 p-4 overflow-y-auto"
    >
      <div className="w-full max-w-md rounded-2xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 p-6 shadow-xl space-y-4 my-auto">
        <div className="flex items-start justify-between gap-3">
          <div className="flex items-center gap-2.5">
            <div className="w-9 h-9 rounded-lg bg-teal-50 dark:bg-teal-950/60 text-teal-700 dark:text-teal-400 flex items-center justify-center shrink-0">
              <Download className="w-5 h-5" />
            </div>
            <h3 id="install-guide-title" className="text-base font-bold text-slate-900 dark:text-slate-100">
              {t.installModalTitle}
            </h3>
          </div>
          <button
            type="button"
            aria-label={t.close}
            onClick={onClose}
            className="p-1.5 rounded-lg text-slate-500 hover:bg-slate-100 dark:hover:bg-slate-800"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <p className="text-sm text-slate-600 dark:text-slate-300">{t.installModalDesc}</p>

        {isInstalled && (
          <div className="flex items-center gap-2 rounded-lg bg-emerald-50 dark:bg-emerald-950/40 border border-emerald-200 dark:border-emerald-900 px-3 py-2 text-xs font-medium text-emerald-700 dark:text-emerald-300">
            <CheckCircle2 className="w-4 h-4 shrink-0" />
            <span>{t.installAlreadyInstalledBadge}</span>
          </div>
        )}

        <div className="grid grid-cols-3 gap-1.5 rounded-xl bg-slate-100 dark:bg-slate-950 p-1 border border-slate-200 dark:border-slate-800">
          {tabs.map((tab) => {
            const Icon = tab.icon;
            const active = selectedTab === tab.id;
            return (
              <button
                key={tab.id}
                type="button"
                onClick={() => setSelectedTab(tab.id)}
                className={`inline-flex items-center justify-center gap-1.5 rounded-lg px-2 py-2 text-xs font-semibold transition-colors ${
                  active
                    ? 'bg-white dark:bg-slate-800 text-teal-700 dark:text-teal-300 shadow-sm'
                    : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-200'
                }`}
              >
                <Icon className="w-3.5 h-3.5 shrink-0" />
                <span className="truncate">{tab.label}</span>
              </button>
            );
          })}
        </div>

        {selectedTab === 'android' && (
          <div className="rounded-xl bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800 p-4 space-y-3">
            <div className="text-xs font-bold uppercase tracking-wider text-teal-700 dark:text-teal-400">
              {t.installAndroidStepsTitle}
            </div>
            <ol className="space-y-2 text-xs leading-relaxed text-slate-700 dark:text-slate-300 list-decimal pl-4">
              <li>{t.installAndroidStep1}</li>
              <li>{t.installAndroidStep2}</li>
              <li>{t.installAndroidStep3}</li>
            </ol>
            {isInstallable && (
              <button
                type="button"
                onClick={handleNativeInstall}
                className="w-full inline-flex items-center justify-center gap-2 rounded-lg bg-teal-600 hover:bg-teal-700 px-4 py-2.5 text-xs font-semibold text-white transition-colors"
              >
                <Download className="w-4 h-4" />
                <span>{t.installOnAndroidBtn}</span>
              </button>
            )}
            {isInsecureLan && !isInstallable && (
              <p className="text-[11px] text-amber-700 dark:text-amber-300 bg-amber-50 dark:bg-amber-950/40 border border-amber-200 dark:border-amber-900 rounded-lg px-2.5 py-2">
                {t.installLanHttpNote}
              </p>
            )}
          </div>
        )}

        {selectedTab === 'ios' && (
          <div className="rounded-xl bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800 p-4 space-y-3">
            <div className="text-xs font-bold uppercase tracking-wider text-teal-700 dark:text-teal-400">
              {t.installIosStepsTitle}
            </div>
            <ol className="space-y-2 text-xs leading-relaxed text-slate-700 dark:text-slate-300 list-decimal pl-4">
              <li>{t.installIosStep1}</li>
              <li>{t.installIosStep2}</li>
              <li>{t.installIosStep3}</li>
            </ol>
          </div>
        )}

        {selectedTab === 'desktop' && (
          <div className="rounded-xl bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800 p-4 space-y-3">
            <p className="text-xs leading-relaxed text-slate-700 dark:text-slate-300">{t.installChromeSteps}</p>
            {isInstallable && (
              <button
                type="button"
                onClick={handleNativeInstall}
                className="w-full inline-flex items-center justify-center gap-2 rounded-lg bg-teal-600 hover:bg-teal-700 px-4 py-2.5 text-xs font-semibold text-white transition-colors"
              >
                <MonitorDown className="w-4 h-4" />
                <span>{t.installDesktopBtn}</span>
              </button>
            )}
          </div>
        )}

        <div className="flex justify-end">
          <button
            type="button"
            onClick={onClose}
            className="px-4 py-2 text-sm font-medium rounded-lg bg-slate-100 dark:bg-slate-800 hover:bg-slate-200 dark:hover:bg-slate-700 text-slate-800 dark:text-slate-200"
          >
            {t.close}
          </button>
        </div>
      </div>
    </div>
  );
}

export function MobileInstallOptionsCard({ lang = 'en' }) {
  const t = translations[lang] || translations.en;
  const { isInstallable, isInstalled, platform, install } = usePWAInstall();
  const [modalTab, setModalTab] = useState(null);

  if (isInstalled) {
    return (
      <div className="rounded-xl bg-emerald-50 dark:bg-emerald-950/40 border border-emerald-200 dark:border-emerald-900 px-3.5 py-2.5 text-xs font-medium text-emerald-700 dark:text-emerald-300 flex items-center justify-center gap-2">
        <CheckCircle2 className="w-4 h-4 shrink-0" />
        <span>{t.installAlreadyInstalledBadge}</span>
      </div>
    );
  }

  const handleAndroidClick = async () => {
    if (isInstallable) {
      const accepted = await install();
      if (accepted) return;
    }
    setModalTab('android');
  };

  return (
    <>
      <div
        data-testid="mobile-install-card"
        className="rounded-xl bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800 p-4 space-y-3 text-left"
      >
        <div className="flex items-start gap-2.5">
          <div className="w-8 h-8 rounded-lg bg-teal-50 dark:bg-teal-950/60 text-teal-700 dark:text-teal-400 flex items-center justify-center shrink-0">
            <Smartphone className="w-4 h-4" />
          </div>
          <div className="min-w-0">
            <h2 className="text-sm font-bold text-slate-900 dark:text-slate-100">
              {t.qrMobileInstallCardTitle}
            </h2>
            <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">
              {t.qrMobileInstallCardDesc}
            </p>
          </div>
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
          <button
            type="button"
            data-testid="install-android-btn"
            onClick={handleAndroidClick}
            className={`inline-flex items-center justify-center gap-2 rounded-lg px-3.5 py-2.5 text-xs font-semibold transition-colors ${
              platform === 'android' || platform === 'desktop'
                ? 'bg-teal-600 hover:bg-teal-700 text-white'
                : 'bg-white dark:bg-slate-900 border border-slate-300 dark:border-slate-700 text-slate-800 dark:text-slate-100 hover:bg-slate-100 dark:hover:bg-slate-800'
            }`}
          >
            <Download className="w-3.5 h-3.5 shrink-0" />
            <span>{t.installOnAndroidBtn}</span>
          </button>
          <button
            type="button"
            data-testid="install-ios-btn"
            onClick={() => setModalTab('ios')}
            className={`inline-flex items-center justify-center gap-2 rounded-lg px-3.5 py-2.5 text-xs font-semibold transition-colors ${
              platform === 'ios'
                ? 'bg-teal-600 hover:bg-teal-700 text-white'
                : 'bg-white dark:bg-slate-900 border border-slate-300 dark:border-slate-700 text-slate-800 dark:text-slate-100 hover:bg-slate-100 dark:hover:bg-slate-800'
            }`}
          >
            <Share className="w-3.5 h-3.5 shrink-0" />
            <span>{t.installOnIosBtn}</span>
          </button>
        </div>
      </div>

      <MobileInstallGuideModal
        lang={lang}
        open={Boolean(modalTab)}
        onClose={() => setModalTab(null)}
        initialPlatform={modalTab}
      />
    </>
  );
}

export function PWAInstallButton({ lang = 'en', compact = false }) {
  const t = translations[lang] || translations.en;
  const { isInstallable, isInstalled, isIOS, isAndroid, install } = usePWAInstall();
  const [showGuide, setShowGuide] = useState(false);

  if (isInstalled) {
    return null;
  }

  const label = isIOS ? t.installOnIosBtn : isAndroid ? t.installOnAndroidBtn : t.installDesktopBtn;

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
        title={label}
        className={`inline-flex items-center gap-1.5 font-semibold rounded-lg bg-teal-600 hover:bg-teal-700 text-white transition-colors whitespace-nowrap ${
          compact ? 'px-2.5 py-1.5 text-xs' : 'px-3 py-1.5 text-xs sm:text-sm'
        }`}
      >
        <MonitorDown className="w-3.5 h-3.5 shrink-0" />
        <span className={compact ? 'hidden 2xl:inline' : ''}>{label}</span>
      </button>

      <MobileInstallGuideModal
        lang={lang}
        open={showGuide}
        onClose={() => setShowGuide(false)}
      />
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
