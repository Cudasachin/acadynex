'use strict';

/**
 * crmService — CRM CORE data layer (058). Leads, activities, score rules,
 * chatbot sessions, click attribution. demo_requests flows are never touched.
 *
 * Cron (follow-up nudges) — add ONE line wherever the box runs node-cron or
 * system cron; the function is exported for both:
 *   node -e "require('./src/services/crmService').runFollowupNudges().then(r=>console.log(JSON.stringify(r)))"
 * Recommended schedule: every 30 min (`*\/30 * * * *`), UTC.
 *
 * Env: none required. Notifications reuse the existing notifications table.
 */

const pool = require('../config/database');
const rules = require('./features/crmRules');

let auditLog = async () => null;
try { ({ auditLog } = require('./auditLog')); } catch { /* best-effort */ }

let notifyFn = null;
try { ({ notify: notifyFn } = require('./notificationService')); } catch { /* direct INSERT fallback */ }

const tid = (v) => Number(v) || 1;
const clean = (v, max = 500) => {
  if (v === undefined || v === null) return null;
  const s = String(v).trim();
  return s ? s.slice(0, max) : null;
};

async function audit(fields) {
  try { await auditLog(fields); } catch (err) {
    console.warn('⚠️ [crm] audit failed:', err.message);
  }
}

// ── leads CRUD ───────────────────────────────────────────────────────────────

async function createLead(tenantId, body, actorId = null, db = pool) {
  const r = await db.query(
    `INSERT INTO leads (tenant_id, name, phone, email, source, gclid, fbclid, utm, stage, counsellor_id, next_followup_at, meta)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb, 'new', $9, $10, $11::jsonb)
     RETURNING *`,
    [
      tid(tenantId),
      clean(body.name, 200), clean(body.phone, 40), clean(body.email, 320),
      rules.normalizeLeadSource(body.source),
      clean(body.gclid, 200), clean(body.fbclid, 200),
      body.utm ? JSON.stringify(body.utm).slice(0, 5000) : null,
      body.counsellor_id ? Number(body.counsellor_id) : null,
      body.next_followup_at || null,
      body.meta ? JSON.stringify(body.meta).slice(0, 5000) : null,
    ]
  );
  const lead = r.rows[0];
  await logActivity(lead.id, { actorId, kind: 'created', note: `source=${lead.source}` }, db);
  console.log(`📥 [crm] lead #${lead.id} created (tenant ${lead.tenant_id}, source ${lead.source})`);
  return lead;
}

async function listLeads(tenantId, filters = {}, db = pool) {
  const params = [tid(tenantId)];
  let where = 'l.tenant_id = $1';
  if (filters.stage && rules.isValidStage(filters.stage)) {
    params.push(String(filters.stage).toLowerCase());
    where += ` AND l.stage = $${params.length}`;
  }
  if (filters.counsellor_id) {
    params.push(Number(filters.counsellor_id));
    where += ` AND l.counsellor_id = $${params.length}`;
  }
  if (filters.source) {
    params.push(rules.normalizeLeadSource(filters.source));
    where += ` AND l.source = $${params.length}`;
  }
  if (String(filters.due || '').toLowerCase() === 'true') {
    where += ` AND l.next_followup_at IS NOT NULL AND l.next_followup_at <= NOW()
               AND l.stage NOT IN ('enrolled','lost')`;
  }
  if (filters.q) {
    params.push(`%${String(filters.q).slice(0, 80)}%`);
    where += ` AND (l.name ILIKE $${params.length} OR l.email ILIKE $${params.length} OR l.phone ILIKE $${params.length})`;
  }
  const r = await db.query(
    `SELECT l.*, u.name AS counsellor_name FROM leads l
     LEFT JOIN users u ON u.id = l.counsellor_id
     WHERE ${where} ORDER BY l.id DESC LIMIT 200`,
    params
  );
  return r.rows;
}

async function getLead(tenantId, id, db = pool) {
  const r = await db.query('SELECT * FROM leads WHERE id = $1 AND tenant_id = $2', [id, tid(tenantId)]);
  return r.rows[0] || null;
}

async function updateLead(tenantId, id, body, actorId = null, db = pool) {
  const lead = await getLead(tenantId, id, db);
  if (!lead) return null;
  const r = await db.query(
    `UPDATE leads SET name = $1, phone = $2, email = $3, source = $4,
        next_followup_at = $5, meta = COALESCE($6::jsonb, meta)
     WHERE id = $7 AND tenant_id = $8 RETURNING *`,
    [
      body.name !== undefined ? clean(body.name, 200) : lead.name,
      body.phone !== undefined ? clean(body.phone, 40) : lead.phone,
      body.email !== undefined ? clean(body.email, 320) : lead.email,
      body.source !== undefined ? rules.normalizeLeadSource(body.source) : lead.source,
      body.next_followup_at !== undefined ? body.next_followup_at || null : lead.next_followup_at,
      body.meta ? JSON.stringify(body.meta).slice(0, 5000) : null,
      id, tid(tenantId),
    ]
  );
  await logActivity(id, { actorId, kind: 'updated', note: null }, db);
  return r.rows[0];
}

