const crypto = require('crypto');
const pool = require('../config/database');
const bcrypt = require('bcryptjs');
const { notify } = require('../services/notificationService');
const { tenantIdOf } = require('../middleware/scope');
const { setPreference } = require('../email/preferences');

// Convert naive IST datetime string to UTC for DB storage
// Frontend datetime-local inputs send "2026-05-10T10:00" (no timezone = IST)
function toUTCFromIST(dateStr) {
  if (!dateStr) return dateStr;
  const s = String(dateStr).trim();
  if (s.endsWith('Z') || s.includes('+') || (s.includes('-') && s.lastIndexOf('-') > 7)) {
    return new Date(s).toISOString();
  }
  // Explicitly append IST offset +05:30 so parsing does not depend on server local timezone
  const istStr = s.includes('T') ? (s.length === 16 ? `${s}:00+05:30` : `${s}+05:30`) : `${s}T00:00:00+05:30`;
  const d = new Date(istStr);
  if (isNaN(d.getTime())) return new Date(s).toISOString();
  return d.toISOString();
}

// ─── Lead source & attribution ────────────────────────────────────────────────
// The closed list from migration 025's CHECK constraint. A lead's source is an
// operator-facing facet that gets grouped and reported on, so it must be one of
// a fixed set of values — a free-text column collects "Website", "website",
// "Web" and "SEO" as four channels and the funnel report becomes worthless.
const LEAD_SOURCES = [
  'website', 'walk_in', 'phone', 'referral', 'whatsapp', 'social',
  'partner', 'campaign', 'other',
];

/** Coerce an arbitrary submitted source into the allowed set. */
function normalizeSource(value) {
  const v = String(value ?? '').trim().toLowerCase().replace(/[\s-]+/g, '_');
  if (!v) return 'website';
  if (LEAD_SOURCES.includes(v)) return v;
  // A handful of aliases that show up in the wild.
  const aliases = {
    web: 'website', online: 'website', site: 'website', form: 'website',
    walkin: 'walk_in', front_desk: 'walk_in', counter: 'walk_in',
    tel: 'phone', call: 'phone', telephone: 'phone',
    friend: 'referral', word_of_mouth: 'referral',
    wa: 'whatsapp', whatsapp_ads: 'whatsapp',
    facebook: 'social', instagram: 'social', linkedin: 'social', twitter: 'social', x: 'social',
    channel_partner: 'partner', franchise: 'partner', franchisee: 'partner',
    ad: 'campaign', ads: 'campaign', paid: 'campaign', offline: 'campaign', event: 'campaign',
  };
  if (aliases[v]) return aliases[v];
  return 'other';
}

/** Trim a free-text attribution field to a sane length, or null it. */
function cleanText(value, max) {
  if (value === undefined || value === null) return null;
  const s = String(value).trim();
  if (!s) return null;
  return s.slice(0, max);
}

/**
 * Append one row to a lead's timeline.
 *
 * Every meaningful state change writes here, so the history of a lead is
 * reconstructable. This never throws into the caller: a failed timeline write
 * must not roll back the action it was describing.
 */
async function recordEvent(demoRequestId, tenantId, eventType, opts = {}) {
  try {
    await pool.query(
      `INSERT INTO demo_request_events
         (demo_request_id, tenant_id, event_type, actor_id, from_status, to_status, detail)
       VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb)`,
      [
        demoRequestId,
        Number(tenantId) || 1,
        eventType,
        opts.actorId ?? null,
        opts.fromStatus ?? null,
        opts.toStatus ?? null,
        JSON.stringify(opts.detail || {}),
      ]
    );
  } catch (err) {
    console.error('[DEMO EVENT] timeline write failed:', err.message);
  }
}

/**
 * Resolve the tenant a PUBLIC lead belongs to.
 *
 * The public form is unauthenticated, so there is no principal to read
 * `tenant_id` from — and the INSERT used to omit the column entirely, so the
 * database default (1) applied and EVERY public lead from EVERY institute
 * landed in tenant 1. On a multi-tenant box that is both a data-integrity
 * bug and a cross-tenant leak of one institute's leads into another's CRM.
 *
 * Three sources, in order of authority:
 *   1. The batch the lead asked about. The batch is a real row with a real
 *      tenant, so this is authoritative and cannot be spoofed.
 *   2. The tenant slug the site was served from. A slug is PUBLIC (it is the
 *      subdomain), so accepting one is not a privilege escalation — the worst
 *      a stranger can do is file a lead against an institute they chose.
 *   3. The deployment default (tenant 1).
 */
async function resolvePublicTenant({ batchTenantId = null, tenantSlug = null }) {
  if (Number(batchTenantId)) return Number(batchTenantId);
  const slug = cleanText(tenantSlug, 80);
  if (slug) {
    try {
      const res = await pool.query(
        `SELECT id FROM tenants
          WHERE slug = $1 AND status IN ('trial', 'active')
          LIMIT 1`,
        [slug]
      );
      if (res.rows.length) return Number(res.rows[0].id);
    } catch (err) {
      console.error('[DEMO TENANT] slug lookup failed:', err.message);
    }
  }
  return 1;
}

// Create demo request (public endpoint)
exports.createDemoRequest = async (req, res) => {
  try {
    const {
      fullName,
      email,
      phone,
      language,
      language_manual,
      batch_id,        // optional — when provided, language is derived from the batch
      current_level,
      preferred_timing,
      message,
      source,          // coarse channel: website | walk_in | phone | referral | …
      utm_source,
      utm_medium,
      utm_campaign,
      utm_term,
      utm_content,
      referrer,
      landing_page,
      tenant_slug,     // the public site the lead came from
    } = req.body;

    // Validate required fields
    if (!fullName || !email || !phone) {
      return res.status(400).json({ error: 'Missing required fields: fullName, email, phone' });
    }

    const leadSource = normalizeSource(source);

    // Twelve concurrent live trials cost more in media seats than break-even
    // revenue (V4 §9.2: ₹60–96k/mo at zero income), so the number of demos
    // actually in play is capped at signup rather than being a policy nobody
    // enforces. Leads are NOT capped — refusing a lead costs the funnel, refusing
    // a room costs a weekend.
    const trialCap = Math.max(0, parseInt(process.env.MAX_CONCURRENT_DEMO_SESSIONS, 10) || 4);
    if (trialCap > 0) {
      const inPlay = await pool.query(
        `SELECT COUNT(*)::int AS n
           FROM demo_requests dr
           LEFT JOIN users u ON u.id = dr.demo_user_id
          WHERE dr.status IN ('approved', 'scheduled')
            AND dr.deleted_at IS NULL
            -- A demo account whose 48h window has lapsed is not holding a room.
            AND (u.id IS NULL OR u.is_demo = false
                 OR u.demo_expires_at IS NULL OR u.demo_expires_at > NOW())`
      );
      if ((inPlay.rows[0]?.n || 0) >= trialCap) {
        console.warn(`[DEMO CAP] refusing new demo slot — ${inPlay.rows[0].n} live trial(s) at cap ${trialCap}`);
        return res.status(503).json({
          error: 'All live trial seats are booked right now. We will hold your request and offer you the next slot, and can send you a recorded walkthrough of your subject today.',
          code: 'TRIAL_CAPACITY_FULL',
        });
      }
    }

    // ── Source of truth for language ─────────────────────────────────────────
    // If batch_id is provided, fetch language from the batch (not from the request body).
    // This prevents any mismatch between what the UI shows and what gets stored.
    let finalLanguage = language_manual || language;
    let resolvedBatchId = batch_id ? parseInt(batch_id, 10) : null;
    let batchTenantId = null;

    if (resolvedBatchId) {
      const batchRes = await pool.query(
        `SELECT b.id, c.language, c.level, b.tenant_id
         FROM batches b
         JOIN courses c ON b.course_id = c.id
         WHERE b.id = $1`,
        [resolvedBatchId]
      );
      if (batchRes.rows.length === 0) {
        return res.status(400).json({ error: 'Batch not found' });
      }
      // Override whatever the frontend sent — batch is the source of truth
      finalLanguage = batchRes.rows[0].language;
      batchTenantId = batchRes.rows[0].tenant_id;
    }

    finalLanguage = finalLanguage ? finalLanguage.trim().replace(/^[a-z]/, c => c.toUpperCase()) : null;

    if (!finalLanguage) {
      return res.status(400).json({ error: 'Please specify a course' });
    }

    // Staff entering a walk-in lead from the admin console are authenticated;
    // the public form is not. Trusting the public resolver for staff put every
    // manual lead on tenant 1, where the institute that entered it could never
    // see it.
    const staffTenant = req.user && ['admin', 'sub_admin'].includes(req.user.role)
      ? tenantIdOf(req.user)
      : null;
    const tenantId = staffTenant || await resolvePublicTenant({ batchTenantId, tenantSlug: tenant_slug });

    // Check if email already has a pending or approved demo request FOR THE SAME COURSE
    // Allow re-submission for a different course.
    //
    // The predicate is now tenant-scoped and skips soft-deleted rows. It used
    // to match ANY tenant and ANY deleted row, so a lead of institute A could
    // be refused because institute B had the same email and course — and a
    // rejected-and-deleted lead could never re-apply for the same course.
    // The course comparison is case-insensitive for the same reason: "Data
    // Science", "data science" and "Data science " were three different
    // courses to a case-sensitive comparison and all three slipped through.
    const existingRequest = await pool.query(
      `SELECT id FROM demo_requests
        WHERE tenant_id = $1
          AND deleted_at IS NULL
          AND lower(email) = lower($2)
          AND lower(language) = lower($3)
          AND status IN ('pending', 'approved', 'scheduled')
        LIMIT 1`,
      [tenantId, email, finalLanguage]
    );

    if (existingRequest.rows.length > 0) {
      return res.status(400).json({
        error: `You already have a pending or active demo request for ${finalLanguage}. You can request a demo for a different course.`
      });
    }

    const attribution = {
      source: leadSource,
      utm_source: cleanText(utm_source, 100),
      utm_medium: cleanText(utm_medium, 100),
      utm_campaign: cleanText(utm_campaign, 100),
      utm_term: cleanText(utm_term, 100),
      utm_content: cleanText(utm_content, 100),
      // The Referer header is the fallback when the page did not forward one.
      referrer: cleanText(referrer, 500) || cleanText(req.headers.referer || req.headers.referrer, 500),
      landing_page: cleanText(landing_page, 500),
    };

    const result = await pool.query(
      `INSERT INTO demo_requests
        (full_name, email, phone, language, language_manual, batch_id,
         current_level, preferred_timing, message, status, tenant_id,
         source, utm_source, utm_medium, utm_campaign, utm_term, utm_content,
         referrer, landing_page)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11,
               $12, $13, $14, $15, $16, $17, $18, $19)
       RETURNING *`,
      [
        fullName, email, phone, finalLanguage, language_manual || null,
        resolvedBatchId, current_level || null, preferred_timing || null,
        message, 'pending', tenantId,
        attribution.source, attribution.utm_source, attribution.utm_medium,
        attribution.utm_campaign, attribution.utm_term, attribution.utm_content,
        attribution.referrer, attribution.landing_page,
      ]
    );

    await recordEvent(result.rows[0].id, tenantId, 'created', {
      detail: { source: attribution.source, batch_id: resolvedBatchId },
    });

    res.status(201).json({
      message: 'Demo request submitted successfully! We will contact you soon.',
      request: result.rows[0]
    });
  } catch (error) {
    console.error('Create demo request error:', error);
    res.status(500).json({ error: 'Server error' });
  }
};

