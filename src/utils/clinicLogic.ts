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
  supplier?: string;
}

export interface PrescriptionLine {
  medicine_name: string;
  dosage: string;
  timing: 'after_food' | 'before_food' | 'with_food' | 'at_night' | string;
  duration_days: number;
  qty?: number;
  unit_price?: number;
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
  const str = value === null || value === undefined ? '' : String(value);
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

export function formatCurrencyINR(amount: number): string {
  const val = Number(amount) || 0;
  return `₹${val.toLocaleString('en-IN', {
    minimumFractionDigits: val % 1 === 0 ? 0 : 2,
    maximumFractionDigits: 2,
  })}`;
}

export function formatPrescriptionWhatsAppText(params: {
  lang: 'en' | 'mr';
  clinicName: string;
  doctorName: string;
  patientName: string;
  visitDate: string;
  diagnosis: string;
  medicines: PrescriptionLine[];
  advice: string;
  followupDays: number;
}): string {
  const { lang, clinicName, doctorName, patientName, visitDate, diagnosis, medicines, advice, followupDays } =
    params;
  if (lang === 'mr') {
    const medLines = medicines
      .map(
        (m, idx) =>
          `${idx + 1}. ${m.medicine_name} (${m.dosage}) - ${m.duration_days} दिवस`
      )
      .join('\n');
    return [
      `*${clinicName}*`,
      `डॉक्टर: ${doctorName}`,
      `रुग्ण: ${patientName} | तारीख: ${visitDate}`,
      `निदान: ${diagnosis || '-'}`,
      ``,
      `*औषधे:*`,
      medLines || '-',
      advice ? `\nसल्ला: ${advice}` : '',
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
    `Doctor: ${doctorName}`,
    `Patient: ${patientName} | Date: ${visitDate}`,
    `Diagnosis: ${diagnosis || '-'}`,
    ``,
    `*Medicines:*`,
    medLines || '-',
    advice ? `\nAdvice: ${advice}` : '',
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