async function deleteLead(tenantId, id, actorId = null, db = pool) {
  const r = await db.query('DELETE FROM leads WHERE id = $1 AND tenant_id = $2 RETURNING id', [id, tid(tenantId)]);
  if (!r.rows.length) return false;
  await audit({ tenantId: tid(tenantId), actorId, action: 'crm.lead.delete', entity: 'lead', entityId: Number(id) });
  console.log(`🗑️ [crm] lead #${id} deleted by ${actorId}`);
  return true;
}

// ── stage machine ────────────────────────────────────────────────────────────

async function setStage(tenantId, id, to, actorId = null, db = pool) {
  const lead = await getLead(tenantId, id, db);
  if (!lead) return { ok: false, status: 404, error: 'Lead not found' };
  const target = String(to || '').toLowerCase();
  if (!rules.isValidStage(target)) return { ok: false, status: 400, error: `Unknown stage: ${to}` };
  if (!rules.canTransitionStage(lead.stage, target)) {
    return { ok: false, status: 400, error: `Cannot move lead from ${lead.stage} to ${target}` };
  }
  const r = await db.query(
    'UPDATE leads SET stage = $1 WHERE id = $2 AND tenant_id = $3 RETURNING *',
    [target, id, tid(tenantId)]
  );
  await logActivity(id, { actorId, kind: 'stage', note: `${lead.stage} → ${target}` }, db);
  await audit({ tenantId: tid(tenantId), actorId, action: 'crm.lead.stage', entity: 'lead', entityId: Number(id), meta: { from: lead.stage, to: target } });
  console.log(`🔀 [crm] lead #${id} stage ${lead.stage} → ${target}`);
  return { ok: true, lead: r.rows[0] };
}

// ── activities (per-lead timeline) ───────────────────────────────────────────

async function logActivity(leadId, { actorId = null, kind, note = null } = {}, db = pool) {
  try {
    const r = await db.query(
      'INSERT INTO lead_activities (lead_id, actor_id, kind, note) VALUES ($1, $2, $3, $4) RETURNING *',
      [leadId, actorId, String(kind || 'note').slice(0, 60), note ? String(note).slice(0, 5000) : null]
    );
    return r.rows[0];
  } catch (err) {
    console.error('❌ [crm] activity write failed:', err.message);
    return null;
  }
}

async function listActivities(tenantId, leadId, db = pool) {
  const lead = await getLead(tenantId, leadId, db);
  if (!lead) return null;
  const r = await db.query(
    `SELECT a.*, u.name AS actor_name FROM lead_activities a
     LEFT JOIN users u ON u.id = a.actor_id
     WHERE a.lead_id = $1 ORDER BY a.at DESC, a.id DESC LIMIT 300`,
    [leadId]
  );
  return r.rows;
}

// ── scoring ──────────────────────────────────────────────────────────────────

async function getScoreRules(tenantId, db = pool) {
  const r = await db.query(
    'SELECT event, points FROM lead_score_rules WHERE tenant_id = $1 ORDER BY event',
    [tid(tenantId)]
  );
  return r.rows;
}

async function applyScoreEvent(tenantId, leadId, event, actorId = null, db = pool) {
  const lead = await getLead(tenantId, leadId, db);
  if (!lead) return { ok: false, status: 404, error: 'Lead not found' };
  const name = String(event || '').trim().slice(0, 80);
  if (!name) return { ok: false, status: 400, error: 'event is required' };
  const r = await db.query(
    'SELECT points FROM lead_score_rules WHERE tenant_id = $1 AND event = $2',
    [tid(tenantId), name]
  );
  const pts = r.rows.length ? Number(r.rows[0].points) : 0;
  const u = await db.query(
    'UPDATE leads SET score = GREATEST(0, score + $1) WHERE id = $2 AND tenant_id = $3 RETURNING *',
    [pts, leadId, tid(tenantId)]
  );
  await logActivity(leadId, { actorId, kind: 'score', note: `${name} ${pts >= 0 ? '+' : ''}${pts}` }, db);
  console.log(`⭐ [crm] lead #${leadId} event ${name} (${pts >= 0 ? '+' : ''}${pts}) → score ${u.rows[0].score}`);
  return { ok: true, lead: u.rows[0], points: pts };
}

// ── counsellor assignment ────────────────────────────────────────────────────

