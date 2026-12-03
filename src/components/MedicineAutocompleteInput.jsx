import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Search, X, Plus, AlertTriangle, PackageCheck } from 'lucide-react';
import {
  formatCurrencyINR,
  getNextSearchHighlightIndex,
  searchPharmacyInventoryForRx,
} from '../utils/clinicLogic';

function renderHighlightedText(text, query) {
  const cleanQuery = String(query || '').trim();
  if (!cleanQuery) return text;
  const idx = text.toLowerCase().indexOf(cleanQuery.toLowerCase());
  if (idx < 0) return text;
  const before = text.slice(0, idx);
  const match = text.slice(idx, idx + cleanQuery.length);
  const after = text.slice(idx + cleanQuery.length);
  return (
    <>
      {before}
      <mark className="bg-teal-100 dark:bg-teal-900/70 text-teal-900 dark:text-teal-100 rounded px-0.5 font-semibold">
        {match}
      </mark>
      {after}
    </>
  );
}

export default function MedicineAutocompleteInput({
  value,
  onChange,
  onSelectSuggestion,
  onQuickAddSuggestion,
  onEnterWithNoHighlight,
  inventory = [],
  templates = [],
  timingLabel,
  t,
}) {
  const containerRef = useRef(null);
  const [isOpen, setIsOpen] = useState(false);
  const [highlightedIndex, setHighlightedIndex] = useState(-1);

  const suggestions = useMemo(
    () =>
      searchPharmacyInventoryForRx({
        query: value,
        inventory,
        templates,
        limit: 8,
      }),
    [value, inventory, templates]
  );

  const exactMatch = useMemo(() => {
    const q = String(value || '').trim().toLowerCase();
    if (!q) return null;
    return suggestions.find((s) => s.name.toLowerCase() === q) || null;
  }, [value, suggestions]);

  useEffect(() => {
    const handleOutsideClick = (evt) => {
      if (containerRef.current && !containerRef.current.contains(evt.target)) {
        setIsOpen(false);
        setHighlightedIndex(-1);
      }
    };
    document.addEventListener('mousedown', handleOutsideClick);
    return () => document.removeEventListener('mousedown', handleOutsideClick);
  }, []);

  const stockBadgeInfo = (item) => {
    if (item.stockStatus === 'out_of_stock') {
      return {
        label: `${t.rxStockOutOfStock} (0)`,
        cls: 'bg-red-50 dark:bg-red-950/60 text-red-700 dark:text-red-300 border-red-200 dark:border-red-900',
      };
    }
    if (item.stockStatus === 'expired') {
      return {
        label: `${t.statusExpired} · ${item.stockQty}`,
        cls: 'bg-red-50 dark:bg-red-950/60 text-red-700 dark:text-red-300 border-red-200 dark:border-red-900',
      };
    }
    if (item.stockStatus === 'expiring_soon') {
      return {
        label: `${item.stockQty} ${t.rxStockAvailableUnit} · ${t.statusExpiringSoon}`,
        cls: 'bg-amber-50 dark:bg-amber-950/60 text-amber-700 dark:text-amber-300 border-amber-200 dark:border-amber-900',
      };
    }
    if (item.stockStatus === 'low_stock') {
      return {
        label: `${item.stockQty} ${t.rxStockAvailableUnit} · ${t.statusLowStock}`,
        cls: 'bg-amber-50 dark:bg-amber-950/60 text-amber-700 dark:text-amber-300 border-amber-200 dark:border-amber-900',
      };
    }
    return {
      label: `${item.stockQty} ${t.rxStockAvailableUnit}`,
      cls: 'bg-emerald-50 dark:bg-emerald-950/60 text-emerald-700 dark:text-emerald-300 border-emerald-200 dark:border-emerald-900',
    };
  };

  const handlePick = (item) => {
    onSelectSuggestion?.(item);
    setIsOpen(false);
    setHighlightedIndex(-1);
  };

  const handleQuickAdd = (e, item) => {
    e.preventDefault();
    e.stopPropagation();
    onQuickAddSuggestion?.(item);
    setIsOpen(false);
    setHighlightedIndex(-1);
  };

  const handleKeyDown = (e) => {
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      if (!isOpen) {
        setIsOpen(true);
        setHighlightedIndex(suggestions.length > 0 ? 0 : -1);
      } else {
        setHighlightedIndex((prev) => getNextSearchHighlightIndex(prev, 'next', suggestions.length));
      }
      return;
    }
    if (e.key === 'ArrowUp') {
      e.preventDefault();
      if (!isOpen) {
        setIsOpen(true);
        setHighlightedIndex(suggestions.length > 0 ? suggestions.length - 1 : -1);
      } else {
        setHighlightedIndex((prev) => getNextSearchHighlightIndex(prev, 'prev', suggestions.length));
      }
      return;
    }
    if (e.key === 'Escape') {
      if (isOpen) {
        e.preventDefault();
        setIsOpen(false);
        setHighlightedIndex(-1);
      }
      return;
    }
    if (e.key === 'Enter') {
      if (isOpen && highlightedIndex >= 0 && suggestions[highlightedIndex]) {
        e.preventDefault();
        handlePick(suggestions[highlightedIndex]);
      } else if (String(value || '').trim()) {
        e.preventDefault();
        setIsOpen(false);
        setHighlightedIndex(-1);
        onEnterWithNoHighlight?.();
      }
    }
  };

  const activeOptionId =
    isOpen && highlightedIndex >= 0 && suggestions[highlightedIndex]
      ? `rx-med-option-${suggestions[highlightedIndex].medicine.id}`
      : undefined;

  return (
    <div ref={containerRef} className="relative">
      <div className="relative">
        <Search className="w-4 h-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
        <input
          id="rx-med-search"
          type="text"
          role="combobox"
          aria-autocomplete="list"
          aria-expanded={isOpen}
          aria-controls="rx-med-autocomplete-listbox"
          aria-activedescendant={activeOptionId}
          aria-label={t.medNameLabel}
          data-testid="rx-med-autocomplete-input"
          autoComplete="off"
          value={value}
          onFocus={() => {
            if (inventory.length > 0 || String(value || '').trim()) {
              setIsOpen(true);
            }
          }}
          onClick={() => {
            if (!isOpen && (inventory.length > 0 || String(value || '').trim())) {
              setIsOpen(true);
            }
          }}
          onChange={(e) => {
            const nextVal = e.target.value;
            onChange?.(nextVal);
            setIsOpen(true);
            setHighlightedIndex(nextVal.trim() ? 0 : -1);
          }}
          onKeyDown={handleKeyDown}
          placeholder={t.searchMedicinePlaceholder}
          className="w-full pl-9 pr-8 py-2 text-sm rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 focus:outline-none focus:ring-2 focus:ring-teal-500"
        />
        {value && (
          <button
            type="button"
            aria-label={t.rxClearSearchLabel}
            onClick={() => {
              onChange?.('');
              setHighlightedIndex(-1);
              setIsOpen(true);
            }}
            className="p-1 rounded text-slate-400 hover:text-slate-700 dark:hover:text-slate-200 absolute right-2 top-1/2 -translate-y-1/2"
          >
            <X className="w-3.5 h-3.5" />
          </button>
        )}
      </div>

      {exactMatch && !isOpen && (
        <div
          data-testid="rx-selected-stock-info"
          className="mt-1.5 flex flex-wrap items-center gap-1.5 text-[11px] text-slate-600 dark:text-slate-300"
        >
          {exactMatch.stockStatus === 'out_of_stock' || exactMatch.stockStatus === 'expired' ? (
            <AlertTriangle className="w-3.5 h-3.5 text-red-500 shrink-0" />
          ) : (
            <PackageCheck className="w-3.5 h-3.5 text-teal-600 dark:text-teal-400 shrink-0" />
          )}
          <span className="font-medium">
            {exactMatch.stockStatus === 'out_of_stock'
              ? t.rxOutOfStockWarningHint
              : exactMatch.stockStatus === 'expired'
              ? t.rxExpiredWarningHint
              : `${exactMatch.stockQty} ${t.rxStockAvailableUnit}`}
          </span>
          <span className="text-slate-400">·</span>
          <span className="font-mono tabular-nums">
            {t.rxSuggestedDosagePrefix}: {exactMatch.suggestedDosage} ({timingLabel(exactMatch.suggestedTiming)}, {exactMatch.suggestedDurationDays}d)
          </span>
        </div>
      )}

      {isOpen && (
        <div
          id="rx-med-autocomplete-listbox"
          role="listbox"
          data-testid="rx-med-autocomplete-listbox"
          className="absolute left-0 right-0 top-full mt-1.5 z-30 rounded-xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 shadow-xl overflow-hidden"
        >
          <div className="px-3 py-1.5 bg-slate-50 dark:bg-slate-950 border-b border-slate-200 dark:border-slate-800 flex items-center justify-between text-[11px] text-slate-500 dark:text-slate-400">
            <span className="font-medium">{t.rxAutocompleteHeader}</span>
            <span className="font-mono">↑↓ · Enter</span>
          </div>

          {suggestions.length === 0 ? (
            <div className="px-3 py-3 text-xs text-slate-500 dark:text-slate-400">
              {t.rxAutocompleteNoMatch}
            </div>
          ) : (
            <div className="max-h-64 overflow-y-auto divide-y divide-slate-100 dark:divide-slate-800">
              {suggestions.map((item, idx) => {
                const isHighlighted = idx === highlightedIndex;
                const badge = stockBadgeInfo(item);
                return (
                  <div
                    key={item.medicine.id}
                    id={`rx-med-option-${item.medicine.id}`}
                    role="option"
                    aria-selected={isHighlighted}
                    data-testid="rx-med-suggestion-item"
                    onMouseEnter={() => setHighlightedIndex(idx)}
                    onMouseDown={(e) => {
                      e.preventDefault();
                      handlePick(item);
                    }}
                    className={`px-3 py-2.5 cursor-pointer flex items-center justify-between gap-2.5 transition-colors ${
                      isHighlighted
                        ? 'bg-teal-50 dark:bg-teal-950/50'
                        : 'hover:bg-slate-50 dark:hover:bg-slate-800/70'
                    }`}
                  >
                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span className="text-sm font-semibold text-slate-900 dark:text-slate-100 truncate">
                          {renderHighlightedText(item.name, value)}
                        </span>
                        {item.strength && (
                          <span className="text-[10px] font-mono px-1.5 py-0.5 rounded bg-slate-100 dark:bg-slate-800 text-slate-600 dark:text-slate-300">
                            {item.strength}
                          </span>
                        )}
                      </div>
                      <div className="mt-0.5 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[11px] text-slate-500 dark:text-slate-400">
                        <span className="font-medium text-teal-700 dark:text-teal-300 font-mono tabular-nums">
                          {t.rxSuggestedDosagePrefix}: {item.suggestedDosage} · {timingLabel(item.suggestedTiming)} · {item.suggestedDurationDays}d
                        </span>
                        <span>·</span>
                        <span className="font-mono">
                          {t.globalSearchBatchPrefix} {item.batchNo}
                        </span>
                        {item.mrp > 0 && (
                          <>
                            <span>·</span>
                            <span className="font-mono tabular-nums">{formatCurrencyINR(item.mrp)}</span>
                          </>
                        )}
                      </div>
                    </div>

                    <div className="flex items-center gap-1.5 shrink-0">
                      <span
                        data-testid="rx-med-suggestion-stock"
                        className={`px-2 py-0.5 text-[11px] font-semibold rounded-md border whitespace-nowrap tabular-nums ${badge.cls}`}
                      >
                        {badge.label}
                      </span>
                      <button
                        type="button"
                        data-testid="rx-med-suggestion-add-btn"
                        aria-label={`${t.add} ${item.name}`}
                        onMouseDown={(e) => handleQuickAdd(e, item)}
                        className="inline-flex items-center gap-1 px-2 py-1 text-[11px] font-semibold rounded-md bg-slate-900 dark:bg-slate-100 text-white dark:text-slate-900 hover:opacity-90 whitespace-nowrap"
                      >
                        <Plus className="w-3 h-3" />
                        <span>{t.rxQuickAddBtn}</span>
                      </button>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
