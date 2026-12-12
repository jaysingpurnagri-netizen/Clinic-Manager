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
  extractMedicineStrength,
  filterGlobalSearchResults,
  flattenGlobalSearchItems,
  formatInstallationCode,
  formatInstallationCodeInput,
  formatTvAnnouncementText,
  generateInstallationCode,
  getGlobalSearchPermissions,
  getNextSearchHighlightIndex,
  getNextTokenNumber,
  getPatientQueuePosition,
  getUnitMrp,
  isExplicitTvRoute,
  isTvAutoSetupQuery,
  isValidInstallationCode,
  isValidIsoDate,
  isValidLogoDataUrl,
  mergeTemplateMedicines,
  normalizeInstallationCode,
  parseMedicinesJson,
  resolvePrescriptionNoteDisplay,
  resolveRxHeaderConfig,
  sanitizeIndianPhoneDigits,
  sanitizeLogoDataUrl,
  searchPharmacyInventoryForRx,
  suggestDefaultRegimen,
  validateIndianMobile,
  validateNewStaffPin,
  validateStaffPin,
  formatPrescriptionWhatsAppText,
  isPrivateOrLocalOrigin,
  buildPatientLiveUrl,
  formatPatientTokenWhatsAppText,
  formatTvAnnouncementPhoneticMarathi,
  selectBestSpeechVoice,
  buildTvSpeechSteps,
  classifyServerProbeResponse,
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
  assert.equal(urls.tvShortUrl, 'http://192.168.1.45:3000/tv');
  assert.equal(urls.tvAutoDisplayUrl, 'http://192.168.1.45:3000/tv?auto=1');
  assert.equal(urls.mobileInstallUrl, 'http://192.168.1.45:3000/?install=1');

  assert.equal(isExplicitTvRoute('/', '?tv=1'), true);
  assert.equal(isExplicitTvRoute('/tv', ''), true);
  assert.equal(isExplicitTvRoute('/tv/', ''), true);
  assert.equal(isExplicitTvRoute('/', ''), false);
  assert.equal(isTvAutoSetupQuery('/tv', '?auto=1'), true);
  assert.equal(isTvAutoSetupQuery('/', '?tv=1&auto=1'), true);
  assert.equal(isTvAutoSetupQuery('/', '?tv=1'), false);
  assert.equal(isTvAutoSetupQuery('/', '?auto=1'), false);
});

