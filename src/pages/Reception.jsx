import React, { useEffect, useRef, useState } from 'react';
import QRCode from 'qrcode';
import {
  UserPlus,
  PhoneCall,
  ArrowRight,
  SkipForward,
  CheckCircle2,
  QrCode,
  AlertTriangle,
  RotateCcw,
  Clock,
  History,
  X,
  ExternalLink,
} from 'lucide-react';
import { translations } from '../i18n/translations';
import { validateIndianMobile } from '../utils/clinicLogic';
import { resolveShareOrigin } from '../components/ConnectedDevicesModal';
import PatientMedicalHistory from '../components/PatientMedicalHistory';

export default function Reception({ lang, config, api, queueState, onQueueChange, showToast }) {
  const t = translations[lang] || translations.en;

  const [mobile, setMobile] = useState('');
  const [fullName, setFullName] = useState('');
  const [age, setAge] = useState('');
  const [gender, setGender] = useState('Male');
  const [complaint, setComplaint] = useState('');
  const [allergies, setAllergies] = useState('');
  const [returningInfo, setReturningInfo] = useState(null);
  const [submitting, setSubmitting] = useState(false);

  const [qrModalToken, setQrModalToken] = useState(null);
  const [qrDataUrl, setQrDataUrl] = useState('');
  const [historyModalPatient, setHistoryModalPatient] = useState(null);

  const nowServing = queueState?.nowServing || null;
  const waitingList = queueState?.waitingList || [];
  const skippedList = (queueState?.entries || []).filter((e) => e.status === 'SKIPPED');
  const avgMins = Number(queueState?.avgConsultMins || config?.avg_consult_mins || 10);

  // Auto-lookup returning patient when 10 digits typed
  useEffect(() => {
    const clean = mobile.trim();
    if (clean.length === 10) {
      let active = true;
      api.lookupPatientByMobile(clean).then((res) => {
        if (!active) return;
        if (res?.patient) {
          setReturningInfo(res);
          setFullName(res.patient.full_name || '');
          setAge(res.patient.age ? String(res.patient.age) : '');
          setGender(res.patient.gender || 'Male');
          setAllergies(res.patient.allergies || '');
        } else {
          setReturningInfo(null);
        }
      });
      return () => {
        active = false;
      };
    } else {
      setReturningInfo(null);
    }
  }, [mobile, api]);

  const callNextRef = useRef(null);

  const handleIssueToken = async (e) => {
    e.preventDefault();
    if (!validateIndianMobile(mobile)) {
      showToast(t.mobileInvalidError, 'error');
      return;
    }
    if (!fullName.trim()) {
      showToast(t.nameRequiredError, 'error');
      return;
    }
    setSubmitting(true);
    try {
      const res = await api.registerToken({
        mobile: mobile.trim(),
        full_name: fullName.trim(),
        age: Number(age) || 0,
        gender,
        complaint: complaint.trim(),
        allergies: allergies.trim(),
      });
      if (!res || res.error || res.ok === false || !res.token) {
        showToast(res?.error === 'INVALID_MOBILE' ? t.mobileInvalidError : t.genericSaveError, 'error');
        return;
      }
      if (res.queueState && !res.queueState.error) {
        onQueueChange(res.queueState);
      }
      showToast(`${t.tokenIssuedToast}: #${res.token.token_number}`, 'success');
      setMobile('');
      setFullName('');
      setAge('');
      setGender('Male');
      setComplaint('');
      setAllergies('');
      setReturningInfo(null);
    } catch {
      showToast(t.genericSaveError, 'error');
    } finally {
      setSubmitting(false);
    }
  };

  const handleCallNext = async () => {
    if (!nowServing && waitingList.length === 0) {
      showToast(t.noWaitingPatientToast, 'info');
      return;
    }
    const updated = await api.callNextPatient();
    if (!updated || updated.error || updated.ok === false) {
      showToast(t.genericSaveError, 'error');
      return;
    }
    onQueueChange(updated);
    showToast(t.queueCalledToast, 'success');
  };

  callNextRef.current = handleCallNext;

  // F2 shortcut to call next patient & Escape to close modals
  useEffect(() => {
    const onKeyDown = (e) => {
      if (e.key === 'F2') {
        e.preventDefault();
        callNextRef.current?.();
      } else if (e.key === 'Escape') {
        setQrModalToken(null);
        setHistoryModalPatient(null);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, []);

  const handleSkip = async (queueId) => {
    const updated = await api.skipToken(queueId);
    if (!updated || updated.error || updated.ok === false) {
      showToast(t.genericSaveError, 'error');
      return;
    }
    onQueueChange(updated);
    showToast(t.queueSkippedToast, 'info');
  };

  const handleComplete = async (queueId) => {
    const updated = await api.completeToken(queueId);
    if (!updated || updated.error || updated.ok === false) {
      showToast(t.genericSaveError, 'error');
      return;
    }
    onQueueChange(updated);
  };

  const handleRequeue = async (queueId) => {
    const updated = await api.requeueToken(queueId);
    if (!updated || updated.error || updated.ok === false) {
      showToast(t.genericSaveError, 'error');
      return;
    }
    onQueueChange(updated);
  };

  const openQrModal = async (tokenNum) => {
    let netInfo = null;
    try {
      netInfo = await api.getNetworkInfo?.();
    } catch {
      // ignore
    }
    const origin = resolveShareOrigin(netInfo);
    const liveUrl = `${origin}/?token=${tokenNum}`;
    try {
      const url = await QRCode.toDataURL(liveUrl, { width: 220, margin: 2 });
      setQrDataUrl(url);
      setQrModalToken({ tokenNumber: tokenNum, liveUrl });
    } catch {
      setQrDataUrl('');
      setQrModalToken({ tokenNumber: tokenNum, liveUrl });
    }
  };

  return (
    <div className="space-y-6">
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
        <div>
          <h1 className="text-xl font-bold tracking-tight">{t.receptionTitle}</h1>
          <p className="text-sm text-slate-500 dark:text-slate-400">{t.receptionSubtitle}</p>
        </div>

        <div className="flex items-center gap-4 text-sm">
          <div className="px-3.5 py-2 rounded-lg bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 tabular-nums">
            <span className="text-slate-500 dark:text-slate-400 mr-1.5">{t.waitingCountLabel}:</span>
            <span className="font-bold text-teal-600 dark:text-teal-400">{waitingList.length}</span>
          </div>
          <div className="px-3.5 py-2 rounded-lg bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 tabular-nums">
            <span className="text-slate-500 dark:text-slate-400 mr-1.5">{t.completedTodayLabel}:</span>
            <span className="font-bold">{queueState?.completedCount ?? 0}</span>
          </div>
        </div>
      </div>

      <div className="grid grid-cols-1 lg:grid-cols-12 gap-6 items-start">
        {/* Left: Fast Registration Form */}
        <form
          onSubmit={handleIssueToken}
          className="lg:col-span-5 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-5 space-y-4"
        >
          <div className="flex items-center justify-between border-b border-slate-200 dark:border-slate-800 pb-3">
            <div className="flex items-center gap-2">
              <UserPlus className="w-4 h-4 text-teal-600 dark:text-teal-400" />
              <h2 className="font-semibold text-base">{t.issueTokenBtn}</h2>
            </div>
            <span className="text-xs text-slate-500 dark:text-slate-400 tabular-nums">
              {t.estWaitLabel}: ~{(waitingList.length + (nowServing ? 1 : 0)) * avgMins} {t.minsUnit}
            </span>
          </div>

          <div>
            <label htmlFor="rec-mobile" className="block text-sm font-medium mb-1">
              {t.mobileLabel}
            </label>
            <div className="relative">
              <PhoneCall className="w-4 h-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2" />
              <input
                id="rec-mobile"
                type="tel"
                inputMode="numeric"
                maxLength={10}
                value={mobile}
                onChange={(e) => setMobile(e.target.value.replace(/\D/g, '').slice(0, 10))}
                placeholder={t.mobilePlaceholder}
                className="w-full pl-9 pr-3 py-2 text-sm font-mono tabular-nums rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 focus:outline-none focus:ring-2 focus:ring-teal-500"
              />
            </div>
            {returningInfo && (
              <div className="mt-2 px-3 py-1.5 rounded-lg bg-teal-50 dark:bg-teal-950/50 border border-teal-200 dark:border-teal-900 text-xs text-teal-800 dark:text-teal-300 flex items-center justify-between gap-2">
                <span>{t.returningPatientFound}</span>
                <div className="flex items-center gap-3 shrink-0">
                  <span className="font-semibold tabular-nums">
                    {t.totalVisitsLabel}: {returningInfo.totalVisits}
                  </span>
                  <button
                    type="button"
                    onClick={() => setHistoryModalPatient(returningInfo.patient)}
                    className="inline-flex items-center gap-1 font-semibold underline hover:no-underline"
                  >
                    <History className="w-3.5 h-3.5" />
                    <span>{t.viewHistoryBtn}</span>
                  </button>
                </div>
              </div>
            )}
          </div>

          <div>
            <label htmlFor="rec-name" className="block text-sm font-medium mb-1">
              {t.fullNameLabel}
            </label>
            <input
              id="rec-name"
              type="text"
              value={fullName}
              onChange={(e) => setFullName(e.target.value)}
              placeholder={t.fullNamePlaceholder}
              className="w-full px-3 py-2 text-sm rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 focus:outline-none focus:ring-2 focus:ring-teal-500"
            />
          </div>

          <div className="grid grid-cols-2 gap-3">
            <div>
              <label htmlFor="rec-age" className="block text-sm font-medium mb-1">
                {t.ageLabel}
              </label>
              <input
                id="rec-age"
                type="number"
                min="0"
                max="120"
                value={age}
                onChange={(e) => setAge(e.target.value)}
                className="w-full px-3 py-2 text-sm tabular-nums rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 focus:outline-none focus:ring-2 focus:ring-teal-500"
              />
            </div>

            <div>
              <label htmlFor="rec-gender" className="block text-sm font-medium mb-1">
                {t.genderLabel}
              </label>
              <select
                id="rec-gender"
                value={gender}
                onChange={(e) => setGender(e.target.value)}
                className="w-full px-3 py-2 text-sm rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 focus:outline-none focus:ring-2 focus:ring-teal-500"
              >
                <option value="Male">{t.genderMale}</option>
                <option value="Female">{t.genderFemale}</option>
                <option value="Other">{t.genderOther}</option>
              </select>
            </div>
          </div>

          <div>
            <label htmlFor="rec-complaint" className="block text-sm font-medium mb-1">
              {t.complaintLabel}
            </label>
            <input
              id="rec-complaint"
              type="text"
              value={complaint}
              onChange={(e) => setComplaint(e.target.value)}
              placeholder={t.complaintPlaceholder}
              className="w-full px-3 py-2 text-sm rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 focus:outline-none focus:ring-2 focus:ring-teal-500"
            />
          </div>

          <div>
            <label htmlFor="rec-allergies" className="block text-sm font-medium mb-1">
              {t.allergiesLabel}
            </label>
            <input
              id="rec-allergies"
              type="text"
              value={allergies}
              onChange={(e) => setAllergies(e.target.value)}
              placeholder={t.allergiesPlaceholder}
              className="w-full px-3 py-2 text-sm rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 focus:outline-none focus:ring-2 focus:ring-teal-500"
            />
          </div>

          <button
            type="submit"
            disabled={submitting}
            className="w-full py-2.5 px-4 text-sm font-semibold rounded-lg bg-teal-600 hover:bg-teal-700 text-white transition-colors disabled:opacity-60"
          >
            {t.issueTokenBtn}
          </button>
        </form>

        {/* Right: Now Serving & Waiting Queue */}
        <div className="lg:col-span-7 space-y-5">
          <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-5">
            <div className="flex flex-wrap items-center justify-between gap-3 mb-4">
              <h2 className="text-sm font-semibold uppercase tracking-wider text-teal-600 dark:text-teal-400">
                {t.nowServingTitle}
              </h2>
              <button
                type="button"
                onClick={handleCallNext}
                className="inline-flex items-center gap-2 px-4 py-2 text-sm font-semibold rounded-lg bg-teal-600 hover:bg-teal-700 text-white transition-colors whitespace-nowrap"
              >
                <ArrowRight className="w-4 h-4" />
                <span>{t.callNextBtn}</span>
              </button>
            </div>

            {nowServing ? (
              <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4 p-4 rounded-xl bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800">
                <div className="flex items-center gap-4 min-w-0">
                  <div className="w-14 h-14 rounded-xl bg-teal-600 text-white flex items-center justify-center text-2xl font-bold font-mono tabular-nums shrink-0">
                    #{nowServing.token_number}
                  </div>
                  <div className="min-w-0">
                    <div className="font-bold text-lg truncate">{nowServing.full_name}</div>
                    <div className="text-xs text-slate-500 dark:text-slate-400 flex flex-wrap items-center gap-2">
                      <span className="tabular-nums">{nowServing.mobile}</span>
                      <span>·</span>
                      <span>
                        {nowServing.age}y / {nowServing.gender}
                      </span>
                      {nowServing.complaint && (
                        <>
                          <span>·</span>
                          <span>{nowServing.complaint}</span>
                        </>
                      )}
                    </div>
                    {nowServing.allergies && (
                      <div className="mt-1.5 inline-flex items-center gap-1.5 text-xs font-medium text-red-600 dark:text-red-400">
                        <AlertTriangle className="w-3.5 h-3.5" />
                        <span>
                          {t.allergyAlertPrefix}: {nowServing.allergies}
                        </span>
                      </div>
                    )}
                  </div>
                </div>

                <div className="flex items-center gap-2 shrink-0">
                  <button
                    type="button"
                    onClick={() => setHistoryModalPatient(nowServing)}
                    className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded-lg border border-slate-300 dark:border-slate-700 hover:bg-slate-100 dark:hover:bg-slate-800 whitespace-nowrap"
                  >
                    <History className="w-3.5 h-3.5 text-teal-600 dark:text-teal-400" />
                    <span>{t.viewHistoryBtn}</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => handleComplete(nowServing.id)}
                    className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded-lg border border-emerald-300 dark:border-emerald-800 text-emerald-700 dark:text-emerald-300 hover:bg-emerald-50 dark:hover:bg-emerald-950/40 whitespace-nowrap"
                  >
                    <CheckCircle2 className="w-3.5 h-3.5" />
                    <span>{t.completeCurrentBtn}</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => handleSkip(nowServing.id)}
                    className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded-lg border border-slate-300 dark:border-slate-700 hover:bg-slate-100 dark:hover:bg-slate-800 whitespace-nowrap"
                  >
                    <SkipForward className="w-3.5 h-3.5" />
                    <span>{t.skipCurrentBtn}</span>
                  </button>
                </div>
              </div>
            ) : (
              <div className="py-6 text-center text-sm text-slate-500 dark:text-slate-400 bg-slate-50 dark:bg-slate-950 rounded-xl border border-dashed border-slate-200 dark:border-slate-800">
                {t.noActivePatient}
              </div>
            )}
          </div>

          <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-5">
            <div className="flex items-center justify-between mb-4">
              <h2 className="font-semibold text-base">{t.waitingListTitle}</h2>
              <span className="text-xs text-slate-500 dark:text-slate-400 tabular-nums">
                {waitingList.length} {t.waitingCountLabel}
              </span>
            </div>

            {waitingList.length === 0 ? (
              <p className="text-sm text-slate-500 dark:text-slate-400 py-6 text-center">
                {t.emptyQueueText}
              </p>
            ) : (
              <div className="divide-y divide-slate-200 dark:divide-slate-800">
                {waitingList.map((item, idx) => (
                  <div
                    key={item.id}
                    className="py-3 flex flex-col sm:flex-row sm:items-center justify-between gap-3"
                  >
                    <div className="flex items-center gap-3 min-w-0">
                      <span className="w-10 h-10 rounded-lg bg-slate-100 dark:bg-slate-800 font-mono font-bold tabular-nums flex items-center justify-center text-sm shrink-0">
                        #{item.token_number}
                      </span>
                      <div className="min-w-0">
                        <div className="font-medium text-sm truncate">{item.full_name}</div>
                        <div className="text-xs text-slate-500 dark:text-slate-400 flex items-center gap-2">
                          <span className="tabular-nums">{item.mobile}</span>
                          {item.complaint && (
                            <>
                              <span>·</span>
                              <span className="truncate max-w-[200px]">{item.complaint}</span>
                            </>
                          )}
                          <span>·</span>
                          <span className="inline-flex items-center gap-1 tabular-nums">
                            <Clock className="w-3 h-3" />
                            ~{(idx + (nowServing ? 1 : 0)) * avgMins} {t.minsUnit}
                          </span>
                        </div>
                      </div>
                    </div>

                    <div className="flex items-center gap-2 shrink-0">
                      <button
                        type="button"
                        aria-label={`${t.viewHistoryBtn} ${item.full_name}`}
                        onClick={() => setHistoryModalPatient(item)}
                        className="inline-flex items-center gap-1 px-2.5 py-1.5 text-xs font-medium rounded-lg border border-slate-200 dark:border-slate-700 hover:bg-slate-100 dark:hover:bg-slate-800 whitespace-nowrap"
                      >
                        <History className="w-3.5 h-3.5 text-teal-600 dark:text-teal-400" />
                        <span>{t.viewHistoryBtn}</span>
                      </button>
                      <button
                        type="button"
                        onClick={() => openQrModal(item.token_number)}
                        className="inline-flex items-center gap-1 px-2.5 py-1.5 text-xs font-medium rounded-lg border border-slate-200 dark:border-slate-700 hover:bg-slate-100 dark:hover:bg-slate-800 whitespace-nowrap"
                      >
                        <QrCode className="w-3.5 h-3.5 text-teal-600 dark:text-teal-400" />
                        <span>{t.qrStatusBtn}</span>
                      </button>
                      <button
                        type="button"
                        onClick={() => handleSkip(item.id)}
                        className="inline-flex items-center gap-1 px-2.5 py-1.5 text-xs font-medium rounded-lg border border-slate-200 dark:border-slate-700 hover:bg-slate-100 dark:hover:bg-slate-800 text-slate-600 dark:text-slate-300 whitespace-nowrap"
                      >
                        <SkipForward className="w-3.5 h-3.5" />
                        <span>{t.skipCurrentBtn}</span>
                      </button>
                    </div>
                  </div>
                ))}
              </div>
            )}

            {skippedList.length > 0 && (
              <div className="mt-5 pt-4 border-t border-slate-200 dark:border-slate-800">
                <h3 className="text-xs font-semibold uppercase tracking-wider text-slate-500 dark:text-slate-400 mb-2">
                  {t.skipCurrentBtn} ({skippedList.length})
                </h3>
                <div className="flex flex-wrap gap-2">
                  {skippedList.map((s) => (
                    <button
                      key={s.id}
                      type="button"
                      onClick={() => handleRequeue(s.id)}
                      className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-950 hover:bg-slate-100 dark:hover:bg-slate-800"
                    >
                      <RotateCcw className="w-3 h-3" />
                      <span>
                        #{s.token_number} {s.full_name} · {t.requeueBtn}
                      </span>
                    </button>
                  ))}
                </div>
              </div>
            )}
          </div>
        </div>
      </div>

      {/* QR Code Modal */}
      {qrModalToken && (
        <div className="fixed inset-0 z-50 bg-slate-950/60 flex items-center justify-center p-4">
          <div className="max-w-sm w-full bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-2xl p-6 space-y-4">
            <div className="flex items-center justify-between">
              <h3 className="font-bold text-base">
                {t.qrModalTitle} (#{qrModalToken.tokenNumber})
              </h3>
              <button
                type="button"
                aria-label={t.close}
                onClick={() => setQrModalToken(null)}
                className="p-1.5 rounded-lg hover:bg-slate-100 dark:hover:bg-slate-800"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
            <p className="text-xs text-slate-500 dark:text-slate-400">{t.qrModalDesc}</p>
            <p className="text-[11px] font-medium text-teal-700 dark:text-teal-400 bg-teal-50 dark:bg-teal-950/40 border border-teal-200 dark:border-teal-900 rounded-lg px-3 py-2">
              {t.qrMobileInstallCardTitle}: {t.installAndroidTab} &amp; {t.installIosTab}
            </p>
            {qrDataUrl && (
              <div className="flex justify-center bg-white p-3 rounded-xl border border-slate-200">
                <img src={qrDataUrl} alt={`Token ${qrModalToken.tokenNumber} QR`} className="w-48 h-48" />
              </div>
            )}
            <div className="flex items-center justify-between gap-2 pt-2">
              <a
                href={`?token=${qrModalToken.tokenNumber}`}
                target="_blank"
                rel="noopener noreferrer"
                className="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-semibold rounded-lg bg-teal-600 hover:bg-teal-700 text-white whitespace-nowrap"
              >
                <ExternalLink className="w-3.5 h-3.5" />
                <span>{t.openLiveLinkBtn}</span>
              </a>
              <button
                type="button"
                onClick={() => setQrModalToken(null)}
                className="px-3 py-2 text-xs font-medium rounded-lg border border-slate-300 dark:border-slate-700 hover:bg-slate-100 dark:hover:bg-slate-800"
              >
                {t.close}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Patient Medical History Modal */}
      {historyModalPatient && (
        <div className="fixed inset-0 z-50 bg-slate-950/60 flex items-center justify-center p-4">
          <div className="max-w-lg w-full bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-2xl p-5 space-y-4">
            <div className="flex items-center justify-between">
              <h3 className="font-bold text-base">{t.medicalHistoryTitle}</h3>
              <button
                type="button"
                aria-label={t.close}
                onClick={() => setHistoryModalPatient(null)}
                className="p-1.5 rounded-lg hover:bg-slate-100 dark:hover:bg-slate-800"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
            <PatientMedicalHistory
              lang={lang}
              api={api}
              selectedPatient={historyModalPatient}
              allowPatientSwitch={false}
              maxHeightClass="max-h-[55vh]"
            />
          </div>
        </div>
      )}
    </div>
  );
}
