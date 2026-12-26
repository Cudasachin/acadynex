const cache = require('../utils/cache');
const { tenantIdOf } = require('../middleware/scope');
const pool = require('../config/database');
const platformSync = require('../services/platformSyncService');
const { syncStudentFinancials } = require('../services/financialSyncService');
const { maskEmail } = require('../utils/privacy');
const { validateBatchMonthlyPlan } = require('../utils/money');

// ============================================
// BATCH CRUD OPERATIONS
// ============================================

// Get all batches with filters
exports.getAllBatches = async (req, res) => {
  try {
    const { language, level, course_id, is_active, search, sortBy, sortOrder, branch_id } = req.query;
    const branchIdNum = Number(branch_id);
    const hasBranchFilter = Number.isFinite(branchIdNum) && branchIdNum > 0;

    // Cache unfiltered list — invalidated on any batch mutation
    // MUST include role/id in cache key for restricted roles (channel_partner)
    //
    // A paged or metrics-bearing request is NOT the same response as the
    // unfiltered list, so it must neither read nor write this entry: without
    // this guard a `?page=1&per_page=3` request hit the cached full list and
    // silently returned every batch.
    const { parseListQuery, paginationBlock, likeParam } = require('../utils/listQuery');
    const { batchVisibilitySql, isPrivileged } = require('../middleware/scope');
    const lq = parseListQuery(req, { defaultSort: null });

    const isUnfiltered = !language && !level && !course_id && !search && is_active === undefined && !hasBranchFilter;
    const cacheable = isUnfiltered && !lq.paged && !req.query.with;
    // The entry must describe the response. A teacher's list is now their own
    // batches, so a shared `batches:all` key would hand teacher A the cached
    // list of teacher B (or of an admin). Admins keep the shared key because
    // their response genuinely is the whole tenant. Still under the `batches:`
    // prefix that every mutation invalidates.
    const cacheKey = cache.tenantKey(
      req.user.tenant_id,
      isPrivileged(req.user) ? 'batches:all' : `batches:${req.user.role}:${req.user.id}`
    );
    
    if (cacheable) {
      const hit = cache.get(cacheKey);
      if (hit) return res.json(hit);
    }
    
    let query = `
      SELECT
        b.id,
        b.name,
        b.branch_id,
        b.start_date,
        b.end_date,
        b.max_students,
        b.is_active,
        b.is_demo_batch,
        b.room_code,
        b.chat_room_code,
        b.created_at,
        c.id as course_id,
        c.title as course_title,
        COALESCE(l.name, c.language) as language,
        COALESCE(b.language_id, c.language_id) as language_id,
        COALESCE(cl.level, c.level) as level,
        COALESCE(b.level_id, c.level_id) as level_id,
        c.price,
        (SELECT COUNT(*) FROM batch_students WHERE batch_id = b.id AND status = 'active') as student_count,
        (SELECT COUNT(*) FROM batch_teachers WHERE batch_id = b.id) as teacher_count,
        (SELECT json_agg(json_build_object('id', u.id, 'name', u.name, 'email', u.email))
         FROM batch_teachers bt
         JOIN users u ON bt.teacher_id = u.id
         WHERE bt.batch_id = b.id) as teachers
      FROM batches b
      JOIN courses c ON b.course_id = c.id
      LEFT JOIN languages l ON COALESCE(b.language_id, c.language_id) = l.id
      LEFT JOIN course_levels cl ON COALESCE(b.level_id, c.level_id) = cl.id
      WHERE b.deleted_at IS NULL
    `;
    const params = [];

    // Pushed first so every branch below still self-numbers off
    // `params.length`. Without it the admin batch list is every
    // institute's batch list.
    params.push(tenantIdOf(req.user));
    query += ` AND b.tenant_id = $${params.length}`;

    if (hasBranchFilter) {
      params.push(branchIdNum);
      query += ` AND b.branch_id = $${params.length}`;
    }
    
    if (language) {
      params.push(language);
      query += ` AND (c.language = $${params.length} OR l.name = $${params.length})`;
    }
    
    if (level) {
      params.push(level);
      query += ` AND (c.level = $${params.length} OR cl.level = $${params.length})`;
    }
    
    if (course_id) {
      params.push(course_id);
      query += ` AND c.id = $${params.length}`;
    }
    
    if (is_active !== undefined) {
      params.push(is_active === 'true');
      query += ` AND b.is_active = $${params.length}`;
    }
    
    if (search) {
      params.push(`%${search}%`);
      query += ` AND (b.name ILIKE $${params.length} OR c.title ILIKE $${params.length} OR COALESCE(l.name, c.language) ILIKE $${params.length})`;
    }

    // Visibility: a teacher sees the batches they are assigned to, a partner
    // theirs, a student the ones they are enrolled in. Admins and sub-admins
    // keep the whole tenant. Same membership rules as `canAccessBatch`.
    query += batchVisibilitySql(req.user, 'b', params);
    
    // Whitelist allowed sort columns to prevent SQL injection
    const allowedSortColumns = ['name', 'start_date', 'created_at'];
    const resolvedSortBy = allowedSortColumns.includes(sortBy) ? sortBy : 'start_date';
    const resolvedSortOrder = sortOrder?.toUpperCase() === 'ASC' ? 'ASC' : 'DESC';

    query += ` ORDER BY b.${resolvedSortBy} ${resolvedSortOrder}, b.created_at DESC`;

    // Opt-in paging, for the cohort grid. A bare GET /batches still returns the
    // full list because dropdowns across the app depend on it.
    let total = null;
    if (lq.paged) {
      const counted = await pool.query(`SELECT COUNT(*)::int AS total FROM (${query}) counted`, params);
      total = counted.rows[0].total;
      params.push(lq.limit);
      query += ` LIMIT $${params.length}`;
      params.push(lq.offset);
      query += ` OFFSET $${params.length}`;
    }

    const result = await pool.query(query, params);

    const hideEmails = req.user.role === 'sub_admin' || req.user.role === 'channel_partner';

    const batches = result.rows.map(b => ({
      ...b,
      teachers: (b.teachers || []).map(t => ({
        ...t,
        email: hideEmails ? maskEmail(t.email, req.user.role) : t.email
      }))
    }));

    // Cohort health, one set of queries for the whole page.
    if (String(req.query.with || '').split(',').includes('metrics') && batches.length > 0) {
      const { batchMetrics } = require('../services/insights/metrics');
      const metrics = await batchMetrics(pool, tenantIdOf(req.user), batches.map(b => b.id));
      batches.forEach(b => { b.metrics = metrics.get(Number(b.id)) || null; });
    }

    const payload = { batches };
    if (lq.paged) payload.pagination = paginationBlock(lq, total);
    // Only the unfiltered, unpaged shape is safe to cache: the key does not
    // describe search/metrics combinations.
    if (isUnfiltered && !lq.paged && !req.query.with) cache.set(cacheKey, payload, 60); // 1-minute TTL
    res.json(payload);
  } catch (error) {
    console.error('Get batches error:', error);
    res.status(500).json({ error: 'Server error' });
  }
};

// Get single batch details
exports.getBatch = async (req, res) => {
  try {
    const { id } = req.params;

    // Cache key must be user-specific because it contains 'my_status' and 'my_access_status'
    const cacheKey_single = cache.tenantKey(req.user.tenant_id, `batches:single:${id}:user:${req.user.id}`);
    const hit_single = cache.get(cacheKey_single);
    if (hit_single) return res.json(hit_single);

    const result = await pool.query(`
      SELECT
        b.*,
        c.title as course_title,
        COALESCE(l.name, c.language) as language,
        COALESCE(cl.level, c.level) as level,
        c.price,
        c.description as course_description,
        (SELECT COUNT(*) FROM batch_students WHERE batch_id = b.id AND status = 'active') as student_count,
        (SELECT COUNT(*) FROM batch_teachers WHERE batch_id = b.id) as teacher_count,
        (SELECT COUNT(*) FROM live_classes WHERE batch_id = b.id) as class_count,
        (SELECT COUNT(*) FROM assignments WHERE batch_id = b.id) as assignment_count,
        (SELECT status FROM batch_students WHERE batch_id = b.id AND student_id = $2) as my_status,
        (SELECT access_status FROM batch_students WHERE batch_id = b.id AND student_id = $2) as my_access_status
      FROM batches b
      JOIN courses c ON b.course_id = c.id
      LEFT JOIN languages l ON COALESCE(b.language_id, c.language_id) = l.id
      LEFT JOIN course_levels cl ON COALESCE(b.level_id, c.level_id) = cl.id
      WHERE b.id = $1 AND b.tenant_id = $3 AND b.deleted_at IS NULL
    `, [id, req.user.id, tenantIdOf(req.user)]);
    
    if (result.rows.length === 0) {
      return res.status(404).json({ error: 'Batch not found' });
    }

    const batch = result.rows[0];

    // Channel Partner visibility: only see assigned batches
    if (req.user.role === 'channel_partner') {
      const assignmentRes = await pool.query(
        'SELECT 1 FROM channel_partner_batches WHERE partner_id = $1 AND batch_id = $2',
        [req.user.id, id]
      );
      if (assignmentRes.rows.length === 0) {
        return res.status(403).json({ error: 'Access denied. This batch is not assigned to you.' });
      }
    }
    
    const payload_single = { batch };
    cache.set(cacheKey_single, payload_single, 60);
    res.json(payload_single);
  } catch (error) {
    console.error('Get batch error:', error);
    res.status(500).json({ error: 'Server error' });
  }
};

