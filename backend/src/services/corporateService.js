'use strict';

/**
 * corporateService.js — corporate clients + enrollments + branch ops + payroll
 * drafts. Math lives in services/features/corporateRules.js (pure); this file
 * only persists. Money: integer MINOR + ISO. Time: UTC.
 *
 * Checked before writing: services/invoiceService.js exports { issueInvoice,
 * issueCreditNote, getInvoice } with corporate_client_id support — invoicing
 * delegates there (try/catch, no duplication). services/features/
 * bulkImportParser.js exports parseCsv, but its buildRows is student-shaped;
 * corporate CSV has different columns, so the pure corporate parser in
 * corporateRules.js is used instead (tested without a DB).
 */

const pool = require('../config/database');
const rules = require('./features/corporateRules');

let auditLog = async () => null;
try { ({ auditLog } = require('./auditLog')); } catch (_) { /* best-effort */ }

let enqueueNotification = async () => ({ ok: false, reason: 'queue_unavailable' });
try { ({ enqueueNotification } = require('./notificationQueue')); } catch (_) { /* optional */ }

let issueInvoice = null;
try { ({ issueInvoice } = require('./invoiceService')); } catch (_) { /* invoicing unavailable */ }

async function audit(fields) {
  try { await auditLog(fields); } catch (err) {
    console.warn('⚠️ [CORP] audit failed:', err.message);
  }
}

function notFoundError(label) {
  const e = new Error(`${label} not found`);
  e.status = 404;
  return e;
}

function badRequest(msg) {
  const e = new Error(msg);
  e.status = 400;
  return e;
}

// ── corporate clients ────────────────────────────────────────────────────────

async function listClients(tenantId, { status = null, q = null, limit = 100, offset = 0 } = {}) {
  try {
    const params = [Number(tenantId) || 1];
    let sql = 'SELECT * FROM corporate_clients WHERE tenant_id = $1';
    if (status) { params.push(String(status)); sql += ` AND status = $${params.length}`; }
    if (q) { params.push(`%${String(q).slice(0, 80)}%`); sql += ` AND company_name ILIKE $${params.length}`; }
    params.push(Math.min(500, Math.max(1, Number(limit) || 100)));
    sql += ` ORDER BY id DESC LIMIT $${params.length}`;
    params.push(Math.max(0, Number(offset) || 0));
    sql += ` OFFSET $${params.length}`;
    const r = await pool.query(sql, params);
    return r.rows;
  } catch (err) {
    console.error('❌ [CORP] listClients failed:', err.message);
    throw err;
  }
}

async function getClient(tenantId, id) {
  const r = await pool.query(
    'SELECT * FROM corporate_clients WHERE id = $1 AND tenant_id = $2',
    [id, Number(tenantId) || 1]
  );
  return r.rows[0] || null;
}

function clientWriteColumns(body = {}) {
  const allowed = ['company_name', 'contact_person', 'email', 'phone', 'billing_address', 'gstin',
    'contract_value_minor', 'contract_start', 'contract_end', 'status'];
  const cols = {};
  for (const k of allowed) {
    if (body[k] !== undefined) cols[k] = body[k] === '' ? null : body[k];
  }
  return cols;
}

async function createClient(tenantId, body = {}, actorId = null) {
  try {
    const tid = Number(tenantId) || 1;
    if (!body.company_name || !String(body.company_name).trim()) throw badRequest('company_name is required');
    const win = rules.validateContractWindow({ start: body.contract_start, end: body.contract_end });
    if (!win.ok) throw badRequest(win.error);
    const cols = { ...clientWriteColumns(body), company_name: String(body.company_name).trim() };
    if (cols.contract_value_minor !== undefined && cols.contract_value_minor !== null) {
      cols.contract_value_minor = rules.assertMinor(cols.contract_value_minor, 'contract_value_minor');
    }
    const keys = Object.keys(cols);
    const r = await pool.query(
      `INSERT INTO corporate_clients (tenant_id, ${keys.join(', ')}) VALUES ($1, ${keys.map((_, i) => `$${i + 2}`).join(', ')}) RETURNING *`,
      [tid, ...keys.map((k) => cols[k])]
    );
    await audit({ tenantId: tid, actorId, action: 'corp.client.create', entity: 'corporate_client', entityId: r.rows[0].id, meta: { company: r.rows[0].company_name } });
    console.log(`🏢 [CORP] client created: ${r.rows[0].company_name} (t${tid})`);
    return r.rows[0];
  } catch (err) {
    console.error('❌ [CORP] createClient failed:', err.message);
    throw err;
  }
}

