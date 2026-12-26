/**
 * growthService.js — GROWTH data layer (affiliates + bundles + D2C checkout).
 *
 * Routes stay thin; all SQL lives here. Tenant scoping via scope.js
 * tenantIdOf; child tables (clicks/conversions/payouts/bundle_courses)
 * scope through their parent row. Money is integer minor units.
 *
 * D2C checkout reuses the EXISTING payment order fns
 * (controllers/paymentController.createEnrollmentOrder — same Razorpay
 * quoting/notes path as createBatchOrder/createInstallmentOrder) via a
 * stub req/res invoke; it never builds its own Razorpay client. When the
 * gateway is unconfigured the checkout still enrolls and falls back to a
 * ledger order ref.
 */

'use strict';

const pool = require('../config/database');
const { tenantIdOf } = require('../middleware/scope');
const rules = require('./features/growthRules');

// Optional: payment order reuse (never rebuilt here).
let paymentController = null;
try {
  paymentController = require('../controllers/paymentController');
} catch (_) { paymentController = null; }

// Optional: audit + notifications, best-effort, never throw.
let _audit = null;
try { _audit = require('./auditLog').auditLog; } catch (_) { _audit = null; }
let _enqueue = null;
try { _enqueue = require('./notificationQueue').enqueueNotification; } catch (_) { _enqueue = null; }

function coded(status, message) {
  return Object.assign(new Error(message), { status });
}

function logAudit(fields) {
  if (!_audit) return;
  Promise.resolve(_audit(fields)).catch((e) => console.warn('⚠️ [growth] audit failed:', e.message));
}

function notify(fields) {
  if (!_enqueue) return;
  Promise.resolve(_enqueue(fields)).catch((e) => console.warn('⚠️ [growth] notify failed:', e.message));
}

/** Invoke an express (req,res) order handler and capture its outcome. */
function invokeOrderHandler(handler, { user, enrollmentId }) {
  return new Promise((resolve) => {
    const req = { user, body: { enrollment_id: enrollmentId } };
    const res = {
      statusCode: 200,
      status(c) { this.statusCode = c; return this; },
      json(b) { resolve({ status: this.statusCode, body: b }); },
    };
    try {
      Promise.resolve(handler(req, res))
        .catch((e) => resolve({ status: 500, body: { error: String((e && e.message) || e) } }));
    } catch (e) {
      resolve({ status: 500, body: { error: String((e && e.message) || e) } });
    }
  });
}

// ── affiliates ───────────────────────────────────────────────────────────────

async function listAffiliates(tenantId, { active } = {}) {
  const params = [tenantId];
  let where = 'a.tenant_id = $1';
  if (active !== undefined) {
    params.push(active === true);
    where += ` AND a.active = $${params.length}`;
  }
  const r = await pool.query(
    `SELECT a.*, u.name AS owner_name, u.email AS owner_email
       FROM affiliates a LEFT JOIN users u ON u.id = a.user_id
      WHERE ${where} ORDER BY a.id DESC LIMIT 200`,
    params
  );
  return r.rows;
}

async function getAffiliate(tenantId, id) {
  const r = await pool.query(
    'SELECT * FROM affiliates WHERE id = $1 AND tenant_id = $2 LIMIT 1',
    [id, tenantId]
  );
  return r.rows[0] || null;
}

async function getAffiliateByCode(tenantId, code) {
  const r = await pool.query(
    'SELECT * FROM affiliates WHERE tenant_id = $1 AND code = $2 LIMIT 1',
    [tenantId, String(code || '').trim().toUpperCase()]
  );
  return r.rows[0] || null;
}

/** Public click path: code match across tenants, oldest row wins. */
async function getAffiliateByCodeAny(code) {
  const r = await pool.query(
    'SELECT * FROM affiliates WHERE code = $1 ORDER BY id ASC LIMIT 1',
    [String(code || '').trim().toUpperCase()]
  );
  return r.rows[0] || null;
}

async function getAffiliateByUser(tenantId, userId) {
  const r = await pool.query(
    'SELECT * FROM affiliates WHERE tenant_id = $1 AND user_id = $2 LIMIT 1',
    [tenantId, userId]
  );
  return r.rows[0] || null;
}

