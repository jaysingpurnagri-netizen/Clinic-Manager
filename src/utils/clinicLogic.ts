export interface QueueEntry {
  id: number;
  token_number: number;
  status: 'WAITING' | 'SERVING' | 'COMPLETED' | 'SKIPPED' | 'BILLED';
  visit_date: string;
}

export interface MedicineItem {
  id: number;
  name: string;
  batch_no: string;
  expiry_date: string;
  stock_qty: number;
  min_stock?: number;
  mrp: number;
  units_per_pack?: number;
  supplier?: string;
}

export interface PrescriptionLine {
  medicine_id?: number | null;
  medicine_name: string;
  dosage: string;
  timing: 'after_food' | 'before_food' | 'with_food' | 'at_night' | string;
  duration_days: number;
  qty?: number;
  dispense_from_clinic?: boolean;
  unit_price?: number;
  line_total?: number;
}

export type StockAlertStatus = 'expired' | 'expiring_soon' | 'low_stock' | 'ok';

export function getTodayIsoDate(now = new Date()): string {
  const year = now.getFullYear();
  const month = String(now.getMonth() + 1).padStart(2, '0');
  const day = String(now.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

export function getNextTokenNumber(todayTokens: Array<{ token_number: number }>): number {
  if (!todayTokens || todayTokens.length === 0) return 1;
  let maxToken = 0;
  for (const row of todayTokens) {
    if (Number(row.token_number) > maxToken) {
      maxToken = Number(row.token_number);
    }
  }
  return maxToken + 1;
}

export function computeQueueStats(
  entries: QueueEntry[],
  avgConsultMins = 10
): {
  nowServing: QueueEntry | null;
  waitingList: QueueEntry[];
  completedCount: number;
  skippedCount: number;
  estimatedWaitForNewPatientMins: number;
} {
  const nowServing = entries.find((e) => e.status === 'SERVING') ?? null;
  const waitingList = entries
    .filter((e) => e.status === 'WAITING')
    .sort((a, b) => a.token_number - b.token_number);
  const completedCount = entries.filter(
    (e) => e.status === 'COMPLETED' || e.status === 'BILLED'
  ).length;
  const skippedCount = entries.filter((e) => e.status === 'SKIPPED').length;
  const aheadCount = waitingList.length + (nowServing ? 1 : 0);
  const estimatedWaitForNewPatientMins = aheadCount * Math.max(1, Number(avgConsultMins) || 10);

  return {
    nowServing,
    waitingList,
    completedCount,
    skippedCount,
    estimatedWaitForNewPatientMins,
  };
}

export function getPatientQueuePosition(
  entries: QueueEntry[],
  tokenNumber: number,
  avgConsultMins = 10
): {
  found: boolean;
  status: string;
  aheadCount: number;
  estimatedWaitMins: number;
  nowServingToken: number | null;
} {
  const nowServing = entries.find((e) => e.status === 'SERVING') ?? null;
  const target = entries.find((e) => Number(e.token_number) === Number(tokenNumber));

  if (!target) {
    return {
      found: false,
      status: 'UNKNOWN',
      aheadCount: 0,
      estimatedWaitMins: 0,
      nowServingToken: nowServing ? nowServing.token_number : null,
    };
  }

  if (target.status === 'SERVING') {
    return {
      found: true,
      status: 'SERVING',
      aheadCount: 0,
      estimatedWaitMins: 0,
      nowServingToken: target.token_number,
    };
  }

  if (target.status === 'COMPLETED' || target.status === 'BILLED') {
    return {
      found: true,
      status: target.status,
      aheadCount: 0,
      estimatedWaitMins: 0,
      nowServingToken: nowServing ? nowServing.token_number : null,
    };
  }

  if (target.status === 'SKIPPED') {
    return {
      found: true,
      status: 'SKIPPED',
      aheadCount: 0,
      estimatedWaitMins: 0,
      nowServingToken: nowServing ? nowServing.token_number : null,
    };
  }

  const waitingAhead = entries.filter(
    (e) => e.status === 'WAITING' && e.token_number < target.token_number
  ).length;
  const aheadCount = waitingAhead + (nowServing ? 1 : 0);

  return {
    found: true,
    status: 'WAITING',
    aheadCount,
    estimatedWaitMins: aheadCount * Math.max(1, Number(avgConsultMins) || 10),
    nowServingToken: nowServing ? nowServing.token_number : null,
  };
}

export function classifyStockItem(
  item: Pick<MedicineItem, 'stock_qty' | 'min_stock' | 'expiry_date'>,
  referenceDate = getTodayIsoDate()
): StockAlertStatus {
  if (item.expiry_date) {
    const expMs = new Date(`${item.expiry_date}T00:00:00`).getTime();
    const refMs = new Date(`${referenceDate}T00:00:00`).getTime();
    if (!Number.isNaN(expMs) && !Number.isNaN(refMs)) {
      const diffDays = Math.floor((expMs - refMs) / (1000 * 60 * 60 * 24));
      if (diffDays < 0) return 'expired';
      if (diffDays <= 30) return 'expiring_soon';
    }
  }
  const threshold = Number(item.min_stock ?? 15);
  if (Number(item.stock_qty) <= threshold) {
    return 'low_stock';
  }
  return 'ok';
}

export function calculateBillTotal(
  consultationFee: number,
  medicineCharges: number,
  discount = 0
): {
  consultationFee: number;
  medicineCharges: number;
  discount: number;
  grandTotal: number;
} {
  const fee = Math.max(0, Number(consultationFee) || 0);
  const meds = Math.max(0, Number(medicineCharges) || 0);
  const disc = Math.max(0, Number(discount) || 0);
  const grandTotal = Math.max(0, Math.round((fee + meds - disc) * 100) / 100);
  return {
    consultationFee: fee,
    medicineCharges: meds,
    discount: disc,
    grandTotal,
  };
}

export function estimateDosageQuantity(dosage: string, durationDays: number): number {
  const parts = String(dosage || '1-0-1')
    .split('-')
    .map((p) => Number(p.trim()) || 0);
  const dailyDose = parts.reduce((sum, n) => sum + n, 0) || 1;
  const days = Math.max(1, Number(durationDays) || 1);
  return Math.ceil(dailyDose * days);
}

export function escapeCsvCell(value: unknown): string {
  const isNum = typeof value === 'number';
  let str = value === null || value === undefined ? '' : String(value);
  if (!isNum && /^[=+\-@\t\r]/.test(str)) {
    str = `'${str}`;
  }
  if (str.includes('"') || str.includes(',') || str.includes('\n') || str.includes('\r')) {
    return `"${str.replace(/"/g, '""')}"`;
  }
  return str;
}

export function buildCsvWithBom(
  headers: string[],
  rows: Array<Array<unknown>>
): string {
  const BOM = '\uFEFF';
  const headerLine = headers.map(escapeCsvCell).join(',');
  const bodyLines = rows.map((row) => row.map(escapeCsvCell).join(','));
  return BOM + [headerLine, ...bodyLines].join('\r\n');
}

export function validateIndianMobile(mobile: string): boolean {
  return /^[6-9]\d{9}$/.test(String(mobile || '').trim());
}

export function sanitizeIndianPhoneDigits(mobile: unknown): string {
  const digits = String(mobile || '').replace(/\D/g, '');
  if (/^[6-9]\d{9}$/.test(digits)) return digits;
  if (/^91[6-9]\d{9}$/.test(digits)) return digits.slice(2);
  return '';
}

export function isValidIsoDate(value: unknown): boolean {
  const str = String(value || '').trim();
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(str);
  if (!match) return false;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const dt = new Date(Date.UTC(year, month - 1, day));
  return (
    dt.getUTCFullYear() === year &&
    dt.getUTCMonth() === month - 1 &&
    dt.getUTCDate() === day
  );
}

const SAFE_LOGO_DATA_URL_RE = /^data:image\/(png|jpeg|webp);base64,[A-Za-z0-9+/=]+$/;
const MAX_LOGO_DATA_URL_LENGTH = 1_500_000;

export function isValidLogoDataUrl(value: unknown): boolean {
  if (value === null || value === undefined || value === '') return true;
  if (typeof value !== 'string') return false;
  const trimmed = value.trim();
  if (!trimmed) return true;
  if (trimmed.length > MAX_LOGO_DATA_URL_LENGTH) return false;
  return SAFE_LOGO_DATA_URL_RE.test(trimmed);
}

export function sanitizeLogoDataUrl(value: unknown): string {
  if (typeof value !== 'string') return '';
  const trimmed = value.trim();
  return isValidLogoDataUrl(trimmed) ? trimmed : '';
}

const INSTALL_CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
export const INSTALLATION_CODE_LENGTH = 16;

export function normalizeInstallationCode(value: unknown): string {
  const cleaned = String(value || '')
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, '');
  return cleaned;
}

export function isValidInstallationCode(value: unknown): boolean {
  return /^[A-Z0-9]{16}$/.test(normalizeInstallationCode(value));
}

export function formatInstallationCode(value: unknown): string {
  const norm = normalizeInstallationCode(value);
  if (norm.length !== INSTALLATION_CODE_LENGTH) return String(value || '');
  return `${norm.slice(0, 4)}-${norm.slice(4, 8)}-${norm.slice(8, 12)}-${norm.slice(12, 16)}`;
}

export function formatInstallationCodeInput(value: unknown): string {
  const norm = normalizeInstallationCode(value).slice(0, INSTALLATION_CODE_LENGTH);
  if (!norm) return '';
  const groups: string[] = [];
  for (let i = 0; i < norm.length; i += 4) {
    groups.push(norm.slice(i, i + 4));
  }
  return groups.join('-');
}

export function generateInstallationCode(): string {
  const bytes = new Uint8Array(INSTALLATION_CODE_LENGTH);
  if (typeof globalThis.crypto?.getRandomValues === 'function') {
    globalThis.crypto.getRandomValues(bytes);
  } else {
    for (let i = 0; i < bytes.length; i += 1) {
      bytes[i] = Math.floor(Math.random() * 256);
    }
  }
  let code = '';
  for (let i = 0; i < INSTALLATION_CODE_LENGTH; i += 1) {
    code += INSTALL_CODE_ALPHABET[bytes[i] % INSTALL_CODE_ALPHABET.length];
  }
  return code;
}

export type MobileInstallPlatform = 'android' | 'ios' | 'desktop';

export function detectMobileInstallPlatform(
  userAgent: unknown,
  maxTouchPoints = 0
): MobileInstallPlatform {
  const ua = String(userAgent || '').toLowerCase();
  if (/iphone|ipad|ipod/.test(ua)) return 'ios';
  if (/macintosh/.test(ua) && Number(maxTouchPoints) > 1) return 'ios';
  if (/android/.test(ua)) return 'android';
  return 'desktop';
}

export function isExplicitTvRoute(pathname: unknown = '', search: unknown = ''): boolean {
  const cleanPath = String(pathname || '').trim().replace(/\/+$/, '') || '/';
  if (cleanPath.toLowerCase() === '/tv') return true;
  const rawSearch = String(search || '').trim();
  if (!rawSearch) return false;
  const params = new URLSearchParams(rawSearch.startsWith('?') ? rawSearch.slice(1) : rawSearch);
  return params.get('tv') === '1';
}

export function isTvAutoSetupQuery(pathname: unknown = '', search: unknown = ''): boolean {
  if (!isExplicitTvRoute(pathname, search)) return false;
  const rawSearch = String(search || '').trim();
  if (!rawSearch) return false;
  const params = new URLSearchParams(rawSearch.startsWith('?') ? rawSearch.slice(1) : rawSearch);
  return params.get('auto') === '1';
}

export function buildMobileInstallUrls(baseOrigin: unknown): {
  staffAppUrl: string;
  tvDisplayUrl: string;
  tvShortUrl: string;
  tvAutoDisplayUrl: string;
  mobileInstallUrl: string;
} {
  const cleanOrigin = String(baseOrigin || 'http://localhost:3000').trim().replace(/\/+$/, '');
  return {
    staffAppUrl: cleanOrigin,
    tvDisplayUrl: `${cleanOrigin}/?tv=1`,
    tvShortUrl: `${cleanOrigin}/tv`,
    tvAutoDisplayUrl: `${cleanOrigin}/tv?auto=1`,
    mobileInstallUrl: `${cleanOrigin}/?install=1`,
  };
}

export function formatCurrencyINR(amount: number): string {
  const val = Number(amount) || 0;
  return `₹${val.toLocaleString('en-IN', {
    minimumFractionDigits: val % 1 === 0 ? 0 : 2,
    maximumFractionDigits: 2,
  })}`;
}

export const DEFAULT_CLINIC_RX_NOTE = {
  en: 'Please complete the full course of prescribed medicines. Bring this prescription & lab reports on your follow-up visit. Contact the clinic immediately in case of any drug allergy or emergency.',
  mr: 'कृपया नेमून दिलेल्या औषधांचा पूर्ण कोर्स घ्यावा. पुढील भेटीच्या वेळी हे प्रिस्क्रिप्शन व तपासणी अहवाल सोबत आणावेत. कोणत्याही औषधाची अ‍ॅलर्जी किंवा आपत्कालीन स्थिती उद्भवल्यास त्वरित क्लिनिकशी संपर्क साधावा.',
};

export const CLINIC_RX_NOTE_PRESETS = [
  {
    id: 'complete_course',
    labelEn: 'Complete Course & Emergency',
    labelMr: 'पूर्ण कोर्स व आपत्कालीन सूचना',
    textEn:
      'Please complete the full course of prescribed medicines. Bring this prescription & lab reports on your follow-up visit. Contact the clinic immediately in case of any drug allergy or emergency.',
    textMr:
      'कृपया नेमून दिलेल्या औषधांचा पूर्ण कोर्स घ्यावा. पुढील भेटीच्या वेळी हे प्रिस्क्रिप्शन व तपासणी अहवाल सोबत आणावेत. कोणत्याही औषधाची अ‍ॅलर्जी किंवा आपत्कालीन स्थिती उद्भवल्यास त्वरित क्लिनिकशी संपर्क साधावा.',
  },
  {
    id: 'validity_disclaimer',
    labelEn: '15-Day Validity & OPD Notice',
    labelMr: '१५ दिवस वैधता व बाह्यरुग्ण सूचना',
    textEn:
      'This prescription is valid for 15 days from the date of issue. Not valid for medico-legal or insurance certification purposes.',
    textMr:
      'हे प्रिस्क्रिप्शन तपासणीच्या तारखेपासून १५ दिवसांसाठी वैध आहे. वैद्यकीय-कायदेशीर (Medico-Legal) किंवा विमा प्रमाणपत्रासाठी ग्राह्य धरले जाणार नाही.',
  },
  {
    id: 'labs_and_review',
    labelEn: 'Lab Reports & Vitals Review',
    labelMr: 'तपासणी अहवाल व पाठपुरावा',
    textEn:
      'Complete advised investigations prior to your next consultation. Avoid self-medication or altering doses without doctor consultation.',
    textMr:
      'पुढील तपासणीपूर्वी सुचविलेल्या रक्त/इतर तपासण्या पूर्ण कराव्यात. डॉक्टरांच्या सल्ल्याशिवाय औषधांची मात्रा बदलू नये किंवा स्व-औषधोपचार करू नये.',
  },
];

export interface RxHeaderOverride {
  clinicName?: string;
  doctorName?: string;
  doctorRegNo?: string;
  address?: string;
  phone?: string;
  extraDetails?: string;
  visitDate?: string;
  signatureDataUrl?: string;
  footerNote?: string;
}

export interface ResolvedRxHeader {
  clinicName: string;
  doctorName: string;
  doctorRegNo: string;
  address: string;
  phone: string;
  extraDetails: string;
  visitDate: string;
  signatureDataUrl: string;
  footerNote: string;
}

export function resolveRxHeaderConfig(params: {
  config?: Record<string, unknown> | null;
  override?: RxHeaderOverride | null;
  lang?: 'en' | 'mr';
  fallbackDate?: string;
}): ResolvedRxHeader {
  const cfg = params?.config || {};
  const ov = params?.override || {};
  const lang = params?.lang === 'mr' ? 'mr' : 'en';

  const defaultClinicName =
    lang === 'mr'
      ? String(cfg.clinic_name_mr || cfg.clinic_name_en || '').trim()
      : String(cfg.clinic_name_en || cfg.clinic_name_mr || '').trim();
  const defaultDoctorName =
    lang === 'mr'
      ? String(cfg.doctor_name_mr || cfg.doctor_name_en || '').trim()
      : String(cfg.doctor_name_en || cfg.doctor_name_mr || '').trim();
  const defaultDoctorRegNo = String(cfg.doctor_reg_no || '').trim();
  const defaultAddress = String(cfg.address || '').trim();
  const defaultPhone = String(cfg.phone || '').trim();
  const defaultExtraDetails = String(cfg.rx_header_extra || '').trim();
  const defaultSignature = sanitizeLogoDataUrl(cfg.signature_data_url);
  const defaultFooterNote = String(cfg.rx_footer_note || '').trim();
  const fallbackDate = isValidIsoDate(params?.fallbackDate)
    ? String(params?.fallbackDate).trim()
    : getTodayIsoDate();

  const clinicName = ov.clinicName !== undefined ? String(ov.clinicName).trim() : defaultClinicName;
  const doctorName = ov.doctorName !== undefined ? String(ov.doctorName).trim() : defaultDoctorName;
  const doctorRegNo = ov.doctorRegNo !== undefined ? String(ov.doctorRegNo).trim() : defaultDoctorRegNo;
  const address = ov.address !== undefined ? String(ov.address).trim() : defaultAddress;
  const phone = ov.phone !== undefined ? String(ov.phone).trim() : defaultPhone;
  const extraDetails = ov.extraDetails !== undefined ? String(ov.extraDetails).trim() : defaultExtraDetails;
  const signatureDataUrl =
    ov.signatureDataUrl !== undefined
      ? sanitizeLogoDataUrl(ov.signatureDataUrl)
      : defaultSignature;
  const footerNote =
    ov.footerNote !== undefined ? String(ov.footerNote).trim() : defaultFooterNote;
  const rawDate = String(ov.visitDate || '').trim();
  const visitDate = isValidIsoDate(rawDate) ? rawDate : fallbackDate;

  return {
    clinicName,
    doctorName,
    doctorRegNo,
    address,
    phone,
    extraDetails,
    visitDate,
    signatureDataUrl,
    footerNote,
  };
}

export function resolvePrescriptionNoteDisplay(params: {
  visitNote?: unknown;
  clinicFooterNote?: unknown;
  lang?: 'en' | 'mr';
  useDefaultFallback?: boolean;
}): {
  primaryNote: string;
  clinicDisclaimer: string;
} {
  const visitNote = String(params?.visitNote || '').trim();
  const rawFooter = String(params?.clinicFooterNote || '').trim();
  const lang = params?.lang === 'mr' ? 'mr' : 'en';
  const fallbackFooter = params?.useDefaultFallback ? DEFAULT_CLINIC_RX_NOTE[lang] : '';
  const clinicFooter = rawFooter || fallbackFooter;

  if (visitNote && clinicFooter && visitNote.toLowerCase() !== clinicFooter.toLowerCase()) {
    return {
      primaryNote: visitNote,
      clinicDisclaimer: clinicFooter,
    };
  }
  return {
    primaryNote: visitNote || clinicFooter,
    clinicDisclaimer: '',
  };
}

export function formatPrescriptionWhatsAppText(params: {
  lang: 'en' | 'mr';
  clinicName: string;
  doctorName: string;
  doctorRegNo?: string;
  extraDetails?: string;
  patientName: string;
  visitDate: string;
  diagnosis: string;
  medicines: PrescriptionLine[];
  advice: string;
  prescriptionNote?: string;
  followupDays: number;
}): string {
  const {
    lang,
    clinicName,
    doctorName,
    doctorRegNo,
    extraDetails,
    patientName,
    visitDate,
    diagnosis,
    medicines,
    advice,
    prescriptionNote,
    followupDays,
  } = params;
  const cleanReg = String(doctorRegNo || '').trim();
  const cleanExtra = String(extraDetails || '').trim();
  const cleanNote = String(prescriptionNote || '').trim();
  const docDisplay = cleanReg ? `${doctorName} (${cleanReg})` : doctorName;

  if (lang === 'mr') {
    const medLines = medicines
      .map(
        (m, idx) =>
          `${idx + 1}. ${m.medicine_name} (${m.dosage}) - ${m.duration_days} दिवस`
      )
      .join('\n');
    return [
      `*${clinicName}*`,
      `डॉक्टर: ${docDisplay}`,
      cleanExtra ? cleanExtra : '',
      `रुग्ण: ${patientName} | तारीख: ${visitDate}`,
      `निदान: ${diagnosis || '-'}`,
      ``,
      `*औषधे:*`,
      medLines || '-',
      advice ? `\nसल्ला: ${advice}` : '',
      cleanNote ? `\nसूचना: ${cleanNote}` : '',
      followupDays > 0 ? `\nपुढील तपासणी: ${followupDays} दिवसांनी` : '',
    ]
      .filter(Boolean)
      .join('\n');
  }

  const medLines = medicines
    .map(
      (m, idx) =>
        `${idx + 1}. ${m.medicine_name} (${m.dosage}) - ${m.duration_days} days`
    )
    .join('\n');
  return [
    `*${clinicName}*`,
    `Doctor: ${docDisplay}`,
    cleanExtra ? cleanExtra : '',
    `Patient: ${patientName} | Date: ${visitDate}`,
    `Diagnosis: ${diagnosis || '-'}`,
    ``,
    `*Medicines:*`,
    medLines || '-',
    advice ? `\nAdvice: ${advice}` : '',
    cleanNote ? `\nNote: ${cleanNote}` : '',
    followupDays > 0 ? `\nFollow-up after: ${followupDays} days` : '',
  ]
    .filter(Boolean)
    .join('\n');
}

export interface BillingRecord {
  id?: number;
  bill_date: string;
  consult_fee: number;
  medicine_charges: number;
  discount?: number;
  total_amount: number;
  payment_mode: string;
}

export interface RevenueBucket {
  key: string;
  label: string;
  shortLabel: string;
  startDate: string;
  endDate: string;
  totalRevenue: number;
  consultTotal: number;
  medicineTotal: number;
  discountTotal: number;
  cashTotal: number;
  upiTotal: number;
  billCount: number;
}

export interface RevenueReportResult {
  mode: 'weekly' | 'monthly';
  buckets: RevenueBucket[];
  totalRevenue: number;
  consultTotal: number;
  medicineTotal: number;
  cashTotal: number;
  upiTotal: number;
  totalBills: number;
  averageRevenue: number;
  peakBucket: RevenueBucket | null;
}

const SHORT_MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

function parseIsoParts(iso: string): { y: number; m: number; d: number } | null {
  const match = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(iso || '').trim());
  if (!match) return null;
  return {
    y: Number(match[1]),
    m: Number(match[2]),
    d: Number(match[3]),
  };
}

