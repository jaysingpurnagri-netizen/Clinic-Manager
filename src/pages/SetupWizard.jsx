import React, { useState } from 'react';
import { Building2, Upload, Trash2, CheckCircle2, Languages, Sun, Moon, KeyRound, ShieldCheck, FlaskConical, AlertTriangle } from 'lucide-react';
import { translations } from '../i18n/translations';
import {
  CLINIC_RX_NOTE_PRESETS,
  DEFAULT_CLINIC_RX_NOTE,
  formatInstallationCode,
  isValidLogoDataUrl,
  validateNewStaffPin,
} from '../utils/clinicLogic';
import SignaturePadField from '../components/SignaturePadField';

export default function SetupWizard({
  lang,
  onToggleLang,
  darkMode,
  onToggleDark,
  config,
  bootstrap,
  api,
  onComplete,
  onCancel,
  onSwitchMode,
  showToast,
}) {
  const t = translations[lang] || translations.en;
  const needsOwnerEnrollment = Boolean(bootstrap?.isFirstRun || config?.has_owner === false || config?.is_setup_complete === 0);
  const isFreshProd = needsOwnerEnrollment && bootstrap?.mode !== 'demo';

  const [form, setForm] = useState({
    clinic_name_en: config?.clinic_name_en || (isFreshProd ? '' : 'Sahyadri Health Clinic'),
    clinic_name_mr: config?.clinic_name_mr || '',
    doctor_name_en: config?.doctor_name_en || (isFreshProd ? '' : 'Dr. Rohan Kulkarni (MBBS, MD)'),
    doctor_name_mr: config?.doctor_name_mr || '',
    doctor_reg_no: config?.doctor_reg_no || '',
    rx_header_extra: config?.rx_header_extra || '',
    rx_footer_note: config?.rx_footer_note || DEFAULT_CLINIC_RX_NOTE[lang === 'mr' ? 'mr' : 'en'],
    phone: config?.phone || '',
    address: config?.address || '',
    consult_fee: config?.consult_fee ?? 300,
    avg_consult_mins: config?.avg_consult_mins ?? 10,
    logo_data_url: config?.logo_data_url || '',
    signature_data_url: config?.signature_data_url || '',
  });
  const [ownerName, setOwnerName] = useState('Clinic Owner');
  const [ownerPin, setOwnerPin] = useState('');
  const [confirmOwnerPin, setConfirmOwnerPin] = useState('');
  const [setupClaimCode, setSetupClaimCode] = useState('');
  const [saving, setSaving] = useState(false);

  const handleLogoUpload = async (e) => {
    if (api?.isElectron && !e?.target?.files) {
      const res = await api.uploadLogo();
      if (res?.ok && res.dataUrl && isValidLogoDataUrl(res.dataUrl)) {
        setForm((prev) => ({ ...prev, logo_data_url: res.dataUrl }));
      } else if (res && !res.canceled) {
        showToast(t.invalidLogoError, 'error');
      }
      return;
    }
    const file = e?.target?.files?.[0];
    if (!file) return;
    if (!['image/png', 'image/jpeg', 'image/webp'].includes(file.type) || file.size > 1024 * 1024) {
      showToast(t.invalidLogoError, 'error');
      e.target.value = '';
      return;
    }
    const reader = new FileReader();
    reader.onload = () => {
      if (typeof reader.result === 'string' && isValidLogoDataUrl(reader.result)) {
        setForm((prev) => ({ ...prev, logo_data_url: reader.result }));
      } else {
        showToast(t.invalidLogoError, 'error');
      }
    };
    reader.readAsDataURL(file);
    e.target.value = '';
  };

  const handleSubmit = async (e) => {
    e.preventDefault();
    if (!form.clinic_name_en.trim() || !form.doctor_name_en.trim()) {
      showToast(t.setupValidationError, 'error');
      return;
    }
    if (needsOwnerEnrollment) {
      const check = validateNewStaffPin(ownerPin);
      if (!check.ok) {
        showToast(check.error === 'PIN_TOO_TRIVIAL' ? t.pinTooTrivialError : t.pinTooWeakError, 'error');
        return;
      }
      if (ownerPin.trim() !== confirmOwnerPin.trim()) {
        showToast(t.pinMismatchError, 'error');
        return;
      }
      if (bootstrap?.requireSetupClaimCode && !setupClaimCode.trim()) {
        showToast(t.setupClaimCodeRequiredError, 'error');
        return;
      }
    }

    setSaving(true);
    try {
      const payload = {
        ...form,
        is_setup_complete: 1,
        ...(needsOwnerEnrollment
          ? {
              owner_name: ownerName.trim() || 'Clinic Owner',
              owner_pin: ownerPin.trim(),
              ...(setupClaimCode.trim() ? { setup_claim_code: setupClaimCode.trim() } : {}),
            }
          : {}),
      };
      const saved = await api.saveConfig(payload);
      if (!saved || saved.error || saved.ok === false) {
        if (saved?.error === 'FORBIDDEN') showToast(t.ownerRequiredError, 'error');
        else if (saved?.error === 'INVALID_LOGO') showToast(t.invalidLogoError, 'error');
        else if (saved?.error === 'INVALID_SIGNATURE') showToast(t.invalidSignatureError, 'error');
        else if (saved?.error === 'PIN_TOO_WEAK') showToast(t.pinTooWeakError, 'error');
        else if (saved?.error === 'PIN_TOO_TRIVIAL') showToast(t.pinTooTrivialError, 'error');
        else if (saved?.error === 'SETUP_CLAIM_CODE_REQUIRED') showToast(t.setupClaimCodeRequiredError, 'error');
        else if (saved?.error === 'BROWSER_STORAGE_FAILED' || saved?.error === 'DB_PERSIST_FAILED') showToast(t.browserStorageFailedError, 'error');
        else showToast(t.genericSaveError, 'error');
        return;
      }
      showToast(t.setupSavedToast, 'success');
      onComplete(saved);
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="min-h-screen bg-slate-50 dark:bg-slate-950 text-slate-900 dark:text-slate-100 flex flex-col justify-center py-8 px-4">
      <div className="max-w-3xl w-full mx-auto">
        <div className="flex flex-wrap items-center justify-between gap-3 mb-6">
          <div className="flex items-center gap-3">
            <div className="w-10 h-10 rounded-lg bg-teal-600 text-white flex items-center justify-center">
              <Building2 className="w-5 h-5" />
            </div>
            <div>
              <h1 className="text-xl font-bold tracking-tight">{t.setupTitle}</h1>
              <p className="text-sm text-slate-500 dark:text-slate-400">{t.setupSubtitle}</p>
            </div>
          </div>
          <div className="flex flex-wrap items-center gap-2 shrink-0">
            {needsOwnerEnrollment && (bootstrap?.isLoopback || bootstrap?.isHostedPreview) && typeof onSwitchMode === 'function' && (
              <button
                type="button"
                onClick={() => onSwitchMode('demo')}
                className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-semibold rounded-lg border border-amber-300 dark:border-amber-800 bg-amber-50 dark:bg-amber-950/40 text-amber-800 dark:text-amber-200 hover:bg-amber-100 dark:hover:bg-amber-900/50 whitespace-nowrap"
              >
                <FlaskConical className="w-3.5 h-3.5" />
                <span>{t.tryDemoModeBtn}</span>
              </button>
            )}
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

        <form
          onSubmit={handleSubmit}
          className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-6 space-y-6"
        >
          {config?.installation_code && (
            <div className="flex flex-wrap items-center justify-between gap-2 px-3.5 py-2.5 rounded-lg bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800 text-xs">
              <div className="flex items-center gap-2 text-slate-600 dark:text-slate-300 font-medium">
                <KeyRound className="w-4 h-4 text-teal-600 dark:text-teal-400 shrink-0" />
                <span>{t.licenseStatusLabel}:</span>
              </div>
              <span className="font-mono font-bold tracking-wider text-teal-700 dark:text-teal-300 tabular-nums">
                {formatInstallationCode(config.installation_code)}
              </span>
            </div>
          )}

          {bootstrap?.isHostedPreview && needsOwnerEnrollment && (
            <div className="flex items-start gap-2.5 p-3.5 rounded-lg bg-amber-50 dark:bg-amber-950/40 border border-amber-200 dark:border-amber-800 text-xs text-amber-900 dark:text-amber-200">
              <AlertTriangle className="w-4 h-4 text-amber-600 dark:text-amber-400 shrink-0 mt-0.5" />
              <div className="space-y-0.5">
                <div className="font-semibold">{t.hostedPreviewNoticeTitle}</div>
                <p className="leading-relaxed opacity-95">{t.hostedPreviewNoticeDesc}</p>
              </div>
            </div>
          )}

          {needsOwnerEnrollment && (
            <div className="p-4 rounded-xl bg-teal-50/70 dark:bg-teal-950/30 border border-teal-200 dark:border-teal-900 space-y-3">
              <div className="flex items-start gap-2.5">
                <ShieldCheck className="w-5 h-5 text-teal-700 dark:text-teal-400 shrink-0 mt-0.5" />
                <div>
                  <h2 className="text-sm font-bold text-teal-900 dark:text-teal-100">{t.ownerEnrollmentTitle}</h2>
                  <p className="text-xs text-teal-700 dark:text-teal-300">{t.ownerEnrollmentHint}</p>
                </div>
              </div>
              <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                <div>
                  <label className="block text-xs font-medium mb-1" htmlFor="owner_name">
                    {t.ownerNameLabel}
                  </label>
                  <input
                    id="owner_name"
                    type="text"
                    value={ownerName}
                    onChange={(e) => setOwnerName(e.target.value)}
                    placeholder={t.ownerNamePlaceholder}
                    className="w-full px-3 py-2 text-sm rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 focus:outline-none focus:ring-2 focus:ring-teal-500"
                  />
                </div>
                <div>
                  <label className="block text-xs font-medium mb-1" htmlFor="owner_pin">
                    {t.ownerPinLabel}
                  </label>
                  <input
                    id="owner_pin"
                    type="password"
                    inputMode="numeric"
                    maxLength={8}
                    value={ownerPin}
                    onChange={(e) => setOwnerPin(e.target.value.replace(/\D/g, '').slice(0, 8))}
                    placeholder="592841"
                    className="w-full px-3 py-2 text-sm font-mono tabular-nums rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 focus:outline-none focus:ring-2 focus:ring-teal-500"
                  />
                </div>
                <div>
                  <label className="block text-xs font-medium mb-1" htmlFor="owner_pin_confirm">
                    {t.ownerPinConfirmLabel}
                  </label>
                  <input
                    id="owner_pin_confirm"
                    type="password"
                    inputMode="numeric"
                    maxLength={8}
                    value={confirmOwnerPin}
                    onChange={(e) => setConfirmOwnerPin(e.target.value.replace(/\D/g, '').slice(0, 8))}
                    placeholder="592841"
                    className="w-full px-3 py-2 text-sm font-mono tabular-nums rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 focus:outline-none focus:ring-2 focus:ring-teal-500"
                  />
                </div>
              </div>
              {bootstrap?.requireSetupClaimCode && (
                <div>
                  <label className="block text-xs font-medium mb-1" htmlFor="setup_claim_code">
                    {t.setupClaimCodeLabel}
                  </label>
                  <input
                    id="setup_claim_code"
                    type="text"
                    value={setupClaimCode}
                    onChange={(e) => setSetupClaimCode(e.target.value.toUpperCase())}
                    className="w-full px-3 py-2 text-sm font-mono uppercase rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 focus:outline-none focus:ring-2 focus:ring-teal-500"
                  />
                </div>
              )}
            </div>
          )}

          <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
            <div>
              <label className="block text-sm font-medium mb-1.5" htmlFor="clinic_name_en">
                {t.clinicNameEnLabel}
              </label>
              <input
                id="clinic_name_en"
                type="text"
                value={form.clinic_name_en}
                onChange={(e) => setForm({ ...form, clinic_name_en: e.target.value })}
                placeholder={t.clinicNameEnPlaceholder}
                className="w-full px-3 py-2 text-sm rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 focus:outline-none focus:ring-2 focus:ring-teal-500"
              />
            </div>

            <div>
              <label className="block text-sm font-medium mb-1.5" htmlFor="clinic_name_mr">
                {t.clinicNameMrLabel}
              </label>
              <input
                id="clinic_name_mr"
                type="text"
                value={form.clinic_name_mr}
                onChange={(e) => setForm({ ...form, clinic_name_mr: e.target.value })}
                placeholder={t.clinicNameMrPlaceholder}
                className="w-full px-3 py-2 text-sm rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 focus:outline-none focus:ring-2 focus:ring-teal-500"
              />
            </div>

            <div>
              <label className="block text-sm font-medium mb-1.5" htmlFor="doctor_name_en">
                {t.doctorNameEnLabel}
              </label>
              <input
                id="doctor_name_en"
                type="text"
                value={form.doctor_name_en}
                onChange={(e) => setForm({ ...form, doctor_name_en: e.target.value })}
                placeholder={t.doctorNameEnPlaceholder}
                className="w-full px-3 py-2 text-sm rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 focus:outline-none focus:ring-2 focus:ring-teal-500"
              />
            </div>

            <div>
              <label className="block text-sm font-medium mb-1.5" htmlFor="doctor_name_mr">
                {t.doctorNameMrLabel}
              </label>
              <input
                id="doctor_name_mr"
                type="text"
                value={form.doctor_name_mr}
                onChange={(e) => setForm({ ...form, doctor_name_mr: e.target.value })}
                placeholder={t.doctorNameMrPlaceholder}
                className="w-full px-3 py-2 text-sm rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 focus:outline-none focus:ring-2 focus:ring-teal-500"
              />
            </div>

            <div>
              <label className="block text-sm font-medium mb-1.5" htmlFor="doctor_reg_no">
                {t.doctorRegNoLabel}
              </label>
              <input
                id="doctor_reg_no"
                type="text"
                value={form.doctor_reg_no}
                onChange={(e) => setForm({ ...form, doctor_reg_no: e.target.value })}
                placeholder={t.doctorRegNoPlaceholder}
                className="w-full px-3 py-2 text-sm rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 focus:outline-none focus:ring-2 focus:ring-teal-500"
              />
            </div>

            <div>
              <label className="block text-sm font-medium mb-1.5" htmlFor="rx_header_extra">
                {t.rxHeaderExtraLabel}
              </label>
              <input
                id="rx_header_extra"
                type="text"
                value={form.rx_header_extra}
                onChange={(e) => setForm({ ...form, rx_header_extra: e.target.value })}
                placeholder={t.rxHeaderExtraPlaceholder}
                className="w-full px-3 py-2 text-sm rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 focus:outline-none focus:ring-2 focus:ring-teal-500"
              />
            </div>

            <div>
              <label className="block text-sm font-medium mb-1.5" htmlFor="clinic_phone">
                {t.clinicPhoneLabel}
              </label>
              <input
                id="clinic_phone"
                type="text"
                value={form.phone}
                onChange={(e) => setForm({ ...form, phone: e.target.value })}
                className="w-full px-3 py-2 text-sm rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 tabular-nums focus:outline-none focus:ring-2 focus:ring-teal-500"
              />
            </div>

            <div>
              <label className="block text-sm font-medium mb-1.5" htmlFor="clinic_address">
                {t.clinicAddressLabel}
              </label>
              <input
                id="clinic_address"
                type="text"
                value={form.address}
                onChange={(e) => setForm({ ...form, address: e.target.value })}
                className="w-full px-3 py-2 text-sm rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 focus:outline-none focus:ring-2 focus:ring-teal-500"
              />
            </div>

            <div>
              <label className="block text-sm font-medium mb-1.5" htmlFor="consult_fee">
                {t.consultFeeLabel}
              </label>
              <input
                id="consult_fee"
                type="number"
                min="0"
                value={form.consult_fee}
                onChange={(e) => setForm({ ...form, consult_fee: Number(e.target.value) })}
                className="w-full px-3 py-2 text-sm rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 tabular-nums focus:outline-none focus:ring-2 focus:ring-teal-500"
              />
            </div>

            <div>
              <label className="block text-sm font-medium mb-1.5" htmlFor="avg_consult_mins">
                {t.avgConsultMinsLabel}
              </label>
              <input
                id="avg_consult_mins"
                type="number"
                min="1"
                max="120"
                value={form.avg_consult_mins}
                onChange={(e) => setForm({ ...form, avg_consult_mins: Number(e.target.value) })}
                className="w-full px-3 py-2 text-sm rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 tabular-nums focus:outline-none focus:ring-2 focus:ring-teal-500"
              />
            </div>

            <div className="md:col-span-2">
              <div className="flex flex-wrap items-center justify-between gap-2 mb-1.5">
                <label className="block text-sm font-medium" htmlFor="rx_footer_note">
                  {t.rxFooterNoteLabel}
                </label>
                <div className="flex flex-wrap items-center gap-1.5">
                  {CLINIC_RX_NOTE_PRESETS.map((preset) => (
                    <button
                      key={preset.id}
                      type="button"
                      onClick={() =>
                        setForm((prev) => ({
                          ...prev,
                          rx_footer_note: lang === 'mr' ? preset.textMr : preset.textEn,
                        }))
                      }
                      className="px-2 py-0.5 text-[11px] font-medium rounded border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-950 hover:border-teal-500 text-slate-700 dark:text-slate-300"
                    >
                      {lang === 'mr' ? preset.labelMr : preset.labelEn}
                    </button>
                  ))}
                </div>
              </div>
              <textarea
                id="rx_footer_note"
                rows={2}
                value={form.rx_footer_note}
                onChange={(e) => setForm({ ...form, rx_footer_note: e.target.value })}
                placeholder={t.rxFooterNotePlaceholder}
                className="w-full px-3 py-2 text-sm rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 focus:outline-none focus:ring-2 focus:ring-teal-500"
              />
            </div>
          </div>

          <div className="pt-4 border-t border-slate-200 dark:border-slate-800">
            <SignaturePadField
              lang={lang}
              value={form.signature_data_url}
              onChange={(dataUrl) => setForm((prev) => ({ ...prev, signature_data_url: dataUrl }))}
              api={api}
              onError={(msg) => showToast(msg, 'error')}
              idPrefix="setup-sig"
            />
          </div>

          <div className="pt-4 border-t border-slate-200 dark:border-slate-800 flex flex-col sm:flex-row sm:items-center justify-between gap-4">
            <div className="flex items-center gap-4">
              {form.logo_data_url ? (
                <img
                  src={form.logo_data_url}
                  alt="Clinic Logo"
                  className="w-14 h-14 rounded-lg object-contain border border-slate-200 dark:border-slate-700 bg-white p-1"
                />
              ) : (
                <div className="w-14 h-14 rounded-lg border border-dashed border-slate-300 dark:border-slate-700 flex items-center justify-center text-slate-400">
                  <Building2 className="w-6 h-6" />
                </div>
              )}
              <div>
                <p className="text-sm font-medium">{t.clinicLogoLabel}</p>
                <div className="flex items-center gap-2 mt-1.5">
                  {api?.isElectron ? (
                    <button
                      type="button"
                      onClick={() => handleLogoUpload()}
                      className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded-lg border border-slate-300 dark:border-slate-700 hover:bg-slate-100 dark:hover:bg-slate-800 whitespace-nowrap"
                    >
                      <Upload className="w-3.5 h-3.5" />
                      {t.uploadLogoBtn}
                    </button>
                  ) : (
                    <label className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded-lg border border-slate-300 dark:border-slate-700 hover:bg-slate-100 dark:hover:bg-slate-800 cursor-pointer whitespace-nowrap">
                      <Upload className="w-3.5 h-3.5" />
                      <span>{t.uploadLogoBtn}</span>
                      <input type="file" accept="image/png,image/jpeg,image/webp" className="hidden" onChange={handleLogoUpload} />
                    </label>
                  )}
                  {form.logo_data_url && (
                    <button
                      type="button"
                      onClick={() => setForm({ ...form, logo_data_url: '' })}
                      className="inline-flex items-center gap-1 px-2.5 py-1.5 text-xs font-medium text-red-600 dark:text-red-400 hover:bg-red-50 dark:hover:bg-red-950/30 rounded-lg whitespace-nowrap"
                    >
                      <Trash2 className="w-3.5 h-3.5" />
                      {t.removeLogoBtn}
                    </button>
                  )}
                </div>
              </div>
            </div>

            <div className="flex items-center gap-3 self-end sm:self-auto">
              {onCancel && (
                <button
                  type="button"
                  onClick={onCancel}
                  className="px-4 py-2 text-sm font-medium rounded-lg border border-slate-300 dark:border-slate-700 hover:bg-slate-100 dark:hover:bg-slate-800 whitespace-nowrap"
                >
                  {t.cancel}
                </button>
              )}
              <button
                type="submit"
                disabled={saving}
                className="inline-flex items-center gap-2 px-5 py-2 text-sm font-semibold rounded-lg bg-teal-600 hover:bg-teal-700 text-white transition-colors whitespace-nowrap disabled:opacity-60"
              >
                <CheckCircle2 className="w-4 h-4" />
                {t.completeSetupBtn}
              </button>
            </div>
          </div>
        </form>
      </div>
    </div>
  );
}