async function createAffiliate(tenantId, { user_id, code, commission_pct = 10 }) {
  const uid = Number.parseInt(user_id, 10);
  if (!Number.isInteger(uid) || uid <= 0) throw coded(400, 'user_id must be a valid user id');
  const owner = await pool.query('SELECT id, tenant_id FROM users WHERE id = $1', [uid]);
  if (!owner.rows.length || (Number(owner.rows[0].tenant_id) || 1) !== Number(tenantId)) {
    throw coded(400, 'Owner must be a user of this institute');
  }
  const finalCode = String(code || rules.codeForUser(uid, tenantId)).trim().toUpperCase();
  if (!rules.isValidCode(finalCode)) throw coded(400, 'code must be 3-32 chars: A-Z, 0-9, dash');
  const pct = rules.normalizePct(commission_pct);
  if (pct === null) throw coded(400, 'commission_pct must be between 0 and 100');
  try {
    const r = await pool.query(
      `INSERT INTO affiliates (tenant_id, user_id, code, commission_pct, active)
       VALUES ($1, $2, $3, $4, true) RETURNING *`,
      [tenantId, uid, finalCode, pct]
    );
    console.log(`🤝 [growth] affiliate #${r.rows[0].id} created (${finalCode}, ${pct}%)`);
    return r.rows[0];
  } catch (err) {
    if (err && err.code === '23505') throw coded(409, 'That user or code is already an affiliate');
    throw err;
  }
}

async function updateAffiliate(tenantId, id, { commission_pct, active }) {
  const row = await getAffiliate(tenantId, id);
  if (!row) throw coded(404, 'Affiliate not found');
  const pct = commission_pct === undefined ? Number(row.commission_pct) : rules.normalizePct(commission_pct);
  if (pct === null) throw coded(400, 'commission_pct must be between 0 and 100');
  const r = await pool.query(
    'UPDATE affiliates SET commission_pct = $1, active = $2 WHERE id = $3 RETURNING *',
    [pct, active === undefined ? row.active : active === true, id]
  );
  console.log(`✏️ [growth] affiliate #${id} updated (${pct}%, active=${r.rows[0].active})`);
  return r.rows[0];
}

async function deleteAffiliate(tenantId, id) {
  const row = await getAffiliate(tenantId, id);
  if (!row) throw coded(404, 'Affiliate not found');
  const used = await pool.query(
    `SELECT (SELECT COUNT(*) FROM affiliate_conversions WHERE affiliate_id = $1)
          + (SELECT COUNT(*) FROM affiliate_payouts WHERE affiliate_id = $1) AS n`,
    [id]
  );
  if (Number(used.rows[0].n) > 0) {
    throw coded(409, 'Affiliate has conversions or payouts — deactivate instead of deleting');
  }
  await pool.query('DELETE FROM affiliate_clicks WHERE affiliate_id = $1', [id]);
  await pool.query('DELETE FROM affiliates WHERE id = $1', [id]);
  console.log(`🗑️ [growth] affiliate #${id} deleted`);
  return { ok: true, id: Number(id) };
}

async function affiliateStats(tenantId, affiliateId) {
  const row = await getAffiliate(tenantId, affiliateId);
  if (!row) throw coded(404, 'Affiliate not found');
  const [clicks, conv] = await Promise.all([
    pool.query(
      `SELECT COUNT(*) AS total, COUNT(*) FILTER (WHERE converted) AS converted
         FROM affiliate_clicks WHERE affiliate_id = $1`,
      [affiliateId]
    ),
    pool.query(
      `SELECT COUNT(*) AS total,
              COALESCE(SUM(amount_minor), 0) AS volume_minor,
              COALESCE(SUM(commission_minor) FILTER (WHERE status = 'pending'), 0) AS pending_minor,
              COALESCE(SUM(commission_minor) FILTER (WHERE status = 'paid'), 0) AS paid_minor
         FROM affiliate_conversions WHERE affiliate_id = $1`,
      [affiliateId]
    ),
  ]);
  return {
    affiliate: row,
    clicks: { total: Number(clicks.rows[0].total), converted: Number(clicks.rows[0].converted) },
    conversions: {
      total: Number(conv.rows[0].total),
      volume_minor: Number(conv.rows[0].volume_minor),
      pending_minor: Number(conv.rows[0].pending_minor),
      paid_minor: Number(conv.rows[0].paid_minor),
    },
  };
}