async function updateClient(tenantId, id, body = {}, actorId = null) {
  try {
    const tid = Number(tenantId) || 1;
    const existing = await getClient(tid, id);
    if (!existing) throw notFoundError('Corporate client');
    const cols = clientWriteColumns(body);
    delete cols.status; // status moves only via setClientStatus (audited transition)
    if (cols.contract_start !== undefined || cols.contract_end !== undefined) {
      const win = rules.validateContractWindow({
        start: cols.contract_start ?? existing.contract_start,
        end: cols.contract_end ?? existing.contract_end,
      });
      if (!win.ok) throw badRequest(win.error);
    }
    if (cols.contract_value_minor !== undefined && cols.contract_value_minor !== null) {
      cols.contract_value_minor = rules.assertMinor(cols.contract_value_minor, 'contract_value_minor');
    }
    const keys = Object.keys(cols);
    if (!keys.length) return existing;
    const r = await pool.query(
      `UPDATE corporate_clients SET ${keys.map((k, i) => `${k} = $${i + 3}`).join(', ')}, updated_at = NOW()
       WHERE id = $1 AND tenant_id = $2 RETURNING *`,
      [id, tid, ...keys.map((k) => cols[k])]
    );
    await audit({ tenantId: tid, actorId, action: 'corp.client.update', entity: 'corporate_client', entityId: id, meta: { fields: keys } });
    console.log(`🏢 [CORP] client ${id} updated (t${tid})`);
    return r.rows[0];
  } catch (err) {
    console.error('❌ [CORP] updateClient failed:', err.message);
    throw err;
  }
}

const CLIENT_STATUSES = ['active', 'suspended', 'expired', 'archived'];

async function setClientStatus(tenantId, id, status, actorId = null) {
  try {
    const tid = Number(tenantId) || 1;
    if (!CLIENT_STATUSES.includes(String(status))) throw badRequest(`status must be one of ${CLIENT_STATUSES.join(', ')}`);
    const r = await pool.query(
      'UPDATE corporate_clients SET status = $3, updated_at = NOW() WHERE id = $1 AND tenant_id = $2 RETURNING *',
      [id, tid, String(status)]
    );
    if (!r.rows.length) throw notFoundError('Corporate client');
    await audit({ tenantId: tid, actorId, action: 'corp.client.status', entity: 'corporate_client', entityId: id, meta: { status } });
    console.log(`🏢 [CORP] client ${id} → ${status} (t${tid})`);
    return r.rows[0];
  } catch (err) {
    console.error('❌ [CORP] setClientStatus failed:', err.message);
    throw err;
  }
}

// ── enrollments ──────────────────────────────────────────────────────────────

async function listEnrollments(tenantId, clientId) {
  try {
    const r = await pool.query(
      `SELECT e.*, u.name AS employee_name, u.email AS employee_email_addr
         FROM corporate_enrollments e LEFT JOIN users u ON u.id = e.employee_id
        WHERE e.tenant_id = $1 AND e.corporate_client_id = $2 ORDER BY e.id DESC`,
      [Number(tenantId) || 1, clientId]
    );
    return r.rows;
  } catch (err) {
    console.error('❌ [CORP] listEnrollments failed:', err.message);
    throw err;
  }
}