// Get all demo requests (Admin only)
exports.getAllDemoRequests = async (req, res) => {
  try {
    const { status, source } = req.query;
    const isChannelPartner = req.user.role === 'channel_partner';

    // The column list is explicit, not `dr.*`, for one reason:
    // `demo_requests.demo_password` holds the PLAINTEXT trial password (the
    // demo user is created with a known password so the prospect can be given
    // it). `dr.*` shipped that plaintext credential to every caller of this
    // list endpoint — i.e. into the browser, into a CSV export, and into any
    // proxy log — for every lead in the institute. The password is only ever
    // needed on the approve response and in the activation email, so it is
    // listed here explicitly and omitted from the list.
    let query = `
      SELECT dr.id, dr.full_name, dr.email, dr.phone, dr.course_id, dr.batch_id,
             dr.language, dr.language_manual, dr.language_id, dr.level_id,
             dr.batch_level, dr.current_level, dr.preferred_timing, dr.message,
             dr.status, dr.demo_user_id, dr.demo_batch_id, dr.teacher_id,
             dr.scheduled_at, dr.rescheduled_from, dr.reschedule_count,
             dr.notes, dr.feedback_rating, dr.feedback_ready_to_join,
             dr.feedback_need_different_teacher, dr.feedback_notes,
             dr.feedback_submitted_at, dr.converted_to_user, dr.converted_at,
             dr.demo_taken_date, dr.created_at, dr.updated_at, dr.processed_at,
             dr.processed_by, dr.branch_id, dr.tenant_id,
             dr.feedback_request_sent_at,
             dr.source, dr.utm_source, dr.utm_medium, dr.utm_campaign,
             dr.utm_term, dr.utm_content, dr.referrer, dr.landing_page,
             dr.assigned_to, dr.follow_up_at, dr.contacted_at,
             c.title as course_title,
             u.name as processed_by_name,
             du.email as demo_user_email,
             du.is_demo as is_demo_user,
             du.demo_expires_at,
             t.name as teacher_name,
             db.name as demo_batch_name,
             ao.name as assigned_to_name,
             l.name as operational_language_name,
             cl.level as operational_level_name
      FROM demo_requests dr
      LEFT JOIN courses c ON dr.course_id = c.id
      LEFT JOIN users u ON dr.processed_by = u.id
      LEFT JOIN users du ON dr.demo_user_id = du.id
      LEFT JOIN users t ON dr.teacher_id = t.id
      LEFT JOIN users ao ON dr.assigned_to = ao.id
      LEFT JOIN batches db ON dr.demo_batch_id = db.id
      LEFT JOIN languages l ON dr.language_id = l.id
      LEFT JOIN course_levels cl ON dr.level_id = cl.id
      WHERE dr.deleted_at IS NULL
    `;

    const params = [];

    // Pushed first so every later condition still numbers itself correctly off
    // `params.length`. Without it a director sees the whole platform's leads.
    params.push(tenantIdOf(req.user));
    query += ` AND dr.tenant_id = $${params.length}`;

    const branchIdNum = Number(req.query.branch_id);
    if (Number.isFinite(branchIdNum) && branchIdNum > 0) {
      params.push(branchIdNum);
      query += ` AND dr.branch_id = $${params.length}`;
    }

    // Channel partners only see demo requests for batches assigned to them
    if (isChannelPartner) {
      params.push(req.user.id);
      query += ` AND EXISTS (
        SELECT 1 FROM channel_partner_batches cpb
        WHERE cpb.batch_id = dr.demo_batch_id AND cpb.partner_id = $${params.length}
      )`;
    }

    if (status) {
      params.push(status);
      query += ` AND dr.status = $${params.length}`;
    }

    // Attribution facet. Same closed value set as the column's CHECK.
    if (source) {
      params.push(normalizeSource(source));
      query += ` AND dr.source = $${params.length}`;
    }

    query += ' ORDER BY dr.created_at DESC';

    const result = await pool.query(query, params);

    res.json({ requests: result.rows });
  } catch (error) {
    console.error('Get demo requests error:', error);
    res.status(500).json({ error: 'Server error' });
  }
};

/**
 * Funnel analytics: where the leads came from and how far they got.
 *
 * Before this, the CRM could say how many leads existed and nothing about
 * which channel produced them or where they stalled. `source` (migration 025)
 * is the raw material; this is the report.
 *
 * Stage order follows the real lifecycle:
 *   created → approved → scheduled → demo_taken → converted
 */
exports.getFunnelAnalytics = async (req, res) => {
  try {
    const tenantId = tenantIdOf(req.user);
    const days = Math.min(Math.max(parseInt(req.query.days, 10) || 30, 1), 365);

    const [bySource, byStage, totals] = await Promise.all([
      pool.query(
        `SELECT dr.source,
                COUNT(*)::int AS leads,
                COUNT(*) FILTER (WHERE dr.converted_to_user)::int AS converted,
                COUNT(*) FILTER (WHERE dr.status = 'pending')::int AS pending,
                COUNT(*) FILTER (WHERE dr.status IN ('approved','scheduled'))::int AS in_trial,
                COUNT(*) FILTER (WHERE dr.status = 'demo_taken')::int AS demo_taken,
                COUNT(*) FILTER (WHERE dr.status = 'rejected')::int AS rejected,
                AVG(EXTRACT(EPOCH FROM (COALESCE(dr.converted_at, dr.processed_at, NOW()) - dr.created_at)) / 3600.0)
                  FILTER (WHERE dr.converted_at IS NOT NULL) AS avg_hours_to_convert
           FROM demo_requests dr
          WHERE dr.tenant_id = $1
            AND dr.deleted_at IS NULL
            AND dr.created_at >= NOW() - ($2 || ' days')::interval
          GROUP BY dr.source
          ORDER BY leads DESC`,
        [tenantId, String(days)]
      ),
      pool.query(
        `SELECT dr.status,
                COUNT(*)::int AS leads,
                MIN(dr.created_at) AS first_lead_at,
                MAX(dr.created_at) AS last_lead_at
           FROM demo_requests dr
          WHERE dr.tenant_id = $1
            AND dr.deleted_at IS NULL
            AND dr.created_at >= NOW() - ($2 || ' days')::interval
          GROUP BY dr.status`,
        [tenantId, String(days)]
      ),
      pool.query(
        `SELECT COUNT(*)::int AS leads,
                COUNT(*) FILTER (WHERE dr.converted_to_user)::int AS converted,
                COUNT(*) FILTER (WHERE dr.converted_to_user AND dr.source <> 'website')::int AS converted_non_website,
                COUNT(*) FILTER (WHERE dr.status = 'pending' AND dr.created_at < NOW() - interval '24 hours')::int AS stale_pending,
                COUNT(*) FILTER (WHERE dr.assigned_to IS NOT NULL)::int AS assigned,
                COUNT(*) FILTER (WHERE dr.follow_up_at IS NOT NULL AND dr.follow_up_at < NOW())::int AS overdue_follow_ups,
                COALESCE(AVG(dr.feedback_rating) FILTER (WHERE dr.feedback_rating IS NOT NULL), 0) AS avg_feedback_rating,
                COUNT(*) FILTER (WHERE dr.feedback_rating IS NOT NULL)::int AS feedback_responses
           FROM demo_requests dr
          WHERE dr.tenant_id = $1
            AND dr.deleted_at IS NULL
            AND dr.created_at >= NOW() - ($2 || ' days')::interval`,
        [tenantId, String(days)]
      ),
    ]);

    const stageMap = new Map(byStage.rows.map(r => [r.status, r.leads]));
    const stage = (key) => stageMap.get(key) || 0;
    const leads = totals.rows[0].leads || 0;

    // Conversion rates are computed against the number of leads that REACHED
    // the stage, not against the total — otherwise a funnel where 900 leads
    // never got approved would show a 100% approval rate for the 20 that did.
    const approved = stage('approved') + stage('scheduled') + stage('demo_taken');
    const scheduled = stage('scheduled') + stage('demo_taken');
    const taken = stage('demo_taken');
    const converted = totals.rows[0].converted || 0;

    res.json({
      window_days: days,
      totals: {
        leads,
        converted,
        conversion_rate_percent: leads ? Number(((converted / leads) * 100).toFixed(1)) : 0,
        pending: stage('pending'),
        rejected: stage('rejected'),
        stale_pending: totals.rows[0].stale_pending || 0,
        assigned: totals.rows[0].assigned || 0,
        overdue_follow_ups: totals.rows[0].overdue_follow_ups || 0,
        avg_feedback_rating: Number(Number(totals.rows[0].avg_feedback_rating || 0).toFixed(2)),
        feedback_responses: totals.rows[0].feedback_responses || 0,
        converted_non_website: totals.rows[0].converted_non_website || 0,
      },
      stages: [
        { key: 'created', label: 'Enquiries', count: leads },
        { key: 'approved', label: 'Approved', count: approved,
          rate_percent: leads ? Number(((approved / leads) * 100).toFixed(1)) : 0 },
        { key: 'scheduled', label: 'Scheduled', count: scheduled,
          rate_percent: approved ? Number(((scheduled / approved) * 100).toFixed(1)) : 0 },
        { key: 'demo_taken', label: 'Conducted', count: taken,
          rate_percent: scheduled ? Number(((taken / scheduled) * 100).toFixed(1)) : 0 },
        { key: 'converted', label: 'Enrolled', count: converted,
          rate_percent: taken ? Number(((converted / taken) * 100).toFixed(1)) : 0 },
      ],
      by_source: bySource.rows.map(r => ({
        source: r.source,
        leads: r.leads,
        converted: r.converted,
        conversion_rate_percent: r.leads ? Number(((r.converted / r.leads) * 100).toFixed(1)) : 0,
        pending: r.pending,
        in_trial: r.in_trial,
        demo_taken: r.demo_taken,
        rejected: r.rejected,
        avg_hours_to_convert: r.avg_hours_to_convert
          ? Number(Number(r.avg_hours_to_convert).toFixed(1))
          : null,
      })),
    });
  } catch (error) {
    console.error('Funnel analytics error:', error);
    res.status(500).json({ error: 'Server error' });
  }
};