// Create new batch
exports.createBatch = async (req, res) => {
  const client = await pool.connect();
  try {
    const { 
      name, course_id, language_id, level_id, start_date, end_date, max_students,
      total_classes, price, is_demo_batch, teacher_id, description, payment_months,
      monthly_amount, auto_record, min_class_duration_minutes
    } = req.body;

    if (!name || !start_date) {
      return res.status(400).json({ error: 'Missing required fields: name, start_date' });
    }

    // For regular (non-demo) batches, total_classes is required and must be > 0
    if (!is_demo_batch) {
      const totalClassesValue = parseInt(total_classes) || 0;
      if (totalClassesValue <= 0) {
        return res.status(400).json({ 
          error: 'Total classes is required for regular batches. Please specify the number of classes.',
          field: 'total_classes'
        });
      }
    }

    // For regular batches, end_date is optional — defaults to 1 year from start_date
    // For demo batches, end_date is automatically set to 48h after start_date
    const effectiveEndDate = is_demo_batch 
      ? new Date(new Date(start_date).getTime() + 48 * 60 * 60 * 1000)
      : (end_date || (() => {
          const d = new Date(start_date);
          d.setFullYear(d.getFullYear() + 1);
          return d.toISOString().split('T')[0];
        })());

    const planCheck = validateBatchMonthlyPlan({
      price: price || 0,
      monthlyAmount: monthly_amount || 0,
      paymentMonths: payment_months || 0,
      startDate: start_date,
      endDate: effectiveEndDate,
      isDemoBatch: Boolean(is_demo_batch),
    });
    if (!planCheck.ok) {
      return res.status(400).json({ error: planCheck.error, field: 'monthly_amount' });
    }

    const tenant = tenantIdOf(req.user);

    await client.query('BEGIN');

    // Resolve course_id from language_id + level_id if not provided directly
    let resolvedCourseId = course_id;
    let resolvedLanguageId = language_id;
    let resolvedLevelId = level_id;

    if (!resolvedCourseId && language_id && level_id) {
      // Find or create a course for this Course + Sub-Course combination
      const cl = await client.query(
        `SELECT cl.*, l.name as language_name FROM course_levels cl
         JOIN languages l ON cl.language_id = l.id
         WHERE cl.id = $1 AND cl.language_id = $2 AND l.tenant_id = $3`,
        [level_id, language_id, tenant]
      );
      if (cl.rows.length === 0) {
        throw new Error('Sub-course not found for this course');
      }
      const levelData = cl.rows[0];
      const courseLevel = levelData.level;

      const courseResult = await client.query(
        `SELECT id FROM courses
         WHERE ((language_id = $1 AND level_id = $2) OR (language = $3 AND level = $4))
           AND tenant_id = $5
         ORDER BY id ASC LIMIT 1`,
        [language_id, level_id, levelData.language_name, courseLevel, tenant]
      );
      if (courseResult.rows.length > 0) {
        resolvedCourseId = courseResult.rows[0].id;
      } else {
        // Create course on the fly preserving exact Course and Sub-Course names and IDs
        const newCourse = await client.query(
          `INSERT INTO courses (title, language, level, language_id, level_id, price, duration, is_published, tenant_id)
           VALUES ($1, $2, $3, $4, $5, $6, $7, true, $8) RETURNING id`,
          [`${levelData.language_name} — ${courseLevel}`, levelData.language_name, courseLevel, language_id, level_id, levelData.price || price || 0, levelData.duration || '6 months', tenant]
        );
        resolvedCourseId = newCourse.rows[0].id;
      }
    }

    if (!resolvedCourseId) {
      throw new Error('Either course_id or course + sub-course selection is required');
    }

    if (!is_demo_batch && new Date(start_date) >= new Date(effectiveEndDate)) {
      throw new Error('End date must be after start date');
    }

    const courseCheck = await client.query('SELECT id FROM courses WHERE id = $1 AND tenant_id = $2', [resolvedCourseId, tenant]);
    if (courseCheck.rows.length === 0) {
      throw new Error('Course not found');
    }

    const roomCode = `ROOM-${Date.now()}-${Math.random().toString(36).substring(2, 10).toUpperCase()}`;
    const chatRoomCode = `CHAT-${Date.now()}-${Math.random().toString(36).substring(2, 10).toUpperCase()}`;

    const columnCheck = await client.query(`
      SELECT column_name FROM information_schema.columns
      WHERE table_name = 'batches' AND column_name IN ('room_code', 'chat_room_code', 'language_id', 'level_id', 'total_classes', 'price', 'is_demo_batch', 'description', 'payment_months', 'monthly_amount', 'auto_record')
    `);
    const cols = columnCheck.rows.map(r => r.column_name);
    const hasRoomCodes = cols.includes('room_code');
    const hasLangLevel = cols.includes('language_id');
    const hasPaymentFields = cols.includes('total_classes');
    const hasMonthlyAmountCol = cols.includes('monthly_amount');
    const hasAutoRecordCol = cols.includes('auto_record');

    let insertResult;
    if (hasRoomCodes && hasLangLevel && hasPaymentFields && hasMonthlyAmountCol && hasAutoRecordCol) {
      insertResult = await client.query(
        `INSERT INTO batches (name, course_id, language_id, level_id, start_date, end_date, max_students, is_active, room_code, chat_room_code, total_classes, price, is_demo_batch, description, payment_months, monthly_amount, auto_record, min_class_duration_minutes, tenant_id)
         VALUES ($1, $2, $3, $4, $5, $6, $7, true, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18) RETURNING *`,
        [name, resolvedCourseId, resolvedLanguageId || null, resolvedLevelId || null,
         start_date, effectiveEndDate, max_students || 30, roomCode, chatRoomCode,
         total_classes || 0, planCheck.price, is_demo_batch || false, description || null, planCheck.payment_months,
         planCheck.monthly_amount, auto_record === undefined ? true : Boolean(auto_record),
         min_class_duration_minutes || 0, tenant]
      );
    } else if (hasRoomCodes && hasLangLevel && hasPaymentFields) {
      insertResult = await client.query(
        `INSERT INTO batches (name, course_id, language_id, level_id, start_date, end_date, max_students, is_active, room_code, chat_room_code, total_classes, price, is_demo_batch, description, payment_months, min_class_duration_minutes, tenant_id)
         VALUES ($1, $2, $3, $4, $5, $6, $7, true, $8, $9, $10, $11, $12, $13, $14, $15, $16) RETURNING *`,
        [name, resolvedCourseId, resolvedLanguageId || null, resolvedLevelId || null,
         start_date, effectiveEndDate, max_students || 30, roomCode, chatRoomCode,
         total_classes || 0, planCheck.price, is_demo_batch || false, description || null, planCheck.payment_months,
         min_class_duration_minutes || 0, tenant]
      );
    } else if (hasRoomCodes && hasLangLevel) {
      insertResult = await client.query(
        `INSERT INTO batches (name, course_id, language_id, level_id, start_date, end_date, max_students, is_active, room_code, chat_room_code, tenant_id)
         VALUES ($1, $2, $3, $4, $5, $6, $7, true, $8, $9, $10) RETURNING *`,
        [name, resolvedCourseId, resolvedLanguageId || null, resolvedLevelId || null,
         start_date, effectiveEndDate, max_students || 30, roomCode, chatRoomCode, tenant]
      );
    } else if (hasRoomCodes) {
      insertResult = await client.query(
        `INSERT INTO batches (name, course_id, start_date, end_date, max_students, is_active, room_code, chat_room_code, tenant_id)
         VALUES ($1, $2, $3, $4, $5, true, $6, $7, $8) RETURNING *`,
        [name, resolvedCourseId, start_date, effectiveEndDate, max_students || 30, roomCode, chatRoomCode, tenant]
      );
    } else {
      insertResult = await client.query(
        `INSERT INTO batches (name, course_id, start_date, end_date, max_students, is_active, tenant_id)
         VALUES ($1, $2, $3, $4, $5, true, $6) RETURNING *`,
        [name, resolvedCourseId, start_date, effectiveEndDate, max_students || 30, tenant]
      );
    }

    const newBatch = insertResult.rows[0];

    // If teacher_id provided, assign teacher immediately
    const teacherToAssign = teacher_id || req.body.teacher_id;
    if (teacherToAssign) {
      const teacherCheck = await client.query(
        'SELECT id FROM users WHERE id = $1 AND role = $2 AND tenant_id = $3',
        [teacherToAssign, 'teacher', tenant]
      );
      if (teacherCheck.rows.length === 0) {
        throw new Error('Assigned teacher not found or invalid role');
      }
      await client.query(
        `INSERT INTO batch_teachers (batch_id, teacher_id, assigned_by, tenant_id)
         VALUES ($1, $2, $3, $4) ON CONFLICT DO NOTHING`,
        [newBatch.id, teacherToAssign, req.user.id, tenant]
      );
    }

    await client.query('COMMIT');

    cache.invalidateTenant(tenant, 'batches:'); // Invalidate list and any single-batch cache
    res.status(201).json({ message: 'Batch created successfully', batch: newBatch });
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    console.error('Create batch error:', error);
    if (error.code === '23505') {
      return res.status(400).json({ error: 'A batch with this name already exists for this course' });
    }
    res.status(500).json({ error: error.message || 'Server error' });
  } finally {
    client.release();
  }
};

