import React, { useEffect, useMemo, useState } from 'react';
import { Package, AlertTriangle, Clock, Plus, Edit3, Trash2, ClipboardList, X, Printer } from 'lucide-react';
import { translations } from '../i18n/translations';
import { classifyStockItem, formatCurrencyINR, getUnitMrp } from '../utils/clinicLogic';

export default function PharmacyStock({ lang, api, showToast }) {
  const t = translations[lang] || translations.en;

  const [medicines, setMedicines] = useState([]);
  const [filter, setFilter] = useState('all');
  const [search, setSearch] = useState('');
  const [showPurchaseModal, setShowPurchaseModal] = useState(false);

  const emptyForm = {
    id: null,
    name: '',
    batch_no: '',
    expiry_date: '2027-06-30',
    stock_qty: 50,
    min_stock: 15,
    mrp: 0,
    units_per_pack: 1,
    supplier: '',
  };
  const [form, setForm] = useState(emptyForm);

  const loadMedicines = async () => {
    const list = await api.getMedicines();
    setMedicines(Array.isArray(list) ? list : []);
  };

  useEffect(() => {
    loadMedicines();
  }, [api]);

  useEffect(() => {
    if (!showPurchaseModal) return undefined;
    const onKeyDown = (e) => {
      if (e.key === 'Escape') setShowPurchaseModal(false);
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [showPurchaseModal]);

  const enriched = useMemo(() => {
    return medicines.map((m) => ({
      ...m,
      alertStatus: classifyStockItem(m),
    }));
  }, [medicines]);

  const counts = useMemo(() => {
    const total = enriched.length;
    const lowStock = enriched.filter((m) => m.stock_qty <= (m.min_stock ?? 15)).length;
    const expiring = enriched.filter(
      (m) => m.alertStatus === 'expiring_soon' || m.alertStatus === 'expired'
    ).length;
    return { total, lowStock, expiring };
  }, [enriched]);

  const filteredList = useMemo(() => {
    return enriched.filter((m) => {
      if (filter === 'low_stock' && m.stock_qty > (m.min_stock ?? 15)) return false;
      if (filter === 'expiring' && m.alertStatus !== 'expiring_soon' && m.alertStatus !== 'expired') {
        return false;
      }
      if (search.trim()) {
        const q = search.trim().toLowerCase();
        return (
          m.name.toLowerCase().includes(q) ||
          m.batch_no.toLowerCase().includes(q) ||
          (m.supplier || '').toLowerCase().includes(q)
        );
      }
      return true;
    });
  }, [enriched, filter, search]);

  const lowStockItems = useMemo(
    () => enriched.filter((m) => m.stock_qty <= (m.min_stock ?? 15)),
    [enriched]
  );

  const handleSave = async (e) => {
    e.preventDefault();
    if (
      !form.name.trim() ||
      !form.batch_no.trim() ||
      !String(form.expiry_date || '').trim() ||
      Number(form.stock_qty) < 0
    ) {
      showToast(t.medValidationError, 'error');
      return;
    }
    const updated = await api.saveMedicine(form);
    if (Array.isArray(updated)) {
      setMedicines(updated);
      setForm(emptyForm);
      showToast(t.medSavedToast, 'success');
    } else {
      showToast(
        updated?.error === 'INVALID_MEDICINE' ? t.medValidationError : t.genericSaveError,
        'error'
      );
    }
  };

  const handleDelete = async (id) => {
    const updated = await api.deleteMedicine(id);
    if (Array.isArray(updated)) {
      setMedicines(updated);
      showToast(t.medDeletedToast, 'info');
    } else {
      showToast(t.genericSaveError, 'error');
    }
  };

  const statusBadge = (status) => {
    if (status === 'expired') {
      return (
        <span className="text-xs font-semibold text-red-600 dark:text-red-400">
          {t.statusExpired}
        </span>
      );
    }
    if (status === 'expiring_soon') {
      return (
        <span className="text-xs font-semibold text-amber-600 dark:text-amber-400">
          {t.statusExpiringSoon}
        </span>
      );
    }
    if (status === 'low_stock') {
      return (
        <span className="text-xs font-semibold text-amber-600 dark:text-amber-400">
          {t.statusLowStock}
        </span>
      );
    }
    return (
      <span className="text-xs font-medium text-emerald-600 dark:text-emerald-400">
        {t.statusInStock}
      </span>
    );
  };

  return (
    <div className="space-y-6">
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
        <div>
          <h1 className="text-xl font-bold tracking-tight">{t.pharmacyTitle}</h1>
          <p className="text-sm text-slate-500 dark:text-slate-400">{t.pharmacySubtitle}</p>
        </div>

        <button
          type="button"
          onClick={() => setShowPurchaseModal(true)}
          className="inline-flex items-center gap-2 px-4 py-2 text-sm font-semibold rounded-lg bg-teal-600 hover:bg-teal-700 text-white whitespace-nowrap self-start sm:self-auto"
        >
          <ClipboardList className="w-4 h-4" />
          <span>
            {t.purchaseListBtn} ({lowStockItems.length})
          </span>
        </button>
      </div>

      {/* Summary KPI Cards */}
      <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
        <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-4 flex items-center justify-between">
          <div>
            <p className="text-xs text-slate-500 dark:text-slate-400">{t.totalMedicinesCard}</p>
            <p className="text-2xl font-bold font-mono tabular-nums mt-1">{counts.total}</p>
          </div>
          <Package className="w-6 h-6 text-teal-600 dark:text-teal-400" />
        </div>

        <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-4 flex items-center justify-between">
          <div>
            <p className="text-xs text-slate-500 dark:text-slate-400">{t.lowStockCard}</p>
            <p className="text-2xl font-bold font-mono tabular-nums mt-1 text-amber-600 dark:text-amber-400">
              {counts.lowStock}
            </p>
          </div>
          <AlertTriangle className="w-6 h-6 text-amber-500" />
        </div>

        <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-4 flex items-center justify-between">
          <div>
            <p className="text-xs text-slate-500 dark:text-slate-400">{t.expiringSoonCard}</p>
            <p className="text-2xl font-bold font-mono tabular-nums mt-1 text-red-600 dark:text-red-400">
              {counts.expiring}
            </p>
          </div>
          <Clock className="w-6 h-6 text-red-500" />
        </div>
      </div>

      <div className="grid grid-cols-1 lg:grid-cols-12 gap-6 items-start">
        {/* Add / Edit Medicine Form */}
        <form
          onSubmit={handleSave}
          className="lg:col-span-4 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-5 space-y-3"
        >
          <div className="flex items-center justify-between border-b border-slate-200 dark:border-slate-800 pb-3">
            <h2 className="font-semibold text-base">{t.addMedicineTitle}</h2>
            {form.id && (
              <button
                type="button"
                onClick={() => setForm(emptyForm)}
                className="text-xs text-slate-500 hover:text-slate-900 dark:hover:text-slate-100"
              >
                {t.cancel}
              </button>
            )}
          </div>

          <div>
            <label htmlFor="med-name" className="block text-xs font-medium mb-1">
              {t.medNameLabel}
            </label>
            <input
              id="med-name"
              type="text"
              value={form.name}
              onChange={(e) => setForm({ ...form, name: e.target.value })}
              className="w-full px-3 py-2 text-sm rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950"
            />
          </div>

          <div className="grid grid-cols-2 gap-3">
            <div>
              <label htmlFor="med-batch" className="block text-xs font-medium mb-1">
                {t.medBatchLabel}
              </label>
              <input
                id="med-batch"
                type="text"
                value={form.batch_no}
                onChange={(e) => setForm({ ...form, batch_no: e.target.value })}
                className="w-full px-3 py-2 text-sm font-mono rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950"
              />
            </div>
            <div>
              <label htmlFor="med-expiry" className="block text-xs font-medium mb-1">
                {t.medExpiryLabel}
              </label>
              <input
                id="med-expiry"
                type="date"
                value={form.expiry_date}
                onChange={(e) => setForm({ ...form, expiry_date: e.target.value })}
                className="w-full px-3 py-2 text-sm font-mono tabular-nums rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950"
              />
            </div>
          </div>

          <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
            <div>
              <label htmlFor="med-qty" className="block text-xs font-medium mb-1">
                {t.medStockLabel}
              </label>
              <input
                id="med-qty"
                type="number"
                min="0"
                value={form.stock_qty}
                onChange={(e) => setForm({ ...form, stock_qty: Number(e.target.value) })}
                className="w-full px-2.5 py-2 text-sm font-mono tabular-nums rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950"
              />
            </div>
            <div>
              <label htmlFor="med-min" className="block text-xs font-medium mb-1">
                {t.medMinStockLabel}
              </label>
              <input
                id="med-min"
                type="number"
                min="1"
                value={form.min_stock}
                onChange={(e) => setForm({ ...form, min_stock: Number(e.target.value) })}
                className="w-full px-2.5 py-2 text-sm font-mono tabular-nums rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950"
              />
            </div>
            <div>
              <label htmlFor="med-mrp" className="block text-xs font-medium mb-1">
                {t.medMrpLabel}
              </label>
              <input
                id="med-mrp"
                type="number"
                min="0"
                step="0.5"
                value={form.mrp}
                onChange={(e) => setForm({ ...form, mrp: Number(e.target.value) })}
                className="w-full px-2.5 py-2 text-sm font-mono tabular-nums rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950"
              />
            </div>
            <div>
              <label htmlFor="med-pack" className="block text-xs font-medium mb-1">
                {t.unitsPerPackLabel}
              </label>
              <input
                id="med-pack"
                type="number"
                min="1"
                max="1000"
                value={form.units_per_pack ?? 1}
                onChange={(e) => setForm({ ...form, units_per_pack: Math.max(1, Number(e.target.value) || 1) })}
                className="w-full px-2.5 py-2 text-sm font-mono tabular-nums rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950"
              />
            </div>
          </div>

          <div>
            <label htmlFor="med-supplier" className="block text-xs font-medium mb-1">
              {t.medSupplierLabel}
            </label>
            <input
              id="med-supplier"
              type="text"
              value={form.supplier}
              onChange={(e) => setForm({ ...form, supplier: e.target.value })}
              className="w-full px-3 py-2 text-sm rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950"
            />
          </div>

          <button
            type="submit"
            className="w-full inline-flex items-center justify-center gap-2 py-2.5 px-4 text-sm font-semibold rounded-lg bg-teal-600 hover:bg-teal-700 text-white"
          >
            <Plus className="w-4 h-4" />
            <span>{t.saveMedicineBtn}</span>
          </button>
        </form>

        {/* Inventory Table */}
        <div className="lg:col-span-8 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-5 space-y-4">
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
            <div className="inline-flex items-center gap-1 p-1 bg-slate-100 dark:bg-slate-950 rounded-lg border border-slate-200 dark:border-slate-800">
              <button
                type="button"
                onClick={() => setFilter('all')}
                className={`px-3 py-1.5 text-xs font-medium rounded-md whitespace-nowrap ${
                  filter === 'all'
                    ? 'bg-white dark:bg-slate-800 text-slate-900 dark:text-white shadow-sm'
                    : 'text-slate-600 dark:text-slate-400'
                }`}
              >
                {t.filterAll}
              </button>
              <button
                type="button"
                onClick={() => setFilter('low_stock')}
                className={`px-3 py-1.5 text-xs font-medium rounded-md whitespace-nowrap ${
                  filter === 'low_stock'
                    ? 'bg-white dark:bg-slate-800 text-slate-900 dark:text-white shadow-sm'
                    : 'text-slate-600 dark:text-slate-400'
                }`}
              >
                {t.filterLowStock}
              </button>
              <button
                type="button"
                onClick={() => setFilter('expiring')}
                className={`px-3 py-1.5 text-xs font-medium rounded-md whitespace-nowrap ${
                  filter === 'expiring'
                    ? 'bg-white dark:bg-slate-800 text-slate-900 dark:text-white shadow-sm'
                    : 'text-slate-600 dark:text-slate-400'
                }`}
              >
                {t.filterExpiring}
              </button>
            </div>

            <input
              type="search"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder={`${t.search}...`}
              className="px-3 py-1.5 text-sm rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 w-full sm:w-56"
            />
          </div>

          <div className="overflow-x-auto">
            <table className="w-full text-sm text-left">
              <thead className="border-b border-slate-200 dark:border-slate-800 text-xs text-slate-500 dark:text-slate-400">
                <tr>
                  <th className="py-2.5 pr-3">{t.medNameLabel}</th>
                  <th className="py-2.5 px-3">{t.medBatchLabel}</th>
                  <th className="py-2.5 px-3">{t.medExpiryLabel}</th>
                  <th className="py-2.5 px-3 text-right">{t.medStockLabel}</th>
                  <th className="py-2.5 px-3 text-right">{t.medMrpLabel}</th>
                  <th className="py-2.5 px-3">{t.status}</th>
                  <th className="py-2.5 pl-3 text-right">{t.actions}</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-200 dark:divide-slate-800">
                {filteredList.length === 0 ? (
                  <tr>
                    <td colSpan={7} className="py-8 text-center text-slate-500 dark:text-slate-400">
                      {t.noData}
                    </td>
                  </tr>
                ) : (
                  filteredList.map((m) => (
                    <tr key={m.id} className="hover:bg-slate-50 dark:hover:bg-slate-950/60">
                      <td className="py-2.5 pr-3">
                        <div className="font-medium">{m.name}</div>
                        {m.supplier && (
                          <div className="text-xs text-slate-500 dark:text-slate-400">{m.supplier}</div>
                        )}
                      </td>
                      <td className="py-2.5 px-3 font-mono text-xs">{m.batch_no}</td>
                      <td className="py-2.5 px-3 font-mono text-xs tabular-nums">{m.expiry_date}</td>
                      <td className="py-2.5 px-3 text-right font-mono font-semibold tabular-nums">
                        {m.stock_qty}
                      </td>
                      <td className="py-2.5 px-3 text-right font-mono tabular-nums">
                        <div>{formatCurrencyINR(m.mrp)}</div>
                        {(Number(m.units_per_pack) || 1) > 1 && (
                          <div className="text-[11px] text-slate-500 dark:text-slate-400">
                            {t.unitMrpLabel}: {formatCurrencyINR(getUnitMrp(m))} ({m.units_per_pack})
                          </div>
                        )}
                      </td>
                      <td className="py-2.5 px-3 whitespace-nowrap">{statusBadge(m.alertStatus)}</td>
                      <td className="py-2.5 pl-3 text-right whitespace-nowrap">
                        <button
                          type="button"
                          aria-label={`${t.edit} ${m.name}`}
                          onClick={() => setForm({ ...m, units_per_pack: m.units_per_pack || 1 })}
                          className="p-1.5 text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800 rounded"
                        >
                          <Edit3 className="w-3.5 h-3.5" />
                        </button>
                        <button
                          type="button"
                          aria-label={`${t.delete} ${m.name}`}
                          onClick={() => handleDelete(m.id)}
                          className="p-1.5 text-red-600 dark:text-red-400 hover:bg-red-50 dark:hover:bg-red-950/40 rounded ml-1"
                        >
                          <Trash2 className="w-3.5 h-3.5" />
                        </button>
                      </td>
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          </div>
        </div>
      </div>

      {/* Purchase List Modal */}
      {showPurchaseModal && (
        <div className="fixed inset-0 z-50 bg-slate-950/60 flex items-center justify-center p-4">
          <div className="max-w-lg w-full bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-2xl p-6 space-y-4">
            <div className="flex items-center justify-between border-b border-slate-200 dark:border-slate-800 pb-3">
              <h3 className="font-bold text-base">{t.purchaseListModalTitle}</h3>
              <button
                type="button"
                aria-label={t.close}
                onClick={() => setShowPurchaseModal(false)}
                className="p-1.5 rounded-lg hover:bg-slate-100 dark:hover:bg-slate-800"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
            {lowStockItems.length === 0 ? (
              <p className="text-sm text-slate-500 py-4 text-center">{t.noData}</p>
            ) : (
              <div className="divide-y divide-slate-200 dark:divide-slate-800 text-sm">
                {lowStockItems.map((item) => (
                  <div key={item.id} className="py-2.5 flex items-center justify-between">
                    <div>
                      <div className="font-semibold">{item.name}</div>
                      <div className="text-xs text-slate-500">{item.supplier || '-'}</div>
                    </div>
                    <div className="text-right font-mono tabular-nums text-xs">
                      <span className="text-red-600 dark:text-red-400 font-semibold">
                        {item.stock_qty}
                      </span>{' '}
                      / min {item.min_stock ?? 15}
                    </div>
                  </div>
                ))}
              </div>
            )}
            <div className="flex justify-end gap-2 pt-2">
              <button
                type="button"
                onClick={() => api.printCurrentPage()}
                className="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-semibold rounded-lg bg-teal-600 text-white hover:bg-teal-700"
              >
                <Printer className="w-3.5 h-3.5" />
                <span>{t.print}</span>
              </button>
              <button
                type="button"
                onClick={() => setShowPurchaseModal(false)}
                className="px-3 py-2 text-xs font-medium rounded-lg border border-slate-300 dark:border-slate-700"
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