function toIsoDate(year: number, monthIndex0: number, day: number): string {
  const dt = new Date(year, monthIndex0, day);
  return getTodayIsoDate(dt);
}

export function computeRevenueReport(
  bills: BillingRecord[],
  mode: 'weekly' | 'monthly' = 'monthly',
  referenceDate = getTodayIsoDate()
): RevenueReportResult {
  const safeBills = Array.isArray(bills) ? bills : [];
  const refParts = parseIsoParts(referenceDate) || parseIsoParts(getTodayIsoDate())!;
  const refDateObj = new Date(refParts.y, refParts.m - 1, refParts.d);

  const buckets: RevenueBucket[] = [];

  if (mode === 'monthly') {
    for (let offset = 5; offset >= 0; offset -= 1) {
      const monthDate = new Date(refDateObj.getFullYear(), refDateObj.getMonth() - offset, 1);
      const y = monthDate.getFullYear();
      const m0 = monthDate.getMonth();
      const key = `${y}-${String(m0 + 1).padStart(2, '0')}`;
      const startDate = toIsoDate(y, m0, 1);
      const lastDay = new Date(y, m0 + 1, 0).getDate();
      const endDate = toIsoDate(y, m0, lastDay);
      buckets.push({
        key,
        label: `${SHORT_MONTHS[m0]} ${y}`,
        shortLabel: SHORT_MONTHS[m0],
        startDate,
        endDate,
        totalRevenue: 0,
        consultTotal: 0,
        medicineTotal: 0,
        discountTotal: 0,
        cashTotal: 0,
        upiTotal: 0,
        billCount: 0,
      });
    }
  } else {
    // Monday-anchored 8 weeks ending with the week containing referenceDate
    const dayOfWeek = refDateObj.getDay(); // 0 = Sun, 1 = Mon ...
    const diffToMonday = dayOfWeek === 0 ? -6 : 1 - dayOfWeek;
    const currentMonday = new Date(
      refDateObj.getFullYear(),
      refDateObj.getMonth(),
      refDateObj.getDate() + diffToMonday
    );

    for (let offset = 7; offset >= 0; offset -= 1) {
      const startObj = new Date(
        currentMonday.getFullYear(),
        currentMonday.getMonth(),
        currentMonday.getDate() - offset * 7
      );
      const endObj = new Date(
        startObj.getFullYear(),
        startObj.getMonth(),
        startObj.getDate() + 6
      );
      const startDate = getTodayIsoDate(startObj);
      const endDate = getTodayIsoDate(endObj);
      const startLabel = `${startObj.getDate()} ${SHORT_MONTHS[startObj.getMonth()]}`;
      const endLabel = `${endObj.getDate()} ${SHORT_MONTHS[endObj.getMonth()]}`;
      buckets.push({
        key: startDate,
        label: `${startLabel} – ${endLabel}`,
        shortLabel: startLabel,
        startDate,
        endDate,
        totalRevenue: 0,
        consultTotal: 0,
        medicineTotal: 0,
        discountTotal: 0,
        cashTotal: 0,
        upiTotal: 0,
        billCount: 0,
      });
    }
  }

  for (const bill of safeBills) {
    const billDate = String(bill?.bill_date || '').slice(0, 10);
    if (!billDate) continue;
    const target = buckets.find((b) => billDate >= b.startDate && billDate <= b.endDate);
    if (!target) continue;

    const total = Number(bill.total_amount) || 0;
    const consult = Number(bill.consult_fee) || 0;
    const meds = Number(bill.medicine_charges) || 0;
    const disc = Number(bill.discount) || 0;

    target.totalRevenue = Math.round((target.totalRevenue + total) * 100) / 100;
    target.consultTotal = Math.round((target.consultTotal + consult) * 100) / 100;
    target.medicineTotal = Math.round((target.medicineTotal + meds) * 100) / 100;
    target.discountTotal = Math.round((target.discountTotal + disc) * 100) / 100;
    if (bill.payment_mode === 'Cash') {
      target.cashTotal = Math.round((target.cashTotal + total) * 100) / 100;
    } else {
      target.upiTotal = Math.round((target.upiTotal + total) * 100) / 100;
    }
    target.billCount += 1;
  }

  let totalRevenue = 0;
  let consultTotal = 0;
  let medicineTotal = 0;
  let cashTotal = 0;
  let upiTotal = 0;
  let totalBills = 0;
  let peakBucket: RevenueBucket | null = null;

  for (const b of buckets) {
    totalRevenue = Math.round((totalRevenue + b.totalRevenue) * 100) / 100;
    consultTotal = Math.round((consultTotal + b.consultTotal) * 100) / 100;
    medicineTotal = Math.round((medicineTotal + b.medicineTotal) * 100) / 100;
    cashTotal = Math.round((cashTotal + b.cashTotal) * 100) / 100;
    upiTotal = Math.round((upiTotal + b.upiTotal) * 100) / 100;
    totalBills += b.billCount;
    if (!peakBucket || b.totalRevenue > peakBucket.totalRevenue) {
      peakBucket = b;
    }
  }

  const averageRevenue =
    buckets.length > 0 ? Math.round((totalRevenue / buckets.length) * 100) / 100 : 0;

  return {
    mode,
    buckets,
    totalRevenue,
    consultTotal,
    medicineTotal,
    cashTotal,
    upiTotal,
    totalBills,
    averageRevenue,
    peakBucket: peakBucket && peakBucket.totalRevenue > 0 ? peakBucket : null,
  };
}