// Update batch
exports.updateBatch = async (req, res) => {
  try {
    const { id } = req.params;
    const {
      name, start_date, end_date, max_students, is_active,
      price, monthly_amount, payment_months, total_classes, description, auto_record,
    } = req.body;
    const tenantId = tenantIdOf(req.user);

    const existingRes = await pool.query(
      `SELECT is_demo_batch, start_date, end_date, price, monthly_amount, payment_months, total_classes
         FROM batches WHERE id = $1 AND tenant_id = $2 AND deleted_at IS NULL`,
      [id, tenantId]
    );
    if (existingRes.rows.length === 0) {
      return res.status(404).json({ error: 'Batch not found' });
    }
    const existing = existingRes.rows[0];
    const effectiveStart = start_date ? new Date(start_date) : new Date(existing.start_date);
    const effectiveEnd = end_date ? new Date(end_date) : (existing.end_date ? new Date(existing.end_date) : null);

    // Validate dates if provided
    if (effectiveEnd && effectiveStart >= effectiveEnd) {
      return res.status(400).json({ error: 'End date must be after start date' });
    }

    // For demo batches, enforce 48-hour max duration
    if (existing.is_demo_batch && (start_date || end_date) && effectiveEnd) {
      const diffHours = (effectiveEnd.getTime() - effectiveStart.getTime()) / (1000 * 60 * 60);
      if (diffHours > 48) {
        return res.status(400).json({
          error: 'Demo batches cannot exceed 48 hours in duration. Please select an end date within 48 hours of the start date.',
        });
      }
    }

    // Validate monthly pricing & division rules whenever pricing/dates change.
    // Note: updating batches.price ONLY affects new future enrollments; existing
    // enrolled students preserve their locked contract price in batch_students.total_course_price.
    let nextPrice = null;
    let nextMonthlyAmount = null;
    let nextPaymentMonths = null;
    if (price !== undefined || monthly_amount !== undefined || payment_months !== undefined || start_date || end_date) {
      const candidatePrice = price !== undefined ? price : existing.price;
      const candidateMonthly = monthly_amount !== undefined
        ? monthly_amount
        : (payment_months !== undefined && Number(payment_months) === 0 ? 0 : (price !== undefined && Number(existing.payment_months || 0) === 0 ? 0 : existing.monthly_amount));
      const candidateMonths = payment_months !== undefined ? payment_months : (monthly_amount !== undefined ? 0 : existing.payment_months);
      const planCheck = validateBatchMonthlyPlan({
        price: candidatePrice,
        monthlyAmount: candidateMonthly,
        paymentMonths: candidateMonths,
        startDate: effectiveStart,
        endDate: effectiveEnd,
        isDemoBatch: Boolean(existing.is_demo_batch),
      });
      if (!planCheck.ok) {
        return res.status(400).json({ error: planCheck.error, field: 'monthly_amount' });
      }
      if (price !== undefined) nextPrice = planCheck.price;
      if (monthly_amount !== undefined || payment_months !== undefined || price !== undefined) {
        nextMonthlyAmount = planCheck.monthly_amount;
        nextPaymentMonths = planCheck.payment_months;
      }
    }

    const result = await pool.query(`
      UPDATE batches
      SET 
        name = COALESCE($1, name),
        start_date = COALESCE($2, start_date),
        end_date = COALESCE($3, end_date),
        max_students = COALESCE($4, max_students),
        is_active = COALESCE($5, is_active),
        price = COALESCE($6, price),
        monthly_amount = COALESCE($7, monthly_amount),
        payment_months = COALESCE($8, payment_months),
        total_classes = COALESCE($9, total_classes),
        description = COALESCE($10, description),
        auto_record = COALESCE($11, auto_record),
        updated_at = CURRENT_TIMESTAMP
      WHERE id = $12 AND tenant_id = $13
      RETURNING *
    `, [
      name ?? null,
      start_date ?? null,
      end_date ?? null,
      max_students ?? null,
      is_active ?? null,
      nextPrice,
      nextMonthlyAmount,
      nextPaymentMonths,
      total_classes !== undefined ? (parseInt(total_classes, 10) || null) : null,
      description ?? null,
      auto_record === undefined ? null : Boolean(auto_record),
      id,
      tenantId,
    ]);
    
    if (result.rows.length === 0) {
      return res.status(404).json({ error: 'Batch not found' });
    }

    // If batch is being deactivated, cancel all scheduled/live classes
    // and invalidate per-student caches so dashboards update immediately
    if (is_active === false || is_active === 'false') {
      const cancelResult = await pool.query(
        `UPDATE live_classes
         SET status = 'cancelled'
         WHERE batch_id = $1
           AND status IN ('scheduled', 'live')
         RETURNING id`,
        [id]
      );
      if (cancelResult.rows.length > 0) {
        console.log(`🚫 Batch ${id} deactivated — cancelled ${cancelResult.rows.length} scheduled/live class(es)`);
        
        // Terminate any classroom watching these classes. The default namespace's
        // `class-{id}` room is the only channel the embedded plugNmeet UI listens
        // on (the former '/meeting' namespace is gone).
        const { getIo } = require('../utils/socketInstance');
        const io = getIo();
        if (io) {
          for (const cls of cancelResult.rows) {
            io.to(`class-${cls.id}`).emit('class-ended', {
              classId: cls.id,
              reason: 'batch_deactivated',
              message: 'This class was cancelled because the batch was deactivated.',
              ended_at: new Date().toISOString(),
            });
          }
        }
      }
      // Invalidate per-student caches so their dashboards reflect the change
      const studentsRes = await pool.query(
        'SELECT student_id FROM batch_students WHERE batch_id = $1 AND status = $2',
        [id, 'active']
      );
      for (const s of studentsRes.rows) {
        cache.invalidate(`student-batches:${s.student_id}`);
        cache.invalidate(`my-classes:${s.student_id}`);
      }
    }
    
    cache.invalidateTenant(req.user.tenant_id, 'batches:'); // Invalidate list and single-batch cache
    res.json({ 
      message: 'Batch updated successfully',
      batch: result.rows[0] 
    });
  } catch (error) {
    console.error('Update batch error:', error);
    res.status(500).json({ error: 'Server error' });
  }
};

// Delete batch
exports.deleteBatch = async (req, res) => {
  try {
    const { id } = req.params;
    
    // Check if batch has students
    const studentCheck = await pool.query(
      'SELECT COUNT(*) as count FROM batch_students WHERE batch_id = $1',
      [id]
    );
    
    if (parseInt(studentCheck.rows[0].count) > 0) {
      return res.status(400).json({ 
        error: 'Cannot delete batch with enrolled students. Please remove students first.' 
      });
    }
    
    const result = await pool.query(
      'UPDATE batches SET deleted_at = CURRENT_TIMESTAMP, is_active = false WHERE id = $1 AND tenant_id = $2 AND deleted_at IS NULL RETURNING id',
      [id, tenantIdOf(req.user)]
    );
    
    if (result.rows.length === 0) {
      return res.status(404).json({ error: 'Batch not found or already deleted' });
    }
    
    cache.invalidateTenant(req.user.tenant_id, 'batches:');
    res.json({ message: 'Batch deleted successfully' });
  } catch (error) {
    console.error('Delete batch error:', error);
    res.status(500).json({ error: 'Server error' });
  }
};

