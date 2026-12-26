/**
 * automatedTriggerCron.js — Automated Business Trigger Cron Workers
 *
 * Runs background schedules for:
 *   1. 15-Minute Live Class Absence Alerts
 *   2. 3-Day Upcoming Fee Installment Reminders
 *   3. Off-Peak Night Recording Optimization / S3 Archival Queue
 *   4. Nightly per-tenant usage metering (the numbers the plan caps are billed on)
 *
 * EVERY LOOP IS PER TENANT. Two institutes share one database and one volume, so
 * a single global policy is either wrong for one of them or unfair to both:
 *   * absence and fee workers filter their scan on `tenant_id` and check that
 *     tenant's own comms allowance before sending, so one institute's runaway
 *     reminder cannot spend another's WhatsApp credit;
 *   * the archival queue pages per tenant, so the chain tenant with the biggest
 *     backlog cannot starve the pilot tenant out of the nightly window;
 *   * recomputeTenantUsage() writes one tenant_usage row per tenant per day,
 *     which is what turns tenants.max_students / storage_gb / replay_retention_days
 *     from a price-book line into something billable.
 * The metering writes are best-effort: a failed usage number must never stop a
 * reminder that a parent is waiting for.
 */

'use strict';

const pool = require('../config/database');
const whatsappService = require('./whatsappService');
const s3StorageService = require('./s3StorageService');
const quotaService = require('./quotaService');
const { queueEmail } = require('./notificationService');

/** Integer-safe: Postgres BIGINT/NUMERIC arrive as strings. */
function toInt(value, fallback = 0) {
  const n = Number(value);
  return Number.isFinite(n) ? Math.trunc(n) : fallback;
}

/** Yesterday in the deployment's calendar — the day the nightly job closes. */
function previousDay(now = new Date()) {
  const d = new Date(now.getTime() - 24 * 3600 * 1000);
  return quotaService.dayString(d);
}

/**
 * Run one metric read without letting a missing table take the whole snapshot
 * down: 013_ai and 012_media_nodes may not be applied on every box, and an
 * absent ai_usage means "no AI metering here", not "write no usage row".
 */
async function safeMetric(fn) {
  try {
    return await fn();
  } catch (err) {
    console.warn(`[METERING] metric skipped: ${err.message.split('\n')[0]}`);
    return null;
  }
}

/**
 * 1. Absence Alert Worker
 * Runs every 5 minutes. Finds active classes that started 15-25 minutes ago,
 * identifies enrolled students who have not joined, and dispatches WhatsApp alerts to parents.
 */