// ── clicks + conversions ─────────────────────────────────────────────────────

async function recordClick(affiliateId, ip) {
  const r = await pool.query(
    `INSERT INTO affiliate_clicks (affiliate_id, ip) VALUES ($1, $2) RETURNING *`,
    [affiliateId, ip ? String(ip).slice(0, 64) : null]
  );
  return r.rows[0];
}

async function recordConversion({ tenantId, affiliateId, studentId = null, orderRef = null, amountMinor }) {
  const row = await getAffiliate(tenantId, affiliateId);
  if (!row) throw coded(404, 'Affiliate not found');
  if (row.active === false) throw coded(400, 'Affiliate is not active');
  const amount = Number(amountMinor);
  if (!Number.isInteger(amount) || amount <= 0) throw coded(400, 'amount_minor must be a positive integer');
  const commission = rules.commissionFor(amount, Number(row.commission_pct));
  if (commission === null) throw coded(500, 'Commission could not be computed');
  const r = await pool.query(
    `INSERT INTO affiliate_conversions (affiliate_id, student_id, order_ref, amount_minor, commission_minor, status)
     VALUES ($1, $2, $3, $4, $5, 'pending') RETURNING *`,
    [affiliateId, studentId, orderRef ? String(orderRef).slice(0, 128) : null, amount, commission]
  );
  // Attribute the latest unconverted click (best-effort, never fails the sale).
  await pool.query(
    `UPDATE affiliate_clicks SET converted = true WHERE id = (
       SELECT id FROM affiliate_clicks
        WHERE affiliate_id = $1 AND converted = false
        ORDER BY clicked_at DESC NULLS LAST, id DESC LIMIT 1
     )`,
    [affiliateId]
  ).catch((e) => console.warn('⚠️ [growth] click attribution failed:', e.message));
  console.log(`💰 [growth] conversion #${r.rows[0].id}: affiliate #${affiliateId} earns ${commission} minor on ${amount}`);
  return r.rows[0];
}

async function listClicks(tenantId, affiliateId, limit = 100) {
  const row = await getAffiliate(tenantId, affiliateId);
  if (!row) throw coded(404, 'Affiliate not found');
  const r = await pool.query(
    'SELECT * FROM affiliate_clicks WHERE affiliate_id = $1 ORDER BY id DESC LIMIT $2',
    [affiliateId, Math.min(Number(limit) || 100, 500)]
  );
  return r.rows;
}

async function listConversions(tenantId, affiliateId, { status } = {}) {
  const row = await getAffiliate(tenantId, affiliateId);
  if (!row) throw coded(404, 'Affiliate not found');
  const params = [affiliateId];
  let where = 'affiliate_id = $1';
  if (status) {
    params.push(String(status));
    where += ` AND status = $${params.length}`;
  }
  const r = await pool.query(
    `SELECT * FROM affiliate_conversions WHERE ${where} ORDER BY id DESC LIMIT 200`,
    params
  );
  return r.rows;
}

async function setConversionStatus(tenantId, conversionId, to) {
  const r = await pool.query(
    `SELECT c.* FROM affiliate_conversions c
       JOIN affiliates a ON a.id = c.affiliate_id
      WHERE c.id = $1 AND a.tenant_id = $2 LIMIT 1`,
    [conversionId, tenantId]
  );
  if (!r.rows.length) throw coded(404, 'Conversion not found');
  const from = r.rows[0].status;
  if (!rules.canTransitionConversion(from, to)) {
    throw coded(400, `Cannot move conversion from ${from} to ${to || '(none)'}`);
  }
  const u = await pool.query(
    `UPDATE affiliate_conversions SET status = $1, paid_at = CASE WHEN $1 = 'paid' THEN NOW() ELSE paid_at END
      WHERE id = $2 RETURNING *`,
    [to, conversionId]
  );
  console.log(`✅ [growth] conversion #${conversionId}: ${from} → ${to}`);
  return u.rows[0];
}

// ── payouts ──────────────────────────────────────────────────────────────────