async function assertStaffOfTenant(tenantId, userId, db = pool) {
  const r = await db.query(
    `SELECT id FROM users WHERE id = $1 AND tenant_id = $2
     AND role IN ('admin','sub_admin','teacher','channel_partner')
     AND COALESCE(is_active, true) = true`,
    [Number(userId), tid(tenantId)]
  );
  return r.rows.length > 0;
}

async function assignCounsellor(tenantId, leadId, counsellorId, actorId = null, db = pool) {
  const lead = await getLead(tenantId, leadId, db);
  if (!lead) return { ok: false, status: 404, error: 'Lead not found' };
  if (!(await assertStaffOfTenant(tenantId, counsellorId, db))) {
    return { ok: false, status: 400, error: 'That person is not an active staff member of this institute.' };
  }
  const r = await db.query(
    'UPDATE leads SET counsellor_id = $1 WHERE id = $2 AND tenant_id = $3 RETURNING *',
    [Number(counsellorId), leadId, tid(tenantId)]
  );
  await logActivity(leadId, { actorId, kind: 'assigned', note: `counsellor=${counsellorId}` }, db);
  await audit({ tenantId: tid(tenantId), actorId, action: 'crm.lead.assign', entity: 'lead', entityId: Number(leadId), meta: { counsellor_id: Number(counsellorId) } });
  console.log(`👤 [crm] lead #${leadId} assigned to counsellor ${counsellorId}`);
  return { ok: true, lead: r.rows[0] };
}

/** Round-robin auto-assign from candidate staff ids; caller persists nextIndex. */
async function autoAssignCounsellor(tenantId, leadId, candidateIds, lastIndex = -1, actorId = null, db = pool) {
  const pick = rules.pickCounsellor(candidateIds, lastIndex);
  if (!pick) return { ok: false, status: 400, error: 'No counsellor candidates provided' };
  const out = await assignCounsellor(tenantId, leadId, pick.id, actorId, db);
  if (!out.ok) return out;
  return { ...out, nextIndex: pick.nextIndex };
}

// ── follow-ups ───────────────────────────────────────────────────────────────

async function dueFollowups(db = pool, tenantId = null) {
  const params = [];
  let where = `l.next_followup_at IS NOT NULL AND l.next_followup_at <= NOW()
               AND l.stage NOT IN ('enrolled','lost')
               AND NOT EXISTS (
                 SELECT 1 FROM lead_activities la
                  WHERE la.lead_id = l.id
                    AND la.kind = 'nudge'
                    AND la.created_at > NOW() - INTERVAL '12 hours'
               )`;
  if (tenantId !== null && tenantId !== undefined) {
    params.push(tid(tenantId));
    where += ` AND l.tenant_id = $${params.length}`;
  }
  const r = await db.query(
    `SELECT l.*, u.name AS counsellor_name FROM leads l
     LEFT JOIN users u ON u.id = l.counsellor_id
     WHERE ${where} ORDER BY l.next_followup_at ASC LIMIT 500`,
    params
  );
  return r.rows;
}

async function nudgeOne(db, lead) {
  if (!lead.counsellor_id) return 'skipped_no_owner';
  const title = 'Follow-up due';
  const message = `Lead ${lead.name || `#${lead.id}`} (${lead.phone || lead.email || 'no contact'}) is due for follow-up.`;
  if (notifyFn) {
    try {
      await notifyFn({ userId: lead.counsellor_id, title, message, type: 'crm_followup', referenceId: lead.id, referenceType: 'lead', tenantId: lead.tenant_id });
      return 'notified';
    } catch (err) {
      console.warn('⚠️ [crm] notify failed, falling back to direct insert:', err.message);
    }
  }
  await db.query(
    `INSERT INTO notifications (user_id, title, message, type, reference_id, reference_type, tenant_id)
     VALUES ($1, $2, $3, 'crm_followup', $4, 'lead', $5)`,
    [lead.counsellor_id, title, message, lead.id, lead.tenant_id]
  );
  return 'notified';
}

/** Nudge every owner with an overdue follow-up. Safe to run on a cron. */
async function runFollowupNudges(db = pool) {
  const due = await dueFollowups(db);
  const counts = { due: due.length, notified: 0, skipped_no_owner: 0, failed: 0 };
  for (const lead of due) {
    try {
      const outcome = await nudgeOne(db, lead);
      counts[outcome] = (counts[outcome] || 0) + 1;
      if (outcome === 'notified') {
        await logActivity(lead.id, { actorId: null, kind: 'nudge', note: `follow-up nudge → counsellor ${lead.counsellor_id}` }, db);
      }
    } catch (err) {
      counts.failed += 1;
      console.error(`❌ [crm] nudge failed for lead #${lead.id}:`, err.message);
    }
  }
  console.log(`🔔 [crm] follow-up nudges: ${counts.notified}/${counts.due} sent, ${counts.skipped_no_owner} ownerless, ${counts.failed} failed`);
  return counts;
}