test('resolveRxHeaderConfig applies custom clinic name, doctor name, date, and extra header details', () => {
  const baseConfig = {
    clinic_name_en: 'Sahyadri Health Clinic',
    clinic_name_mr: 'सह्याद्री हेल्थ क्लिनिक',
    doctor_name_en: 'Dr. Rohan Kulkarni',
    doctor_name_mr: 'डॉ. रोहन कुलकर्णी',
    doctor_reg_no: 'MMC-12345',
    address: 'Station Road, Pune',
    phone: '9822011223',
    rx_header_extra: 'OPD: 10 AM - 2 PM',
  };

  const defaults = resolveRxHeaderConfig({ config: baseConfig, lang: 'en' });
  assert.equal(defaults.clinicName, 'Sahyadri Health Clinic');
  assert.equal(defaults.doctorName, 'Dr. Rohan Kulkarni');
  assert.equal(defaults.doctorRegNo, 'MMC-12345');
  assert.equal(defaults.extraDetails, 'OPD: 10 AM - 2 PM');
  assert.equal(isValidIsoDate(defaults.visitDate), true);

  const customized = resolveRxHeaderConfig({
    config: baseConfig,
    override: {
      clinicName: 'Arogya Care Polyclinic',
      doctorName: 'Dr. Meera Joshi (MD)',
      doctorRegNo: 'MMC-99881',
      extraDetails: 'Mon–Sat 9 AM to 8 PM · Emergency Available',
      visitDate: '2026-12-10',
    },
    lang: 'en',
  });
  assert.equal(customized.clinicName, 'Arogya Care Polyclinic');
  assert.equal(customized.doctorName, 'Dr. Meera Joshi (MD)');
  assert.equal(customized.doctorRegNo, 'MMC-99881');
  assert.equal(customized.extraDetails, 'Mon–Sat 9 AM to 8 PM · Emergency Available');
  assert.equal(customized.visitDate, '2026-12-10');

  // Invalid date override safely falls back
  const safeFallback = resolveRxHeaderConfig({
    config: baseConfig,
    override: { visitDate: 'not-a-date' },
  });
  assert.equal(isValidIsoDate(safeFallback.visitDate), true);

  const waText = formatPrescriptionWhatsAppText({
    lang: 'en',
    clinicName: customized.clinicName,
    doctorName: customized.doctorName,
    doctorRegNo: customized.doctorRegNo,
    extraDetails: customized.extraDetails,
    patientName: 'Asha',
    visitDate: customized.visitDate,
    diagnosis: 'Fever',
    medicines: [{ medicine_name: 'Paracetamol', dosage: '1-0-1', timing: 'after_food', duration_days: 3 }],
    advice: 'Rest',
    prescriptionNote: 'Valid for 15 days. Bring blood report on next visit.',
    followupDays: 3,
  });
  assert.ok(waText.includes('*Arogya Care Polyclinic*'));
  assert.ok(waText.includes('Dr. Meera Joshi (MD) (MMC-99881)'));
  assert.ok(waText.includes('2026-12-10'));
  assert.ok(waText.includes('Mon–Sat 9 AM to 8 PM'));
  assert.ok(waText.includes('Note: Valid for 15 days. Bring blood report on next visit.'));
});

test('resolveRxHeaderConfig and resolvePrescriptionNoteDisplay handle digital signature and notes safely', () => {
  const validPng = 'data:image/png;base64,iVBORw0KGgo=';
  const header = resolveRxHeaderConfig({
    config: {
      clinic_name_en: 'Care Clinic',
      doctor_name_en: 'Dr. Joshi',
      signature_data_url: validPng,
      rx_footer_note: 'Not valid for medico-legal purposes.',
    },
    override: {
      signatureDataUrl: 'data:image/svg+xml,<svg onload=alert(1)>',
    },
  });
  assert.equal(header.signatureDataUrl, '');
  assert.equal(header.footerNote, 'Not valid for medico-legal purposes.');

  const defaultHeader = resolveRxHeaderConfig({
    config: {
      clinic_name_en: 'Care Clinic',
      doctor_name_en: 'Dr. Joshi',
      signature_data_url: validPng,
    },
  });
  assert.equal(defaultHeader.signatureDataUrl, validPng);

  const bothNotes = resolvePrescriptionNoteDisplay({
    visitNote: 'Monitor BP twice daily.',
    clinicFooterNote: 'Bring previous reports on follow-up.',
    lang: 'en',
  });
  assert.equal(bothNotes.primaryNote, 'Monitor BP twice daily.');
  assert.equal(bothNotes.clinicDisclaimer, 'Bring previous reports on follow-up.');

  const dedupedNotes = resolvePrescriptionNoteDisplay({
    visitNote: 'Bring previous reports on follow-up.',
    clinicFooterNote: 'Bring previous reports on follow-up.',
    lang: 'en',
  });
  assert.equal(dedupedNotes.primaryNote, 'Bring previous reports on follow-up.');
  assert.equal(dedupedNotes.clinicDisclaimer, '');

  const fallbackDefault = resolvePrescriptionNoteDisplay({
    visitNote: '',
    clinicFooterNote: '',
    lang: 'en',
    useDefaultFallback: true,
  });
  assert.ok(fallbackDefault.primaryNote.includes('complete the full course'));
});

