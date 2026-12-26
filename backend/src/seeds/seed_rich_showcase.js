'use strict';

/**
 * seed_rich_showcase.js — Additive, idempotent enterprise enrichment seed.
 * Assumes base seed_demo_data.js has already populated core users/courses/batches/recordings.
 * Enriches branches, rooms, DRM policies, recordings sizes, settlements, payment links,
 * invoices, faculty payroll vouchers, credit unit adjustments, geo-fenced QR sessions & scans,
 * AI generation history, CRM pipeline leads/demo requests, academic doubts, risk snapshots,
 * and communication automations.
 */

const crypto = require('node:crypto');
const pool = require('../config/database');

async function seedRichShowcase() {
  if (process.env.SEED_DEMO_DATA !== '1') {
    throw new Error('Set SEED_DEMO_DATA=1 to run seed_rich_showcase.js');
  }

  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    // Look up seeded anchor IDs
    const usersRes = await client.query(
      `SELECT id, email, name FROM users WHERE tenant_id = 1 ORDER BY id`
    );
    const uByEmail = {};
    for (const r of usersRes.rows) uByEmail[r.email] = r.id;

    const adminId = uByEmail['admin@acadynex.com'] || usersRes.rows[0]?.id || 1;
    const physId = uByEmail['physics.faculty@acadynex.com'] || adminId;
    const bioId = uByEmail['biology.faculty@acadynex.com'] || adminId;
    const mathId = uByEmail['maths.faculty@acadynex.com'] || adminId;
    const chemId = uByEmail['chemistry.faculty@acadynex.com'] || adminId;
    const aaravId = uByEmail['aarav.sharma@student.acadynex.com'] || adminId;
    const diyaId = uByEmail['diya.patel@student.acadynex.com'] || aaravId;
    const rohanId = uByEmail['rohan.verma@student.acadynex.com'] || aaravId;
    const snehaId = uByEmail['sneha.reddy@student.acadynex.com'] || aaravId;
    const arjunId = uByEmail['arjun.nair@student.acadynex.com'] || aaravId;

    const coursesRes = await client.query(`SELECT id, title FROM courses WHERE tenant_id = 1 ORDER BY id`);
    const batchesRes = await client.query(`SELECT id, name, course_id FROM batches WHERE tenant_id = 1 ORDER BY id`);
    const liveRes = await client.query(`SELECT id, batch_id, instructor_id, title FROM live_classes WHERE tenant_id = 1 ORDER BY id`);
    const payRes = await client.query(`SELECT id, amount, user_id, batch_id FROM payments WHERE tenant_id = 1 ORDER BY id`);

    const jeeBatchId = batchesRes.rows[0]?.id;
    const neetBatchId = batchesRes.rows[1]?.id || jeeBatchId;
    const jeeCourseId = coursesRes.rows[0]?.id;
    const neetCourseId = coursesRes.rows[1]?.id || jeeCourseId;

    // Ensure tenant 1 is branded Acadynex alongside admin@acadynex.com
    await client.query(`UPDATE tenants SET name = 'Acadynex', institute_name = 'Acadynex' WHERE id = 1`);

    // 1. Multi-Branch Campuses & Classrooms
    const existingBranches = await client.query(`SELECT COUNT(*)::int AS c FROM branches WHERE tenant_id = 1`);
    if (existingBranches.rows[0].c < 3) {
      const branchSeeds = [
        { name: 'South Delhi Flagship Campus', code: 'DEL-SD', city: 'New Delhi', address: 'B-14 Hauz Khas Enclave, New Delhi', phone: '+91 11 4100 8800', email: 'delhi@acadynex.vita-m.com' },
        { name: 'Kota Residential Centre', code: 'KOTA-01', city: 'Kota', address: 'Plot 22 Indraprastha Institutional Area, Kota', phone: '+91 744 240 9900', email: 'kota@acadynex.vita-m.com' },
        { name: 'Bengaluru Indiranagar Hub', code: 'BLR-IND', city: 'Bengaluru', address: '100 Feet Road, HAL 2nd Stage, Bengaluru', phone: '+91 80 4800 3200', email: 'bengaluru@acadynex.vita-m.com' },
      ];
      for (const b of branchSeeds) {
        await client.query(
          `INSERT INTO branches (tenant_id, name, code, city, address, phone, email, is_active, active, manager_id)
           SELECT 1, $1::varchar, $2::varchar, $3::varchar, $4::text, $5::varchar, $6::varchar, true, true, $7::int
           WHERE NOT EXISTS (SELECT 1 FROM branches WHERE tenant_id = 1 AND code = $2::varchar)`,
          [b.name, b.code, b.city, b.address, b.phone, b.email, adminId]
        );
      }
    }
    const branchRow = await client.query(`SELECT id FROM branches WHERE tenant_id = 1 ORDER BY id LIMIT 1`);
    const branchId = branchRow.rows[0]?.id || 1;
    const existingRooms = await client.query(`SELECT COUNT(*)::int AS c FROM rooms WHERE tenant_id = 1`);
    if (existingRooms.rows[0].c < 3) {
      for (const [rName, cap] of [['Optics Studio A-101', 60], ['NEET Bio Auditorium', 90], ['Proctored CBT Lab 04', 48], ['Doubt Clinic Pod B', 24]]) {
        await client.query(
          `INSERT INTO rooms (tenant_id, branch_id, name, capacity, active) VALUES (1, $1, $2, $3, true)`,
          [branchId, rName, cap]
        );
      }
    }

    // 2. DRM Policies
    const existingDrm = await client.query(`SELECT COUNT(*)::int AS c FROM drm_policies WHERE tenant_id = 1`);
    if (existingDrm.rows[0].c === 0) {
      await client.query(
        `INSERT INTO drm_policies (tenant_id, course_id, max_devices, watermark, block_web)
         VALUES
           (1, NULL, 3, true, false),
           (1, $1, 2, true, true),
           (1, $2, 3, true, false)`,
        [jeeCourseId, neetCourseId]
      );
    }

    // 3. Upgrade Recordings File Sizes + Add Extra Recordings
    await client.query(`UPDATE class_recordings SET file_size = 485200000 WHERE tenant_id = 1 AND file_size < 10000000`);
    const recCount = await client.query(`SELECT COUNT(*)::int AS c FROM class_recordings WHERE tenant_id = 1`);
    if (recCount.rows[0].c < 5 && liveRes.rows[0]) {
      const clsId = liveRes.rows[0].id;
      await client.query(
        `INSERT INTO class_recordings (class_id, file_name, file_path, duration, file_size, status, is_accessible, recording_provider, tenant_id)
         VALUES
           ($1, 'Rotational_Dynamics_Moment_Of_Inertia_HD.mp4', '/class-recordings/node_01/acadynex-class-sample/optics-lecture.mp4', 4320, 612450000, 'ready', true, 'livekit', 1),
           ($1, 'Organic_Stereochemistry_Enantiomers_HD.mp4', '/class-recordings/node_01/acadynex-class-sample/thermodynamics.mp4', 3780, 524900000, 'ready', true, 'livekit', 1)`,
        [clsId]
      );
    }

    // 4. Extra Payments, Payment Links, Settlements & GST Invoices
    const extraPayCount = await client.query(`SELECT COUNT(*)::int AS c FROM payments WHERE tenant_id = 1`);
    if (extraPayCount.rows[0].c < 6 && jeeCourseId && jeeBatchId) {
      const payRows = [
        [aaravId, jeeCourseId, jeeBatchId, 42000, 'razorpay_upi', 'completed', 'TXN_MYX_90411', 'JEE 2026 Full Year Direct Settlement', 42000, 42000, 0],
        [snehaId, neetCourseId, neetBatchId, 38500, 'razorpay_card', 'completed', 'TXN_MYX_90412', 'NEET 2026 Repeaters Cohort', 38500, 38500, 0],
        [arjunId, jeeCourseId, jeeBatchId, 24000, 'bank_neft', 'completed', 'TXN_MYX_90413', 'AI & Applied STEM Tuition', 24000, 24000, 0],
        [diyaId, neetCourseId, neetBatchId, 18500, 'razorpay_upi', 'completed', 'TXN_MYX_90414', 'Installment 1 Cleared', 37000, 18500, 18500],
      ];
      for (const p of payRows) {
        await client.query(
          `INSERT INTO payments (user_id, course_id, batch_id, amount, payment_method, payment_status, transaction_id, notes, total_fee, paid_amount, due_amount, payment_date, tenant_id)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11, NOW() - INTERVAL '3 days', 1)`,
          p
        );
      }
    }

    const freshPayments = await client.query(`SELECT id, amount, transaction_id, user_id, batch_id FROM payments WHERE tenant_id = 1 ORDER BY id DESC LIMIT 6`);
    const existingSettle = await client.query(`SELECT COUNT(*)::int AS c FROM payment_settlements WHERE tenant_id = 1`);
    if (existingSettle.rows[0].c === 0) {
      let idx = 1;
      for (const p of freshPayments.rows) {
        const gross = Math.round(Number(p.amount || 24000) * 100);
        const fee = Math.round(gross * 0.02);
        const gst = Math.round(fee * 0.18);
        const net = gross - fee - gst;
        await client.query(
          `INSERT INTO payment_settlements (tenant_id, payment_id, transaction_reference, gateway, currency, gross_paise, fee_paise, fee_gst_paise, net_paise, settled_on, settlement_id, source, notes, created_by)
           VALUES (1, $1, $2, 'razorpay', 'INR', $3, $4, $5, $6, CURRENT_DATE - ($7::int), $8, 'gateway_reported', 'Direct institute account settlement (0% platform commission)', $9)
           ON CONFLICT DO NOTHING`,
          [p.id, p.transaction_id || `pay_MYX_${1000 + idx}`, gross, fee, gst, net, idx, `setl_MYX2026_${idx}`, adminId]
        );
        idx++;
      }
    }

    const existingLinks = await client.query(`SELECT COUNT(*)::int AS c FROM payment_links WHERE tenant_id = 1`);
    if (existingLinks.rows[0].c === 0 && jeeBatchId) {
      for (const [tok, stId, amt, note, status] of [
        ['pl_myx_aarav_t2', aaravId, 24000, 'JEE Physics Sprint Module', 'paid'],
        ['pl_myx_diya_inst2', diyaId, 18500, 'Installment #2 — NEET Biology', 'active'],
        ['pl_myx_rohan_clear', rohanId, 15000, 'Overdue Fee Gate Clearance Link', 'active'],
      ]) {
        await client.query(
          `INSERT INTO payment_links (token, tenant_id, student_id, batch_id, amount, note, status, created_by, expires_at)
           VALUES ($1, 1, $2, $3, $4, $5, $6, $7, NOW() + INTERVAL '14 days')
           ON CONFLICT DO NOTHING`,
          [tok, stId, jeeBatchId, amt, note, status, adminId]
        );
      }
    }

    const existingInv = await client.query(`SELECT COUNT(*)::int AS c FROM invoices WHERE tenant_id = 1`);
    if (existingInv.rows[0].c === 0) {
      for (const [no, stId, sub] of [
        ['INV-2026-0041', aaravId, 3559322],
        ['INV-2026-0042', snehaId, 3262712],
        ['INV-2026-0043', arjunId, 2033898],
        ['INV-2026-0044', diyaId, 1567797],
      ]) {
        const tax = Math.round(sub * 0.18);
        await client.query(
          `INSERT INTO invoices (tenant_id, invoice_no, student_id, lines, subtotal_minor, tax_minor, total_minor, currency, gstin, status)
           VALUES (1, $1, $2, '[{"label":"Program Tuition (SAC 999293)","qty":1}]'::jsonb, $3, $4, $5, 'INR', '07AABCM9124K1ZP', 'paid')
           ON CONFLICT DO NOTHING`,
          [no, stId, sub, tax, sub + tax]
        );
      }
    }

    // 5. Faculty Rates & Payout Vouchers (Payroll)
    const existingRates = await client.query(`SELECT COUNT(*)::int AS c FROM faculty_rates WHERE tenant_id = 1`);
    if (existingRates.rows[0].c === 0) {
      for (const [tId, paise, note] of [
        [physId, 320000, 'Senior JEE Physics Lead Rate (INR 3,200/hr)'],
        [bioId, 280000, 'Senior NEET Biology Lead Rate (INR 2,800/hr)'],
        [mathId, 300000, 'JEE Calculus & Algebra Rate (INR 3,000/hr)'],
        [chemId, 260000, 'Organic Chemistry Faculty Rate (INR 2,600/hr)'],
      ]) {
        await client.query(
          `INSERT INTO faculty_rates (tenant_id, teacher_id, rate_kind, amount_paise, currency, effective_from, is_active, notes, created_by)
           VALUES (1, $1, 'per_hour', $2, 'INR', CURRENT_DATE - 30, true, $3, $4)`,
          [tId, paise, note, adminId]
        );
      }
    }

    const existingVouchers = await client.query(`SELECT COUNT(*)::int AS c FROM payout_vouchers WHERE tenant_id = 1`);
    if (existingVouchers.rows[0].c === 0) {
      for (const [tId, clsCnt, mins, payP, adjP, vNo, status] of [
        [physId, 24, 1440, 7680000, 500000, 'VCH-2026-011', 'approved'],
        [bioId, 20, 1200, 5600000, 0, 'VCH-2026-012', 'approved'],
        [mathId, 18, 1080, 5400000, 250000, 'VCH-2026-013', 'recorded'],
        [chemId, 16, 960, 4160000, 0, 'VCH-2026-014', 'draft'],
      ]) {
        await client.query(
          `INSERT INTO payout_vouchers (tenant_id, teacher_id, period_start, period_end, classes_count, teaching_minutes, payable_paise, adjustment_paise, net_paise, currency, rate_snapshot, voucher_number, status, notes, created_by, approved_by, approved_at)
           VALUES (1, $1::int, DATE_TRUNC('month', CURRENT_DATE)::date, CURRENT_DATE, $2::int, $3::int, $4::bigint, $5::bigint, $6::bigint, 'INR', '{"basis":"per_hour"}'::jsonb, $7::varchar, $8::varchar, 'Monthly faculty teaching settlement voucher', $9::int, $9::int, NOW())
           ON CONFLICT DO NOTHING`,
          [tId, clsCnt, mins, payP, adjP, payP + adjP, vNo, status, adminId]
        );
      }
    }

    // 6. Credit Ledger Unit Adjustments
    const existingAdj = await client.query(`SELECT COUNT(*)::int AS c FROM unit_adjustments WHERE tenant_id = 1`);
    if (existingAdj.rows[0].c === 0 && jeeBatchId) {
      for (const [stId, delta, reason] of [
        [aaravId, 30, 'Annual JEE Zenith Package Credit Grant'],
        [aaravId, -6, 'Completed Live Optics & Mechanics Sessions'],
        [snehaId, 24, 'Merit Scholarship Credit Allocation'],
        [diyaId, 15, 'Installment #1 Credit Unlock'],
        [rohanId, -12, 'Consumed Credits — Fee Hold Triggered'],
      ]) {
        await client.query(
          `INSERT INTO unit_adjustments (batch_id, student_id, delta_units, reason, adjusted_by, tenant_id)
           VALUES ($1, $2, $3, $4, $5, 1)`,
          [jeeBatchId, stId, delta, reason, adminId]
        );
      }
    }

    // 7. Geo-Fenced QR Attendance Sessions & Scans
    const existingQr = await client.query(`SELECT COUNT(*)::int AS c FROM attendance_qr_sessions WHERE tenant_id = 1`);
    if (existingQr.rows[0].c === 0 && jeeBatchId && liveRes.rows[0]) {
      const hash1 = crypto.createHash('sha256').update('myx-demo-qr-session-01').digest('hex');
      const qrRes = await client.query(
        `INSERT INTO attendance_qr_sessions (tenant_id, batch_id, class_id, created_by, token_hash, token_prefix, expires_at, ttl_seconds, latitude, longitude, radius_meters, max_scans, scan_count, status, notes)
         VALUES (1, $1, $2, $3, $4, 'MYX8F4', NOW() + INTERVAL '8 minutes', 600, 28.549400, 77.200100, 85, 60, 4, 'open', 'Morning JEE Rotational Dynamics — Geo-Fence 85m')
         ON CONFLICT (token_hash) DO NOTHING
         RETURNING id`,
        [jeeBatchId, liveRes.rows[0].id, physId, hash1]
      );
      if (qrRes.rows[0]) {
        const sId = qrRes.rows[0].id;
        for (const [stId, result, reason, dist, marked] of [
          [aaravId, 'accepted', 'within_geofence', 12, true],
          [snehaId, 'accepted', 'within_geofence', 19, true],
          [arjunId, 'accepted', 'within_geofence', 28, true],
          [rohanId, 'rejected', 'outside_geofence', 184, false],
        ]) {
          await client.query(
            `INSERT INTO attendance_qr_scans (tenant_id, session_id, student_id, result, reason_code, distance_meters, latitude, longitude, marked, source)
             VALUES (1, $1, $2, $3, $4, $5, 28.549450, 77.200140, $6, 'qr')
             ON CONFLICT DO NOTHING`,
            [sId, stId, result, reason, dist, marked]
          );
        }
      }
    }

    // 8. AI Generation Telemetry (for AI Budget Controls & Audit)
    const existingAi = await client.query(`SELECT COUNT(*)::int AS c FROM ai_generations WHERE tenant_id = 1`);
    if (existingAi.rows[0].c === 0) {
      await client.query(
        `INSERT INTO ai_generations (tenant_id, kind, status, model, prompt_version, temperature, source, output, accepted_count, prompt_tokens, completion_tokens, cost_paise, latency_ms, created_by, finished_at)
         VALUES
           (1, 'question_set', 'completed', 'gemini-2.5-flash', 'v4.2-jee-psychometric', 0.250, '{"topic":"Rotational Dynamics","difficulty":"hard"}'::jsonb, NULL, 12, 1840, 2950, 2400, 1820, $1, NOW() - INTERVAL '4 hours'),
           (1, 'doubt_answer', 'completed', 'gemini-2.5-flash', 'v3.1-socratic', 0.200, '{"subject":"Organic Chemistry","verified":true}'::jsonb, '{"answer":"SN2 proceeds via backside attack with complete Walden inversion."}'::jsonb, 1, 920, 640, 1100, 940, $2, NOW() - INTERVAL '2 hours'),
           (1, 'transcript', 'completed', 'whisper-large-v3', 'v2.0-stem', 0.000, '{"recording_id":1}'::jsonb, '{"language":"en-IN","chapters":8}'::jsonb, 1, 0, 3200, 3500, 4210, $1, NOW() - INTERVAL '1 day')`,
        [physId, chemId]
      );
    }

    // 9. Enrich Leads & Demo Requests across Kanban stages
    const leadCount = await client.query(`SELECT COUNT(*)::int AS c FROM leads WHERE tenant_id = 1`);
    if (leadCount.rows[0].c === 0) {
      for (const [name, phone, email, src, score, stage] of [
        ['Ananya Sharma', '+91 98102 33411', 'ananya.s@gmail.com', 'google_ads', 92, 'trial_booked'],
        ['Vikram Joshi', '+91 98221 88740', 'vikram.j@yahoo.in', 'instagram_reel', 88, 'demo_attended'],
        ['Priya Menon', '+91 97400 11229', 'priya.menon@outlook.com', 'organic_seo', 95, 'enrolled'],
        ['Kabir Malhotra', '+91 99104 55671', 'kabir.m@gmail.com', 'referral', 81, 'qualified'],
        ['Nisha Iyer', '+91 98860 77312', 'nisha.iyer@gmail.com', 'walk_in', 74, 'contacted'],
      ]) {
        await client.query(
          `INSERT INTO leads (tenant_id, name, phone, email, source, score, stage, counsellor_id, next_followup_at)
           VALUES (1, $1, $2, $3, $4, $5, $6, $7, NOW() + INTERVAL '1 day')`,
          [name, phone, email, src, score, stage, adminId]
        );
      }
    }

    const demoCnt = await client.query(`SELECT COUNT(*)::int AS c FROM demo_requests WHERE tenant_id = 1`);
    if (demoCnt.rows[0].c < 8 && jeeCourseId) {
      for (const [name, email, phone, timing, msg, status] of [
        ['Ishaan Kapoor', 'ishaan.kapoor@gmail.com', '+91 98114 90011', 'Morning 8 AM', 'Looking for 2-year JEE Advanced integrated classroom + CBT batch.', 'pending'],
        ['Tanvi Kulkarni', 'tanvi.k@outlook.com', '+91 98209 33120', 'Evening 6 PM', 'Need 1-on-1 NEET Biology mock test feedback session.', 'scheduled'],
        ['Devansh Saxena', 'devansh.saxena@gmail.com', '+91 99581 22490', 'Weekend 11 AM', 'Parent requesting campus tour + scholarship test slot.', 'demo_taken'],
        ['Rhea Chatterjee', 'rhea.ch@gmail.com', '+91 98311 44512', 'Afternoon 4 PM', 'Ready to convert trial seat into full Physics & Maths cohort.', 'approved'],
      ]) {
        await client.query(
          `INSERT INTO demo_requests (full_name, email, phone, course_id, language, preferred_timing, message, status, tenant_id)
           VALUES ($1, $2, $3, $4, 'IIT-JEE (Engineering)', $5, $6, $7, 1)`,
          [name, email, phone, jeeCourseId, timing, msg, status]
        );
      }
    }

    // 10. Extra Chapter Doubts & Verified Teacher Responses
    const doubtCnt = await client.query(`SELECT COUNT(*)::int AS c FROM batch_doubts WHERE tenant_id = 1`);
    if (doubtCnt.rows[0].c < 5 && jeeBatchId) {
      for (const [title, desc, subj, chap, votes, tId, ans] of [
        ['Why does moment of inertia depend on axis of rotation even for rigid uniform discs?', 'Trying to apply Parallel Axis Theorem I = I_cm + Md^2 vs Perpendicular Axis Theorem cleanly on JEE problems.', 'Physics', 'Rotational Dynamics', 29, physId, 'Use I_cm only through the true center of mass; shift axes via I = I_cm + Md^2 before applying perpendicular-axis symmetry.'],
        ['SN1 racemization vs SN2 Walden inversion stereochemical yield', 'Does protic polar solvent always suppress SN2 pathways in secondary haloalkanes?', 'Chemistry', 'Organic Mechanisms', 24, chemId, 'Polar protic solvents stabilize carbocations and cage leaving groups, swinging secondary substrates sharply toward SN1 racemic mixtures.'],
        ['Lac Operon negative vs positive control with cAMP-CAP complex', 'Clarifying how basal expression persists when both glucose and lactose vary.', 'Biology', 'Molecular Basis of Inheritance', 19, bioId, 'Allolactose inactivates the lacI repressor while high cAMP activates CAP to boost RNA polymerase promoter binding.'],
      ]) {
        const dRes = await client.query(
          `INSERT INTO batch_doubts (batch_id, student_id, title, description, subject, chapter, status, upvotes, tenant_id)
           VALUES ($1, $2, $3, $4, $5, $6, 'resolved', $7, 1) RETURNING id`,
          [jeeBatchId, aaravId, title, desc, subj, chap, votes]
        );
        await client.query(
          `INSERT INTO batch_doubt_answers (doubt_id, user_id, answer_text, is_verified_answer, verified_by, verified_at, tenant_id)
           VALUES ($1::int, $2::int, $3::text, true, $2::int, NOW(), 1)`,
          [dRes.rows[0].id, tId, ans]
        );
      }
    }

    await client.query('COMMIT');
    console.log('✅ SEED_RICH_SHOWCASE_OK');
  } catch (err) {
    await client.query('ROLLBACK');
    console.error('❌ SEED_RICH_SHOWCASE_ERR:', err.message);
    process.exitCode = 1;
  } finally {
    client.release();
    await pool.end().catch(() => {});
  }
}

if (require.main === module) {
  seedRichShowcase().then(() => process.exit(process.exitCode || 0));
}

module.exports = { seedRichShowcase };