async function checkAndDispatchAbsenceAlerts() {
  for (const tenantId of await quotaService.listActiveTenantIds()) {
    try {
      // Classes that started 15 to 25 minutes ago and are still running — live_classes.status is
      // CHECK-constrained to ('scheduled','live','completed','cancelled','error'), so 'live'.
      // Tenant-scoped: an alert run for institute A must not read institute B's
      // roster or spend institute B's message allowance.
      const classesRes = await pool.query(`
        SELECT lc.id, lc.title, lc.batch_id, lc.started_at, b.name AS batch_name
          FROM live_classes lc
          JOIN batches b ON lc.batch_id = b.id
         WHERE lc.status = 'live'
           AND lc.tenant_id = $1
           AND lc.started_at <= NOW() - INTERVAL '15 minutes'
           AND lc.started_at >= NOW() - INTERVAL '25 minutes'
      `, [tenantId]);

      if (classesRes.rows.length === 0) continue;

      // One cap check per tenant per run, not per message: the limit being sold
      // ("credits at cost") is a daily allowance, and a failure here must never
      // stop a class — so it is a check, not a gate, and quotaService fail-opens
      // this resource by design.
      const allowance = await quotaService.assertWithinQuota(tenantId, 'whatsapp_sent', 1);
      if (!allowance.ok) {
        console.warn(`[ABSENCE ALERT] tenant ${tenantId}: daily WhatsApp allowance spent (${allowance.used}/${allowance.limit}) — skipping this run`);
        continue;
      }

      for (const cls of classesRes.rows) {
        // Get all active students enrolled in this batch (prefer guardian phone)
        const studentsRes = await pool.query(`
          SELECT u.id, u.name,
                 COALESCE(NULLIF(BTRIM(u.guardian_phone), ''), u.phone) AS contact_phone
            FROM batch_students bs
            JOIN users u ON bs.student_id = u.id
           WHERE bs.batch_id = $1
             AND bs.status = 'active'
             AND COALESCE(NULLIF(BTRIM(u.guardian_phone), ''), u.phone) IS NOT NULL
        `, [cls.batch_id]);

        // Get students who have joined this class
        const joinedRes = await pool.query(`
          SELECT user_id FROM class_participants WHERE class_id = $1
        `, [cls.id]);
        const joinedUserIds = new Set(joinedRes.rows.map(r => r.user_id));

        for (const student of studentsRes.rows) {
          if (joinedUserIds.has(student.id)) continue;

          // Dedup reads idx_whatsapp_logs_dedupe (student_id, trigger_type, sent_at) —
          // equality columns first, range on sent_at last.
          const alreadySent = await pool.query(`
            SELECT 1 FROM whatsapp_logs
             WHERE student_id = $1
               AND trigger_type = 'absence_alert'
               AND sent_at >= $2
             LIMIT 1
          `, [student.id, cls.started_at]);

          if (alreadySent.rows.length === 0) {
            const classTime = new Date(cls.started_at).toLocaleTimeString('en-IN', {
              hour: '2-digit', minute: '2-digit', hour12: true
            });

            console.log(`[ABSENCE ALERT] Student "${student.name}" (ID ${student.id}) absent from class "${cls.title}". Sending WhatsApp alert...`);
            const sent = await whatsappService.triggerAbsenceAlert({
              tenantId,
              studentId: student.id,
              studentName: student.name,
              parentPhone: student.contact_phone,
              className: cls.title,
              batchName: cls.batch_name,
              time: classTime
            });
            // Only a real delivered message (never skipped or unconfigured mock)
            // counts against the tenant's daily WhatsApp allowance.
            if (sent && !sent.skipped && !sent.mock && sent.success !== false) {
              await quotaService.recordUsage(tenantId, { whatsapp_sent: 1 });
            }
          }
        }
      }
    } catch (err) {
      console.error(`[CRON ERROR] Absence alert worker failed for tenant ${tenantId}:`, err.message);
    }
  }
}

/**
 * 2. Fee Installment Due Worker
 * Runs daily. Identifies fee installments due in 3 days and sends WhatsApp reminders.
 */