// Get batch statistics
exports.getBatchStats = async (req, res) => {
  try {
    const { id } = req.params;

    // Channel Partner visibility: only see assigned batches
    if (req.user.role === 'channel_partner') {
      const assignmentRes = await pool.query(
        'SELECT 1 FROM channel_partner_batches WHERE partner_id = $1 AND batch_id = $2',
        [req.user.id, id]
      );
      if (assignmentRes.rows.length === 0) {
        return res.status(403).json({ error: 'Access denied. This batch is not assigned to you.' });
      }
    }

    const result = await pool.query(`
      SELECT
        b.id,
        b.name,
        b.start_date,
        b.end_date,
        b.max_students,
        b.is_active,
        c.title as course_title,
        c.language,
        c.level,
        (SELECT COUNT(*) FROM batch_students WHERE batch_id = b.id AND status = 'active') as active_students,
        (SELECT COUNT(*) FROM batch_students WHERE batch_id = b.id) as total_students,
        (SELECT COUNT(*) FROM batch_teachers WHERE batch_id = b.id) as total_teachers,
        (SELECT COUNT(*) FROM live_classes WHERE batch_id = b.id) as total_classes,
        (SELECT COUNT(*) FROM live_classes WHERE batch_id = b.id AND status = 'completed') as completed_classes,
        (SELECT COUNT(*) FROM live_classes WHERE batch_id = b.id AND status = 'scheduled' AND scheduled_at > NOW()) as upcoming_classes,
        (SELECT COUNT(*) FROM assignments WHERE batch_id = b.id) as total_assignments,
        (SELECT COUNT(*) FROM assignment_submissions ass
         JOIN assignments a ON ass.assignment_id = a.id
         WHERE a.batch_id = b.id AND ass.grade IS NULL) as pending_assignments,
        (SELECT COALESCE(AVG(progress), 0) FROM batch_students WHERE batch_id = b.id AND status = 'active') as avg_progress
      FROM batches b
      JOIN courses c ON b.course_id = c.id
      WHERE b.id = $1 AND b.tenant_id = $2 AND b.deleted_at IS NULL
    `, [id, tenantIdOf(req.user)]);

    if (result.rows.length === 0) {
      return res.status(404).json({ error: 'Batch not found' });
    }

    res.json({ stats: result.rows[0] });
  } catch (error) {
    console.error('Get batch stats error:', error);
    res.status(500).json({ error: 'Server error' });
  }
};

// ============================================
// TEACHER ASSIGNMENT
// ============================================

// Get batch teachers
exports.getBatchTeachers = async (req, res) => {
  try {
    const { id } = req.params;

    // Channel Partner visibility: only see assigned batches
    if (req.user.role === 'channel_partner') {
      const assignmentRes = await pool.query(
        'SELECT 1 FROM channel_partner_batches WHERE partner_id = $1 AND batch_id = $2',
        [req.user.id, id]
      );
      if (assignmentRes.rows.length === 0) {
        return res.status(403).json({ error: 'Access denied. This batch is not assigned to you.' });
      }
    }
    
    const result = await pool.query(`
      SELECT 
        u.id,
        u.name,
        u.email,
        bt.assigned_at,
        (SELECT name FROM users WHERE id = bt.assigned_by) as assigned_by_name
      FROM batch_teachers bt
      JOIN users u ON bt.teacher_id = u.id
      WHERE bt.batch_id = $1
      ORDER BY bt.assigned_at DESC
    `, [id]);

    const hideEmails = req.user.role === 'sub_admin' || req.user.role === 'channel_partner';

    const teachers = result.rows.map(t => ({
      ...t,
      email: hideEmails ? maskEmail(t.email, req.user.role) : t.email
    }));
    
    res.json({ teachers });
  } catch (error) {
    console.error('Get batch teachers error:', error);
    res.status(500).json({ error: 'Server error' });
  }
};

// Assign teacher to batch
exports.assignTeacher = async (req, res) => {
  try {
    const { id } = req.params;
    const { teacher_id } = req.body;
    
    console.log('Assign teacher request:', { batchId: id, body: req.body, teacher_id });
    
    if (!teacher_id) {
      return res.status(400).json({ error: 'Teacher ID is required' });
    }
    
    const tenantId = tenantIdOf(req.user);

    // Verify teacher exists, has the teacher role and belongs to this institute.
    const teacherCheck = await pool.query(
      'SELECT id, role FROM users WHERE id = $1 AND tenant_id = $2',
      [teacher_id, tenantId]
    );

    if (teacherCheck.rows.length === 0) {
      return res.status(404).json({ error: 'Teacher not found' });
    }
    
    if (teacherCheck.rows[0].role !== 'teacher') {
      return res.status(400).json({ error: 'User is not a teacher' });
    }

    const batchCheck = await pool.query(
      'SELECT 1 FROM batches WHERE id = $1 AND tenant_id = $2 AND deleted_at IS NULL',
      [id, tenantId]
    );
    if (batchCheck.rows.length === 0) {
      return res.status(404).json({ error: 'Batch not found' });
    }
    
    // Assign teacher
    const result = await pool.query(`
      INSERT INTO batch_teachers (batch_id, teacher_id, tenant_id, assigned_by)
      VALUES ($1, $2, $3, $4)
      RETURNING *
    `, [id, teacher_id, tenantId, req.user.id]);

    // The teacher's own cohort picker is cached per user, so an assignment that
    // does not drop the cache leaves them staring at an empty "Assigned Cohorts"
    // list for the whole TTL after being given the batch.
    cache.invalidateTenant(tenantId, 'batches:');

    res.status(201).json({ 
      message: 'Teacher assigned successfully',
      assignment: result.rows[0]
    });
  } catch (error) {
    console.error('Assign teacher error:', error);
    if (error.code === '23505') { // Unique constraint
      return res.status(400).json({ error: 'Teacher is already assigned to this batch' });
    }
    res.status(500).json({ error: 'Server error' });
  }
};

// Remove teacher from batch
exports.removeTeacher = async (req, res) => {
  try {
    const { id, teacher_id } = req.params;
    const tenantId = tenantIdOf(req.user);

    // Scoped to the caller's tenant: the DELETE used to match on (batch_id,
    // teacher_id) alone, so an admin who guessed another institute's batch id
    // could unassign that institute's teacher.
    const result = await pool.query(
      'DELETE FROM batch_teachers WHERE batch_id = $1 AND teacher_id = $2 AND tenant_id = $3 RETURNING *',
      [id, teacher_id, tenantId]
    );
    
    if (result.rows.length === 0) {
      return res.status(404).json({ error: 'Teacher assignment not found' });
    }

    cache.invalidateTenant(tenantId, 'batches:');

    res.json({ message: 'Teacher removed from batch successfully' });
  } catch (error) {
    console.error('Remove teacher error:', error);
    res.status(500).json({ error: 'Server error' });
  }
};

// Get teacher's batches — includes BOTH regular and demo batches
exports.getTeacherBatches = async (req, res) => {
  try {
    const { teacher_id } = req.params;

    // Was readable by any logged-in account, cross-tenant: the query had no
    // tenant predicate and no check that the caller IS the teacher (or teaches
    // with them). A teacher may see their own batches; a privileged user may
    // see any teacher's inside their own institute.
    const { tenantIdOf } = require('../middleware/scope');
    const isSelf = String(req.user.id) === String(teacher_id);
    if (!isSelf) {
      if (!['admin', 'sub_admin'].includes(req.user.role)) {
        return res.status(403).json({ error: 'Access denied', code: 'OUT_OF_SCOPE' });
      }
      const t = await pool.query('SELECT tenant_id FROM users WHERE id = $1', [teacher_id]);
      if (!t.rows.length || tenantIdOf(req.user) !== (Number(t.rows[0].tenant_id) || 1)) {
        return res.status(404).json({ error: 'Not found' });
      }
    }

    const result = await pool.query(`
      SELECT
        b.id,
        b.name,
        b.start_date,
        b.end_date,
        b.is_active,
        b.is_demo_batch,
        c.title as course_title,
        COALESCE(l.name, c.language) as language,
        COALESCE(cl.level, c.level) as level,
        bt.assigned_at,
        (SELECT COUNT(*) FROM batch_students WHERE batch_id = b.id AND status = 'active') as student_count
      FROM batch_teachers bt
      JOIN batches b ON bt.batch_id = b.id
      JOIN courses c ON b.course_id = c.id
      LEFT JOIN languages l ON COALESCE(b.language_id, c.language_id) = l.id
      LEFT JOIN course_levels cl ON COALESCE(b.level_id, c.level_id) = cl.id
      WHERE bt.teacher_id = $1
        AND b.is_active = true
        AND b.tenant_id = $2
      ORDER BY b.is_demo_batch ASC, b.start_date DESC
    `, [teacher_id, tenantIdOf(req.user)]);

    res.json({ batches: result.rows });
  } catch (error) {
    console.error('Get teacher batches error:', error);
    res.status(500).json({ error: 'Server error' });
  }
};

// ============================================
// STUDENT ASSIGNMENT
// ============================================

