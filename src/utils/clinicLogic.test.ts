import test from 'node:test';
import assert from 'node:assert/strict';
import {
  applyPrescriptionTemplate,
  buildCsvWithBom,
  buildMobileInstallUrls,
  calculateBillTotal,
  calculateConsultationMedicineCharges,
  classifyStockItem,
  computeQueueStats,
  computeRevenueReport,
  detectMobileInstallPlatform,
  estimateDosageQuantity,
  filterGlobalSearchResults,
  flattenGlobalSearchItems,
  formatInstallationCode,
  generateInstallationCode,
  getGlobalSearchPermissions,
  getNextSearchHighlightIndex,
  getNextTokenNumber,
  getPatientQueuePosition,
  isValidInstallationCode,
  isValidIsoDate,
  isValidLogoDataUrl,
  mergeTemplateMedicines,
  normalizeInstallationCode,
  parseMedicinesJson,
  sanitizeIndianPhoneDigits,
  sanitizeLogoDataUrl,
  validateIndianMobile,
  validateStaffPin,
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

test('parseMedicinesJson, applyPrescriptionTemplate, and mergeTemplateMedicines handle Rx templates safely', () => {
  assert.deepEqual(parseMedicinesJson('not-valid-json'), []);
  const parsed = parseMedicinesJson(
    JSON.stringify([
      { medicine_name: 'Paracetamol 650mg', dosage: '1-0-1', timing: 'after_food', duration_days: 3 },
      { medicine_name: '' },
    ])
  );
  assert.equal(parsed.length, 1);
  assert.equal(parsed[0].qty, 6);

  const template = {
    name: 'Viral Fever',
    diagnosis: 'Acute Viral Pyrexia',
    medicines_json: JSON.stringify([
      { medicine_name: 'Paracetamol 650mg', dosage: '1-0-1', timing: 'after_food', duration_days: 3 },
      { medicine_name: 'Pantoprazole 40mg', dosage: '1-0-0', timing: 'before_food', duration_days: 5 },
    ]),
    advice: 'Plenty of fluids and rest.',
    followup_days: 3,
  };

  const appliedBlank = applyPrescriptionTemplate(template);
  assert.equal(appliedBlank.medicines.length, 2);
  assert.equal(appliedBlank.diagnosis, 'Acute Viral Pyrexia');
  assert.equal(appliedBlank.advice, 'Plenty of fluids and rest.');
  assert.equal(appliedBlank.followupDays, 3);

  const appliedPreserving = applyPrescriptionTemplate(template, {
    diagnosis: 'Existing Diagnosis',
    advice: 'Existing Advice',
    followupDays: 7,
  });
  assert.equal(appliedPreserving.diagnosis, 'Existing Diagnosis');
  assert.equal(appliedPreserving.advice, 'Existing Advice');
  assert.equal(appliedPreserving.followupDays, 7);

  const merged = mergeTemplateMedicines(
    [{ medicine_name: 'Paracetamol 650mg', dosage: '1-1-1', timing: 'after_food', duration_days: 2 }],
    appliedBlank.medicines
  );
  assert.equal(merged.length, 2);
  assert.equal(merged[0].dosage, '1-1-1');
  assert.equal(merged[1].medicine_name, 'Pantoprazole 40mg');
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

test('validateStaffPin and calculateConsultationMedicineCharges validate inputs and sum medicine charges', () => {
  assert.equal(validateStaffPin('1234'), true);
  assert.equal(validateStaffPin('123456'), true);
  assert.equal(validateStaffPin('123'), false);
  assert.equal(validateStaffPin('abcd'), false);

  const charges = calculateConsultationMedicineCharges(
    [{ medicine_name: 'paracetamol 650mg' }, { medicine_name: 'Unknown Med' }, { medicine_name: 'Pantoprazole 40mg' }],
    [
      { name: 'Paracetamol 650mg', mrp: 32 },
      { name: 'Pantoprazole 40mg', mrp: 85 },
    ]
  );
  assert.equal(charges, 117);
});

test('getGlobalSearchPermissions and filterGlobalSearchResults search patients, medicines, and bills with RBAC', () => {
  assert.deepEqual(getGlobalSearchPermissions('OWNER'), { patients: true, medicines: true, bills: true });
  assert.deepEqual(getGlobalSearchPermissions('DOCTOR'), { patients: true, medicines: true, bills: false });
  assert.deepEqual(getGlobalSearchPermissions('RECEPTION'), { patients: true, medicines: false, bills: true });
  assert.deepEqual(getGlobalSearchPermissions('PHARMACY'), { patients: false, medicines: true, bills: true });

  const patients = [
    { id: 1, full_name: 'Priya Joshi', mobile: '9876543210', allergies: 'Sulfa' },
    { id: 2, full_name: 'Suresh Patil', mobile: '9823456789', allergies: '' },
  ];
  const medicines = [
    { id: 10, name: 'Paracetamol 650mg', batch_no: 'PCM26A', stock_qty: 120, mrp: 32, supplier: 'Cipla' },
    { id: 11, name: 'Pantoprazole 40mg', batch_no: 'PAN26B', stock_qty: 14, mrp: 85, supplier: 'Priya Pharma' },
  ];
  const bills = [
    { id: 1, patient_id: 1, full_name: 'Priya Joshi', mobile: '9876543210', bill_date: '2026-11-29', total_amount: 417, payment_mode: 'UPI / Card' },
    { id: 2, patient_id: 2, full_name: 'Suresh Patil', mobile: '9823456789', bill_date: '2026-11-30', total_amount: 300, payment_mode: 'Cash' },
  ];

  // OWNER searching "Priya" finds Patient, Medicine (supplier match), AND Bill simultaneously
  const ownerPriya = filterGlobalSearchResults({
    query: 'Priya',
    patients,
    medicines,
    bills,
    role: 'OWNER',
  });
  assert.equal(ownerPriya.patients.length, 1);
  assert.equal(ownerPriya.patients[0].full_name, 'Priya Joshi');
  assert.equal(ownerPriya.medicines.length, 1);
  assert.equal(ownerPriya.medicines[0].name, 'Pantoprazole 40mg');
  assert.equal(ownerPriya.bills.length, 1);
  assert.equal(ownerPriya.bills[0].id, 1);

  // Bill search by #id
  const billById = filterGlobalSearchResults({
    query: '#2',
    patients,
    medicines,
    bills,
    role: 'RECEPTION',
  });
  assert.equal(billById.medicines.length, 0);
  assert.equal(billById.bills.length, 1);
  assert.equal(billById.bills[0].full_name, 'Suresh Patil');

  // DOCTOR cannot see bills
  const doctorSearch = filterGlobalSearchResults({
    query: 'Priya',
    patients,
    medicines,
    bills,
    role: 'DOCTOR',
  });
  assert.equal(doctorSearch.patients.length, 1);
  assert.equal(doctorSearch.medicines.length, 1);
  assert.equal(doctorSearch.bills.length, 0);

  // PHARMACY cannot see patients
  const pharmacySearch = filterGlobalSearchResults({
    query: 'Priya',
    patients,
    medicines,
    bills,
    role: 'PHARMACY',
  });
  assert.equal(pharmacySearch.patients.length, 0);
  assert.equal(pharmacySearch.medicines.length, 1);
  assert.equal(pharmacySearch.bills.length, 1);

  // Flatten and keyboard cycling
  const flat = flattenGlobalSearchItems(ownerPriya);
  assert.equal(flat.length, 3);
  assert.equal(flat[0].category, 'patient');
  assert.equal(flat[1].category, 'medicine');
  assert.equal(flat[2].category, 'bill');
  assert.equal(getNextSearchHighlightIndex(-1, 'next', 3), 0);
  assert.equal(getNextSearchHighlightIndex(2, 'next', 3), 0);
  assert.equal(getNextSearchHighlightIndex(0, 'prev', 3), 2);
  assert.equal(getNextSearchHighlightIndex(0, 'next', 0), -1);
});

test('security helpers sanitize CSV formulas, logo data URLs, ISO dates, and phone digits', () => {
  const dangerousCsv = buildCsvWithBom(
    ['Name', 'Formula', 'NegativeNum'],
    [['=HYPERLINK("http://evil.example")', '@SUM(1+1)', -42]]
  );
  assert.ok(dangerousCsv.includes('\'=HYPERLINK'));
  assert.ok(dangerousCsv.includes('\'@SUM(1+1)'));
  assert.ok(dangerousCsv.includes(',-42'));

  assert.equal(isValidLogoDataUrl(''), true);
  assert.equal(isValidLogoDataUrl('data:image/png;base64,iVBORw0KGgo='), true);
  assert.equal(isValidLogoDataUrl('data:image/svg+xml;base64,PHN2Zz4='), false);
  assert.equal(isValidLogoDataUrl('javascript:alert(1)'), false);
  assert.equal(sanitizeLogoDataUrl('data:image/svg+xml,<svg onload=alert(1)>'), '');

  assert.equal(isValidIsoDate('2026-11-30'), true);
  assert.equal(isValidIsoDate('2026-02-30'), false);
  assert.equal(isValidIsoDate('2026-11-30 OR 1=1'), false);

  assert.equal(sanitizeIndianPhoneDigits('+91 98765-43210'), '9876543210');
  assert.equal(sanitizeIndianPhoneDigits('9876543210#evil'), '9876543210');
  assert.equal(sanitizeIndianPhoneDigits('12345'), '');
});

test('installation code generator produces unique 16-character alphanumeric keys', () => {
  const codeA = generateInstallationCode();
  const codeB = generateInstallationCode();
  assert.equal(codeA.length, 16);
  assert.equal(codeB.length, 16);
  assert.notEqual(codeA, codeB);
  assert.equal(/^[A-Z0-9]{16}$/.test(codeA), true);
  assert.equal(isValidInstallationCode(codeA), true);
  const formatted = formatInstallationCode(codeA);
  assert.equal(formatted.length, 19);
  assert.equal(normalizeInstallationCode(formatted), codeA);
  assert.equal(isValidInstallationCode(formatted), true);
  assert.equal(isValidInstallationCode('SHORT123'), false);
});

test('mobile install platform detector and QR URL builder support Android, iOS, and Desktop', () => {
  assert.equal(
    detectMobileInstallPlatform('Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 Chrome/120.0.0.0 Mobile Safari/537.36'),
    'android'
  );
  assert.equal(
    detectMobileInstallPlatform('Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148 Safari/604.1'),
    'ios'
  );
  assert.equal(
    detectMobileInstallPlatform('Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 Safari/605.1.15', 5),
    'ios'
  );
  assert.equal(
    detectMobileInstallPlatform('Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/120.0.0.0 Safari/537.36', 0),
    'desktop'
  );

  const urls = buildMobileInstallUrls('http://192.168.1.45:3000/');
  assert.equal(urls.staffAppUrl, 'http://192.168.1.45:3000');
  assert.equal(urls.tvDisplayUrl, 'http://192.168.1.45:3000/?tv=1');
  assert.equal(urls.mobileInstallUrl, 'http://192.168.1.45:3000/?install=1');
});