export interface RxTemplateRecord {
  id?: number;
  name: string;
  diagnosis: string;
  medicines_json?: string;
  medicines?: PrescriptionLine[];
  advice: string;
  followup_days: number;
  created_at?: string;
}

export function parseMedicinesJson(
  raw: string | PrescriptionLine[] | null | undefined
): PrescriptionLine[] {
  let list: unknown[] = [];
  if (Array.isArray(raw)) {
    list = raw;
  } else if (typeof raw === 'string' && raw.trim()) {
    try {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) {
        list = parsed;
      }
    } catch {
      return [];
    }
  }

  return list
    .filter((item): item is Record<string, unknown> => Boolean(item) && typeof item === 'object')
    .map((item): PrescriptionLine | null => {
      const name = String(item.medicine_name || '').trim();
      if (!name) return null;
      const dosage = String(item.dosage || '1-0-1').trim() || '1-0-1';
      const timing = String(item.timing || 'after_food').trim() || 'after_food';
      const durationDays = Math.max(1, Number(item.duration_days) || 1);
      const qty =
        Number(item.qty) > 0
          ? Math.round(Number(item.qty))
          : estimateDosageQuantity(dosage, durationDays);
      return {
        medicine_name: name,
        dosage,
        timing,
        duration_days: durationDays,
        qty,
      };
    })
    .filter((m): m is PrescriptionLine => m !== null);
}