// Get batch students
exports.getBatchStudents = async (req, res) => {
  try {
    const { id } = req.params;
    const { status } = req.query;
    const { isPrivileged } = require('../middleware/scope');

    // Channel Partner visibility: only see assigned batches
    if (req.user.role === 'channel_partner') {
      const assignmentRes = await pool.query(
        'SELECT 1 FROM channel_partner_batches WHERE partner_id = $1 AND batch_id = $2',
        [req.user.id, id]
      );
      if (assignmentRes.rows.length === 0) {
        return res.status(403).json({ error: 'Access denied. This batch is not assigned to you.' });
      }
    }

    // Get batch info for price/total_classes reference
    const batchRes = await pool.query(
      'SELECT total_classes, price FROM batches WHERE id = $1 AND tenant_id = $2 AND deleted_at IS NULL',
      [id, tenantIdOf(req.user)]
    );
    // This used to fall back to `{ total_classes: 0, price: 0 }` and carry on, so
    // the roster query below still ran — the gate existed but gated nothing.
    if (batchRes.rows.length === 0) {
      return res.status(404).json({ error: 'Batch not found' });
    }
    const batch = batchRes.rows[0];

    let query = `
      SELECT
        u.id,
        u.name,
        u.email,
        u.roll_number,
        bs.id as batch_student_id,
        bs.enrolled_at,
        bs.progress,
        bs.status,
        bs.total_units,
        bs.remaining_units,
        bs.granted_units,
        bs.used_units,
        bs.payment_type,
        bs.payment_status,
        bs.total_course_price,
        bs.paid_amount,
        bs.pending_amount,
        bs.access_status,
        (SELECT name FROM users WHERE id = bs.enrolled_by) as enrolled_by_name,
        (SELECT COUNT(*) FROM class_unit_consumption WHERE batch_student_id = bs.id) as classes_consumed
      FROM batch_students bs
      JOIN users u ON bs.student_id = u.id
      WHERE bs.batch_id = $1
    `;

    const params = [id];

    if (status) {
      params.push(status);
      query += ` AND bs.status = $${params.length}`;
    }

    // Roster search / sort / paging, opt-in so the batch-details screen (which
    // renders the whole roster) keeps its current behaviour.
    const { parseListQuery, paginationBlock, likeParam } = require('../utils/listQuery');
    const rosterQuery = parseListQuery(req, {
      sortable: {
        name: 'u.name',
        enrolled_at: 'bs.enrolled_at',
        credits: 'bs.remaining_units',
        progress: 'bs.progress',
      },
      defaultSort: 'enrolled_at',
      defaultDir: 'desc',
    });

    if (rosterQuery.search) {
      params.push(likeParam(rosterQuery.search));
      // The roster's own filter box offers name / roll no / email, so paging
      // must match all three — a roll-number search that worked on the
      // client-filtered list returned nothing once the page was cut server-side.
      query += ` AND (u.name ILIKE $${params.length} OR u.email ILIKE $${params.length} OR u.roll_number ILIKE $${params.length})`;
    }

    query += ` ORDER BY ${rosterQuery.sortSql || 'bs.enrolled_at DESC'}`;

    let rosterTotal = null;
    if (rosterQuery.paged) {
      const counted = await pool.query(`SELECT COUNT(*)::int AS total FROM (${query}) counted`, params);
      rosterTotal = counted.rows[0].total;
      params.push(rosterQuery.limit);
      query += ` LIMIT $${params.length}`;
      params.push(rosterQuery.offset);
      query += ` OFFSET $${params.length}`;
    }

    const result = await pool.query(query, params);

    const isTeacherOrAdmin = req.user.role === 'admin' || req.user.role === 'teacher';
    const isSubAdminOrPartner = req.user.role === 'sub_admin' || req.user.role === 'channel_partner';

    const students = result.rows.map(s => {
      const totalUnits = s.total_units || 0;
      const remaining = s.remaining_units || 0;
      const granted = s.granted_units || totalUnits;
      const used = s.used_units || Math.max(0, granted - remaining);
      const totalPrice = parseFloat(s.total_course_price) || parseFloat(batch.price) || 0;
      const paid = parseFloat(s.paid_amount) || 0;
      const pending = parseFloat(s.pending_amount) || Math.max(0, totalPrice - paid);
      
      const mapped = {
        id: s.id,
        name: s.name,
        roll_number: s.roll_number ?? null,
        batch_student_id: s.batch_student_id,
        enrolled_at: s.enrolled_at,
        progress: s.progress,
        status: s.status,
      };

      // Credits are a teaching concern — "can this student still attend the
      // next class" — so a teacher keeps the unit ledger. Money is not. Price,
      // paid, pending and the dues lock go to admin and sub_admin only, and
      // are absent from the response rather than blanked, so the fee ledger
      // never crosses the wire to a teacher at all.
      if (isTeacherOrAdmin || isSubAdminOrPartner) {
        Object.assign(mapped, {
          total_units: s.total_units,
          remaining_units: s.remaining_units,
          granted_units: granted,
          used_units: used,
          enrolled_by_name: s.enrolled_by_name,
          classes_consumed: s.classes_consumed,
          batch_total_classes: batch.total_classes,
        });
      }
      if (isTeacherOrAdmin) {
        mapped.email = s.email;
      } else if (isSubAdminOrPartner) {
        mapped.email = maskEmail(s.email, req.user.role);
      }
      if (isPrivileged(req.user)) {
        Object.assign(mapped, {
          payment_type: s.payment_type,
          payment_status: s.payment_status,
          total_course_price: totalPrice,
          paid_amount: paid,
          pending_amount: pending,
          access_status: s.access_status,
          batch_price: batch.price,
        });
      }
      return mapped;
    });

    // Roster insight, one set of queries for the page. Narrowed to THIS cohort,
    // because a teacher reading batch X wants X's attendance and X's dues — not
    // the blend of every cohort the child is in. `id` is the batch the caller
    // has already been proved (requireBatchScope) to be allowed to read.
    if (String(req.query.with || '').split(',').includes('metrics') && students.length > 0) {
      const { studentMetrics } = require('../services/insights/metrics');
      const metrics = await studentMetrics(pool, tenantIdOf(req.user), students.map(s => s.id), { batchId: id });
      // Money is an office concern, not a teaching one. A teacher running a
      // cohort needs attendance, marks, credits and open doubts; the fee ledger
      // belongs to admin and sub_admin only. Stripped here rather than hidden
      // in the grid, so the figures never cross the wire.
      const maySeeMoney = isPrivileged(req.user);
      students.forEach(s => {
        const m = metrics.get(Number(s.id)) || null;
        if (m && !maySeeMoney) {
          delete m.dues;
          delete m.pending_amount;
        }
        s.metrics = m;
      });
    }

    const payload = { students };
    if (rosterQuery.paged) payload.pagination = paginationBlock(rosterQuery, rosterTotal);
    res.json(payload);
  } catch (error) {
    console.error('Get batch students error:', error);
    res.status(500).json({ error: 'Server error' });
  }
};

// Assign student to batch
exports.assignStudent = async (req, res) => {
  const { id } = req.params; // batch_id
  const { student_id } = req.body;

  try {
    // 1. Get batch details for initial config
    const bId = parseInt(id);
    const sId = parseInt(student_id);

    if (isNaN(bId) || isNaN(sId)) {
      return res.status(400).json({ error: 'Invalid batch_id or student_id' });
    }

    const tenantId = tenantIdOf(req.user);
    const batchDetails = await pool.query(
      'SELECT price, monthly_amount, payment_months, is_demo_batch, tenant_id FROM batches WHERE id = $1 AND tenant_id = $2 AND deleted_at IS NULL',
      [bId, tenantId]
    );

    if (batchDetails.rows.length === 0) {
      return res.status(404).json({ error: 'Batch not found' });
    }

    // The student and the batch must belong to the same institute. Without
    // this, an admin could attach a foreign student to their own batch (or
    // attach their student to a foreign batch) by guessing ids.
    const studentRes = await pool.query(
      'SELECT id FROM users WHERE id = $1 AND tenant_id = $2',
      [sId, tenantId]
    );
    if (studentRes.rows.length === 0) {
      return res.status(404).json({ error: 'Student not found' });
    }

    const batchInfo = batchDetails.rows[0];
    const totalPrice = parseFloat(batchInfo.price) || 0;
    const lockedMonths = parseInt(batchInfo.payment_months, 10) || 0;
    const lockedMonthly = parseFloat(batchInfo.monthly_amount) || 0;
    const isDemo = batchInfo.is_demo_batch;

    // 2./3. The skeleton upsert and the financial sync MUST share one client
    // transaction. Passing the pool here used to commit the upsert before the
    // sync started (a failed sync left a half-provisioned enrollment) and
    // released the service's SELECT ... FOR UPDATE lock after every statement,
    // letting a concurrent payment interleave with the recompute. With a real
    // client the lock now lives from BEGIN to COMMIT, and a sync failure rolls
    // the upsert back with it.
    const client = await pool.connect();
    let updatedBs;
    try {
      await client.query('BEGIN');

      // Perform basic UPSERT to ensure the record exists. Never overwrite an
      // already-paying student's locked contract price when batch price changes later.
      await client.query(`
        INSERT INTO batch_students
          (batch_id, student_id, tenant_id, enrolled_by, status, access_status, payment_status,
           total_course_price, locked_payment_months, locked_monthly_amount)
        VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
        ON CONFLICT (batch_id, student_id) DO UPDATE
          SET enrolled_by = EXCLUDED.enrolled_by,
              enrolled_at = CURRENT_TIMESTAMP,
              total_course_price = CASE
                WHEN COALESCE(batch_students.paid_amount, 0) <= 0 THEN EXCLUDED.total_course_price
                ELSE batch_students.total_course_price
              END,
              locked_payment_months = CASE
                WHEN COALESCE(batch_students.paid_amount, 0) <= 0 THEN EXCLUDED.locked_payment_months
                ELSE batch_students.locked_payment_months
              END,
              locked_monthly_amount = CASE
                WHEN COALESCE(batch_students.paid_amount, 0) <= 0 THEN EXCLUDED.locked_monthly_amount
                ELSE batch_students.locked_monthly_amount
              END,
              status = CASE WHEN batch_students.status = 'deactivated' THEN 'active' ELSE batch_students.status END
      `, [
        bId,
        sId,
        batchInfo.tenant_id,
        req.user.id,
        'active', // Admin assignment should always be active status
        isDemo ? 'active' : 'locked',
        isDemo ? 'completed' : 'pending',
        totalPrice,
        lockedMonths > 0 ? lockedMonths : null,
        lockedMonthly > 0 ? lockedMonthly : null,
      ]);

      // Synchronize using the central service. It deliberately does not open or
      // close a transaction when handed a client — this block owns the boundary.
      const financialSyncService = require('../services/financialSyncService');
      console.log(`   → Triggering sync for batch ${bId} student ${sId}`);
      updatedBs = await financialSyncService.syncStudentFinancials(client, bId, sId);

      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK').catch(() => {});
      throw error;
    } finally {
      client.release();
    }

    console.log(`   → Sync complete: status=${updatedBs.status}, remaining=${updatedBs.remaining_units}`);

    res.status(201).json({
      message: 'Student assigned successfully',
      assignment: updatedBs
    });
  } catch (error) {
    console.error('Assign student error:', error);
    res.status(500).json({ 
      error: 'Server error', 
      details: error.message,
      code: error.code
    });
  }
};