async function enrollEmployee(tenantId, clientId, body = {}, actorId = null) {
  try {
    const tid = Number(tenantId) || 1;
    const client = await getClient(tid, clientId);
    if (!client) throw notFoundError('Corporate client');
    if (client.status && client.status !== 'active') {
      throw badRequest(`Cannot invoice a ${client.status} corporate client`);
    }
    const employeeId = Number(body.employee_id);
    if (!Number.isSafeInteger(employeeId) || employeeId < 1) throw badRequest('employee_id is required');
    // The employee must belong to THIS tenant; otherwise an admin could enroll a
    // user from another institute into their corporate client (cross-tenant IDOR).
    const emp = await pool.query('SELECT id FROM users WHERE id = $1 AND tenant_id = $2', [employeeId, tid]);
    if (!emp.rows.length) throw badRequest('employee_id does not belong to this institute');
    const courseId = body.course_id === undefined || body.course_id === null ? null : Number(body.course_id);
    const batchId = body.batch_id === undefined || body.batch_id === null ? null : Number(body.batch_id);
    if (courseId !== null && (!Number.isSafeInteger(courseId) || courseId < 1)) throw badRequest('course_id is invalid');
    if (batchId !== null && (!Number.isSafeInteger(batchId) || batchId < 1)) throw badRequest('batch_id is invalid');
    if (courseId !== null) {
      const cr = await pool.query('SELECT id FROM courses WHERE id = $1 AND tenant_id = $2', [courseId, tid]);
      if (!cr.rows.length) throw badRequest('course_id does not belong to this institute');
    }
    if (batchId !== null) {
      const br = await pool.query('SELECT id, course_id FROM batches WHERE id = $1 AND tenant_id = $2 AND deleted_at IS NULL', [batchId, tid]);
      if (!br.rows.length) throw badRequest('batch_id does not belong to this institute');
      if (courseId !== null && Number(br.rows[0].course_id) !== courseId) {
        throw badRequest('batch_id does not belong to the specified course');
      }
    }
    const existingPre = await pool.query(
      `SELECT * FROM corporate_enrollments WHERE tenant_id = $1 AND corporate_client_id = $2
       AND employee_id = $3 AND course_id IS NOT DISTINCT FROM $4 LIMIT 1`,
      [tid, clientId, employeeId, courseId]
    );
    if (existingPre.rows.length) {
      return { ...existingPre.rows[0], _duplicate: true };
    }
    const progress = rules.clampProgress(body.progress_pct ?? 0);
    const r = await pool.query(
      `INSERT INTO corporate_enrollments (tenant_id, corporate_client_id, employee_id, course_id, batch_id, enrolled_by, progress_pct)
       VALUES ($1, $2, $3, $4, $5, $6, $7)
       ON CONFLICT (corporate_client_id, employee_id, course_id) DO NOTHING RETURNING *`,
      [tid, clientId, employeeId, courseId, batchId, actorId, progress]
    );
    if (!r.rows.length) {
      const existing = await pool.query(
        `SELECT * FROM corporate_enrollments WHERE tenant_id = $1 AND corporate_client_id = $2
         AND employee_id = $3 AND course_id IS NOT DISTINCT FROM $4`,
        [tid, clientId, employeeId, courseId]
      );
      return { ...existing.rows[0], _duplicate: true };
    }
    await audit({ tenantId: tid, actorId, action: 'corp.enroll', entity: 'corporate_enrollment', entityId: r.rows[0].id, meta: { clientId, employeeId, courseId } });
    console.log(`🎓 [CORP] enrolled employee ${employeeId} → client ${clientId} (t${tid})`);
    return r.rows[0];
  } catch (err) {
    console.error('❌ [CORP] enrollEmployee failed:', err.message);
    throw err;
  }
}

async function setEnrollmentProgress(tenantId, enrollmentId, body = {}, actorId = null) {
  try {
    const tid = Number(tenantId) || 1;
    const progress = rules.clampProgress(body.progress_pct);
    const hasCertFlag = body.certificate_issued !== undefined && body.certificate_issued !== null;
    const certified = hasCertFlag ? body.certificate_issued === true : null;
    const r = await pool.query(
      `UPDATE corporate_enrollments
          SET progress_pct = $3,
              certificate_issued = COALESCE($4, certificate_issued),
              completion_date = CASE WHEN $3 >= 100 THEN COALESCE(completion_date, NOW()) ELSE completion_date END
        WHERE id = $1 AND tenant_id = $2 RETURNING *`,
      [enrollmentId, tid, progress, certified]
    );
    if (!r.rows.length) throw notFoundError('Enrollment');
    await audit({ tenantId: tid, actorId, action: 'corp.progress', entity: 'corporate_enrollment', entityId: enrollmentId, meta: { progress, certified: r.rows[0].certificate_issued } });
    return r.rows[0];
  } catch (err) {
    console.error('❌ [CORP] setEnrollmentProgress failed:', err.message);
    throw err;
  }
}

// ── bulk CSV import: validation + dry-run + error report rows ────────────────

async function resolveEmployeeId(tid, { employee_email, employee_id }) {
  if (employee_id) {
    const r = await pool.query('SELECT id FROM users WHERE id = $1 AND tenant_id = $2', [employee_id, tid]);
    return r.rows.length ? r.rows[0].id : null;
  }
  const r = await pool.query('SELECT id FROM users WHERE LOWER(email) = $1 AND tenant_id = $2 LIMIT 1', [employee_email, tid]);
  return r.rows.length ? r.rows[0].id : null;
}