export function applyPrescriptionTemplate(
  template: RxTemplateRecord,
  current?: { diagnosis?: string; advice?: string; followupDays?: number }
): {
  medicines: PrescriptionLine[];
  diagnosis: string;
  advice: string;
  followupDays: number;
} {
  const sourceMeds =
    Array.isArray(template.medicines) && template.medicines.length > 0
      ? template.medicines
      : template.medicines_json;
  const medicines = parseMedicinesJson(sourceMeds);
  const currentDiag = String(current?.diagnosis || '').trim();
  const currentAdvice = String(current?.advice || '').trim();
  const currentFollowup = Number(current?.followupDays) || 0;

  return {
    medicines,
    diagnosis: currentDiag || String(template.diagnosis || '').trim(),
    advice: currentAdvice || String(template.advice || '').trim(),
    followupDays: currentFollowup > 0 ? currentFollowup : Math.max(0, Number(template.followup_days) || 0),
  };
}

export function mergeTemplateMedicines(
  existing: PrescriptionLine[],
  incoming: PrescriptionLine[]
): PrescriptionLine[] {
  const result = [...parseMedicinesJson(existing)];
  const seen = new Set(result.map((m) => m.medicine_name.toLowerCase()));
  for (const med of parseMedicinesJson(incoming)) {
    const key = med.medicine_name.toLowerCase();
    if (!seen.has(key)) {
      seen.add(key);
      result.push(med);
    }
  }
  return result;
}