// Remove student from batch with full synchronization
exports.removeStudent = async (req, res) => {
  try {
    const { id, student_id } = req.params;
    const { reason } = req.query;

    const owned = await pool.query(
      'SELECT 1 FROM batches WHERE id = $1 AND tenant_id = $2 AND deleted_at IS NULL',
      [parseInt(id), tenantIdOf(req.user)]
    );
    if (owned.rows.length === 0) {
      return res.status(404).json({ error: 'Batch not found' });
    }
    
    // Use the platform sync service for safe removal with archiving
    const result = await platformSync.removeStudentFromBatchWithSync(
      parseInt(id),
      parseInt(student_id),
      req.user?.id || null,
      reason || 'Removed by admin/teacher'
    );
    
    res.json({ 
      message: 'Student removed from batch successfully',
      archived: result.enrollmentArchived
    });
  } catch (error) {
    console.error('Remove student error:', error);
    if (error.message === 'Student not enrolled in this batch') {
      return res.status(404).json({ error: error.message });
    }
    res.status(500).json({ error: 'Server error' });
  }
};

// Update student progress/status
exports.updateStudentProgress = async (req, res) => {
  try {
    const { id, student_id } = req.params;
    const { progress, status } = req.body;
    
    const result = await pool.query(`
      UPDATE batch_students
      SET
        progress = COALESCE($1, progress),
        status = COALESCE($2, status)
      WHERE batch_id = $3 AND student_id = $4 AND tenant_id = $5
      RETURNING *
    `, [progress, status, id, student_id, tenantIdOf(req.user)]);
    
    if (result.rows.length === 0) {
      return res.status(404).json({ error: 'Student assignment not found' });
    }
    
    res.json({ 
      message: 'Student progress updated successfully',
      assignment: result.rows[0]
    });
  } catch (error) {
    console.error('Update student progress error:', error);
    res.status(500).json({ error: 'Server error' });
  }
};

// Update student units (admin only) — add or reduce units manually
exports.updateStudentUnits = async (req, res) => {
  const client = await pool.connect();
  try {
    const { id: batch_id, student_id } = req.params;
    const { units_delta, notes } = req.body; // units_delta: positive = add, negative = reduce

    if (units_delta === undefined || units_delta === null) {
      return res.status(400).json({ error: 'units_delta is required' });
    }

    const delta = parseInt(units_delta, 10);
    if (isNaN(delta) || delta === 0) {
      return res.status(400).json({ error: 'units_delta must be a non-zero integer' });
    }

    await client.query('BEGIN');

    // Lock the row
    const bsRes = await client.query(
      `SELECT bs.*, b.total_classes, b.price
       FROM batch_students bs
       JOIN batches b ON bs.batch_id = b.id
       WHERE bs.batch_id = $1 AND bs.student_id = $2
         AND bs.tenant_id = $3 AND b.tenant_id = $3
       FOR UPDATE`,
      [batch_id, student_id, tenantIdOf(req.user)]
    );

    if (bsRes.rows.length === 0) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: 'Student enrollment not found' });
    }

    const bs = bsRes.rows[0];

    // A credit correction is not money: writing a ₹0 'completed' row into
    // `payments` inflated completed-payment counts and was silently undone by
    // the next financial sync. It belongs in the adjustments ledger.
    await client.query(
      `INSERT INTO unit_adjustments (batch_id, student_id, tenant_id, delta_units, reason, adjusted_by)
       VALUES ($1, $2, $3, $4, $5, $6)`,
      [batch_id, student_id, bs.tenant_id, delta,
        notes || (delta > 0 ? 'Admin manual unit addition' : 'Admin manual unit reduction'),
        req.user.id]
    );

    // Now use the central sync service to compute the truth from the ledger
    const { syncStudentFinancials } = require('../services/financialSyncService');
    const updatedBs = await syncStudentFinancials(client, batch_id, student_id);

    await client.query('COMMIT');

    res.json({
      success: true,
      message: delta > 0 ? `Added ${delta} units` : `Reduced ${Math.abs(delta)} units`,
      previous_granted: bs.granted_units || bs.total_units || 0,
      previous_remaining: bs.remaining_units || 0,
      units_delta: delta,
      new_granted: updatedBs.granted_units,
      new_total: updatedBs.total_units,
      new_remaining: updatedBs.remaining_units,
      used_units: updatedBs.used_units,
      access_status: updatedBs.access_status,
    });
  } catch (error) {
    await client.query('ROLLBACK');
    console.error('Update student units error:', error);
    res.status(500).json({ error: 'Server error' });
  } finally {
    client.release();
  }
};

// Get student's batches
exports.getStudentBatches = async (req, res) => {
  try {
    const { student_id } = req.params;
    const { status } = req.query;

    // Cache unfiltered list per student — invalidated on unit deduction, payment, or batch change.
    // TTL 60s: short enough to reflect changes quickly, long enough to absorb dashboard polls.
    const cacheKey = status ? null : `student-batches:${student_id}`;
    if (cacheKey) {
      const hit = cache.get(cacheKey);
      if (hit) return res.json(hit);
    }

    let query = `
      SELECT
        b.id,
        b.name,
        b.start_date,
        b.end_date,
        b.is_active,
        b.is_demo_batch,
        b.total_classes,
        b.price,
        b.payment_months,
        b.monthly_amount,
        b.auto_record,
        c.title as course_title,
        COALESCE(l.name, c.language) as language,
        COALESCE(cl.level, c.level) as level,
        bs.id as batch_student_id,
        bs.enrolled_at,
        bs.progress,
        bs.status,
        bs.total_units,
        bs.remaining_units,
        bs.granted_units,
        bs.used_units,
        bs.payment_type,
        bs.payment_status,
        bs.total_course_price,
        bs.locked_payment_months,
        bs.locked_monthly_amount,
        bs.paid_amount,
        bs.pending_amount,
        bs.access_status,
        (SELECT json_agg(json_build_object('id', u.id, 'name', u.name))
         FROM batch_teachers bt
         JOIN users u ON bt.teacher_id = u.id
         WHERE bt.batch_id = b.id) as teachers
      FROM batch_students bs
      JOIN batches b ON bs.batch_id = b.id
      JOIN courses c ON b.course_id = c.id
      LEFT JOIN languages l ON COALESCE(b.language_id, c.language_id) = l.id
      LEFT JOIN course_levels cl ON COALESCE(b.level_id, c.level_id) = cl.id
      WHERE bs.student_id = $1
        AND bs.status NOT IN ('dropped')
    `;

    const params = [student_id];

    if (status) {
      params.push(status);
      query += ` AND bs.status = $${params.length}`;
    }

    query += ' ORDER BY b.start_date DESC';

    const result = await pool.query(query, params);
    const payload = { batches: result.rows };

    if (cacheKey) cache.set(cacheKey, payload, 60);
    res.json(payload);
  } catch (error) {
    console.error('Get student batches error:', error);
    res.status(500).json({ error: 'Server error' });
  }
};
// Get available batches for enrollment (Student/Public)
exports.getAvailableBatches = async (req, res) => {
  try {
    const { language, level, search } = req.query;
    const userId = req.user ? req.user.id : null;
    const tenantId = tenantIdOf(req.user);
    const { batchVisibilitySql, isPrivileged } = require('../middleware/scope');

    const params = [tenantId];

    // This is the student-facing "upcoming batches" catalogue, so a student's
    // not-yet-enrolled batches are the entire point and stay visible. Staff are
    // not its audience: a teacher or partner gets only their own batches, never
    // a colleague's.
    const isStudentAudience = req.user.role === 'student' || req.user.is_demo;
    const staffScope = (!isPrivileged(req.user) && !isStudentAudience)
      ? batchVisibilitySql(req.user, 'b', params)
      : '';

    // Exclude batches the logged-in student is already enrolled in
    let enrolledExclusion = '';
    if (userId) {
      params.push(userId);
      enrolledExclusion = `
        AND b.id NOT IN (
          SELECT batch_id FROM batch_students
          WHERE student_id = $${params.length} AND status = 'active'
            AND tenant_id = $1
        )
      `;
    }

    // "Upcoming Batches" = batches that haven't started yet (start_date > NOW)
    // This excludes live batches (already in progress) from the "Upcoming" section
    let query = `
      SELECT
        b.id,
        b.name,
        b.start_date,
        b.end_date,
        b.max_students,
        b.total_classes,
        b.price,
        b.is_demo_batch,
        b.payment_months,
        b.monthly_amount,
        b.auto_record,
        c.title as course_title,
        COALESCE(l.name, c.language) as language,
        COALESCE(cl.level, c.level) as level,
        c.description as course_description,
        (SELECT COUNT(*) FROM batch_students WHERE batch_id = b.id AND status = 'active') as enrolled_count,
        (SELECT json_agg(json_build_object('id', u.id, 'name', u.name))
         FROM batch_teachers bt
         JOIN users u ON bt.teacher_id = u.id
         WHERE bt.batch_id = b.id) as teachers
      FROM batches b
      JOIN courses c ON b.course_id = c.id
      LEFT JOIN languages l ON COALESCE(b.language_id, c.language_id) = l.id
      LEFT JOIN course_levels cl ON COALESCE(b.level_id, c.level_id) = cl.id
      WHERE b.is_active = true
        AND b.deleted_at IS NULL
        AND b.is_demo_batch = false
        AND c.is_published = true
        AND b.tenant_id = $1
        AND b.start_date > NOW()
        ${enrolledExclusion}
        ${staffScope}
    `;

    if (language) {
      params.push(language);
      query += ` AND (c.language = $${params.length} OR l.name = $${params.length})`;
    }

    if (level) {
      params.push(level);
      query += ` AND (c.level = $${params.length} OR cl.level = $${params.length})`;
    }

    if (search) {
      params.push(`%${search}%`);
      query += ` AND (b.name ILIKE $${params.length} OR c.title ILIKE $${params.length} OR COALESCE(l.name, c.language) ILIKE $${params.length})`;
    }

    query += ' ORDER BY b.start_date ASC';

    const result = await pool.query(query, params);

    const batches = result.rows.map(batch => ({
      ...batch,
      is_enrolled: false, // all returned batches are not enrolled by definition
      spots_available: batch.max_students - parseInt(batch.enrolled_count)
    }));

    res.json({ batches });
  } catch (error) {
    console.error('Get available batches error:', error);
    res.status(500).json({ error: 'Server error' });
  }
};