test('extractMedicineStrength, suggestDefaultRegimen, and searchPharmacyInventoryForRx rank matches with dosages and stock', () => {
  assert.equal(extractMedicineStrength('Paracetamol 650mg'), '650mg');
  assert.equal(extractMedicineStrength('Amoxicillin + Clav 625'), '625');
  assert.equal(extractMedicineStrength('Plain Syrup'), '');

  const customTemplates = [
    {
      name: 'Custom Acid Protocol',
      diagnosis: 'APD',
      medicines_json: JSON.stringify([
        { medicine_name: 'Pantoprazole 40mg', dosage: '1-0-1', timing: 'before_food', duration_days: 10 },
      ]),
      advice: '',
      followup_days: 7,
    },
  ];

  // Saved template overrides generic clinical default
  const pantopRegimen = suggestDefaultRegimen('Pantoprazole 40mg', customTemplates);
  assert.equal(pantopRegimen.dosage, '1-0-1');
  assert.equal(pantopRegimen.timing, 'before_food');
  assert.equal(pantopRegimen.durationDays, 10);

  // Generic clinical default applies when not in template
  const azithroRegimen = suggestDefaultRegimen('Azithromycin 500mg', customTemplates);
  assert.equal(azithroRegimen.dosage, '1-0-0');
  assert.equal(azithroRegimen.timing, 'after_food');
  assert.equal(azithroRegimen.durationDays, 3);

  const inventory = [
    { id: 1, name: 'Paracetamol 650mg', batch_no: 'PCM-204', expiry_date: '2027-08-15', stock_qty: 140, min_stock: 25, mrp: 32, supplier: 'Cipla' },
    { id: 2, name: 'Azithromycin 500mg', batch_no: 'AZM-112', expiry_date: '2027-05-20', stock_qty: 0, min_stock: 20, mrp: 118, supplier: 'Sun Pharma' },
    { id: 3, name: 'Amoxicillin + Clav 625', batch_no: 'AMC-884', expiry_date: '2026-12-18', stock_qty: 11, min_stock: 15, mrp: 195, supplier: 'Alkem' },
    { id: 4, name: 'ORS Electrolyte Sachet', batch_no: 'ORS-019', expiry_date: '2026-11-10', stock_qty: 8, min_stock: 15, mrp: 22, supplier: 'FDC' },
  ];

  const paraMatches = searchPharmacyInventoryForRx({
    query: 'para',
    inventory,
    templates: customTemplates,
    referenceDate: '2026-12-03',
  });
  assert.equal(paraMatches.length, 1);
  assert.equal(paraMatches[0].name, 'Paracetamol 650mg');
  assert.equal(paraMatches[0].strength, '650mg');
  assert.equal(paraMatches[0].suggestedDosage, '1-0-1');
  assert.equal(paraMatches[0].stockQty, 140);
  assert.equal(paraMatches[0].stockStatus, 'ok');

  // Matching by strength/dosage substring
  const strengthMatches = searchPharmacyInventoryForRx({
    query: '500mg',
    inventory,
    referenceDate: '2026-12-03',
  });
  assert.equal(strengthMatches.length, 1);
  assert.equal(strengthMatches[0].name, 'Azithromycin 500mg');
  assert.equal(strengthMatches[0].stockStatus, 'out_of_stock');

  // Matching by expiring/expired/low stock flags
  const amoxMatches = searchPharmacyInventoryForRx({
    query: 'amox',
    inventory,
    referenceDate: '2026-12-03',
  });
  assert.equal(amoxMatches[0].stockStatus, 'expiring_soon');

  const orsMatches = searchPharmacyInventoryForRx({
    query: 'ors',
    inventory,
    referenceDate: '2026-12-03',
  });
  assert.equal(orsMatches[0].stockStatus, 'expired');
});