/**
 * The timeline for one lead.
 *
 * This is the history the CRM did not have: the `notes` column is only the
 * CURRENT note, and every earlier one was overwritten.
 */
exports.getLeadTimeline = async (req, res) => {
  try {
    const { id } = req.params;
    const tenantId = tenantIdOf(req.user);

    const lead = await pool.query(
      `SELECT id FROM demo_requests WHERE id = $1 AND tenant_id = $2 AND deleted_at IS NULL`,
      [id, tenantId]
    );
    if (lead.rows.length === 0) {
      return res.status(404).json({ error: 'Demo request not found' });
    }

    // A channel partner may read the timeline of a lead ONLY if it belongs to a
    // batch assigned to them — the same rule the list route applies. Without
    // it, a partner could walk the id space of their own institute and read
    // the sales history of every lead in it.
    if (req.user.role === 'channel_partner') {
      const own = await pool.query(
        `SELECT 1 FROM channel_partner_batches cpb
          WHERE cpb.batch_id = (
            SELECT demo_batch_id FROM demo_requests WHERE id = $1
          ) AND cpb.partner_id = $2
          LIMIT 1`,
        [id, req.user.id]
      );
      if (own.rows.length === 0) {
        return res.status(404).json({ error: 'Demo request not found' });
      }
    }

    const events = await pool.query(
      `SELECT e.id, e.event_type, e.from_status, e.to_status, e.detail,
              e.created_at, u.name AS actor_name
         FROM demo_request_events e
         LEFT JOIN users u ON u.id = e.actor_id
        WHERE e.demo_request_id = $1 AND e.tenant_id = $2
        ORDER BY e.created_at DESC, e.id DESC
        LIMIT 300`,
      [id, tenantId]
    );

    res.json({ events: events.rows });
  } catch (error) {
    console.error('Lead timeline error:', error);
    res.status(500).json({ error: 'Server error' });
  }
};

/**
 * Assign a lead to an owner and/or set the next action date.
 *
 * `teacher_id` is who taught the demo class, not who owns the sale. This is
 * the ownership field, and it is what makes "who is chasing which lead"
 * answerable.
 */
exports.assignLead = async (req, res) => {
  try {
    const { id } = req.params;
    const { assigned_to, follow_up_at, contacted } = req.body;
    const tenantId = tenantIdOf(req.user);

    // Validate the owner is a real staff member of THIS tenant. A raw id from
    // the body would let a lead be assigned to a user in another institute.
    let ownerId = null;
    if (assigned_to !== undefined && assigned_to !== null && assigned_to !== '') {
      const owner = await pool.query(
        `SELECT id FROM users
          WHERE id = $1 AND tenant_id = $2
            AND role IN ('admin', 'sub_admin', 'teacher', 'channel_partner')
            AND COALESCE(is_active, true) = true`,
        [parseInt(assigned_to, 10), tenantId]
      );
      if (owner.rows.length === 0) {
        return res.status(400).json({ error: 'That person is not an active staff member of this institute.' });
      }
      ownerId = owner.rows[0].id;
    }

    const followUp = follow_up_at ? toUTCFromIST(follow_up_at) : null;
    const markContacted = contacted === true;

    const result = await pool.query(
      `UPDATE demo_requests
          SET assigned_to = COALESCE($1, assigned_to),
              follow_up_at = COALESCE($2, follow_up_at),
              contacted_at = CASE WHEN $3 THEN NOW() ELSE contacted_at END
        WHERE id = $4 AND tenant_id = $5 AND deleted_at IS NULL
        RETURNING *`,
      [ownerId, followUp, markContacted, id, tenantId]
    );

    if (result.rows.length === 0) {
      return res.status(404).json({ error: 'Demo request not found' });
    }

    if (ownerId) {
      await recordEvent(id, tenantId, 'assigned', {
        actorId: req.user.id,
        detail: { assigned_to: ownerId },
      });
    }
    if (markContacted) {
      await recordEvent(id, tenantId, 'contacted', { actorId: req.user.id });
    }
    if (followUp) {
      await recordEvent(id, tenantId, 'note', {
        actorId: req.user.id,
        detail: { follow_up_at: followUp },
      });
    }

    res.json({ message: 'Lead updated', request: result.rows[0] });
  } catch (error) {
    console.error('Assign lead error:', error);
    res.status(500).json({ error: 'Server error' });
  }
};

// Get scheduled demos (Admin only)
exports.getScheduledDemos = async (req, res) => {
  try {
    const result = await pool.query(
      `SELECT dr.*, 
              t.name as teacher_name,
              db.name as demo_batch_name,
              c.title as course_title
       FROM demo_requests dr
       LEFT JOIN users t ON dr.teacher_id = t.id
       LEFT JOIN batches db ON dr.demo_batch_id = db.id
       LEFT JOIN courses c ON dr.course_id = c.id
       WHERE dr.scheduled_at IS NOT NULL 
         AND dr.scheduled_at > NOW()
         AND dr.status = 'approved'
         AND dr.deleted_at IS NULL
         AND dr.tenant_id = $1
       ORDER BY dr.scheduled_at ASC`,
      [tenantIdOf(req.user)]
    );
    
    // The trial password is a credential, not list metadata. It was shipped to
    // every admin list caller (and any CSV/print built from it).
    const scheduledDemos = result.rows.map(({ demo_password, ...row }) => row);
    res.json({ scheduledDemos });
  } catch (error) {
    console.error('Get scheduled demos error:', error);
    res.status(500).json({ error: 'Server error' });
  }
};

// Delete demo request (soft delete)
exports.deleteDemoRequest = async (req, res) => {
  try {
    const { id } = req.params;
    
    const result = await pool.query(
      `UPDATE demo_requests 
       SET deleted_at = CURRENT_TIMESTAMP, 
           status = CASE WHEN status = 'pending' THEN 'cancelled' ELSE status END
       WHERE id = $1 AND tenant_id = $2 AND deleted_at IS NULL
       RETURNING *`,
      [id, tenantIdOf(req.user)]
    );
    
    if (result.rows.length === 0) {
      return res.status(404).json({ error: 'Demo request not found or already deleted' });
    }
    if (result.rows[0]) delete result.rows[0].demo_password;

    await recordEvent(id, tenantIdOf(req.user), 'deleted', {
      actorId: req.user.id,
      toStatus: result.rows[0].status,
      detail: { previous_status: result.rows[0].status },
    });

    res.json({ message: 'Demo request deleted successfully', request: result.rows[0] });
  } catch (error) {
    console.error('Delete demo request error:', error);
    res.status(500).json({ error: 'Server error' });
  }
};

