import React, { useEffect, useState } from 'react';
import { Receipt, IndianRupee, Banknote, Smartphone, Printer, X, CheckCircle2, Ban } from 'lucide-react';
import { translations } from '../i18n/translations';
import { calculateBillTotal, formatCurrencyINR, parseMedicinesJson } from '../utils/clinicLogic';

export default function BillingCounter({ lang, config, api, currentUser, onQueueChange, showToast }) {
  const t = translations[lang] || translations.en;

  const [pendingBills, setPendingBills] = useState([]);
  const [settledData, setSettledData] = useState({
    bills: [],
    summary: { totalCollected: 0, cashCollected: 0, upiCollected: 0, billsCount: 0 },
  });
  const [selectedPending, setSelectedPending] = useState(null);
  const [consultFee, setConsultFee] = useState(300);
  const [medicineCharges, setMedicineCharges] = useState(0);
  const [discount, setDiscount] = useState(0);
  const [paymentMode, setPaymentMode] = useState('Cash');
  const [receiptModal, setReceiptModal] = useState(null);
  const [voidTarget, setVoidTarget] = useState(null);
  const [voidReason, setVoidReason] = useState('');
  const [voiding, setVoiding] = useState(false);

  const loadData = async () => {
    const [pending, settled] = await Promise.all([
      api.getPendingBills(),
      api.getTodayBillsAndSummary(),
    ]);
    const safePending = Array.isArray(pending) ? pending : [];
    setPendingBills(safePending);
    setSettledData(
      settled && !settled.error && Array.isArray(settled.bills)
        ? settled
        : { bills: [], summary: { totalCollected: 0, cashCollected: 0, upiCollected: 0, billsCount: 0 } }
    );
    if (safePending.length > 0 && !selectedPending) {
      selectItem(safePending[0]);
    }
  };

  useEffect(() => {
    loadData();
  }, [api]);

  useEffect(() => {
    if (!receiptModal) return undefined;
    const onKeyDown = (e) => {
      if (e.key === 'Escape') setReceiptModal(null);
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [receiptModal]);

  const selectItem = (item) => {
    setSelectedPending(item);
    setConsultFee(Number(item.default_consult_fee ?? config?.consult_fee ?? 300));
    setMedicineCharges(Number(item.medicine_charges ?? 0));
    setDiscount(0);
  };

  const billTotals = calculateBillTotal(consultFee, medicineCharges, discount);

  const handleCollect = async (e) => {
    e.preventDefault();
    if (!selectedPending) return;
    const subtotal = Math.max(0, Number(consultFee) || 0) + Math.max(0, Number(medicineCharges) || 0);
    const rawDisc = Number(discount) || 0;
    if (rawDisc < 0 || rawDisc > subtotal) {
      showToast(t.invalidDiscountError, 'error');
      return;
    }
    const res = await api.createBill({
      queue_id: selectedPending.queue_id,
      prescription_id: selectedPending.prescription_id,
      patient_id: selectedPending.patient_id,
      consult_fee: billTotals.consultationFee,
      medicine_charges: billTotals.medicineCharges,
      discount: billTotals.discount,
      payment_mode: paymentMode,
    });
    if (!res || res.error || res.ok === false || !res.bill) {
      if (res?.error === 'DUPLICATE_BILL') {
        showToast(t.duplicateBillError, 'error');
        await loadData();
      } else if (res?.error === 'INVALID_DISCOUNT') {
        showToast(t.invalidDiscountError, 'error');
      } else {
        showToast(t.genericSaveError, 'error');
      }
      return;
    }
    if (res.queueState && !res.queueState.error) {
      onQueueChange(res.queueState);
    }
    showToast(t.billSavedToast, 'success');
    setReceiptModal(res.bill);
    setSelectedPending(null);
    await loadData();
  };

  const handleConfirmVoid = async (e) => {
    e.preventDefault();
    if (!voidTarget || !voidReason.trim()) return;
    setVoiding(true);
    try {
      const res = await api.voidBill?.(voidTarget.id, voidReason.trim());
      if (res?.ok) {
        if (res.queueState && !res.queueState.error) {
          onQueueChange(res.queueState);
        }
        showToast(t.billVoidedToast, 'info');
        setVoidTarget(null);
        setVoidReason('');
        await loadData();
      } else {
        showToast(t.genericSaveError, 'error');
      }
    } finally {
      setVoiding(false);
    }
  };

  const clinicTitle =
    lang === 'mr' ? config?.clinic_name_mr || config?.clinic_name_en : config?.clinic_name_en;

  return (
    <div className="space-y-6">
      <div>
        <h1 className="text-xl font-bold tracking-tight">{t.billingTitle}</h1>
        <p className="text-sm text-slate-500 dark:text-slate-400">{t.billingSubtitle}</p>
      </div>

      {/* Today's Collection Summary */}
      <div className="grid grid-cols-2 lg:grid-cols-4 gap-4">
        <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-4">
          <div className="flex items-center justify-between text-xs text-slate-500 dark:text-slate-400">
            <span>{t.totalCollectedLabel}</span>
            <IndianRupee className="w-4 h-4 text-teal-600 dark:text-teal-400" />
          </div>
          <div className="text-2xl font-bold font-mono tabular-nums mt-1 text-teal-600 dark:text-teal-400">
            {formatCurrencyINR(settledData.summary.totalCollected)}
          </div>
        </div>

        <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-4">
          <div className="flex items-center justify-between text-xs text-slate-500 dark:text-slate-400">
            <span>{t.cashCollectedLabel}</span>
            <Banknote className="w-4 h-4 text-emerald-600 dark:text-emerald-400" />
          </div>
          <div className="text-2xl font-bold font-mono tabular-nums mt-1">
            {formatCurrencyINR(settledData.summary.cashCollected)}
          </div>
        </div>

        <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-4">
          <div className="flex items-center justify-between text-xs text-slate-500 dark:text-slate-400">
            <span>{t.upiCollectedLabel}</span>
            <Smartphone className="w-4 h-4 text-sky-600 dark:text-sky-400" />
          </div>
          <div className="text-2xl font-bold font-mono tabular-nums mt-1">
            {formatCurrencyINR(settledData.summary.upiCollected)}
          </div>
        </div>

        <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-4">
          <div className="flex items-center justify-between text-xs text-slate-500 dark:text-slate-400">
            <span>{t.billsCountLabel}</span>
            <Receipt className="w-4 h-4 text-slate-500" />
          </div>
          <div className="text-2xl font-bold font-mono tabular-nums mt-1">
            {settledData.summary.billsCount}
          </div>
        </div>
      </div>

      <div className="grid grid-cols-1 lg:grid-cols-12 gap-6 items-start">
        {/* Pending Bills */}
        <div className="lg:col-span-5 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-5 space-y-3">
          <h2 className="font-semibold text-base">{t.pendingBillsTitle}</h2>
          {pendingBills.length === 0 ? (
            <p className="text-sm text-slate-500 dark:text-slate-400 py-6 text-center">
              {t.noPendingBills}
            </p>
          ) : (
            <div className="space-y-2">
              {pendingBills.map((item) => {
                const active = selectedPending?.queue_id === item.queue_id;
                return (
                  <button
                    key={item.queue_id}
                    type="button"
                    onClick={() => selectItem(item)}
                    className={`w-full text-left p-3 rounded-lg border transition-colors flex items-center justify-between ${
                      active
                        ? 'bg-teal-50 dark:bg-teal-950/50 border-teal-500'
                        : 'bg-slate-50 dark:bg-slate-950 border-slate-200 dark:border-slate-800 hover:bg-slate-100 dark:hover:bg-slate-800'
                    }`}
                  >
                    <div>
                      <div className="font-semibold text-sm">
                        #{item.token_number} · {item.full_name}
                      </div>
                      <div className="text-xs text-slate-500 dark:text-slate-400">
                        {item.diagnosis || item.complaint || item.mobile}
                      </div>
                    </div>
                    <span className="font-mono font-semibold text-sm tabular-nums text-teal-700 dark:text-teal-400">
                      {formatCurrencyINR(
                        Number(item.default_consult_fee) + Number(item.medicine_charges)
                      )}
                    </span>
                  </button>
                );
              })}
            </div>
          )}
        </div>

        {/* Bill Breakdown Form */}
        <form
          onSubmit={handleCollect}
          className="lg:col-span-7 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-5 space-y-4"
        >
          <h2 className="font-semibold text-base border-b border-slate-200 dark:border-slate-800 pb-3">
            {t.collectPaymentTitle}
          </h2>

          {!selectedPending ? (
            <p className="text-sm text-slate-500 dark:text-slate-400 py-8 text-center">
              {t.selectBillPrompt}
            </p>
          ) : (
            <>
              <div className="text-sm font-semibold">
                #{selectedPending.token_number} · {selectedPending.full_name} ({selectedPending.mobile})
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                <div>
                  <label htmlFor="bill-consult" className="block text-xs font-medium mb-1">
                    {t.consultFeeField}
                  </label>
                  <input
                    id="bill-consult"
                    type="number"
                    min="0"
                    value={consultFee}
                    onChange={(e) => setConsultFee(Number(e.target.value))}
                    className="w-full px-3 py-2 text-sm font-mono tabular-nums rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950"
                  />
                </div>
                <div>
                  <label htmlFor="bill-meds" className="block text-xs font-medium mb-1">
                    {t.medicineChargeField}
                  </label>
                  <input
                    id="bill-meds"
                    type="number"
                    min="0"
                    value={medicineCharges}
                    onChange={(e) => setMedicineCharges(Number(e.target.value))}
                    className="w-full px-3 py-2 text-sm font-mono tabular-nums rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950"
                  />
                </div>
                <div>
                  <label htmlFor="bill-discount" className="block text-xs font-medium mb-1">
                    {t.discountField}
                  </label>
                  <input
                    id="bill-discount"
                    type="number"
                    min="0"
                    value={discount}
                    onChange={(e) => setDiscount(Number(e.target.value))}
                    className="w-full px-3 py-2 text-sm font-mono tabular-nums rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950"
                  />
                </div>
              </div>

              <div>
                <span className="block text-xs font-medium mb-1.5">{t.paymentModeLabel}</span>
                <div className="grid grid-cols-2 gap-3">
                  <button
                    type="button"
                    onClick={() => setPaymentMode('Cash')}
                    className={`py-2.5 px-4 text-sm font-medium rounded-lg border flex items-center justify-center gap-2 ${
                      paymentMode === 'Cash'
                        ? 'bg-teal-600 text-white border-teal-600'
                        : 'bg-slate-50 dark:bg-slate-950 border-slate-300 dark:border-slate-700'
                    }`}
                  >
                    <Banknote className="w-4 h-4" />
                    <span>{t.paymentCash}</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => setPaymentMode('UPI / Card')}
                    className={`py-2.5 px-4 text-sm font-medium rounded-lg border flex items-center justify-center gap-2 ${
                      paymentMode === 'UPI / Card'
                        ? 'bg-teal-600 text-white border-teal-600'
                        : 'bg-slate-50 dark:bg-slate-950 border-slate-300 dark:border-slate-700'
                    }`}
                  >
                    <Smartphone className="w-4 h-4" />
                    <span>{t.paymentUpiCard}</span>
                  </button>
                </div>
              </div>

              <div className="pt-4 border-t border-slate-200 dark:border-slate-800 flex items-center justify-between">
                <div>
                  <span className="text-xs text-slate-500 dark:text-slate-400 block">
                    {t.grandTotalField}
                  </span>
                  <span className="text-2xl font-bold font-mono tabular-nums text-teal-600 dark:text-teal-400">
                    {formatCurrencyINR(billTotals.grandTotal)}
                  </span>
                </div>
                <button
                  type="submit"
                  className="inline-flex items-center gap-2 px-5 py-2.5 text-sm font-semibold rounded-lg bg-teal-600 hover:bg-teal-700 text-white whitespace-nowrap"
                >
                  <CheckCircle2 className="w-4 h-4" />
                  <span>{t.collectBillBtn}</span>
                </button>
              </div>
            </>
          )}
        </form>
      </div>

      {/* Settled Bills Table */}
      <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-5">
        <h2 className="font-semibold text-base mb-4">{t.recentBillsTitle}</h2>
        <div className="overflow-x-auto">
          <table className="w-full text-sm text-left">
            <thead className="border-b border-slate-200 dark:border-slate-800 text-xs text-slate-500 dark:text-slate-400">
              <tr>
                <th className="py-2 pr-3">#</th>
                <th className="py-2 px-3">{t.rxPatientLabel}</th>
                <th className="py-2 px-3">{t.paymentModeLabel}</th>
                <th className="py-2 px-3 text-right">{t.consultFeeField}</th>
                <th className="py-2 px-3 text-right">{t.medicineChargeField}</th>
                <th className="py-2 px-3 text-right">{t.grandTotalField}</th>
                <th className="py-2 pl-3 text-right">{t.actions}</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-200 dark:divide-slate-800">
              {settledData.bills.length === 0 ? (
                <tr>
                  <td colSpan={7} className="py-6 text-center text-slate-500 dark:text-slate-400">
                    {t.noData}
                  </td>
                </tr>
              ) : (
                settledData.bills.map((b) => (
                  <tr key={b.id} className={b.voided_at ? 'opacity-60' : ''}>
                    <td className="py-2.5 pr-3 font-mono tabular-nums">
                      #{b.id}
                      {b.voided_at && (
                        <span className="ml-1.5 inline-block px-1.5 py-0.5 text-[10px] font-bold rounded bg-red-100 dark:bg-red-950/60 text-red-700 dark:text-red-300">
                          {t.voidedBadge}
                        </span>
                      )}
                    </td>
                    <td className="py-2.5 px-3 font-medium">{b.full_name}</td>
                    <td className="py-2.5 px-3">{b.payment_mode}</td>
                    <td className="py-2.5 px-3 text-right font-mono tabular-nums">
                      {formatCurrencyINR(b.consult_fee)}
                    </td>
                    <td className="py-2.5 px-3 text-right font-mono tabular-nums">
                      {formatCurrencyINR(b.medicine_charges)}
                    </td>
                    <td className="py-2.5 px-3 text-right font-mono font-bold tabular-nums">
                      {formatCurrencyINR(b.total_amount)}
                    </td>
                    <td className="py-2.5 pl-3 text-right space-x-2 whitespace-nowrap">
                      <button
                        type="button"
                        onClick={() => setReceiptModal(b)}
                        className="inline-flex items-center gap-1 text-xs font-medium text-teal-600 dark:text-teal-400 hover:underline"
                      >
                        <Printer className="w-3.5 h-3.5" />
                        <span>{t.print}</span>
                      </button>
                      {!b.voided_at && currentUser?.role === 'OWNER' && (
                        <button
                          type="button"
                          onClick={() => {
                            setVoidTarget(b);
                            setVoidReason('');
                          }}
                          className="inline-flex items-center gap-1 text-xs font-medium text-red-600 dark:text-red-400 hover:underline"
                        >
                          <Ban className="w-3.5 h-3.5" />
                          <span>{t.voidBillBtn}</span>
                        </button>
                      )}
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
      </div>

      {/* Inline Owner Void Bill Confirmation Modal */}
      {voidTarget && (
        <div className="fixed inset-0 z-50 bg-slate-950/60 flex items-center justify-center p-4">
          <form
            onSubmit={handleConfirmVoid}
            className="max-w-md w-full bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-2xl p-5 space-y-4 shadow-xl"
          >
            <div className="flex items-center justify-between border-b border-slate-200 dark:border-slate-800 pb-3">
              <h3 className="font-bold text-base text-red-700 dark:text-red-400">
                {t.voidBillBtn} #{voidTarget.id}
              </h3>
              <button
                type="button"
                aria-label={t.close}
                onClick={() => setVoidTarget(null)}
                className="p-1.5 rounded-lg hover:bg-slate-100 dark:hover:bg-slate-800"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
            <div>
              <label htmlFor="void-reason-input" className="block text-xs font-medium mb-1">
                {t.voidBillReasonPrompt}
              </label>
              <input
                id="void-reason-input"
                type="text"
                required
                value={voidReason}
                onChange={(e) => setVoidReason(e.target.value)}
                className="w-full px-3 py-2 text-sm rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 focus:outline-none focus:ring-2 focus:ring-red-500"
              />
            </div>
            <div className="flex justify-end gap-2">
              <button
                type="button"
                onClick={() => setVoidTarget(null)}
                className="px-4 py-2 text-xs font-medium rounded-lg border border-slate-300 dark:border-slate-700"
              >
                {t.cancel}
              </button>
              <button
                type="submit"
                disabled={voiding || !voidReason.trim()}
                className="px-4 py-2 text-xs font-semibold rounded-lg bg-red-600 hover:bg-red-700 text-white disabled:opacity-50"
              >
                {t.voidBillBtn}
              </button>
            </div>
          </form>
        </div>
      )}

      {/* Receipt Modal */}
      {receiptModal && (
        <div className="fixed inset-0 z-50 bg-slate-950/60 flex items-center justify-center p-4">
          <div className="max-w-md w-full bg-white text-slate-900 rounded-2xl p-6 space-y-4">
            <div className="flex items-center justify-between border-b border-slate-200 pb-3 no-print">
              <h3 className="font-bold text-base">{t.receiptTitle}</h3>
              <button
                type="button"
                aria-label={t.close}
                onClick={() => setReceiptModal(null)}
                className="p-1.5 rounded-lg hover:bg-slate-100"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <div className="text-center border-b border-slate-200 pb-3">
              <h4 className="font-bold text-lg text-teal-800">{clinicTitle}</h4>
              <p className="text-xs text-slate-500">
                {t.receiptTitle} #{receiptModal.id} · {receiptModal.bill_date}
              </p>
            </div>

            <div className="text-sm space-y-2">
              <div className="flex justify-between">
                <span className="text-slate-500">{t.rxPatientLabel}:</span>
                <span className="font-semibold">{receiptModal.full_name}</span>
              </div>
              <div className="flex justify-between">
                <span className="text-slate-500">{t.consultFeeField}:</span>
                <span className="font-mono tabular-nums">{formatCurrencyINR(receiptModal.consult_fee)}</span>
              </div>
              <div className="flex justify-between">
                <span className="text-slate-500">{t.medicineChargeField}:</span>
                <span className="font-mono tabular-nums">
                  {formatCurrencyINR(receiptModal.medicine_charges)}
                </span>
              </div>
              {(() => {
                const items = parseMedicinesJson(receiptModal.bill_items_json);
                if (!items.length) return null;
                return (
                  <div className="pl-3 border-l-2 border-slate-200 space-y-1 text-xs text-slate-600">
                    {items.map((item, idx) => (
                      <div key={`${item.medicine_name}-${idx}`} className="flex justify-between">
                        <span>
                          {item.medicine_name} × {item.qty}
                        </span>
                      </div>
                    ))}
                  </div>
                );
              })()}
              {Number(receiptModal.discount) > 0 && (
                <div className="flex justify-between">
                  <span className="text-slate-500">{t.discountField}:</span>
                  <span className="font-mono tabular-nums">-{formatCurrencyINR(receiptModal.discount)}</span>
                </div>
              )}
              <div className="flex justify-between pt-2 border-t border-slate-200 font-bold text-base">
                <span>{t.grandTotalField}:</span>
                <span className="font-mono tabular-nums">{formatCurrencyINR(receiptModal.total_amount)}</span>
              </div>
              <div className="flex justify-between text-xs text-slate-500">
                <span>{t.paymentModeLabel}:</span>
                <span>{receiptModal.payment_mode}</span>
              </div>
            </div>

            <div className="flex justify-end gap-2 pt-2 no-print">
              <button
                type="button"
                onClick={() => api.printCurrentPage()}
                className="inline-flex items-center gap-1.5 px-4 py-2 text-xs font-semibold rounded-lg bg-teal-600 text-white hover:bg-teal-700"
              >
                <Printer className="w-3.5 h-3.5" />
                <span>{t.print}</span>
              </button>
              <button
                type="button"
                onClick={() => setReceiptModal(null)}
                className="px-4 py-2 text-xs font-medium rounded-lg border border-slate-300"
              >
                {t.close}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
