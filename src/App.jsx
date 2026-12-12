import React, { useCallback, useEffect, useState } from 'react';
import {
  Stethoscope,
  Languages,
  Sun,
  Moon,
  Tv,
  LogOut,
  Users,
  ClipboardCheck,
  Pill,
  Receipt,
  CalendarClock,
  BarChart3,
  TrendingUp,
  Database,
  FlaskConical,
} from 'lucide-react';
import { translations } from './i18n/translations';
import { getClinicAPI } from './utils/clinicBridge';
import { isExplicitTvRoute, isTvAutoSetupQuery } from './utils/clinicLogic';
import { isTvDevicePinned, setTvDevicePinned } from './utils/networkSyncClient';
import { OfflineIndicator, PWAInstallButton } from './components/PWAInstallButton';
import { ConnectedDevicesButton, ConnectedDevicesModal } from './components/ConnectedDevicesModal';
import SetupWizard from './pages/SetupWizard';
import StaffLoginGate from './pages/StaffLoginGate';
import Reception from './pages/Reception';
import TokenBoard from './pages/TokenBoard';
import DoctorConsult from './pages/DoctorConsult';
import PharmacyStock from './pages/PharmacyStock';
import BillingCounter from './pages/BillingCounter';
import RemindersAndSummary from './pages/RemindersAndSummary';
import OwnerDashboard from './pages/OwnerDashboard';
import Reports from './pages/Reports';
import DataSettings from './pages/DataSettings';
import PatientLive from './pages/PatientLive';
import MobileInstallView from './pages/MobileInstallView';