const KNOWN_TRIVIAL_PINS = new Set([
  '1234',
  '2222',
  '3333',
  '4444',
  '0000',
  '1111',
  '123456',
  '000000',
  '111111',
  '654321',
]);

export function isTrivialStaffPin(pin: string): boolean {
  const clean = String(pin || '').trim();
  if (!clean) return true;
  if (KNOWN_TRIVIAL_PINS.has(clean)) return true;
  if (/^(\d)\1+$/.test(clean)) return true;
  let asc = true;
  let desc = true;
  for (let i = 1; i < clean.length; i += 1) {
    const prev = Number(clean[i - 1]);
    const curr = Number(clean[i]);
    if (curr !== (prev + 1) % 10) asc = false;
    if (curr !== (prev + 9) % 10) desc = false;
  }
  return asc || desc;
}

export function validateStaffPin(pin: string): boolean {
  return /^\d{4,8}$/.test(String(pin || '').trim());
}

export function validateNewStaffPin(pin: string): {
  ok: boolean;
  error?: 'PIN_TOO_WEAK' | 'PIN_TOO_TRIVIAL';
  pin?: string;
} {
  const clean = String(pin || '').trim();
  if (!/^\d{6,8}$/.test(clean)) {
    return { ok: false, error: 'PIN_TOO_WEAK' };
  }
  if (isTrivialStaffPin(clean)) {
    return { ok: false, error: 'PIN_TOO_TRIVIAL' };
  }
  return { ok: true, pin: clean };
}

export function getUnitMrp(item: { mrp?: number; units_per_pack?: number } | null | undefined): number {
  const mrp = Math.max(0, Number(item?.mrp) || 0);
  const unitsPerPack = Math.max(1, Math.round(Number(item?.units_per_pack) || 1));
  return Math.round((mrp / unitsPerPack) * 100) / 100;
}

export function formatTvAnnouncementText(tokenNumber: number | string, lang: 'en' | 'mr' = 'en'): string {
  const tok = String(tokenNumber || '').trim();
  if (lang === 'mr') {
    return `टोकन क्रमांक ${tok}, कृपया डॉक्टरांच्या केबिनमध्ये यावे.`;
  }
  return `Token number ${tok}, please proceed to the doctor cabin.`;
}

export function formatTvAnnouncementPhoneticMarathi(tokenNumber: number | string): string {
  const tok = String(tokenNumber || '').trim();
  return `Token number ${tok}, kripaya doctor cabin madhe yave.`;
}

export type TvVoiceLanguageMode = 'auto' | 'en' | 'mr' | 'both';

export interface SpeechVoiceDescriptor {
  lang?: string;
  name?: string;
  localService?: boolean;
  default?: boolean;
}

export interface SelectedSpeechVoice<T extends SpeechVoiceDescriptor = SpeechVoiceDescriptor> {
  voice: T | null;
  speechLang: string;
  usesPhoneticFallback: boolean;
}

export function selectBestSpeechVoice<T extends SpeechVoiceDescriptor>(
  voices: T[] | null | undefined,
  targetLang: 'en' | 'mr'
): SelectedSpeechVoice<T> {
  const list = Array.isArray(voices) ? voices.filter((v) => v && typeof v.lang === 'string') : [];
  const norm = (v: SpeechVoiceDescriptor) => String(v.lang || '').trim().toLowerCase().replace(/_/g, '-');

  if (targetLang === 'mr') {
    const exactMr =
      list.find((v) => norm(v) === 'mr-in') ||
      list.find((v) => norm(v).startsWith('mr-')) ||
      list.find((v) => norm(v) === 'mr');
    if (exactMr) {
      return {
        voice: exactMr,
        speechLang: exactMr.lang || 'mr-IN',
        usesPhoneticFallback: false,
      };
    }
    const exactHi =
      list.find((v) => norm(v) === 'hi-in') ||
      list.find((v) => norm(v).startsWith('hi-')) ||
      list.find((v) => norm(v) === 'hi');
    if (exactHi) {
      return {
        voice: exactHi,
        speechLang: exactHi.lang || 'hi-IN',
        usesPhoneticFallback: false,
      };
    }
    const enFallback =
      list.find((v) => norm(v) === 'en-in') ||
      list.find((v) => norm(v).startsWith('en-')) ||
      list.find((v) => norm(v) === 'en') ||
      null;
    if (enFallback) {
      return {
        voice: enFallback,
        speechLang: enFallback.lang || 'en-IN',
        usesPhoneticFallback: true,
      };
    }
    return {
      voice: null,
      speechLang: 'mr-IN',
      usesPhoneticFallback: false,
    };
  }

  const exactEn =
    list.find((v) => norm(v) === 'en-in') ||
    list.find((v) => norm(v) === 'en-gb') ||
    list.find((v) => norm(v) === 'en-us') ||
    list.find((v) => norm(v).startsWith('en-')) ||
    list.find((v) => norm(v) === 'en') ||
    list.find((v) => Boolean(v.default)) ||
    list[0] ||
    null;

  return {
    voice: exactEn,
    speechLang: exactEn?.lang || 'en-IN',
    usesPhoneticFallback: false,
  };
}

export interface TvSpeechStep<T extends SpeechVoiceDescriptor = SpeechVoiceDescriptor> {
  lang: 'en' | 'mr';
  text: string;
  voice: T | null;
  speechLang: string;
  usesPhoneticFallback: boolean;
}

