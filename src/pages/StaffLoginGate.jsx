import React, { useEffect, useState } from 'react';
import { Lock, Languages, Sun, Moon, Stethoscope, Delete, KeyRound, ShieldCheck, X, Copy } from 'lucide-react';
import { translations } from '../i18n/translations';
import { PWAInstallButton } from '../components/PWAInstallButton';
import { ConnectedDevicesButton } from '../components/ConnectedDevicesModal';

export default function StaffLoginGate({
  lang,
  onToggleLang,
  darkMode,
  onToggleDark,
  config,
  api,
  deviceSummary,
  onOpenDevices,
  onLoginSuccess,
}) {
  const t = translations[lang] || translations.en;
  const [pin, setPin] = useState('');
  const [error, setError] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [showPinHelp, setShowPinHelp] = useState(false);
  const [copiedCmd, setCopiedCmd] = useState('');

  useEffect(() => {
    if (!showPinHelp) return undefined;
    const onKeyDown = (e) => {
      if (e.key === 'Escape') setShowPinHelp(false);
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [showPinHelp]);

  const handleCopyCommand = async (id, text) => {
    try {
      await navigator.clipboard?.writeText(text);
      setCopiedCmd(id);
      setTimeout(() => setCopiedCmd(''), 2000);
    } catch {
      // ignore clipboard errors
    }
  };

  const clinicTitle =
    lang === 'mr' ? config?.clinic_name_mr || config?.clinic_name_en : config?.clinic_name_en;
  const doctorTitle =
    lang === 'mr' ? config?.doctor_name_mr || config?.doctor_name_en : config?.doctor_name_en;

  const verifyAndLogin = async (targetPin) => {
    const cleanPin = String(targetPin).trim();
    if (!cleanPin) return;
    setSubmitting(true);
    setError('');
    try {
      const res = await api.verifyPin(cleanPin);
      if (res?.ok && res.user) {
        onLoginSuccess(res.user);
      } else if (res?.error === 'RATE_LIMITED') {
        setError(t.loginRateLimited);
      } else {
        setError(t.loginInvalidPin);
      }
    } finally {
      setSubmitting(false);
    }
  };

  const handleSubmit = (e) => {
    e.preventDefault();
    verifyAndLogin(pin);
  };

  const appendDigit = (digit) => {
    if (pin.length >= 6) return;
    const next = pin + digit;
    setPin(next);
    setError('');
  };

  return (
    <div className="min-h-screen bg-slate-50 dark:bg-slate-950 text-slate-900 dark:text-slate-100 flex flex-col justify-between p-4 sm:p-6">
      <div className="max-w-5xl w-full mx-auto flex items-center justify-between">
        <div className="flex items-center gap-2.5">
          {config?.logo_data_url ? (
            <img
              src={config.logo_data_url}
              alt={clinicTitle || t.appName}
              className="w-9 h-9 rounded-lg object-contain bg-white border border-slate-200 dark:border-slate-700 p-0.5"
            />
          ) : (
            <div className="w-9 h-9 rounded-lg bg-teal-600 text-white flex items-center justify-center">
              <Stethoscope className="w-5 h-5" />
            </div>
          )}
          <span className="font-bold text-lg tracking-tight whitespace-nowrap">
            {clinicTitle || t.appName}
          </span>
        </div>

        <div className="flex items-center gap-2 shrink-0">
          {api?.isElectron && (
            <ConnectedDevicesButton lang={lang} deviceSummary={deviceSummary} onClick={onOpenDevices} />
          )}
          <PWAInstallButton lang={lang} />
          <button
            type="button"
            onClick={onToggleLang}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 text-sm font-medium rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 hover:bg-slate-100 dark:hover:bg-slate-800 whitespace-nowrap"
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
      </div>

      <div className="max-w-md w-full mx-auto my-8 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-6 sm:p-8">
        <div className="flex items-center gap-3 mb-5">
          <div className="w-10 h-10 rounded-lg bg-teal-50 dark:bg-teal-950/60 text-teal-700 dark:text-teal-400 flex items-center justify-center">
            <Lock className="w-5 h-5" />
          </div>
          <div>
            <h1 className="text-xl font-bold">{t.loginTitle}</h1>
            <p className="text-xs text-slate-500 dark:text-slate-400">{doctorTitle}</p>
          </div>
        </div>

        <p className="text-sm text-slate-600 dark:text-slate-400 mb-5">{t.loginSubtitle}</p>

        <form onSubmit={handleSubmit} className="space-y-4">
          <div>
            <label htmlFor="staff-pin-input" className="block text-sm font-medium mb-1.5">
              {t.loginPinLabel}
            </label>
            <input
              id="staff-pin-input"
              type="password"
              inputMode="numeric"
              autoFocus
              value={pin}
              onChange={(e) => {
                setPin(e.target.value.replace(/\D/g, '').slice(0, 6));
                setError('');
              }}
              placeholder={t.loginPinPlaceholder}
              className="w-full px-4 py-2.5 text-center text-lg font-mono tracking-[0.35em] placeholder:tracking-normal placeholder:text-sm placeholder:font-sans rounded-lg border border-slate-300 dark:border-slate-700 bg-slate-50 dark:bg-slate-950 focus:outline-none focus:ring-2 focus:ring-teal-500"
            />
          </div>

          {error && (
            <div role="alert" className="text-sm text-red-600 dark:text-red-400 bg-red-50 dark:bg-red-950/40 border border-red-200 dark:border-red-900 rounded-lg px-3 py-2">
              {error}
            </div>
          )}

          <div className="grid grid-cols-3 gap-2">
            {['1', '2', '3', '4', '5', '6', '7', '8', '9'].map((digit) => (
              <button
                key={digit}
                type="button"
                onClick={() => appendDigit(digit)}
                className="py-2.5 text-base font-semibold font-mono rounded-lg border border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-950 hover:bg-slate-100 dark:hover:bg-slate-800 transition-colors"
              >
                {digit}
              </button>
            ))}
            <button
              type="button"
              onClick={() => {
                setPin('');
                setError('');
              }}
              className="py-2.5 text-xs font-medium rounded-lg border border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-950 hover:bg-slate-100 dark:hover:bg-slate-800 text-slate-600 dark:text-slate-300"
            >
              {t.loginClear}
            </button>
            <button
              type="button"
              onClick={() => appendDigit('0')}
              className="py-2.5 text-base font-semibold font-mono rounded-lg border border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-950 hover:bg-slate-100 dark:hover:bg-slate-800 transition-colors"
            >
              0
            </button>
            <button
              type="button"
              aria-label="Backspace"
              onClick={() => setPin((p) => p.slice(0, -1))}
              className="py-2.5 flex items-center justify-center rounded-lg border border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-950 hover:bg-slate-100 dark:hover:bg-slate-800 text-slate-600 dark:text-slate-300"
            >
              <Delete className="w-4 h-4" />
            </button>
          </div>

          <button
            type="submit"
            disabled={submitting || !pin}
            className="w-full py-2.5 px-4 text-sm font-semibold rounded-lg bg-teal-600 hover:bg-teal-700 text-white transition-colors disabled:opacity-50"
          >
            {t.loginButton}
          </button>
        </form>

        <div className="mt-4 pt-3 border-t border-slate-100 dark:border-slate-800 text-center">
          <button
            type="button"
            onClick={() => setShowPinHelp(true)}
            className="inline-flex items-center gap-1.5 text-xs font-medium text-slate-600 dark:text-slate-400 hover:text-teal-700 dark:hover:text-teal-300"
          >
            <KeyRound className="w-3.5 h-3.5" />
            <span>{t.forgotOwnerPinBtn}</span>
          </button>
        </div>
      </div>

      {showPinHelp && (
        <div
          role="dialog"
          aria-modal="true"
          aria-labelledby="forgot-owner-pin-title"
          className="fixed inset-0 z-50 bg-slate-950/70 flex items-center justify-center p-4 overflow-y-auto"
        >
          <div className="max-w-lg w-full bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-2xl p-6 space-y-4 shadow-xl">
            <div className="flex items-start justify-between gap-3">
              <div className="flex items-center gap-2.5">
                <div className="w-9 h-9 rounded-lg bg-teal-50 dark:bg-teal-950/60 text-teal-700 dark:text-teal-400 flex items-center justify-center shrink-0">
                  <KeyRound className="w-4 h-4" />
                </div>
                <h2 id="forgot-owner-pin-title" className="text-base font-bold">
                  {t.forgotOwnerPinTitle}
                </h2>
              </div>
              <button
                type="button"
                aria-label={t.close}
                onClick={() => setShowPinHelp(false)}
                className="p-1.5 rounded-lg hover:bg-slate-100 dark:hover:bg-slate-800"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <p className="text-xs text-slate-600 dark:text-slate-300 leading-relaxed">
              {t.forgotOwnerPinDesc}
            </p>

            <div className="flex items-start gap-2.5 p-3 rounded-lg bg-emerald-50 dark:bg-emerald-950/40 border border-emerald-200 dark:border-emerald-900 text-xs text-emerald-800 dark:text-emerald-200">
              <ShieldCheck className="w-4 h-4 shrink-0 mt-0.5 text-emerald-600 dark:text-emerald-400" />
              <span>{t.forgotOwnerPinSafeNote}</span>
            </div>

            <div className="space-y-3 text-xs">
              {[
                { id: 'cli', label: t.forgotOwnerPinStepCli, cmd: 'npm run reset-owner-pin -- 5678' },
                { id: 'exe', label: t.forgotOwnerPinStepExe, cmd: '"Clinic Manager.exe" --reset-owner-pin=5678' },
                { id: 'env', label: t.forgotOwnerPinStepEnv, cmd: 'RESET_OWNER_PIN=5678' },
              ].map((item) => (
                <div key={item.id} className="space-y-1">
                  <div className="font-semibold text-slate-700 dark:text-slate-200">{item.label}</div>
                  <div className="flex items-center justify-between gap-2 px-3 py-2 rounded-lg bg-slate-100 dark:bg-slate-950 border border-slate-200 dark:border-slate-800 font-mono text-[11px] overflow-x-auto">
                    <code className="whitespace-nowrap">{item.cmd}</code>
                    <button
                      type="button"
                      onClick={() => handleCopyCommand(item.id, item.cmd)}
                      className="inline-flex items-center gap-1 px-2 py-0.5 text-[11px] font-sans font-medium rounded border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 hover:bg-slate-50 dark:hover:bg-slate-800 shrink-0"
                    >
                      <Copy className="w-3 h-3" />
                      <span>{copiedCmd === item.id ? '✓' : t.copyBtn}</span>
                    </button>
                  </div>
                </div>
              ))}
            </div>

            <div className="pt-2 flex justify-end">
              <button
                type="button"
                onClick={() => setShowPinHelp(false)}
                className="px-4 py-2 text-xs font-semibold rounded-lg bg-slate-900 dark:bg-slate-100 text-white dark:text-slate-900 hover:opacity-90"
              >
                {t.close}
              </button>
            </div>
          </div>
        </div>
      )}

      <div className="h-4" />
    </div>
  );
}