async function checkAndDispatchFeeReminders() {
  for (const tenantId of await quotaService.listActiveTenantIds()) {
    try {
      // 1. Remind on upcoming installments (0-3 days before due) AND overdue
      //    installments on a 3-day dunning cadence. Prefer guardian_phone over u.phone.
      const dueInstallments = await pool.query(`
        SELECT fi.id, fi.amount, fi.due_date, fi.status, fi.installment_number,
               fi.reminder_sent_at, fi.email_reminder_sent_at, fi.last_overdue_reminder_at,
               u.id AS student_id, u.name AS student_name, u.email,
               COALESCE(NULLIF(BTRIM(u.guardian_phone), ''), u.phone) AS contact_phone,
               b.name as batch_name, bs.remaining_units
          FROM fee_installments fi
          JOIN users u ON fi.student_id = u.id
          JOIN batches b ON fi.batch_id = b.id
          LEFT JOIN batch_students bs ON bs.batch_id = fi.batch_id AND bs.student_id = fi.student_id
         WHERE fi.tenant_id = $1
           AND (
             (fi.status = 'pending'
              AND fi.due_date BETWEEN CURRENT_DATE AND CURRENT_DATE + 3
              AND (fi.reminder_sent_at IS NULL OR fi.email_reminder_sent_at IS NULL))
             OR
             (fi.status = 'overdue'
              AND (fi.last_overdue_reminder_at IS NULL OR fi.last_overdue_reminder_at <= NOW() - INTERVAL '3 days'))
           )
         ORDER BY fi.due_date ASC
      `, [tenantId]);

      const paymentUrl = `${process.env.FRONTEND_URL || 'https://acadynex.vita-m.com'}/dashboard/my-payments`;

      for (const item of dueInstallments.rows) {
        const isOverdue = item.status === 'overdue';
        const formattedDate = new Date(item.due_date).toLocaleDateString('en-IN', {
          day: 'numeric', month: 'short', year: 'numeric'
        });

        // Email is queued before the WhatsApp allowance is checked, because it
        // costs no per-message unit and is the channel the consent record lives
        // in. Suppression is handled inside queueEmail via the category policy.
        const shouldEmail = isOverdue ? true : !item.email_reminder_sent_at;
        if (shouldEmail && item.email) {
          // eslint-disable-next-line no-await-in-loop
          const queued = await queueEmail({
            template: 'overdue_installment_reminder',
            to: item.email,
            userId: item.student_id,
            tenantId,
            source: isOverdue ? 'overdue_dunning_cron' : 'fee_reminder_cron',
            data: {
              name: item.student_name,
              batchName: item.batch_name,
              installmentLabel: `Installment #${item.installment_number || item.id} (due ${formattedDate})`,
              dueDate: item.due_date,
              amountDue: item.amount,
              unitsRemaining: item.remaining_units,
              overdue: isOverdue,
              accessLocked: false,
              payPath: '/dashboard/my-payments',
            },
          });
          if (queued.ok && !isOverdue) {
            // eslint-disable-next-line no-await-in-loop
            await pool.query(
              'UPDATE fee_installments SET email_reminder_sent_at = NOW(), updated_at = NOW() WHERE id = $1',
              [item.id]
            );
          }
        }

        if (!item.contact_phone || (!isOverdue && item.reminder_sent_at)) continue;

        // Per-message headroom check: a tenant on a small comms allowance gets
        // their earliest-due reminders first instead of an unbounded blast that
        // bills them for messages they never agreed to buy.
        // eslint-disable-next-line no-await-in-loop
        const allowance = await quotaService.assertWithinQuota(tenantId, 'whatsapp_sent', 1);
        if (!allowance.ok) {
          console.warn(`[FEE REMINDER] tenant ${tenantId}: daily WhatsApp allowance spent (${allowance.used}/${allowance.limit}) — ${dueInstallments.rows.length} reminder(s) deferred to the next run`);
          break;
        }

        console.log(`[FEE REMINDER] Installment #${item.id} (${item.status}) of ₹${item.amount} due ${formattedDate} for student "${item.student_name}". Sending reminder...`);
        const sent = await whatsappService.triggerFeeReminder({
          tenantId,
          studentId: item.student_id,
          studentName: item.student_name,
          parentPhone: item.contact_phone,
          installmentAmount: item.amount,
          dueDate: formattedDate,
          paymentUrl
        });

        // Only mark delivered & consume quota on a real non-mock send so an
        // unconfigured WhatsApp tenant does not permanently suppress retries.
        if (sent && !sent.skipped && !sent.mock && sent.success !== false) {
          if (isOverdue) {
            await pool.query(
              'UPDATE fee_installments SET last_overdue_reminder_at = NOW(), updated_at = NOW() WHERE id = $1',
              [item.id]
            );
          } else {
            await pool.query(
              'UPDATE fee_installments SET reminder_sent_at = NOW(), updated_at = NOW() WHERE id = $1',
              [item.id]
            );
          }
          await quotaService.recordUsage(tenantId, { whatsapp_sent: 1 });
        } else if (isOverdue) {
          // Avoid re-emailing overdue reminders every run when WhatsApp is unconfigured
          await pool.query(
            'UPDATE fee_installments SET last_overdue_reminder_at = NOW(), updated_at = NOW() WHERE id = $1',
            [item.id]
          );
        }
      }

      // 2. Evaluate Grace Period Expiry & Lockout (Next Wave Feature)
      // Mark overdue installments where today > due_date + grace_period_days
      const overdueRes = await pool.query(`
        UPDATE fee_installments
           SET status = 'overdue', updated_at = NOW()
         WHERE status = 'pending'
           AND tenant_id = $1
           AND CURRENT_DATE > (due_date + grace_period_days * INTERVAL '1 day')
         RETURNING id, student_id, batch_id, amount, installment_number
      `, [tenantId]);

      if (overdueRes.rows.length > 0) {
        console.log(`[GRACE PERIOD LOCKOUT] tenant ${tenantId}: ${overdueRes.rows.length} installment(s) expired past grace period. Enforcing classroom locks...`);
        for (const item of overdueRes.rows) {
          await pool.query(`
            UPDATE batch_students
               SET access_status = 'locked'
             WHERE batch_id = $1 AND student_id = $2
               AND status = 'active'
               AND access_status != 'locked'
          `, [item.batch_id, item.student_id]);

          // The lock is the moment a student stops being able to attend class,
          // and it happens in a cron nobody watches. Without this mail the
          // institute looks like it broke the student's account for no reason.
          // The pending -> overdue transition only fires once per installment,
          // so this cannot loop into a daily nag.
          // eslint-disable-next-line no-await-in-loop
          const who = await pool.query(
            `SELECT u.name, u.email, b.name AS batch_name,
                    COALESCE(bs.remaining_units, 0) AS units_remaining
               FROM users u
               JOIN batches b ON b.id = $2
               LEFT JOIN batch_students bs ON bs.batch_id = $2 AND bs.student_id = $1
              WHERE u.id = $1`,
            [item.student_id, item.batch_id]
          );
          const student = who.rows[0];
          if (!student || !student.email) continue;

          // eslint-disable-next-line no-await-in-loop
          await queueEmail({
            template: 'overdue_installment_reminder',
            to: student.email,
            userId: item.student_id,
            tenantId,
            source: 'grace_period_lockout',
            data: {
              name: student.name,
              batchName: student.batch_name,
              installmentLabel: `Installment #${item.installment_number || item.id}`,
              amountDue: item.amount,
              unitsRemaining: student.units_remaining,
              overdue: true,
              accessLocked: true,
              payPath: '/dashboard/my-payments',
            },
          });
        }
      }
    } catch (err) {
      console.error(`[CRON ERROR] Fee reminder & grace lockout worker failed for tenant ${tenantId}:`, err.message);
    }
  }
}

