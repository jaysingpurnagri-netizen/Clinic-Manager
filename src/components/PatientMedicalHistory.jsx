import React, { useEffect, useMemo, useState } from 'react';
import { History, AlertTriangle, Activity, ClipboardCopy, Calendar, Eye } from 'lucide-react';
import { translations } from '../i18n/translations';
import { parseMedicinesJson } from '../utils/clinicLogic';

export default function PatientMedicalHistory({
  lang,
  api,
  selectedPatient,
  patients = [],
  onSelectPatient,
  refreshKey = 0,
  onLoadVisitMeds,
  onPreviewVisit,
  allowPatientSwitch = true,
  maxHeightClass = 'max-h-[420px]',
}) {
  const t = translations[lang] || translations.en;
  const [visits, setVisits] = useState([]);
  const [loading, setLoading] = useState(false);

  const selectedPatientId = useMemo(() => {
    const raw = selectedPatient?.patient_id ?? selectedPatient?.id;
    const num = Number(raw);
    return Number.isFinite(num) && num > 0 ? num : null;
  }, [selectedPatient]);

  const resolvedProfile = useMemo(() => {
    if (!selectedPatientId) return null;
    const fromList = Array.isArray(patients)
      ? patients.find((p) => Number(p.id) === selectedPatientId)
      : null;
    if (selectedPatient && fromList) {
      return { ...fromList, ...selectedPatient };
    }
    return selectedPatient || fromList || null;
  }, [selectedPatientId, selectedPatient, patients]);

  useEffect(() => {
    if (!selectedPatientId) {
      setVisits([]);
      setLoading(false);
      return;
    }
    let active = true;
    setLoading(true);
    api
      .getPatientPastVisits(selectedPatientId)
      .then((rows) => {
        if (!active) return;
        setVisits(Array.isArray(rows) ? rows : []);
      })
      .catch(() => {
        if (!active) return;
        setVisits([]);
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, [selectedPatientId, refreshKey, api]);

  const statusLabel = (status) => {
    switch (status) {
      case 'SERVING':
        return t.visitStatusServing;
      case 'WAITING':
        return t.visitStatusWaiting;
      case 'BILLED':
        return t.visitStatusBilled;
      case 'SKIPPED':
        return t.visitStatusSkipped;
      default:
        return t.visitStatusCompleted;
    }
  };

  const handleProfileChange = (e) => {
    const id = Number(e.target.value);
    if (!id || !onSelectPatient) return;
    const found = patients.find((p) => Number(p.id) === id);
    if (found) {
      onSelectPatient(found);
    }
  };

  return (
    <div
      data-testid="patient-medical-history"
      className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-4 space-y-3"
    >
      <div className="flex items-center justify-between gap-2">
        <div className="flex items-center gap-2 min-w-0">
          <History className="w-4 h-4 text-teal-600 dark:text-teal-400 shrink-0" />
          <h2 className="font-semibold text-sm truncate">{t.medicalHistoryTitle}</h2>
        </div>
        {resolvedProfile && (
          <span className="text-xs text-slate-500 dark:text-slate-400 tabular-nums shrink-0">
            {visits.length} {t.visitsCountLabel}
          </span>
        )}
      </div>

      {allowPatientSwitch && Array.isArray(patients) && patients.length > 0 && (
        <div>
          <label htmlFor="history-patient-select" className="sr-only">
            {t.selectPatientProfileLabel}
          </label>
          <select
            id="history-patient-select"
            aria-label={t.selectPatientProfileLabel}
            value={selectedPatientId || ''}
            onChange={handleProfileChange}
            className="w-full px-2.5 py-1.5 text-xs rounded-lg border border-slate-300 dark:border-slate-700 bg-slate-50 dark:bg-slate-950 focus:outline-none focus:ring-2 focus:ring-teal-500"
          >
            {!selectedPatientId && (
              <option value="">{t.selectPatientProfileLabel}...</option>
            )}
            {patients.map((p) => (
              <option key={p.id} value={p.id}>
                {p.full_name} · {p.mobile}
              </option>
            ))}
          </select>
        </div>
      )}

      {!resolvedProfile ? (
        <p className="text-xs text-slate-500 dark:text-slate-400 py-3">
          {t.selectPatientHistoryPrompt}
        </p>
      ) : (
        <>
          <div className="px-3 py-2 rounded-lg bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800 space-y-1">
            <div className="flex items-center justify-between gap-2 text-xs">
              <span className="font-semibold text-slate-900 dark:text-slate-100 truncate">
                {resolvedProfile.full_name}
              </span>
              <span className="font-mono tabular-nums text-slate-500 dark:text-slate-400 shrink-0">
                {resolvedProfile.mobile}
              </span>
            </div>
            <div className="text-[11px] text-slate-500 dark:text-slate-400">
              {resolvedProfile.age ? `${resolvedProfile.age}y` : ''}
              {resolvedProfile.age && resolvedProfile.gender ? ' · ' : ''}
              {resolvedProfile.gender || ''}
            </div>
            {resolvedProfile.allergies && (
              <div className="flex items-center gap-1.5 text-[11px] font-semibold text-red-700 dark:text-red-400 pt-0.5">
                <AlertTriangle className="w-3.5 h-3.5 shrink-0" />
                <span>
                  {t.allergyAlertPrefix}: {resolvedProfile.allergies}
                </span>
              </div>
            )}
          </div>

          {loading ? (
            <p className="text-xs text-slate-500 dark:text-slate-400 py-2">
              {t.loadingHistoryText}
            </p>
          ) : visits.length === 0 ? (
            <p className="text-xs text-slate-500 dark:text-slate-400 py-2">
              {t.noPastVisits}
            </p>
          ) : (
            <div className={`space-y-2.5 ${maxHeightClass} overflow-y-auto pr-1`}>
              {visits.map((v, idx) => {
                const meds = parseMedicinesJson(v.medicines_json);
                const symptoms = String(v.symptoms || v.complaint || '').trim();
                const vitalsParts = [
                  v.bp ? `BP ${v.bp}` : '',
                  v.pulse ? `P ${v.pulse}` : '',
                  v.temp ? `T ${v.temp}°F` : '',
                  v.weight ? `W ${v.weight}kg` : '',
                  v.spo2 ? `SpO2 ${v.spo2}%` : '',
                ].filter(Boolean);

                return (
                  <div
                    key={v.id || `${v.visit_date}-${idx}`}
                    data-testid="history-visit-card"
                    className="p-3 rounded-lg bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800 text-xs space-y-1.5"
                  >
                    <div className="flex items-center justify-between gap-2">
                      <div className="inline-flex items-center gap-1.5 font-mono tabular-nums font-semibold text-slate-800 dark:text-slate-200">
                        <Calendar className="w-3 h-3 text-teal-600 dark:text-teal-400" />
                        <span>{v.visit_date || '-'}</span>
                        {v.token_number ? (
                          <span className="text-slate-500 dark:text-slate-400">
                            · #{v.token_number}
                          </span>
                        ) : null}
                      </div>
                      <span className="text-[11px] font-medium text-teal-700 dark:text-teal-400">
                        {statusLabel(v.visit_status)}
                      </span>
                    </div>

                    <div>
                      <span className="text-[11px] font-medium text-slate-500 dark:text-slate-400">
                        {t.recordedSymptomsLabel}:{' '}
                      </span>
                      <span className="text-slate-800 dark:text-slate-200 font-medium">
                        {symptoms || t.noSymptomsRecorded}
                      </span>
                    </div>

                    {vitalsParts.length > 0 && (
                      <div className="flex items-center gap-1.5 text-[11px] font-mono tabular-nums text-slate-600 dark:text-slate-400">
                        <Activity className="w-3 h-3 text-slate-400 shrink-0" />
                        <span>{vitalsParts.join(' · ')}</span>
                      </div>
                    )}

                    {v.diagnosis && (
                      <div>
                        <span className="text-[11px] font-medium text-slate-500 dark:text-slate-400">
                          {t.diagnosisLabel}:{' '}
                        </span>
                        <span className="font-semibold text-slate-900 dark:text-slate-100">
                          {v.diagnosis}
                        </span>
                      </div>
                    )}

                    {meds.length > 0 && (
                      <div className="pt-1 border-t border-slate-200 dark:border-slate-800 space-y-1">
                        <div className="flex items-center justify-between gap-2">
                          <span className="text-[11px] font-medium text-slate-500 dark:text-slate-400">
                            {t.rxMedicinesHeading}:
                          </span>
                          {onLoadVisitMeds && (
                            <button
                              type="button"
                              onClick={() => onLoadVisitMeds(v, meds)}
                              className="inline-flex items-center gap-1 text-[11px] font-medium text-teal-700 dark:text-teal-400 hover:underline"
                            >
                              <ClipboardCopy className="w-3 h-3" />
                              <span>{t.copyMedicinesBtn}</span>
                            </button>
                          )}
                        </div>
                        <ul className="space-y-0.5 text-slate-700 dark:text-slate-300">
                          {meds.map((m, mIdx) => (
                            <li key={`${m.medicine_name}-${mIdx}`} className="tabular-nums">
                              {m.medicine_name} · <span className="font-mono">{m.dosage}</span> ·{' '}
                              {m.duration_days}d
                            </li>
                          ))}
                        </ul>
                      </div>
                    )}

                    {v.advice && (
                      <div className="text-[11px] text-slate-600 dark:text-slate-400">
                        <span className="font-medium">{t.adviceLabel}: </span>
                        <span>{v.advice}</span>
                      </div>
                    )}

                    {v.rx_note && (
                      <div className="text-[11px] text-teal-800 dark:text-teal-300">
                        <span className="font-medium">{t.rxNotePreviewHeading}: </span>
                        <span>{v.rx_note}</span>
                      </div>
                    )}

                    {onPreviewVisit && (v.diagnosis || meds.length > 0) && (
                      <div className="pt-1 flex justify-end">
                        <button
                          type="button"
                          onClick={() => onPreviewVisit(v, resolvedProfile, meds)}
                          className="inline-flex items-center gap-1 px-2 py-1 text-[11px] font-semibold rounded-md border border-teal-200 dark:border-teal-800 bg-teal-50 dark:bg-teal-950/40 text-teal-700 dark:text-teal-300 hover:bg-teal-100 dark:hover:bg-teal-900/50"
                        >
                          <Eye className="w-3 h-3" />
                          <span>{t.previewVisitRxBtn}</span>
                        </button>
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          )}
        </>
      )}
    </div>
  );
}