async function importEnrollments({ tenantId, clientId, csvText, dryRun = true, actorId = null }) {
  try {
    const tid = Number(tenantId) || 1;
    const client = await getClient(tid, clientId);
    if (!client) throw notFoundError('Corporate client');
    if (client.status && client.status !== 'active') {
      throw badRequest(`Cannot invoice a ${client.status} corporate client`);
    }
    const { rows, truncated } = rules.parseCorporateCsv(csvText);
    if (!rows.length) throw badRequest('CSV has no data rows');
    const report = [];
    const valid = [];
    for (const raw of rows) {
      const checked = rules.validateEnrollmentRow(raw);
      if (checked.errors.length) {
        report.push({ rowNo: checked.rowNo, ok: false, errors: checked.errors });
        continue;
      }
      const resolved = await resolveEmployeeId(tid, checked.value);
      if (!resolved) {
        report.push({ rowNo: checked.rowNo, ok: false, errors: [`no user in this tenant for ${checked.value.employee_email || `id ${checked.value.employee_id}`}`] });
        continue;
      }
      valid.push({ ...checked.value, employee_id: resolved });
      report.push({ rowNo: checked.rowNo, ok: true, errors: [] });
    }
    const summary = {
      dryRun: dryRun !== false,
      truncated: !!truncated,
      total: rows.length,
      valid: valid.length,
      invalid: rows.length - valid.length,
      rows: report,
      created: 0,
      skippedDuplicates: 0,
    };
    if (dryRun !== false) {
      console.log(`📥 [CORP] import dry-run client ${clientId}: ${valid.length}/${rows.length} valid (t${tid})`);
      return summary;
    }
    const courseIds = [...new Set(valid.map((v) => v.course_id).filter((id) => id != null))];
    const batchIds = [...new Set(valid.map((v) => v.batch_id).filter((id) => id != null))];
    const validCourses = new Set();
    const validBatches = new Map();
    if (courseIds.length) {
      const cr = await pool.query('SELECT id FROM courses WHERE tenant_id = $1 AND id = ANY($2::int[])', [tid, courseIds]);
      cr.rows.forEach((x) => validCourses.add(Number(x.id)));
    }
    if (batchIds.length) {
      const br = await pool.query('SELECT id, course_id FROM batches WHERE tenant_id = $1 AND deleted_at IS NULL AND id = ANY($2::int[])', [tid, batchIds]);
      br.rows.forEach((x) => validBatches.set(Number(x.id), Number(x.course_id)));
    }
    const existingRes = await pool.query(
      'SELECT employee_id, course_id FROM corporate_enrollments WHERE tenant_id = $1 AND corporate_client_id = $2',
      [tid, clientId]
    );
    const existingKeys = new Set(existingRes.rows.map((x) => `${x.employee_id}:${x.course_id ?? 'null'}`));
    const toInsert = [];
    for (const v of valid) {
      if (v.course_id != null && !validCourses.has(Number(v.course_id))) {
        summary.invalid += 1;
        report.push({ rowNo: 0, ok: false, errors: [`employee ${v.employee_id}: invalid course_id ${v.course_id}`] });
        continue;
      }
      if (v.batch_id != null && (!validBatches.has(Number(v.batch_id)) || (v.course_id != null && validBatches.get(Number(v.batch_id)) !== Number(v.course_id)))) {
        summary.invalid += 1;
        report.push({ rowNo: 0, ok: false, errors: [`employee ${v.employee_id}: invalid batch_id ${v.batch_id}`] });
        continue;
      }
      const k = `${v.employee_id}:${v.course_id ?? 'null'}`;
      if (existingKeys.has(k)) {
        summary.skippedDuplicates += 1;
        continue;
      }
      existingKeys.add(k);
      toInsert.push(v);
    }
    if (toInsert.length) {
      const ins = await pool.query(
        `INSERT INTO corporate_enrollments (tenant_id, corporate_client_id, employee_id, course_id, batch_id, enrolled_by, progress_pct)
         SELECT $1, $2, e, c, b, $3, p
           FROM UNNEST($4::int[], $5::int[], $6::int[], $7::numeric[]) AS t(e, c, b, p)
         ON CONFLICT (corporate_client_id, employee_id, course_id) DO NOTHING
         RETURNING id`,
        [
          tid, clientId, actorId,
          toInsert.map((v) => v.employee_id),
          toInsert.map((v) => v.course_id ?? null),
          toInsert.map((v) => v.batch_id ?? null),
          toInsert.map((v) => rules.clampProgress(v.progress_pct ?? 0)),
        ]
      );
      summary.created += ins.rowCount;
    }
    await audit({ tenantId: tid, actorId, action: 'corp.import', entity: 'corporate_client', entityId: clientId, meta: { created: summary.created, invalid: summary.invalid } });
    console.log(`📥 [CORP] import client ${clientId}: ${summary.created} created, ${summary.skippedDuplicates} dupes (t${tid})`);
    return summary;
  } catch (err) {
    console.error('❌ [CORP] importEnrollments failed:', err.message);
    throw err;
  }
}