test('validateNewStaffPin enforces 6-8 non-trivial digits', () => {
  assert.deepEqual(validateNewStaffPin('1234'), { ok: false, error: 'PIN_TOO_WEAK' });
  assert.deepEqual(validateNewStaffPin('12345'), { ok: false, error: 'PIN_TOO_WEAK' });
  assert.deepEqual(validateNewStaffPin('123456789'), { ok: false, error: 'PIN_TOO_WEAK' });
  assert.deepEqual(validateNewStaffPin('123456'), { ok: false, error: 'PIN_TOO_TRIVIAL' });
  assert.deepEqual(validateNewStaffPin('654321'), { ok: false, error: 'PIN_TOO_TRIVIAL' });
  assert.deepEqual(validateNewStaffPin('777777'), { ok: false, error: 'PIN_TOO_TRIVIAL' });
  assert.deepEqual(validateNewStaffPin('592841'), { ok: true, pin: '592841' });
  assert.deepEqual(validateNewStaffPin('84729135'), { ok: true, pin: '84729135' });
});

test('getUnitMrp and calculateConsultationMedicineCharges handle pack sizes, quantities, and external dispensing', () => {
  assert.equal(getUnitMrp({ mrp: 150, units_per_pack: 10 }), 15);
  assert.equal(getUnitMrp({ mrp: 32, units_per_pack: 0 }), 32);

  const charges = calculateConsultationMedicineCharges(
    [
      { medicine_name: 'Paracetamol 650mg', qty: 6, dispense_from_clinic: true },
      { medicine_name: 'Amoxicillin 625mg', qty: 4, dispense_from_clinic: false },
      { medicine_name: 'Pantoprazole 40mg', qty: 5 },
    ],
    [
      { name: 'Paracetamol 650mg', mrp: 30, units_per_pack: 10 },
      { name: 'Amoxicillin 625mg', mrp: 200, units_per_pack: 10 },
      { name: 'Pantoprazole 40mg', mrp: 85, units_per_pack: 1 },
    ]
  );
  // 6 * (30/10) + 0 (dispense_from_clinic: false) + 5 * 85 = 18 + 425 = 443
  assert.equal(charges, 443);
});

test('formatTvAnnouncementText outputs token-only announcements in English and Marathi', () => {
  const enMsg = formatTvAnnouncementText(14, 'en');
  assert.equal(enMsg, 'Token number 14, please proceed to the doctor cabin.');
  const mrMsg = formatTvAnnouncementText(14, 'mr');
  assert.ok(mrMsg.includes('14'));
  assert.ok(mrMsg.includes('टोकन क्रमांक'));
});

test('isPrivateOrLocalOrigin distinguishes LAN/localhost origins from public mobile-data origins', () => {
  assert.equal(isPrivateOrLocalOrigin(''), true);
  assert.equal(isPrivateOrLocalOrigin('http://localhost:3000'), true);
  assert.equal(isPrivateOrLocalOrigin('http://127.0.0.1:3000'), true);
  assert.equal(isPrivateOrLocalOrigin('https://192.168.1.50:3443'), true);
  assert.equal(isPrivateOrLocalOrigin('http://10.0.0.5:3000'), true);
  assert.equal(isPrivateOrLocalOrigin('http://172.16.0.2:3000'), true);
  assert.equal(isPrivateOrLocalOrigin('http://clinic.local:3000'), true);
  assert.equal(isPrivateOrLocalOrigin('https://clinic.example.com'), false);
  assert.equal(isPrivateOrLocalOrigin('https://ais-pre-76pnt3lneut3pdir2ctx7q-759883829210.asia-east1.run.app'), false);
});