// Reschedule demo
exports.rescheduleDemo = async (req, res) => {
  try {
    const { id } = req.params;
    const { scheduled_at, teacher_id, notes } = req.body;
    
    if (!scheduled_at) {
      return res.status(400).json({ error: 'scheduled_at is required' });
    }

    // Convert IST naive string to UTC before validation and storage
    const scheduledUTC = toUTCFromIST(scheduled_at);

    // Reject past scheduling — allow up to 6 hours in the past for demos to account for recovery/same-day fixes
    const scheduledDate = new Date(scheduledUTC);
    const sixHoursAgo = new Date(Date.now() - 6 * 60 * 60 * 1000);
    if (scheduledDate < sixHoursAgo) {
      return res.status(400).json({ error: 'Demo cannot be scheduled more than 6 hours in the past. Please select a valid date and time.' });
    }
    
    // Get current request
    const currentRequest = await pool.query(
      'SELECT * FROM demo_requests WHERE id = $1 AND tenant_id = $2',
      [id, tenantIdOf(req.user)]
    );
    
    if (currentRequest.rows.length === 0) {
      return res.status(404).json({ error: 'Demo request not found' });
    }
    
    const current = currentRequest.rows[0];
    
    // Update with new schedule (store UTC). Tenant-scoped in the UPDATE as
    // well as in the route middleware — a write without its own predicate is
    // one refactor away from a cross-tenant mutation.
    const result = await pool.query(
      `UPDATE demo_requests
       SET scheduled_at = $1,
           teacher_id = COALESCE($2, teacher_id),
           rescheduled_from = CASE WHEN rescheduled_from IS NULL THEN id ELSE rescheduled_from END,
           reschedule_count = reschedule_count + 1,
           notes = COALESCE($3, notes)
       WHERE id = $4 AND tenant_id = $5
       RETURNING *`,
      [scheduledUTC, teacher_id, notes, id, tenantIdOf(req.user)]
    );

    await recordEvent(id, tenantIdOf(req.user), 'rescheduled', {
      actorId: req.user.id,
      detail: {
        from: current.scheduled_at,
        to: scheduledUTC,
        teacher_id: teacher_id || null,
      },
    });
    
    // Notify teacher if assigned
    if (teacher_id) {
      await pool.query(
        `INSERT INTO notifications (user_id, title, message, type, reference_id, reference_type, tenant_id)
         VALUES ($1, $2, $3, $4, $5, $6, $7)`,
        [
          teacher_id,
          'Demo Rescheduled',
          `Demo for ${current.full_name} has been rescheduled to ${new Date(scheduledUTC).toLocaleString('en-IN', { timeZone: 'Asia/Kolkata' })} IST`,
          'demo_rescheduled',
          id,
          'demo_request',
          tenantIdOf(req.user),
        ]
      );
    }
    
    res.json({ 
      message: 'Demo rescheduled successfully', 
      request: result.rows[0],
      reschedule_count: result.rows[0].reschedule_count
    });
  } catch (error) {
    console.error('Reschedule demo error:', error);
    res.status(500).json({ error: 'Server error' });
  }
};

// Approve demo request and create demo account (Admin only)
// teacherId is now MANDATORY — admin must assign a teacher at approval time.
exports.approveDemoRequest = async (req, res) => {
  const client = await pool.connect();
  
  try {
    const { id } = req.params;
    const { 
      password, 
      createNewBatch, 
      batchName, 
      teacherId, 
      startDate, 
      maxStudents,
      languageId, // Admin selected language
      levelId     // Admin selected level
    } = req.body;
    let batchId = req.body.batchId;

    if (!teacherId) {
      return res.status(400).json({ error: 'Teacher assignment is required when approving a demo request' });
    }
    
    await client.query('BEGIN');
    
    // Get demo request
    const requestResult = await client.query(
      'SELECT * FROM demo_requests WHERE id = $1 AND tenant_id = $2',
      [id, tenantIdOf(req.user)]
    );
    
    if (requestResult.rows.length === 0) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: 'Demo request not found' });
    }
    
    const request = requestResult.rows[0];
    
    // Use admin-selected language/level if provided, else fallback to request's original values
    const finalLanguageId = languageId ? parseInt(languageId, 10) : request.language_id;
    const finalLevelId = levelId ? parseInt(levelId, 10) : request.level_id;

    if (request.status !== 'pending') {
      await client.query('ROLLBACK');
      return res.status(400).json({ error: 'Request already processed' });
    }
    
    // Check if user with email already exists (case-insensitive). Email is
    // globally unique, so adopting an account from another institute would
    // enrol one tenant's lead into another tenant's batch.
    const existingUser = await client.query(
      'SELECT id, tenant_id, is_demo FROM users WHERE LOWER(email) = LOWER($1)',
      [request.email]
    );
    if (existingUser.rows.length > 0 && Number(existingUser.rows[0].tenant_id) !== Number(request.tenant_id)) {
      await client.query('ROLLBACK');
      return res.status(409).json({
        error: 'This email belongs to an account in another institute.',
        code: 'EMAIL_OTHER_TENANT',
      });
    }
    
    let demoUser;
    let isNewUser = false;
    
    let batch;
    let courseId;
    let batchLevel;
    
    if (createNewBatch && batchName) {
      // Create a new demo batch
      // Find course by language_id and level_id (Operational Logic)
      let courseResult;
      if (finalLanguageId && finalLevelId) {
        courseResult = await client.query(
          `SELECT id, level FROM courses
           WHERE language_id = $1 AND level_id = $2 AND is_published = true
             AND tenant_id = $3
           ORDER BY created_at DESC LIMIT 1`,
          [finalLanguageId, finalLevelId, request.tenant_id]
        );
      } else {
        // Fallback to language string if IDs not available
        courseResult = await client.query(
          `SELECT id, level FROM courses
           WHERE language = $1 AND is_published = true AND tenant_id = $2
           ORDER BY created_at DESC LIMIT 1`,
          [request.language, request.tenant_id]
        );
      }
      
      if (courseResult.rows.length === 0) {
        // Create a temporary course for this demo if none exists
        // Get language name for title
        let languageName = request.language;
        if (finalLanguageId) {
          const lRes = await client.query(
            'SELECT name FROM languages WHERE id = $1 AND tenant_id = $2',
            [finalLanguageId, request.tenant_id]
          );
          if (lRes.rows[0]) languageName = lRes.rows[0].name;
        }

        const newCourse = await client.query(
          `INSERT INTO courses
          (title, description, instructor_id, level, duration, thumbnail, language, language_id, level_id, price, is_published, tenant_id)
          VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)
          RETURNING *`,
          [
            `${languageName} Demo Course`,
            `Demo course for ${languageName} language`,
            teacherId,
            'Beginner', // Default level string
            '2 weeks',
            '🇮🇳',
            languageName,
            finalLanguageId,
            finalLevelId,
            0,
            true,
            request.tenant_id,
          ]
        );
        courseId = newCourse.rows[0].id;
        batchLevel = newCourse.rows[0].level;
      } else {
        courseId = courseResult.rows[0].id;
        batchLevel = courseResult.rows[0].level;
      }
      
      // Enforce fixed 48-hour duration for demo batches from the start date
      const demoStartDate = startDate ? new Date(startDate) : new Date();
      const demoEndDate = new Date(demoStartDate.getTime() + 48 * 60 * 60 * 1000);

      // Create demo batch
      const batchResult = await client.query(
        `INSERT INTO batches
        (course_id, name, description, start_date, end_date, max_students, room_code, is_demo_batch, tenant_id)
        VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
        RETURNING *`,
        [
          courseId,
          batchName || `${request.language} Demo Batch`,
          `Demo batch for ${request.full_name}`,
          demoStartDate,
          demoEndDate,
          maxStudents || 10,
          `demo_${Date.now()}`,
          true,
          request.tenant_id,
        ]
      );
      
      batch = batchResult.rows[0];
      batchId = batch.id;
    } else {
      if (!batchId) {
        await client.query('ROLLBACK');
        return res.status(400).json({ error: 'Batch ID is required when not creating new batch' });
      }
      
      const batchResult = await client.query(
        `SELECT b.*, c.id as course_id, c.level, c.title as course_title
         FROM batches b
         JOIN courses c ON b.course_id = c.id
         WHERE b.id = $1 AND b.tenant_id = $2`,
        [batchId, request.tenant_id]
      );
      
      if (batchResult.rows.length === 0) {
        await client.query('ROLLBACK');
        return res.status(404).json({ error: 'Batch not found' });
      }
      
      batch = batchResult.rows[0];
      courseId = batch.course_id;
      batchLevel = batch.level;
    }

    // Always assign teacher to the batch (idempotent)
    await client.query(
      `INSERT INTO batch_teachers (batch_id, teacher_id, assigned_by, assigned_at)
       VALUES ($1, $2, $3, NOW())
       ON CONFLICT (batch_id, teacher_id) DO NOTHING`,
      [batchId, teacherId, req.user.id]
    );

    // Notify teacher about demo batch assignment
    await client.query(
      `INSERT INTO notifications (user_id, title, message, type, reference_id, reference_type, tenant_id)
       VALUES ($1, $2, $3, $4, $5, $6, $7)`,
      [
        teacherId,
        'Demo Student Assigned',
        `${request.full_name} has been assigned to you for a demo in batch "${batch.name}"`,
        'demo_batch_assigned',
        batchId,
        'batch',
        request.tenant_id,
      ]
    );
    
    // Create demo user account if it doesn't exist
    if (existingUser.rows.length > 0) {
      demoUser = existingUser.rows[0];
    } else {
      isNewUser = true;
      // A shared demo123 password is a published credential on every
      // deployment. Generate one per lead unless the admin set one.
      const plainPassword = password || (crypto.randomBytes(6).toString('base64url') + 'Aa1');
      const hashedPassword = await bcrypt.hash(plainPassword, 10);
      const expiresAt = new Date(Date.now() + 48 * 60 * 60 * 1000); // 48 hours from now

      const userResult = await client.query(
        `INSERT INTO users
        (name, email, password, role, is_demo, demo_expires_at, demo_batch_id, tenant_id)
        VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
        RETURNING id, name, email, role, is_demo, demo_expires_at`,
        [request.full_name, request.email.trim().toLowerCase(), hashedPassword, 'student', true, expiresAt, batchId, request.tenant_id]
      );
      
      demoUser = { ...userResult.rows[0], password: plainPassword };
    }
    
    // Enroll demo user in the batch
    await client.query(
      `INSERT INTO batch_students (batch_id, student_id, tenant_id, enrolled_by, status)
       VALUES ($1, $2, $3, $4, 'active')
       ON CONFLICT (batch_id, student_id) DO NOTHING`,
      [batchId, demoUser.id, request.tenant_id, req.user.id]
    );

    // Check if the batch is already scheduled (has a live class)
    // If so, we move the student directly to 'scheduled' status
    const liveClassCheck = await client.query(
      `SELECT scheduled_at FROM live_classes 
       WHERE batch_id = $1 AND status IN ('scheduled', 'live') 
       ORDER BY scheduled_at ASC LIMIT 1`,
      [batchId]
    );

    let targetStatus = 'approved';
    let scheduledAt = null;

    if (liveClassCheck.rows.length > 0) {
      targetStatus = 'scheduled';
      scheduledAt = liveClassCheck.rows[0].scheduled_at;
      console.log(`⏩ Skipping approval step for request ${id} as batch ${batchId} is already scheduled at ${scheduledAt}`);

      // Notify teacher about the skip to scheduled status
      await client.query(
        `INSERT INTO notifications (user_id, title, message, type, reference_id, reference_type, tenant_id)
         VALUES ($1, $2, $3, $4, $5, $6, $7)`,
        [
          teacherId,
          'Demo Auto-Scheduled',
          `Demo for ${request.full_name} has been auto-scheduled for the next live class in batch "${batch.name}"`,
          'demo_scheduled',
          id,
          'demo_request',
          request.tenant_id,
        ]
      );
    }
    
    // Update demo request — store teacher_id and demo_batch_id at approval time
    await client.query(
      `UPDATE demo_requests 
       SET status = $1, demo_user_id = $2, batch_id = $3, demo_batch_id = $3,
           course_id = $4, batch_level = $5, teacher_id = $6,
           language_id = $12, level_id = $13,
           scheduled_at = COALESCE($11, scheduled_at),
           demo_password = $14,
           processed_at = NOW(), processed_by = $7,
           converted_to_user = $8, converted_at = $9
       WHERE id = $10 AND tenant_id = $15`,
      [
        targetStatus,
        demoUser.id,
        batchId,
        courseId,
        batchLevel,
        teacherId,
        req.user.id,
        false,
        null,
        id,
        scheduledAt,
        finalLanguageId,
        finalLevelId,
        isNewUser ? demoUser.password : null,
        request.tenant_id,
      ]
    );
    
    await client.query('COMMIT');

    // ── Consent for the trial follow-up ─────────────────────────────────────
    // The post-demo feedback ask is category `engagement`, which is OFF until
    // the recipient actively switches it on. A demo lead never had a
    // communication_preferences row, so the mail was written to the outbox
    // with status='suppressed' — and the whole "Email 2" of the sales funnel
    // reached nobody, while the report counted it as sent.
    //
    // The fix is not to weaken the consent policy; it is to record the consent
    // that already exists. The prospect submitted a form asking for a trial
    // class and gave a contact address. That IS an explicit opt-in to being
    // contacted about THAT trial — a `signup_form` consent, which is exactly
    // what the CONSENT_SOURCES list means by it.
    //
    // It is scoped to the trial: the `engagement` category only covers trial
    // feedback and enrollment follow-up. Transactional and security mail is
    // unaffected either way, and the recipient can still switch it off.
    try {
      const consent = await setPreference(
        { userId: demoUser.id, channel: 'email', category: 'engagement', enabled: true, consentSource: 'signup_form' }
      );
      if (!consent.ok) {
        console.warn('[DEMO-CONSENT] Could not record trial follow-up consent for user', demoUser.id, consent.error);
      }
    } catch (consentErr) {
      console.error('[DEMO-CONSENT] Consent write failed:', consentErr.message);
    }

    // ── Lifecycle email #1 (sales manual §8.2): trial credentials by email ────
    // The pattern for everything else: one notify() call, outside the DB
    // transaction, that writes the in-app row, honours consent, records the row
    // in email_outbox and tries to deliver it now. It cannot fail this request —
    // if the relay is down the outbox row stays pending and the drain cron retries.
    let mailOutcome = null;
    try {
      let courseTitle = batch.course_title || null;
      if (!courseTitle && courseId) {
        courseTitle = (await pool.query('SELECT title FROM courses WHERE id = $1', [courseId]).catch(() => null))?.rows?.[0]?.title || null;
      }
      const outcome = await notify({
        userId: demoUser.id,
        email: {
          template: 'demo_activation',
          sendNow: true,
          source: 'demoRequestController.approveDemoRequest',
          // 011_tenancy made system_settings per-tenant: the recipient's tenant
          // decides which institute name/GSTIN the footer carries.
          tenantId: req.user.tenant_id || null,
          data: {
            name: demoUser.name,
            email: demoUser.email,
            // Only a freshly created demo account has a plaintext password to send;
            // a returning prospect keeps the password they already have.
            password: isNewUser ? demoUser.password : null,
            batchName: batch.name,
            courseTitle,
            level: batchLevel,
            scheduledAt,
            expiresAt: demoUser.demo_expires_at,
          },
        },
      });
      mailOutcome = outcome.email || null;
      if (!mailOutcome || !mailOutcome.ok) {
        console.warn(`[DEMO-MAIL] Activation mail not delivered for demo user ${demoUser.id}: ${JSON.stringify(mailOutcome)}`);
      }
    } catch (mailErr) {
      console.error('[DEMO-MAIL] Activation mail step failed (approval already committed):', mailErr.message);
    }

    await recordEvent(id, tenantIdOf(req.user), 'approved', {
      actorId: req.user.id,
      toStatus: request.status,
      detail: {
        batch_id: batchId,
        teacher_id: teacherId,
        scheduled_at: scheduledAt,
        demo_user_id: demoUser.id,
      },
    });

    res.json({
      message: 'Demo account created successfully',
      demoUser: {
        id: demoUser.id,
        email: demoUser.email,
        expiresAt: demoUser.demo_expires_at,
        password: isNewUser ? demoUser.password : null,
        batch: batch.name,
        course: courseId ? 'Demo Course' : batch.course_title,
        level: batchLevel,
        batchId: batchId,
        teacherId: teacherId,
      },
      batchCreated: !!createNewBatch,
      // Lets the approving admin see whether the credentials actually left the box.
      email: mailOutcome ? {
        status: mailOutcome.status,
        delivered: mailOutcome.delivery?.status === 'sent',
        reason: mailOutcome.delivery?.reason || mailOutcome.reason || null,
      } : null,
    });
  } catch (error) {
    await client.query('ROLLBACK');
    console.error('Approve demo request error:', error);
    res.status(500).json({ error: 'Server error: ' + error.message });
  } finally {
    client.release();
  }
};