async function clientProgress(tenantId, clientId) {
  try {
    const tid = Number(tenantId) || 1;
    const client = await getClient(tid, clientId);
    if (!client) throw notFoundError('Corporate client');
    if (client.status && client.status !== 'active') {
      throw badRequest(`Cannot invoice a ${client.status} corporate client`);
    }
    const r = await pool.query(
      'SELECT progress_pct, completion_date, certificate_issued FROM corporate_enrollments WHERE tenant_id = $1 AND corporate_client_id = $2',
      [tid, clientId]
    );
    return { client_id: Number(clientId), ...rules.progressRollup(r.rows) };
  } catch (err) {
    console.error('❌ [CORP] clientProgress failed:', err.message);
    throw err;
  }
}

// ── corporate invoicing (delegates to the billing slice) ─────────────────────

async function triggerClientInvoice({ tenantId, clientId, lines = [], gstPercent = 18, currency = 'INR', actorId = null }) {
  try {
    const tid = Number(tenantId) || 1;
    const client = await getClient(tid, clientId);
    if (!client) throw notFoundError('Corporate client');
    if (client.status && client.status !== 'active') {
      throw badRequest(`Cannot invoice a ${client.status} corporate client`);
    }
    if (!issueInvoice) {
      console.warn('⚠️ [CORP] invoiceService unavailable — invoice not raised');
      return { ok: false, reason: 'invoice_unavailable' };
    }
    const invoice = await issueInvoice({
      tenantId: tid, corporateClientId: client.id, lines,
      gstPercent, currency: rules.normalizeCurrency(currency),
      gstin: client.gstin || null, actorId,
      meta: { source: 'corp.portal', client: client.company_name },
    });
    await audit({ tenantId: tid, actorId, action: 'corp.invoice', entity: 'invoice', entityId: invoice.id, meta: { clientId, totalMinor: invoice.total_minor } });
    if (client.email) {
      await enqueueNotification({ tenantId: tid, channel: 'email', to: client.email, template: 'corp_invoice_issued', variables: { company: client.company_name, invoice_no: invoice.invoice_no, total_minor: invoice.total_minor } });
    }
    console.log(`🧾 [CORP] invoiced client ${clientId}: ${invoice.invoice_no} (t${tid})`);
    return { ok: true, invoice };
  } catch (err) {
    console.error('❌ [CORP] triggerClientInvoice failed:', err.message);
    throw err;
  }
}

// ── branches (multi-branch ops; legacy read dashboard stays in branchController) ──

async function listBranches(tenantId) {
  try {
    const r = await pool.query('SELECT * FROM branches WHERE tenant_id = $1 ORDER BY id ASC', [Number(tenantId) || 1]);
    return r.rows;
  } catch (err) {
    console.error('❌ [CORP] listBranches failed:', err.message);
    throw err;
  }
}

async function getBranch(tenantId, id) {
  const r = await pool.query('SELECT * FROM branches WHERE id = $1 AND tenant_id = $2', [id, Number(tenantId) || 1]);
  return r.rows[0] || null;
}

async function createBranch(tenantId, body = {}, actorId = null) {
  try {
    const tid = Number(tenantId) || 1;
    if (!body.name || !String(body.name).trim()) throw badRequest('name is required');
    if (!body.code || !String(body.code).trim()) throw badRequest('code is required');
    const r = await pool.query(
      `INSERT INTO branches (tenant_id, name, code, address, city, phone, email, timezone, manager_id, active, is_active)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, COALESCE($10, true), COALESCE($10, true)) RETURNING *`,
      [tid, String(body.name).trim(), String(body.code).trim(), body.address || null, body.city || null,
        body.phone || null, body.email || null, body.timezone || 'Asia/Kolkata',
        body.manager_id === undefined ? null : body.manager_id, body.active === undefined ? true : !!body.active]
    );
    await audit({ tenantId: tid, actorId, action: 'branch.create', entity: 'branch', entityId: r.rows[0].id, meta: { code: r.rows[0].code } });
    console.log(`🏬 [CORP] branch created: ${r.rows[0].code} (t${tid})`);
    return r.rows[0];
  } catch (err) {
    if (err && err.code === '23505') {
      console.warn('⚠️ [CORP] createBranch duplicate code:', body.code);
      throw badRequest('branch code already exists');
    }
    console.error('❌ [CORP] createBranch failed:', err.message);
    throw err;
  }
}