export function buildTvSpeechSteps<T extends SpeechVoiceDescriptor>(params: {
  tokenNumber: number | string;
  voiceLangMode?: TvVoiceLanguageMode | string;
  uiLang?: 'en' | 'mr';
  voices?: T[];
}): TvSpeechStep<T>[] {
  const mode = String(params?.voiceLangMode || 'auto').toLowerCase();
  const uiLang: 'en' | 'mr' = params?.uiLang === 'mr' ? 'mr' : 'en';
  const langs: Array<'en' | 'mr'> =
    mode === 'both'
      ? ['mr', 'en']
      : mode === 'mr'
      ? ['mr']
      : mode === 'en'
      ? ['en']
      : [uiLang];

  return langs.map((stepLang) => {
    const picked = selectBestSpeechVoice(params?.voices || [], stepLang);
    const text =
      stepLang === 'mr' && picked.usesPhoneticFallback
        ? formatTvAnnouncementPhoneticMarathi(params.tokenNumber)
        : formatTvAnnouncementText(params.tokenNumber, stepLang);
    return {
      lang: stepLang,
      text,
      voice: picked.voice,
      speechLang: picked.speechLang,
      usesPhoneticFallback: picked.usesPhoneticFallback,
    };
  });
}

export function calculateConsultationMedicineCharges(
  prescribed: Array<{ medicine_name?: string; qty?: number; dispense_from_clinic?: boolean }>,
  inventory: Array<{ name?: string; mrp?: number; units_per_pack?: number }>
): number {
  if (!Array.isArray(prescribed) || !Array.isArray(inventory)) return 0;
  let total = 0;
  for (const med of prescribed) {
    if (med?.dispense_from_clinic === false) continue;
    const medName = String(med?.medicine_name || '').trim().toLowerCase();
    if (!medName) continue;
    const inv = inventory.find((item) => String(item?.name || '').trim().toLowerCase() === medName);
    if (inv) {
      const unitsPerPack = Math.max(1, Math.round(Number(inv.units_per_pack) || 1));
      const unitMrp = Math.max(0, Number(inv.mrp) || 0) / unitsPerPack;
      const qty = Math.max(1, Math.round(Number(med?.qty) || 1));
      total += unitMrp * qty;
    }
  }
  return Math.round(total * 100) / 100;
}

export interface GlobalSearchPatient {
  id: number;
  full_name: string;
  mobile: string;
  age?: number;
  gender?: string;
  allergies?: string;
  total_visits?: number;
  last_visit_date?: string;
}

export interface GlobalSearchMedicine {
  id: number;
  name: string;
  batch_no: string;
  expiry_date?: string;
  stock_qty: number;
  min_stock?: number;
  mrp: number;
  supplier?: string;
}

export interface GlobalSearchBill {
  id: number;
  patient_id?: number;
  full_name: string;
  mobile?: string;
  bill_date: string;
  consult_fee?: number;
  medicine_charges?: number;
  discount?: number;
  total_amount: number;
  payment_mode: string;
}

export interface GlobalSearchPermissions {
  patients: boolean;
  medicines: boolean;
  bills: boolean;
}

export interface GlobalSearchResults {
  patients: GlobalSearchPatient[];
  medicines: GlobalSearchMedicine[];
  bills: GlobalSearchBill[];
  totals: {
    patients: number;
    medicines: number;
    bills: number;
  };
}

export type GlobalSearchFlatItem =
  | { category: 'patient'; key: string; item: GlobalSearchPatient }
  | { category: 'medicine'; key: string; item: GlobalSearchMedicine }
  | { category: 'bill'; key: string; item: GlobalSearchBill };

export function getGlobalSearchPermissions(role?: string | null): GlobalSearchPermissions {
  const normalized = String(role || '').trim().toUpperCase();
  return {
    patients: normalized === 'OWNER' || normalized === 'DOCTOR' || normalized === 'RECEPTION',
    medicines: normalized === 'OWNER' || normalized === 'DOCTOR' || normalized === 'PHARMACY',
    bills: normalized === 'OWNER' || normalized === 'RECEPTION' || normalized === 'PHARMACY',
  };
}

function scoreMatch(fields: Array<{ value: string; weight: number }>, query: string): number {
  if (!query) return 1;
  let bestScore = 0;
  for (const field of fields) {
    const text = String(field.value || '').toLowerCase();
    if (!text) continue;
    if (text === query) {
      bestScore = Math.max(bestScore, field.weight + 100);
    } else if (text.startsWith(query)) {
      bestScore = Math.max(bestScore, field.weight + 50);
    } else if (text.includes(query)) {
      bestScore = Math.max(bestScore, field.weight);
    }
  }
  return bestScore;
}

export function filterGlobalSearchResults(params: {
  query?: string | null;
  patients?: GlobalSearchPatient[];
  medicines?: GlobalSearchMedicine[];
  bills?: GlobalSearchBill[];
  role?: string | null;
  limit?: number;
}): GlobalSearchResults {
  const rawQuery = String(params.query || '').trim().toLowerCase();
  const normalizedIdQuery = rawQuery.startsWith('#') ? rawQuery.slice(1).trim() : rawQuery;
  const perms = getGlobalSearchPermissions(params.role);
  const limit = Math.max(1, Number(params.limit) || (rawQuery ? 8 : 4));

  let matchedPatients: GlobalSearchPatient[] = [];
  let totalPatients = 0;
  if (perms.patients && Array.isArray(params.patients)) {
    const scored = params.patients
      .map((p, idx) => {
        const score = rawQuery
          ? scoreMatch(
              [
                { value: p.full_name, weight: 30 },
                { value: p.mobile, weight: 25 },
                { value: p.allergies || '', weight: 10 },
                { value: String(p.id), weight: 15 },
              ],
              normalizedIdQuery || rawQuery
            )
          : 1;
        return { item: p, score, idx };
      })
      .filter((entry) => entry.score > 0);
    if (rawQuery) {
      scored.sort((a, b) => b.score - a.score || a.idx - b.idx);
    }
    totalPatients = scored.length;
    matchedPatients = scored.slice(0, limit).map((e) => e.item);
  }

  let matchedMedicines: GlobalSearchMedicine[] = [];
  let totalMedicines = 0;
  if (perms.medicines && Array.isArray(params.medicines)) {
    const scored = params.medicines
      .map((m, idx) => {
        const score = rawQuery
          ? scoreMatch(
              [
                { value: m.name, weight: 30 },
                { value: m.batch_no, weight: 20 },
                { value: m.supplier || '', weight: 10 },
                { value: String(m.id), weight: 10 },
              ],
              normalizedIdQuery || rawQuery
            )
          : 1;
        return { item: m, score, idx };
      })
      .filter((entry) => entry.score > 0);
    if (rawQuery) {
      scored.sort((a, b) => b.score - a.score || a.idx - b.idx);
    }
    totalMedicines = scored.length;
    matchedMedicines = scored.slice(0, limit).map((e) => e.item);
  }

  let matchedBills: GlobalSearchBill[] = [];
  let totalBills = 0;
  if (perms.bills && Array.isArray(params.bills)) {
    const scored = params.bills
      .map((b, idx) => {
        const idNumStr = String(b.id);
        const billTag = `#${b.id}`;
        const score = rawQuery
          ? rawQuery.startsWith('#')
            ? normalizedIdQuery && idNumStr === normalizedIdQuery
              ? 135
              : 0
            : scoreMatch(
                [
                  { value: billTag, weight: 35 },
                  { value: idNumStr, weight: 32 },
                  { value: b.full_name, weight: 28 },
                  { value: b.mobile || '', weight: 24 },
                  { value: b.payment_mode, weight: 15 },
                  { value: b.bill_date, weight: 12 },
                  { value: String(b.total_amount), weight: 10 },
                ],
                rawQuery
              )
          : 1;
        return { item: b, score, idx };
      })
      .filter((entry) => entry.score > 0);
    if (rawQuery) {
      scored.sort((a, b) => b.score - a.score || a.idx - b.idx);
    }
    totalBills = scored.length;
    matchedBills = scored.slice(0, limit).map((e) => e.item);
  }

  return {
    patients: matchedPatients,
    medicines: matchedMedicines,
    bills: matchedBills,
    totals: {
      patients: totalPatients,
      medicines: totalMedicines,
      bills: totalBills,
    },
  };
}

