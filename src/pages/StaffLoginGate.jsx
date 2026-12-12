import React, { useEffect, useState } from 'react';
import { Lock, Languages, Sun, Moon, Stethoscope, Delete, KeyRound, ShieldCheck, X, Link2, FlaskConical } from 'lucide-react';
import { translations } from '../i18n/translations';
import {
  formatInstallationCodeInput,
  isValidInstallationCode,
  normalizeInstallationCode,
  validateNewStaffPin,
} from '../utils/clinicLogic';
import { PWAInstallButton } from '../components/PWAInstallButton';
import { ConnectedDevicesButton } from '../components/ConnectedDevicesModal';

export default function StaffLoginGate({
  lang,
  onToggleLang,
  darkMode,
  onToggleDark,
  config,
  bootstrap,
  api,
  deviceSummary,
  onOpenDevices,
  onSwitchMode,
  onRefreshBootstrap,
  onLoginSuccess,
  onSignOut,
  pendingUser,
  showToast,
}) {
  const t = translations[lang] || translations.en;
  const [pin, setPin] = useState('');
  const [error, setError] = useState('');
  const [cooldownSeconds, setCooldownSeconds] = useState(0);
  const [submitting, setSubmitting] = useState(false);
  const [showPinHelp, setShowPinHelp] = useState(false);
  const [recoveryCode, setRecoveryCode] = useState('');
  const [recoveryNewPin, setRecoveryNewPin] = useState('');
  const [recoveryConfirmPin, setRecoveryConfirmPin] = useState('');
  const [recoveryError, setRecoveryError] = useState('');
  const [recoveryBusy, setRecoveryBusy] = useState(false);

  // LAN device pairing state
  const [pairingNeeded, setPairingNeeded] = useState(
    Boolean(bootstrap?.requireDevicePairing && !bootstrap?.isDevicePaired)
  );
  const [pairingCode, setPairingCode] = useState('');
  const [deviceLabel, setDeviceLabel] = useState('');
  const [pairingBusy, setPairingBusy] = useState(false);

  // Forced legacy PIN change state
  const [pendingRotationUser, setPendingRotationUser] = useState(pendingUser || null);
  const [rotationCurrentPin, setRotationCurrentPin] = useState('');
  const [needsCurrentPinInput, setNeedsCurrentPinInput] = useState(Boolean(pendingUser));
  const [newPin, setNewPin] = useState('');
  const [confirmNewPin, setConfirmNewPin] = useState('');
  const [rotationError, setRotationError] = useState('');
  const [rotationBusy, setRotationBusy] = useState(false);

  useEffect(() => {
    setPairingNeeded(Boolean(bootstrap?.requireDevicePairing && !bootstrap?.isDevicePaired));
  }, [bootstrap?.requireDevicePairing, bootstrap?.isDevicePaired]);

  useEffect(() => {
    setError('');
    setPin('');
  }, [bootstrap?.mode]);

  useEffect(() => {
    if (pendingUser?.must_change_pin) {
      setPendingRotationUser((prev) => {
        if (prev?.id === pendingUser.id) return prev;
        setRotationCurrentPin('');
        setNeedsCurrentPinInput(true);
        setNewPin('');
        setConfirmNewPin('');
        setRotationError('');
        return pendingUser;
      });
    } else if (pendingUser === null) {
      setPendingRotationUser(null);
      setRotationCurrentPin('');
      setNeedsCurrentPinInput(false);
    }
  }, [pendingUser]);

  useEffect(() => {
    if (cooldownSeconds <= 0) return undefined;
    const timer = setInterval(() => {
      setCooldownSeconds((s) => (s > 1 ? s - 1 : 0));
    }, 1000);
    return () => clearInterval(timer);
  }, [cooldownSeconds]);

  const closeRecoveryModal = () => {
    setShowPinHelp(false);
    setRecoveryCode('');
    setRecoveryNewPin('');
    setRecoveryConfirmPin('');
    setRecoveryError('');
  };

  useEffect(() => {
    if (!showPinHelp) return undefined;
    const onKeyDown = (e) => {
      if (e.key === 'Escape' && !recoveryBusy) {
        closeRecoveryModal();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [showPinHelp, recoveryBusy]);

  const handleRecoverOwnerPin = async (e) => {
    e.preventDefault();
    if (recoveryBusy) return;
    const normalizedCode = normalizeInstallationCode(recoveryCode);
    if (!isValidInstallationCode(normalizedCode)) {
      setRecoveryError(t.recoveryInvalidCodeFormatError);
      return;
    }
    const pinCheck = validateNewStaffPin(recoveryNewPin);
    if (!pinCheck.ok) {
      setRecoveryError(pinCheck.error === 'PIN_TOO_TRIVIAL' ? t.pinTooTrivialError : t.pinTooWeakError);
      return;
    }
    if (recoveryNewPin.trim() !== recoveryConfirmPin.trim()) {
      setRecoveryError(t.pinMismatchError);
      return;
    }

    setRecoveryBusy(true);
    setRecoveryError('');
    try {
      const res = await api.recoverOwnerPinWithCode?.(normalizedCode, pinCheck.pin);
      if (res?.ok) {
        closeRecoveryModal();
        setPin('');
        setError('');
        setCooldownSeconds(0);
        showToast?.(t.ownerPinRecoveredToast, 'success');
        await onRefreshBootstrap?.();
      } else if (res?.error === 'INVALID_INSTALLATION_CODE') {
        setRecoveryError(t.recoveryInvalidCodeError);
      } else if (res?.error === 'RATE_LIMITED') {
        const waitSec = Math.max(10, Number(res.retryAfterSeconds) || 60);
        setCooldownSeconds(waitSec);
        setRecoveryError(`${t.loginRateLimited} (${t.retryCooldownPrefix} ${waitSec}${t.secondsUnit})`);
      } else if (res?.error === 'DEVICE_PAIRING_REQUIRED') {
        setPairingNeeded(true);
        closeRecoveryModal();
        setError(t.pairingRequiredError);
      } else if (res?.error === 'PIN_TOO_TRIVIAL') {
        setRecoveryError(t.pinTooTrivialError);
      } else if (res?.error === 'PIN_TOO_WEAK') {
        setRecoveryError(t.pinTooWeakError);
      } else if (res?.error === 'DUPLICATE_PIN') {
        setRecoveryError(t.duplicatePinError);
      } else if (res?.error === 'NETWORK_ERROR' || res?.error === 'SERVER_ERROR') {
        setRecoveryError(t.networkLoginError || t.genericSaveError);
      } else {
        setRecoveryError(t.genericSaveError);
      }
    } catch {
      setRecoveryError(t.genericSaveError);
    } finally {
      setRecoveryBusy(false);
    }
  };

  const clinicTitle =
    lang === 'mr' ? config?.clinic_name_mr || config?.clinic_name_en : config?.clinic_name_en;
  const doctorTitle =
    lang === 'mr' ? config?.doctor_name_mr || config?.doctor_name_en : config?.doctor_name_en;

  const verifyAndLogin = async (targetPin) => {
    const cleanPin = String(targetPin).trim();
    if (!cleanPin || cooldownSeconds > 0 || submitting) return;
    setSubmitting(true);
    setError('');
    try {
      const res = await api.verifyPin(cleanPin);
      if (res?.ok && res.user) {
        setPin('');
        if (res.user.must_change_pin) {
          setPendingRotationUser(res.user);
          setRotationCurrentPin(cleanPin);
          setNeedsCurrentPinInput(false);
          setNewPin('');
          setConfirmNewPin('');
          setRotationError('');
        } else {
          onLoginSuccess(res.user);
        }
      } else if (res?.error === 'DEVICE_PAIRING_REQUIRED') {
        setPairingNeeded(true);
        setError(t.pairingRequiredError);
      } else if (res?.error === 'RATE_LIMITED') {
        const waitSec = Math.max(10, Number(res.retryAfterSeconds) || 60);
        setCooldownSeconds(waitSec);
        setError(`${t.loginRateLimited} (${t.retryCooldownPrefix} ${waitSec}${t.secondsUnit})`);
      } else if (res?.error === 'NETWORK_ERROR' || res?.error === 'SERVER_ERROR') {
        setError(t.networkLoginError || t.genericSaveError);
      } else {
        setError(t.loginInvalidPin);
      }
    } catch {
      setError(t.genericSaveError);
    } finally {
      setSubmitting(false);
    }
  };

  const handleSubmit = (e) => {
    e.preventDefault();
    verifyAndLogin(pin);
  };

  const handleRedeemPairing = async (e) => {
    e.preventDefault();
    const code = pairingCode.trim().toUpperCase();
    if (!code) return;
    setPairingBusy(true);
    setError('');
    try {
      const res = await api.redeemPairingCode?.(code, deviceLabel.trim());
      if (res?.ok) {
        setPairingNeeded(false);
        setPairingCode('');
        showToast?.(t.devicePairedToast, 'success');
        await onRefreshBootstrap?.();
      } else {
        setError(t.invalidPairingCodeError);
      }
    } catch {
      setError(t.genericSaveError);
    } finally {
      setPairingBusy(false);
    }
  };

  const handleCancelPinRotation = async () => {
    setPendingRotationUser(null);
    setRotationCurrentPin('');
    setNeedsCurrentPinInput(false);
    setNewPin('');
    setConfirmNewPin('');
    setRotationError('');
    setPin('');
    await onSignOut?.();
  };

  const handleCompletePinRotation = async (e) => {
    e.preventDefault();
    if (needsCurrentPinInput && !rotationCurrentPin.trim()) {
      setRotationError(t.invalidCurrentPinError || t.loginInvalidPin);
      return;
    }
    const check = validateNewStaffPin(newPin);
    if (!check.ok) {
      setRotationError(check.error === 'PIN_TOO_TRIVIAL' ? t.pinTooTrivialError : t.pinTooWeakError);
      return;
    }
    if (newPin.trim() !== confirmNewPin.trim()) {
      setRotationError(t.pinMismatchError);
      return;
    }
    setRotationBusy(true);
    setRotationError('');
    try {
      const res = await api.changeOwnPin?.(rotationCurrentPin.trim(), newPin.trim());
      if (res?.ok) {
        const updatedUser = { ...(res.user || pendingRotationUser), must_change_pin: false };
        setPendingRotationUser(null);
        setRotationCurrentPin('');
        setNeedsCurrentPinInput(false);
        setPin('');
        showToast?.(t.pinUpdatedToast, 'success');
        onLoginSuccess(updatedUser);
      } else if (res?.error === 'INVALID_CURRENT_PIN') {
        setRotationError(t.invalidCurrentPinError || t.loginInvalidPin);
      } else if (res?.error === 'RATE_LIMITED') {
        setRotationError(t.loginRateLimited);
      } else if (res?.error === 'PIN_TOO_WEAK') {
        setRotationError(t.pinTooWeakError);
      } else if (res?.error === 'PIN_TOO_TRIVIAL') {
        setRotationError(t.pinTooTrivialError);
      } else if (res?.error === 'PIN_MUST_DIFFER') {
        setRotationError(t.pinMustDifferError);
      } else if (res?.error === 'DUPLICATE_PIN') {
        setRotationError(t.duplicatePinError);
      } else {
        setRotationError(t.genericSaveError);
      }
    } catch {
      setRotationError(t.genericSaveError);
    } finally {
      setRotationBusy(false);
    }
  };

  const appendDigit = (digit) => {
    if (pin.length >= 8) return;
    const next = pin + digit;
    setPin(next);
    setError('');
  };

  return (
    <div className="min-h-screen bg-slate-50 dark:bg-slate-950 text-slate-900 dark:text-slate-100 flex flex-col justify-between p-4 sm:p-6">
      <div className="max-w-5xl w-full mx-auto flex flex-wrap items-center justify-between gap-2">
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

        <div className="flex flex-wrap items-center gap-2 shrink-0">
          {(bootstrap?.isLoopback || bootstrap?.isHostedPreview) && typeof onSwitchMode === 'function' && bootstrap?.mode !== 'browser' && (
            <button
              type="button"
              onClick={() => onSwitchMode(bootstrap?.mode === 'demo' ? 'production' : 'demo')}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-semibold rounded-lg border border-amber-300 dark:border-amber-800 bg-amber-50 dark:bg-amber-950/40 text-amber-800 dark:text-amber-200 hover:bg-amber-100 dark:hover:bg-amber-900/50 whitespace-nowrap"
            >
              <FlaskConical className="w-3.5 h-3.5" />
              <span>{bootstrap?.mode === 'demo' ? t.switchToProductionBtn : t.tryDemoModeBtn}</span>
            </button>
          )}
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
        {pairingNeeded ? (
          <form onSubmit={handleRedeemPairing} className="space-y-4">
            <div className="flex items-center gap-3">
              <div className="w-10 h-10 rounded-lg bg-amber-50 dark:bg-amber-950/50 text-amber-700 dark:text-amber-400 flex items-center justify-center shrink-0">
                <Link2 className="w-5 h-5" />
              </div>
              <div>
                <h1 className="text-lg font-bold">{t.devicePairingTitle}</h1>
                <p className="text-xs text-slate-500 dark:text-slate-400">{t.devicePairingDesc}</p>
              </div>
            </div>

            <div>
              <label htmlFor="pairing-code-input" className="block text-sm font-medium mb-1">
                {t.pairingCodeLabel}
              </label>
              <input
                id="pairing-code-input"
                type="text"
                maxLength={12}
                value={pairingCode}
                onChange={(e) => {
                  setPairingCode(e.target.value.toUpperCase());
                  setError('');
                }}
                placeholder="A7B9C2"
                className="w-full px-4 py-2.5 text-center text-lg font-mono tracking-widest uppercase rounded-lg border border-slate-300 dark:border-slate-700 bg-slate-50 dark:bg-slate-950 focus:outline-none focus:ring-2 focus:ring-teal-500"
              />
            </div>

            <div>
              <label htmlFor="pairing-label-input" className="block text-sm font-medium mb-1">
                {t.pairingDeviceLabel}
              </label>
              <input
                id="pairing-label-input"
                type="text"
                value={deviceLabel}
                onChange={(e) => setDeviceLabel(e.target.value)}
                className="w-full px-3 py-2 text-sm rounded-lg border border-slate-300 dark:border-slate-700 bg-slate-50 dark:bg-slate-950 focus:outline-none focus:ring-2 focus:ring-teal-500"
              />
            </div>

            {error && (
              <div role="alert" className="text-sm text-red-600 dark:text-red-400 bg-red-50 dark:bg-red-950/40 border border-red-200 dark:border-red-900 rounded-lg px-3 py-2">
                {error}
              </div>
            )}

            <button
              type="submit"
              disabled={pairingBusy || !pairingCode.trim()}
              className="w-full py-2.5 px-4 text-sm font-semibold rounded-lg bg-teal-600 hover:bg-teal-700 text-white transition-colors disabled:opacity-50"
            >
              {t.pairDeviceBtn}
            </button>
          </form>
        ) : (
          <>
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

            {bootstrap?.mode === 'demo' && (
              <div className="mb-4 rounded-lg border border-amber-300 dark:border-amber-800 bg-amber-50 dark:bg-amber-950/40 px-3.5 py-2.5 text-xs text-amber-900 dark:text-amber-200 space-y-2">
                <div className="font-bold uppercase tracking-wide">{t.demoModeBannerTitle}</div>
                <div className="grid grid-cols-2 gap-1.5">
                  {[
                    { label: t.roleOwner, pinCode: '810101' },
                    { label: t.roleDoctor, pinCode: '820202' },
                    { label: t.roleReception, pinCode: '830303' },
                    { label: t.rolePharmacy, pinCode: '840404' },
                  ].map((demoAccount) => (
                    <button
                      key={demoAccount.pinCode}
                      type="button"
                      disabled={submitting || cooldownSeconds > 0}
                      onClick={() => verifyAndLogin(demoAccount.pinCode)}
                      className="flex items-center justify-between gap-1 px-2.5 py-1.5 rounded-md border border-amber-300 dark:border-amber-700 bg-white/80 dark:bg-slate-900/80 hover:bg-amber-100 dark:hover:bg-amber-900/40 text-left font-medium transition-colors disabled:opacity-50"
                    >
                      <span className="truncate">{demoAccount.label}</span>
                      <span className="font-mono text-[11px] opacity-80 shrink-0">{demoAccount.pinCode}</span>
                    </button>
                  ))}
                </div>
              </div>
            )}

            <form onSubmit={handleSubmit} className="space-y-4">
              <div>
                <label htmlFor="staff-pin-input" className="block text-sm font-medium mb-1.5">
                  {t.loginPinLabel}
                </label>
                <input
                  id="staff-pin-input"
                  type="password"
                  inputMode="numeric"
                  maxLength={8}
                  autoFocus
                  value={pin}
                  onChange={(e) => {
                    setPin(e.target.value.replace(/\D/g, '').slice(0, 8));
                    setError('');
                  }}
                  placeholder={t.loginPinPlaceholder}
                  className="w-full px-4 py-2.5 text-center text-lg font-mono tracking-[0.35em] placeholder:tracking-normal placeholder:text-sm placeholder:font-sans rounded-lg border border-slate-300 dark:border-slate-700 bg-slate-50 dark:bg-slate-950 focus:outline-none focus:ring-2 focus:ring-teal-500"
                />
              </div>

              {(error || cooldownSeconds > 0) && (
                <div role="alert" className="text-sm text-red-600 dark:text-red-400 bg-red-50 dark:bg-red-950/40 border border-red-200 dark:border-red-900 rounded-lg px-3 py-2">
                  {cooldownSeconds > 0
                    ? `${t.loginRateLimited} (${t.retryCooldownPrefix} ${cooldownSeconds}${t.secondsUnit})`
                    : error}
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
                  onClick={() => {
                    setPin((p) => p.slice(0, -1));
                    setError('');
                  }}
                  className="py-2.5 flex items-center justify-center rounded-lg border border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-950 hover:bg-slate-100 dark:hover:bg-slate-800 text-slate-600 dark:text-slate-300"
                >
                  <Delete className="w-4 h-4" />
                </button>
              </div>

              <button
                type="submit"
                disabled={submitting || !pin || cooldownSeconds > 0}
                className="w-full py-2.5 px-4 text-sm font-semibold rounded-lg bg-teal-600 hover:bg-teal-700 text-white transition-colors disabled:opacity-50"
              >
                {t.loginButton}
              </button>
            </form>

            <div className="mt-4 pt-3 border-t border-slate-100 dark:border-slate-800 text-center">
              <button
                type="button"
                onClick={() => {
                  setRecoveryError('');
                  setShowPinHelp(true);
                }}
                className="inline-flex items-center gap-1.5 text-xs font-medium text-slate-600 dark:text-slate-400 hover:text-teal-700 dark:hover:text-teal-300"
              >
                <KeyRound className="w-3.5 h-3.5" />
                <span>{t.forgotOwnerPinBtn}</span>
              </button>
            </div>
          </>
        )}
      </div>

      {/* Mandatory PIN Change Modal */}
      {pendingRotationUser && (
        <div
          role="dialog"
          aria-modal="true"
          aria-labelledby="change-pin-modal-title"
          className="fixed inset-0 z-50 bg-slate-950/75 flex items-center justify-center p-4"
        >
          <form
            onSubmit={handleCompletePinRotation}
            className="max-w-md w-full bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-2xl p-6 space-y-4 shadow-xl"
          >
            <div className="flex items-start gap-2.5">
              <ShieldCheck className="w-5 h-5 text-amber-600 dark:text-amber-400 shrink-0 mt-0.5" />
              <div>
                <h2 id="change-pin-modal-title" className="text-base font-bold">
                  {t.changePinModalTitle}
                </h2>
                <p className="text-xs text-slate-600 dark:text-slate-400 mt-1">
                  {pendingRotationUser.name} ({pendingRotationUser.role}) — {t.changePinModalDesc}
                </p>
              </div>
            </div>

            <div>
              {needsCurrentPinInput && (
                <div className="mb-3">
                  <label htmlFor="rotation-current-pin" className="block text-xs font-medium mb-1">
                    {t.currentPinLabel}
                  </label>
                  <input
                    id="rotation-current-pin"
                    type="password"
                    inputMode="numeric"
                    maxLength={8}
                    autoFocus
                    value={rotationCurrentPin}
                    onChange={(e) => {
                      setRotationCurrentPin(e.target.value.replace(/\D/g, '').slice(0, 8));
                      setRotationError('');
                    }}
                    placeholder={t.loginPinPlaceholder}
                    className="w-full px-3 py-2 text-sm font-mono tabular-nums rounded-lg border border-slate-300 dark:border-slate-700 bg-slate-50 dark:bg-slate-950"
                  />
                </div>
              )}
              <label htmlFor="rotation-new-pin" className="block text-xs font-medium mb-1">
                {t.newPinLabel}
              </label>
              <input
                id="rotation-new-pin"
                type="password"
                inputMode="numeric"
                maxLength={8}
                autoFocus={!needsCurrentPinInput}
                value={newPin}
                onChange={(e) => {
                  setNewPin(e.target.value.replace(/\D/g, '').slice(0, 8));
                  setRotationError('');
                }}
                placeholder="592841"
                className="w-full px-3 py-2 text-sm font-mono tabular-nums rounded-lg border border-slate-300 dark:border-slate-700 bg-slate-50 dark:bg-slate-950"
              />
            </div>

            <div>
              <label htmlFor="rotation-confirm-pin" className="block text-xs font-medium mb-1">
                {t.confirmNewPinLabel}
              </label>
              <input
                id="rotation-confirm-pin"
                type="password"
                inputMode="numeric"
                maxLength={8}
                value={confirmNewPin}
                onChange={(e) => {
                  setConfirmNewPin(e.target.value.replace(/\D/g, '').slice(0, 8));
                  setRotationError('');
                }}
                placeholder="592841"
                className="w-full px-3 py-2 text-sm font-mono tabular-nums rounded-lg border border-slate-300 dark:border-slate-700 bg-slate-50 dark:bg-slate-950"
              />
            </div>

            {rotationError && (
              <div role="alert" className="text-xs text-red-600 dark:text-red-400 bg-red-50 dark:bg-red-950/40 border border-red-200 dark:border-red-900 rounded-lg px-3 py-2">
                {rotationError}
              </div>
            )}

            <div className="flex items-center gap-2">
              <button
                type="button"
                disabled={rotationBusy}
                onClick={handleCancelPinRotation}
                className="px-3.5 py-2.5 text-sm font-medium rounded-lg border border-slate-300 dark:border-slate-700 hover:bg-slate-100 dark:hover:bg-slate-800 disabled:opacity-50"
              >
                {t.signOut}
              </button>
              <button
                type="submit"
                disabled={rotationBusy || !newPin || !confirmNewPin || (needsCurrentPinInput && !rotationCurrentPin)}
                className="flex-1 py-2.5 px-4 text-sm font-semibold rounded-lg bg-teal-600 hover:bg-teal-700 text-white disabled:opacity-50"
              >
                {t.updatePinBtn}
              </button>
            </div>
          </form>
        </div>
      )}

      {showPinHelp && (
        <div
          role="dialog"
          aria-modal="true"
          aria-labelledby="forgot-owner-pin-title"
          className="fixed inset-0 z-50 bg-slate-950/70 flex items-center justify-center p-4 overflow-y-auto"
        >
          <form
            onSubmit={handleRecoverOwnerPin}
            className="max-w-lg w-full bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-2xl p-6 space-y-4 shadow-xl"
          >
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
                disabled={recoveryBusy}
                aria-label={t.close}
                onClick={closeRecoveryModal}
                className="p-1.5 rounded-lg hover:bg-slate-100 dark:hover:bg-slate-800 disabled:opacity-50"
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

            <div className="space-y-3">
              <div>
                <label htmlFor="recovery-install-code" className="block text-xs font-semibold text-slate-700 dark:text-slate-200 mb-1">
                  {t.recoveryInstallCodeLabel}
                </label>
                <input
                  id="recovery-install-code"
                  type="text"
                  autoFocus
                  autoComplete="off"
                  spellCheck={false}
                  maxLength={19}
                  value={recoveryCode}
                  onChange={(e) => {
                    setRecoveryCode(formatInstallationCodeInput(e.target.value));
                    setRecoveryError('');
                  }}
                  placeholder={t.recoveryInstallCodePlaceholder}
                  className="w-full px-3 py-2.5 text-center text-xs sm:text-sm font-mono tracking-[0.12em] sm:tracking-[0.2em] uppercase rounded-lg border border-slate-300 dark:border-slate-700 bg-slate-50 dark:bg-slate-950 focus:outline-none focus:ring-2 focus:ring-teal-500"
                />
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div>
                  <label htmlFor="recovery-new-pin" className="block text-xs font-semibold text-slate-700 dark:text-slate-200 mb-1">
                    {t.recoveryNewPinLabel}
                  </label>
                  <input
                    id="recovery-new-pin"
                    type="password"
                    inputMode="numeric"
                    maxLength={8}
                    value={recoveryNewPin}
                    onChange={(e) => {
                      setRecoveryNewPin(e.target.value.replace(/\D/g, '').slice(0, 8));
                      setRecoveryError('');
                    }}
                    placeholder="592841"
                    className="w-full px-3 py-2 text-sm font-mono tabular-nums rounded-lg border border-slate-300 dark:border-slate-700 bg-slate-50 dark:bg-slate-950 focus:outline-none focus:ring-2 focus:ring-teal-500"
                  />
                </div>

                <div>
                  <label htmlFor="recovery-confirm-pin" className="block text-xs font-semibold text-slate-700 dark:text-slate-200 mb-1">
                    {t.recoveryConfirmPinLabel}
                  </label>
                  <input
                    id="recovery-confirm-pin"
                    type="password"
                    inputMode="numeric"
                    maxLength={8}
                    value={recoveryConfirmPin}
                    onChange={(e) => {
                      setRecoveryConfirmPin(e.target.value.replace(/\D/g, '').slice(0, 8));
                      setRecoveryError('');
                    }}
                    placeholder="592841"
                    className="w-full px-3 py-2 text-sm font-mono tabular-nums rounded-lg border border-slate-300 dark:border-slate-700 bg-slate-50 dark:bg-slate-950 focus:outline-none focus:ring-2 focus:ring-teal-500"
                  />
                </div>
              </div>
            </div>

            {recoveryError && (
              <div role="alert" className="text-xs text-red-600 dark:text-red-400 bg-red-50 dark:bg-red-950/40 border border-red-200 dark:border-red-900 rounded-lg px-3 py-2">
                {recoveryError}
              </div>
            )}

            <div className="pt-2 flex items-center justify-end gap-2">
              <button
                type="button"
                disabled={recoveryBusy}
                onClick={closeRecoveryModal}
                className="px-4 py-2 text-xs font-semibold rounded-lg border border-slate-300 dark:border-slate-700 hover:bg-slate-100 dark:hover:bg-slate-800 disabled:opacity-50"
              >
                {t.close}
              </button>
              <button
                type="submit"
                disabled={
                  recoveryBusy ||
                  normalizeInstallationCode(recoveryCode).length !== 16 ||
                  !recoveryNewPin ||
                  !recoveryConfirmPin
                }
                className="px-4 py-2 text-xs font-semibold rounded-lg bg-teal-600 hover:bg-teal-700 text-white transition-colors disabled:opacity-50"
              >
                {recoveryBusy ? t.recoveryResettingBtn : t.recoveryResetBtn}
              </button>
            </div>
          </form>
        </div>
      )}

      <div className="h-4" />
    </div>
  );
}