async function updateBranch(tenantId, id, body = {}, actorId = null) {
  try {
    const tid = Number(tenantId) || 1;
    const allowed = ['name', 'address', 'city', 'phone', 'email', 'timezone', 'manager_id'];
    const cols = {};
    for (const k of allowed) if (body[k] !== undefined) cols[k] = body[k] === '' ? null : body[k];
    if (body.active !== undefined) { cols.active = !!body.active; cols.is_active = !!body.active; }
    const keys = Object.keys(cols);
    if (!keys.length) {
      const existing = await getBranch(tid, id);
      if (!existing) throw notFoundError('Branch');
      return existing;
    }
    const r = await pool.query(
      `UPDATE branches SET ${keys.map((k, i) => `${k} = $${i + 3}`).join(', ')}, updated_at = NOW()
       WHERE id = $1 AND tenant_id = $2 RETURNING *`,
      [id, tid, ...keys.map((k) => cols[k])]
    );
    if (!r.rows.length) throw notFoundError('Branch');
    await audit({ tenantId: tid, actorId, action: 'branch.update', entity: 'branch', entityId: id, meta: { fields: keys } });
    console.log(`🏬 [CORP] branch ${id} updated (t${tid})`);
    return r.rows[0];
  } catch (err) {
    console.error('❌ [CORP] updateBranch failed:', err.message);
    throw err;
  }
}

/**
 * Branch switch context: validates that `branchId` belongs to the caller's
 * tenant and is active, audits the switch, and returns the context payload.
 * It never rewrites users.branch_id (assignment ≠ context); token reissue is
 * the auth slice's job at integration time.
 */
async function switchBranchContext({ tenantId, userId, branchId }) {
  try {
    const tid = Number(tenantId) || 1;
    const branch = await getBranch(tid, branchId);
    if (!branch) throw notFoundError('Branch');
    const active = branch.active !== false && branch.is_active !== false;
    if (!active) throw badRequest('branch is inactive');
    await audit({ tenantId: tid, actorId: userId, action: 'branch.switch', entity: 'branch', entityId: branch.id, meta: { code: branch.code } });
    console.log(`🔀 [CORP] user ${userId} switched to branch ${branch.code} (t${tid})`);
    return { branch_id: branch.id, code: branch.code, name: branch.name, timezone: branch.timezone || 'Asia/Kolkata', tenant_id: tid };
  } catch (err) {
    console.error('❌ [CORP] switchBranchContext failed:', err.message);
    throw err;
  }
}

// ── transfer approval flow: request (pending) → decide (approved/rejected) ───

async function requestTransfer({ tenantId, studentId, fromBranchId = null, toBranchId, actorId = null, reason = null }) {
  try {
    const tid = Number(tenantId) || 1;
    const sid = Number(studentId);
    if (!Number.isSafeInteger(sid) || sid < 1) throw badRequest('student_id is required');
    const elig = rules.transferEligibility({ fromBranchId, toBranchId });
    if (!elig.ok) throw badRequest(elig.reason);
    const to = await getBranch(tid, toBranchId);
    if (!to) throw notFoundError('Destination branch');
    const stu = await pool.query('SELECT id, branch_id, email FROM users WHERE id = $1 AND tenant_id = $2', [sid, tid]);
    if (!stu.rows.length) throw notFoundError('Student');
    const from = fromBranchId ?? stu.rows[0].branch_id ?? null;
    if (from !== null && Number(from) === Number(toBranchId)) throw badRequest('already in that branch');
    const dup = await pool.query(
      `SELECT id FROM branch_transfers WHERE tenant_id = $1 AND student_id = $2 AND status = 'pending' LIMIT 1`,
      [tid, sid]
    );
    if (dup.rows.length) throw badRequest('a pending transfer already exists for this student');
    const r = await pool.query(
      `INSERT INTO branch_transfers (tenant_id, student_id, from_branch_id, to_branch_id, status, reason)
       VALUES ($1, $2, $3, $4, 'pending', $5) RETURNING *`,
      [tid, sid, from, toBranchId, reason]
    );
    await audit({ tenantId: tid, actorId, action: 'branch.transfer.request', entity: 'branch_transfer', entityId: r.rows[0].id, meta: { studentId: sid, from, to: Number(toBranchId) } });
    console.log(`🔀 [CORP] transfer requested: student ${sid} → branch ${toBranchId} (t${tid})`);
    return r.rows[0];
  } catch (err) {
    console.error('❌ [CORP] requestTransfer failed:', err.message);
    throw err;
  }
}

async function listTransfers(tenantId, { status = null } = {}) {
  try {
    const params = [Number(tenantId) || 1];
    let sql = 'SELECT * FROM branch_transfers WHERE tenant_id = $1';
    if (status) { params.push(String(status)); sql += ` AND status = $${params.length}`; }
    sql += ' ORDER BY id DESC LIMIT 500';
    const r = await pool.query(sql, params);
    return r.rows;
  } catch (err) {
    console.error('❌ [CORP] listTransfers failed:', err.message);
    throw err;
  }
}

