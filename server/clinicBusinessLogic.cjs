const { getTodayIsoDate, isValidIsoDate } = require('./clinicSecurityDb.cjs');

function round2(value) {
  return Math.round((Number(value) || 0) * 100) / 100;
}

class BusinessRuleError extends Error {
  constructor(code, status = 400, meta = {}) {
    super(code);
    this.name = 'BusinessRuleError';
    this.code = code;
    this.status = status;
    this.meta = meta;
  }
}

function addDaysToIsoDate(isoDate, days) {
  const clean = isValidIsoDate(isoDate) ? String(isoDate).trim() : getTodayIsoDate();
  const dt = new Date(`${clean}T00:00:00Z`);
  dt.setUTCDate(dt.getUTCDate() + Math.max(0, Math.round(Number(days) || 0)));
  const y = dt.getUTCFullYear();
  const m = String(dt.getUTCMonth() + 1).padStart(2, '0');
  const d = String(dt.getUTCDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

function getUnitMrp(medRow) {
  const mrp = Math.max(0, Number(medRow?.mrp) || 0);
  const unitsPerPack = Math.max(1, Math.round(Number(medRow?.units_per_pack) || 1));
  return mrp / unitsPerPack;
}

function parseSavedMedicines(rawJson) {
  try {
    const parsed = typeof rawJson === 'string' ? JSON.parse(rawJson || '[]') : rawJson;
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function normalizeMedicineInputLines(rawList) {
  if (!Array.isArray(rawList)) return [];
  return rawList
    .slice(0, 50)
    .filter((item) => item && typeof item === 'object' && String(item.medicine_name || '').trim())
    .map((item) => ({
      medicine_id: item.medicine_id ? Number(item.medicine_id) : null,
      medicine_name: String(item.medicine_name).trim().slice(0, 120),
      dosage: String(item.dosage || '1-0-1').trim().slice(0, 40) || '1-0-1',
      timing: String(item.timing || 'after_food').trim().slice(0, 40) || 'after_food',
      duration_days: Math.max(1, Math.min(365, Math.round(Number(item.duration_days) || 1))),
      qty: Math.max(1, Math.min(500, Math.round(Number(item.qty) || 1))),
      dispense_from_clinic: item.dispense_from_clinic === undefined ? undefined : Boolean(item.dispense_from_clinic),
    }));
}

function registerTokenTx(adapter, payload) {
  const mobile = String(payload?.mobile || '').trim();
  const fullName = String(payload?.full_name || '').trim().slice(0, 120);
  const age = Math.max(0, Math.min(130, Math.round(Number(payload?.age) || 0)));
  const gender = ['Male', 'Female', 'Other'].includes(payload?.gender) ? payload.gender : 'Male';
  const allergies = String(payload?.allergies || '').trim().slice(0, 250);
  const complaint = String(payload?.complaint || '').trim().slice(0, 250);

  if (!/^[6-9]\d{9}$/.test(mobile)) {
    throw new BusinessRuleError('INVALID_MOBILE', 400);
  }
  if (!fullName) {
    throw new BusinessRuleError('NAME_REQUIRED', 400);
  }

  return adapter.runInTransaction(() => {
    const today = getTodayIsoDate();
    let patient = adapter.queryOne('SELECT * FROM patients WHERE mobile = ?', [mobile]);
    if (patient) {
      adapter.execSql('UPDATE patients SET full_name = ?, age = ?, gender = ?, allergies = ? WHERE id = ?', [
        fullName,
        age,
        gender,
        allergies,
        patient.id,
      ]);
      patient = adapter.queryOne('SELECT * FROM patients WHERE id = ?', [patient.id]);
    } else {
      adapter.execSql('INSERT INTO patients (mobile, full_name, age, gender, allergies) VALUES (?, ?, ?, ?, ?)', [
        mobile,
        fullName,
        age,
        gender,
        allergies,
      ]);
      patient = adapter.queryOne('SELECT * FROM patients WHERE mobile = ?', [mobile]);
    }

    const maxRow = adapter.queryOne('SELECT COALESCE(MAX(token_number), 0) AS max_tok FROM queue_tokens WHERE visit_date = ?', [
      today,
    ]);
    const nextToken = (maxRow ? Number(maxRow.max_tok) : 0) + 1;

    adapter.execSql(
      `INSERT INTO queue_tokens (patient_id, token_number, visit_date, complaint, status) VALUES (?, ?, ?, ?, 'WAITING')`,
      [patient.id, nextToken, today, complaint]
    );
    const createdQueue = adapter.queryOne(
      `SELECT q.*, p.full_name, p.mobile, p.age, p.gender, p.allergies
       FROM queue_tokens q JOIN patients p ON p.id = q.patient_id
       WHERE q.visit_date = ? AND q.token_number = ?`,
      [today, nextToken]
    );
    return { token: createdQueue, patient };
  });
}

function restorePreviousRxStock(adapter, existingRx) {
  if (!existingRx) return;
  const oldLines = parseSavedMedicines(existingRx.medicines_json);
  for (const oldLine of oldLines) {
    if (!oldLine || typeof oldLine !== 'object') continue;
    if (oldLine.dispense_from_clinic === false) continue;

    if (Array.isArray(oldLine.dispensed_batches) && oldLine.dispensed_batches.length > 0) {
      for (const batchAlloc of oldLine.dispensed_batches) {
        const medId = Number(batchAlloc?.medicine_id);
        const restoreQty = Math.max(0, Math.round(Number(batchAlloc?.qty) || 0));
        if (!medId || restoreQty <= 0) continue;
        const row = adapter.queryOne('SELECT id FROM medicines WHERE id = ?', [medId]);
        if (row) {
          adapter.execSql(
            'UPDATE medicines SET stock_qty = stock_qty + ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?',
            [restoreQty, row.id]
          );
        } else if (oldLine.medicine_name) {
          const fallback = adapter.queryOne(
            'SELECT id FROM medicines WHERE LOWER(name) = LOWER(?) ORDER BY expiry_date DESC, id ASC LIMIT 1',
            [String(oldLine.medicine_name).trim()]
          );
          if (fallback) {
            adapter.execSql(
              'UPDATE medicines SET stock_qty = stock_qty + ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?',
              [restoreQty, fallback.id]
            );
          }
        }
      }
    } else if (oldLine.medicine_name) {
      // Legacy Rx saved prior to dispensed_batches tracking
      const restoreQty = Math.max(0, Math.round(Number(oldLine.qty) || 1));
      if (restoreQty <= 0) continue;
      const legacyTarget = adapter.queryOne(
        'SELECT id FROM medicines WHERE LOWER(name) = LOWER(?) ORDER BY expiry_date DESC, id ASC LIMIT 1',
        [String(oldLine.medicine_name).trim()]
      );
      if (legacyTarget) {
        adapter.execSql(
          'UPDATE medicines SET stock_qty = stock_qty + ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?',
          [restoreQty, legacyTarget.id]
        );
      }
    }
  }
}

function saveConsultationTx(adapter, payload) {
  const queueId = payload?.queue_id ? Number(payload.queue_id) : null;
  const patientId = Number(payload?.patient_id);

  if (!Number.isInteger(patientId) || patientId <= 0) {
    throw new BusinessRuleError('INVALID_PAYLOAD', 400);
  }
  if (queueId !== null && (!Number.isInteger(queueId) || queueId <= 0)) {
    throw new BusinessRuleError('INVALID_PAYLOAD', 400);
  }

  const today = getTodayIsoDate();
  const visitDate = isValidIsoDate(payload?.visit_date) ? String(payload.visit_date).trim() : today;
  const followupDays = Math.max(0, Math.min(365, Math.round(Number(payload?.followup_days) || 0)));
  const followupDate = followupDays > 0 ? addDaysToIsoDate(visitDate, followupDays) : '';

  const bp = String(payload?.bp || '').trim().slice(0, 30);
  const pulse = String(payload?.pulse || '').trim().slice(0, 30);
  const temp = String(payload?.temp || '').trim().slice(0, 30);
  const weight = String(payload?.weight || '').trim().slice(0, 30);
  const spo2 = String(payload?.spo2 || '').trim().slice(0, 30);
  const diagnosis = String(payload?.diagnosis || '').trim().slice(0, 300);
  const advice = String(payload?.advice || '').trim().slice(0, 600);
  const rxNote = String(payload?.rx_note || '').trim().slice(0, 600);
  const rxMedsInput = normalizeMedicineInputLines(payload?.medicines);

  return adapter.runInTransaction(() => {
    const patientExists = adapter.queryOne('SELECT id FROM patients WHERE id = ?', [patientId]);
    if (!patientExists) {
      throw new BusinessRuleError('RECORD_NOT_FOUND', 404);
    }

    let queueRow = null;
    if (queueId) {
      queueRow = adapter.queryOne('SELECT * FROM queue_tokens WHERE id = ?', [queueId]);
      if (!queueRow) {
        throw new BusinessRuleError('RECORD_NOT_FOUND', 404);
      }
      if (Number(queueRow.patient_id) !== patientId) {
        throw new BusinessRuleError('PATIENT_QUEUE_MISMATCH', 400);
      }
      if (queueRow.status === 'BILLED') {
        throw new BusinessRuleError('PRESCRIPTION_LOCKED_AFTER_BILLING', 409);
      }
      const activeBill = adapter.queryOne(
        "SELECT id FROM bills WHERE queue_id = ? AND (voided_at IS NULL OR voided_at = '')",
        [queueId]
      );
      if (activeBill) {
        throw new BusinessRuleError('PRESCRIPTION_LOCKED_AFTER_BILLING', 409);
      }
    }

    const existingRx = queueId ? adapter.queryOne('SELECT * FROM prescriptions WHERE queue_id = ?', [queueId]) : null;
    if (existingRx && Number(existingRx.is_locked) === 1) {
      throw new BusinessRuleError('PRESCRIPTION_LOCKED_AFTER_BILLING', 409);
    }

    // Step 1: Restore any previously dispensed inventory from this prescription before re-allocating
    restorePreviousRxStock(adapter, existingRx);

    // Step 2: Validate stock availability and allocate via FEFO (earliest non-expired batch first)
    const normalizedLines = [];
    let totalMedicineCharges = 0;

    for (const item of rxMedsInput) {
      if (item.dispense_from_clinic === false) {
        normalizedLines.push({
          medicine_name: item.medicine_name,
          dosage: item.dosage,
          timing: item.timing,
          duration_days: item.duration_days,
          qty: item.qty,
          dispense_from_clinic: false,
          unit_price: 0,
          line_total: 0,
          dispensed_batches: [],
        });
        continue;
      }

      const catalogRows = adapter.queryAll(
        `SELECT * FROM medicines
         WHERE LOWER(name) = LOWER(?)
         ORDER BY CASE WHEN expiry_date IS NULL OR expiry_date = '' THEN '9999-12-31' ELSE expiry_date END ASC, id ASC`,
        [item.medicine_name]
      );

      if (catalogRows.length === 0) {
        if (item.dispense_from_clinic === true) {
          throw new BusinessRuleError('MEDICINE_NOT_IN_STOCK', 400, {
            medicineName: item.medicine_name,
            available: 0,
            requested: item.qty,
          });
        }
        // Unstocked custom outside medicine defaults to external Rx when dispense_from_clinic wasn't forced
        normalizedLines.push({
          medicine_name: item.medicine_name,
          dosage: item.dosage,
          timing: item.timing,
          duration_days: item.duration_days,
          qty: item.qty,
          dispense_from_clinic: false,
          unit_price: 0,
          line_total: 0,
          dispensed_batches: [],
        });
        continue;
      }

      const validBatches = catalogRows.filter((b) => {
        const exp = String(b.expiry_date || '').trim();
        const notExpired = !exp || exp >= today;
        return notExpired && Number(b.stock_qty) > 0;
      });

      // If caller explicitly selected a preferred valid batch, prioritize it first before FEFO overflow
      if (item.medicine_id) {
        const prefIdx = validBatches.findIndex((b) => Number(b.id) === Number(item.medicine_id));
        if (prefIdx > 0) {
          const [pref] = validBatches.splice(prefIdx, 1);
          validBatches.unshift(pref);
        }
      }

      const totalValidAvailable = validBatches.reduce((sum, b) => sum + Math.max(0, Math.round(Number(b.stock_qty) || 0)), 0);
      const totalExpiredStock = catalogRows.reduce((sum, b) => {
        const exp = String(b.expiry_date || '').trim();
        return exp && exp < today ? sum + Math.max(0, Number(b.stock_qty) || 0) : sum;
      }, 0);

      if (totalValidAvailable < item.qty) {
        if (totalValidAvailable === 0 && totalExpiredStock > 0) {
          throw new BusinessRuleError('EXPIRED_BATCH', 400, {
            medicineName: item.medicine_name,
            available: 0,
            requested: item.qty,
          });
        }
        throw new BusinessRuleError('INSUFFICIENT_STOCK', 400, {
          medicineName: item.medicine_name,
          available: totalValidAvailable,
          requested: item.qty,
        });
      }

      let remaining = item.qty;
      let lineTotal = 0;
      const dispensedBatches = [];

      for (const batch of validBatches) {
        if (remaining <= 0) break;
        const batchAvail = Math.max(0, Math.round(Number(batch.stock_qty) || 0));
        if (batchAvail <= 0) continue;
        const take = Math.min(batchAvail, remaining);
        const unitPrice = getUnitMrp(batch);
        adapter.execSql(
          'UPDATE medicines SET stock_qty = stock_qty - ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?',
          [take, batch.id]
        );
        lineTotal += unitPrice * take;
        dispensedBatches.push({
          medicine_id: Number(batch.id),
          batch_no: String(batch.batch_no || ''),
          qty: take,
          unit_price: round2(unitPrice),
        });
        remaining -= take;
      }

      const roundedLineTotal = round2(lineTotal);
      totalMedicineCharges = round2(totalMedicineCharges + roundedLineTotal);

      normalizedLines.push({
        medicine_id: dispensedBatches[0]?.medicine_id || null,
        medicine_name: item.medicine_name,
        dosage: item.dosage,
        timing: item.timing,
        duration_days: item.duration_days,
        qty: item.qty,
        dispense_from_clinic: true,
        unit_price: item.qty > 0 ? round2(roundedLineTotal / item.qty) : 0,
        line_total: roundedLineTotal,
        dispensed_batches: dispensedBatches,
      });
    }

    let rxId;
    if (existingRx) {
      adapter.execSql(
        `UPDATE prescriptions
         SET visit_date = ?, bp = ?, pulse = ?, temp = ?, weight = ?, spo2 = ?, diagnosis = ?,
             medicines_json = ?, advice = ?, rx_note = ?, followup_days = ?, followup_date = ?,
             medicine_charges = ?, updated_at = ?
         WHERE id = ?`,
        [
          visitDate,
          bp,
          pulse,
          temp,
          weight,
          spo2,
          diagnosis,
          JSON.stringify(normalizedLines),
          advice,
          rxNote,
          followupDays,
          followupDate,
          totalMedicineCharges,
          new Date().toISOString(),
          existingRx.id,
        ]
      );
      rxId = existingRx.id;
    } else {
      adapter.execSql(
        `INSERT INTO prescriptions (
           queue_id, patient_id, visit_date, bp, pulse, temp, weight, spo2,
           diagnosis, medicines_json, advice, rx_note, followup_days, followup_date,
           medicine_charges, is_locked, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?)`,
        [
          queueId,
          patientId,
          visitDate,
          bp,
          pulse,
          temp,
          weight,
          spo2,
          diagnosis,
          JSON.stringify(normalizedLines),
          advice,
          rxNote,
          followupDays,
          followupDate,
          totalMedicineCharges,
          new Date().toISOString(),
        ]
      );
      const inserted = adapter.queryOne(
        queueId
          ? 'SELECT id FROM prescriptions WHERE queue_id = ? ORDER BY id DESC LIMIT 1'
          : 'SELECT id FROM prescriptions WHERE patient_id = ? ORDER BY id DESC LIMIT 1',
        [queueId || patientId]
      );
      rxId = inserted ? inserted.id : null;
    }

    if (queueId) {
      adapter.execSql("UPDATE queue_tokens SET status = 'COMPLETED', completed_at = CURRENT_TIMESTAMP WHERE id = ?", [
        queueId,
      ]);
    }

    const prescription = adapter.queryOne('SELECT * FROM prescriptions WHERE id = ?', [rxId]);
    const medicines = adapter.queryAll('SELECT * FROM medicines ORDER BY name ASC');
    return {
      ok: true,
      rxId,
      prescription,
      medicineCharges: totalMedicineCharges,
      medicines,
    };
  });
}

function createBillTx(adapter, payload) {
  const patientId = Number(payload?.patient_id);
  const queueId = payload?.queue_id ? Number(payload.queue_id) : null;
  const rxIdInput = payload?.prescription_id ? Number(payload.prescription_id) : null;

  if (!Number.isInteger(patientId) || patientId <= 0) {
    throw new BusinessRuleError('INVALID_PATIENT', 400);
  }
  if (queueId !== null && (!Number.isInteger(queueId) || queueId <= 0)) {
    throw new BusinessRuleError('INVALID_PAYLOAD', 400);
  }

  return adapter.runInTransaction(() => {
    const patient = adapter.queryOne('SELECT id FROM patients WHERE id = ?', [patientId]);
    if (!patient) {
      throw new BusinessRuleError('INVALID_PATIENT', 404);
    }

    if (queueId) {
      const qRow = adapter.queryOne('SELECT * FROM queue_tokens WHERE id = ?', [queueId]);
      if (!qRow) {
        throw new BusinessRuleError('RECORD_NOT_FOUND', 404);
      }
      if (Number(qRow.patient_id) !== patientId) {
        throw new BusinessRuleError('PATIENT_QUEUE_MISMATCH', 400);
      }
      const existingBill = adapter.queryOne(
        "SELECT id FROM bills WHERE queue_id = ? AND (voided_at IS NULL OR voided_at = '')",
        [queueId]
      );
      if (existingBill) {
        throw new BusinessRuleError('DUPLICATE_BILL', 409, { existingBillId: existingBill.id });
      }
    }

    let linkedRx = null;
    if (rxIdInput) {
      linkedRx = adapter.queryOne('SELECT * FROM prescriptions WHERE id = ?', [rxIdInput]);
    } else if (queueId) {
      linkedRx = adapter.queryOne('SELECT * FROM prescriptions WHERE queue_id = ? ORDER BY id DESC LIMIT 1', [queueId]);
    }

    if (linkedRx && Number(linkedRx.patient_id) !== patientId) {
      throw new BusinessRuleError('PATIENT_RX_MISMATCH', 400);
    }

    const cfg = adapter.queryOne('SELECT consult_fee FROM clinic_config WHERE id = 1') || { consult_fee: 300 };
    const rawConsultFee =
      payload?.consult_fee === undefined || payload?.consult_fee === null
        ? Number(cfg.consult_fee) || 0
        : Number(payload.consult_fee);
    if (!Number.isFinite(rawConsultFee) || rawConsultFee < 0 || rawConsultFee > 1000000) {
      throw new BusinessRuleError('INVALID_CONSULT_FEE', 400);
    }
    const consultFee = round2(rawConsultFee);

    const authoritativeMedCharges = linkedRx
      ? round2(Math.max(0, Number(linkedRx.medicine_charges) || 0))
      : round2(Math.max(0, Math.min(1000000, Number(payload?.medicine_charges) || 0)));

    const subtotal = round2(consultFee + authoritativeMedCharges);
    const rawDiscount = Number(payload?.discount) || 0;
    if (!Number.isFinite(rawDiscount) || rawDiscount < 0 || rawDiscount > subtotal) {
      throw new BusinessRuleError('INVALID_DISCOUNT', 400, { subtotal, discount: rawDiscount });
    }
    const discount = round2(rawDiscount);
    const totalAmount = round2(Math.max(0, subtotal - discount));
    const paymentMode = payload?.payment_mode === 'UPI / Card' ? 'UPI / Card' : 'Cash';
    const billDate = getTodayIsoDate();
    const billItemsSnapshot = linkedRx ? String(linkedRx.medicines_json || '[]') : '[]';

    adapter.execSql(
      `INSERT INTO bills (
         queue_id, prescription_id, patient_id, bill_date,
         consult_fee, medicine_charges, discount, total_amount,
         payment_mode, bill_items_json, voided_at, void_reason
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, '', '')`,
      [
        queueId,
        linkedRx ? linkedRx.id : rxIdInput,
        patientId,
        billDate,
        consultFee,
        authoritativeMedCharges,
        discount,
        totalAmount,
        paymentMode,
        billItemsSnapshot,
      ]
    );

    if (linkedRx) {
      adapter.execSql('UPDATE prescriptions SET is_locked = 1 WHERE id = ?', [linkedRx.id]);
    }
    if (queueId) {
      adapter.execSql("UPDATE queue_tokens SET status = 'BILLED' WHERE id = ?", [queueId]);
    }

    const bill = adapter.queryOne(
      `SELECT b.*, p.full_name, p.mobile
       FROM bills b JOIN patients p ON p.id = b.patient_id
       ORDER BY b.id DESC LIMIT 1`
    );
    return { bill };
  });
}

function voidBillTx(adapter, billId, reason = '') {
  const id = Number(billId);
  if (!Number.isInteger(id) || id <= 0) {
    throw new BusinessRuleError('INVALID_ID', 400);
  }
  const cleanReason = String(reason || '').trim().slice(0, 240);
  if (!cleanReason) {
    throw new BusinessRuleError('VOID_REASON_REQUIRED', 400);
  }

  return adapter.runInTransaction(() => {
    const bill = adapter.queryOne('SELECT * FROM bills WHERE id = ?', [id]);
    if (!bill) {
      throw new BusinessRuleError('RECORD_NOT_FOUND', 404);
    }
    if (bill.voided_at) {
      throw new BusinessRuleError('ALREADY_VOIDED', 409);
    }
    const nowIso = new Date().toISOString();
    adapter.execSql('UPDATE bills SET voided_at = ?, void_reason = ? WHERE id = ?', [nowIso, cleanReason, id]);
    if (bill.queue_id) {
      adapter.execSql("UPDATE queue_tokens SET status = 'COMPLETED' WHERE id = ? AND status = 'BILLED'", [
        bill.queue_id,
      ]);
    }
    if (bill.prescription_id) {
      adapter.execSql('UPDATE prescriptions SET is_locked = 0 WHERE id = ?', [bill.prescription_id]);
    }
    return adapter.queryOne('SELECT * FROM bills WHERE id = ?', [id]);
  });
}

module.exports = {
  BusinessRuleError,
  addDaysToIsoDate,
  createBillTx,
  getUnitMrp,
  normalizeMedicineInputLines,
  parseSavedMedicines,
  registerTokenTx,
  round2,
  saveConsultationTx,
  voidBillTx,
};