// Reject demo request (Admin only)
// Performs a safe cascade cleanup:
//   1. Mark demo_request as rejected
//   2. Remove demo student from batch_students (status → 'dropped')
//   3. Deactivate demo user account (is_active = false, clear demo_batch_id)
//   4. Cancel any future scheduled/live classes for the demo batch
//   5. If demo batch now has 0 active students → deactivate the batch
//   6. Notify the assigned teacher
// Nothing is hard-deleted — all records are preserved for audit.
exports.rejectDemoRequest = async (req, res) => {
  const client = await pool.connect();
  try {
    const { id } = req.params;

    await client.query('BEGIN');

    // Fetch the demo request — must not already be rejected/cancelled
    const reqResult = await client.query(
      `SELECT * FROM demo_requests
       WHERE id = $1 AND tenant_id = $2 AND status NOT IN ('rejected', 'cancelled') AND deleted_at IS NULL`,
      [id, tenantIdOf(req.user)]
    );

    if (reqResult.rows.length === 0) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: 'Demo request not found or already processed' });
    }

    const demoReq = reqResult.rows[0];
    const demoBatchId  = demoReq.demo_batch_id;
    const demoUserId   = demoReq.demo_user_id;
    const teacherId    = demoReq.teacher_id;

    // ── 1. Mark demo request as rejected ────────────────────────────────────
    await client.query(
      `UPDATE demo_requests
       SET status = 'rejected', processed_at = NOW(), processed_by = $1
       WHERE id = $2 AND tenant_id = $3`,
      [req.user.id, id, tenantIdOf(req.user)]
    );

    // ── 2. Remove demo student from batch (soft — status = 'dropped') ───────
    if (demoUserId && demoBatchId) {
      await client.query(
        `UPDATE batch_students
         SET status = 'dropped', updated_at = NOW()
         WHERE student_id = $1 AND batch_id = $2 AND status = 'active'`,
        [demoUserId, demoBatchId]
      );
    }

    // ── 3. Deactivate demo user account ─────────────────────────────────────
    if (demoUserId) {
      await client.query(
        `UPDATE users
         SET is_active = false,
             demo_batch_id = NULL,
             updated_at = NOW()
         WHERE id = $1 AND is_demo = true`,
        [demoUserId]
      );
    }

    // ── 4. Cancel future scheduled/live classes for this demo batch ──────────
    if (demoBatchId) {
      await client.query(
        `UPDATE live_classes
         SET status = 'cancelled'
         WHERE batch_id = $1
           AND status IN ('scheduled', 'live')
           AND scheduled_at > NOW()`,
        [demoBatchId]
      );

      // ── 5. Deactivate demo batch if it now has no active students ──────────
      const activeStudentsRes = await client.query(
        `SELECT COUNT(*) as cnt
         FROM batch_students
         WHERE batch_id = $1 AND status = 'active'`,
        [demoBatchId]
      );

      if (parseInt(activeStudentsRes.rows[0].cnt) === 0) {
        await client.query(
          `UPDATE batches
           SET is_active = false, updated_at = NOW()
           WHERE id = $1 AND is_demo_batch = true`,
          [demoBatchId]
        );
      }
    }

    // ── 6. Notify assigned teacher ───────────────────────────────────────────
    if (teacherId) {
      await client.query(
        `INSERT INTO notifications (user_id, title, message, type, reference_id, reference_type, tenant_id)
         VALUES ($1, $2, $3, $4, $5, $6, $7)`,
        [
          teacherId,
          'Demo Request Rejected',
          `The demo request for ${demoReq.full_name} (${demoReq.language}) has been rejected. The demo batch has been deactivated.`,
          'demo_rejected',
          id,
          'demo_request',
          demoReq.tenant_id,
        ]
      );
    }

    await client.query('COMMIT');

    await recordEvent(id, tenantIdOf(req.user), 'rejected', {
      actorId: req.user.id,
      fromStatus: demoReq.status,
      toStatus: 'rejected',
      detail: {
        student_dropped: !!(demoUserId && demoBatchId),
        user_deactivated: !!demoUserId,
        batch_deactivated: !!demoBatchId,
      },
    });

    // Invalidate batch cache so teacher/admin dashboards reflect the change immediately
    const cache = require('../utils/cache');
    cache.invalidate('batches: ');

    res.json({
      message: 'Demo request rejected and cleanup completed',
      request: { ...demoReq, status: 'rejected' },
      cleanup: {
        student_dropped: !!(demoUserId && demoBatchId),
        user_deactivated: !!demoUserId,
        batch_deactivated: !!demoBatchId,
        teacher_notified: !!teacherId,
      },
    });
  } catch (error) {
    await client.query('ROLLBACK');
    console.error('Reject demo request error:', error);
    res.status(500).json({ error: 'Server error' });
  } finally {
    client.release();
  }
};