async function listPayouts(tenantId, affiliateId) {
  const row = await getAffiliate(tenantId, affiliateId);
  if (!row) throw coded(404, 'Affiliate not found');
  const r = await pool.query(
    'SELECT * FROM affiliate_payouts WHERE affiliate_id = $1 ORDER BY id DESC LIMIT 100',
    [affiliateId]
  );
  return r.rows;
}

/**
 * Payout run: aggregate this affiliate's PENDING conversions into one payout
 * row and flip them to approved (so a re-run finds nothing to double-pay).
 * Conversions carry no timestamp, so the period is recorded as given.
 */
async function payoutRun(tenantId, affiliateId, { period_start = null, period_end = null } = {}) {
  const row = await getAffiliate(tenantId, affiliateId);
  if (!row) throw coded(404, 'Affiliate not found');
  const pending = await pool.query(
    `SELECT id, commission_minor, status FROM affiliate_conversions
      WHERE affiliate_id = $1 AND status = 'pending' ORDER BY id ASC`,
    [affiliateId]
  );
  const agg = rules.aggregatePayout(pending.rows);
  if (agg.count === 0) throw coded(400, 'No pending conversions to pay out');
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const p = await client.query(
      `INSERT INTO affiliate_payouts (affiliate_id, period_start, period_end, total_minor, status)
       VALUES ($1, $2, $3, $4, 'pending') RETURNING *`,
      [affiliateId, period_start || null, period_end || null, agg.total_minor]
    );
    await client.query(
      `UPDATE affiliate_conversions SET status = 'approved' WHERE id = ANY($1::int[])`,
      [agg.ids]
    );
    await client.query('COMMIT');
    console.log(`🧾 [growth] payout #${p.rows[0].id}: affiliate #${affiliateId}, ${agg.count} conversions, ${agg.total_minor} minor`);
    return { payout: p.rows[0], count: agg.count };
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

async function markPayoutPaid(tenantId, payoutId) {
  const r = await pool.query(
    `SELECT p.* FROM affiliate_payouts p
       JOIN affiliates a ON a.id = p.affiliate_id
      WHERE p.id = $1 AND a.tenant_id = $2 LIMIT 1`,
    [payoutId, tenantId]
  );
  if (!r.rows.length) throw coded(404, 'Payout not found');
  if (!rules.canTransitionPayout(r.rows[0].status, 'paid')) {
    throw coded(400, `Cannot pay a ${r.rows[0].status} payout`);
  }
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const u = await client.query(
      `UPDATE affiliate_payouts SET status = 'paid' WHERE id = $1 RETURNING *`,
      [payoutId]
    );
    await client.query(
      `UPDATE affiliate_conversions SET status = 'paid', paid_at = NOW()
        WHERE affiliate_id = $1 AND status = 'approved'`,
      [r.rows[0].affiliate_id]
    );
    await client.query('COMMIT');
    console.log(`💸 [growth] payout #${payoutId} marked paid (${u.rows[0].total_minor} minor)`);
    return u.rows[0];
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

// ── bundles ──────────────────────────────────────────────────────────────────

async function listBundles(tenantId, { activeOnly = true } = {}) {
  const params = [tenantId];
  let where = 'b.tenant_id = $1';
  if (activeOnly) where += ' AND b.active = true';
  const r = await pool.query(
    `SELECT b.*, COUNT(bc.course_id)::int AS course_count
       FROM bundles b LEFT JOIN bundle_courses bc ON bc.bundle_id = b.id
      WHERE ${where} GROUP BY b.id ORDER BY b.id DESC LIMIT 200`,
    params
  );
  return r.rows;
}

async function getBundle(tenantId, id) {
  const r = await pool.query(
    'SELECT * FROM bundles WHERE id = $1 AND tenant_id = $2 LIMIT 1',
    [id, tenantId]
  );
  return r.rows[0] || null;
}

async function getBundleWithCourses(tenantId, id) {
  const bundle = await getBundle(tenantId, id);
  if (!bundle) return null;
  const r = await pool.query(
    `SELECT c.id, c.title, c.price, bc.sort
       FROM bundle_courses bc JOIN courses c ON c.id = bc.course_id
      WHERE bc.bundle_id = $1 ORDER BY bc.sort ASC NULLS LAST, bc.course_id ASC`,
    [id]
  );
  return { ...bundle, courses: r.rows };
}

async function resolveCourseIds(tenantId, courseIds) {
  const ids = [...new Set((Array.isArray(courseIds) ? courseIds : [])
    .map((v) => Number.parseInt(v, 10))
    .filter((v) => Number.isInteger(v) && v > 0))];
  if (!ids.length) throw coded(400, 'course_ids must list at least one course');
  const r = await pool.query(
    'SELECT id FROM courses WHERE tenant_id = $1 AND id = ANY($2::int[])',
    [tenantId, ids]
  );
  if (r.rows.length !== ids.length) throw coded(400, 'One or more courses do not belong to this institute');
  return ids;
}

async function createBundle(tenantId, { name, price_minor, currency = 'INR', course_ids }) {
  const title = String(name || '').trim().slice(0, 300);
  if (!title) throw coded(400, 'name is required');
  const price = Number(price_minor);
  if (!Number.isInteger(price) || price <= 0) throw coded(400, 'price_minor must be a positive integer (minor units)');
  const cur = rules.normalizeCurrency(currency);
  if (!cur) throw coded(400, 'currency must be a 3-letter ISO code');
  const ids = await resolveCourseIds(tenantId, course_ids);
  const b = await pool.query(
    `INSERT INTO bundles (tenant_id, name, price_minor, currency, active)
     VALUES ($1, $2, $3, $4, true) RETURNING *`,
    [tenantId, title, price, cur]
  );
  for (let i = 0; i < ids.length; i++) {
    await pool.query(
      'INSERT INTO bundle_courses (bundle_id, course_id, sort) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING',
      [b.rows[0].id, ids[i], i]
    );
  }
  console.log(`📦 [growth] bundle #${b.rows[0].id} created (${title}, ${ids.length} courses)`);
  return getBundleWithCourses(tenantId, b.rows[0].id);
}

async function updateBundle(tenantId, id, { name, price_minor, currency, active, course_ids }) {
  const bundle = await getBundle(tenantId, id);
  if (!bundle) throw coded(404, 'Bundle not found');
  const title = name === undefined ? bundle.name : String(name).trim().slice(0, 300);
  if (!title) throw coded(400, 'name is required');
  const price = price_minor === undefined ? Number(bundle.price_minor) : Number(price_minor);
  if (!Number.isInteger(price) || price <= 0) throw coded(400, 'price_minor must be a positive integer (minor units)');
  const cur = currency === undefined ? bundle.currency : rules.normalizeCurrency(currency);
  if (!cur) throw coded(400, 'currency must be a 3-letter ISO code');
  await pool.query(
    'UPDATE bundles SET name = $1, price_minor = $2, currency = $3, active = $4 WHERE id = $5',
    [title, price, cur, active === undefined ? bundle.active : active === true, id]
  );
  if (course_ids !== undefined) {
    const ids = await resolveCourseIds(tenantId, course_ids);
    await pool.query('DELETE FROM bundle_courses WHERE bundle_id = $1', [id]);
    for (let i = 0; i < ids.length; i++) {
      await pool.query(
        'INSERT INTO bundle_courses (bundle_id, course_id, sort) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING',
        [id, ids[i], i]
      );
    }
  }
  console.log(`✏️ [growth] bundle #${id} updated`);
  return getBundleWithCourses(tenantId, id);
}

async function deleteBundle(tenantId, id) {
  const bundle = await getBundle(tenantId, id);
  if (!bundle) throw coded(404, 'Bundle not found');
  await pool.query('DELETE FROM bundle_courses WHERE bundle_id = $1', [id]);
  await pool.query('DELETE FROM bundles WHERE id = $1', [id]);
  console.log(`🗑️ [growth] bundle #${id} deleted`);
  return { ok: true, id: Number(id) };
}

// ── D2C checkout ─────────────────────────────────────────────────────────────

/**
 * Bundle checkout: enroll the buyer in every bundle course, then mint one
 * gateway order per enrollment through the EXISTING payment order fn
 * (createEnrollmentOrder). Falls back to a ledger order ref when the
 * gateway is unconfigured — the enrollments are the source of truth.
 */
async function checkoutBundle({ tenantId, bundleId, buyer, affiliateCode = null }) {
  const tid = tenantIdOf({ tenant_id: tenantId });
  const full = await getBundleWithCourses(tid, bundleId);
  if (!full) throw coded(404, 'Bundle not found');
  if (full.active === false) throw coded(400, 'This bundle is not on sale');
  if (!full.courses.length) throw coded(400, 'This bundle has no courses');

  const buyerRow = await pool.query('SELECT id, email, tenant_id FROM users WHERE id = $1', [buyer.id]);
  if (!buyerRow.rows.length || (Number(buyerRow.rows[0].tenant_id) || 1) !== Number(tid)) {
    throw coded(400, 'Buyer must be a user of this institute');
  }

  const enrollments = [];
  for (const c of full.courses) {
    await pool.query(
      `INSERT INTO enrollments (user_id, course_id, tenant_id, payment_status, is_active)
       VALUES ($1, $2, $3, 'pending', true)
       ON CONFLICT (user_id, course_id) DO NOTHING`,
      [buyer.id, c.id, tid]
    );
    const e = await pool.query(
      'SELECT id, course_id, payment_status FROM enrollments WHERE user_id = $1 AND course_id = $2 LIMIT 1',
      [buyer.id, c.id]
    );
    if (e.rows.length) enrollments.push(e.rows[0]);
  }

  // Gateway orders via the existing order fn — never a new Razorpay client.
  const orders = [];
  const orderUser = { id: buyer.id, role: buyer.role || 'student', tenant_id: tid };
  for (const e of enrollments) {
    let minted = null;
    try {
      if (paymentController && typeof paymentController.createEnrollmentOrder === 'function') {
        const out = await invokeOrderHandler(paymentController.createEnrollmentOrder, {
          user: orderUser, enrollmentId: e.id,
        });
        if (out.status === 200 && out.body && out.body.order_id) minted = { ...out.body, mode: 'gateway' };
        else console.warn(`⚠️ [growth] gateway order skipped for enrollment ${e.id}:`, (out.body && out.body.error) || out.status);
      }
    } catch (err) {
      console.warn('⚠️ [growth] order mint failed, ledger fallback:', err.message);
    }
    orders.push(minted || {
      order_id: `order_bundle_${full.id}_${e.course_id}_${Date.now()}`,
      mode: 'ledger',
      enrollment_id: e.id,
      amount: full.price_minor,
      currency: full.currency || 'INR',
    });
  }

  // Affiliate attribution (best-effort; never fails the sale).
  let affiliate = null;
  if (affiliateCode) {
    try {
      const aff = await getAffiliateByCode(tid, affiliateCode);
      if (aff && aff.active !== false) {
        affiliate = await recordConversion({
          tenantId: tid,
          affiliateId: aff.id,
          studentId: buyer.id,
          orderRef: orders[0] ? orders[0].order_id : `bundle_${full.id}`,
          amountMinor: Number(full.price_minor),
        });
      }
    } catch (err) {
      console.warn('⚠️ [growth] affiliate attribution failed:', err.message);
    }
  }

  logAudit({
    tenantId: tid, actorId: buyer.id, action: 'growth.bundle.checkout',
    entity: 'bundle', entityId: full.id,
    meta: { courses: full.courses.length, affiliate: affiliate ? affiliate.affiliate_id : null },
  });
  if (buyerRow.rows[0].email) {
    notify({
      tenantId: tid, channel: 'email', to: buyerRow.rows[0].email,
      template: 'bundle_checkout',
      variables: { bundle: full.name, courses: full.courses.length, order: orders[0] ? orders[0].order_id : null },
    });
  }
  console.log(`🛒 [growth] bundle #${full.id} checkout: buyer ${buyer.id}, ${enrollments.length} enrollments`);
  return { bundle: full, enrollments, orders, affiliate };
}

module.exports = {
  listAffiliates,
  getAffiliate,
  getAffiliateByCode,
  getAffiliateByCodeAny,
  getAffiliateByUser,
  createAffiliate,
  updateAffiliate,
  deleteAffiliate,
  affiliateStats,
  recordClick,
  recordConversion,
  listClicks,
  listConversions,
  setConversionStatus,
  listPayouts,
  payoutRun,
  markPayoutPaid,
  listBundles,
  getBundle,
  getBundleWithCourses,
  createBundle,
  updateBundle,
  deleteBundle,
  checkoutBundle,
};