export function flattenGlobalSearchItems(results: Partial<GlobalSearchResults> | null | undefined): GlobalSearchFlatItem[] {
  if (!results) return [];
  const items: GlobalSearchFlatItem[] = [];
  for (const p of results.patients || []) {
    items.push({ category: 'patient', key: `patient-${p.id}`, item: p });
  }
  for (const m of results.medicines || []) {
    items.push({ category: 'medicine', key: `medicine-${m.id}`, item: m });
  }
  for (const b of results.bills || []) {
    items.push({ category: 'bill', key: `bill-${b.id}`, item: b });
  }
  return items;
}

export function getNextSearchHighlightIndex(
  currentIndex: number,
  direction: 'next' | 'prev',
  totalCount: number
): number {
  if (!totalCount || totalCount <= 0) return -1;
  if (currentIndex < 0 || currentIndex >= totalCount) {
    return direction === 'next' ? 0 : totalCount - 1;
  }
  if (direction === 'next') {
    return (currentIndex + 1) % totalCount;
  }
  return (currentIndex - 1 + totalCount) % totalCount;
}

export type RxInventoryStockStatus = 'out_of_stock' | 'expired' | 'expiring_soon' | 'low_stock' | 'ok';

export interface RxInventorySuggestion {
  medicine: MedicineItem;
  name: string;
  strength: string;
  suggestedDosage: string;
  suggestedTiming: 'after_food' | 'before_food' | 'with_food' | 'at_night' | string;
  suggestedDurationDays: number;
  stockQty: number;
  minStock: number;
  stockStatus: RxInventoryStockStatus;
  batchNo: string;
  expiryDate: string;
  mrp: number;
}

const CLINICAL_DOSAGE_RULES: Array<{
  pattern: RegExp;
  dosage: string;
  timing: 'after_food' | 'before_food' | 'with_food' | 'at_night';
  durationDays: number;
}> = [
  { pattern: /\b(azithromycin|azithral|azee)\b/i, dosage: '1-0-0', timing: 'after_food', durationDays: 3 },
  { pattern: /\b(pantoprazole|pan-?d|omeprazole|rabeprazole|esomeprazole|domperidone)\b/i, dosage: '1-0-0', timing: 'before_food', durationDays: 5 },
  { pattern: /\b(cetirizine|levocetirizine|montelukast|loratadine|fexofenadine)\b/i, dosage: '0-0-1', timing: 'at_night', durationDays: 5 },
  { pattern: /\b(amoxicillin|amoxiclav|clav|augmentin|cefixime|ciprofloxacin|ofloxacin)\b/i, dosage: '1-0-1', timing: 'after_food', durationDays: 5 },
  { pattern: /\b(paracetamol|dolo|crocin|calpol|ibuprofen|aceclofenac|diclofenac|combiflam)\b/i, dosage: '1-0-1', timing: 'after_food', durationDays: 3 },
  { pattern: /\b(ors|electrolyte|electral|sachet)\b/i, dosage: '1-1-1', timing: 'with_food', durationDays: 3 },
  { pattern: /\b(metformin|glimepiride|amlodipine|telmisartan|atorvastatin|rosuvastatin)\b/i, dosage: '1-0-0', timing: 'after_food', durationDays: 30 },
  { pattern: /\b(vitamin|multivitamin|b-?complex|calcium|iron|folic|zinc)\b/i, dosage: '0-1-0', timing: 'after_food', durationDays: 15 },
];

export function extractMedicineStrength(name: unknown): string {
  const str = String(name || '').trim();
  if (!str) return '';
  const unitMatch = str.match(/\b(\d+(?:\.\d+)?\s*(?:mg|mcg|g|gm|ml|iu|%)(?:\s*\/\s*\d+(?:\.\d+)?\s*(?:mg|mcg|ml))?)\b/i);
  if (unitMatch) {
    return unitMatch[1].replace(/\s+/g, '');
  }
  const trailingNum = str.match(/\b(\d{2,4})\b$/);
  return trailingNum ? trailingNum[1] : '';
}

export function suggestDefaultRegimen(
  medicineName: unknown,
  templates: RxTemplateRecord[] = []
): {
  dosage: string;
  timing: 'after_food' | 'before_food' | 'with_food' | 'at_night' | string;
  durationDays: number;
} {
  const cleanName = String(medicineName || '').trim();
  const normalized = cleanName.toLowerCase();

  if (normalized && Array.isArray(templates)) {
    for (const tpl of templates) {
      const meds = parseMedicinesJson(
        Array.isArray(tpl?.medicines) && tpl.medicines.length > 0 ? tpl.medicines : tpl?.medicines_json
      );
      const exact = meds.find((m) => m.medicine_name.toLowerCase() === normalized);
      if (exact) {
        return {
          dosage: exact.dosage,
          timing: exact.timing,
          durationDays: exact.duration_days,
        };
      }
    }
  }

  for (const rule of CLINICAL_DOSAGE_RULES) {
    if (rule.pattern.test(cleanName)) {
      return {
        dosage: rule.dosage,
        timing: rule.timing,
        durationDays: rule.durationDays,
      };
    }
  }

  return {
    dosage: '1-0-1',
    timing: 'after_food',
    durationDays: 5,
  };
}

