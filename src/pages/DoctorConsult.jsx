import React, { useEffect, useMemo, useState } from 'react';
import {
  Stethoscope,
  Plus,
  Trash2,
  Printer,
  FileDown,
  MessageCircle,
  AlertTriangle,
  CheckCircle2,
  History,
  X,
} from 'lucide-react';
import { translations } from '../i18n/translations';
import {
  estimateDosageQuantity,
  formatPrescriptionWhatsAppText,
  getTodayIsoDate,
} from '../utils/clinicLogic';

export default function DoctorConsult({ lang, config, api, queueState, onQueueChange, showToast }) {
  const t = translations[lang] || translations.en;

  const [selectedTokenId, setSelectedTokenId] = useState(null);
  const [pastVisits, setPastVisits] = useState([]);
  const [medicinesInventory, setMedicinesInventory] = useState([]);

  const [vitals, setVitals] = useState({ bp: '', pulse: '', temp: '', weight: '', spo2: '' });
  const [diagnosis, setDiagnosis] = useState('');
  const [advice, setAdvice] = useState('');
  const [followupDays, setFollowupDays] = useState(0);

  const [medSearch, setMedSearch] = useState('');
  const [dosage, setDosage] = useState('1-0-1');
  const [timing, setTiming] = useState('after_food');
  const [durationDays, setDurationDays] = useState(5);
  const [rxMedicines, setRxMedicines] = useState([]);

  const [showRxPreview, setShowRxPreview] = useState(false);
  const [previewSnapshot, setPreviewSnapshot] = useState(null);
  const [saving, setSaving] = useState(false);

  const selectableQueue = useMemo(() => {
    const entries = queueState?.entries || [];
    return entries.filter((e) => e.status === 'SERVING' || e.status === 'WAITING');
  }, [queueState]);

  const activePatient = useMemo(() => {
    if (!selectableQueue.length) return null;
    if (selectedTokenId) {
      const match = selectableQueue.find((e) => e.id === selectedTokenId);
      if (match) return match;
    }
    return selectableQueue.find((e) => e.status === 'SERVING') || selectableQueue[0];
  }, [selectableQueue, selectedTokenId]);

  useEffect(() => {
    api.getMedicines().then((list) => setMedicinesInventory(Array.isArray(list) ? list : []));
  }, [api]);

  useEffect(() => {
    if (!activePatient?.patient_id) {
      setPastVisits([]);
      return;
    }
    api
      .getPatientPastVisits(activePatient.patient_id)
      .then((rows) => setPastVisits(Array.isArray(rows) ? rows : []));
  }, [activePatient?.patient_id, api]);

  const filteredSuggestions = useMemo(() => {
    const q = medSearch.trim().toLowerCase();
    if (!q) return medicinesInventory.slice(0, 6);
    return medicinesInventory.filter((m) => m.name.toLowerCase().includes(q)).slice(0, 8);
  }, [medSearch, medicinesInventory]);

  const handleSelectPatient = async (entry) => {
    setSelectedTokenId(entry.id);
    if (entry.status === 'WAITING') {
      const updated = await api.selectServingToken(entry.id);
      onQueueChange(updated);
    }
  };

  const handleAddMedicine = (overrideName) => {
    const name = (overrideName ?? medSearch).trim();
    if (!name) return;
    const days = Math.max(1, Number(durationDays) || 1);
    const qty = estimateDosageQuantity(dosage, days);
    setRxMedicines((prev) => [
      ...prev,
      {
        medicine_name: name,
        dosage: dosage.trim() || '1-0-1',
        timing,
        duration_days: days,
        qty,
      },
    ]);
    setMedSearch('');
  };

  const handleSaveConsultation = async (openPrintAfter = false) => {
    if (!activePatient) return;
    if (!diagnosis.trim() && rxMedicines.length === 0) {
      showToast(t.rxNoMedicineError, 'error');
      return;
    }
    setSaving(true);
    const snapshot = {
      patient: { ...activePatient },
      vitals: { ...vitals },
      diagnosis: diagnosis.trim(),
      rxMedicines: [...rxMedicines],
      advice: advice.trim(),
      followupDays: Number(followupDays) || 0,
    };
    try {
      const res = await api.saveConsultation({
        queue_id: activePatient.id,
        patient_id: activePatient.patient_id,
        ...vitals,
        diagnosis: diagnosis.trim(),
        medicines: rxMedicines,
        advice: advice.trim(),
        followup_days: Number(followupDays) || 0,
      });
      if (res?.queueState) {
        onQueueChange(res.queueState);
      }
      showToast(t.rxSavedToast, 'success');
      setVitals({ bp: '', pulse: '', temp: '', weight: '', spo2: '' });
      setDiagnosis('');
      setAdvice('');
      setFollowupDays(0);
      setRxMedicines([]);
      setSelectedTokenId(null);
      if (openPrintAfter) {
        setPreviewSnapshot(snapshot);
        setShowRxPreview(true);
      }
    } finally {
      setSaving(false);
    }
  };

  const clinicTitle =
    lang === 'mr' ? config?.clinic_name_mr || config?.clinic_name_en : config?.clinic_name_en;
  const doctorTitle =
    lang === 'mr' ? config?.doctor_name_mr || config?.doctor_name_en : config?.doctor_name_en;

  const timingLabel = (key) => {
    if (key === 'before_food') return t.timingBeforeFood;
    if (key === 'with_food') return t.timingWithFood;
    if (key === 'at_night') return t.timingAtNight;
    return t.timingAfterFood;
  };

  const handleShareWhatsApp = () => {
    if (!activePatient) return;
    const text = formatPrescriptionWhatsAppText({
      lang,
      clinicName: clinicTitle || t.appName,
      doctorName: doctorTitle || '',
      patientName: activePatient.full_name,
      visitDate: getTodayIsoDate(),
      diagnosis,
      medicines: rxMedicines,
      advice,
      followupDays: Number(followupDays) || 0,
    });
    const url = `https://wa.me/91${activePatient.mobile}?text=${encodeURIComponent(text)}`;
    window.open(url, '_blank', 'noopener,noreferrer');
  };

  return (
    <div className="space-y-6">
      <div>
        <h1 className="text-xl font-bold tracking-tight">{t.consultTitle}</h1>
        <p className="text-sm text-slate-500 dark:text-slate-400">{t.consultSubtitle}</p>
      </div>

      <div className="grid grid-cols-1 lg:grid-cols-12 gap-6 items-start">
        {/* Left column: Queue & Past Visits */}
        <div className="lg:col-span-4 space-y-5">
          <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-4">
            <h2 className="font-semibold text-sm mb-3">{t.selectPatientTitle}</h2>
            {selectableQueue.length === 0 ? (
              <p className="text-sm text-slate-500 dark:text-slate-400 py-4 text-center">
                {t.emptyQueueText}
              </p>
            ) : (
              <div className="space-y-2">
                {selectableQueue.map((entry) => {
                  const isSelected = activePatient?.id === entry.id;
                  return (
                    <button
                      key={entry.id}
                      type="button"
                      onClick={() => handleSelectPatient(entry)}
                      className={`w-full text-left px-3 py-2.5 rounded-lg border transition-colors flex items-center justify-between gap-2 ${
                        isSelected
                          ? 'bg-teal-50 dark:bg-teal-950/50 border-teal-500 text-teal-950 dark:text-teal-100'
                          : 'bg-slate-50 dark:bg-slate-950 border-slate-200 dark:border-slate-800 hover:bg-slate-100 dark:hover:bg-slate-800'
                      }`}
                    >
                      <div className="min-w-0">
                        <div className="font-semibold text-sm truncate">
                          #{entry.token_number} · {entry.full_name}
                        </div>
                        <div className="text-xs text-slate-500 dark:text-slate-400 truncate">
                          {entry.age}y / {entry.gender} {entry.complaint ? `· ${entry.complaint}` : ''}
                        </div>
                      </div>
                      <span className="text-xs font-medium shrink-0 text-teal-700 dark:text-teal-400">
                        {entry.status === 'SERVING' ? t.nowServingTitle : t.waitingCountLabel}
                      </span>
                    </button>
                  );
                })}
              </div>
            )}
          </div>

          <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-4">
            <div className="flex items-center gap-2 mb-3">
              <History className="w-4 h-4 text-teal-600 dark:text-teal-400" />
              <h2 className="font-semibold text-sm">{t.pastVisitsTitle}</h2>
            </div>
            {pastVisits.length === 0 ? (
              <p className="text-xs text-slate-500 dark:text-slate-400">{t.noPastVisits}</p>
            ) : (
              <div className="space-y-3 max-h-80 overflow-y-auto pr-1">
                {pastVisits.map((v) => {
                  let meds = [];
                  try {
                    meds = JSON.parse(v.medicines_json || '[]');
                  } catch {
                    meds = [];
                  }
                  return (
                    <div
                      key={v.id}
                      className="p-3 rounded-lg bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800 text-xs space-y-1"
                    >
                      <div className="flex items-center justify-between font-semibold">
                        <span>{v.diagnosis || '-'}</span>
                        <span className="font-mono tabular-nums text-slate-500">{v.visit_date}</span>
                      </div>
                      {meds.length > 0 && (
                        <div className="text-slate-600 dark:text-slate-400">
                          {meds.map((m) => `${m.medicine_name} (${m.dosage})`).join(', ')}
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        </div>

        {/* Right column: Consultation Editor */}
        <div className="lg:col-span-8 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-5 space-y-6">
          {!activePatient ? (
            <div className="py-16 text-center text-slate-500 dark:text-slate-400 text-sm">
              <Stethoscope className="w-8 h-8 mx-auto mb-3 text-slate-400" />
              <p>{t.selectPatientPrompt}</p>
            </div>
          ) : (
            <>
              <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 border-b border-slate-200 dark:border-slate-800 pb-4">
                <div>
                  <div className="flex items-center gap-2">
                    <span className="font-mono font-bold text-teal-600 dark:text-teal-400 text-lg tabular-nums">
                      #{activePatient.token_number}
                    </span>
                    <h2 className="text-lg font-bold">{activePatient.full_name}</h2>
                  </div>
                  <p className="text-xs text-slate-500 dark:text-slate-400">
                    {activePatient.age}y · {activePatient.gender} · {activePatient.mobile}
                    {activePatient.complaint ? ` · ${activePatient.complaint}` : ''}
                  </p>
                </div>

                {activePatient.allergies && (
                  <div className="inline-flex items-center gap-2 px-3 py-1.5 rounded-lg bg-red-50 dark:bg-red-950/50 border border-red-200 dark:border-red-900 text-xs font-semibold text-red-700 dark:text-red-300">
                    <AlertTriangle className="w-4 h-4 shrink-0" />
                    <span>
                      {t.allergyAlertPrefix}: {activePatient.allergies}
                    </span>
                  </div>
                )}
              </div>

              {/* Vitals */}
              <div>
                <h3 className="text-sm font-semibold mb-3">{t.vitalsSection}</h3>
                <div className="grid grid-cols-2 sm:grid-cols-5 gap-3">
                  <div>
                    <label className="block text-xs text-slate-500 dark:text-slate-400 mb-1" htmlFor="v-bp">
                      {t.bpLabel}
                    </label>
                    <input
                      id="v-bp"
                      type="text"
                      placeholder="120/80"
                      value={vitals.bp}
                      onChange={(e) => setVitals({ ...vitals, bp: e.target.value })}
                      className="w-full px-2.5 py-1.5 text-sm font-mono tabular-nums rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950"
                    />
                  </div>
                  <div>
                    <label className="block text-xs text-slate-500 dark:text-slate-400 mb-1" htmlFor="v-pulse">
                      {t.pulseLabel}
                    </label>
                    <input
                      id="v-pulse"
                      type="text"
                      placeholder="78"
                      value={vitals.pulse}
                      onChange={(e) => setVitals({ ...vitals, pulse: e.target.value })}
                      className="w-full px-2.5 py-1.5 text-sm font-mono tabular-nums rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950"
                    />
                  </div>
                  <div>
                    <label className="block text-xs text-slate-500 dark:text-slate-400 mb-1" htmlFor="v-temp">
                      {t.tempLabel}
                    </label>
                    <input
                      id="v-temp"
                      type="text"
                      placeholder="98.6"
                      value={vitals.temp}
                      onChange={(e) => setVitals({ ...vitals, temp: e.target.value })}
                      className="w-full px-2.5 py-1.5 text-sm font-mono tabular-nums rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950"
                    />
                  </div>
                  <div>
                    <label className="block text-xs text-slate-500 dark:text-slate-400 mb-1" htmlFor="v-weight">
                      {t.weightLabel}
                    </label>
                    <input
                      id="v-weight"
                      type="text"
                      placeholder="65"
                      value={vitals.weight}
                      onChange={(e) => setVitals({ ...vitals, weight: e.target.value })}
                      className="w-full px-2.5 py-1.5 text-sm font-mono tabular-nums rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950"
                    />
                  </div>
                  <div>
                    <label className="block text-xs text-slate-500 dark:text-slate-400 mb-1" htmlFor="v-spo2">
                      {t.spo2Label}
                    </label>
                    <input
                      id="v-spo2"
                      type="text"
                      placeholder="98"
                      value={vitals.spo2}
                      onChange={(e) => setVitals({ ...vitals, spo2: e.target.value })}
                      className="w-full px-2.5 py-1.5 text-sm font-mono tabular-nums rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950"
                    />
                  </div>
                </div>
              </div>

              {/* Diagnosis */}
              <div>
                <label className="block text-sm font-semibold mb-1.5" htmlFor="rx-diagnosis">
                  {t.diagnosisLabel}
                </label>
                <input
                  id="rx-diagnosis"
                  type="text"
                  value={diagnosis}
                  onChange={(e) => setDiagnosis(e.target.value)}
                  placeholder={t.diagnosisPlaceholder}
                  className="w-full px-3 py-2 text-sm rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 focus:outline-none focus:ring-2 focus:ring-teal-500"
                />
              </div>

              {/* Prescription Builder */}
              <div className="space-y-3 pt-2 border-t border-slate-200 dark:border-slate-800">
                <h3 className="text-sm font-semibold">{t.rxBuilderTitle}</h3>

                <div className="grid grid-cols-1 md:grid-cols-12 gap-2">
                  <div className="md:col-span-5">
                    <input
                      type="text"
                      list="rx-med-suggestions"
                      value={medSearch}
                      onChange={(e) => setMedSearch(e.target.value)}
                      placeholder={t.searchMedicinePlaceholder}
                      className="w-full px-3 py-2 text-sm rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950"
                    />
                    <datalist id="rx-med-suggestions">
                      {filteredSuggestions.map((m) => (
                        <option key={m.id} value={m.name} />
                      ))}
                    </datalist>
                  </div>
                  <div className="md:col-span-2">
                    <input
                      type="text"
                      aria-label={t.dosageLabel}
                      value={dosage}
                      onChange={(e) => setDosage(e.target.value)}
                      placeholder="1-0-1"
                      className="w-full px-2.5 py-2 text-sm font-mono tabular-nums rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950"
                    />
                  </div>
                  <div className="md:col-span-2">
                    <select
                      aria-label={t.timingLabel}
                      value={timing}
                      onChange={(e) => setTiming(e.target.value)}
                      className="w-full px-2 py-2 text-sm rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950"
                    >
                      <option value="after_food">{t.timingAfterFood}</option>
                      <option value="before_food">{t.timingBeforeFood}</option>
                      <option value="with_food">{t.timingWithFood}</option>
                      <option value="at_night">{t.timingAtNight}</option>
                    </select>
                  </div>
                  <div className="md:col-span-1">
                    <input
                      type="number"
                      min="1"
                      aria-label={t.durationLabel}
                      value={durationDays}
                      onChange={(e) => setDurationDays(Number(e.target.value))}
                      className="w-full px-2 py-2 text-sm font-mono tabular-nums rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950"
                    />
                  </div>
                  <div className="md:col-span-2">
                    <button
                      type="button"
                      onClick={() => handleAddMedicine()}
                      className="w-full inline-flex items-center justify-center gap-1.5 px-3 py-2 text-sm font-semibold rounded-lg bg-slate-900 dark:bg-slate-100 text-white dark:text-slate-900 hover:opacity-90 whitespace-nowrap"
                    >
                      <Plus className="w-4 h-4" />
                      <span>{t.add}</span>
                    </button>
                  </div>
                </div>

                {/* Quick medicine chips from stock */}
                <div className="flex flex-wrap gap-1.5">
                  {filteredSuggestions.slice(0, 6).map((m) => (
                    <button
                      key={m.id}
                      type="button"
                      onClick={() => handleAddMedicine(m.name)}
                      className="px-2.5 py-1 text-xs rounded-md border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-950 hover:border-teal-500 text-slate-700 dark:text-slate-300"
                    >
                      + {m.name}
                    </button>
                  ))}
                </div>

                {rxMedicines.length > 0 && (
                  <div className="border border-slate-200 dark:border-slate-800 rounded-lg overflow-hidden">
                    <table className="w-full text-sm text-left">
                      <thead className="bg-slate-50 dark:bg-slate-950 text-xs text-slate-500 dark:text-slate-400">
                        <tr>
                          <th className="px-3 py-2">{t.medNameLabel}</th>
                          <th className="px-3 py-2">{t.dosageLabel}</th>
                          <th className="px-3 py-2">{t.timingLabel}</th>
                          <th className="px-3 py-2 text-right">{t.durationLabel}</th>
                          <th className="px-3 py-2 text-right">{t.actions}</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-slate-200 dark:divide-slate-800">
                        {rxMedicines.map((item, idx) => (
                          <tr key={`${item.medicine_name}-${idx}`}>
                            <td className="px-3 py-2 font-medium">{item.medicine_name}</td>
                            <td className="px-3 py-2 font-mono tabular-nums">{item.dosage}</td>
                            <td className="px-3 py-2">{timingLabel(item.timing)}</td>
                            <td className="px-3 py-2 text-right tabular-nums">
                              {item.duration_days} d
                            </td>
                            <td className="px-3 py-2 text-right">
                              <button
                                type="button"
                                aria-label={`${t.delete} ${item.medicine_name}`}
                                onClick={() =>
                                  setRxMedicines((prev) => prev.filter((_, i) => i !== idx))
                                }
                                className="p-1 text-red-600 dark:text-red-400 hover:bg-red-50 dark:hover:bg-red-950/40 rounded"
                              >
                                <Trash2 className="w-3.5 h-3.5" />
                              </button>
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                )}
              </div>

              {/* Advice & Follow-up */}
              <div className="grid grid-cols-1 md:grid-cols-12 gap-4">
                <div className="md:col-span-9">
                  <label className="block text-sm font-medium mb-1" htmlFor="rx-advice">
                    {t.adviceLabel}
                  </label>
                  <input
                    id="rx-advice"
                    type="text"
                    value={advice}
                    onChange={(e) => setAdvice(e.target.value)}
                    placeholder={t.advicePlaceholder}
                    className="w-full px-3 py-2 text-sm rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950"
                  />
                </div>
                <div className="md:col-span-3">
                  <label className="block text-sm font-medium mb-1" htmlFor="rx-followup">
                    {t.followupDaysLabel}
                  </label>
                  <input
                    id="rx-followup"
                    type="number"
                    min="0"
                    value={followupDays}
                    onChange={(e) => setFollowupDays(Number(e.target.value))}
                    className="w-full px-3 py-2 text-sm font-mono tabular-nums rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950"
                  />
                </div>
              </div>

              {/* Action Buttons */}
              <div className="pt-4 border-t border-slate-200 dark:border-slate-800 flex flex-wrap items-center justify-between gap-3">
                <div className="flex flex-wrap items-center gap-2">
                  <button
                    type="button"
                    onClick={() => {
                      setPreviewSnapshot({
                        patient: { ...activePatient },
                        vitals: { ...vitals },
                        diagnosis,
                        rxMedicines: [...rxMedicines],
                        advice,
                        followupDays: Number(followupDays) || 0,
                      });
                      setShowRxPreview(true);
                    }}
                    className="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-medium rounded-lg border border-slate-300 dark:border-slate-700 hover:bg-slate-100 dark:hover:bg-slate-800 whitespace-nowrap"
                  >
                    <Printer className="w-3.5 h-3.5" />
                    <span>{t.rxPreviewTitle}</span>
                  </button>
                  <button
                    type="button"
                    onClick={handleShareWhatsApp}
                    className="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-medium rounded-lg border border-emerald-300 dark:border-emerald-800 text-emerald-700 dark:text-emerald-300 hover:bg-emerald-50 dark:hover:bg-emerald-950/40 whitespace-nowrap"
                  >
                    <MessageCircle className="w-3.5 h-3.5" />
                    <span>{t.shareWhatsAppBtn}</span>
                  </button>
                </div>

                <div className="flex flex-wrap items-center gap-2">
                  <button
                    type="button"
                    disabled={saving}
                    onClick={() => handleSaveConsultation(true)}
                    className="inline-flex items-center gap-1.5 px-4 py-2 text-sm font-medium rounded-lg border border-teal-600 text-teal-700 dark:text-teal-300 hover:bg-teal-50 dark:hover:bg-teal-950/40 whitespace-nowrap"
                  >
                    <Printer className="w-4 h-4" />
                    <span>{t.saveAndPrintBtn}</span>
                  </button>
                  <button
                    type="button"
                    disabled={saving}
                    onClick={() => handleSaveConsultation(false)}
                    className="inline-flex items-center gap-1.5 px-5 py-2 text-sm font-semibold rounded-lg bg-teal-600 hover:bg-teal-700 text-white whitespace-nowrap"
                  >
                    <CheckCircle2 className="w-4 h-4" />
                    <span>{t.saveAndCompleteBtn}</span>
                  </button>
                </div>
              </div>
            </>
          )}
        </div>
      </div>

      {/* Printable Prescription Preview Modal */}
      {showRxPreview && previewSnapshot?.patient && (
        <div className="fixed inset-0 z-50 bg-slate-950/70 flex items-center justify-center p-4 overflow-y-auto">
          <div className="max-w-2xl w-full bg-white text-slate-900 rounded-2xl p-6 sm:p-8 space-y-5 shadow-xl">
            <div className="flex items-center justify-between no-print border-b border-slate-200 pb-3">
              <h3 className="font-bold text-base">{t.rxPreviewTitle}</h3>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={() => api.printCurrentPage()}
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-semibold rounded-lg bg-teal-600 text-white hover:bg-teal-700"
                >
                  <Printer className="w-3.5 h-3.5" />
                  <span>{t.print}</span>
                </button>
                <button
                  type="button"
                  onClick={() =>
                    api.savePrescriptionPdf(`Rx-${previewSnapshot.patient.full_name}-${getTodayIsoDate()}`)
                  }
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded-lg border border-slate-300 hover:bg-slate-100"
                >
                  <FileDown className="w-3.5 h-3.5" />
                  <span>{t.savePdfBtn}</span>
                </button>
                <button
                  type="button"
                  aria-label={t.close}
                  onClick={() => setShowRxPreview(false)}
                  className="p-1.5 rounded-lg hover:bg-slate-100"
                >
                  <X className="w-4 h-4" />
                </button>
              </div>
            </div>

            {/* Letterhead */}
            <div className="flex items-start justify-between border-b-2 border-teal-600 pb-4">
              <div className="flex items-center gap-3">
                {config?.logo_data_url && (
                  <img
                    src={config.logo_data_url}
                    alt={clinicTitle}
                    className="w-14 h-14 object-contain"
                  />
                )}
                <div>
                  <h2 className="text-xl font-bold text-teal-800">{clinicTitle}</h2>
                  <p className="text-sm font-medium text-slate-700">{doctorTitle}</p>
                  <p className="text-xs text-slate-500">
                    {config?.address} {config?.phone ? `· ${config.phone}` : ''}
                  </p>
                </div>
              </div>
              <div className="text-right text-xs text-slate-500">
                <div className="font-semibold text-slate-700">{t.rxLetterheadReg}</div>
                <div className="tabular-nums mt-0.5">
                  {t.rxDateLabel}: {getTodayIsoDate()}
                </div>
                <div className="tabular-nums">
                  {t.rxTokenLabel}: #{previewSnapshot.patient.token_number}
                </div>
              </div>
            </div>

            {/* Patient Details */}
            <div className="grid grid-cols-2 sm:grid-cols-4 gap-3 text-xs bg-slate-50 p-3 rounded-lg border border-slate-200">
              <div>
                <span className="text-slate-500 block">{t.rxPatientLabel}</span>
                <span className="font-bold text-sm">{previewSnapshot.patient.full_name}</span>
              </div>
              <div>
                <span className="text-slate-500 block">{t.rxAgeGenderLabel}</span>
                <span className="font-medium">
                  {previewSnapshot.patient.age}y / {previewSnapshot.patient.gender}
                </span>
              </div>
              <div>
                <span className="text-slate-500 block">{t.vitalsSection}</span>
                <span className="font-mono tabular-nums">
                  {previewSnapshot.vitals.bp ? `BP ${previewSnapshot.vitals.bp}` : ''}{' '}
                  {previewSnapshot.vitals.temp ? `T ${previewSnapshot.vitals.temp}°F` : ''}
                </span>
              </div>
              <div>
                <span className="text-slate-500 block">{t.diagnosisLabel}</span>
                <span className="font-semibold">{previewSnapshot.diagnosis || '-'}</span>
              </div>
            </div>

            {/* Medicines */}
            <div>
              <h4 className="text-sm font-bold text-slate-800 mb-2">{t.rxMedicinesHeading}</h4>
              <table className="w-full text-sm border border-slate-200">
                <thead className="bg-slate-100 text-xs">
                  <tr>
                    <th className="px-3 py-2 text-left">#</th>
                    <th className="px-3 py-2 text-left">{t.medNameLabel}</th>
                    <th className="px-3 py-2 text-left">{t.dosageLabel}</th>
                    <th className="px-3 py-2 text-left">{t.timingLabel}</th>
                    <th className="px-3 py-2 text-right">{t.durationLabel}</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-200">
                  {previewSnapshot.rxMedicines.map((m, i) => (
                    <tr key={`${m.medicine_name}-${i}`}>
                      <td className="px-3 py-2 tabular-nums">{i + 1}</td>
                      <td className="px-3 py-2 font-medium">{m.medicine_name}</td>
                      <td className="px-3 py-2 font-mono tabular-nums">{m.dosage}</td>
                      <td className="px-3 py-2">{timingLabel(m.timing)}</td>
                      <td className="px-3 py-2 text-right tabular-nums">{m.duration_days} d</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>

            {previewSnapshot.advice && (
              <div className="text-sm">
                <span className="font-semibold">{t.adviceLabel}: </span>
                <span>{previewSnapshot.advice}</span>
              </div>
            )}

            <div className="pt-6 flex items-end justify-between text-xs text-slate-600 border-t border-slate-200">
              <div>
                {previewSnapshot.followupDays > 0 && (
                  <span className="font-semibold">
                    {t.followupDaysLabel}: {previewSnapshot.followupDays}
                  </span>
                )}
              </div>
              <div className="text-right">
                <div className="font-bold text-slate-900">{doctorTitle}</div>
                <div>{t.rxDoctorSignature}</div>
              </div>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