test('buildPatientLiveUrl switches between mirror relay and local origin', () => {
  const relayed = buildPatientLiveUrl({
    origin: 'http://192.168.1.25:3000',
    tokenNumber: 18,
    relayPrefs: {
      enabled: true,
      relayUrl: 'https://clinic-live.example.com/',
      mirrorId: 'ab12cd34ef56',
    },
  });
  assert.equal(relayed.url, 'https://clinic-live.example.com/?mirror=AB12CD34EF56&token=18');
  assert.equal(relayed.isPublicMobileData, true);
  assert.equal(relayed.usesMirrorRelay, true);

  const localOnly = buildPatientLiveUrl({
    origin: 'http://192.168.1.25:3000/',
    tokenNumber: 18,
    relayPrefs: { enabled: false, relayUrl: 'https://clinic-live.example.com', mirrorId: 'AB12CD34EF56' },
  });
  assert.equal(localOnly.url, 'http://192.168.1.25:3000/?token=18');
  assert.equal(localOnly.isPublicMobileData, false);
  assert.equal(localOnly.usesMirrorRelay, false);

  const hostedDirect = buildPatientLiveUrl({
    origin: 'https://clinic-live.example.com',
    tokenNumber: 7,
    relayPrefs: null,
  });
  assert.equal(hostedDirect.url, 'https://clinic-live.example.com/?token=7');
  assert.equal(hostedDirect.isPublicMobileData, true);
  assert.equal(hostedDirect.usesMirrorRelay, false);
});

test('formatPatientTokenWhatsAppText outputs EN/MR wait info and respects public URL flag', () => {
  const publicEn = formatPatientTokenWhatsAppText({
    lang: 'en',
    clinicName: 'Seva OPD',
    doctorName: 'Dr. Kulkarni',
    tokenNumber: 12,
    nowServingToken: 8,
    aheadCount: 3,
    estimatedWaitMins: 30,
    liveUrl: 'https://clinic-live.example.com/?mirror=ABCD1234EFGH&token=12',
    isPublicMobileData: true,
  });
  assert.ok(publicEn.includes('#12'));
  assert.ok(publicEn.includes('#8'));
  assert.ok(publicEn.includes('Patients Ahead: 3'));
  assert.ok(publicEn.includes('~30 mins'));
  assert.ok(publicEn.includes('https://clinic-live.example.com/?mirror=ABCD1234EFGH&token=12'));

  const lanOnlyMr = formatPatientTokenWhatsAppText({
    lang: 'mr',
    clinicName: 'सेवा क्लिनिक',
    doctorName: 'डॉ. कुलकर्णी',
    tokenNumber: 12,
    nowServingToken: 8,
    aheadCount: 3,
    estimatedWaitMins: 30,
    liveUrl: 'http://192.168.1.20:3000/?token=12',
    isPublicMobileData: false,
  });
  assert.ok(lanOnlyMr.includes('#12'));
  assert.ok(lanOnlyMr.includes('#8'));
  assert.ok(lanOnlyMr.includes('~30 मिनिटे'));
  assert.equal(lanOnlyMr.includes('192.168.1.20'), false);
});

test('translations en and mr have identical key sets', () => {
  const enKeys = Object.keys(translations.en).sort();
  const mrKeys = Object.keys(translations.mr).sort();
  assert.deepEqual(enKeys, mrKeys);
});

test('selectBestSpeechVoice picks Marathi, Hindi Devanagari fallback, or phonetic English cleanly', () => {
  const withMarathi = [
    { lang: 'en-US', name: 'English US' },
    { lang: 'hi-IN', name: 'Hindi' },
    { lang: 'mr-IN', name: 'Marathi' },
  ];
  const mrExact = selectBestSpeechVoice(withMarathi, 'mr');
  assert.equal(mrExact.voice?.name, 'Marathi');
  assert.equal(mrExact.usesPhoneticFallback, false);

  const withHindiOnly = [
    { lang: 'en-IN', name: 'English India' },
    { lang: 'hi-IN', name: 'Hindi India' },
  ];
  const mrHindiFallback = selectBestSpeechVoice(withHindiOnly, 'mr');
  assert.equal(mrHindiFallback.voice?.name, 'Hindi India');
  assert.equal(mrHindiFallback.usesPhoneticFallback, false);

  const englishOnly = [{ lang: 'en-US', name: 'English US' }];
  const mrPhonetic = selectBestSpeechVoice(englishOnly, 'mr');
  assert.equal(mrPhonetic.voice?.name, 'English US');
  assert.equal(mrPhonetic.usesPhoneticFallback, true);

  const enPick = selectBestSpeechVoice(withHindiOnly, 'en');
  assert.equal(enPick.voice?.name, 'English India');
  assert.equal(enPick.usesPhoneticFallback, false);
});