async function decideTransfer({ tenantId, transferId, decision, actorId = null }) {
  const tid = Number(tenantId) || 1;
  const want = String(decision || '').toLowerCase();
  if (!['approved', 'rejected'].includes(want)) throw badRequest('decision must be approved or rejected');
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const cur = await client.query(
      'SELECT * FROM branch_transfers WHERE id = $1 AND tenant_id = $2 FOR UPDATE',
      [transferId, tid]
    );
    if (!cur.rows.length) throw notFoundError('Transfer');
    const elig = rules.decideEligibility(cur.rows[0]);
    if (!elig.ok) throw badRequest(elig.reason);
    const r = await client.query(
      `UPDATE branch_transfers SET status = $3, decided_by = $4, decided_at = NOW(),
        transferred_by = CASE WHEN $3 = 'approved' THEN $4 ELSE transferred_by END,
        transferred_at = CASE WHEN $3 = 'approved' THEN NOW() ELSE transferred_at END
       WHERE id = $1 AND tenant_id = $2 RETURNING *`,
      [transferId, tid, want, actorId]
    );
    if (want === 'approved') {
      await client.query('UPDATE users SET branch_id = $2 WHERE id = $1 AND tenant_id = $3', [r.rows[0].student_id, r.rows[0].to_branch_id, tid]);
    }
    await client.query('COMMIT');
    await audit({ tenantId: tid, actorId, action: `branch.transfer.${want}`, entity: 'branch_transfer', entityId: transferId, meta: { studentId: r.rows[0].student_id, to: r.rows[0].to_branch_id } });
    const stu = await pool.query('SELECT email FROM users WHERE id = $1', [r.rows[0].student_id]);
    if (stu.rows[0]?.email) {
      await enqueueNotification({ tenantId: tid, channel: 'email', to: stu.rows[0].email, template: `branch_transfer_${want}`, variables: { transfer_id: transferId } });
    }
    console.log(`🔀 [CORP] transfer ${transferId} ${want} (t${tid})`);
    return r.rows[0];
  } catch (err) {
    try { await client.query('ROLLBACK'); } catch (_) { /* already closed */ }
    console.error('❌ [CORP] decideTransfer failed:', err.message);
    throw err;
  } finally {
    client.release();
  }
}

// ── payroll price cards + draft runs (class-count basis) ─────────────────────

async function listPayrollRules(tenantId, { teacherId = null } = {}) {
  try {
    const params = [Number(tenantId) || 1];
    let sql = 'SELECT * FROM payroll_rules WHERE tenant_id = $1';
    if (teacherId !== null && teacherId !== undefined) { params.push(Number(teacherId)); sql += ` AND teacher_id = $${params.length}`; }
    sql += ' ORDER BY effective_from DESC NULLS LAST, id DESC';
    const r = await pool.query(sql, params);
    return r.rows;
  } catch (err) {
    console.error('❌ [CORP] listPayrollRules failed:', err.message);
    throw err;
  }
}

async function upsertPayrollRule(tenantId, body = {}, actorId = null) {
  try {
    const tid = Number(tenantId) || 1;
    const perClass = rules.assertMinor(body.per_class_minor ?? 0, 'per_class_minor');
    const perHour = body.per_hour_minor === undefined || body.per_hour_minor === null
      ? null : rules.assertMinor(body.per_hour_minor, 'per_hour_minor');
    const teacherId = body.teacher_id === undefined || body.teacher_id === null ? null : Number(body.teacher_id);
    if (teacherId !== null && (!Number.isSafeInteger(teacherId) || teacherId < 1)) throw badRequest('teacher_id is invalid');
    const r = await pool.query(
      `INSERT INTO payroll_rules (tenant_id, teacher_id, per_class_minor, per_hour_minor, effective_from)
       VALUES ($1, $2, $3, $4, $5) RETURNING *`,
      [tid, teacherId, perClass, perHour, body.effective_from || null]
    );
    await audit({ tenantId: tid, actorId, action: 'payroll.rule.upsert', entity: 'payroll_rule', entityId: r.rows[0].id, meta: { teacherId, perClass } });
    console.log(`💰 [CORP] payroll rule ${r.rows[0].id} saved (t${tid})`);
    return r.rows[0];
  } catch (err) {
    console.error('❌ [CORP] upsertPayrollRule failed:', err.message);
    throw err;
  }
}

async function ruleForTeacher(tenantId, teacherId, periodEnd) {
  const r = await pool.query(
    `SELECT * FROM payroll_rules WHERE tenant_id = $1 AND (teacher_id = $2 OR teacher_id IS NULL)
     AND (effective_from IS NULL OR effective_from <= $3)
     ORDER BY teacher_id NULLS LAST, effective_from DESC NULLS LAST LIMIT 1`,
    [Number(tenantId) || 1, teacherId, periodEnd]
  );
  return r.rows[0] || { per_class_minor: 0, per_hour_minor: 0 };
}