// Delete expired demo accounts (called periodically)
exports.cleanupExpiredDemoAccounts = async (req, res) => {
  try {
    const result = await pool.query(
      `DELETE FROM users 
       WHERE is_demo = true 
         AND demo_expires_at IS NOT NULL 
         AND demo_expires_at < NOW()
       RETURNING id, email`
    );
    
    console.log(`Deleted ${result.rows.length} expired demo accounts`);
    
    res.json({
      message: `Cleaned up ${result.rows.length} expired demo accounts`,
      deletedAccounts: result.rows
    });
  } catch (error) {
    console.error('Cleanup expired demo accounts error:', error);
    res.status(500).json({ error: 'Server error' });
  }
};

// Get demo user dashboard data
exports.getDemoDashboard = async (req, res) => {
  try {
    const userId = req.user.id;
    
    // Verify user is a demo user and still active
    const userResult = await pool.query(
      'SELECT * FROM users WHERE id = $1 AND is_demo = true AND is_active = true',
      [userId]
    );

    if (userResult.rows.length === 0) {
      return res.status(403).json({ error: 'Demo account is no longer active' });
    }
    
    const user = userResult.rows[0];
    
    // Check if demo_batch_id exists
    if (!user.demo_batch_id) {
      return res.json({
        user: {
          id: user.id,
          name: user.name,
          email: user.email,
          expiresAt: user.demo_expires_at,
          hoursRemaining: 0,
          minutesRemaining: 0
        },
        batch: null,
        liveClasses: [],
        message: 'Demo account - No batch assigned yet'
      });
    }
    
    // Get demo batch and course details
    const batchResult = await pool.query(
      `SELECT b.*, c.title as course_title, c.description, u.name as instructor_name
       FROM batches b
       JOIN courses c ON b.course_id = c.id
       LEFT JOIN batch_teachers bt ON b.id = bt.batch_id
       LEFT JOIN users u ON bt.teacher_id = u.id
       WHERE b.id = $1
       LIMIT 1`,
      [user.demo_batch_id]
    );
    
    // Get live classes for the demo batch
    const classesResult = await pool.query(
      `SELECT * FROM live_classes 
       WHERE batch_id = $1 
         AND status IN ('scheduled', 'live')
         AND (scheduled_at + (duration * INTERVAL '1 minute')) >= NOW() - INTERVAL '5 minutes'
       ORDER BY scheduled_at ASC
       LIMIT 10`,
      [user.demo_batch_id]
    );

    // Get announcements for the demo batch
    const announcementsResult = await pool.query(
      `SELECT ba.id, ba.title, ba.content, ba.created_at,
              COALESCE(ba.priority, false) as priority,
              b.name as batch_name,
              u.name as author_name, u.role as author_role
      FROM batch_announcements ba
      JOIN batches b ON ba.batch_id = b.id
      JOIN users u ON ba.created_by = u.id
      WHERE ba.batch_id = $1
        AND COALESCE(ba.is_deleted, false) = false
      ORDER BY ba.created_at DESC
      LIMIT 10`,
      [user.demo_batch_id]
    );

    // Get chat stats for the demo batch
    let chatStats = { totalMessages: 0, lastMessageAt: null };
    try {
      const chatStorage = require('../utils/chatStorage');
      chatStats = chatStorage.getStats(user.demo_batch_id);
    } catch (_) {}
    
    // Calculate time remaining
    const now = new Date();
    const expiresAt = new Date(user.demo_expires_at);
    const hoursRemaining = Math.max(0, Math.floor((expiresAt - now) / (1000 * 60 * 60)));
    const minutesRemaining = Math.max(0, Math.floor(((expiresAt - now) % (1000 * 60 * 60)) / (1000 * 60)));
    
    res.json({
      user: {
        id: user.id,
        name: user.name,
        email: user.email,
        expiresAt: user.demo_expires_at,
        hoursRemaining,
        minutesRemaining
      },
      batch: batchResult.rows[0] || null,
      liveClasses: classesResult.rows,
      announcements: announcementsResult.rows,
      chatStats,
      message: 'Demo account - Explore your course and join live classes'
    });
  } catch (error) {
    console.error('Get demo dashboard error:', error);
    res.status(500).json({ error: 'Server error' });
  }
};

// Get available teachers for demo batches
exports.getAvailableTeachers = async (req, res) => {
  try {
    const { language, level, language_id, level_id } = req.query;
    
    let query = `
      SELECT u.id, u.name, u.email, u.avatar, u.bio,
      COUNT(DISTINCT bt.batch_id) as batch_count,
      COUNT(DISTINCT CASE WHEN b.is_demo_batch = true THEN bt.batch_id END) as demo_batch_count
      FROM users u
      LEFT JOIN batch_teachers bt ON u.id = bt.teacher_id
      LEFT JOIN batches b ON bt.batch_id = b.id
      WHERE u.role = 'teacher' AND u.is_suspended = false
    `;
    
    const params = [];
    
    if (language_id) {
      // Use explicit language_id from teacher_languages table (Authoritative)
      query += ` AND EXISTS (
        SELECT 1 FROM teacher_languages tl
        WHERE tl.teacher_id = u.id 
          AND tl.language_id = $${params.length + 1}
      )`;
      params.push(language_id);
    } else if (language) {
      // Legacy / Fallback: Find teachers who teach courses in this language string
      query += ` AND EXISTS (
        SELECT 1 FROM batch_teachers bt2
        JOIN batches b2 ON bt2.batch_id = b2.id
        JOIN courses c2 ON b2.course_id = c2.id
        WHERE bt2.teacher_id = u.id AND LOWER(TRIM(c2.language)) = LOWER(TRIM($${params.length + 1}))
      )`;
      params.push(language);
    }
    
    if (!language_id && level) {
      // Legacy / Fallback: Find teachers who teach courses at this level string
      query += ` AND EXISTS (
        SELECT 1 FROM batch_teachers bt2
        JOIN batches b2 ON bt2.batch_id = b2.id
        JOIN courses c2 ON b2.course_id = c2.id
        WHERE bt2.teacher_id = u.id AND c2.level = $${params.length + 1}
      )`;
      params.push(level);
    }
    
    query += ' GROUP BY u.id, u.name, u.email, u.avatar, u.bio ORDER BY u.name';
    
    const result = await pool.query(query, params);
    
    res.json({ teachers: result.rows });
  } catch (error) {
    console.error('Get available teachers error:', error);
    res.status(500).json({ error: 'Server error' });
  }
};

// Get demo batches for teacher
exports.getTeacherDemoBatches = async (req, res) => {
  try {
    const result = await pool.query(
      `SELECT b.*, c.title as course_title, c.language, c.level,
      COUNT(DISTINCT bs.student_id) as student_count,
      COUNT(DISTINCT dr.id) as demo_request_count,
      json_agg(DISTINCT jsonb_build_object(
        'id', dr.id,
        'full_name', dr.full_name,
        'email', dr.email,
        'phone', dr.phone,
        'language', dr.language,
        'current_level', dr.current_level,
        'preferred_timing', dr.preferred_timing,
        'message', dr.message,
        'notes', dr.notes,
        'scheduled_at', dr.scheduled_at,
        'status', dr.status
      )) FILTER (WHERE dr.id IS NOT NULL) as demo_students
      FROM batches b
      JOIN courses c ON b.course_id = c.id
      JOIN batch_teachers bt ON b.id = bt.batch_id AND bt.teacher_id = $1
      LEFT JOIN batch_students bs ON b.id = bs.batch_id AND bs.status = 'active'
      LEFT JOIN demo_requests dr ON (
        -- Match by demo_batch_id (direct link)
        (b.id = dr.demo_batch_id AND dr.deleted_at IS NULL)
        OR
        -- Match by demo_user_id via batch_students (when demo_batch_id not set)
        (dr.demo_user_id IN (
          SELECT student_id FROM batch_students WHERE batch_id = b.id AND status = 'active'
        ) AND dr.deleted_at IS NULL)
      )
      WHERE b.is_demo_batch = true
        AND b.is_active = true
      GROUP BY b.id, c.title, c.language, c.level
      ORDER BY b.created_at DESC`,
      [req.user.id]
    );
    
    res.json({ demoBatches: result.rows });
  } catch (error) {
    console.error('Get teacher demo batches error:', error);
    res.status(500).json({ error: 'Server error' });
  }
};