// ── chatbot ──────────────────────────────────────────────────────────────────

async function chatMessage(db = pool, { tenantId, sessionId = null, leadId = null, channel = 'web', message, publicOnly = false }) {
  const text = String(message || '').trim();
  if (!text) return { ok: false, status: 400, error: 'message is required' };
  let session = null;
  if (sessionId) {
    // An anonymous public caller may only continue a lead-less web-public chat.
    // Without this scope any visitor could pass a staff CRM session id, advance
    // it, and even score/qualify its linked lead (session IDOR).
    const r = publicOnly
      ? await db.query(
          'SELECT * FROM chatbot_sessions WHERE id = $1 AND tenant_id = $2 AND channel = $3 AND lead_id IS NULL',
          [sessionId, tid(tenantId), 'web-public']
        )
      : await db.query(
          'SELECT * FROM chatbot_sessions WHERE id = $1 AND tenant_id = $2',
          [sessionId, tid(tenantId)]
        );
    session = r.rows[0] || null;
  }
  if (!session) {
    const r = await db.query(
      `INSERT INTO chatbot_sessions (tenant_id, lead_id, channel, state, qualified)
       VALUES ($1, $2, $3, $4::jsonb, false) RETURNING *`,
      [tid(tenantId), leadId ? Number(leadId) : null, clean(channel, 40) || 'web', JSON.stringify({ step: 'ask_name' })]
    );
    session = r.rows[0];
  }
  const turn = rules.chatNextStep(session.state || {}, text);
  await db.query(
    'UPDATE chatbot_sessions SET state = $1::jsonb, qualified = $2 WHERE id = $3',
    [JSON.stringify(turn.state), turn.qualified, session.id]
  );
  // A qualified chat upgrades the linked lead: score event + timeline row.
  if (turn.qualified && session.lead_id && !session.qualified) {
    await applyScoreEvent(tenantId, session.lead_id, 'chatbot_qualified', null, db);
    await logActivity(session.lead_id, { actorId: null, kind: 'chat', note: `chatbot qualified (session ${session.id})` }, db);
  }
  if (turn.escalated && session.lead_id) {
    await logActivity(session.lead_id, { actorId: null, kind: 'chat', note: `chatbot escalated to human (session ${session.id})` }, db);
  }
  console.log(`💬 [crm] chat session #${session.id} step=${turn.state.step} qualified=${turn.qualified} escalated=${turn.escalated}`);
  return { ok: true, session_id: session.id, ...turn };
}

// ── click attribution + offline-conversion export ────────────────────────────

async function captureClick(tenantId, leadId, { gclid = null, fbclid = null, utm = null } = {}, db = pool) {
  const lead = await getLead(tenantId, leadId, db);
  if (!lead) return { ok: false, status: 404, error: 'Lead not found' };
  const r = await db.query(
    `UPDATE leads SET gclid = COALESCE($1, gclid), fbclid = COALESCE($2, fbclid),
        utm = COALESCE($3::jsonb, utm)
     WHERE id = $4 AND tenant_id = $5 RETURNING *`,
    [
      gclid ? clean(gclid, 200) : null,
      fbclid ? clean(fbclid, 200) : null,
      utm ? JSON.stringify(utm).slice(0, 5000) : null,
      leadId, tid(tenantId),
    ]
  );
  await logActivity(leadId, { actorId: null, kind: 'click', note: `gclid=${gclid ? 'set' : '-'} fbclid=${fbclid ? 'set' : '-'}` }, db);
  return { ok: true, lead: r.rows[0] };
}

/** Enrolled leads with a gclid → Google Ads offline-conversion CSV rows. */
async function exportConversionsCsv(tenantId, db = pool) {
  const r = await db.query(
    `SELECT gclid, created_at FROM leads
     WHERE tenant_id = $1 AND stage = 'enrolled' AND gclid IS NOT NULL
     ORDER BY id DESC LIMIT 5000`,
    [tid(tenantId)]
  );
  const rows = r.rows.map((l) => ({
    gclid: l.gclid,
    conversion_name: 'Enrolled',
    conversion_time: new Date(l.created_at).toISOString().replace('T', ' ').slice(0, 19) + ' +0000',
    conversion_value: 1,
    conversion_currency: 'INR',
  }));
  return rules.toConversionCsv(rows);
}

module.exports = {
  createLead,
  listLeads,
  getLead,
  updateLead,
  deleteLead,
  setStage,
  logActivity,
  listActivities,
  getScoreRules,
  applyScoreEvent,
  assignCounsellor,
  autoAssignCounsellor,
  dueFollowups,
  runFollowupNudges,
  chatMessage,
  captureClick,
  exportConversionsCsv,
};