/**
 * 3. Off-Peak Night Recording S3 Archival Queue
 * Runs nightly at 23:00 (11:00 PM) to sync completed local recordings to S3 / Cloudflare R2
 * when server CPU and network traffic is lowest.
 *
 * Paged PER TENANT and round-robin, because with one global keyset the tenant
 * holding the largest backlog drains the whole nightly window and the smaller
 * institute never gets its files archived — its disk usage (and therefore its
 * storage_gb bill) keeps climbing while nobody looks.
 */
async function runOffPeakS3ArchivalQueue() {
  if (!s3StorageService.isConfigured()) return;

  const fs = require('fs');
  const path = require('path');
  const RECORDINGS_DIR = path.join(__dirname, '../../class-recordings');

  const tenantIds = await quotaService.listActiveTenantIds();
  // Budget per tenant per night: the fleet total stays near the old single-pass
  // size instead of growing linearly with the number of tenants.
  const PER_TENANT_CAP = Math.max(20, Math.floor(200 / Math.max(1, tenantIds.length)));
  const PAGE_SIZE = 50;

  console.log(`🌙 [OFF-PEAK S3 QUEUE] Starting nightly archival for ${tenantIds.length} tenant(s), up to ${PER_TENANT_CAP} recording(s) each...`);

  let archived = 0;
  for (const tenantId of tenantIds) {
    // An over-quota tenant is archived FIRST and hardest: the fastest way to
    // bring them back inside storage_gb is to get the bytes off the local volume.
    const limits = await quotaService.getLimits(tenantId);
    const used = await quotaService.storageBytesUsed(tenantId);
    const cap = quotaService._internals.storageLimitBytes(limits);
    const overQuota = used !== null && cap > 0 && used > cap;
    const capForTenant = overQuota ? PER_TENANT_CAP * 2 : PER_TENANT_CAP;
    if (overQuota) {
      console.log(`💾 [OFF-PEAK S3 QUEUE] tenant ${tenantId} is over its ${Math.round(cap / 1073741824)} GB storage plan — prioritised (${Math.round(used / 1073741824)} GB used)`);
    }

    let lastId = 0;
    let done = 0;
    try {
      while (done < capForTenant) {
        const limit = Math.min(PAGE_SIZE, capForTenant - done);
        // eslint-disable-next-line no-await-in-loop
        const page = await pool.query(`
          SELECT id, file_name, file_path
            FROM class_recordings
           WHERE status = 'completed'
             AND tenant_id = $3
             AND (s3_synced IS NULL OR s3_synced = false)
             AND id > $1
           ORDER BY id ASC
           LIMIT $2
        `, [lastId, limit, tenantId]);
        if (page.rows.length === 0) break;

        for (const rec of page.rows) {
          lastId = rec.id;
          done++;

          const fileName = rec.file_name || (rec.file_path ? path.basename(rec.file_path) : null);
          if (!fileName) continue;

          // resolveRecordingFile walks the real recorder tree
          // (node_01/acadynex-class-<id>/<file>, pre-rename edusuite-class-*); the old two-location probe
          // missed the room directory, so the nightly archival never found a
          // single file.
          let localPath = null;
          try {
            const { resolveRecordingFile } = require('../controllers/recordingController');
            localPath = resolveRecordingFile(rec.file_path, rec.file_name);
          } catch (err) {
            console.warn(`[OFF-PEAK S3] resolver unavailable for recording ${rec.id}: ${err.message}`);
          }
          if (!localPath) {
            localPath = path.join(RECORDINGS_DIR, fileName);
            if (!fs.existsSync(localPath)) localPath = path.join(RECORDINGS_DIR, 'node_01', fileName);
          }

          if (localPath && fs.existsSync(localPath)) {
            // eslint-disable-next-line no-await-in-loop
            const synced = await s3StorageService.syncRecordingToS3(rec.id, localPath);
            if (synced && synced.success) archived++;
          }
        }

        if (page.rows.length < limit) break;
      }
    } catch (err) {
      console.error(`[OFF-PEAK S3 ERROR] tenant ${tenantId} archival failed:`, err.message);
    }
  }
  console.log(`✅ [OFF-PEAK S3 QUEUE] Nightly archival completed — ${archived} recording(s) archived.`);
}