// Schedule demo — flexible version that can override teacher/batch or create a new batch.
// Accepts:
//   scheduled_at  (required) — naive IST datetime string
//   notes         (optional)
//   teacher_id    (optional) — override the stored teacher
//   batch_id      (optional) — override the stored batch
//   create_new_batch (optional) — if true, create a new demo batch inline
//   batch_name    (optional) — name for the new batch (used when create_new_batch=true)
//   start_date    (optional) — start date for new batch
//   end_date      (optional) — end date for new batch
exports.scheduleDemoWithBatch = async (req, res) => {
  const client = await pool.connect();

  try {
    const { id } = req.params;
    const {
      scheduled_at,
      notes,
      teacher_id: overrideTeacherId,
      batch_id: overrideBatchId,
      create_new_batch,
      batch_name,
      start_date,
      languageId, // Admin selected language
      levelId,    // Admin selected level
      password    // Custom password from admin
    } = req.body;

    if (!scheduled_at) {
      return res.status(400).json({ error: 'scheduled_at is required' });
    }

    // Reject past scheduling — allow up to 1 minute in the past to account for latency
    const scheduledDate = new Date(scheduled_at);
    if (scheduledDate < new Date(Date.now() - 1 * 60 * 1000)) {
      return res.status(400).json({ error: 'Demo cannot be scheduled in the past. Please select a future date and time.' });
    }

    await client.query('BEGIN');

    // Get demo request — must be approved, scheduled, or demo_taken
    const requestResult = await client.query(
      'SELECT * FROM demo_requests WHERE id = $1 AND tenant_id = $5 AND status IN ($2, $3, $4)',
      [id, 'approved', 'scheduled', 'demo_taken', tenantIdOf(req.user)]
    );

    if (requestResult.rows.length === 0) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: 'Demo request not found or not in an approved/scheduled/demo_taken state' });
    }

    const request = requestResult.rows[0];

    // Use admin-selected language/level if provided, else fallback to request's original values
    const finalLanguageId = languageId ? parseInt(languageId, 10) : request.language_id;
    const finalLevelId = levelId ? parseInt(levelId, 10) : request.level_id;

    // Resolve teacher — use override if provided, else fall back to stored value
    let teacherId = overrideTeacherId ? parseInt(overrideTeacherId, 10) : request.teacher_id;
    if (!teacherId) {
      await client.query('ROLLBACK');
      return res.status(400).json({ error: 'A teacher is required. Please select a teacher.' });
    }

    // Resolve batch — create new, use override, or fall back to stored value
    let batchId = overrideBatchId ? parseInt(overrideBatchId, 10) : request.demo_batch_id;

    if (create_new_batch) {
      // Create a new demo batch inline
      let courseResult;
      if (finalLanguageId && finalLevelId) {
        courseResult = await client.query(
          `SELECT id FROM courses WHERE language_id = $1 AND level_id = $2 AND is_published = true
             AND tenant_id = $3 ORDER BY created_at DESC LIMIT 1`,
          [finalLanguageId, finalLevelId, request.tenant_id]
        );
      } else {
        courseResult = await client.query(
          `SELECT id FROM courses WHERE language = $1 AND is_published = true
             AND tenant_id = $2 ORDER BY created_at DESC LIMIT 1`,
          [request.language, request.tenant_id]
        );
      }

      let courseId;
      if (courseResult.rows.length > 0) {
        courseId = courseResult.rows[0].id;
      } else {
        // Get language name for title
        let languageName = request.language;
        if (finalLanguageId) {
          const lRes = await client.query(
            'SELECT name FROM languages WHERE id = $1 AND tenant_id = $2',
            [finalLanguageId, request.tenant_id]
          );
          if (lRes.rows[0]) languageName = lRes.rows[0].name;
        }

        const newCourse = await client.query(
          `INSERT INTO courses (title, language, language_id, level_id, level, price, is_published, tenant_id)
           VALUES ($1, $2, $3, $4, $5, 0, true, $6) RETURNING id`,
          [`${languageName} Demo Course`, languageName, finalLanguageId, finalLevelId, request.current_level || 'Beginner', request.tenant_id]
        );
        courseId = newCourse.rows[0].id;
      }

      const today = new Date();
      const autoName = batch_name || `Demo - ${request.language} - ${today.toLocaleDateString('en-IN', { day: '2-digit', month: 'short', year: 'numeric' })}`;

      // Enforce fixed 48-hour duration for demo batches from the start date
      const schedBatchStart = start_date ? new Date(start_date) : today;
      const schedBatchEnd = new Date(schedBatchStart.getTime() + 48 * 60 * 60 * 1000);

      const newBatch = await client.query(
        `INSERT INTO batches (course_id, name, description, start_date, end_date, max_students, room_code, is_demo_batch, tenant_id)
         VALUES ($1, $2, $3, $4, $5, 10, $6, true, $7) RETURNING id, name`,
        [
          courseId,
          autoName,
          `On-the-fly demo batch for ${request.full_name}`,
          schedBatchStart.toISOString().split('T')[0],
          schedBatchEnd.toISOString().split('T')[0],
          `DEMO-${Date.now()}-${Math.random().toString(36).substring(2, 8).toUpperCase()}`,
          request.tenant_id,
        ]
      );
      batchId = newBatch.rows[0].id;
      console.log(`✅ Created new demo batch "${newBatch.rows[0].name}" (id=${batchId}) for request ${id}`);
    } else if (overrideBatchId) {
      batchId = parseInt(overrideBatchId, 10);
    }

    if (!batchId) {
      await client.query('ROLLBACK');
      return res.status(400).json({ error: 'A batch is required. Please select or create a demo batch.' });
    }

    // Validate scheduled_at against batch's start and end dates. The batch is
    // also a tenant boundary here: overrideBatchId arrives from the body.
    const batchRes = await client.query(
      'SELECT start_date, end_date FROM batches WHERE id = $1 AND tenant_id = $2',
      [batchId, request.tenant_id]
    );
    if (batchRes.rows.length === 0) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: 'Batch not found.' });
    }

    const { end_date: bEndDate } = batchRes.rows[0];
    const scheduledUTC = toUTCFromIST(scheduled_at);
    const scheduledDateObj = new Date(scheduledUTC);

    if (bEndDate) {
      const bEndDateObj = new Date(bEndDate);
      bEndDateObj.setUTCHours(18, 29, 59, 999); // 23:59:59 IST
      if (scheduledDateObj > bEndDateObj) {
        await client.query('ROLLBACK');
        return res.status(400).json({ error: 'Cannot schedule meeting after the batch expires.' });
      }
    }

    // Ensure teacher is assigned to the batch (idempotent)
    await client.query(
      `INSERT INTO batch_teachers (batch_id, teacher_id, tenant_id, assigned_by)
       VALUES ($1, $2, $3, $4)
       ON CONFLICT (batch_id, teacher_id) DO NOTHING`,
      [batchId, teacherId, request.tenant_id, req.user.id]
    );

    // Update demo request — persist any teacher/batch changes + new schedule
    // scheduledUTC is already calculated above

    const updateResult = await client.query(
      `UPDATE demo_requests
       SET scheduled_at = $1,
           status = 'scheduled',
           teacher_id = $2,
           demo_batch_id = $3,
           batch_id = $3,
           language_id = $6,
           level_id = $7,
           demo_password = COALESCE($8, demo_password),
           reschedule_count = CASE WHEN status IN ('scheduled', 'demo_taken') THEN reschedule_count + 1 ELSE reschedule_count END,
           notes = COALESCE($4, notes)
       WHERE id = $5 AND tenant_id = $9
       RETURNING *`,
      [scheduledUTC, teacherId, batchId, notes || null, id, finalLanguageId, finalLevelId, password || null, request.tenant_id]
    );

    // If password provided, update the user account too
    if (password && request.demo_user_id) {
      const bcrypt = require('bcryptjs');
      const hashedPassword = await bcrypt.hash(password, 10);
      await client.query(
        'UPDATE users SET password = $1 WHERE id = $2 AND tenant_id = $3',
        [hashedPassword, request.demo_user_id, request.tenant_id]
      );
    }

    // Check if a meeting already exists for this batch around the same time
    const existingMeeting = await client.query(
      `SELECT id FROM live_classes 
       WHERE batch_id = $1 
         AND scheduled_at = $2 
         AND status IN ('scheduled', 'live')`,
      [batchId, scheduledUTC]
    );

    let liveClassId;
    if (existingMeeting.rows.length > 0) {
      liveClassId = existingMeeting.rows[0].id;
      console.log(`🔗 Reusing existing live class ${liveClassId} for student ${request.full_name}`);
    } else {
      // Create the live class — use UTC timestamp
      const classResult = await client.query(
        `INSERT INTO live_classes
           (batch_id, title, description, instructor_id, scheduled_at, duration, tenant_id)
         VALUES ($1, $2, $3, $4, $5, 60, $6)
         RETURNING id`,
        [
          batchId,
          `Demo Class — ${request.full_name}`,
          `Demo session for ${request.full_name} (${request.language}${request.current_level ? ' ' + request.current_level : ''})`,
          teacherId,
          scheduledUTC,
          request.tenant_id,
        ]
      );

      liveClassId = classResult.rows[0].id;
      // Pre-assign the plugNmeet room id. The room itself is created when the
      // teacher joins (joinClass -> provider.createRoom), which is also what
      // flips the class to live — so nothing is created here, the id is just
      // recorded so webhooks can resolve the class even if a room payload
      // arrives without metadata.
      const { toRoomId } = require('../services/plugnmeetAdapter');
      await client.query(
        `UPDATE live_classes
            SET external_room_id   = COALESCE(external_room_id, $1),
                meeting_provider   = 'plugnmeet'
          WHERE id = $2`,
        [toRoomId(liveClassId), liveClassId]
      );
    }

    // Ensure demo student is enrolled in the (possibly new) batch
    if (request.demo_user_id) {
      await client.query(
        `INSERT INTO batch_students (batch_id, student_id, tenant_id, enrolled_by, status)
         VALUES ($1, $2, $3, $4, 'active')
         ON CONFLICT (batch_id, student_id) DO NOTHING`,
        [batchId, request.demo_user_id, request.tenant_id, req.user.id]
      );
      await client.query(
        `UPDATE users SET demo_batch_id = $1 WHERE id = $2`,
        [batchId, request.demo_user_id]
      );
    }

    // NEW: Update ALL students in this batch who are 'approved' to 'scheduled'
    // This ensures Student B (who was already in the batch) also moves to 'scheduled' 
    // when Student A's meeting is created.
    await client.query(
      `UPDATE demo_requests
       SET status = 'scheduled',
           scheduled_at = $1,
           teacher_id = $2,
           demo_batch_id = $3,
           batch_id = $3
       WHERE demo_batch_id = $3
         AND tenant_id = $4
         AND status = 'approved'
         AND deleted_at IS NULL`,
      [scheduledUTC, teacherId, batchId, request.tenant_id]
    );

    // Notify teacher
    await client.query(
      `INSERT INTO notifications (user_id, title, message, type, reference_id, reference_type, tenant_id)
       VALUES ($1, $2, $3, $4, $5, $6, $7)`,
      [
        teacherId,
        'Demo Class Scheduled',
        `Demo class for ${request.full_name} is scheduled for ${new Date(scheduled_at).toLocaleString()}`,
        'demo_scheduled',
        id,
        'demo_request',
        request.tenant_id,
      ]
    );

    await client.query('COMMIT');

    res.json({
      message: 'Demo scheduled and live class created successfully',
      request: updateResult.rows[0],
      batch_id: batchId,
      live_class_id: liveClassId,
    });
  } catch (error) {
    await client.query('ROLLBACK');
    console.error('Schedule demo with batch error:', error);
    res.status(500).json({ error: 'Server error: ' + error.message });
  } finally {
    client.release();
  }
};

