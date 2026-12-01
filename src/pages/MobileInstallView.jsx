import React from 'react';
import {
  Stethoscope,
  Languages,
  Sun,
  Moon,
  Smartphone,
  Share,
  Download,
  ArrowRight,
  CheckCircle2,
} from 'lucide-react';
import { translations } from '../i18n/translations';
import { usePWAInstall } from '../hooks/usePWAInstall';

export default function MobileInstallView({
  lang,
  onToggleLang,
  darkMode,
  onToggleDark,
  config,
  onContinueToApp,
}) {
  const t = translations[lang] || translations.en;
  const { isInstallable, isInstalled, platform, isInsecureLan, install } = usePWAInstall();

  const clinicTitle =
    lang === 'mr' ? config?.clinic_name_mr || config?.clinic_name_en : config?.clinic_name_en;
  const doctorTitle =
    lang === 'mr' ? config?.doctor_name_mr || config?.doctor_name_en : config?.doctor_name_en;

  return (
    <div className="min-h-screen bg-slate-50 dark:bg-slate-950 text-slate-900 dark:text-slate-100 p-4 sm:p-6 flex flex-col justify-between">
      <header className="max-w-2xl w-full mx-auto flex items-center justify-between gap-2">
        <div className="flex items-center gap-2.5 min-w-0">
          {config?.logo_data_url ? (
            <img
              src={config.logo_data_url}
              alt={clinicTitle || t.appName}
              className="w-9 h-9 rounded-lg object-contain bg-white border border-slate-200 dark:border-slate-700 p-0.5 shrink-0"
            />
          ) : (
            <div className="w-9 h-9 rounded-lg bg-teal-600 text-white flex items-center justify-center shrink-0">
              <Stethoscope className="w-5 h-5" />
            </div>
          )}
          <div className="min-w-0">
            <h1 className="font-bold text-base truncate">{clinicTitle || t.appName}</h1>
            {doctorTitle && (
              <p className="text-xs text-slate-500 dark:text-slate-400 truncate">{doctorTitle}</p>
            )}
          </div>
        </div>

        <div className="flex items-center gap-2 shrink-0">
          <button
            type="button"
            onClick={onToggleLang}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 hover:bg-slate-100 dark:hover:bg-slate-800 whitespace-nowrap"
          >
            <Languages className="w-3.5 h-3.5 text-teal-600 dark:text-teal-400" />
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

      <main className="max-w-2xl w-full mx-auto my-6 space-y-5">
        <section
          data-testid="mobile-install-landing"
          className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-2xl p-6 space-y-5 shadow-sm"
        >
          <div className="flex items-start gap-3">
            <div className="w-11 h-11 rounded-xl bg-teal-50 dark:bg-teal-950/60 text-teal-700 dark:text-teal-400 flex items-center justify-center shrink-0">
              <Smartphone className="w-6 h-6" />
            </div>
            <div>
              <h2 className="text-xl font-bold">{t.qrMobileInstallCardTitle}</h2>
              <p className="text-sm text-slate-500 dark:text-slate-400 mt-1">{t.installModalDesc}</p>
            </div>
          </div>

          {isInstalled && (
            <div className="flex items-center gap-2 rounded-xl bg-emerald-50 dark:bg-emerald-950/40 border border-emerald-200 dark:border-emerald-900 px-4 py-3 text-sm font-medium text-emerald-700 dark:text-emerald-300">
              <CheckCircle2 className="w-4 h-4 shrink-0" />
              <span>{t.installAlreadyInstalledBadge}</span>
            </div>
          )}

          <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
            {/* Android Install Option */}
            <div
              data-testid="android-install-panel"
              className={`rounded-xl border p-4 space-y-3 ${
                platform === 'android'
                  ? 'border-teal-500 bg-teal-50/40 dark:bg-teal-950/20'
                  : 'border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-950'
              }`}
            >
              <div className="flex items-center gap-2 font-bold text-sm text-slate-900 dark:text-slate-100">
                <Download className="w-4 h-4 text-teal-600 dark:text-teal-400" />
                <span>{t.installAndroidStepsTitle}</span>
              </div>
              <ol className="space-y-1.5 text-xs leading-relaxed text-slate-600 dark:text-slate-300 list-decimal pl-4">
                <li>{t.installAndroidStep1}</li>
                <li>{t.installAndroidStep2}</li>
                <li>{t.installAndroidStep3}</li>
              </ol>
              {isInstallable ? (
                <button
                  type="button"
                  onClick={install}
                  className="w-full inline-flex items-center justify-center gap-2 rounded-lg bg-teal-600 hover:bg-teal-700 px-4 py-2.5 text-xs font-semibold text-white transition-colors"
                >
                  <Download className="w-4 h-4" />
                  <span>{t.installOnAndroidBtn}</span>
                </button>
              ) : (
                isInsecureLan && (
                  <p className="text-[11px] text-amber-700 dark:text-amber-300 bg-amber-50 dark:bg-amber-950/40 border border-amber-200 dark:border-amber-900 rounded-lg px-2.5 py-2">
                    {t.installLanHttpNote}
                  </p>
                )
              )}
            </div>

            {/* iOS Install Option */}
            <div
              data-testid="ios-install-panel"
              className={`rounded-xl border p-4 space-y-3 ${
                platform === 'ios'
                  ? 'border-teal-500 bg-teal-50/40 dark:bg-teal-950/20'
                  : 'border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-950'
              }`}
            >
              <div className="flex items-center gap-2 font-bold text-sm text-slate-900 dark:text-slate-100">
                <Share className="w-4 h-4 text-teal-600 dark:text-teal-400" />
                <span>{t.installIosStepsTitle}</span>
              </div>
              <ol className="space-y-1.5 text-xs leading-relaxed text-slate-600 dark:text-slate-300 list-decimal pl-4">
                <li>{t.installIosStep1}</li>
                <li>{t.installIosStep2}</li>
                <li>{t.installIosStep3}</li>
              </ol>
            </div>
          </div>

          <div className="pt-2 flex flex-col sm:flex-row sm:items-center justify-between gap-3 border-t border-slate-200 dark:border-slate-800">
            <span className="text-xs text-slate-500 dark:text-slate-400">{t.offlineModeBanner}</span>
            <button
              type="button"
              onClick={onContinueToApp}
              className="inline-flex items-center justify-center gap-2 rounded-lg bg-teal-600 hover:bg-teal-700 px-5 py-2.5 text-sm font-semibold text-white transition-colors shrink-0"
            >
              <span>{t.mobileInstallContinueBtn}</span>
              <ArrowRight className="w-4 h-4" />
            </button>
          </div>
        </section>
      </main>

      <div className="h-4" />
    </div>
  );
}
