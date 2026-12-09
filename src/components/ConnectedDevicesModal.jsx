import React, { useEffect, useState } from 'react';
import { Monitor, Tv, Smartphone, Copy, Wifi, X, Volume2, ExternalLink, ShieldCheck, KeyRound, Trash2, Globe } from 'lucide-react';
import QRCode from 'qrcode';
import { translations } from '../i18n/translations';
import { buildMobileInstallUrls, buildPatientLiveUrl, isPrivateOrLocalOrigin } from '../utils/clinicLogic';

export function ConnectedDevicesButton({ lang = 'en', deviceSummary, onClick, compact = false }) {
  const t = translations[lang] || translations.en;
  const total = Number(deviceSummary?.total ?? 1);

  return (
    <button
      type="button"
      onClick={onClick}
      title={t.devicesModalTitle}
      className="inline-flex items-center gap-1.5 px-2.5 py-1.5 text-xs font-medium rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 hover:bg-slate-100 dark:hover:bg-slate-800 whitespace-nowrap"
    >
      <span className="h-2 w-2 rounded-full bg-emerald-500 shrink-0" />
      <Wifi className="w-3.5 h-3.5 text-teal-600 dark:text-teal-400 shrink-0" />
      <span className={compact ? 'hidden 2xl:inline' : 'hidden sm:inline'}>{t.devicesBtnLabel}</span>
      <span className="font-mono tabular-nums text-slate-600 dark:text-slate-300">({total})</span>
    </button>
  );
}