// ============================================================================
// 4. NIGHTLY USAGE METERING
// ============================================================================

/**
 * Peak rooms this tenant stood simultaneously on one day, from the 012 media
 * ledger: sweep reserved->released events in time order and take the maximum
 * running total. A release is sorted before an acquisition at the same instant
 * (ORDER BY t, d with d = -1 first) so two rooms that hand over at the same
 * timestamp are not counted as three.
 *
 * Falls back to live_classes when 012_media_nodes has not been applied: the
 * busiest clock hour of the day is then the best available proxy.
 */
async function peakConcurrentRooms(tenantId, day) {
  try {
    const res = await pool.query(`
      WITH b AS (
        SELECT reserved_at AS t, 1 AS d
          FROM media_bookings
         WHERE tenant_id = $1
           AND reserved_at >= ($2::date::timestamp AT TIME ZONE 'UTC')
           AND reserved_at < (($2::date + 1)::timestamp AT TIME ZONE 'UTC')
        UNION ALL
        SELECT COALESCE(released_at, expires_at) AS t, -1 AS d
          FROM media_bookings
         WHERE tenant_id = $1
           AND reserved_at >= ($2::date::timestamp AT TIME ZONE 'UTC')
           AND reserved_at < (($2::date + 1)::timestamp AT TIME ZONE 'UTC')
      ), sweep AS (
        SELECT SUM(d) OVER (ORDER BY t ASC, d ASC
                   ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW) AS running
          FROM b
      )
      SELECT COALESCE(MAX(running), 0)::int AS peak FROM sweep
    `, [tenantId, day]);
    return Math.max(0, toInt(res.rows[0]?.peak, 0));
  } catch (err) {
    const res = await pool.query(`
      SELECT COALESCE(MAX(per_hour), 0)::int AS peak FROM (
        SELECT COUNT(*)::int AS per_hour
          FROM live_classes
         WHERE tenant_id = $1
           AND status IN ('live','completed')
           AND started_at IS NOT NULL
           AND started_at >= ($2::date::timestamp AT TIME ZONE 'UTC')
           AND started_at < (($2::date + 1)::timestamp AT TIME ZONE 'UTC')
         GROUP BY date_trunc('hour', started_at)
      ) h
    `, [tenantId, day]).catch(() => ({ rows: [] }));
    if (err.message && !/does not exist/i.test(err.message)) {
      console.warn(`[METERING] media_bookings peak unavailable (${err.message.split('\n')[0]}) — using the live_classes hourly proxy`);
    }
    return Math.max(0, toInt(res.rows[0]?.peak, 0));
  }
}