// Get live batches for enrollment (Student/Public) - batches currently running that students can join
exports.getLiveBatches = async (req, res) => {
  try {
    const { language, level, search } = req.query;
    const userId = req.user ? req.user.id : null;
    const tenantId = tenantIdOf(req.user);
    const { batchVisibilitySql, isPrivileged } = require('../middleware/scope');

    const params = [tenantId];

    // Same rule as /available: students browse it, staff only get their own.
    const isStudentAudience = req.user.role === 'student' || req.user.is_demo;
    const staffScope = (!isPrivileged(req.user) && !isStudentAudience)
      ? batchVisibilitySql(req.user, 'b', params)
      : '';

    // Exclude batches the logged-in student is already enrolled in
    let enrolledExclusion = '';
    if (userId) {
      params.push(userId);
      enrolledExclusion = `
        AND b.id NOT IN (
          SELECT batch_id FROM batch_students
          WHERE student_id = $${params.length} AND status = 'active'
            AND tenant_id = $1
        )
      `;
    }

    // Live batches: start_date <= NOW() AND (end_date > NOW() OR end_date IS NULL)
    // Also include upcoming batches that start within 7 days
    const query = `
      SELECT
        b.id,
        b.name,
        b.start_date,
        b.end_date,
        b.max_students,
        b.total_classes,
        b.price,
        b.is_demo_batch,
        b.payment_months,
        b.is_active as batch_status,
        c.title as course_title,
        COALESCE(l.name, c.language) as language,
        COALESCE(cl.level, c.level) as level,
        c.description as course_description,
        (SELECT COUNT(*) FROM batch_students WHERE batch_id = b.id AND status = 'active') as enrolled_count,
        (SELECT json_agg(json_build_object('id', u.id, 'name', u.name))
         FROM batch_teachers bt
         JOIN users u ON bt.teacher_id = u.id
         WHERE bt.batch_id = b.id) as teachers
      FROM batches b
      JOIN courses c ON b.course_id = c.id
      LEFT JOIN languages l ON COALESCE(b.language_id, c.language_id) = l.id
      LEFT JOIN course_levels cl ON COALESCE(b.level_id, c.level_id) = cl.id
      WHERE b.is_active = true
        AND b.deleted_at IS NULL
        AND (b.is_demo_batch = false OR b.is_demo_batch IS NULL)
        AND c.is_published = true
        AND b.tenant_id = $1
        AND (
          (b.start_date <= NOW() AND (b.end_date > NOW() OR b.end_date IS NULL))
          OR (b.start_date > NOW() AND b.start_date <= NOW() + INTERVAL '7 days')
        )
        ${enrolledExclusion}
        ${staffScope}
      ORDER BY 
        CASE 
          WHEN b.start_date <= NOW() THEN 0
          ELSE 1
        END,
        b.start_date ASC
    `;

    const result = await pool.query(query, params);

    const batches = result.rows.map(batch => ({
      ...batch,
      is_enrolled: false,
      spots_available: Math.max(0, (batch.max_students || 999) - parseInt(batch.enrolled_count || 0))
    }));

    console.log(`📚 Live batches query returned ${batches.length} batches for user ${userId}`);

    res.json({ batches });
  } catch (error) {
    console.error('Get live batches error:', error);
    res.status(500).json({ error: 'Server error' });
  }
};

// ============================================
// BATCH ANALYTICS
// ============================================

// Get batch analytics (admin only)
exports.getBatchAnalytics = async (req, res) => {
  try {
    const { id } = req.params;
    const tenantId = tenantIdOf(req.user);

    const batchTenant = await pool.query(
      'SELECT 1 FROM batches WHERE id = $1 AND tenant_id = $2 AND deleted_at IS NULL',
      [id, tenantId]
    );
    if (batchTenant.rows.length === 0) {
      return res.status(404).json({ error: 'Batch not found' });
    }

    // Channel Partners can only see analytics if assigned to this batch
    if (req.user.role === 'channel_partner') {
      const cpCheck = await pool.query(
        'SELECT 1 FROM channel_partner_batches WHERE partner_id = $1 AND batch_id = $2 AND tenant_id = $3',
        [req.user.id, id, tenantId]
      );
      if (cpCheck.rows.length === 0) {
        return res.status(403).json({ error: 'Access denied. Detailed analytics are restricted for your role.' });
      }
    }
    
    const analytics = await pool.query(
      `SELECT
        COUNT(lc.id) as total_classes,
        SUM(COALESCE(lc.duration, 0)) as total_duration_minutes,
        AVG(COALESCE(lc.duration, 0)) as avg_duration,
        COUNT(CASE WHEN lc.status = 'completed' THEN 1 END) as completed_classes,
        COUNT(CASE WHEN lc.status = 'scheduled' THEN 1 END) as scheduled_classes,
        COUNT(CASE WHEN cr.id IS NOT NULL THEN 1 END) as recorded_classes,
        (SELECT COUNT(*) FROM batch_students WHERE batch_id = $1 AND status = 'active') as active_students
      FROM live_classes lc
      LEFT JOIN class_recordings cr ON cr.class_id = lc.id
      WHERE lc.batch_id = $1`,
      [id]
    );

    // Per-student attendance stats: classes attended, total hours, join/leave times
    const studentStats = await pool.query(
      `SELECT
        u.id as student_id,
        u.name as student_name,
        u.email as student_email,
        bs.status as enrollment_status,
        COUNT(DISTINCT cp.class_id) as classes_attended,
        ROUND(
          SUM(
            EXTRACT(EPOCH FROM (COALESCE(cp.left_at, cp.joined_at + INTERVAL '1 hour') - cp.joined_at)) / 3600
          )::numeric, 1
        ) as total_hours,
        json_agg(
          json_build_object(
            'class_id', lc.id,
            'class_title', lc.title,
            'joined_at', cp.joined_at,
            'left_at', cp.left_at,
            'scheduled_at', lc.scheduled_at
          ) ORDER BY lc.scheduled_at DESC
        ) FILTER (WHERE cp.class_id IS NOT NULL) as class_sessions
      FROM batch_students bs
      JOIN users u ON bs.student_id = u.id
      LEFT JOIN class_participants cp ON cp.user_id = u.id
      LEFT JOIN live_classes lc ON cp.class_id = lc.id AND lc.batch_id = $1
      WHERE bs.batch_id = $1
      GROUP BY u.id, u.name, u.email, bs.status
      ORDER BY u.name`,
      [id]
    );

    // Get ALL recordings for this batch (last 20) — local VPS storage only
    const recordings = await pool.query(
      `SELECT cr.id, cr.class_id, cr.file_name, cr.file_path,
              cr.duration, cr.file_size, cr.created_at,
              lc.title as class_title, lc.scheduled_at
       FROM class_recordings cr
       JOIN live_classes lc ON cr.class_id = lc.id
       WHERE lc.batch_id = $1
         AND cr.file_path IS NOT NULL
       ORDER BY lc.scheduled_at DESC
       LIMIT 20`,
      [id]
    );

    const backendUrl = process.env.BACKEND_URL || 'http://localhost:5001';

    const formattedRecordings = recordings.rows.map(r => {
      const rel = r.file_path || r.file_name;
      const streamUrl = rel ? `${backendUrl}/class-recordings/${rel}` : null;
      return {
        id: r.id,
        class_id: r.class_id,
        class_title: r.class_title,
        scheduled_at: r.scheduled_at,
        duration: r.duration,
        created_at: r.created_at,
        stream_url: streamUrl,
        has_recording: !!streamUrl,
      };
    });
    
    const isPartner = req.user.role === 'channel_partner';
    
    res.json({ 
      analytics: isPartner ? {
        total_classes: analytics.rows[0]?.total_classes || 0,
        completed_classes: analytics.rows[0]?.completed_classes || 0,
        scheduled_classes: analytics.rows[0]?.scheduled_classes || 0,
        active_students: analytics.rows[0]?.active_students || 0
      } : analytics.rows[0],
      student_stats: isPartner ? [] : studentStats.rows,
      recordings: isPartner ? [] : formattedRecordings
    });
  } catch (error) {
    console.error('Get batch analytics error:', error);
    res.status(500).json({ error: 'Server error' });
  }
};

