import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildCsvWithBom,
  calculateBillTotal,
  classifyStockItem,
  computeQueueStats,
  computeRevenueReport,
  estimateDosageQuantity,
  getNextTokenNumber,
  getPatientQueuePosition,
  validateIndianMobile,
} from './clinicLogic';
import { translations } from '../i18n/translations.js';

test('getNextTokenNumber issues sequential daily tokens', () => {
  assert.equal(getNextTokenNumber([]), 1);
  assert.equal(getNextTokenNumber([{ token_number: 1 }, { token_number: 4 }]), 5);
});

test('computeQueueStats tracks now serving, waiting list, and wait estimate', () => {
  const stats = computeQueueStats(
    [
      { id: 1, token_number: 1, status: 'COMPLETED', visit_date: '2026-11-29' },
      { id: 2, token_number: 2, status: 'SERVING', visit_date: '2026-11-29' },
      { id: 3, token_number: 3, status: 'WAITING', visit_date: '2026-11-29' },
      { id: 4, token_number: 4, status: 'WAITING', visit_date: '2026-11-29' },
    ],
    10
  );
  assert.equal(stats.nowServing?.token_number, 2);
  assert.equal(stats.waitingList.length, 2);
  assert.equal(stats.completedCount, 1);
  assert.equal(stats.estimatedWaitForNewPatientMins, 30);
});

test('getPatientQueuePosition computes exact patients ahead and ETA', () => {
  const entries = [
    { id: 1, token_number: 1, status: 'SERVING' as const, visit_date: '2026-11-29' },
    { id: 2, token_number: 2, status: 'WAITING' as const, visit_date: '2026-11-29' },
    { id: 3, token_number: 3, status: 'WAITING' as const, visit_date: '2026-11-29' },
  ];
  const pos3 = getPatientQueuePosition(entries, 3, 12);
  assert.equal(pos3.found, true);
  assert.equal(pos3.status, 'WAITING');
  assert.equal(pos3.aheadCount, 2);
  assert.equal(pos3.estimatedWaitMins, 24);

  const pos1 = getPatientQueuePosition(entries, 1, 12);
  assert.equal(pos1.status, 'SERVING');
  assert.equal(pos1.estimatedWaitMins, 0);
});

test('classifyStockItem distinguishes expired, expiring_soon, low_stock, and ok', () => {
  assert.equal(
    classifyStockItem({ stock_qty: 50, min_stock: 15, expiry_date: '2026-11-01' }, '2026-11-29'),
    'expired'
  );
  assert.equal(
    classifyStockItem({ stock_qty: 50, min_stock: 15, expiry_date: '2026-12-15' }, '2026-11-29'),
    'expiring_soon'
  );
  assert.equal(
    classifyStockItem({ stock_qty: 8, min_stock: 15, expiry_date: '2027-06-01' }, '2026-11-29'),
    'low_stock'
  );
  assert.equal(
    classifyStockItem({ stock_qty: 80, min_stock: 15, expiry_date: '2027-06-01' }, '2026-11-29'),
    'ok'
  );
});

test('calculateBillTotal sums fee + medicines - discount cleanly', () => {
  const bill = calculateBillTotal(300, 145.5, 20);
  assert.equal(bill.grandTotal, 425.5);
  const floored = calculateBillTotal(100, 0, 200);
  assert.equal(floored.grandTotal, 0);
});

test('estimateDosageQuantity computes tablet count from dosage pattern', () => {
  assert.equal(estimateDosageQuantity('1-0-1', 5), 10);
  assert.equal(estimateDosageQuantity('1-1-1', 3), 9);
});

test('buildCsvWithBom adds UTF-8 BOM and escapes Marathi & commas properly', () => {
  const csv = buildCsvWithBom(
    ['Name', 'Notes'],
    [['आरव देशमुख', 'Fever, cough "mild"']]
  );
  assert.ok(csv.startsWith('\uFEFF'));
  assert.ok(csv.includes('आरव देशमुख,"Fever, cough ""mild"""'));
});

test('validateIndianMobile accepts 10-digit Indian numbers and rejects invalid ones', () => {
  assert.equal(validateIndianMobile('9876543210'), true);
  assert.equal(validateIndianMobile('12345'), false);
  assert.equal(validateIndianMobile('5876543210'), false);
});

test('computeRevenueReport aggregates monthly and weekly billing revenue accurately', () => {
  const sampleBills = [
    { bill_date: '2026-11-29', consult_fee: 300, medicine_charges: 150, total_amount: 450, payment_mode: 'Cash' },
    { bill_date: '2026-11-24', consult_fee: 300, medicine_charges: 200, total_amount: 500, payment_mode: 'UPI' },
    { bill_date: '2026-11-12', consult_fee: 300, medicine_charges: 0, total_amount: 300, payment_mode: 'Cash' },
    { bill_date: '2026-10-05', consult_fee: 400, medicine_charges: 100, total_amount: 500, payment_mode: 'UPI' },
  ];

  const monthly = computeRevenueReport(sampleBills, 'monthly', '2026-11-29');
  assert.equal(monthly.buckets.length, 6);
  assert.equal(monthly.totalRevenue, 1750);
  assert.equal(monthly.cashTotal, 750);
  assert.equal(monthly.upiTotal, 1000);
  assert.equal(monthly.totalBills, 4);
  const novBucket = monthly.buckets.find((b) => b.key === '2026-11');
  const octBucket = monthly.buckets.find((b) => b.key === '2026-10');
  assert.equal(novBucket?.totalRevenue, 1250);
  assert.equal(octBucket?.totalRevenue, 500);
  assert.equal(monthly.peakBucket?.key, '2026-11');

  const weekly = computeRevenueReport(sampleBills, 'weekly', '2026-11-29');
  assert.equal(weekly.buckets.length, 8);
  const latestWeek = weekly.buckets[weekly.buckets.length - 1];
  assert.equal(latestWeek.startDate, '2026-11-23');
  assert.equal(latestWeek.endDate, '2026-11-29');
  assert.equal(latestWeek.totalRevenue, 950);
  assert.equal(latestWeek.billCount, 2);

  const empty = computeRevenueReport([], 'weekly', '2026-11-29');
  assert.equal(empty.totalRevenue, 0);
  assert.equal(empty.peakBucket, null);
});

test('translations.en and translations.mr have full key parity and zero Hindi defaults in English', () => {
  const enKeys = Object.keys(translations.en).sort();
  const mrKeys = Object.keys(translations.mr).sort();
  assert.deepEqual(enKeys, mrKeys);
  const allowedDevanagariKeys = new Set([
    'langToggleLabel',
    'langMarathiName',
    'clinicNameMrPlaceholder',
    'doctorNameMrPlaceholder',
  ]);
  const enRecord = translations.en as Record<string, string>;
  for (const key of enKeys) {
    const val = enRecord[key];
    if (typeof val === 'string' && !allowedDevanagariKeys.has(key)) {
      assert.equal(/[\u0900-\u097F]/.test(val), false, `English key "${key}" contains Devanagari`);
    }
  }
});
