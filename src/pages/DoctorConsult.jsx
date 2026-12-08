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
  BookmarkPlus,
  FileText,
  Eye,
  SlidersHorizontal,
  RotateCcw,
  Save,
  X,
} from 'lucide-react';
import { translations } from '../i18n/translations';
import {
  applyPrescriptionTemplate,
  calculateConsultationMedicineCharges,
  CLINIC_RX_NOTE_PRESETS,
  estimateDosageQuantity,
  formatCurrencyINR,
  formatPrescriptionWhatsAppText,
  getTodayIsoDate,
  parseMedicinesJson,
  resolvePrescriptionNoteDisplay,
  resolveRxHeaderConfig,
  sanitizeIndianPhoneDigits,
  searchPharmacyInventoryForRx,
} from '../utils/clinicLogic';
import PatientMedicalHistory from '../components/PatientMedicalHistory';
import SignaturePadField from '../components/SignaturePadField';
import MedicineAutocompleteInput from '../components/MedicineAutocompleteInput';

export default function DoctorConsult({
  lang,
  config,
  api,
  currentUser,
  queueState,
  onQueueChange,
  onConfigUpdated,
  showToast,
}) {
  const t = translations[lang] || translations.en;

  const [selectedTokenId, setSelectedTokenId] = useState(null);
  const [patientsList, setPatientsList] = useState([]);
  const [historyPatient, setHistoryPatient] = useState(null);
  const [historyRefreshKey, setHistoryRefreshKey] = useState(0);
  const [medicinesInventory, setMedicinesInventory] = useState([]);

  const [rxTemplates, setRxTemplates] = useState([]);
  const [showSaveTemplate, setShowSaveTemplate] = useState(false);
  const [templateName, setTemplateName] = useState('');
  const [savingTemplate, setSavingTemplate] = useState(false);

  const [showHeaderEditor, setShowHeaderEditor] = useState(false);
  const [headerOverride, setHeaderOverride] = useState({});
  const [savingDefaults, setSavingDefaults] = useState(false);
  const [editInPreview, setEditInPreview] = useState(false);

  const [vitals, setVitals] = useState({ bp: '', pulse: '', temp: '', weight: '', spo2: '' });
  const [diagnosis, setDiagnosis] = useState('');
  const [advice, setAdvice] = useState('');
  const [rxNote, setRxNote] = useState('');
  const [followupDays, setFollowupDays] = useState(0);

  const [medSearch, setMedSearch] = useState('');
  const [dosage, setDosage] = useState('1-0-1');
  const [timing, setTiming] = useState('after_food');
  const [durationDays, setDurationDays] = useState(5);
  const [rxMedicines, setRxMedicines] = useState([]);

  const [showRxPreview, setShowRxPreview] = useState(false);
  const [previewSnapshot, setPreviewSnapshot] = useState(null);
  const [lastSavedRx, setLastSavedRx] = useState(null);
  const [saving, setSaving] = useState(false);
  const [rxLocked, setRxLocked] = useState(false);

  const resolvedHeader = useMemo(
    () => resolveRxHeaderConfig({ config, override: headerOverride, lang }),
    [config, headerOverride, lang]
  );

  const canSaveClinicDefaults = currentUser?.role === 'OWNER' || Boolean(api?.isElectron);

  const updateHeaderField = (field, value) => {
    setHeaderOverride((prev) => ({ ...prev, [field]: value }));
    if (showRxPreview) {
      setPreviewSnapshot((prev) => {
        if (!prev) return prev;
        const nextHeader = {
          ...(prev.header || resolvedHeader),
          [field]: value,
        };
        if (prev.rxKey && lastSavedRx?.rxKey === prev.rxKey) {
          setLastSavedRx((saved) => (saved ? { ...saved, header: nextHeader } : saved));
        }
        return { ...prev, header: nextHeader };
      });
    }
  };

  const handleResetHeaderDefaults = () => {
    setHeaderOverride({});
    if (showRxPreview) {
      const fresh = resolveRxHeaderConfig({ config, override: {}, lang });
      setPreviewSnapshot((prev) => {
        if (!prev) return prev;
        if (prev.rxKey && lastSavedRx?.rxKey === prev.rxKey) {
          setLastSavedRx((saved) => (saved ? { ...saved, header: fresh } : saved));
        }
        return { ...prev, header: fresh };
      });
    }
  };

  const handleSaveHeaderDefaults = async () => {
    if (!canSaveClinicDefaults || !api?.saveConfig) return;
    if (!resolvedHeader.clinicName.trim() || !resolvedHeader.doctorName.trim()) {
      showToast(t.setupValidationError, 'error');
      return;
    }
    setSavingDefaults(true);
    try {
      const payload = {
        clinic_name_en: lang === 'mr' ? config?.clinic_name_en || resolvedHeader.clinicName : resolvedHeader.clinicName,
        clinic_name_mr: lang === 'mr' ? resolvedHeader.clinicName : config?.clinic_name_mr || '',
        doctor_name_en: lang === 'mr' ? config?.doctor_name_en || resolvedHeader.doctorName : resolvedHeader.doctorName,
        doctor_name_mr: lang === 'mr' ? resolvedHeader.doctorName : config?.doctor_name_mr || '',
        doctor_reg_no: resolvedHeader.doctorRegNo,
        rx_header_extra: resolvedHeader.extraDetails,
        rx_footer_note: resolvedHeader.footerNote,
        phone: resolvedHeader.phone,
        address: resolvedHeader.address,
        consult_fee: config?.consult_fee ?? 300,
        avg_consult_mins: config?.avg_consult_mins ?? 10,
        logo_data_url: config?.logo_data_url || '',
        signature_data_url: resolvedHeader.signatureDataUrl || '',
        is_setup_complete: config?.is_setup_complete ?? 1,
      };
      const saved = await api.saveConfig(payload);
      if (!saved || saved.error || saved.ok === false) {
        showToast(t.genericSaveError, 'error');
        return;
      }
      onConfigUpdated?.(saved);
      showToast(t.rxDefaultsSavedToast, 'success');
    } finally {
      setSavingDefaults(false);
    }
  };

  const selectableQueue = useMemo(() => {
    const entries = queueState?.entries || [];
    return entries.filter((e) => e.status === 'SERVING' || e.status === 'WAITING');
  }, [queueState]);

  const completedEditableQueue = useMemo(() => {
    const entries = queueState?.entries || [];
    return entries.filter((e) => e.status === 'COMPLETED');
  }, [queueState]);

  const activePatient = useMemo(() => {
    const entries = queueState?.entries || [];
    if (selectedTokenId) {
      const exactMatch = entries.find(
        (e) =>
          e.id === selectedTokenId &&
          (e.status === 'SERVING' || e.status === 'WAITING' || e.status === 'COMPLETED')
      );
      if (exactMatch) return exactMatch;
    }
    if (!selectableQueue.length) return null;
    return selectableQueue.find((e) => e.status === 'SERVING') || selectableQueue[0];
  }, [queueState, selectableQueue, selectedTokenId]);

  useEffect(() => {
    api.getMedicines().then((list) => setMedicinesInventory(Array.isArray(list) ? list : []));
    api.getPatients?.().then((list) => {
      const safe = Array.isArray(list) ? list : [];
      setPatientsList(safe);
    });
    api.getRxTemplates?.().then((list) => setRxTemplates(Array.isArray(list) ? list : []));
    const unsubStock = api.onStockUpdated?.((updated) => {
      if (Array.isArray(updated)) {
        setMedicinesInventory(updated);
      }
    });
    return () => unsubStock?.();
  }, [api]);

  useEffect(() => {
    if (activePatient) {
      setHistoryPatient(activePatient);
    } else if (patientsList.length > 0 && !historyPatient) {
      setHistoryPatient(patientsList[0]);
    }
  }, [activePatient, patientsList]);

  const filteredSuggestions = useMemo(
    () =>
      searchPharmacyInventoryForRx({
        query: medSearch,
        inventory: medicinesInventory,
        templates: rxTemplates,
        limit: 6,
      }),
    [medSearch, medicinesInventory, rxTemplates]
  );

  useEffect(() => {
    if (!showRxPreview) return undefined;
    const onKeyDown = (e) => {
      if (e.key === 'Escape') {
        setShowRxPreview(false);
        setEditInPreview(false);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [showRxPreview]);

  useEffect(() => {
    let active = true;
    if (!activePatient?.id) {
      setRxLocked(false);
      return undefined;
    }
    if (activePatient.status === 'BILLED') {
      setRxLocked(true);
    } else {
      setRxLocked(false);
    }
    if (activePatient.status === 'COMPLETED' && api?.getConsultationDetails) {
      api.getConsultationDetails(activePatient.id).then((details) => {
        if (!active || !details) return;
        const rx = details.existingRx;
        if (rx) {
          setVitals({
            bp: rx.bp || '',
            pulse: rx.pulse || '',
            temp: rx.temp || '',
            weight: rx.weight || '',
            spo2: rx.spo2 || '',
          });
          setDiagnosis(rx.diagnosis || '');
          setAdvice(rx.advice || '');
          setRxNote(rx.rx_note || '');
          setFollowupDays(Number(rx.followup_days) || 0);
          setRxLocked(Boolean(Number(rx.is_locked) === 1 || activePatient.status === 'BILLED'));
          let parsedRaw = [];
          try {
            const rawArr = JSON.parse(rx.medicines_json || '[]');
            if (Array.isArray(rawArr)) parsedRaw = rawArr;
          } catch {
            parsedRaw = [];
          }
          setRxMedicines(
            parsedRaw
              .filter((m) => m && typeof m === 'object' && String(m.medicine_name || '').trim())
              .map((m) => ({
                medicine_id: m.medicine_id || null,
                medicine_name: String(m.medicine_name).trim(),
                dosage: String(m.dosage || '1-0-1').trim() || '1-0-1',
                timing: String(m.timing || 'after_food').trim() || 'after_food',
                duration_days: Math.max(1, Number(m.duration_days) || 1),
                qty:
                  Number(m.qty) > 0
                    ? Math.round(Number(m.qty))
                    : estimateDosageQuantity(m.dosage || '1-0-1', m.duration_days || 1),
                dispense_from_clinic: m.dispense_from_clinic !== false,
              }))
          );
        } else {
          setVitals({ bp: '', pulse: '', temp: '', weight: '', spo2: '' });
          setDiagnosis('');
          setAdvice('');
          setRxNote('');
          setFollowupDays(0);
          setRxMedicines([]);
        }
      });
    }
    return () => {
      active = false;
    };
  }, [activePatient?.id, activePatient?.status, api]);

  const estimatedMedCharges = useMemo(
    () => calculateConsultationMedicineCharges(rxMedicines, medicinesInventory),
    [rxMedicines, medicinesInventory]
  );

  const handleSelectPatient = async (entry) => {
    setSelectedTokenId(entry.id);
    if (entry.status === 'WAITING') {
      const updated = await api.selectServingToken(entry.id);
      if (!updated || updated.error || updated.ok === false) {
        showToast(t.genericSaveError, 'error');
        return;
      }
      onQueueChange(updated);
    }
  };

  const handleAddMedicine = (overrideName, overrideRegimen = null) => {
    const name = (overrideName ?? medSearch).trim();
    if (!name) return;
    const nextDosage = String(overrideRegimen?.dosage ?? dosage).trim() || '1-0-1';
    const nextTiming = overrideRegimen?.timing ?? timing;
    const days = Math.max(1, Number(overrideRegimen?.durationDays ?? durationDays) || 1);
    const qty = estimateDosageQuantity(nextDosage, days);
    const inStockMatch = medicinesInventory.some(
      (m) => String(m?.name || '').trim().toLowerCase() === name.toLowerCase()
    );
    setRxMedicines((prev) => [
      ...prev,
      {
        medicine_name: name,
        dosage: nextDosage,
        timing: nextTiming,
        duration_days: days,
        qty,
        dispense_from_clinic: inStockMatch,
      },
    ]);
    setMedSearch('');
  };

  const handleSelectInventorySuggestion = (suggestion) => {
    if (!suggestion) return;
    setMedSearch(suggestion.name);
    setDosage(suggestion.suggestedDosage || '1-0-1');
    setTiming(suggestion.suggestedTiming || 'after_food');
    setDurationDays(Math.max(1, Number(suggestion.suggestedDurationDays) || 5));
  };

  const handleQuickAddInventorySuggestion = (suggestion) => {
    if (!suggestion) return;
    handleAddMedicine(suggestion.name, {
      dosage: suggestion.suggestedDosage,
      timing: suggestion.suggestedTiming,
      durationDays: suggestion.suggestedDurationDays,
    });
  };

  const handleApplyTemplate = (tpl) => {
    const applied = applyPrescriptionTemplate(tpl, {
      diagnosis,
      advice,
      followupDays,
    });
    setRxMedicines(
      applied.medicines.map((m) => ({
        ...m,
        dispense_from_clinic: medicinesInventory.some(
          (inv) => String(inv?.name || '').trim().toLowerCase() === m.medicine_name.toLowerCase()
        ),
      }))
    );
    setDiagnosis(applied.diagnosis);
    setAdvice(applied.advice);
    setFollowupDays(applied.followupDays);
    showToast(`${t.templateLoadedToast} (${tpl.name})`, 'success');
  };

  const handleSaveTemplate = async () => {
    if (!templateName.trim() || rxMedicines.length === 0) {
      showToast(t.templateValidationError, 'error');
      return;
    }
    setSavingTemplate(true);
    try {
      const res = await api.saveRxTemplate?.({
        name: templateName.trim(),
        diagnosis: diagnosis.trim(),
        medicines: rxMedicines,
        advice: advice.trim(),
        followup_days: Number(followupDays) || 0,
      });
      if (res?.ok && Array.isArray(res.templates)) {
        setRxTemplates(res.templates);
        setTemplateName('');
        setShowSaveTemplate(false);
        showToast(t.templateSavedToast, 'success');
      } else {
        showToast(t.templateValidationError, 'error');
      }
    } finally {
      setSavingTemplate(false);
    }
  };

  const handleDeleteTemplate = async (id) => {
    const res = await api.deleteRxTemplate?.(id);
    if (res?.ok && Array.isArray(res.templates)) {
      setRxTemplates(res.templates);
      showToast(t.templateDeletedToast, 'info');
    } else {
      showToast(t.genericSaveError, 'error');
    }
  };

  const handleCopyVisitMeds = (visit, meds) => {
    if (!Array.isArray(meds) || meds.length === 0) return;
    setRxMedicines(
      meds.map((m) => ({
        ...m,
        dispense_from_clinic:
          m.dispense_from_clinic !== undefined
            ? Boolean(m.dispense_from_clinic)
            : medicinesInventory.some(
                (inv) => String(inv?.name || '').trim().toLowerCase() === String(m.medicine_name || '').toLowerCase()
              ),
      }))
    );
    if (!diagnosis.trim() && visit.diagnosis) {
      setDiagnosis(visit.diagnosis);
    }
    if (!advice.trim() && visit.advice) {
      setAdvice(visit.advice);
    }
    showToast(t.templateLoadedToast, 'success');
  };

  const handleSaveConsultation = async (openPrintAfter = false) => {
    if (!activePatient) return;
    if (!diagnosis.trim() && rxMedicines.length === 0) {
      showToast(t.rxNoMedicineError, 'error');
      return;
    }
    setSaving(true);
    const snapshot = {
      rxKey: Date.now(),
      patient: { ...activePatient },
      vitals: { ...vitals },
      diagnosis: diagnosis.trim(),
      rxMedicines: [...rxMedicines],
      advice: advice.trim(),
      rxNote: rxNote.trim(),
      followupDays: Number(followupDays) || 0,
      header: { ...resolvedHeader },
    };
    try {
      const res = await api.saveConsultation({
        queue_id: activePatient.id,
        patient_id: activePatient.patient_id,
        visit_date: resolvedHeader.visitDate,
        ...vitals,
        diagnosis: diagnosis.trim(),
        medicines: rxMedicines,
        advice: advice.trim(),
        rx_note: rxNote.trim(),
        followup_days: Number(followupDays) || 0,
      });
      if (!res || res.error || res.ok === false) {
        if (res?.error === 'PRESCRIPTION_LOCKED_AFTER_BILLING') {
          setRxLocked(true);
          showToast(t.rxLockedError, 'error');
        } else if (res?.error === 'INSUFFICIENT_STOCK') {
          showToast(
            `${t.insufficientStockError}: ${res.medicineName || ''} (${res.available ?? 0}/${res.requested ?? 0})`,
            'error'
          );
        } else if (res?.error === 'EXPIRED_BATCH') {
          showToast(`${t.expiredBatchError}: ${res.medicineName || ''}`, 'error');
        } else if (res?.error === 'MEDICINE_NOT_IN_STOCK') {
          showToast(`${t.medNotInStockError}: ${res.medicineName || ''}`, 'error');
        } else {
          showToast(t.genericSaveError, 'error');
        }
        return;
      }
      if (res.queueState && !res.queueState.error) {
        onQueueChange(res.queueState);
      }
      setHistoryRefreshKey((k) => k + 1);
      api.getPatients?.().then((list) => {
        if (Array.isArray(list)) setPatientsList(list);
      });
      api.getMedicines?.().then((list) => {
        if (Array.isArray(list)) setMedicinesInventory(list);
      });
      showToast(t.rxSavedToast, 'success');
      setLastSavedRx(snapshot);
      setVitals({ bp: '', pulse: '', temp: '', weight: '', spo2: '' });
      setDiagnosis('');
      setAdvice('');
      setRxNote('');
      setFollowupDays(0);
      setRxMedicines([]);
      setSelectedTokenId(null);
      if (openPrintAfter) {
        setPreviewSnapshot(snapshot);
        setShowRxPreview(true);
      }
    } catch {
      showToast(t.genericSaveError, 'error');
    } finally {
      setSaving(false);
    }
  };

  const timingLabel = (key) => {
    if (key === 'before_food') return t.timingBeforeFood;
    if (key === 'with_food') return t.timingWithFood;
    if (key === 'at_night') return t.timingAtNight;
    return t.timingAfterFood;
  };

  const handleShareWhatsApp = () => {
    if (!activePatient) return;
    const cleanDigits = sanitizeIndianPhoneDigits(activePatient.mobile);
    if (!cleanDigits) {
      showToast(t.mobileInvalidError, 'error');
      return;
    }
    const text = formatPrescriptionWhatsAppText({
      lang,
      clinicName: resolvedHeader.clinicName || t.appName,
      doctorName: resolvedHeader.doctorName || '',
      doctorRegNo: resolvedHeader.doctorRegNo,
      extraDetails: resolvedHeader.extraDetails,
      patientName: activePatient.full_name,
      visitDate: resolvedHeader.visitDate,
      diagnosis,
      medicines: rxMedicines,
      advice,
      prescriptionNote: rxNote.trim() || resolvedHeader.footerNote,
      followupDays: Number(followupDays) || 0,
    });
    const url = `https://wa.me/91${cleanDigits}?text=${encodeURIComponent(text)}`;
    const win = window.open(url, '_blank', 'noopener,noreferrer');
    if (!win) {
      showToast(t.popupBlockedToast, 'info');
    }
  };

  const modalHeader = useMemo(() => {
    if (!previewSnapshot) return resolvedHeader;
    return resolveRxHeaderConfig({
      config,
      override: previewSnapshot.header || headerOverride,
      lang,
      fallbackDate: previewSnapshot.header?.visitDate || resolvedHeader.visitDate,
    });
  }, [previewSnapshot, config, headerOverride, lang, resolvedHeader]);

  return (
    <div className="space-y-6">
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
        <div>
          <h1 className="text-xl font-bold tracking-tight">{t.consultTitle}</h1>
          <p className="text-sm text-slate-500 dark:text-slate-400">{t.consultSubtitle}</p>
        </div>
        <div className="flex flex-wrap items-center gap-2 shrink-0">
          {lastSavedRx && (
            <button
              type="button"
              onClick={() => {
                setPreviewSnapshot(lastSavedRx);
                setShowRxPreview(true);
              }}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-semibold rounded-lg border border-teal-300 dark:border-teal-800 bg-teal-50 dark:bg-teal-950/40 text-teal-800 dark:text-teal-200 hover:bg-teal-100 dark:hover:bg-teal-900/50 whitespace-nowrap"
            >
              <Eye className="w-3.5 h-3.5" />
              <span>{t.previewSavedRxBtn}</span>
            </button>
          )}
          <button
            type="button"
            data-testid="toggle-rx-header-btn"
            aria-expanded={showHeaderEditor}
            onClick={() => setShowHeaderEditor((v) => !v)}
            className={`inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-semibold rounded-lg border whitespace-nowrap transition-colors ${
              showHeaderEditor
                ? 'border-teal-600 bg-teal-600 text-white'
                : 'border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 hover:bg-slate-100 dark:hover:bg-slate-800'
            }`}
          >
            <SlidersHorizontal className="w-3.5 h-3.5" />
            <span>{t.rxHeaderTemplateBtn}</span>
          </button>
        </div>
      </div>

      {showHeaderEditor && (
        <div
          data-testid="rx-header-editor"
          className="bg-white dark:bg-slate-900 border border-teal-200 dark:border-teal-900 rounded-xl p-4 sm:p-5 space-y-4"
        >
          <div className="flex flex-wrap items-start justify-between gap-3">
            <div>
              <h2 className="text-sm font-bold text-teal-800 dark:text-teal-300">
                {t.rxHeaderTemplateTitle}
              </h2>
              <p className="text-xs text-slate-500 dark:text-slate-400">{t.rxHeaderTemplateHint}</p>
            </div>
            <div className="flex flex-wrap items-center gap-2 shrink-0">
              <button
                type="button"
                onClick={handleResetHeaderDefaults}
                className="inline-flex items-center gap-1 px-2.5 py-1 text-xs font-medium rounded-lg border border-slate-300 dark:border-slate-700 hover:bg-slate-100 dark:hover:bg-slate-800"
              >
                <RotateCcw className="w-3.5 h-3.5" />
                <span>{t.resetHeaderDefaultsBtn}</span>
              </button>
              {canSaveClinicDefaults && (
                <button
                  type="button"
                  disabled={savingDefaults}
                  onClick={handleSaveHeaderDefaults}
                  className="inline-flex items-center gap-1 px-3 py-1 text-xs font-semibold rounded-lg bg-teal-600 hover:bg-teal-700 text-white disabled:opacity-60"
                >
                  <Save className="w-3.5 h-3.5" />
                  <span>{t.saveToClinicDefaultsBtn}</span>
                </button>
              )}
            </div>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3">
            <div>
              <label className="block text-xs font-medium mb-1" htmlFor="rx-hdr-clinic">
                {t.rxHeaderClinicNameLabel}
              </label>
              <input
                id="rx-hdr-clinic"
                type="text"
                value={resolvedHeader.clinicName}
                onChange={(e) => updateHeaderField('clinicName', e.target.value)}
                className="w-full px-2.5 py-1.5 text-sm rounded-lg border border-slate-300 dark:border-slate-700 bg-slate-50 dark:bg-slate-950 focus:outline-none focus:ring-2 focus:ring-teal-500"
              />
            </div>
            <div>
              <label className="block text-xs font-medium mb-1" htmlFor="rx-hdr-doctor">
                {t.rxHeaderDoctorNameLabel}
              </label>
              <input
                id="rx-hdr-doctor"
                type="text"
                value={resolvedHeader.doctorName}
                onChange={(e) => updateHeaderField('doctorName', e.target.value)}
                className="w-full px-2.5 py-1.5 text-sm rounded-lg border border-slate-300 dark:border-slate-700 bg-slate-50 dark:bg-slate-950 focus:outline-none focus:ring-2 focus:ring-teal-500"
              />
            </div>
            <div>
              <label className="block text-xs font-medium mb-1" htmlFor="rx-hdr-reg">
                {t.doctorRegNoLabel}
              </label>
              <input
                id="rx-hdr-reg"
                type="text"
                value={resolvedHeader.doctorRegNo}
                placeholder={t.doctorRegNoPlaceholder}
                onChange={(e) => updateHeaderField('doctorRegNo', e.target.value)}
                className="w-full px-2.5 py-1.5 text-sm rounded-lg border border-slate-300 dark:border-slate-700 bg-slate-50 dark:bg-slate-950 focus:outline-none focus:ring-2 focus:ring-teal-500"
              />
            </div>
            <div>
              <label className="block text-xs font-medium mb-1" htmlFor="rx-hdr-date">
                {t.rxDateFieldLabel}
              </label>
              <input
                id="rx-hdr-date"
                type="date"
                value={resolvedHeader.visitDate}
                onChange={(e) => updateHeaderField('visitDate', e.target.value)}
                className="w-full px-2.5 py-1.5 text-sm font-mono tabular-nums rounded-lg border border-slate-300 dark:border-slate-700 bg-slate-50 dark:bg-slate-950 focus:outline-none focus:ring-2 focus:ring-teal-500"
              />
            </div>
            <div>
              <label className="block text-xs font-medium mb-1" htmlFor="rx-hdr-phone">
                {t.clinicPhoneLabel}
              </label>
              <input
                id="rx-hdr-phone"
                type="text"
                value={resolvedHeader.phone}
                onChange={(e) => updateHeaderField('phone', e.target.value)}
                className="w-full px-2.5 py-1.5 text-sm tabular-nums rounded-lg border border-slate-300 dark:border-slate-700 bg-slate-50 dark:bg-slate-950 focus:outline-none focus:ring-2 focus:ring-teal-500"
              />
            </div>
            <div>
              <label className="block text-xs font-medium mb-1" htmlFor="rx-hdr-address">
                {t.clinicAddressLabel}
              </label>
              <input
                id="rx-hdr-address"
                type="text"
                value={resolvedHeader.address}
                onChange={(e) => updateHeaderField('address', e.target.value)}
                className="w-full px-2.5 py-1.5 text-sm rounded-lg border border-slate-300 dark:border-slate-700 bg-slate-50 dark:bg-slate-950 focus:outline-none focus:ring-2 focus:ring-teal-500"
              />
            </div>
            <div className="sm:col-span-2">
              <label className="block text-xs font-medium mb-1" htmlFor="rx-hdr-extra">
                {t.rxHeaderExtraLabel}
              </label>
              <input
                id="rx-hdr-extra"
                type="text"
                value={resolvedHeader.extraDetails}
                placeholder={t.rxHeaderExtraPlaceholder}
                onChange={(e) => updateHeaderField('extraDetails', e.target.value)}
                className="w-full px-2.5 py-1.5 text-sm rounded-lg border border-slate-300 dark:border-slate-700 bg-slate-50 dark:bg-slate-950 focus:outline-none focus:ring-2 focus:ring-teal-500"
              />
            </div>
            <div className="sm:col-span-2 lg:col-span-4 pt-2 border-t border-slate-200 dark:border-slate-800 space-y-2">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <label className="block text-xs font-medium" htmlFor="rx-hdr-footer-note">
                  {t.rxFooterNoteLabel}
                </label>
                <div className="flex flex-wrap items-center gap-1.5">
                  {CLINIC_RX_NOTE_PRESETS.map((preset) => (
                    <button
                      key={preset.id}
                      type="button"
                      onClick={() =>
                        updateHeaderField('footerNote', lang === 'mr' ? preset.textMr : preset.textEn)
                      }
                      className="px-2 py-0.5 text-[11px] font-medium rounded border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-950 hover:border-teal-500 text-slate-700 dark:text-slate-300"
                    >
                      {lang === 'mr' ? preset.labelMr : preset.labelEn}
                    </button>
                  ))}
                </div>
              </div>
              <textarea
                id="rx-hdr-footer-note"
                rows={2}
                value={resolvedHeader.footerNote}
                placeholder={t.rxFooterNotePlaceholder}
                onChange={(e) => updateHeaderField('footerNote', e.target.value)}
                className="w-full px-2.5 py-1.5 text-sm rounded-lg border border-slate-300 dark:border-slate-700 bg-slate-50 dark:bg-slate-950 focus:outline-none focus:ring-2 focus:ring-teal-500"
              />
            </div>
            <div className="sm:col-span-2 lg:col-span-4 pt-2 border-t border-slate-200 dark:border-slate-800">
              <SignaturePadField
                lang={lang}
                value={resolvedHeader.signatureDataUrl}
                onChange={(dataUrl) => updateHeaderField('signatureDataUrl', dataUrl)}
                api={api}
                onError={(msg) => showToast(msg, 'error')}
                compact
                idPrefix="consult-hdr-sig"
              />
            </div>
          </div>
        </div>
      )}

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

            {completedEditableQueue.length > 0 && (
              <div className="mt-4 pt-3 border-t border-slate-200 dark:border-slate-800 space-y-2">
                <h3 className="text-xs font-semibold text-slate-500 dark:text-slate-400">
                  {t.completedEditableQueueTitle}
                </h3>
                <div className="space-y-1.5">
                  {completedEditableQueue.map((entry) => {
                    const isSelected = activePatient?.id === entry.id;
                    return (
                      <button
                        key={entry.id}
                        type="button"
                        onClick={() => handleSelectPatient(entry)}
                        className={`w-full text-left px-3 py-2 rounded-lg border transition-colors flex items-center justify-between gap-2 ${
                          isSelected
                            ? 'bg-teal-50 dark:bg-teal-950/50 border-teal-500 text-teal-950 dark:text-teal-100'
                            : 'bg-slate-50 dark:bg-slate-950 border-slate-200 dark:border-slate-800 hover:bg-slate-100 dark:hover:bg-slate-800'
                        }`}
                      >
                        <div className="min-w-0">
                          <div className="font-medium text-xs truncate">
                            #{entry.token_number} · {entry.full_name}
                          </div>
                        </div>
                        <span className="text-[11px] font-medium text-emerald-700 dark:text-emerald-400 shrink-0">
                          {t.edit}
                        </span>
                      </button>
                    );
                  })}
                </div>
              </div>
            )}
          </div>

          <PatientMedicalHistory
            lang={lang}
            api={api}
            selectedPatient={historyPatient}
            patients={patientsList}
            onSelectPatient={(p) => setHistoryPatient(p)}
            refreshKey={historyRefreshKey}
            onLoadVisitMeds={activePatient ? handleCopyVisitMeds : undefined}
            onPreviewVisit={(visit, profile, meds) => {
              setPreviewSnapshot({
                patient: {
                  full_name: profile?.full_name || '',
                  age: profile?.age ?? '',
                  gender: profile?.gender || '',
                  mobile: profile?.mobile || '',
                  token_number: visit.token_number || '-',
                },
                vitals: {
                  bp: visit.bp || '',
                  pulse: visit.pulse || '',
                  temp: visit.temp || '',
                  weight: visit.weight || '',
                  spo2: visit.spo2 || '',
                },
                diagnosis: visit.diagnosis || '',
                rxMedicines: meds || [],
                advice: visit.advice || '',
                rxNote: visit.rx_note || '',
                followupDays: Number(visit.followup_days) || 0,
                header: resolveRxHeaderConfig({
                  config,
                  override: headerOverride,
                  lang,
                  fallbackDate: visit.visit_date || resolvedHeader.visitDate,
                }),
              });
              setShowRxPreview(true);
            }}
          />
        </div>

        {/* Right column: Consultation Editor */}
        <div className="lg:col-span-8 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-5 space-y-6">
          {lastSavedRx && (
            <div
              data-testid="post-save-rx-banner"
              className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 p-4 rounded-xl bg-teal-50 dark:bg-teal-950/40 border border-teal-200 dark:border-teal-800"
            >
              <div className="flex items-start gap-3 min-w-0">
                <CheckCircle2 className="w-5 h-5 text-teal-600 dark:text-teal-400 shrink-0 mt-0.5" />
                <div className="min-w-0">
                  <div className="text-sm font-bold text-teal-900 dark:text-teal-100">
                    {t.rxCreatedBannerTitle} — #{lastSavedRx.patient?.token_number} {lastSavedRx.patient?.full_name}
                  </div>
                  <p className="text-xs text-teal-700 dark:text-teal-300 mt-0.5">
                    {t.rxCreatedBannerDesc} ({lastSavedRx.header?.visitDate || resolvedHeader.visitDate} ·{' '}
                    {lastSavedRx.rxMedicines?.length || 0} {t.medsCountUnit})
                  </p>
                </div>
              </div>
              <div className="flex items-center gap-2 shrink-0">
                <button
                  type="button"
                  data-testid="post-save-preview-btn"
                  onClick={() => {
                    setPreviewSnapshot(lastSavedRx);
                    setShowRxPreview(true);
                  }}
                  className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-semibold rounded-lg bg-teal-600 hover:bg-teal-700 text-white whitespace-nowrap"
                >
                  <Eye className="w-4 h-4" />
                  <span>{t.previewSavedRxBtn}</span>
                </button>
                <button
                  type="button"
                  aria-label={t.close}
                  onClick={() => setLastSavedRx(null)}
                  className="p-1.5 rounded-lg text-teal-700 dark:text-teal-300 hover:bg-teal-100 dark:hover:bg-teal-900/50"
                >
                  <X className="w-4 h-4" />
                </button>
              </div>
            </div>
          )}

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

              {rxLocked && (
                <div className="flex items-center gap-2 px-3.5 py-2.5 rounded-lg bg-amber-50 dark:bg-amber-950/40 border border-amber-200 dark:border-amber-800 text-xs font-semibold text-amber-800 dark:text-amber-200">
                  <AlertTriangle className="w-4 h-4 shrink-0" />
                  <span>{t.rxLockedBanner}</span>
                </div>
              )}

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
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <h3 className="text-sm font-semibold">{t.rxBuilderTitle}</h3>
                  <button
                    type="button"
                    onClick={() => setShowSaveTemplate((v) => !v)}
                    className="inline-flex items-center gap-1.5 px-2.5 py-1 text-xs font-medium rounded-lg border border-teal-300 dark:border-teal-800 text-teal-700 dark:text-teal-300 hover:bg-teal-50 dark:hover:bg-teal-950/40 whitespace-nowrap"
                  >
                    <BookmarkPlus className="w-3.5 h-3.5" />
                    <span>{t.saveAsTemplateBtn}</span>
                  </button>
                </div>

                {/* Frequently Used Prescriptions (1-Click Templates) */}
                <div
                  data-testid="rx-templates-panel"
                  className="p-3 rounded-lg bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800 space-y-2.5"
                >
                  <div className="flex items-center justify-between gap-2">
                    <div className="flex items-center gap-1.5 text-xs font-semibold text-slate-700 dark:text-slate-200">
                      <FileText className="w-3.5 h-3.5 text-teal-600 dark:text-teal-400" />
                      <span>{t.rxTemplatesTitle}</span>
                    </div>
                    <span className="text-[11px] text-slate-500 dark:text-slate-400">
                      {t.rxTemplateOneClickHint}
                    </span>
                  </div>

                  {showSaveTemplate && (
                    <div className="flex flex-col sm:flex-row gap-2 pt-1">
                      <input
                        type="text"
                        aria-label={t.templateNamePlaceholder}
                        value={templateName}
                        onChange={(e) => setTemplateName(e.target.value)}
                        placeholder={t.templateNamePlaceholder}
                        className="flex-1 px-2.5 py-1.5 text-xs rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 focus:outline-none focus:ring-2 focus:ring-teal-500"
                      />
                      <div className="flex items-center gap-1.5 shrink-0">
                        <button
                          type="button"
                          disabled={savingTemplate}
                          onClick={handleSaveTemplate}
                          className="px-3 py-1.5 text-xs font-semibold rounded-lg bg-teal-600 hover:bg-teal-700 text-white disabled:opacity-60 whitespace-nowrap"
                        >
                          {t.saveTemplateBtn}
                        </button>
                        <button
                          type="button"
                          onClick={() => {
                            setShowSaveTemplate(false);
                            setTemplateName('');
                          }}
                          className="px-2.5 py-1.5 text-xs font-medium rounded-lg border border-slate-300 dark:border-slate-700 hover:bg-slate-100 dark:hover:bg-slate-800 whitespace-nowrap"
                        >
                          {t.cancel}
                        </button>
                      </div>
                    </div>
                  )}

                  {rxTemplates.length === 0 ? (
                    <p className="text-xs text-slate-500 dark:text-slate-400">{t.noRxTemplates}</p>
                  ) : (
                    <div className="flex flex-wrap gap-2">
                      {rxTemplates.map((tpl) => {
                        const medCount = parseMedicinesJson(tpl.medicines_json).length;
                        return (
                          <div
                            key={tpl.id}
                            className="inline-flex items-center rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 overflow-hidden"
                          >
                            <button
                              type="button"
                              onClick={() => handleApplyTemplate(tpl)}
                              className="px-2.5 py-1.5 text-left hover:bg-teal-50 dark:hover:bg-teal-950/40 transition-colors"
                            >
                              <div className="text-xs font-semibold text-slate-800 dark:text-slate-100 leading-tight">
                                {tpl.name}
                              </div>
                              <div className="text-[11px] text-slate-500 dark:text-slate-400 tabular-nums">
                                {medCount} {t.medsCountUnit}
                                {tpl.diagnosis ? ` · ${tpl.diagnosis}` : ''}
                              </div>
                            </button>
                            <button
                              type="button"
                              aria-label={`${t.delete} ${tpl.name}`}
                              onClick={() => handleDeleteTemplate(tpl.id)}
                              className="px-2 py-2 text-slate-400 hover:text-red-600 dark:hover:text-red-400 hover:bg-red-50 dark:hover:bg-red-950/30 border-l border-slate-200 dark:border-slate-800 self-stretch flex items-center"
                            >
                              <Trash2 className="w-3.5 h-3.5" />
                            </button>
                          </div>
                        );
                      })}
                    </div>
                  )}
                </div>

                <div className="grid grid-cols-1 md:grid-cols-12 gap-2 items-start">
                  <div className="md:col-span-5">
                    <MedicineAutocompleteInput
                      value={medSearch}
                      onChange={setMedSearch}
                      onSelectSuggestion={handleSelectInventorySuggestion}
                      onQuickAddSuggestion={handleQuickAddInventorySuggestion}
                      onEnterWithNoHighlight={() => handleAddMedicine()}
                      inventory={medicinesInventory}
                      templates={rxTemplates}
                      timingLabel={timingLabel}
                      t={t}
                    />
                  </div>
                  <div className="md:col-span-2">
                    <input
                      id="rx-dosage"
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
                      id="rx-timing"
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
                      id="rx-duration"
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
                      data-testid="rx-add-medicine-btn"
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
                  {filteredSuggestions.map((s) => (
                    <button
                      key={s.medicine.id}
                      type="button"
                      onClick={() => handleQuickAddInventorySuggestion(s)}
                      className="inline-flex items-center gap-1.5 px-2.5 py-1 text-xs rounded-md border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-950 hover:border-teal-500 text-slate-700 dark:text-slate-300"
                    >
                      <span>+ {s.name}</span>
                      <span className="font-mono text-[10px] text-slate-500 dark:text-slate-400">
                        {s.suggestedDosage}
                      </span>
                      <span
                        className={`font-mono text-[10px] tabular-nums ${
                          s.stockStatus === 'out_of_stock' || s.stockStatus === 'expired'
                            ? 'text-red-600 dark:text-red-400'
                            : s.stockStatus === 'low_stock' || s.stockStatus === 'expiring_soon'
                            ? 'text-amber-600 dark:text-amber-400'
                            : 'text-emerald-600 dark:text-emerald-400'
                        }`}
                      >
                        ({s.stockQty})
                      </span>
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
                          <th className="px-3 py-2 text-center">{t.dispenseFromClinicLabel}</th>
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
                              {item.duration_days} d ({item.qty || 1})
                            </td>
                            <td className="px-3 py-2 text-center">
                              <input
                                type="checkbox"
                                aria-label={`${t.dispenseFromClinicLabel} ${item.medicine_name}`}
                                checked={item.dispense_from_clinic !== false}
                                onChange={(e) =>
                                  setRxMedicines((prev) =>
                                    prev.map((m, i) =>
                                      i === idx ? { ...m, dispense_from_clinic: e.target.checked } : m
                                    )
                                  )
                                }
                                className="h-4 w-4 rounded border-slate-300 text-teal-600 focus:ring-teal-500"
                              />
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
                    <div className="px-3 py-2 bg-slate-50 dark:bg-slate-950 border-t border-slate-200 dark:border-slate-800 flex items-center justify-between text-xs">
                      <span className="text-slate-500 dark:text-slate-400">{t.rxEstimatedMedChargesLabel}</span>
                      <span className="font-mono font-semibold tabular-nums text-teal-700 dark:text-teal-300">
                        {formatCurrencyINR(estimatedMedCharges)}
                      </span>
                    </div>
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

              {/* Suitable Clinic Prescription Note */}
              <div className="space-y-2">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <label className="block text-sm font-medium" htmlFor="rx-note">
                    {t.rxNoteLabel}
                  </label>
                  <div className="flex flex-wrap items-center gap-1.5">
                    <span className="text-[11px] text-slate-500 dark:text-slate-400">
                      {t.rxNoteQuickInsertLabel}
                    </span>
                    {CLINIC_RX_NOTE_PRESETS.map((preset) => (
                      <button
                        key={preset.id}
                        type="button"
                        onClick={() => setRxNote(lang === 'mr' ? preset.textMr : preset.textEn)}
                        className="px-2 py-0.5 text-[11px] font-medium rounded border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-950 hover:border-teal-500 text-slate-700 dark:text-slate-300"
                      >
                        {lang === 'mr' ? preset.labelMr : preset.labelEn}
                      </button>
                    ))}
                  </div>
                </div>
                <textarea
                  id="rx-note"
                  rows={2}
                  value={rxNote}
                  onChange={(e) => setRxNote(e.target.value)}
                  placeholder={t.rxNotePlaceholder}
                  className="w-full px-3 py-2 text-sm rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 focus:outline-none focus:ring-2 focus:ring-teal-500"
                />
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
                        rxNote: rxNote.trim(),
                        followupDays: Number(followupDays) || 0,
                        header: { ...resolvedHeader },
                      });
                      setShowRxPreview(true);
                    }}
                    className="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-medium rounded-lg border border-slate-300 dark:border-slate-700 hover:bg-slate-100 dark:hover:bg-slate-800 whitespace-nowrap"
                  >
                    <Eye className="w-3.5 h-3.5" />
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
                    disabled={saving || rxLocked}
                    onClick={() => handleSaveConsultation(true)}
                    className="inline-flex items-center gap-1.5 px-4 py-2 text-sm font-medium rounded-lg border border-teal-600 text-teal-700 dark:text-teal-300 hover:bg-teal-50 dark:hover:bg-teal-950/40 disabled:opacity-50 whitespace-nowrap"
                  >
                    <Printer className="w-4 h-4" />
                    <span>{t.saveAndPrintBtn}</span>
                  </button>
                  <button
                    type="button"
                    disabled={saving || rxLocked}
                    onClick={() => handleSaveConsultation(false)}
                    className="inline-flex items-center gap-1.5 px-5 py-2 text-sm font-semibold rounded-lg bg-teal-600 hover:bg-teal-700 text-white disabled:opacity-50 whitespace-nowrap"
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
        <div
          role="dialog"
          aria-modal="true"
          aria-labelledby="rx-preview-modal-title"
          className="fixed inset-0 z-50 bg-slate-950/70 flex items-center justify-center p-4 overflow-y-auto"
        >
          <div className="max-w-2xl w-full bg-white text-slate-900 rounded-2xl p-6 sm:p-8 space-y-5 shadow-xl my-auto">
            <div className="flex flex-wrap items-center justify-between gap-2 no-print border-b border-slate-200 pb-3">
              <h3 id="rx-preview-modal-title" className="font-bold text-base">
                {t.rxPreviewTitle}
              </h3>
              <div className="flex flex-wrap items-center gap-2">
                <button
                  type="button"
                  onClick={() => setEditInPreview((v) => !v)}
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded-lg border border-slate-300 hover:bg-slate-100"
                >
                  <SlidersHorizontal className="w-3.5 h-3.5" />
                  <span>{editInPreview ? t.hideHeaderInPreviewBtn : t.editHeaderInPreviewBtn}</span>
                </button>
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
                    api.savePrescriptionPdf(`Rx-${previewSnapshot.patient.full_name}-${modalHeader.visitDate || getTodayIsoDate()}`)
                  }
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded-lg border border-slate-300 hover:bg-slate-100"
                >
                  <FileDown className="w-3.5 h-3.5" />
                  <span>{t.savePdfBtn}</span>
                </button>
                <button
                  type="button"
                  aria-label={t.close}
                  onClick={() => {
                    setShowRxPreview(false);
                    setEditInPreview(false);
                  }}
                  className="p-1.5 rounded-lg hover:bg-slate-100"
                >
                  <X className="w-4 h-4" />
                </button>
              </div>
            </div>

            {editInPreview && (
              <div className="no-print grid grid-cols-1 sm:grid-cols-2 gap-2.5 p-3 rounded-lg bg-slate-50 border border-slate-200 text-xs">
                <div>
                  <label className="block font-medium text-slate-600 mb-1" htmlFor="modal-hdr-clinic">
                    {t.rxHeaderClinicNameLabel}
                  </label>
                  <input
                    id="modal-hdr-clinic"
                    type="text"
                    value={modalHeader.clinicName}
                    onChange={(e) => updateHeaderField('clinicName', e.target.value)}
                    className="w-full px-2.5 py-1.5 rounded border border-slate-300 bg-white"
                  />
                </div>
                <div>
                  <label className="block font-medium text-slate-600 mb-1" htmlFor="modal-hdr-doctor">
                    {t.rxHeaderDoctorNameLabel}
                  </label>
                  <input
                    id="modal-hdr-doctor"
                    type="text"
                    value={modalHeader.doctorName}
                    onChange={(e) => updateHeaderField('doctorName', e.target.value)}
                    className="w-full px-2.5 py-1.5 rounded border border-slate-300 bg-white"
                  />
                </div>
                <div>
                  <label className="block font-medium text-slate-600 mb-1" htmlFor="modal-hdr-reg">
                    {t.doctorRegNoLabel}
                  </label>
                  <input
                    id="modal-hdr-reg"
                    type="text"
                    value={modalHeader.doctorRegNo}
                    onChange={(e) => updateHeaderField('doctorRegNo', e.target.value)}
                    className="w-full px-2.5 py-1.5 rounded border border-slate-300 bg-white"
                  />
                </div>
                <div>
                  <label className="block font-medium text-slate-600 mb-1" htmlFor="modal-hdr-date">
                    {t.rxDateFieldLabel}
                  </label>
                  <input
                    id="modal-hdr-date"
                    type="date"
                    value={modalHeader.visitDate}
                    onChange={(e) => updateHeaderField('visitDate', e.target.value)}
                    className="w-full px-2.5 py-1.5 font-mono tabular-nums rounded border border-slate-300 bg-white"
                  />
                </div>
                <div className="sm:col-span-2">
                  <label className="block font-medium text-slate-600 mb-1" htmlFor="modal-hdr-extra">
                    {t.rxHeaderExtraLabel}
                  </label>
                  <input
                    id="modal-hdr-extra"
                    type="text"
                    value={modalHeader.extraDetails}
                    placeholder={t.rxHeaderExtraPlaceholder}
                    onChange={(e) => updateHeaderField('extraDetails', e.target.value)}
                    className="w-full px-2.5 py-1.5 rounded border border-slate-300 bg-white"
                  />
                </div>
                <div className="sm:col-span-2">
                  <label className="block font-medium text-slate-600 mb-1" htmlFor="modal-hdr-footer-note">
                    {t.rxFooterNoteLabel}
                  </label>
                  <input
                    id="modal-hdr-footer-note"
                    type="text"
                    value={modalHeader.footerNote}
                    placeholder={t.rxFooterNotePlaceholder}
                    onChange={(e) => updateHeaderField('footerNote', e.target.value)}
                    className="w-full px-2.5 py-1.5 rounded border border-slate-300 bg-white"
                  />
                </div>
              </div>
            )}

            {/* Letterhead */}
            <div
              data-testid="rx-preview-letterhead"
              className="flex items-start justify-between gap-4 border-b-2 border-teal-600 pb-4"
            >
              <div className="flex items-start gap-3">
                {config?.logo_data_url && (
                  <img
                    src={config.logo_data_url}
                    alt={modalHeader.clinicName}
                    className="w-14 h-14 object-contain shrink-0"
                  />
                )}
                <div>
                  <h2 className="text-xl font-bold text-teal-800">{modalHeader.clinicName}</h2>
                  <p className="text-sm font-medium text-slate-700">
                    {modalHeader.doctorName}
                    {modalHeader.doctorRegNo ? ` · ${modalHeader.doctorRegNo}` : ''}
                  </p>
                  {(modalHeader.address || modalHeader.phone) && (
                    <p className="text-xs text-slate-500">
                      {modalHeader.address}
                      {modalHeader.address && modalHeader.phone ? ' · ' : ''}
                      {modalHeader.phone}
                    </p>
                  )}
                  {modalHeader.extraDetails && (
                    <p className="text-xs font-medium text-teal-700 mt-1">{modalHeader.extraDetails}</p>
                  )}
                </div>
              </div>
              <div className="text-right text-xs text-slate-500 shrink-0">
                <div className="font-semibold text-slate-700">{t.rxLetterheadReg}</div>
                <div className="tabular-nums mt-0.5 font-medium text-slate-700">
                  {t.rxDateLabel}: {modalHeader.visitDate}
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

            {(() => {
              const noteDisplay = resolvePrescriptionNoteDisplay({
                visitNote: previewSnapshot.rxNote,
                clinicFooterNote: modalHeader.footerNote,
                lang,
                useDefaultFallback: true,
              });
              return (
                <>
                  {noteDisplay.primaryNote && (
                    <div
                      data-testid="rx-preview-note"
                      className="rounded-lg bg-slate-50 border border-slate-200 px-3.5 py-2.5 text-xs text-slate-700 space-y-1"
                    >
                      <div className="font-semibold text-slate-800">{t.rxNotePreviewHeading}</div>
                      <p className="leading-relaxed">{noteDisplay.primaryNote}</p>
                      {noteDisplay.clinicDisclaimer && (
                        <p className="text-[11px] text-slate-500 pt-0.5 border-t border-slate-200">
                          {noteDisplay.clinicDisclaimer}
                        </p>
                      )}
                    </div>
                  )}

                  <div className="pt-5 flex items-end justify-between gap-4 text-xs text-slate-600 border-t border-slate-200">
                    <div>
                      {previewSnapshot.followupDays > 0 && (
                        <span className="font-semibold text-slate-800">
                          {t.followupDaysLabel}: {previewSnapshot.followupDays}
                        </span>
                      )}
                    </div>
                    <div data-testid="rx-preview-signature" className="text-right ml-auto">
                      {modalHeader.signatureDataUrl ? (
                        <img
                          src={modalHeader.signatureDataUrl}
                          alt={t.rxDoctorSignature}
                          data-testid="rx-preview-signature-img"
                          className="h-12 max-w-[190px] object-contain ml-auto mb-1"
                        />
                      ) : (
                        <div className="w-36 border-b border-slate-400 ml-auto mb-2 h-6" />
                      )}
                      <div className="font-bold text-slate-900">{modalHeader.doctorName}</div>
                      {modalHeader.doctorRegNo && (
                        <div className="text-[11px] text-slate-500">{modalHeader.doctorRegNo}</div>
                      )}
                      <div className="text-[11px] text-slate-500">
                        {modalHeader.signatureDataUrl ? t.rxSignedLabel : t.rxDoctorSignature}
                      </div>
                    </div>
                  </div>
                </>
              );
            })()}
          </div>
        </div>
      )}
    </div>
  );
}