export function searchPharmacyInventoryForRx(params: {
  query?: string | null;
  inventory?: MedicineItem[];
  templates?: RxTemplateRecord[];
  referenceDate?: string;
  limit?: number;
}): RxInventorySuggestion[] {
  const query = String(params?.query || '').trim().toLowerCase();
  const inventory = Array.isArray(params?.inventory) ? params.inventory : [];
  const templates = Array.isArray(params?.templates) ? params.templates : [];
  const referenceDate = params?.referenceDate || getTodayIsoDate();
  const limit = Math.max(1, Number(params?.limit) || 8);

  const enriched = inventory.map((med, idx) => {
    const stockQty = Math.max(0, Number(med.stock_qty) || 0);
    const minStock = Math.max(1, Number(med.min_stock ?? 15));
    const baseStatus = classifyStockItem(med, referenceDate);
    const stockStatus: RxInventoryStockStatus = stockQty <= 0 ? 'out_of_stock' : baseStatus;
    const strength = extractMedicineStrength(med.name);
    const regimen = suggestDefaultRegimen(med.name, templates);
    const nameLower = String(med.name || '').toLowerCase();
    const batchLower = String(med.batch_no || '').toLowerCase();
    const supplierLower = String(med.supplier || '').toLowerCase();
    const dosageLower = regimen.dosage.toLowerCase();

    let matchScore = 1;
    if (query) {
      matchScore = scoreMatch(
        [
          { value: nameLower, weight: 40 },
          { value: strength.toLowerCase(), weight: 25 },
          { value: dosageLower, weight: 20 },
          { value: batchLower, weight: 15 },
          { value: supplierLower, weight: 10 },
        ],
        query
      );
    }

    const availabilityRank =
      stockStatus === 'out_of_stock'
        ? 0
        : stockStatus === 'expired'
        ? 1
        : stockStatus === 'low_stock' || stockStatus === 'expiring_soon'
        ? 2
        : 3;

    return {
      suggestion: {
        medicine: med,
        name: String(med.name || ''),
        strength,
        suggestedDosage: regimen.dosage,
        suggestedTiming: regimen.timing,
        suggestedDurationDays: regimen.durationDays,
        stockQty,
        minStock,
        stockStatus,
        batchNo: String(med.batch_no || ''),
        expiryDate: String(med.expiry_date || ''),
        mrp: Number(med.mrp) || 0,
      } satisfies RxInventorySuggestion,
      matchScore,
      availabilityRank,
      idx,
    };
  });

  const filtered = query ? enriched.filter((e) => e.matchScore > 0) : enriched;
  filtered.sort((a, b) => {
    if (b.matchScore !== a.matchScore) return b.matchScore - a.matchScore;
    if (b.availabilityRank !== a.availabilityRank) return b.availabilityRank - a.availabilityRank;
    if (b.suggestion.stockQty !== a.suggestion.stockQty) {
      return b.suggestion.stockQty - a.suggestion.stockQty;
    }
    return a.idx - b.idx;
  });

  return filtered.slice(0, limit).map((e) => e.suggestion);
}

export interface PatientRelayPrefsSummary {
  enabled?: boolean;
  relayUrl?: string;
  mirrorId?: string;
}

export function isPrivateOrLocalOrigin(origin: unknown): boolean {
  const raw = String(origin || '').trim();
  if (!raw) return true;
  try {
    const parsed = new URL(raw);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return true;
    const host = parsed.hostname.toLowerCase();
    if (!host || host === 'localhost' || host === '::1' || host === '[::1]' || host === '0.0.0.0') {
      return true;
    }
    if (host.endsWith('.local') || host.endsWith('.lan') || !host.includes('.')) {
      return true;
    }
    const ipv4Match = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
    if (ipv4Match) {
      const a = Number(ipv4Match[1]);
      const b = Number(ipv4Match[2]);
      if (a === 10 || a === 127 || a === 0) return true;
      if (a === 192 && b === 168) return true;
      if (a === 172 && b >= 16 && b <= 31) return true;
      if (a === 169 && b === 254) return true;
      if (a === 100 && b >= 64 && b <= 127) return true;
    }
    return false;
  } catch {
    return true;
  }
}

export function buildPatientLiveUrl(params: {
  origin?: unknown;
  tokenNumber: number | string;
  relayPrefs?: PatientRelayPrefsSummary | null;
}): {
  url: string;
  isPublicMobileData: boolean;
  usesMirrorRelay: boolean;
} {
  const tok = encodeURIComponent(String(params?.tokenNumber ?? '').trim());
  const relay = params?.relayPrefs;
  const relayUrl = String(relay?.relayUrl || '').trim().replace(/\/+$/, '');
  const mirrorId = String(relay?.mirrorId || '').trim().toUpperCase();

  if (relay?.enabled && relayUrl && mirrorId) {
    return {
      url: `${relayUrl}/?mirror=${encodeURIComponent(mirrorId)}&token=${tok}`,
      isPublicMobileData: !isPrivateOrLocalOrigin(relayUrl),
      usesMirrorRelay: true,
    };
  }

  const cleanOrigin = String(params?.origin || 'http://localhost:3000').trim().replace(/\/+$/, '');
  return {
    url: `${cleanOrigin}/?token=${tok}`,
    isPublicMobileData: !isPrivateOrLocalOrigin(cleanOrigin),
    usesMirrorRelay: false,
  };
}

export function formatPatientTokenWhatsAppText(params: {
  lang?: 'en' | 'mr';
  clinicName?: string;
  doctorName?: string;
  tokenNumber: number | string;
  nowServingToken?: number | null;
  aheadCount: number;
  estimatedWaitMins: number;
  liveUrl?: string;
  isPublicMobileData?: boolean;
}): string {
  const lang = params?.lang === 'mr' ? 'mr' : 'en';
  const clinic = String(params?.clinicName || '').trim() || 'Clinic';
  const doctor = String(params?.doctorName || '').trim();
  const token = String(params?.tokenNumber ?? '').trim();
  const serving =
    params?.nowServingToken !== null && params?.nowServingToken !== undefined && Number(params.nowServingToken) > 0
      ? `#${params.nowServingToken}`
      : lang === 'mr'
      ? 'लवकरच सुरू होत आहे'
      : 'Starting soon';
  const ahead = Math.max(0, Number(params?.aheadCount) || 0);
  const waitMins = Math.max(0, Number(params?.estimatedWaitMins) || 0);
  const liveUrl = String(params?.liveUrl || '').trim();
  const isPublic = Boolean(params?.isPublicMobileData);

  if (lang === 'mr') {
    const lines = [
      `*${clinic}*`,
      doctor ? `डॉक्टर: ${doctor}` : '',
      `तुमचा टोकन क्रमांक: *#${token}*`,
      `सध्या सुरू असलेला टोकन: *${serving}*`,
      `पुढे असलेले रुग्ण: ${ahead}`,
      `अंदाजे प्रतीक्षा वेळ: ~${waitMins} मिनिटे`,
    ];
    if (liveUrl && isPublic) {
      lines.push('', `थेट स्थिती पहा (मोबाईल डेटा / Wi-Fi शिवाय):`, liveUrl);
    } else {
      lines.push('', 'टीप: प्रतीक्षालयातील टीव्हीवर सध्याचा टोकन क्रमांक पहावा.');
    }
    return lines.filter((line) => line !== '').join('\n');
  }

  const lines = [
    `*${clinic}*`,
    doctor ? `Doctor: ${doctor}` : '',
    `Your Token Number: *#${token}*`,
    `Now Serving Token: *${serving}*`,
    `Patients Ahead: ${ahead}`,
    `Estimated Wait: ~${waitMins} mins`,
  ];
  if (liveUrl && isPublic) {
    lines.push('', `Track live turn on mobile data (no Wi-Fi needed):`, liveUrl);
  } else {
    lines.push('', 'Tip: Please watch the waiting room TV board or check at Reception.');
  }
  return lines.filter((line) => line !== '').join('\n');
}

export type ServerProbeOutcome = 'server' | 'static_host' | 'retry';

export function classifyServerProbeResponse(params: {
  status?: number | null;
  contentType?: string | null;
  networkError?: boolean;
  previouslyReachable?: boolean;
}): ServerProbeOutcome {
  if (params?.previouslyReachable) {
    return 'server';
  }
  if (params?.networkError) {
    return 'retry';
  }
  const status = Number(params?.status || 0);
  const ct = String(params?.contentType || '').toLowerCase();
  if (status >= 200 && status < 300 && ct.includes('application/json')) {
    return 'server';
  }
  if (
    status === 404 ||
    status === 405 ||
    (status >= 200 && status < 300 && ct.includes('text/html'))
  ) {
    return 'static_host';
  }
  return 'retry';
}