export default function App() {
  const api = getClinicAPI();

  // Strictly default to English ('en') on initial launch
  const [lang, setLang] = useState('en');
  const [darkMode, setDarkMode] = useState(false);
  const [loading, setLoading] = useState(true);
  const [bootstrap, setBootstrap] = useState(null);
  const [config, setConfig] = useState(null);
  const [currentUser, setCurrentUser] = useState(null);
  const [activeTab, setActiveTab] = useState('reception');
  const [showSetup, setShowSetup] = useState(false);
  const [queueState, setQueueState] = useState(null);
  const [deviceSummary, setDeviceSummary] = useState({ pc: 1, tv: 0, mobile: 0, total: 1 });
  const [showDevices, setShowDevices] = useState(false);
  const [toast, setToast] = useState(null);
  const [dismissedInstallPage, setDismissedInstallPage] = useState(false);
  const [tvPinned, setTvPinned] = useState(() => !api?.isElectron && isTvDevicePinned());

  const pathname = typeof window !== 'undefined' ? window.location.pathname : '/';
  const searchStr = typeof window !== 'undefined' ? window.location.search : '';
  const searchParams =
    typeof window !== 'undefined' ? new URLSearchParams(searchStr) : new URLSearchParams();
  const isExplicitTv = isExplicitTvRoute(pathname, searchStr);
  const isAutoTvSetup = !api?.isElectron && isTvAutoSetupQuery(pathname, searchStr);
  const liveTokenParam = searchParams.get('token');
  const mirrorParam = searchParams.get('mirror');
  const setupParam = searchParams.get('setup') === '1';
  const demoParam = searchParams.get('demo') === '1';
  const [mirrorUpdatedAt, setMirrorUpdatedAt] = useState(null);
  const [mirrorError, setMirrorError] = useState(false);
  const isInstallMode = searchParams.get('install') === '1' && !dismissedInstallPage;
  const isTvMode =
    isExplicitTv ||
    (!api?.isElectron && !liveTokenParam && !setupParam && !isInstallMode && !demoParam && tvPinned);

  const t = translations[lang] || translations.en;

  const showToast = useCallback((message, type = 'info') => {
    setToast({ id: Date.now(), message, type });
  }, []);

  useEffect(() => {
    if (!toast) return;
    const timer = setTimeout(() => setToast(null), 3500);
    return () => clearTimeout(timer);
  }, [toast]);

  useEffect(() => {
    const root = document.documentElement;
    if (darkMode) root.classList.add('dark');
    else root.classList.remove('dark');
  }, [darkMode]);

  const refreshQueue = useCallback(async () => {
    try {
      if (liveTokenParam && mirrorParam && typeof api.getPublicMirror === 'function') {
        const mirrorRes = await api.getPublicMirror(mirrorParam);
        if (mirrorRes?.ok) {
          if (mirrorRes.config) setConfig(mirrorRes.config);
          if (mirrorRes.queueState) setQueueState(mirrorRes.queueState);
          setMirrorUpdatedAt(mirrorRes.updatedAt || Date.now());
          setMirrorError(false);
        } else {
          setMirrorError(true);
        }
        return;
      }
      const state = await api.getQueueState();
      if (state && !state.error) {
        setQueueState(state);
      }
      if (liveTokenParam && !api?.isElectron) {
        const lastBoot = api.getLastBootstrap?.();
        if (lastBoot?.config) setConfig(lastBoot.config);
      }
    } catch {
      // ignore transient network errors during background poll
    }
  }, [api, liveTokenParam, mirrorParam]);

  const defaultTabForRole = useCallback((role) => {
    if (role === 'DOCTOR') return 'consult';
    if (role === 'PHARMACY') return 'pharmacy';
    return 'reception';
  }, []);

  const refreshBootstrapAndData = useCallback(
    async ({ restoreSession = false } = {}) => {
      if (liveTokenParam && mirrorParam && typeof api.getPublicMirror === 'function') {
        const mirrorRes = await api.getPublicMirror(mirrorParam).catch(() => null);
        if (mirrorRes?.ok) {
          setConfig(mirrorRes.config || null);
          setQueueState(mirrorRes.queueState || null);
          setMirrorUpdatedAt(mirrorRes.updatedAt || Date.now());
          setMirrorError(false);
          return { boot: null, cfg: mirrorRes.config || null, restoredUser: null };
        }
        setMirrorError(true);
        return { boot: null, cfg: null, restoredUser: null };
      }

      const boot = await api.getBootstrapState?.().catch(() => null);
      if (boot && !boot.error) setBootstrap(boot);

      let restoredUser = null;
      if (restoreSession && typeof api.getSession === 'function') {
        const sess = await api.getSession().catch(() => null);
        if (sess?.ok && sess.user) {
          restoredUser = sess.user;
        }
      }

      const [cfg, qState, netInfo] = await Promise.all([
        api.getConfig?.(),
        api.getQueueState?.(),
        api?.isElectron ? api.getNetworkInfo?.() : Promise.resolve(null),
      ]);
      setConfig(cfg || boot?.config || null);
      if (qState && !qState.error) setQueueState(qState);
      else if (boot?.queueState) setQueueState(boot.queueState);
      if (netInfo?.devices) setDeviceSummary(netInfo.devices);
      return { boot, cfg, restoredUser };
    },
    [api, liveTokenParam, mirrorParam]
  );

  const handleSignOut = useCallback(async () => {
    await api.signOut?.();
    setCurrentUser(null);
    await refreshBootstrapAndData();
  }, [api, refreshBootstrapAndData]);

  const handleSwitchMode = useCallback(
    async (targetMode) => {
      const res = await api.setAppMode?.(targetMode);
      if (!res || res.error || res.ok === false) {
        showToast(
          res?.error === 'FORBIDDEN' || res?.error === 'OWNER_REQUIRED' ? t.ownerRequiredError : t.genericSaveError,
          'error'
        );
        return;
      }
      setCurrentUser(null);
      const { boot, cfg } = await refreshBootstrapAndData();
      const isFirst = Boolean(boot?.isFirstRun || cfg?.is_setup_complete === 0);
      setShowSetup(isFirst);
      showToast(targetMode === 'demo' ? t.switchedToDemoToast : t.switchedToProductionToast, 'info');
    },
    [api, refreshBootstrapAndData, showToast, t]
  );

  const handleToggleTvPinned = useCallback(() => {
    const next = !tvPinned;
    setTvDevicePinned(next);
    setTvPinned(next);
    showToast(next ? t.tvAutoSetupSavedToast : t.tvAutoSetupOffToast, 'info');
  }, [tvPinned, showToast, t]);

  const handleExitTvMode = useCallback(() => {
    setTvDevicePinned(false);
    setTvPinned(false);
    if (typeof window !== 'undefined') {
      window.history.replaceState({}, '', '/');
    }
    refreshBootstrapAndData({ restoreSession: true });
  }, [refreshBootstrapAndData]);

  useEffect(() => {
    if (!isAutoTvSetup) return;
    setTvDevicePinned(true);
    setTvPinned(true);
    if (typeof window !== 'undefined') {
      const cleanPath = window.location.pathname.replace(/\/+$/, '').toLowerCase() === '/tv' ? '/tv' : '/?tv=1';
      window.history.replaceState({}, '', cleanPath);
    }
    showToast(t.tvAutoSetupSavedToast, 'success');
  }, [isAutoTvSetup, showToast, t.tvAutoSetupSavedToast]);

  useEffect(() => {
    let mounted = true;
    (async () => {
      try {
        let { boot, cfg, restoredUser } = await refreshBootstrapAndData({ restoreSession: !isTvMode });
        if (!mounted) return;
        if (
          demoParam &&
          boot?.mode !== 'demo' &&
          boot?.mode !== 'browser' &&
          (boot?.isLoopback || boot?.isHostedPreview) &&
          typeof api.setAppMode === 'function'
        ) {
          const switched = await api.setAppMode('demo');
          if (switched?.ok && mounted) {
            setCurrentUser(null);
            restoredUser = null;
            const refreshed = await refreshBootstrapAndData();
            boot = refreshed.boot;
            cfg = refreshed.cfg;
          }
        }
        if (!mounted) return;
        if (restoredUser) {
          setCurrentUser(restoredUser);
          setActiveTab(defaultTabForRole(restoredUser.role));
        }
        const shouldOpenSetup =
          setupParam ||
          ((Boolean(boot?.isFirstRun) || cfg?.is_setup_complete === 0) &&
            !isTvMode &&
            !liveTokenParam &&
            !isInstallMode);
        if (shouldOpenSetup) {
          setShowSetup(true);
        }
      } catch {
        // Keep app responsive even if initial bootstrap check fails transiently
      } finally {
        if (mounted) setLoading(false);
      }
    })();

    const isMirrorMode = Boolean(liveTokenParam && mirrorParam);
    const unsubQueue = isMirrorMode
      ? undefined
      : api.onQueueUpdated?.((state) => {
          if (mounted) setQueueState(state);
        });
    const unsubConfig = isMirrorMode
      ? undefined
      : api.onConfigUpdated?.((cfg) => {
          if (mounted) setConfig(cfg);
        });
    const unsubDevices = api.onDevicesUpdated?.((summary) => {
      if (mounted && summary) setDeviceSummary(summary);
    });
    const unsubUnauthorized = api.onUnauthorized?.(() => {
      if (mounted) {
        setCurrentUser(null);
      }
    });
    return () => {
      mounted = false;
      unsubQueue?.();
      unsubConfig?.();
      unsubDevices?.();
      unsubUnauthorized?.();
    };
  }, [api, isTvMode, liveTokenParam, mirrorParam, setupParam, demoParam, isInstallMode, refreshBootstrapAndData, defaultTabForRole]);

  const toggleLang = () => setLang((prev) => (prev === 'en' ? 'mr' : 'en'));
  const toggleDark = () => setDarkMode((prev) => !prev);

  if (loading) {
    return (
      <div className="min-h-screen bg-slate-50 dark:bg-slate-950 flex items-center justify-center text-sm text-slate-500 dark:text-slate-400">
        {t.loadingText}
      </div>
    );
  }

  // Dedicated TV Token Display Window (?tv=1, /tv, or pinned TV)
  if (isTvMode) {
    return (
      <>
        <TokenBoard
          lang={lang}
          onToggleLang={toggleLang}
          darkMode={darkMode}
          onToggleDark={toggleDark}
          config={config}
          api={api}
          queueState={queueState}
          onRefreshQueue={refreshQueue}
          tvPinned={tvPinned}
          onToggleTvPinned={handleToggleTvPinned}
          onExitTvMode={handleExitTvMode}
          showToast={showToast}
        />
        {toast && <ToastBanner toast={toast} />}
      </>
    );
  }

  // Dedicated Mobile QR Install View (?install=1)
  if (isInstallMode) {
    return (
      <MobileInstallView
        lang={lang}
        onToggleLang={toggleLang}
        darkMode={darkMode}
        onToggleDark={toggleDark}
        config={config}
        onContinueToApp={() => {
          if (typeof window !== 'undefined') {
            window.history.replaceState({}, '', window.location.pathname);
          }
          setDismissedInstallPage(true);
          if (config?.is_setup_complete === 0) {
            setShowSetup(true);
          }
        }}
      />
    );
  }

  // Patient Live Token Status View (?token=... or ?mirror=...&token=...)
  if (liveTokenParam) {
    return (
      <PatientLive
        lang={lang}
        onToggleLang={toggleLang}
        config={config}
        api={api}
        queueState={queueState}
        tokenNumber={liveTokenParam}
        mirrorId={mirrorParam}
        mirrorUpdatedAt={mirrorUpdatedAt}
        mirrorError={mirrorError}
        onRefreshQueue={refreshQueue}
      />
    );
  }

  // First-run Setup Wizard
  if (showSetup) {
    return (
      <>
        <SetupWizard
          lang={lang}
          onToggleLang={toggleLang}
          darkMode={darkMode}
          onToggleDark={toggleDark}
          config={config}
          bootstrap={bootstrap}
          api={api}
          onSwitchMode={handleSwitchMode}
          onComplete={async (savedCfg) => {
            setConfig(savedCfg);
            setShowSetup(false);
            if (savedCfg?.user) {
              setCurrentUser(savedCfg.user);
              setActiveTab(defaultTabForRole(savedCfg.user.role));
            }
            const boot = await api.getBootstrapState?.().catch(() => null);
            if (boot && !boot.error) setBootstrap(boot);
            refreshQueue();
          }}
          onCancel={config?.is_setup_complete ? () => setShowSetup(false) : null}
          showToast={showToast}
        />
        {toast && <ToastBanner toast={toast} />}
      </>
    );
  }

  // Role-Based Staff PIN Login Gate
  if (!currentUser || currentUser.must_change_pin) {
    return (
      <>
        <StaffLoginGate
          lang={lang}
          onToggleLang={toggleLang}
          darkMode={darkMode}
          onToggleDark={toggleDark}
          config={config}
          bootstrap={bootstrap}
          api={api}
          deviceSummary={deviceSummary}
          onOpenDevices={() => setShowDevices(true)}
          onSwitchMode={handleSwitchMode}
          onRefreshBootstrap={refreshBootstrapAndData}
          onSignOut={handleSignOut}
          pendingUser={currentUser?.must_change_pin ? currentUser : null}
          showToast={showToast}
          onLoginSuccess={(user) => {
            setCurrentUser(user);
            refreshQueue();
            api.getConfig?.().then((fullCfg) => {
              if (fullCfg && !fullCfg.error) setConfig(fullCfg);
            }).catch(() => {});
            api.getNetworkInfo?.().then((netInfo) => {
              if (netInfo?.devices) setDeviceSummary(netInfo.devices);
            }).catch(() => {});
            setActiveTab(defaultTabForRole(user.role));
          }}
        />
        <ConnectedDevicesModal
          lang={lang}
          api={api}
          open={showDevices}
          onClose={() => setShowDevices(false)}
          deviceSummary={deviceSummary}
          showToast={showToast}
        />
        {toast && <ToastBanner toast={toast} />}
        <OfflineIndicator lang={lang} />
      </>
    );
  }

  const clinicTitle =
    lang === 'mr' ? config?.clinic_name_mr || config?.clinic_name_en : config?.clinic_name_en;

  const navItems = [
    { id: 'reception', label: t.navReception, icon: Users, roles: ['OWNER', 'RECEPTION', 'DOCTOR'] },
    { id: 'consult', label: t.navConsult, icon: ClipboardCheck, roles: ['OWNER', 'DOCTOR'] },
    { id: 'pharmacy', label: t.navPharmacy, icon: Pill, roles: ['OWNER', 'DOCTOR', 'PHARMACY'] },
    { id: 'billing', label: t.navBilling, icon: Receipt, roles: ['OWNER', 'RECEPTION', 'PHARMACY'] },
    { id: 'reminders', label: t.navReminders, icon: CalendarClock, roles: ['OWNER', 'RECEPTION', 'DOCTOR'] },
    { id: 'analytics', label: t.navAnalytics, icon: BarChart3, roles: ['OWNER'] },
    { id: 'reports', label: t.navReports, icon: TrendingUp, roles: ['OWNER'] },
    { id: 'settings', label: t.navSettings, icon: Database, roles: ['OWNER'] },
  ].filter((item) => item.roles.includes(currentUser.role));

  const handleOpenTv = () => {
    if (api?.isElectron) {
      api.openTvWindow();
    } else {
      const win = window.open('?tv=1', '_blank', 'noopener,noreferrer');
      if (!win) {
        showToast(t.popupBlockedToast, 'info');
      }
    }
  };

  return (
    <div className="min-h-screen bg-slate-50 dark:bg-slate-950 text-slate-900 dark:text-slate-100 flex flex-col">
      {bootstrap?.mode === 'demo' && (
        <div className="bg-amber-500 text-slate-950 px-4 py-1.5 text-xs font-semibold flex flex-wrap items-center justify-between gap-2 no-print">
          <div className="flex items-center gap-2">
            <FlaskConical className="w-4 h-4 shrink-0" />
            <span>{t.demoModeBannerTitle}</span>
            <span className="hidden sm:inline font-normal opacity-90">— {t.demoModeBannerDesc}</span>
          </div>
          <button
            type="button"
            onClick={() => handleSwitchMode('production')}
            className="px-2.5 py-0.5 rounded bg-slate-950 text-amber-300 hover:bg-slate-900 font-semibold whitespace-nowrap"
          >
            {t.switchToProductionBtn}
          </button>
        </div>
      )}
      {/* Compact Single-Row Top Navigation Bar (with responsive mobile tab strip < lg) */}
      <header className="sticky top-0 z-30 bg-white dark:bg-slate-900 border-b border-slate-200 dark:border-slate-800 no-print">
        <div className="max-w-[1440px] mx-auto px-3 sm:px-4 h-14 flex items-center justify-between gap-2">
          <div className="flex items-center gap-2 min-w-0 flex-1 lg:flex-initial">
            {config?.logo_data_url ? (
              <img
                src={config.logo_data_url}
                alt={clinicTitle || t.appName}
                className="w-8 h-8 rounded-lg object-contain bg-white border border-slate-200 dark:border-slate-700 p-0.5 shrink-0"
              />
            ) : (
              <div className="w-8 h-8 rounded-lg bg-teal-600 text-white flex items-center justify-center shrink-0">
                <Stethoscope className="w-4 h-4" />
              </div>
            )}
            <span className="font-bold text-sm sm:text-base tracking-tight whitespace-nowrap truncate min-w-0 lg:max-w-[160px] xl:max-w-[180px]">
              {clinicTitle || t.appName}
            </span>
          </div>

          <nav className="hidden lg:flex items-center gap-0.5 py-1">
            {navItems.map((item) => {
              const Icon = item.icon;
              const isActive = activeTab === item.id;
              return (
                <button
                  key={item.id}
                  type="button"
                  onClick={() => setActiveTab(item.id)}
                  className={`inline-flex items-center gap-1.5 px-2 py-1.5 text-[13px] font-medium rounded-lg transition-colors whitespace-nowrap shrink-0 ${
                    isActive
                      ? 'bg-teal-50 dark:bg-teal-950/60 text-teal-700 dark:text-teal-300'
                      : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-100 hover:bg-slate-100 dark:hover:bg-slate-800'
                  }`}
                >
                  <Icon className="w-4 h-4" />
                  <span>{item.label}</span>
                </button>
              );
            })}
          </nav>

          <div className="flex items-center gap-1.5 shrink-0">
            <ConnectedDevicesButton
              lang={lang}
              deviceSummary={deviceSummary}
              onClick={() => setShowDevices(true)}
              compact
            />
            <PWAInstallButton lang={lang} compact />
            <button
              type="button"
              onClick={handleOpenTv}
              className="hidden sm:inline-flex items-center gap-1.5 px-2.5 py-1.5 text-xs font-medium rounded-lg border border-slate-200 dark:border-slate-700 hover:bg-slate-100 dark:hover:bg-slate-800 whitespace-nowrap"
            >
              <Tv className="w-3.5 h-3.5 text-teal-600 dark:text-teal-400" />
              <span>{t.tvDisplayBtn}</span>
            </button>

            <button
              type="button"
              onClick={toggleLang}
              className="inline-flex items-center gap-1 px-2 sm:px-2.5 py-1.5 text-xs font-semibold rounded-lg border border-slate-200 dark:border-slate-700 hover:bg-slate-100 dark:hover:bg-slate-800 whitespace-nowrap"
            >
              <Languages className="w-3.5 h-3.5 text-teal-600 dark:text-teal-400" />
              <span>{t.langToggleLabel}</span>
            </button>

            <button
              type="button"
              onClick={toggleDark}
              aria-label={darkMode ? t.lightMode : t.darkMode}
              className="p-1.5 rounded-lg border border-slate-200 dark:border-slate-700 hover:bg-slate-100 dark:hover:bg-slate-800"
            >
              {darkMode ? <Sun className="w-4 h-4 text-amber-400" /> : <Moon className="w-4 h-4 text-slate-600" />}
            </button>

            <button
              type="button"
              onClick={handleSignOut}
              aria-label={t.signOut}
              title={t.signOut}
              className="inline-flex items-center gap-1.5 px-2 sm:px-2.5 py-1.5 text-xs font-medium rounded-lg border border-slate-200 dark:border-slate-700 hover:bg-slate-100 dark:hover:bg-slate-800 text-slate-700 dark:text-slate-300 whitespace-nowrap"
            >
              <LogOut className="w-3.5 h-3.5" />
              <span className="hidden md:inline">{t.signOut}</span>
            </button>
          </div>
        </div>

        {/* Mobile / Tablet Navigation Strip */}
        <nav className="lg:hidden border-t border-slate-200 dark:border-slate-800 px-3 py-1.5 flex items-center gap-1 overflow-x-auto">
          {navItems.map((item) => {
            const Icon = item.icon;
            const isActive = activeTab === item.id;
            return (
              <button
                key={`m-${item.id}`}
                type="button"
                onClick={() => setActiveTab(item.id)}
                className={`inline-flex items-center gap-1.5 px-2.5 py-1 text-xs font-medium rounded-md transition-colors whitespace-nowrap shrink-0 ${
                  isActive
                    ? 'bg-teal-50 dark:bg-teal-950/60 text-teal-700 dark:text-teal-300'
                    : 'text-slate-600 dark:text-slate-400 hover:bg-slate-100 dark:hover:bg-slate-800'
                }`}
              >
                <Icon className="w-3.5 h-3.5" />
                <span>{item.label}</span>
              </button>
            );
          })}
        </nav>
      </header>

      <main className="flex-1 max-w-[1440px] w-full mx-auto p-4 sm:p-6">
        {activeTab === 'reception' && (
          <Reception
            lang={lang}
            config={config}
            api={api}
            queueState={queueState}
            onQueueChange={setQueueState}
            showToast={showToast}
          />
        )}
        {activeTab === 'consult' && (
          <DoctorConsult
            lang={lang}
            config={config}
            api={api}
            currentUser={currentUser}
            queueState={queueState}
            onQueueChange={setQueueState}
            onConfigUpdated={setConfig}
            showToast={showToast}
          />
        )}
        {activeTab === 'pharmacy' && (
          <PharmacyStock lang={lang} api={api} showToast={showToast} />
        )}
        {activeTab === 'billing' && (
          <BillingCounter
            lang={lang}
            config={config}
            currentUser={currentUser}
            api={api}
            onQueueChange={setQueueState}
            showToast={showToast}
          />
        )}
        {activeTab === 'reminders' && (
          <RemindersAndSummary lang={lang} config={config} api={api} showToast={showToast} />
        )}
        {activeTab === 'analytics' && (
          <OwnerDashboard
            lang={lang}
            config={config}
            api={api}
            onConfigUpdated={setConfig}
            showToast={showToast}
          />
        )}
        {activeTab === 'reports' && (
          <Reports lang={lang} config={config} api={api} showToast={showToast} />
        )}
        {activeTab === 'settings' && (
          <DataSettings
            lang={lang}
            config={config}
            bootstrap={bootstrap}
            api={api}
            onSwitchMode={handleSwitchMode}
            onOpenSetup={() => setShowSetup(true)}
            showToast={showToast}
          />
        )}
      </main>

      <ConnectedDevicesModal
        lang={lang}
        api={api}
        open={showDevices}
        onClose={() => setShowDevices(false)}
        deviceSummary={deviceSummary}
        showToast={showToast}
      />
      {toast && <ToastBanner toast={toast} />}
      <OfflineIndicator lang={lang} />
    </div>
  );
}

function ToastBanner({ toast }) {
  const tone =
    toast.type === 'error'
      ? 'bg-red-600 text-white'
      : toast.type === 'success'
      ? 'bg-teal-700 text-white'
      : 'bg-slate-900 dark:bg-slate-100 text-white dark:text-slate-900';

  return (
    <div
      role="status"
      className={`fixed bottom-5 right-5 z-50 px-4 py-2.5 rounded-lg text-sm font-medium shadow-lg no-print ${tone}`}
    >
      {toast.message}
    </div>
  );
}