export function ConnectedDevicesModal({ lang = 'en', api, open, onClose, deviceSummary, showToast }) {
  const t = translations[lang] || translations.en;
  const [netInfo, setNetInfo] = useState(null);
  const [qrStaff, setQrStaff] = useState('');
  const [qrTv, setQrTv] = useState('');
  const [qrMobileInstall, setQrMobileInstall] = useState('');
  const [pairingCodeInfo, setPairingCodeInfo] = useState(null);
  const [pairedDevices, setPairedDevices] = useState([]);
  const [tvPrefs, setTvPrefs] = useState({ autoOpen: false, fullscreen: false, hasExternalDisplay: false });
  const [relayPrefs, setRelayPrefs] = useState({ enabled: false, relayUrl: '', mirrorId: '', lastPushAt: 0, lastError: '' });
  const [relayUrlInput, setRelayUrlInput] = useState('');
  const [relayEnabled, setRelayEnabled] = useState(false);
  const [savingRelay, setSavingRelay] = useState(false);

  const loadPairedDevices = async () => {
    const res = await api?.listPairedDevices?.();
    if (res?.ok && Array.isArray(res.paired)) {
      setPairedDevices(res.paired.filter((d) => !d.revoked_at));
    }
  };

  useEffect(() => {
    if (!open) return undefined;
    const onKeyDown = (e) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [open, onClose]);

  useEffect(() => {
    if (!open || !api?.getNetworkInfo) return;
    let active = true;
    setPairingCodeInfo(null);
    loadPairedDevices();
    if (api?.isElectron && typeof api.getTvPrefs === 'function') {
      api.getTvPrefs().then((prefs) => {
        if (active && prefs?.ok) {
          setTvPrefs({
            autoOpen: Boolean(prefs.autoOpen),
            fullscreen: Boolean(prefs.fullscreen),
            hasExternalDisplay: Boolean(prefs.hasExternalDisplay),
          });
        }
      }).catch(() => {});
    }
    if (typeof api?.getRelayPrefs === 'function') {
      api.getRelayPrefs().then((rp) => {
        if (active && rp?.ok) {
          setRelayPrefs(rp);
          setRelayUrlInput(rp.relayUrl || '');
          setRelayEnabled(Boolean(rp.enabled));
        }
      }).catch(() => {});
    }
    (async () => {
      try {
        const info = await api.getNetworkInfo();
        if (!active || !info || info.error || info.ok === false) return;
        setNetInfo(info);
        const base = resolveShareOrigin(info);
        const urls = buildMobileInstallUrls(base);
        const [staffPng, tvPng, installPng] = await Promise.all([
          QRCode.toDataURL(urls.staffAppUrl, { width: 156, margin: 1 }),
          QRCode.toDataURL(urls.tvAutoDisplayUrl, { width: 156, margin: 1 }),
          QRCode.toDataURL(urls.mobileInstallUrl, { width: 156, margin: 1 }),
        ]);
        if (!active) return;
        setQrStaff(staffPng);
        setQrTv(tvPng);
        setQrMobileInstall(installPng);
      } catch {
        // ignore QR errors
      }
    })();
    return () => {
      active = false;
    };
  }, [open, api]);

  if (!open) return null;

  const baseUrl = resolveShareOrigin(netInfo);
  const { tvDisplayUrl: tvUrl, tvShortUrl, tvAutoDisplayUrl, mobileInstallUrl } = buildMobileInstallUrls(baseUrl);
  const { url: mobileSampleUrl, isPublicMobileData: sampleIsMobileData } = buildPatientLiveUrl({
    origin: baseUrl,
    tokenNumber: 1,
    relayPrefs,
  });
  const liveSummary = deviceSummary || netInfo?.devices || { pc: 1, tv: 0, mobile: 0, total: 1 };

  const copyText = async (text) => {
    try {
      await navigator.clipboard.writeText(text);
      showToast?.(t.copiedToast, 'success');
    } catch {
      showToast?.(text, 'info');
    }
  };

  const handleAnnounceTv = async () => {
    const res = await api?.announceTv?.();
    if (res?.ok) {
      showToast?.(t.tvAnnouncedToast, 'success');
    } else {
      showToast?.(t.noActivePatient, 'info');
    }
  };

  const handleGeneratePairingCode = async () => {
    const res = await api?.createPairingCode?.('LAN Workstation', 'PC');
    if (res?.ok && res.code) {
      setPairingCodeInfo(res);
    } else {
      showToast?.(t.ownerRequiredError, 'error');
    }
  };

  const handleRevokeDevice = async (deviceId) => {
    const res = await api?.revokePairedDevice?.(deviceId);
    if (res?.ok) {
      showToast?.(t.deviceRevokedToast, 'info');
      await loadPairedDevices();
    } else {
      showToast?.(t.genericSaveError, 'error');
    }
  };

  const handleSaveAndTestRelay = async (e) => {
    e.preventDefault();
    if (typeof api?.setRelayPrefs !== 'function') return;
    const trimmed = relayUrlInput.trim();
    if (relayEnabled && (!trimmed || isPrivateOrLocalOrigin(trimmed))) {
      showToast?.(t.patientRelayInvalidUrlError, 'error');
      return;
    }
    setSavingRelay(true);
    try {
      const saved = await api.setRelayPrefs({ enabled: relayEnabled, relayUrl: trimmed });
      if (!saved || saved.ok === false) {
        showToast?.(
          saved?.error === 'INVALID_RELAY_URL' ? t.patientRelayInvalidUrlError : t.genericSaveError,
          'error'
        );
        return;
      }
      setRelayPrefs(saved);
      setRelayUrlInput(saved.relayUrl || '');
      setRelayEnabled(Boolean(saved.enabled));

      if (saved.enabled && saved.relayUrl) {
        const tested = await api.testRelayPush?.();
        if (tested?.ok) {
          setRelayPrefs(tested);
          showToast?.(t.patientRelaySavedToast, 'success');
        } else {
          if (tested) setRelayPrefs(tested);
          showToast?.(t.patientRelayFailedError, 'error');
        }
      } else {
        showToast?.(t.patientRelayDisabledToast, 'info');
      }
    } catch {
      showToast?.(t.patientRelayFailedError, 'error');
    } finally {
      setSavingRelay(false);
    }
  };

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-labelledby="devices-modal-title"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
      className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/60 p-4 overflow-y-auto"
    >
      <div className="w-full max-w-3xl rounded-2xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 p-6 shadow-xl space-y-5 my-auto">
        <div className="flex items-start justify-between gap-3 border-b border-slate-200 dark:border-slate-800 pb-4">
          <div className="flex items-center gap-3">
            <div className="w-10 h-10 rounded-xl bg-teal-50 dark:bg-teal-950/60 text-teal-700 dark:text-teal-400 flex items-center justify-center shrink-0">
              <Wifi className="w-5 h-5" />
            </div>
            <div>
              <h2 id="devices-modal-title" className="text-lg font-bold">
                {t.devicesModalTitle}
              </h2>
              <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">{t.devicesModalDesc}</p>
            </div>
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

        {/* Live Connected Counts */}
        <div className="grid grid-cols-3 gap-3">
          <div className="p-3.5 rounded-xl bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800 flex items-center gap-3">
            <Monitor className="w-5 h-5 text-teal-600 dark:text-teal-400 shrink-0" />
            <div>
              <div className="text-xl font-bold font-mono tabular-nums">{liveSummary.pc ?? 1}</div>
              <div className="text-xs text-slate-500 dark:text-slate-400">{t.devicesPcCountLabel}</div>
            </div>
          </div>
          <div className="p-3.5 rounded-xl bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800 flex items-center gap-3">
            <Tv className="w-5 h-5 text-teal-600 dark:text-teal-400 shrink-0" />
            <div>
              <div className="text-xl font-bold font-mono tabular-nums">{liveSummary.tv ?? 0}</div>
              <div className="text-xs text-slate-500 dark:text-slate-400">{t.devicesTvCountLabel}</div>
            </div>
          </div>
          <div className="p-3.5 rounded-xl bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800 flex items-center gap-3">
            <Smartphone className="w-5 h-5 text-teal-600 dark:text-teal-400 shrink-0" />
            <div>
              <div className="text-xl font-bold font-mono tabular-nums">{liveSummary.mobile ?? 0}</div>
              <div className="text-xs text-slate-500 dark:text-slate-400">{t.devicesMobileCountLabel}</div>
            </div>
          </div>
        </div>

        {/* PC & TV Cards with QR */}
        <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
          <div className="p-4 rounded-xl border border-slate-200 dark:border-slate-800 space-y-3">
            <div className="flex items-center gap-2 font-semibold text-sm">
              <Monitor className="w-4 h-4 text-teal-600 dark:text-teal-400" />
              <span>{t.devicesWorkstationTitle}</span>
            </div>
            <p className="text-xs text-slate-500 dark:text-slate-400">{t.devicesWorkstationHint}</p>
            <div className="flex items-center gap-3">
              {qrStaff && (
                <img
                  src={qrStaff}
                  alt="PC / Tablet QR"
                  className="w-24 h-24 rounded-lg border border-slate-200 dark:border-slate-700 bg-white p-1 shrink-0"
                />
              )}
              <div className="min-w-0 flex-1 space-y-2">
                <div className="p-2 rounded-lg bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800 font-mono text-xs break-all">
                  {baseUrl}
                </div>
                <button
                  type="button"
                  onClick={() => copyText(baseUrl)}
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded-lg border border-slate-300 dark:border-slate-700 hover:bg-slate-100 dark:hover:bg-slate-800"
                >
                  <Copy className="w-3.5 h-3.5" />
                  <span>{t.copyLinkBtn}</span>
                </button>
              </div>
            </div>
          </div>

          <div className="p-4 rounded-xl border border-slate-200 dark:border-slate-800 space-y-3">
            <div className="flex items-center gap-2 font-semibold text-sm">
              <Tv className="w-4 h-4 text-teal-600 dark:text-teal-400" />
              <span>{t.devicesTvTitle}</span>
            </div>
            <p className="text-xs text-slate-500 dark:text-slate-400">{t.devicesTvHint}</p>
            <div className="flex items-center gap-3">
              {qrTv && (
                <img
                  src={qrTv}
                  alt="Waiting Room TV QR"
                  className="w-24 h-24 rounded-lg border border-slate-200 dark:border-slate-700 bg-white p-1 shrink-0"
                />
              )}
              <div className="min-w-0 flex-1 space-y-2">
                <div className="p-2 rounded-lg bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800 font-mono text-xs break-all">
                  {tvAutoDisplayUrl}
                </div>
                <div className="text-[11px] text-slate-500 dark:text-slate-400">
                  {t.devicesTvShortLabel}: <span className="font-mono text-slate-700 dark:text-slate-300">{tvShortUrl}</span>
                </div>
                <div className="flex flex-wrap items-center gap-1.5">
                  <button
                    type="button"
                    onClick={() => copyText(tvAutoDisplayUrl)}
                    className="inline-flex items-center gap-1 px-2.5 py-1.5 text-xs font-medium rounded-lg border border-slate-300 dark:border-slate-700 hover:bg-slate-100 dark:hover:bg-slate-800"
                  >
                    <Copy className="w-3.5 h-3.5" />
                    <span>{t.copyLinkBtn}</span>
                  </button>
                  <a
                    href={tvUrl}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="inline-flex items-center gap-1 px-2.5 py-1.5 text-xs font-medium rounded-lg border border-slate-300 dark:border-slate-700 hover:bg-slate-100 dark:hover:bg-slate-800"
                  >
                    <ExternalLink className="w-3.5 h-3.5" />
                    <span>{t.tvDisplayBtn}</span>
                  </a>
                  <button
                    type="button"
                    onClick={handleAnnounceTv}
                    className="inline-flex items-center gap-1 px-2.5 py-1.5 text-xs font-medium rounded-lg bg-teal-600 hover:bg-teal-700 text-white"
                  >
                    <Volume2 className="w-3.5 h-3.5" />
                    <span>{t.announceOnTvBtn}</span>
                  </button>
                </div>
                {api?.isElectron && typeof api.setTvPrefs === 'function' && (
                  <div className="pt-1.5 space-y-1.5 border-t border-slate-100 dark:border-slate-800">
                    <label className="flex items-center gap-2 text-xs text-slate-700 dark:text-slate-300 cursor-pointer">
                      <input
                        type="checkbox"
                        checked={tvPrefs.autoOpen}
                        onChange={async (e) => {
                          const res = await api.setTvPrefs({ autoOpen: e.target.checked });
                          if (res?.ok) {
                            setTvPrefs((p) => ({ ...p, autoOpen: Boolean(res.autoOpen) }));
                          }
                        }}
                        className="rounded border-slate-300 text-teal-600 focus:ring-teal-500"
                      />
                      <span>{t.devicesTvAutoStartupToggle}</span>
                    </label>
                    <label className="flex items-center gap-2 text-xs text-slate-700 dark:text-slate-300 cursor-pointer">
                      <input
                        type="checkbox"
                        checked={tvPrefs.fullscreen}
                        onChange={async (e) => {
                          const res = await api.setTvPrefs({ fullscreen: e.target.checked });
                          if (res?.ok) {
                            setTvPrefs((p) => ({ ...p, fullscreen: Boolean(res.fullscreen) }));
                          }
                        }}
                        className="rounded border-slate-300 text-teal-600 focus:ring-teal-500"
                      />
                      <span>{t.devicesTvFullscreenToggle}</span>
                    </label>
                  </div>
                )}
                <div className="flex items-center gap-1.5 text-[11px] text-emerald-700 dark:text-emerald-400">
                  <ShieldCheck className="w-3.5 h-3.5 shrink-0" />
                  <span>{t.privacyTvNotice}</span>
                </div>
              </div>
            </div>
          </div>
        </div>

        {/* LAN Device Pairing & Root Certificate */}
        <div className="p-4 rounded-xl border border-slate-200 dark:border-slate-800 space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2 font-semibold text-sm">
              <KeyRound className="w-4 h-4 text-teal-600 dark:text-teal-400" />
              <span>{t.pairedDevicesTitle}</span>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              {netInfo?.tlsEnabled && (
                <a
                  href="/api/certs/root.crt"
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded-lg border border-slate-300 dark:border-slate-700 hover:bg-slate-100 dark:hover:bg-slate-800"
                >
                  <ShieldCheck className="w-3.5 h-3.5 text-teal-600 dark:text-teal-400" />
                  <span>{t.downloadRootCaBtn}</span>
                </a>
              )}
              <button
                type="button"
                onClick={handleGeneratePairingCode}
                className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-semibold rounded-lg bg-teal-600 hover:bg-teal-700 text-white"
              >
                <KeyRound className="w-3.5 h-3.5" />
                <span>{t.generatePairingCodeBtn}</span>
              </button>
            </div>
          </div>

          {pairingCodeInfo?.code && (
            <div className="p-3 rounded-lg bg-teal-50 dark:bg-teal-950/40 border border-teal-200 dark:border-teal-800 flex flex-wrap items-center justify-between gap-2">
              <div>
                <div className="text-lg font-bold font-mono tracking-widest text-teal-800 dark:text-teal-200">
                  {pairingCodeInfo.code}
                </div>
                <div className="text-[11px] text-teal-700 dark:text-teal-300">
                  {t.pairingCodeExpiresHint}
                </div>
              </div>
              <button
                type="button"
                onClick={() => copyText(pairingCodeInfo.code)}
                className="inline-flex items-center gap-1 px-2.5 py-1.5 text-xs font-medium rounded-lg border border-teal-300 dark:border-teal-700 bg-white dark:bg-slate-900"
              >
                <Copy className="w-3.5 h-3.5" />
                <span>{t.copyBtn}</span>
              </button>
            </div>
          )}

          {pairedDevices.length === 0 ? (
            <p className="text-xs text-slate-500 dark:text-slate-400">{t.noPairedDevices}</p>
          ) : (
            <div className="divide-y divide-slate-200 dark:divide-slate-800 text-xs">
              {pairedDevices.map((d) => (
                <div key={d.id} className="py-2 flex items-center justify-between gap-2">
                  <div>
                    <div className="font-semibold text-slate-800 dark:text-slate-200">
                      {d.label} ({d.device_type})
                    </div>
                    <div className="text-[11px] text-slate-500 dark:text-slate-400 font-mono">
                      {d.id}
                    </div>
                  </div>
                  <button
                    type="button"
                    onClick={() => handleRevokeDevice(d.id)}
                    className="inline-flex items-center gap-1 px-2.5 py-1 text-xs font-medium rounded-lg border border-red-200 dark:border-red-900 text-red-600 dark:text-red-400 hover:bg-red-50 dark:hover:bg-red-950/40"
                  >
                    <Trash2 className="w-3.5 h-3.5" />
                    <span>{t.revokeDeviceBtn}</span>
                  </button>
                </div>
              ))}
            </div>
          )}
        </div>

        {/* Mobile App Install QR (Android & iOS) */}
        <div className="p-4 rounded-xl border border-slate-200 dark:border-slate-800 space-y-3">
          <div className="flex items-center gap-2 font-semibold text-sm">
            <Smartphone className="w-4 h-4 text-teal-600 dark:text-teal-400" />
            <span>{t.qrMobileInstallTitle}</span>
          </div>
          <p className="text-xs text-slate-500 dark:text-slate-400">{t.qrMobileInstallHint}</p>
          <div className="flex flex-col sm:flex-row sm:items-center gap-3">
            {qrMobileInstall && (
              <img
                src={qrMobileInstall}
                alt="Android & iOS Install QR"
                className="w-24 h-24 rounded-lg border border-slate-200 dark:border-slate-700 bg-white p-1 shrink-0"
              />
            )}
            <div className="min-w-0 flex-1 space-y-2">
              <div className="p-2 rounded-lg bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800 font-mono text-xs break-all">
                {mobileInstallUrl}
              </div>
              <div className="flex flex-wrap items-center gap-2">
                <button
                  type="button"
                  onClick={() => copyText(mobileInstallUrl)}
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded-lg border border-slate-300 dark:border-slate-700 hover:bg-slate-100 dark:hover:bg-slate-800"
                >
                  <Copy className="w-3.5 h-3.5" />
                  <span>{t.copyLinkBtn}</span>
                </button>
                <a
                  href="?install=1"
                  target="_blank"
                  rel="noopener noreferrer"
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-semibold rounded-lg bg-teal-600 hover:bg-teal-700 text-white"
                >
                  <ExternalLink className="w-3.5 h-3.5" />
                  <span>{t.openInstallPageBtn}</span>
                </a>
              </div>
            </div>
          </div>
        </div>

        {/* Mobile Live Queue Tracker + No-Wi-Fi Relay Setup */}
        <div className="p-4 rounded-xl bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800 space-y-4">
          <div className="flex flex-col sm:flex-row sm:items-start justify-between gap-3">
            <div className="flex items-start gap-2.5 min-w-0">
              <Smartphone className="w-4 h-4 text-teal-600 dark:text-teal-400 mt-0.5 shrink-0" />
              <div className="min-w-0">
                <div className="text-sm font-semibold">{t.devicesMobileTitle}</div>
                <div className="text-xs text-slate-500 dark:text-slate-400">{t.devicesMobileHint}</div>
                <div className="mt-1 font-mono text-xs text-slate-600 dark:text-slate-300 break-all">
                  {mobileSampleUrl}
                </div>
                {sampleIsMobileData && (
                  <div className="mt-1 text-[11px] font-medium text-emerald-700 dark:text-emerald-400">
                    {t.mobileDataReadyBadge}
                  </div>
                )}
              </div>
            </div>
            <button
              type="button"
              onClick={onClose}
              className="px-4 py-2 text-sm font-medium rounded-lg bg-white dark:bg-slate-900 border border-slate-300 dark:border-slate-700 hover:bg-slate-100 dark:hover:bg-slate-800 shrink-0 self-end sm:self-start"
            >
              {t.close}
            </button>
          </div>

          {typeof api?.setRelayPrefs === 'function' && (
            <form onSubmit={handleSaveAndTestRelay} className="pt-3 border-t border-slate-200 dark:border-slate-800 space-y-2.5">
              <div className="flex items-center gap-2 text-xs font-semibold text-slate-800 dark:text-slate-200">
                <Globe className="w-3.5 h-3.5 text-teal-600 dark:text-teal-400 shrink-0" />
                <span>{t.patientRelaySectionTitle}</span>
              </div>
              <p className="text-xs text-slate-500 dark:text-slate-400">{t.patientRelaySectionHint}</p>

              <label className="flex items-center gap-2 text-xs text-slate-700 dark:text-slate-300 cursor-pointer">
                <input
                  type="checkbox"
                  checked={relayEnabled}
                  onChange={(e) => setRelayEnabled(e.target.checked)}
                  className="rounded border-slate-300 text-teal-600 focus:ring-teal-500"
                />
                <span>{t.patientRelayEnableToggle}</span>
              </label>

              <div className="flex flex-col sm:flex-row gap-2">
                <input
                  type="url"
                  aria-label={t.patientRelayUrlLabel}
                  value={relayUrlInput}
                  onChange={(e) => setRelayUrlInput(e.target.value)}
                  placeholder={t.patientRelayUrlPlaceholder}
                  className="flex-1 px-3 py-2 text-xs font-mono rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 focus:outline-none focus:ring-2 focus:ring-teal-500"
                />
                <button
                  type="submit"
                  disabled={savingRelay}
                  className="px-3.5 py-2 text-xs font-semibold rounded-lg bg-teal-600 hover:bg-teal-700 text-white whitespace-nowrap disabled:opacity-60"
                >
                  {t.patientRelaySaveTestBtn}
                </button>
              </div>

              {(relayPrefs.mirrorId || relayPrefs.lastPushAt > 0) && (
                <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-[11px] text-slate-500 dark:text-slate-400 tabular-nums">
                  {relayPrefs.mirrorId && (
                    <span>
                      {t.patientRelayMirrorIdLabel}: <span className="font-mono">{relayPrefs.mirrorId}</span>
                    </span>
                  )}
                  {relayPrefs.lastPushAt > 0 && (
                    <span>
                      {t.patientRelayLastSyncedLabel}: {new Date(relayPrefs.lastPushAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' })}
                    </span>
                  )}
                </div>
              )}

              <div className="flex items-center gap-1.5 text-[11px] text-emerald-700 dark:text-emerald-400">
                <ShieldCheck className="w-3.5 h-3.5 shrink-0" />
                <span>{t.patientRelayPrivacyNote}</span>
              </div>
            </form>
          )}
        </div>
      </div>
    </div>
  );
}

export function resolveShareOrigin(netInfo) {
  const lan = netInfo?.lanUrls?.[0];
  if (typeof window === 'undefined') {
    return lan || 'http://localhost:3000';
  }
  const origin = window.location.origin;
  const isLocalHost = origin.includes('localhost') || origin.includes('127.0.0.1') || !origin.startsWith('http');
  if (isLocalHost && lan) {
    return lan;
  }
  if (origin.startsWith('http')) {
    return origin;
  }
  return lan || 'http://localhost:3000';
}