/**
 * Recompute one tenant's usage row for one day, from the source rows.
 *
 * This is the function that makes the price book real: every number below is
 * derived from data that already exists (recordings, materials, seats, branches,
 * outbox, WhatsApp log, AI ledger, class durations), and the result is written
 * with writeUsageSnapshot() — an absolute SET, so re-running for the same day is
 * idempotent rather than double-counting. That is what lets this be re-run after
 * a bad deploy or backfilled for a past day during a billing dispute.
 *
 * `recordings_new`, `recordings_purged` and the *daily accruals* booked live by
 * recordUsage() are deliberately NOT overwritten here except where a source
 * table can prove the number (emails, WhatsApp, AI).
 */
async function recomputeTenantUsage(tenantId, day = previousDay()) {
  const id = Number(tenantId) || 1;
  const metrics = {};

  // --- gauges: what the tenant holds right now ---
  const [storage, seats, branches] = await Promise.all([
    quotaService.storageBytesUsed(id),
    quotaService.countSeats(id),
    quotaService.countBranches(id),
  ]);
  if (storage !== null) metrics.storage_bytes = storage;
  if (seats !== null) metrics.students = seats;
  if (branches !== null) metrics.branches = branches;

  // --- class minutes for that day ---
  // room_minutes is the occupancy the recorder was asked for (scheduled
  // duration); live_minutes is what was actually taught. They differ whenever a
  // class ends early or runs long, and billing egress on the wrong one is a
  // customer-visible argument, so both are kept as whole integers.
  const minutes = await safeMetric(() => pool.query(`
    SELECT COALESCE(SUM(COALESCE(duration, 0)), 0)::BIGINT   AS room_minutes,
           COALESCE(SUM(COALESCE(actual_duration_minutes, duration, 0)), 0)::BIGINT AS live_minutes,
           COUNT(*)::int                                     AS sessions
      FROM live_classes
     WHERE tenant_id = $1
       AND status IN ('live','completed')
       AND started_at IS NOT NULL
       AND started_at >= ($2::date::timestamp AT TIME ZONE 'UTC')
       AND started_at < (($2::date + 1)::timestamp AT TIME ZONE 'UTC')
  `, [id, day]));
  if (minutes) {
    const roomMinutes = toInt(minutes.rows[0]?.room_minutes, 0);
    metrics.room_minutes = roomMinutes;
    // Whole hours, integer division — the fraction stays in room_minutes.
    metrics.room_hours = Math.floor(roomMinutes / 60);
    metrics.live_minutes = toInt(minutes.rows[0]?.live_minutes, 0);
    metrics.sessions_started = toInt(minutes.rows[0]?.sessions, 0);
  }

  // --- peak concurrency ---
  const peak = await safeMetric(() => peakConcurrentRooms(id, day));
  if (peak !== null) metrics.peak_concurrent_rooms = peak;

  // --- comms meters, proven from the ledgers ---
  const emails = await safeMetric(() => pool.query(`
    SELECT COUNT(*)::int AS n
      FROM email_outbox
     WHERE tenant_id = $1
       AND status = 'sent'
       AND sent_at >= ($2::date::timestamp AT TIME ZONE 'UTC')
       AND sent_at < (($2::date + 1)::timestamp AT TIME ZONE 'UTC')
  `, [id, day]));
  if (emails) metrics.emails_sent = toInt(emails.rows[0]?.n, 0);

  const whatsapp = await safeMetric(() => pool.query(`
    SELECT COUNT(*)::int AS n
      FROM whatsapp_logs
     WHERE tenant_id = $1
       AND delivery_status IN ('sent','delivered')
       AND sent_at >= ($2::date::timestamp AT TIME ZONE 'UTC')
       AND sent_at < (($2::date + 1)::timestamp AT TIME ZONE 'UTC')
  `, [id, day]));
  if (whatsapp) metrics.whatsapp_sent = toInt(whatsapp.rows[0]?.n, 0);

  // Rollup only: ai_budget (013) is the authority for AI ceilings.
  const ai = await safeMetric(() => pool.query(`
    SELECT COALESCE(SUM(requests), 0)::BIGINT AS n FROM ai_usage
     WHERE tenant_id = $1 AND usage_date = $2::date
  `, [id, day]));
  if (ai) metrics.ai_requests = toInt(ai.rows[0]?.n, 0);

  // --- recording churn for the day ---
  const recs = await safeMetric(() => pool.query(`
    SELECT COUNT(*)::int AS n
      FROM class_recordings
     WHERE tenant_id = $1
       AND created_at >= ($2::date::timestamp AT TIME ZONE 'UTC')
       AND created_at < (($2::date + 1)::timestamp AT TIME ZONE 'UTC')
  `, [id, day]));
  if (recs) metrics.recordings_new = toInt(recs.rows[0]?.n, 0);

  const written = await quotaService.writeUsageSnapshot(id, day, metrics);

  // Freeze the replay window on any recording that still has none, so the UI can
  // answer "available for N days" from an indexed column and the purge can use
  // idx_recordings_tenant_expires. Legacy rows only — never an existing value.
  await safeMetric(() => pool.query(`
    UPDATE class_recordings cr
       SET retention_days = t.replay_retention_days,
           expires_at = cr.created_at + make_interval(days => t.replay_retention_days)
      FROM tenants t
     WHERE t.id = cr.tenant_id
       AND cr.tenant_id = $1
       AND cr.expires_at IS NULL
       AND cr.created_at IS NOT NULL
  `, [id]));

  return { ...written, day, tenantId: id, metrics, storageBytes: storage, seats, branches };
}