// ============================================
// VISUAL ATTENDANCE REGISTER (POLISH 1)
// ============================================

exports.getBatchAttendanceRegister = async (req, res) => {
  try {
    const { id } = req.params;
    let { month } = req.query; // format: 'YYYY-MM', e.g. '2026-10'
    if (!month) {
      const now = new Date();
      month = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`;
    }

    const [yearStr, monthStr] = month.split('-');
    const year = parseInt(yearStr, 10);
    const monthNum = parseInt(monthStr, 10);
    const startDate = new Date(Date.UTC(year, monthNum - 1, 1, 0, 0, 0));
    const endDate = new Date(Date.UTC(year, monthNum, 1, 0, 0, 0));

    // 1. Fetch batch info
    const batchRes = await pool.query(
      `SELECT b.id, b.name, b.start_date, b.end_date, c.title as course_title
       FROM batches b
       JOIN courses c ON b.course_id = c.id
       WHERE b.id = $1`,
      [id]
    );
    if (batchRes.rows.length === 0) {
      return res.status(404).json({ error: 'Batch not found' });
    }
    const batch = batchRes.rows[0];

    // 2. Fetch enrolled students in this batch
    const studentsRes = await pool.query(
      `SELECT u.id, u.name, u.email, u.phone, bs.enrolled_at, bs.status
       FROM batch_students bs
       JOIN users u ON bs.student_id = u.id
       WHERE bs.batch_id = $1 AND bs.status IN ('active', 'completed', 'deactivated')
       ORDER BY u.name ASC`,
      [id]
    );

    // 3. Fetch all live classes for this batch in this month
    const classesRes = await pool.query(
      `SELECT lc.id, lc.title, lc.scheduled_at, lc.duration, lc.status,
              lc.actual_duration_minutes, u.name as instructor_name
       FROM live_classes lc
       LEFT JOIN users u ON lc.instructor_id = u.id
       WHERE lc.batch_id = $1
         AND lc.scheduled_at >= $2
         AND lc.scheduled_at < $3
       ORDER BY lc.scheduled_at ASC`,
      [id, startDate, endDate]
    );

    const classIds = classesRes.rows.map(c => c.id);

    // 4. Fetch participant records for these classes
    let participantRows = [];
    if (classIds.length > 0) {
      const pRes = await pool.query(
        `SELECT cp.class_id, cp.user_id, cp.joined_at, cp.left_at,
                cp.status, cp.duration_minutes, cp.notes
         FROM class_participants cp
         WHERE cp.class_id = ANY($1::int[])`,
        [classIds]
      );
      participantRows = pRes.rows;
    }

    // Build participant lookup: `${class_id}_${user_id}`
    const partMap = new Map();
    participantRows.forEach(p => {
      partMap.set(`${p.class_id}_${p.user_id}`, p);
    });

    // 5. Build students attendance matrix
    const students = studentsRes.rows.map(s => {
      let presentCount = 0;
      let lateCount = 0;
      let absentCount = 0;
      const records = {};

      classesRes.rows.forEach(cls => {
        const record = partMap.get(`${cls.id}_${s.id}`);
        const classDate = new Date(cls.scheduled_at);
        const enrolledDate = s.enrolled_at ? new Date(s.enrolled_at) : null;

        // If class was held before student enrolled, marked not applicable
        if (enrolledDate && enrolledDate > new Date(classDate.getTime() + 86400000)) {
          records[cls.id] = { status: 'na', label: '—' };
          return;
        }

        if (record) {
          let st = record.status || 'present';
          if (record.joined_at && !record.status) {
            const joinedTime = new Date(record.joined_at);
            const diffMin = (joinedTime - classDate) / (1000 * 60);
            if (diffMin > 10) st = 'late';
          }

          if (st === 'late') {
            lateCount++;
            presentCount++;
          } else if (st === 'absent') {
            absentCount++;
          } else {
            presentCount++;
            st = 'present';
          }

          records[cls.id] = {
            status: st,
            joined_at: record.joined_at,
            left_at: record.left_at,
            duration_minutes: record.duration_minutes || (record.left_at ? Math.round((new Date(record.left_at) - new Date(record.joined_at)) / 60000) : cls.duration || 60),
            notes: record.notes || ''
          };
        } else {
          const isPast = cls.status === 'completed' || new Date(cls.scheduled_at) < new Date();
          if (isPast) {
            absentCount++;
            records[cls.id] = { status: 'absent' };
          } else {
            records[cls.id] = { status: 'scheduled' };
          }
        }
      });

      const totalApplicableClasses = classesRes.rows.filter(c => {
        const r = records[c.id];
        return r && r.status !== 'na' && r.status !== 'scheduled';
      }).length;

      const attendancePct = totalApplicableClasses > 0
        ? Math.round((presentCount / totalApplicableClasses) * 1000) / 10
        : 100;

      return {
        id: s.id,
        name: s.name,
        email: s.email,
        phone: s.phone,
        status: s.status,
        records,
        present_count: presentCount,
        late_count: lateCount,
        absent_count: absentCount,
        total_applicable: totalApplicableClasses,
        attendance_percentage: attendancePct
      };
    });

    const totalHeld = classesRes.rows.filter(c => c.status === 'completed' || new Date(c.scheduled_at) < new Date()).length;
    const avgAttendance = students.length > 0
      ? Math.round((students.reduce((acc, st) => acc + st.attendance_percentage, 0) / students.length) * 10) / 10
      : 0;

    res.json({
      month,
      batch,
      classes: classesRes.rows,
      students,
      summary: {
        total_students: students.length,
        total_classes_scheduled: classesRes.rows.length,
        total_classes_held: totalHeld,
        average_attendance: avgAttendance
      }
    });
  } catch (error) {
    console.error('Get batch attendance register error:', error);
    res.status(500).json({ error: 'Server error loading attendance register' });
  }
};

exports.overrideAttendance = async (req, res) => {
  try {
    const { id, classId } = req.params;
    const { student_id, status, notes } = req.body;

    if (!student_id || !status) {
      return res.status(400).json({ error: 'student_id and status are required' });
    }
    const normStatus = String(status).toLowerCase();
    if (!['present', 'late', 'absent', 'excused'].includes(normStatus)) {
      return res.status(400).json({ error: 'status must be present, late, absent, or excused' });
    }

    const clsRes = await pool.query(
      'SELECT tenant_id FROM live_classes WHERE id = $1 AND batch_id = $2',
      [classId, id]
    );
    if (!clsRes.rows.length) {
      return res.status(404).json({ error: 'Class not found for this batch' });
    }
    const tenantId = Number(clsRes.rows[0].tenant_id) || 1;
    const attended = normStatus === 'present' || normStatus === 'late';

    await pool.query(
      `INSERT INTO class_participants (class_id, user_id, tenant_id, status, notes, joined_at)
       VALUES ($1, $2, $3, $4, $5, CASE WHEN $6::boolean THEN CURRENT_TIMESTAMP ELSE NULL END)
       ON CONFLICT (class_id, user_id)
       DO UPDATE SET status = EXCLUDED.status,
                     notes = EXCLUDED.notes,
                     joined_at = CASE WHEN $6::boolean THEN COALESCE(class_participants.joined_at, CURRENT_TIMESTAMP) ELSE NULL END`,
      [classId, student_id, tenantId, normStatus, notes || null, attended]
    );

    res.json({ success: true, message: 'Attendance updated successfully' });
  } catch (error) {
    console.error('Override attendance error:', error);
    res.status(500).json({ error: 'Server error' });
  }
};