// ─── Mark Demo as Taken (Admin only) ─────────────────────────────────────────
exports.markDemoTaken = async (req, res) => {
  try {
    const { id } = req.params;
    // Tenant-scoped in the UPDATE as well as in the route middleware. The
    // middleware already rejects a foreign id, but a write that does not carry
    // its own predicate is one refactor away from a cross-tenant mutation.
    const result = await pool.query(
      `UPDATE demo_requests
       SET status = 'demo_taken',
           demo_taken_date = NOW(),
           processed_at = COALESCE(processed_at, NOW()),
           processed_by = COALESCE(processed_by, $2)
       WHERE id = $1 AND tenant_id = $3 AND deleted_at IS NULL
       RETURNING *`,
      [id, req.user.id, tenantIdOf(req.user)]
    );
    if (result.rows.length === 0) {
      return res.status(404).json({ error: 'Demo request not found' });
    }
    await recordEvent(id, tenantIdOf(req.user), 'attended', {
      actorId: req.user.id,
      toStatus: 'demo_taken',
    });
    res.json({ message: 'Demo marked as taken', request: result.rows[0] });
  } catch (error) {
    console.error('Mark demo taken error:', error);
    res.status(500).json({ error: 'Server error' });
  }
};
// ─── Update Notes (Admin only) ────────────────────────────────────────────────
exports.updateNotes = async (req, res) => {
  try {
    const { id } = req.params;
    const { notes } = req.body;
    const result = await pool.query(
      `UPDATE demo_requests SET notes = $1 WHERE id = $2 AND tenant_id = $3 AND deleted_at IS NULL RETURNING *`,
      [notes, id, tenantIdOf(req.user)]
    );
    if (result.rows.length === 0) {
      return res.status(404).json({ error: 'Demo request not found' });
    }
    // Notify assigned teacher about updated notes
    const req_data = result.rows[0];

    // The notes column is only the CURRENT note — every previous one was
    // overwritten and lost. The timeline keeps the history.
    await recordEvent(id, tenantIdOf(req.user), 'note', {
      actorId: req.user.id,
      detail: { notes: cleanText(notes, 2000) },
    });

    if (req_data.teacher_id) {
      await pool.query(
        `INSERT INTO notifications (user_id, title, message, type, reference_id, reference_type, tenant_id)
         VALUES ($1, $2, $3, $4, $5, $6, $7)`,
        [
          req_data.teacher_id,
          'Demo Notes Updated',
          `Internal notes for ${req_data.full_name}'s demo have been updated.`,
          'demo_notes_updated',
          id,
          'demo_request',
          tenantIdOf(req.user),
        ]
      );
    }
    res.json({ message: 'Notes updated', request: result.rows[0] });
  } catch (error) {
    console.error('Update notes error:', error);
    res.status(500).json({ error: 'Server error' });
  }
};

// ─── Cleanup rejected + demo_taken requests ───────────────────────────────────
exports.cleanupOldRequests = async (req, res) => {
  try {
    // Tenant-scoped. This used to run with NO predicate at all, so an admin of
    // one institute could soft-delete every other institute's rejected leads
    // — and the nightly cron in server.js did the same across all tenants.
    const result = await pool.query(
      `UPDATE demo_requests
       SET deleted_at = NOW()
       WHERE status IN ('rejected', 'demo_taken', 'cancelled')
         AND deleted_at IS NULL
         AND tenant_id = $1
         AND created_at < NOW() - INTERVAL '30 days'
       RETURNING id, status, full_name`,
      [tenantIdOf(req.user)]
    );
    res.json({
      message: `Cleaned up ${result.rows.length} old demo requests (rejected/demo_taken older than 30 days)`,
      cleaned: result.rows.length,
    });
  } catch (error) {
    console.error('Cleanup old requests error:', error);
    res.status(500).json({ error: 'Server error' });
  }
};

// ─── Convert demo user to real user (Add to User) ────────────────────────────
// Already exists as /admin/users/:id/convert-to-student — just mark converted_to_user
exports.markConvertedToUser = async (req, res) => {
  try {
    const { id } = req.params; // demo_request id
    const result = await pool.query(
      `UPDATE demo_requests
       SET converted_to_user = true, converted_at = NOW()
       WHERE id = $1 AND tenant_id = $2 AND deleted_at IS NULL
       RETURNING *`,
      [id, tenantIdOf(req.user)]
    );
    if (result.rows.length === 0) {
      return res.status(404).json({ error: 'Demo request not found' });
    }
    await recordEvent(id, tenantIdOf(req.user), 'converted', {
      actorId: req.user.id,
      detail: { converted_at: result.rows[0].converted_at },
    });
    res.json({ message: 'Marked as converted to user', request: result.rows[0] });
  } catch (error) {
    console.error('Mark converted error:', error);
    res.status(500).json({ error: 'Server error' });
  }
};

/**
 * The post-demo feedback ask, run by cron.
 *
 * A demo that just ended is the highest-signal moment in the whole funnel, and
 * the sales manual has always sold it. Timing: wait a couple of hours so the
 * family has actually discussed it, and ask once — a second mail is spam, not
 * persistence.
 */
exports.sendPendingFeedbackRequests = async ({ hoursAfterDemo = 2, limit = 100 } = {}) => {
  try {
    // The predicate used to be `status IN ('demo_taken', 'converted')`.
    //
    // 'converted' IS NOT A LEGAL status: the CHECK constraint on
    // demo_requests.status allows pending | approved | rejected | cancelled |
    // scheduled | demo_taken. No code has ever written status='converted' —
    // conversion is recorded on the `converted_to_user` flag. So half of that
    // IN-list could never match, and a lead that had ALREADY been converted
    // (the best possible candidate for a testimonial) was silently skipped.
    //
    // The UPDATE that stamps the column also wrote `updated_at`, a column no
    // migration had ever created — so it raised 42703, the catch swallowed it,
    // and the stamp was never written. The same lead was then re-selected on
    // every 30-minute tick and asked for feedback for ever.
    //
    // Both are fixed: migration 025 creates `updated_at`, and the predicate now
    // matches what the code actually writes.
    const due = await pool.query(
      `SELECT dr.id, dr.email, dr.full_name, dr.demo_user_id, dr.tenant_id,
              u.name AS teacher_name
         FROM demo_requests dr
         LEFT JOIN users u ON u.id = dr.teacher_id
        WHERE (dr.status = 'demo_taken' OR dr.converted_to_user = true)
          AND dr.feedback_request_sent_at IS NULL
          AND dr.deleted_at IS NULL
          AND dr.feedback_submitted_at IS NULL
          AND COALESCE(dr.processed_at, dr.scheduled_at, dr.created_at) < NOW() - ($1 || ' hours')::interval
        ORDER BY COALESCE(dr.processed_at, dr.scheduled_at, dr.created_at) ASC
        LIMIT $2`,
      [String(hoursAfterDemo), limit]
    );

    let sent = 0;
    let suppressed = 0;
    let failed = 0;
    for (const row of due.rows) {
      const to = row.demo_user_id ? null : row.email;
      const outcome = await notify({
        userId: row.demo_user_id || null,
        tenantId: row.tenant_id,
        title: 'How was your trial class?',
        message: 'Tell us how the demo went — two minutes, and it changes what we set up for you.',
        type: 'info',
        referenceId: row.id,
        referenceType: 'demo_request',
        email: {
          template: 'demo_feedback_request',
          to,
          data: {
            name: row.full_name,
            teacherName: row.teacher_name,
            feedbackPath: '/dashboard',
          },
        },
      });

      // "Asked" must mean "the mail actually went out", not "a row was
      // written". A suppressed mail (no consent, no address) used to be
      // counted as sent, which made the funnel report claim a working
      // follow-up while nothing was ever delivered.
      if (outcome?.email?.ok && !outcome.email.suppressed) sent++;
      else if (outcome?.email?.suppressed) suppressed++;
      else failed++;

      // Stamp even when the mail was suppressed or had no address: an unsent ask
      // retried daily becomes a nag, and the queue already holds the audit row.
      await pool.query(
        'UPDATE demo_requests SET feedback_request_sent_at = NOW(), updated_at = NOW() WHERE id = $1 AND tenant_id = $2',
        [row.id, row.tenant_id]
      );
    }

    return { asked: sent, candidates: due.rows.length, suppressed, failed };
  } catch (err) {
    console.error('[DEMO FEEDBACK ASK] failed:', err.message);
    return { asked: 0, candidates: 0, suppressed: 0, failed: 0, error: err.message };
  }
};

// Exposed for tests only — the house convention (see authController.js and
// assessmentController.js). The source normaliser is the one piece of this
// module whose behaviour is worth pinning directly: it decides whether a lead
// is filed under "website" or under "other", and a silent change there would
// quietly split a channel's numbers in two.
exports._internals = {
  normalizeSource,
  LEAD_SOURCES,
};