async function createPayrollRun({ tenantId, periodStart, periodEnd, counts = [], actorId = null }) {
  try {
    const tid = Number(tenantId) || 1;
    if (!periodStart || !periodEnd) throw badRequest('period_start and period_end are required');
    if (String(periodEnd) < String(periodStart)) throw badRequest('period_end is before period_start');
    if (!Array.isArray(counts) || !counts.length) throw badRequest('counts must be a non-empty array');
    const lines = [];
    for (const c of counts) {
      const teacherId = Number(c.teacher_id);
      if (!Number.isSafeInteger(teacherId) || teacherId < 1) throw badRequest('each count needs a teacher_id');
      const rule = await ruleForTeacher(tid, teacherId, periodEnd);
      lines.push({ teacher_id: teacherId, rule_id: rule.id || null, ...rules.payrollLine({ classes: c.classes, hours: c.hours, perClassMinor: rule.per_class_minor, perHourMinor: rule.per_hour_minor }) });
    }
    const grandMinor = lines.reduce((a, l) => a + l.totalMinor, 0);
    const teacherCount = new Set(lines.map((l) => l.teacher_id)).size;
    const r = await pool.query(
      `INSERT INTO payroll_runs (tenant_id, period_start, period_end, status, lines) VALUES ($1, $2, $3, 'draft', $4::jsonb) RETURNING *`,
      [tid, periodStart, periodEnd, JSON.stringify({ lines, grandMinor, teacherCount, currency: 'INR' })]
    );
    await audit({ tenantId: tid, actorId, action: 'payroll.run.create', entity: 'payroll_run', entityId: r.rows[0].id, meta: { periodStart, periodEnd, grandMinor } });
    console.log(`💰 [CORP] payroll run ${r.rows[0].id} drafted: ${grandMinor} minor (t${tid})`);
    return r.rows[0];
  } catch (err) {
    console.error('❌ [CORP] createPayrollRun failed:', err.message);
    throw err;
  }
}

async function listPayrollRuns(tenantId) {
  try {
    const r = await pool.query('SELECT * FROM payroll_runs WHERE tenant_id = $1 ORDER BY id DESC LIMIT 100', [Number(tenantId) || 1]);
    return r.rows;
  } catch (err) {
    console.error('❌ [CORP] listPayrollRuns failed:', err.message);
    throw err;
  }
}

const RUN_STATUSES = ['draft', 'approved', 'paid', 'void'];
const VALID_RUN_TRANSITIONS = {
  draft: new Set(['approved', 'void']),
  approved: new Set(['paid', 'void']),
  paid: new Set([]),
  void: new Set([]),
};

async function setPayrollRunStatus(tenantId, id, status, actorId = null) {
  try {
    const tid = Number(tenantId) || 1;
    const nextStatus = String(status);
    if (!RUN_STATUSES.includes(nextStatus)) throw badRequest(`status must be one of ${RUN_STATUSES.join(', ')}`);
    const cur = await pool.query('SELECT status FROM payroll_runs WHERE id = $1 AND tenant_id = $2', [id, tid]);
    if (!cur.rows.length) throw notFoundError('Payroll run');
    const prevStatus = cur.rows[0].status || 'draft';
    if (prevStatus !== nextStatus && !(VALID_RUN_TRANSITIONS[prevStatus] && VALID_RUN_TRANSITIONS[prevStatus].has(nextStatus))) {
      throw badRequest(`Cannot transition payroll run from '${prevStatus}' to '${nextStatus}'`);
    }
    const r = await pool.query(
      'UPDATE payroll_runs SET status = $3 WHERE id = $1 AND tenant_id = $2 RETURNING *',
      [id, tid, nextStatus]
    );
    if (!r.rows.length) throw notFoundError('Payroll run');
    await audit({ tenantId: tid, actorId, action: 'payroll.run.status', entity: 'payroll_run', entityId: id, meta: { status: nextStatus } });
    console.log(`💰 [CORP] payroll run ${id} → ${nextStatus} (t${tid})`);
    return r.rows[0];
  } catch (err) {
    console.error('❌ [CORP] setPayrollRunStatus failed:', err.message);
    throw err;
  }
}

module.exports = {
  listClients,
  getClient,
  createClient,
  updateClient,
  setClientStatus,
  listEnrollments,
  enrollEmployee,
  setEnrollmentProgress,
  importEnrollments,
  clientProgress,
  triggerClientInvoice,
  listBranches,
  getBranch,
  createBranch,
  updateBranch,
  switchBranchContext,
  requestTransfer,
  listTransfers,
  decideTransfer,
  listPayrollRules,
  upsertPayrollRule,
  createPayrollRun,
  listPayrollRuns,
  setPayrollRunStatus,
};