/**
 * runNightlyMetering — the cron entry point.
 *
 * Walks every non-cancelled tenant, closes the day that just ended, then runs
 * the retention sweep once (recordingController.runRecordingCleanup is already
 * per-tenant and applies the >=90% disk emergency on top of each tenant's tier).
 *
 * Order matters: meter FIRST, then purge. Sweeping first would book a day whose
 * storage number has already been cleaned up, and the nightly report would
 * understate what the tenant actually occupied.
 */
async function runNightlyMetering({ day = previousDay() } = {}) {
  const tenantIds = await quotaService.listActiveTenantIds();
  const summary = { day, tenants: tenantIds.length, written: 0, failed: 0, purged: 0, bytesFreed: 0 };

  for (const tenantId of tenantIds) {
    try {
      // eslint-disable-next-line no-await-in-loop
      const res = await recomputeTenantUsage(tenantId, day);
      if (res.ok) summary.written++;
      else summary.failed++;
    } catch (err) {
      summary.failed++;
      console.error(`[METERING] tenant ${tenantId} recompute failed:`, err.message);
    }
  }

  try {
    const cleanup = await require('../controllers/recordingController').runRecordingCleanup();
    summary.purged = cleanup.deleted;
    summary.bytesFreed = cleanup.bytesFreed;
  } catch (err) {
    console.error('[METERING] retention sweep after metering failed:', err.message);
  }

  console.log(`📊 [METERING] Nightly usage closed for day ${day}: ${summary.written}/${summary.tenants} tenant row(s) written, ${summary.failed} failed; retention sweep deleted ${summary.purged} recording(s).`);
  return summary;
}