test('buildTvSpeechSteps handles auto, single language, both languages, and phonetic Marathi text', () => {
  const indicVoices = [
    { lang: 'mr-IN', name: 'Marathi' },
    { lang: 'en-IN', name: 'English IN' },
  ];
  const bothSteps = buildTvSpeechSteps({
    tokenNumber: 9,
    voiceLangMode: 'both',
    uiLang: 'en',
    voices: indicVoices,
  });
  assert.equal(bothSteps.length, 2);
  assert.equal(bothSteps[0].lang, 'mr');
  assert.ok(bothSteps[0].text.includes('टोकन क्रमांक 9'));
  assert.equal(bothSteps[1].lang, 'en');
  assert.ok(bothSteps[1].text.includes('Token number 9'));

  const englishOnlyVoices = [{ lang: 'en-US', name: 'English US' }];
  const mrPhoneticSteps = buildTvSpeechSteps({
    tokenNumber: 9,
    voiceLangMode: 'mr',
    uiLang: 'mr',
    voices: englishOnlyVoices,
  });
  assert.equal(mrPhoneticSteps.length, 1);
  assert.equal(mrPhoneticSteps[0].usesPhoneticFallback, true);
  assert.equal(mrPhoneticSteps[0].text, formatTvAnnouncementPhoneticMarathi(9));
});

test('classifyServerProbeResponse distinguishes live backend, static host, transient cold-start retry, and sticky server state', () => {
  assert.equal(
    classifyServerProbeResponse({ status: 200, contentType: 'application/json; charset=utf-8' }),
    'server'
  );
  assert.equal(
    classifyServerProbeResponse({ status: 404, contentType: 'text/html' }),
    'static_host'
  );
  assert.equal(
    classifyServerProbeResponse({ status: 200, contentType: 'text/html; charset=utf-8' }),
    'static_host'
  );
  assert.equal(
    classifyServerProbeResponse({ status: 503, contentType: 'text/plain' }),
    'retry'
  );
  assert.equal(
    classifyServerProbeResponse({ networkError: true }),
    'retry'
  );
  assert.equal(
    classifyServerProbeResponse({ networkError: true, previouslyReachable: true }),
    'server'
  );
});

test('formatInstallationCodeInput groups 16 alphanumeric characters cleanly and translations stay in parity', () => {
  assert.equal(formatInstallationCodeInput('ab12 cd34-ef56 gh78!!zz'), 'AB12-CD34-EF56-GH78');
  assert.equal(formatInstallationCodeInput('ab12c'), 'AB12-C');
  assert.equal(formatInstallationCodeInput('---'), '');

  const enKeys = Object.keys(translations.en).sort();
  const mrKeys = Object.keys(translations.mr).sort();
  assert.deepEqual(enKeys, mrKeys);

  const recoveryKeys = [
    'forgotOwnerPinBtn',
    'forgotOwnerPinTitle',
    'forgotOwnerPinDesc',
    'forgotOwnerPinSafeNote',
    'recoveryInstallCodeLabel',
    'recoveryInstallCodePlaceholder',
    'recoveryNewPinLabel',
    'recoveryConfirmPinLabel',
    'recoveryResetBtn',
    'recoveryResettingBtn',
    'recoveryInvalidCodeFormatError',
    'recoveryInvalidCodeError',
    'ownerPinRecoveredToast',
  ];
  for (const key of recoveryKeys) {
    const enVal = String((translations.en as Record<string, string>)[key] || '');
    const mrVal = String((translations.mr as Record<string, string>)[key] || '');
    assert.ok(enVal.length > 0, `Missing en.${key}`);
    assert.ok(mrVal.length > 0, `Missing mr.${key}`);
    assert.equal(/[\u0900-\u097F]/.test(enVal), false, `Devanagari leaked into en.${key}`);
  }
});