/**
 * Assignment due-window reminders (every 30 min): students with no submission
 * and no prior reminder for an assignment due within 24h get one in-app ping
 * and one email. The notifications reference check makes it once per student
 * per assignment, so a slow drain can never double-mail.
 */
async function checkAndDispatchAssignmentReminders() {
  const { queueActivityEmails } = require('./activityEmail');
  const { getIo } = require('../utils/socketInstance');
  const due = await pool.query(
    `SELECT id, batch_id, title, due_date, tenant_id FROM assignments
      WHERE batch_id IS NOT NULL
        AND due_date BETWEEN NOW() AND NOW() + INTERVAL '24 hours'`
  );
  let sent = 0;
  for (const a of due.rows) {
    const students = await pool.query(
      `SELECT bs.student_id FROM batch_students bs
        WHERE bs.batch_id = $1 AND bs.status = 'active'
          AND NOT EXISTS (
            SELECT 1 FROM assignment_submissions s
             WHERE s.assignment_id = $2 AND s.student_id = bs.student_id)
          AND NOT EXISTS (
            SELECT 1 FROM notifications n
             WHERE n.user_id = bs.student_id
               AND n.reference_type = 'assignment_due' AND n.reference_id = $2)`,
      [a.batch_id, a.id]
    );
    const ids = students.rows.map((r) => r.student_id);
    if (ids.length === 0) continue;
    const when = new Date(a.due_date).toLocaleString('en-IN', {
      timeZone: 'Asia/Kolkata', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit',
    });
    const title = 'Assignment due soon';
    const message = `"${a.title}" is due ${when} IST. Submit before the deadline to keep your grade intact.`;
    await pool.query(
      `INSERT INTO notifications (user_id, title, message, type, reference_id, reference_type, tenant_id)
       SELECT unnest($1::int[]), $2, $3, 'assignment_due', $4, 'assignment_due', $5`,
      [ids, title, message, a.id, a.tenant_id]
    );
    const io = getIo();
    if (io) {
      for (const id of ids) io.to(`user-${id}`).emit('notification', { user_id: id, title, message, type: 'assignment_due' });
    }
    const r = await queueActivityEmails({
      userIds: ids, title, message, type: 'assignment_due', referenceType: 'assignment_due', tenantId: a.tenant_id,
    });
    sent += r.queued;
  }
  if (sent > 0) console.log(`[CRON] assignment due reminders queued: ${sent}`);
  return { sent };
}

module.exports = {
  checkAndDispatchAbsenceAlerts,
  checkAndDispatchAssignmentReminders,
  checkAndDispatchFeeReminders,
  runOffPeakS3ArchivalQueue,
  recomputeTenantUsage,
  runNightlyMetering,
  peakConcurrentRooms,
  previousDay,
};
