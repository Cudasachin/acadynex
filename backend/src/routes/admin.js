const express = require('express');
const router = express.Router();

// Every primary key in this schema is an integer. A non-numeric id is a
// malformed request, not a server fault: guard it here so it answers 404
// instead of failing a Postgres integer cast and returning 500.
const { numericIdParam } = require('../utils/params');

router.param('id', numericIdParam('id'));
router.param('studentId', numericIdParam('studentId'));
router.param('teacherId', numericIdParam('teacherId'));
router.param('courseId', numericIdParam('courseId'));
router.param('batchId', numericIdParam('batchId'));
router.param('enrollmentId', numericIdParam('enrollmentId'));
router.param('assignmentId', numericIdParam('assignmentId'));

const bcrypt = require('bcryptjs');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const pool = require('../config/database');
const { auth, authorize, requirePermission, requireManagerPermission, requireAdminOnly, isAdminOnly } = require('../middleware/auth');
const upload = require('../middleware/upload');
const { consumeUnitsForClass } = require('../controllers/liveClassController');
const insightController = require('../controllers/insightController');
const inboxController = require('../controllers/inboxController');
const deviceAdminController = require('../controllers/deviceAdminController');
const platformSync = require('../services/platformSyncService');
const cache = require('../utils/cache');
const { maskEmail, maskPhone } = require('../utils/privacy');
const { validatePassword } = require('../utils/passwordPolicy');
const { tenantIdOf, assertSameTenant, canViewStudent, batchVisibilitySql, isPrivileged, requireBatchScope } = require('../middleware/scope');

// Tenancy pattern used throughout this file: every admin-wide read carries
// `x.tenant_id = $n` (an admin's view is not reached through batch membership,
// so nothing else constrains it), every single-row write either gets the same
// predicate in its WHERE — which already 404s on a foreign id — or loads the row
// and calls assertSameTenant() when the handler needs the row anyway. Correlated
// subqueries filter on `<inner>.tenant_id = <outer>.tenant_id` instead of a
// placeholder, so they cannot widen the result set. tenant_id defaults to 1, so a
// single-tenant install sees exactly the rows it saw before.

// Get all users (exclude demo users)
// Sub-admins cannot see admin, other sub-admin accounts, or channel partners
// Channel partners only see students in their assigned batches
router.get('/users', auth, authorize('admin', 'sub_admin', 'channel_partner'), async (req, res) => {
  try {
    const isSubAdmin = req.user.role === 'sub_admin';
    const isChannelPartner = req.user.role === 'channel_partner';
    const partnerId = req.user.id;
    const hideEmails = isSubAdmin || isChannelPartner;

    let query = `
      SELECT
         u.id, u.email, u.name, u.role, u.phone, u.branch_id,
         u.is_suspended, u.suspended_until, u.created_at,
         u.permissions, u.locked_device_id, u.device_name,
         COALESCE(
           (SELECT json_agg(DISTINCT bs.batch_id)
            FROM batch_students bs
            WHERE bs.student_id = u.id AND bs.status = 'active'
              AND bs.tenant_id = u.tenant_id),
           '[]'::json
         ) AS student_batch_ids,
         COALESCE(
           (SELECT json_agg(DISTINCT bt.batch_id)
            FROM batch_teachers bt
            WHERE bt.teacher_id = u.id
              AND bt.tenant_id = u.tenant_id),
           '[]'::json
         ) AS teacher_batch_ids
       FROM users u
       WHERE (u.is_demo IS NULL OR u.is_demo = false)
    `;

    const params = [];

    params.push(tenantIdOf(req.user));
    query += ` AND u.tenant_id = $${params.length}`;

    const branchIdNum = Number(req.query.branch_id);
    if (Number.isFinite(branchIdNum) && branchIdNum > 0) {
      params.push(branchIdNum);
      query += ` AND u.branch_id = $${params.length}`;
    }

    // Filter by role visibility
    if (isSubAdmin) {
      query += ` AND u.role NOT IN ('admin', 'sub_admin', 'channel_partner')`;
    } else if (isChannelPartner) {
      // Channel partners only see students in their assigned batches
      params.push(partnerId);
      query += ` AND u.role = 'student' AND u.id IN (
        SELECT student_id FROM batch_students 
        WHERE batch_id IN (SELECT batch_id FROM channel_partner_batches WHERE partner_id = $${params.length})
      )`;
    }

    // ── Search / sort / paging / row metrics ──────────────────────────────
    // Opt-in only: the user list is also used to populate dropdowns elsewhere,
    // and those callers expect the complete list. Paging switches on when the
    // caller asks for it; metrics when `with=metrics` is present.
    const { parseListQuery, paginationBlock, likeParam } = require('../utils/listQuery');
    const lq = parseListQuery(req, {
      sortable: {
        name: 'u.name',
        email: 'u.email',
        role: 'u.role',
        created_at: 'u.created_at',
      },
      defaultSort: 'name',
      defaultDir: 'asc',
    });

    if (lq.search) {
      params.push(likeParam(lq.search));
      query += ` AND (u.name ILIKE $${params.length} OR u.email ILIKE $${params.length} OR u.phone ILIKE $${params.length})`;
    }

    const roleFilter = String(req.query.role || '').trim();
    if (roleFilter && ['student', 'teacher', 'channel_partner', 'sub_admin'].includes(roleFilter)) {
      params.push(roleFilter);
      query += ` AND u.role = $${params.length}`;
    }

    query += ` ORDER BY ${lq.sortSql || 'u.name ASC'}`;

    // Count before paging, so the grid can show "1–25 of 812".
    let total = null;
    if (lq.paged) {
      const countSql = `SELECT COUNT(*)::int AS total FROM (${query}) counted`;
      const counted = await pool.query(countSql, params);
      total = counted.rows[0].total;

      params.push(lq.limit);
      query += ` LIMIT $${params.length}`;
      params.push(lq.offset);
      query += ` OFFSET $${params.length}`;
    }

    const result = await pool.query(query, params);

    const users = result.rows.map(u => ({
      ...u,
      email: hideEmails ? maskEmail(u.email, req.user.role) : u.email
    }));

    // Per-row insight, computed for the whole page in a handful of queries.
    if (String(req.query.with || '').split(',').includes('metrics') && users.length > 0) {
      const { studentMetrics } = require('../services/insights/metrics');
      const ids = users.filter(u => u.role === 'student').map(u => u.id);
      if (ids.length > 0) {
        const metrics = await studentMetrics(pool, tenantIdOf(req.user), ids);
        users.forEach(u => {
          if (u.role === 'student') u.metrics = metrics.get(Number(u.id)) || null;
        });
      }
    }

    const payload = { users };
    if (lq.paged) payload.pagination = paginationBlock(lq, total);
    res.json(payload);
  } catch (error) {
    console.error('Get users error:', error);
    res.status(500).json({ error: 'Server error' });
  }
});

// Record drawer payload for one user. Same visibility as the list above
// (admin/manager by tenant, partner by assigned batch, teacher by shared
// batch) — canViewStudent is the single place that decides it.
router.get('/users/:id/peek', auth, authorize('admin', 'sub_admin', 'channel_partner', 'teacher'), insightController.userPeek);

// Create user
router.post('/users', auth, authorize('admin', 'sub_admin'), requirePermission('users', 'write'), async (req, res) => {
  try {
    const { name, email, password, role, phone, permissions } = req.body;

    // Sub-admins (Managers) can only create students or teachers
    if (req.user.role === 'sub_admin' && role !== 'student' && role !== 'teacher') {
      return res.status(403).json({ error: 'Managers (Sub-admins) can only create Students or Teachers' });
    }

    const passwordCheck = validatePassword(password);
    if (!passwordCheck.ok) {
      return res.status(400).json({ error: passwordCheck.error });
    }

    // Normalize email — always store lowercase
    const normalizedEmail = (email || '').trim().toLowerCase();

    if (!normalizedEmail) {
      return res.status(400).json({ error: 'Email is required' });
    }

    // Case-insensitive duplicate check
    const existing = await pool.query(
      'SELECT id FROM users WHERE LOWER(email) = $1',
      [normalizedEmail]
    );

    if (existing.rows.length > 0) {
      return res.status(400).json({ error: 'User already exists' });
    }

    // Hash password
    const hashedPassword = await bcrypt.hash(password, 10);

    // For sub_admin, store permissions JSON; for other roles it's NULL.
    // A sub_admin created without a payload gets {} (no modules) rather than
    // NULL, so nothing new can be born with an ambiguous permission column.
    const permissionsJson = role === 'sub_admin'
      ? JSON.stringify(permissions && typeof permissions === 'object' ? permissions : {})
      : null;

    // Create user — include phone if provided. tenant_id comes from the caller,
    // never the body, so a manager cannot mint accounts in another institute.
    const result = await pool.query(
      `INSERT INTO users (name, email, password, role, phone, permissions, tenant_id)
       VALUES ($1, $2, $3, $4, $5, $6, $7)
       RETURNING id, email, name, role, phone, permissions, created_at`,
      [name, normalizedEmail, hashedPassword, role, phone || null, permissionsJson, tenantIdOf(req.user)]
    );

    res.status(201).json({ user: result.rows[0] });
  } catch (error) {
    console.error('Create user error:', error);
    res.status(500).json({ error: 'Server error' });
  }
});

// Parse a staff spreadsheet for bulk import (Polish 5)
//
// The parsing moved here from the browser. The client used SheetJS
// (npm xlsx@0.18.5), whose npm release is UNPATCHED — it carries
// CVE-2023-30533 (prototype pollution on an untrusted workbook) and a ReDoS,
// and SheetJS ships only the fixed builds on their own CDN, so a
// self-hosted and possibly offline deployment could never get the fix. The
// file is staff-supplied and therefore untrusted input.
//
// Server-side also means the 430 KB parser never reaches a student's browser,
// and the size limit, the row limit and the validation are enforced where
// they cannot be bypassed.
//
// The uploaded file is deleted as soon as it has been parsed: it is never a
// stored document, only an input to be read once.
router.post('/users/bulk-import/parse', auth, authorize('admin', 'sub_admin'), requirePermission('users', 'write'), upload.spreadsheet.single('file'), upload.scan, async (req, res) => {
  let filePath = null;
  try {
    if (!req.file) {
      return res.status(400).json({ error: 'No file was uploaded' });
    }
    filePath = req.file.path;

    // Only the two formats the parser actually reads. `.xls` (the 1997 binary
    // format) is rejected rather than silently mis-read.
    const ext = path.extname(req.file.originalname || '').toLowerCase();
    if (ext !== '.csv' && ext !== '.xlsx') {
      return res.status(400).json({ error: 'Choose a .csv or .xlsx file.' });
    }

    const parser = require('../services/features/bulkImportParser');
    const { rows, format } = await parser.parseSpreadsheet(filePath, req.file.originalname);

    res.json({ rows, format, total: rows.length });
  } catch (err) {
    console.error('[BULK-IMPORT] parse failed:', err.message);
    res.status(400).json({ error: err.message || 'Could not read that file' });
  } finally {
    // The upload is an INPUT, not a document. Delete it whatever happened.
    if (filePath) {
      try { fs.unlinkSync(filePath); } catch (_) { /* already gone */ }
    }
  }
});

// Bulk Import Students from CSV/Excel (Polish 5)
router.post('/users/bulk-import', auth, authorize('admin', 'sub_admin'), requirePermission('users', 'write'), async (req, res) => {
  const client = await pool.connect();
  let began = false;
  try {
    const { students = [], default_batch_id } = req.body;

    if (!Array.isArray(students) || students.length === 0) {
      return res.status(400).json({ error: 'No student records provided for import' });
    }

    if (students.length > 500) {
      return res.status(400).json({ error: 'Max 500 students per bulk import batch' });
    }

    const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
    const cleanList = [];
    const seenEmails = new Set();
    const errors = [];

    students.forEach((s, idx) => {
      const rowNum = idx + 1;
      const name = (s.name || '').trim();
      const email = (s.email || '').trim().toLowerCase();
      const phone = (s.phone || '').trim();
      // A single hard-coded default meant every bulk-imported student in every
      // institute that ever used the importer shared one published password —
      // and the response never returned it, so the admin could not even tell
      // the students. A random per-student password is generated instead and
      // returned ONCE in the response, for the admin to distribute.
      const suppliedPassword = (s.password || '').trim();
      const password = suppliedPassword || crypto.randomBytes(9).toString('base64url');
      const batchId = parseInt(s.batch_id || default_batch_id, 10) || null;

      if (!name) {
        errors.push({ row: rowNum, email, error: 'Name is required' });
        return;
      }
      if (!email || !emailRegex.test(email)) {
        errors.push({ row: rowNum, email, error: 'Valid email is required' });
        return;
      }
      if (seenEmails.has(email)) {
        errors.push({ row: rowNum, email, error: 'Duplicate email in uploaded file' });
        return;
      }

      seenEmails.add(email);
      cleanList.push({
        name, email, phone, password, batchId, row: rowNum,
        passwordGenerated: !suppliedPassword,
      });
    });

    if (cleanList.length === 0) {
      return res.status(400).json({
        error: 'No valid student records found',
        errors
      });
    }

    const emailArray = cleanList.map(c => c.email);
    const existingRes = await client.query(
      `SELECT email FROM users WHERE LOWER(email) = ANY($1::text[])`,
      [emailArray]
    );
    const dbExistingEmails = new Set(existingRes.rows.map(r => r.email.toLowerCase()));

    const toInsert = [];
    const duplicates = [];

    cleanList.forEach(s => {
      if (dbExistingEmails.has(s.email)) {
        duplicates.push({ row: s.row, email: s.email, error: 'User already exists in system' });
      } else {
        toInsert.push(s);
      }
    });

    const importedUsers = [];
    const generatedPasswords = [];

    const batchInfoMap = new Map();
    const batchIdsToFetch = [...new Set(toInsert.map(s => s.batchId).filter(Boolean))];
    if (batchIdsToFetch.length > 0) {
      const bRes = await client.query(
        `SELECT id, name, price, total_classes, course_id FROM batches
          WHERE id = ANY($1::int[]) AND tenant_id = $2`,
        [batchIdsToFetch, tenantIdOf(req.user)]
      );
      bRes.rows.forEach(b => batchInfoMap.set(b.id, b));
    }

    // Hash with bounded concurrency BEFORE opening the transaction. bcryptjs is
    // CPU-bound but yields between rounds, so a worker pool keeps the event loop
    // responsive and keeps the write transaction down to a few batched statements
    // instead of ~3 queries × 500 rows held open for the whole hashing phase.
    const HASH_CONCURRENCY = 8;
    const hashes = new Array(toInsert.length);
    let cursor = 0;
    await Promise.all(Array.from({ length: Math.min(HASH_CONCURRENCY, toInsert.length) }, async () => {
      while (cursor < toInsert.length) {
        const i = cursor += 1;
        hashes[i - 1] = await bcrypt.hash(toInsert[i - 1].password, 10);
      }
    }));

    await client.query('BEGIN');
    began = true;

    // One insert for the whole cohort. ON CONFLICT (email) guards the race between
    // the duplicate check above and this write; RETURNING yields only created rows.
    const userRes = await client.query(
      `INSERT INTO users (name, email, password, role, phone, branch_id, tenant_id)
       SELECT u.name, u.email, u.password, 'student', u.phone, $5, $6
       FROM unnest($1::text[], $2::text[], $3::text[], $4::text[]) AS u(name, email, password, phone)
       ON CONFLICT (email) DO NOTHING
       RETURNING id, name, email, phone, role`,
      [
        toInsert.map(s => s.name),
        toInsert.map(s => s.email),
        hashes,
        toInsert.map(s => s.phone || null),
        req.user.branch_id || null,
        tenantIdOf(req.user),
      ]
    );
    const createdByEmail = new Map(userRes.rows.map(r => [String(r.email).toLowerCase(), r]));

    // Preserve input order; a racing duplicate is skipped, so only created rows
    // are reported and only created rows get a generated password handed back.
    const enrolledRows = [];
    for (const student of toInsert) {
      const newUser = createdByEmail.get(student.email);
      if (!newUser) continue;
      importedUsers.push(newUser);
      if (student.passwordGenerated) {
        generatedPasswords.push({ email: student.email, password: student.password });
      }
      if (student.batchId && batchInfoMap.has(student.batchId)) {
        const batch = batchInfoMap.get(student.batchId);
        enrolledRows.push({
          batchId: batch.id,
          studentId: newUser.id,
          units: parseInt(batch.total_classes, 10) || 60,
          price: parseFloat(batch.price) || 0,
          courseId: batch.course_id || null,
        });
      }
    }

    if (enrolledRows.length > 0) {
      await client.query(
        `INSERT INTO batch_students
           (batch_id, student_id, enrolled_by, total_units, remaining_units, granted_units, used_units,
            total_course_price, pending_amount, paid_amount, payment_status, payment_type, access_status, status, tenant_id)
         SELECT x.batch_id, x.student_id, $5, x.units, x.units, x.units, 0, x.price, x.price, 0, 'pending', 'full', 'active', 'active', $6
         FROM unnest($1::int[], $2::int[], $3::int[], $4::numeric[]) AS x(batch_id, student_id, units, price)
         ON CONFLICT (batch_id, student_id) DO NOTHING`,
        [
          enrolledRows.map(r => r.batchId),
          enrolledRows.map(r => r.studentId),
          enrolledRows.map(r => r.units),
          enrolledRows.map(r => r.price),
          req.user.id,
          tenantIdOf(req.user),
        ]
      );

      const courseRows = enrolledRows.filter(r => r.courseId);
      if (courseRows.length > 0) {
        await client.query(
          `INSERT INTO enrollments (user_id, course_id, is_active, payment_status, payment_amount, tenant_id)
           SELECT x.user_id, x.course_id, true, 'pending', 0, $3
           FROM unnest($1::int[], $2::int[]) AS x(user_id, course_id)
           ON CONFLICT (user_id, course_id) DO NOTHING`,
          [courseRows.map(r => r.studentId), courseRows.map(r => r.courseId), tenantIdOf(req.user)]
        );
      }
    }

    await client.query('COMMIT');

    cache.invalidate('users:all');
    cache.invalidate('batches:all');

    res.json({
      success: true,
      total: students.length,
      imported: importedUsers.length,
      skipped: duplicates.length + errors.length,
      importedUsers,
      // Shown once, so the admin can hand each student their password. It is
      // never stored in plaintext and never returned again.
      generatedPasswords,
      duplicates,
      errors
    });
  } catch (error) {
    if (began) await client.query('ROLLBACK');
    console.error('Bulk import students error:', error);
    res.status(500).json({ error: 'Bulk import failed: ' + error.message });
  } finally {
    client.release();
  }
});

// Update user — allows phone update; name, email, role remain immutable
router.put('/users/:id', auth, authorize('admin', 'sub_admin'), requirePermission('users', 'write'), async (req, res) => {
  try {
    const { id } = req.params;
    const { password, phone, permissions } = req.body;

    const targetUser = await pool.query('SELECT id, role, tenant_id FROM users WHERE id = $1', [id]);
    const guard = assertSameTenant(req, targetUser.rows[0]);
    if (!guard.ok) return res.status(guard.status).json({ error: guard.error });

    // Sub-admins cannot edit admin, other sub-admin accounts, or channel partners
    if (req.user.role === 'sub_admin') {
      if (['admin', 'sub_admin', 'channel_partner'].includes(targetUser.rows[0].role)) {
        return res.status(403).json({ error: 'Sub-admins cannot edit admin, sub-admin, or channel partner accounts' });
      }
    }

    const setClauses = ['updated_at = CURRENT_TIMESTAMP'];
    const params = [];

    // Password resets are owner-only here too, otherwise this route would be
    // the bypass for requireAdminOnly on PUT /users/:id/password.
    if (password && !isAdminOnly(req.user)) {
      return res.status(403).json({
        error: 'Only the institute owner (admin) can change a password.',
        code: 'ADMIN_ONLY',
      });
    }

    if (password) {
      const passwordCheck = validatePassword(password);
      if (!passwordCheck.ok) {
        return res.status(400).json({ error: passwordCheck.error });
      }
      const hashedPassword = await bcrypt.hash(password, 10);
      params.push(hashedPassword);
      setClauses.push(`password = $${params.length}`);
    }

    if (phone !== undefined) {
      params.push(phone || null);
      setClauses.push(`phone = $${params.length}`);
    }

    if (permissions !== undefined) {
      params.push(permissions ? JSON.stringify(permissions) : null);
      setClauses.push(`permissions = $${params.length}`);
    }

    params.push(id);
    const query = `UPDATE users SET ${setClauses.join(', ')} WHERE id = $${params.length} RETURNING id, email, name, role, phone, permissions, created_at`;

    const result = await pool.query(query, params);

    if (result.rows.length === 0) {
      return res.status(404).json({ error: 'User not found' });
    }

    res.json({ user: result.rows[0], message: 'User updated successfully' });
  } catch (error) {
    console.error('Update user error:', error);
    res.status(500).json({ error: 'Server error' });
  }
});

// Delete user with full platform synchronization
router.delete('/users/:id', auth, authorize('admin', 'sub_admin'), requirePermission('users', 'write'), async (req, res) => {
  try {
    const { id } = req.params;
    const { reason } = req.query;

    // Prevent deleting yourself
    if (parseInt(id) === req.user.id) {
      return res.status(400).json({ error: 'Cannot delete your own account' });
    }

    // Sub-admins cannot delete admin, sub-admin, or channel partner accounts
    const targetUser = await pool.query('SELECT id, role, tenant_id FROM users WHERE id = $1', [id]);
    if (targetUser.rows.length === 0) {
      return res.status(404).json({ error: 'User not found' });
    }
    const guard = assertSameTenant(req, targetUser.rows[0]);
    if (!guard.ok) return res.status(guard.status).json({ error: guard.error });

    const targetRole = targetUser.rows[0].role;
    if (req.user.role === 'sub_admin' && ['admin', 'sub_admin', 'channel_partner'].includes(targetRole)) {
      return res.status(403).json({ error: 'Sub-admins cannot delete admin, sub-admin, or channel partner accounts' });
    }

    // Use the new synchronization service for safe deletion
    const result = await platformSync.deleteUserWithSync(
      parseInt(id),
      req.user.id,
      reason || 'Admin deletion'
    );

    res.json({ 
      message: 'User deleted successfully',
      details: {
        paymentsArchived: result.paymentsArchived,
        enrollmentsArchived: result.enrollmentsArchived,
        affectedBatches: result.affectedBatches.length,
      }
    });
  } catch (error) {
    console.error('Delete user error:', error);
    res.status(500).json({ error: error.message || 'Server error' });
  }
});

// Admin course management
router.post('/courses', auth, authorize('admin'), requirePermission('courses', 'write'), async (req, res) => {
  try {
    const { title, description, instructor_id, level, duration, thumbnail, language, price } = req.body;
    
    const result = await pool.query(
      `INSERT INTO courses (title, description, instructor_id, level, duration, thumbnail, language, price, is_published, tenant_id)
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8, true, $9)
      RETURNING *`,
      [title, description, instructor_id || null, level, duration, thumbnail, language, price || 0, tenantIdOf(req.user)]
    );
    
    res.status(201).json({ course: result.rows[0] });
  } catch (error) {
    console.error('Create course error:', error);
    res.status(500).json({ error: 'Server error' });
  }
});

router.put('/courses/:id', auth, authorize('admin'), requirePermission('courses', 'write'), async (req, res) => {
  try {
    const { id } = req.params;
    const { title, description, instructor_id, level, duration, thumbnail, language, price, is_published } = req.body;
    
    const result = await pool.query(
      `UPDATE courses SET
      title = COALESCE($1, title),
      description = COALESCE($2, description),
      instructor_id = COALESCE($3, instructor_id),
      level = COALESCE($4, level),
      duration = COALESCE($5, duration),
      thumbnail = COALESCE($6, thumbnail),
      language = COALESCE($7, language),
      price = COALESCE($8, price),
      is_published = COALESCE($9, is_published),
      updated_at = CURRENT_TIMESTAMP
      WHERE id = $10 AND tenant_id = $11
      RETURNING *`,
      [title, description, instructor_id, level, duration, thumbnail, language, price, is_published, id, tenantIdOf(req.user)]
    );
    
    if (result.rows.length === 0) {
      return res.status(404).json({ error: 'Course not found' });
    }
    
    res.json({ course: result.rows[0] });
  } catch (error) {
    console.error('Update course error:', error);
    res.status(500).json({ error: 'Server error' });
  }
});

router.delete('/courses/:id', auth, authorize('admin'), requirePermission('courses', 'write'), async (req, res) => {
  try {
    const { id } = req.params;
    
    const deleted = await pool.query('DELETE FROM courses WHERE id = $1 AND tenant_id = $2', [id, tenantIdOf(req.user)]);
    if (deleted.rowCount === 0) {
      return res.status(404).json({ error: 'Course not found' });
    }
    res.json({ message: 'Course deleted successfully' });
  } catch (error) {
    console.error('Delete course error:', error);
    res.status(500).json({ error: 'Server error' });
  }
});

// Admin enrollment management
router.get('/enrollments', auth, authorize('admin'), requirePermission('payments', 'read'), async (req, res) => {
  try {
    const result = await pool.query(
      `SELECT e.*, u.name as student_name, u.email as student_email, 
      c.title as course_title, c.instructor_id
      FROM enrollments e
      JOIN users u ON e.user_id = u.id
      JOIN courses c ON e.course_id = c.id
      WHERE e.tenant_id = $1
      ORDER BY e.enrolled_at DESC`,
      [tenantIdOf(req.user)]
    );
    res.json({ enrollments: result.rows });
  } catch (error) {
    console.error('Get enrollments error:', error);
    res.status(500).json({ error: 'Server error' });
  }
});

router.post('/enrollments', auth, authorize('admin'), requirePermission('users', 'write'), async (req, res) => {
  try {
    const { user_id, course_id } = req.body;

    // Both sides of the enrollment must belong to the caller's institute, or an
    // admin could attach their student to another tenant's course (and back).
    const target = await pool.query(
      `SELECT u.id AS user_id, c.id AS course_id
         FROM users u
         JOIN courses c ON c.id = $2 AND c.tenant_id = $3
        WHERE u.id = $1 AND u.tenant_id = $3`,
      [user_id, course_id, tenantIdOf(req.user)]
    );
    if (target.rows.length === 0) {
      return res.status(404).json({ error: 'User or course not found' });
    }

    // Check if already enrolled
    const existing = await pool.query(
      'SELECT id FROM enrollments WHERE user_id = $1 AND course_id = $2',
      [user_id, course_id]
    );
    
    if (existing.rows.length > 0) {
      return res.status(400).json({ error: 'User already enrolled in this course' });
    }
    
    const result = await pool.query(
      'INSERT INTO enrollments (user_id, course_id, tenant_id) VALUES ($1, $2, $3) RETURNING *',
      [user_id, course_id, tenantIdOf(req.user)]
    );
    
    res.status(201).json({ enrollment: result.rows[0] });
  } catch (error) {
    console.error('Create enrollment error:', error);
    res.status(500).json({ error: 'Server error' });
  }
});

router.delete('/enrollments/:id', auth, authorize('admin'), async (req, res) => {
  try {
    const { id } = req.params;
    
    const deleted = await pool.query('DELETE FROM enrollments WHERE id = $1 AND tenant_id = $2', [id, tenantIdOf(req.user)]);
    if (deleted.rowCount === 0) {
      return res.status(404).json({ error: 'Enrollment not found' });
    }
    res.json({ message: 'Enrollment deleted successfully' });
  } catch (error) {
    console.error('Delete enrollment error:', error);
    res.status(500).json({ error: 'Server error' });
  }
});

// Teacher suspension management
router.post('/users/:id/suspend', auth, authorize('admin', 'sub_admin'), requirePermission('users', 'write'), async (req, res) => {
  try {
    const { id } = req.params;
    const { days, reason } = req.body;

    const duration = parseInt(days, 10);
    if (!Number.isFinite(duration) || duration < 1 || duration > 3650) {
      return res.status(400).json({ error: 'days must be between 1 and 3650' });
    }
    
    const suspendedUntil = new Date();
    suspendedUntil.setDate(suspendedUntil.getDate() + duration);
    
    // The bulk action on the Users page can select students and partners too;
    // it used to 404 for every non-teacher. Never touch the institute owner.
    const result = await pool.query(
      `UPDATE users SET 
      is_suspended = true, 
      suspended_until = $1, 
      suspension_reason = $2 
      WHERE id = $3 AND role <> 'admin' AND tenant_id = $4
      RETURNING id, name, email, role, is_suspended, suspended_until, suspension_reason`,
      [suspendedUntil, reason, id, tenantIdOf(req.user)]
    );
    
    if (result.rows.length === 0) {
      return res.status(404).json({ error: 'User not found or cannot be suspended' });
    }
    
    res.json({ user: result.rows[0], message: 'User suspended successfully' });
  } catch (error) {
    console.error('Suspend teacher error:', error);
    res.status(500).json({ error: 'Server error' });
  }
});

router.post('/users/:id/unsuspend', auth, authorize('admin', 'sub_admin'), requirePermission('users', 'write'), async (req, res) => {
  try {
    const { id } = req.params;
    
    const result = await pool.query(
      `UPDATE users SET 
      is_suspended = false,
      suspended_until = null,
      suspension_reason = null
      WHERE id = $1 AND tenant_id = $2
      RETURNING id, name, email, role, is_suspended`,
      [id, tenantIdOf(req.user)]
    );
    
    if (result.rows.length === 0) {
      return res.status(404).json({ error: 'User not found' });
    }
    
    res.json({ user: result.rows[0], message: 'User unsuspended successfully' });
  } catch (error) {
    console.error('Unsuspend user error:', error);
    res.status(500).json({ error: 'Server error' });
  }
});

// Institute-wide device enrolment view, and staff-initiated retirement of a
// single student device. The legacy reset below stays for the old column.
router.get('/device-lock/overview', auth, authorize('admin', 'sub_admin'), requireManagerPermission('device_security', 'read'), deviceAdminController.overview);
router.get('/device-lock/health', auth, authorize('admin', 'sub_admin'), requireManagerPermission('device_security', 'read'), deviceAdminController.health);
router.post('/device-lock/:userId/reset', auth, authorize('admin', 'sub_admin'), requireManagerPermission('device_security', 'write'), requirePermission('users', 'write'), deviceAdminController.resetStudentDevices);
router.post('/device-lock/:userId/devices/:id/revoke', auth, authorize('admin', 'sub_admin'), requireManagerPermission('device_security', 'write'), requirePermission('users', 'write'), deviceAdminController.revokeDevice);

// Reset user Device / IP lock
router.post(['/users/:id/reset-ip', '/users/:id/reset-device'], auth, authorize('admin', 'sub_admin'), requirePermission('users', 'write'), async (req, res) => {
  try {
    const { id } = req.params;
    
    const result = await pool.query(
      `UPDATE users SET 
      locked_device_id = NULL,
      device_name = NULL
      WHERE id = $1 AND tenant_id = $2
      RETURNING id, name, email, role, locked_device_id, device_name`,
      [id, tenantIdOf(req.user)]
    );
    
    if (result.rows.length === 0) {
      return res.status(404).json({ error: 'User not found' });
    }

    // The legacy column above no longer decides anything — sign-in is gated on
    // student_devices. Clearing only the dead column made this button look
    // successful while the student stayed at their device cap, so it now also
    // retires the real enrolled devices. Same intent, honest effect.
    let enrolledRemoved = 0;
    try {
      const devices = require('../services/deviceIdentity');
      const cleared = await devices.resetAllForStudent(Number(id), tenantIdOf(req.user), req.user.id);
      enrolledRemoved = cleared;
    } catch (deviceErr) {
      console.error('Failed to retire enrolled devices:', deviceErr.message);
    }

    // Notify the user when their device lock has been reset
    try {
      const { createNotification } = require('../utils/notifications');
      await createNotification({
        userId: id,
        title: 'Device Lock Reset',
        message: 'Your registered devices were cleared by an administrator. The next sign-in will ask you for a 6-digit code by email.',
        type: 'warning'
      });
    } catch (notifErr) {
      console.error('Failed to send device lock reset notification:', notifErr.message);
    }

    res.json({
      user: result.rows[0],
      devices_removed: enrolledRemoved,
      message: 'User device lock reset successfully',
    });
  } catch (error) {
    console.error('Reset user device error:', error);
    res.status(500).json({ error: 'Server error' });
  }
});

// Convert demo user to regular student
router.post('/users/:id/convert-to-student', auth, authorize('admin', 'sub_admin'), requirePermission('users', 'write'), async (req, res) => {
  try {
    const { id } = req.params;
    const email = req.body?.email;

    let query, params;

    if (id === 'by-email' && email) {
      query = `UPDATE users SET
        is_demo = false,
        is_active = true,
        role = COALESCE(role, 'student'),
        demo_expires_at = NULL,
        demo_batch_id = NULL,
        updated_at = NOW()
       WHERE LOWER(email) = LOWER($1) AND (is_demo = true OR is_active = false)
         AND tenant_id = $2
       RETURNING id, name, email, role, is_demo`;
      params = [email.trim(), tenantIdOf(req.user)];
    } else if (id === 'by-email' && !email) {
      return res.status(400).json({ error: 'Email is required when using by-email lookup' });
    } else {
      query = `UPDATE users SET
        is_demo = false,
        is_active = true,
        role = COALESCE(role, 'student'),
        demo_expires_at = NULL,
        demo_batch_id = NULL,
        updated_at = NOW()
       WHERE id = $1 AND (is_demo = true OR is_active = false)
         AND tenant_id = $2
       RETURNING id, name, email, role, is_demo`;
      params = [id, tenantIdOf(req.user)];
    }

    const result = await pool.query(query, params);

    if (result.rows.length === 0) {
      return res.json({ message: 'User is already a regular student (no changes needed)', already_regular: true });
    }

    res.json({ user: result.rows[0], message: `${result.rows[0].name} converted to regular student successfully` });
  } catch (error) {
    console.error('Convert to student error:', error);
    res.status(500).json({ error: 'Server error' });
  }
});

router.delete('/teachers/:teacherId/courses/:courseId', auth, authorize('admin'), async (req, res) => {
  try {
    const { teacherId, courseId } = req.params;
    
    const result = await pool.query(
      'UPDATE courses SET instructor_id = NULL WHERE id = $1 AND instructor_id = $2 AND tenant_id = $3 RETURNING *',
      [courseId, teacherId, tenantIdOf(req.user)]
    );
    
    if (result.rows.length === 0) {
      return res.status(404).json({ error: 'Course assignment not found' });
    }
    
    res.json({ message: 'Teacher removed from course successfully', course: result.rows[0] });
  } catch (error) {
    console.error('Remove teacher from course error:', error);
    res.status(500).json({ error: 'Server error' });
  }
});

// Payment and enrollment management
router.get('/payments', auth, authorize('admin'), requirePermission('payments', 'read'), async (req, res) => {
  try {
    const result = await pool.query(
      `SELECT e.*, u.name as student_name, u.email as student_email,
      c.title as course_title, c.price as course_price,
      (SELECT COUNT(*) FROM payments p WHERE p.enrollment_id = e.id AND p.tenant_id = e.tenant_id) as payment_count,
      (SELECT SUM(p.amount) FROM payments p WHERE p.enrollment_id = e.id AND p.tenant_id = e.tenant_id
         AND p.payment_status = 'completed') as total_paid
      FROM enrollments e
      JOIN users u ON e.user_id = u.id
      JOIN courses c ON e.course_id = c.id
      WHERE e.tenant_id = $1
      ORDER BY e.enrolled_at DESC`,
      [tenantIdOf(req.user)]
    );
    res.json({ enrollments: result.rows });
  } catch (error) {
    console.error('Get payments error:', error);
    res.status(500).json({ error: 'Server error' });
  }
});

router.get('/payments/:enrollmentId/history', auth, authorize('admin'), async (req, res) => {
  try {
    const { enrollmentId } = req.params;
    
    const result = await pool.query(
      `SELECT p.*, u.name as student_name, c.title as course_title
      FROM payments p
      JOIN users u ON p.user_id = u.id
      JOIN courses c ON p.course_id = c.id
      WHERE p.enrollment_id = $1 AND p.tenant_id = $2
      ORDER BY p.payment_date DESC`,
      [enrollmentId, tenantIdOf(req.user)]
    );
    
    res.json({ payments: result.rows });
  } catch (error) {
    console.error('Get payment history error:', error);
    res.status(500).json({ error: 'Server error' });
  }
});

router.post('/payments', auth, authorize('admin', 'sub_admin'), requirePermission('payments', 'write'), async (req, res) => {
  let client = null;
  try {
    const { enrollment_id, user_id, course_id, amount, payment_method, payment_status, transaction_id, notes, batch_id,
            total_fee, paid_amount, due_amount, payment_notes, classes_allowed, payment_date } = req.body;

    // Channel Partners are restricted to read-only access for payments
    if (req.user.role === 'channel_partner') {
      return res.status(403).json({ error: 'Channel Partners are restricted to read-only access for payments.' });
    }

    if (!user_id) return res.status(400).json({ error: 'user_id is required' });

    const tenantId = tenantIdOf(req.user);
    const payerRes = await pool.query('SELECT tenant_id FROM users WHERE id = $1', [user_id]);
    const payerGuard = assertSameTenant(req, payerRes.rows[0]);
    if (!payerGuard.ok) return res.status(payerGuard.status).json({ error: payerGuard.error });

    const requestedStatus = payment_status || 'completed';
    const requestedPaid   = parseFloat(paid_amount || amount || 0);

    // ── Resolve batch ────────────────────────────────────────────────────────
    let resolvedBatchId = batch_id || null;
    if (!resolvedBatchId && course_id) {
      const bsRes = await pool.query(
        `SELECT bs.batch_id FROM batch_students bs
         JOIN batches b ON bs.batch_id = b.id
         WHERE bs.student_id = $1 AND b.course_id = $2
           AND bs.tenant_id = $3 AND b.tenant_id = $3
         ORDER BY bs.enrolled_at DESC LIMIT 1`,
        [user_id, course_id, tenantId]
      );
      if (bsRes.rows.length > 0) resolvedBatchId = bsRes.rows[0].batch_id;
    }

    // ── Validate payment amounts upfront ─────────────────────────────────────
    if (isNaN(requestedPaid) || requestedPaid < 0) {
      return res.status(400).json({ error: 'Invalid payment amount provided.' });
    }

    // ── Batch pricing context (preferring student's locked enrollment price) ─
    let batchPrice    = parseFloat(total_fee || 0);
    let batchTotalClasses  = 0;

    if (resolvedBatchId) {
      const batchRes = await pool.query(
        `SELECT b.total_classes, b.price, bs.total_course_price AS locked_price
           FROM batches b
           LEFT JOIN batch_students bs
             ON bs.batch_id = b.id AND bs.student_id = $3 AND bs.tenant_id = b.tenant_id
          WHERE b.id = $1 AND b.tenant_id = $2 AND b.deleted_at IS NULL`,
        [resolvedBatchId, tenantId, user_id]
      );
      if (batchRes.rows.length > 0) {
        batchTotalClasses = parseInt(batchRes.rows[0].total_classes) || 0;
        const lockedP = parseFloat(batchRes.rows[0].locked_price);
        batchPrice = (Number.isFinite(lockedP) && lockedP > 0)
          ? lockedP
          : (parseFloat(batchRes.rows[0].price) || batchPrice);
      }

      if (batchTotalClasses <= 0) {
        console.warn(`⚠️ Recording payment for batch ${resolvedBatchId} with total_classes=0. Units will not be allocated.`);
      }

      if (batchPrice <= 0 && total_fee) {
        batchPrice = parseFloat(total_fee);
        console.warn(`⚠️ Batch ${resolvedBatchId} has no price. Using total_fee from request: ₹${batchPrice}`);
      }
      if (batchPrice <= 0) {
        console.warn(`⚠️ Recording payment for batch ${resolvedBatchId} with price=0. Payment will be recorded but units may not be calculated correctly.`);
      }
    } else {
      if (batch_id) {
        const batchCheck = await pool.query(
          'SELECT id, name, total_classes, price FROM batches WHERE id = $1 AND tenant_id = $2 AND deleted_at IS NULL',
          [batch_id, tenantId]
        );
        if (batchCheck.rows.length === 0) {
          return res.status(400).json({
            error: `Batch ID ${batch_id} not found. Please verify the batch exists.`
          });
        }

        const enrollmentCheck = await pool.query(
          'SELECT id, total_course_price FROM batch_students WHERE batch_id = $1 AND student_id = $2 AND tenant_id = $3',
          [batch_id, user_id, tenantId]
        );

        if (enrollmentCheck.rows.length === 0) {
          return res.status(400).json({
            error: `Student is not enrolled in this batch. Please enroll the student first before recording payment.`,
            batch_name: batchCheck.rows[0].name
          });
        }

        resolvedBatchId = batch_id;
        batchTotalClasses = parseInt(batchCheck.rows[0].total_classes) || 0;
        const lockedP = parseFloat(enrollmentCheck.rows[0].total_course_price);
        batchPrice = (Number.isFinite(lockedP) && lockedP > 0)
          ? lockedP
          : (parseFloat(batchCheck.rows[0].price) || parseFloat(total_fee || 0));
      } else {
        return res.status(400).json({
          error: 'Could not resolve batch for this payment. Please specify batch_id or ensure the student is enrolled in a batch.'
        });
      }
    }

    client = await pool.connect();
    await client.query('BEGIN');

    const lockedRes = await client.query(
      `SELECT payment_status, paid_amount, granted_units
         FROM batch_students
        WHERE batch_id = $1 AND student_id = $2 AND tenant_id = $3
        FOR UPDATE`,
      [resolvedBatchId, user_id, tenantId]
    );
    if (lockedRes.rows.length === 0) {
      await client.query('ROLLBACK');
      return res.status(400).json({
        error: 'Student is not enrolled in this batch. Please enroll the student first before recording payment.'
      });
    }

    const currentStatus  = lockedRes.rows[0].payment_status;
    const currentPaid    = parseFloat(lockedRes.rows[0].paid_amount || 0);
    const currentGranted = parseFloat(lockedRes.rows[0].granted_units || 0);

    // ── State transition guards ──────────────────────────────────────────────
    // Block re-payment only if already fully paid AND paid_amount is correct.
    // Allow admin to fix records where payment_status='completed' but paid_amount=0 (data corruption).
    if (currentStatus === 'completed' && currentPaid > 0) {
      await client.query('ROLLBACK');
      return res.status(400).json({
        error: 'Student is already fully paid. No further payment entries are allowed.'
      });
    }
    // Allow multiple installments when status is already 'partial' — do NOT block here.

    // ── Determine the actual amount for this transaction ─────────────────────
    // The amount the cashier typed is authoritative. The old code replaced it
    // with the whole outstanding balance whenever the status was 'completed',
    // so recording a ₹2,000 part payment under the default status booked the
    // entire fee. Only an empty amount with 'completed' falls back to the
    // outstanding balance.
    let effectivePaidNow = requestedPaid;
    if (requestedStatus === 'completed' && !(effectivePaidNow > 0) && batchPrice > 0) {
      effectivePaidNow = Math.max(0, batchPrice - currentPaid);
    }
    if (!(effectivePaidNow > 0)) {
      await client.query('ROLLBACK');
      return res.status(400).json({ error: 'Payment amount must be greater than zero.' });
    }

    // ── Paise-safe comparison for overpayment guard ──────────────────────────
    const currentPaidPaise   = Math.round(currentPaid * 100);
    const effectivePaidPaise = Math.round(effectivePaidNow * 100);
    const batchPricePaise    = Math.round(batchPrice * 100);
    const newTotalPaidPaise  = currentPaidPaise + effectivePaidPaise;
    
    if (batchPricePaise > 0 && newTotalPaidPaise > batchPricePaise) {
      await client.query('ROLLBACK');
      return res.status(400).json({
        error: `Payment of ₹${effectivePaidNow} would exceed the total fee of ₹${batchPrice}. Already paid: ₹${currentPaid}.`
      });
    }

    // ── Paise-safe auto-upgrade to completed ─────────────────────────────────
    const isFullyPaid = batchPricePaise > 0
      ? newTotalPaidPaise >= batchPricePaise
      : requestedStatus === 'completed';
    // A caller cannot make a partial payment look settled by sending
    // status='completed'; the ledger decides.
    const finalStatus    = isFullyPaid
      ? 'completed'
      : (requestedStatus === 'completed' ? 'partial' : requestedStatus);
    const finalPaidNow   = effectivePaidNow;
    const finalTotalPaid = newTotalPaidPaise / 100;
    const finalDue       = Math.max(0, (batchPricePaise - newTotalPaidPaise) / 100);
    const finalTxId      = transaction_id && String(transaction_id).trim() ? String(transaction_id).trim() : null;

    // ── Unit allocation logic ────────────────────────────────────────────────
    // Rule: units are allocated proportionally to the amount paid.
    // Each installment adds ONLY the new units earned by that installment.
    let unitsToAdd = 0;
    if (batchTotalClasses > 0 && batchPrice > 0) {
      if (finalStatus === 'completed') {
        // Fully paid — sync service will grant all remaining classes up to batchTotalClasses.
        // We calculate delta for the ledger entry.
        unitsToAdd = Math.max(0, batchTotalClasses - currentGranted);
      } else {
        // Partial installment — proportional to THIS installment's amount
        unitsToAdd = Math.round(((finalPaidNow / batchPrice) * batchTotalClasses) * 100) / 100;
      }
    }

    // ── IDEMPOTENCY CHECK: Prevent duplicate manual payments ────────────────
    // Deliberately not tenant-scoped: payments.transaction_id is globally unique,
    // so filtering this probe by tenant would only turn a clean 400 into a
    // constraint-violation 500.
    if (finalTxId) {
      const existingPayment = await client.query(
        'SELECT id FROM payments WHERE transaction_id = $1',
        [finalTxId]
      );
      if (existingPayment.rows.length > 0) {
        await client.query('ROLLBACK');
        return res.status(400).json({
          error: `Payment with transaction ID "${finalTxId}" already exists.`
        });
      }
    }

    // Cash collected today may be entered the next morning. Preserve the date
    // the cashier chose instead of stamping NOW().
    const paymentDate = payment_date ? new Date(payment_date) : new Date();
    if (Number.isNaN(paymentDate.getTime())) {
      await client.query('ROLLBACK');
      return res.status(400).json({ error: 'Invalid payment_date.' });
    }

    // Record payment entry. Offline money has no convenience fee: every rupee
    // recorded here is course-fee credit, so base_amount = total_amount and the
    // gateway charge columns are explicitly zero. `amount` is the student credit.
    const paymentResult = await client.query(
      `INSERT INTO payments (enrollment_id, user_id, batch_id, course_id, amount,
        base_amount, convenience_fee, gst_on_fee, total_amount,
        payment_method, payment_status, transaction_id, notes, total_fee, paid_amount, due_amount,
        payment_notes, verified_by, verified_at, payment_date, classes_unlocked, tenant_id)
       VALUES ($1, $2, $3, $4, $5, $5, 0, 0, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18)
       RETURNING *`,
      [enrollment_id || null, user_id, resolvedBatchId, course_id || null, finalPaidNow,
       payment_method || 'cash', finalStatus, finalTxId, notes || null,
       batchPrice, finalTotalPaid, finalDue, payment_notes || null,
       req.user.id, paymentDate, paymentDate, unitsToAdd, tenantId]
    );

    // Synchronize batch_students using the central financial service, AND settle
    // matching fee_installments FIFO (including split partial counter payments).
    const { syncStudentFinancials, applyPaymentToInstallments } = require('../services/financialSyncService');
    const { toPaise } = require('../utils/money');

    if (resolvedBatchId && finalStatus !== 'pending' && finalPaidNow > 0) {
      await applyPaymentToInstallments(client, {
        batchId: resolvedBatchId,
        studentId: user_id,
        tenantId,
        paidPaise: toPaise(finalPaidNow),
        paymentId: paymentResult.rows[0].id,
        paymentMethod: payment_method || 'cash',
        paidAt: paymentDate,
        markAllPaid: finalStatus === 'completed',
      });
    }

    const updatedBs = await syncStudentFinancials(client, resolvedBatchId, user_id);

    console.log(
      `💳 Payment recorded — student ${user_id} batch ${resolvedBatchId}: ` +
      `paid ₹${finalPaidNow} (total ₹${finalTotalPaid}/₹${batchPrice}), ` +
      `+${unitsToAdd} units → granted ${updatedBs.granted_units}/${batchTotalClasses}, ` +
      `used ${updatedBs.used_units}, remaining ${updatedBs.remaining_units}, status=${updatedBs.payment_status}`
    );

    // Update legacy enrollments table
    if (enrollment_id) {
      await client.query(
        `UPDATE enrollments SET
           payment_status = $1,
           payment_amount = $2,
           payment_date   = CURRENT_TIMESTAMP,
           payment_method = $3
         WHERE id = $4 AND tenant_id = $5`,
        [finalStatus, finalTotalPaid, payment_method || 'cash', enrollment_id, tenantId]
      );
    }

    // ── Auto-convert demo user to regular student when payment is completed ──
    if (finalStatus === 'completed') {
      const demoCheck = await client.query(
        'SELECT is_demo FROM users WHERE id = $1 AND tenant_id = $2',
        [user_id, tenantId]
      );
      if (demoCheck.rows[0]?.is_demo) {
        await client.query(
          `UPDATE users
           SET is_demo = false, demo_expires_at = NULL, demo_batch_id = NULL, updated_at = NOW()
           WHERE id = $1 AND tenant_id = $2`,
          [user_id, tenantId]
        );
        await client.query(
          `UPDATE demo_requests
           SET converted_to_user = true, converted_at = NOW()
           WHERE demo_user_id = $1 AND tenant_id = $2
             AND (converted_to_user IS NULL OR converted_to_user = false)`,
          [user_id, tenantId]
        );
        console.log(`✅ Demo user ${user_id} auto-converted to regular student after admin payment`);
      }
    }

    await client.query('COMMIT');

    // A cash/UPI payment recorded at the counter still entitles the family to a
    // receipt, and this is the path directors use daily. Only when the row says
    // the money is actually in.
    if (String(finalStatus || 'completed') === 'completed') {
      const { notifyFeeReceipt } = require('../services/notificationService');
      await notifyFeeReceipt({
        payment: { ...paymentResult.rows[0], batch_name: null },
        tenantId,
      });
    }

    // Invalidate student's batch cache so their payments page reflects the update immediately
    const cache = require('../utils/cache');
    cache.invalidate(`student-batches:${user_id}`);
    cache.invalidate(`my-classes:${user_id}`);

    res.status(201).json({
      payment: paymentResult.rows[0],
      message: `Payment recorded. Status: ${finalStatus}`,
      payment_status: finalStatus,
      total_paid: finalTotalPaid,
      amount_due: finalDue,
    });
  } catch (error) {
    if (client) await client.query('ROLLBACK').catch(() => {});
    // Log detailed PostgreSQL error info for debugging
    console.error('Record payment error:', error.message, error.detail || '', error.constraint || '');
    res.status(500).json({
      error: 'Server error recording payment',
      detail: process.env.NODE_ENV === 'development' ? error.message : undefined
    });
  } finally {
    if (client) client.release();
  }
});

// Update payment notes (admin only)
router.put('/payments/:id/notes', auth, authorize('admin', 'sub_admin'), requirePermission('payments', 'write'), async (req, res) => {
  try {
    const { id } = req.params;
    const { payment_notes } = req.body;

    if (typeof payment_notes !== 'string') {
      return res.status(400).json({ error: 'payment_notes must be a string' });
    }

    // `payments` has no `updated_at` column (000_complete_schema.sql), so the
    // previous statement threw on every call and this endpoint always 500'd.
    const result = await pool.query(
      `UPDATE payments SET payment_notes = $1 WHERE id = $2 AND tenant_id = $3 RETURNING *`,
      [payment_notes, id, tenantIdOf(req.user)]
    );
    if (result.rows.length === 0) return res.status(404).json({ error: 'Payment not found' });
    res.json({ payment: result.rows[0], message: 'Notes updated' });
  } catch (error) {
    console.error('Update payment notes error:', error);
    res.status(500).json({ error: 'Server error' });
  }
});

router.put('/enrollments/:id/activate', auth, authorize('admin'), async (req, res) => {
  try {
    const { id } = req.params;
    
    const result = await pool.query(
      'UPDATE enrollments SET is_active = true WHERE id = $1 AND tenant_id = $2 RETURNING *',
      [id, tenantIdOf(req.user)]
    );
    
    if (result.rows.length === 0) {
      return res.status(404).json({ error: 'Enrollment not found' });
    }
    
    res.json({ enrollment: result.rows[0], message: 'Student connected to course successfully' });
  } catch (error) {
    console.error('Activate enrollment error:', error);
    res.status(500).json({ error: 'Server error' });
  }
});

router.put('/enrollments/:id/deactivate', auth, authorize('admin'), async (req, res) => {
  try {
    const { id } = req.params;
    
    const result = await pool.query(
      'UPDATE enrollments SET is_active = false WHERE id = $1 AND tenant_id = $2 RETURNING *',
      [id, tenantIdOf(req.user)]
    );
    
    if (result.rows.length === 0) {
      return res.status(404).json({ error: 'Enrollment not found' });
    }
    
    res.json({ enrollment: result.rows[0], message: 'Student disconnected from course successfully' });
  } catch (error) {
    console.error('Deactivate enrollment error:', error);
    res.status(500).json({ error: 'Server error' });
  }
});

router.put(
  '/enrollments/:id/payment-status',
  auth,
  authorize('admin'),
  requirePermission('payments', 'write'),
  async (req, res) => {
  const client = await pool.connect();
  try {
    const { id } = req.params;
    const { payment_status, payment_method, batch_id } = req.body;
    const tenantId = tenantIdOf(req.user);

    if (!['pending', 'partial', 'completed', 'refunded'].includes(String(payment_status))) {
      return res.status(400).json({ error: 'Invalid payment_status.' });
    }

    await client.query('BEGIN');

    const enrollmentRes = await client.query(
      'SELECT * FROM enrollments WHERE id = $1 AND tenant_id = $2 FOR UPDATE',
      [id, tenantId]
    );
    if (enrollmentRes.rows.length === 0) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: 'Enrollment not found' });
    }
    const enrollment = enrollmentRes.rows[0];

    let updatedPaidAmount = enrollment.payment_amount;

    // Marking "completed" is the one branch that moves money and units, so it
    // resolves the real batch price first. The old version read
    // `enrollment.course_price`, a column that does not exist — the price was
    // always ₹0, which recorded no money but granted every class.
    if (payment_status === 'completed') {
      if (!enrollment.user_id) {
        await client.query('ROLLBACK');
        return res.status(400).json({ error: 'Enrollment has no student.' });
      }

      let batchQuery;
      let batchParams;
      if (batch_id) {
        batchQuery = `SELECT id AS batch_id, total_classes, price FROM batches
                       WHERE id = $1 AND tenant_id = $2 AND deleted_at IS NULL`;
        batchParams = [batch_id, tenantId];
      } else {
        batchQuery = `SELECT bs.batch_id, b.total_classes, b.price FROM batch_students bs
           JOIN batches b ON bs.batch_id = b.id
           WHERE bs.student_id = $1 AND b.course_id = $2 AND b.deleted_at IS NULL
             AND bs.tenant_id = $3 AND b.tenant_id = $3
           ORDER BY bs.enrolled_at DESC LIMIT 1`;
        batchParams = [enrollment.user_id, enrollment.course_id, tenantId];
      }

      const bsRes = await client.query(batchQuery, batchParams);
      if (bsRes.rows.length === 0) {
        await client.query('ROLLBACK');
        return res.status(400).json({ error: 'No batch is associated with this enrollment.' });
      }

      const resolvedBatchId = bsRes.rows[0].batch_id;
      const allClasses = parseInt(bsRes.rows[0].total_classes || 0, 10);
      const batchPrice = parseFloat(bsRes.rows[0].price || 0);
      if (allClasses <= 0) {
        await client.query('ROLLBACK');
        return res.status(400).json({
          error: 'Batch total_classes is not configured. Please set it in Batch Management before updating payment status.',
          batch_id: resolvedBatchId,
        });
      }
      if (!(batchPrice > 0)) {
        await client.query('ROLLBACK');
        return res.status(400).json({
          error: 'Batch price is not configured. Set the fee before marking the student paid.',
          batch_id: resolvedBatchId,
        });
      }

      const currentRes = await client.query(
        `SELECT paid_amount, granted_units FROM batch_students
          WHERE batch_id = $1 AND student_id = $2 AND tenant_id = $3 FOR UPDATE`,
        [resolvedBatchId, enrollment.user_id, tenantId]
      );
      if (currentRes.rows.length === 0) {
        await client.query('ROLLBACK');
        return res.status(400).json({ error: 'Student is not enrolled in that batch.' });
      }

      const currentPaid = parseFloat(currentRes.rows[0].paid_amount || 0);
      const currentGranted = parseFloat(currentRes.rows[0].granted_units || 0);
      const amountToRecord = Math.max(0, Math.round((batchPrice - currentPaid) * 100) / 100);
      const unitsToAdd = Math.max(0, allClasses - currentGranted);

      if (amountToRecord > 0) {
        await client.query(
          `INSERT INTO payments
             (user_id, batch_id, amount, base_amount, convenience_fee, gst_on_fee, total_amount,
              payment_method, payment_status, notes,
              classes_unlocked, total_fee, paid_amount, due_amount, verified_at, tenant_id)
           VALUES ($1, $2, $3, $3, 0, 0, $3, 'system', 'completed', 'Legacy status update to completed',
                   $4, $5, $6, $7, NOW(), $8)`,
          [
            enrollment.user_id,
            resolvedBatchId,
            amountToRecord,
            unitsToAdd,
            batchPrice,
            currentPaid + amountToRecord,
            0,
            tenantId,
          ]
        );
      } else if (unitsToAdd !== 0) {
        // Nothing is owed, so this is a credit adjustment, not money. A ₹0
        // 'completed' row would inflate the payment counts and receipts.
        await client.query(
          `INSERT INTO unit_adjustments (batch_id, student_id, delta_units, reason, adjusted_by, tenant_id)
           VALUES ($1, $2, $3, $4, $5, $6)`,
          [resolvedBatchId, enrollment.user_id, unitsToAdd, 'Legacy status update to completed', req.user.id, tenantId]
        );
      }

      const { syncStudentFinancials } = require('../services/financialSyncService');
      await syncStudentFinancials(client, resolvedBatchId, enrollment.user_id);
      updatedPaidAmount = currentPaid + amountToRecord;
    }

    const result = await client.query(
      `UPDATE enrollments SET
         payment_status = $1,
         payment_amount = COALESCE($2, payment_amount),
         payment_method = COALESCE($3, payment_method),
         payment_date = CASE WHEN $1 = 'completed' THEN CURRENT_TIMESTAMP ELSE payment_date END
       WHERE id = $4 AND tenant_id = $5
       RETURNING *`,
      [payment_status, updatedPaidAmount, payment_method, id, tenantId]
    );

    await client.query('COMMIT');

    const cache = require('../utils/cache');
    cache.invalidate(`student-batches:${enrollment.user_id}`);

    res.json({ enrollment: result.rows[0], message: 'Payment status updated successfully' });
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    console.error('Update payment status error:', error);
    res.status(500).json({ error: 'Server error' });
  } finally {
    client.release();
  }
});

// ─────────────────────────────────────────────
// RECOMPUTE A STUDENT'S FINANCIALS FROM THE LEDGER
// ─────────────────────────────────────────────
/**
 * batch_students holds denormalised financial state (granted_units, used_units,
 * remaining_units, payment_status, access_status) that is recomputed from the
 * `payments` ledger by financialSyncService. It can drift — e.g. after a manual
 * ledger edit, a failed transaction, or data imported outside the app — and when
 * it does, the student's access is wrong with no way to correct it from the UI.
 *
 * This route is the recovery path: it re-derives the state from the ledger and
 * writes it back. It mutates nothing in `payments`, so it is safe to run twice.
 *
 * The admin UI (AdminBatchDetailsPage) has called this endpoint since it was
 * written, but the route did not exist — every press returned 404 and the toast
 * said "Failed to sync financials".
 */
router.post(
  '/batch-students/:batchId/:studentId/sync-financials',
  auth,
  authorize('admin', 'sub_admin'),
  requirePermission('payments', 'write'),
  async (req, res) => {
    const batchId = parseInt(req.params.batchId, 10);
    const studentId = parseInt(req.params.studentId, 10);
    if (!Number.isInteger(batchId) || !Number.isInteger(studentId)) {
      return res.status(400).json({ error: 'Invalid batch or student id' });
    }

    try {
      // The student must actually be enrolled, otherwise syncStudentFinancials
      // would happily create/overwrite a row for a pair that does not exist.
      const enrolled = await pool.query(
        'SELECT 1 FROM batch_students WHERE batch_id = $1 AND student_id = $2 AND tenant_id = $3',
        [batchId, studentId, tenantIdOf(req.user)]
      );
      if (enrolled.rows.length === 0) {
        return res.status(404).json({ error: 'Student is not enrolled in this batch' });
      }

      // Pass no client: the service opens (and commits/rolls back) its own
      // transaction, which is what we want for a standalone repair operation.
      const { syncStudentFinancials } = require('../services/financialSyncService');
      const updated = await syncStudentFinancials(null, batchId, studentId);

      // The student's batch list is cached; their access just changed.
      const cache = require('../utils/cache');
      cache.invalidate(`student-batches:${studentId}`);

      console.log(
        `🔄 Financials re-synced by ${req.user.email} — ` +
          `student ${studentId} batch ${batchId}: granted=${updated.granted_units} ` +
          `used=${updated.used_units} remaining=${updated.remaining_units} ` +
          `status=${updated.payment_status}`
      );

      res.json({ message: 'Financials synced successfully', batchStudent: updated });
    } catch (error) {
      console.error('Sync financials error:', error);
      res.status(500).json({ error: 'Server error' });
    }
  }
);

// Batch-wise payment management
router.get('/batch-payments', auth, authorize('admin', 'sub_admin', 'channel_partner'), async (req, res) => {
  try {
    const isChannelPartner = req.user.role === 'channel_partner';
    const partnerId = req.user.id;

    let whereClauses = ['b.is_demo_batch = false', 'b.deleted_at IS NULL'];
    let params = [];

    params.push(tenantIdOf(req.user));
    whereClauses.push(`b.tenant_id = $${params.length}`);

    const batchPayBranchId = Number(req.query.branch_id);
    if (Number.isFinite(batchPayBranchId) && batchPayBranchId > 0) {
      params.push(batchPayBranchId);
      whereClauses.push(`b.branch_id = $${params.length}`);
    }

    if (isChannelPartner) {
      params.push(partnerId);
      whereClauses.push(`b.id IN (SELECT batch_id FROM channel_partner_batches WHERE partner_id = $${params.length})`);
    }

    const query = `
      SELECT
        b.id as batch_id,
        b.name as batch_name,
        b.branch_id,
        b.start_date,
        b.end_date,
        b.is_active,
        b.price as batch_price,
        b.total_classes,
        c.language,
        c.level,
        c.title as course_title,
        c.price as course_price,
        COUNT(DISTINCT bs.student_id) as total_students,
        COUNT(DISTINCT CASE WHEN bs.payment_status = 'completed' THEN bs.student_id END) as paid_students,
        COUNT(DISTINCT CASE WHEN bs.payment_status != 'completed' OR bs.payment_status IS NULL THEN bs.student_id END) as pending_students,
        ${isChannelPartner
          ? '0'
          : `COALESCE((SELECT SUM(p.amount) FROM payments p
               WHERE p.batch_id = b.id AND p.tenant_id = b.tenant_id
                 AND (p.payment_status IN ('completed', 'partial') OR p.payment_type = 'refund')), 0)`} as total_collected,
        CASE
          WHEN b.end_date < NOW() THEN 'completed'
          WHEN b.start_date > NOW() THEN 'upcoming'
          ELSE 'live'
        END as batch_status
      FROM batches b
      JOIN courses c ON b.course_id = c.id
      LEFT JOIN batch_students bs ON b.id = bs.batch_id AND bs.status = 'active'
        AND bs.tenant_id = b.tenant_id
      WHERE ${whereClauses.join(' AND ')}
      GROUP BY b.id, b.name, b.branch_id, b.start_date, b.end_date, b.is_active, b.price, b.total_classes, c.language, c.level, c.title, c.price
      ORDER BY b.start_date DESC
    `;

    const result = await pool.query(query, params);
    res.json({ batches: result.rows });
  } catch (error) {
    console.error('Batch payments error:', error);
    res.status(500).json({ error: 'Server error' });
  }
});

// Students with pending payments (due in 3 days or overdue)
router.get('/pending-payments', auth, authorize('admin', 'sub_admin', 'channel_partner'), async (req, res) => {
  try {
    const isChannelPartner = req.user.role === 'channel_partner';
    const partnerId = req.user.id;

    let whereClauses = [
      'u.is_demo = false',
      'b.is_demo_batch = false',
      '(e.payment_status = \'pending\' OR e.payment_status IS NULL)',
      'b.is_active = true',
      'bs.status = \'active\'',
      'b.deleted_at IS NULL'
    ];
    let params = [];

    params.push(tenantIdOf(req.user));
    whereClauses.push(`b.tenant_id = $${params.length}`);
    whereClauses.push('u.tenant_id = b.tenant_id');

    const pendingBranchId = Number(req.query.branch_id);
    if (Number.isFinite(pendingBranchId) && pendingBranchId > 0) {
      params.push(pendingBranchId);
      whereClauses.push(`b.branch_id = $${params.length}`);
    }

    if (isChannelPartner) {
      params.push(partnerId);
      whereClauses.push(`b.id IN (SELECT batch_id FROM channel_partner_batches WHERE partner_id = $${params.length})`);
    }

    const query = `
      SELECT
        u.id as student_id,
        u.name as student_name,
        u.email as student_email,
        b.id as batch_id,
        b.name as batch_name,
        b.branch_id,
        b.start_date,
        c.language,
        c.level,
        c.price as course_price,
        e.payment_status,
        e.enrolled_at,
        e.id as enrollment_id
      FROM batch_students bs
      JOIN users u ON bs.student_id = u.id
      JOIN batches b ON bs.batch_id = b.id
      JOIN courses c ON b.course_id = c.id
      LEFT JOIN enrollments e ON e.user_id = u.id AND e.course_id = c.id
        AND e.tenant_id = b.tenant_id
      WHERE ${whereClauses.join(' AND ')}
      ORDER BY b.start_date ASC
    `;

    const result = await pool.query(query, params);

    const hideEmails = req.user.role === 'sub_admin' || req.user.role === 'channel_partner';
    const students = result.rows.map(s => ({
      ...s,
      student_email: hideEmails ? maskEmail(s.student_email, req.user.role) : s.student_email
    }));

    res.json({ students });
  } catch (error) {
    console.error('Pending payments error:', error);
    res.status(500).json({ error: 'Server error' });
  }
});

// All students for payment management (no demo accounts)
router.get('/all-students-payments', auth, authorize('admin', 'sub_admin', 'channel_partner'), async (req, res) => {
  try {
    const isChannelPartner = req.user.role === 'channel_partner';
    const partnerId = req.user.id;

    let whereClauses = [
      "u.role = 'student'",
      "(u.is_demo = false OR u.is_demo IS NULL)",
      "b.is_demo_batch = false",
      "b.deleted_at IS NULL"
    ];
    let params = [];

    params.push(tenantIdOf(req.user));
    whereClauses.push(`b.tenant_id = $${params.length}`);
    whereClauses.push('u.tenant_id = b.tenant_id');

    const allPayBranchId = Number(req.query.branch_id);
    if (Number.isFinite(allPayBranchId) && allPayBranchId > 0) {
      params.push(allPayBranchId);
      whereClauses.push(`b.branch_id = $${params.length}`);
    }

    if (isChannelPartner) {
      params.push(partnerId);
      whereClauses.push(`b.id IN (SELECT batch_id FROM channel_partner_batches WHERE partner_id = $${params.length})`);
    }

    const query = `
      SELECT
        u.id, u.name, u.email,
        b.id as batch_id, b.name as batch_name, b.start_date, b.end_date,
        b.price as batch_price,
        b.total_classes,
        c.id as course_id, c.language, c.level, c.price as course_price,
        bs.payment_status,
        bs.paid_amount,
        bs.total_course_price,
        bs.granted_units,
        bs.remaining_units,
        bs.total_units,
        COALESCE((SELECT SUM(p.amount) FROM payments p WHERE p.batch_id = b.id AND p.user_id = u.id
                   AND p.tenant_id = b.tenant_id AND (p.payment_status IN ('completed', 'partial') OR p.payment_type = 'refund')), 0) as payment_amount,
        (SELECT p.id FROM payments p WHERE p.batch_id = b.id AND p.user_id = u.id
           AND p.tenant_id = b.tenant_id ORDER BY p.created_at DESC LIMIT 1) as latest_payment_id,
        NULL as payment_date,
        NULL as enrollment_id,
        bs.enrolled_at, bs.status as batch_status
      FROM users u
      JOIN batch_students bs ON bs.student_id = u.id
      JOIN batches b ON bs.batch_id = b.id
      JOIN courses c ON b.course_id = c.id
      WHERE ${whereClauses.join(' AND ')}
      ORDER BY u.name, b.start_date DESC
    `;

    const result = await pool.query(query, params);

    const hideEmails = req.user.role === 'sub_admin' || req.user.role === 'channel_partner';
    const students = result.rows.map(s => ({
      ...s,
      email: hideEmails ? maskEmail(s.email, req.user.role) : s.email
    }));

    res.json({ students });
  } catch (error) {
    console.error('All students payments error:', error);
    res.status(500).json({ error: 'Server error' });
  }
});

// Get detailed student profile (admin/sub-admin/channel_partner/teacher)
router.get('/users/:id/profile', auth, authorize('admin', 'sub_admin', 'channel_partner', 'teacher'), async (req, res) => {
  try {
    const { id } = req.params;
    const isChannelPartner = req.user.role === 'channel_partner';
    const isSubAdmin = req.user.role === 'sub_admin';
    const isTeacher = req.user.role === 'teacher';
    const hideEmails = isSubAdmin || isChannelPartner || isTeacher;

    // For channel partners, verify the user is a student in one of their assigned batches
    if (isChannelPartner) {
      const accessCheck = await pool.query(
        `SELECT 1 FROM batch_students bs
         WHERE bs.student_id = $1 AND bs.batch_id IN (
           SELECT batch_id FROM channel_partner_batches WHERE partner_id = $2
         )`,
        [id, req.user.id]
      );
      if (accessCheck.rows.length === 0) {
        return res.status(403).json({ error: 'Access denied. This student is not in any of your assigned batches.' });
      }
    }

    // For teachers, verify the user is a student in one of their assigned batches (or self)
    if (isTeacher && String(id) !== String(req.user.id)) {
      const teacherAccessCheck = await pool.query(
        `SELECT 1
           FROM batch_students bs
           JOIN batch_teachers bt ON bt.batch_id = bs.batch_id
          WHERE bs.student_id = $1
            AND bt.teacher_id = $2
            AND bt.tenant_id = $3
          LIMIT 1`,
        [id, req.user.id, tenantIdOf(req.user)]
      );
      if (teacherAccessCheck.rows.length === 0) {
        return res.status(403).json({ error: 'Access denied. This student is not in any of your assigned batches.' });
      }
    }

    // Basic user info
    const userResult = await pool.query(
      `SELECT id, name, email, role, phone, avatar, bio, is_suspended, suspended_until,
              is_demo, demo_expires_at, created_at, updated_at, tenant_id
       FROM users WHERE id = $1`,
      [id]
    );
    // Another institute's student reads as "not found", never as "forbidden", so
    // user ids are not enumerable across tenants.
    const profileGuard = assertSameTenant(req, userResult.rows[0]);
    if (!profileGuard.ok) return res.status(profileGuard.status).json({ error: profileGuard.error });
    const user = userResult.rows[0];
    const profileTenant = tenantIdOf(req.user);

    // Mask sensitive info
    if (hideEmails) {
      user.email = maskEmail(user.email, req.user.role);
      if (user.phone) {
        const { maskPhone } = require('../utils/privacy');
        user.phone = maskPhone(user.phone, req.user.role);
      }
    }

    // Different queries for teachers vs students
    let paidEnrollments = [];
    let teacherBatches = [];
    let attendanceLogs = [];

    if (user.role === 'teacher') {
      // Teacher: show batches they are assigned to with course info
      const teacherRes = await pool.query(
        `SELECT
           bt.batch_id, bt.assigned_at,
           b.name as batch_name, b.start_date, b.end_date, b.is_active,
           c.language, c.level, c.title as course_title, c.price,
           (SELECT COUNT(*) FROM batch_students WHERE batch_id = b.id AND status = 'active'
              AND tenant_id = b.tenant_id) as student_count
         FROM batch_teachers bt
         JOIN batches b ON bt.batch_id = b.id
         JOIN courses c ON b.course_id = c.id
         WHERE bt.teacher_id = $1 AND bt.tenant_id = $2 AND b.tenant_id = $2
         ORDER BY b.start_date DESC`,
        [id, profileTenant]
      );
      teacherBatches = teacherRes.rows;
    } else {
      // Student: show paid enrollments via batch_students
      const paidRes = await pool.query(
        `SELECT
           bs.batch_id, bs.enrolled_at, bs.status as batch_status, bs.progress,
           b.name as batch_name, b.start_date, b.end_date, b.is_active as batch_is_active,
           c.language, c.level, c.title as course_title, c.price,
           COALESCE(e.payment_status, 'pending') as payment_status,
           COALESCE(e.payment_amount, 0) as payment_amount,
           e.payment_date
         FROM batch_students bs
         JOIN batches b ON bs.batch_id = b.id
         JOIN courses c ON b.course_id = c.id
         LEFT JOIN enrollments e ON e.user_id = $1 AND e.course_id = c.id
           AND e.tenant_id = bs.tenant_id
         WHERE bs.student_id = $1 AND bs.tenant_id = $2 AND b.tenant_id = $2
         ORDER BY bs.enrolled_at DESC`,
        [id, profileTenant]
      );
      paidEnrollments = paidRes.rows;

      // ── Attendance Logs: class participation history ───────────────────────
      const attendanceRes = await pool.query(
        `SELECT 
           cp.joined_at,
           cp.left_at,
           lc.title AS class_title,
           lc.scheduled_at,
           lc.actual_duration_minutes,
           b.name AS batch_name,
           b.min_class_duration_minutes,
           CASE 
             WHEN cp.left_at IS NOT NULL AND cp.joined_at IS NOT NULL 
             THEN EXTRACT(EPOCH FROM (cp.left_at - cp.joined_at)) / 60
             ELSE NULL 
           END AS session_minutes
         FROM class_participants cp
         JOIN live_classes lc ON cp.class_id = lc.id
         JOIN batches b ON lc.batch_id = b.id
         WHERE cp.user_id = $1 AND cp.joined_at IS NOT NULL
           AND cp.tenant_id = $2 AND lc.tenant_id = $2 AND b.tenant_id = $2
         ORDER BY cp.joined_at DESC
         LIMIT 50`,
        [id, profileTenant]
      );
      attendanceLogs = attendanceRes.rows;
    }

    // Demo sessions (students only)
    const demoRes = await pool.query(
      `SELECT dr.id, dr.language, dr.batch_level, dr.status, dr.created_at, dr.processed_at,
              b.name as batch_name, b.start_date, b.end_date,
              u.demo_expires_at
       FROM demo_requests dr
       LEFT JOIN batches b ON dr.batch_id = b.id
       LEFT JOIN users u ON u.email = dr.email AND u.is_demo = true
       WHERE dr.email = (SELECT email FROM users WHERE id = $1)
         AND dr.tenant_id = $2
       ORDER BY dr.created_at DESC`,
      [id, profileTenant]
    );

    // Password change indicator (updated_at vs created_at)
    const pwdHistory = [];
    if (user.updated_at && user.updated_at !== user.created_at) {
      pwdHistory.push({ changed_at: user.updated_at, event: 'Account last updated' });
    }

    // Recent activity
    let activityRes;
    if (user.role === 'teacher') {
      activityRes = await pool.query(
        `SELECT 'Assigned to batch' as event, b.name as detail, bt.assigned_at as timestamp
         FROM batch_teachers bt
         JOIN batches b ON bt.batch_id = b.id
         WHERE bt.teacher_id = $1 AND bt.tenant_id = $2 AND b.tenant_id = $2
         UNION ALL
         SELECT 'Live class completed' as event, lc.title as detail, lc.scheduled_at as timestamp
         FROM live_classes lc
         WHERE lc.instructor_id = $1 AND lc.status = 'completed' AND lc.tenant_id = $2
         ORDER BY timestamp DESC
         LIMIT 20`,
        [id, profileTenant]
      );
    } else {
      activityRes = await pool.query(
        `SELECT 'Enrolled in batch' as event, b.name as detail, bs.enrolled_at as timestamp
         FROM batch_students bs
         JOIN batches b ON bs.batch_id = b.id
         WHERE bs.student_id = $1 AND bs.tenant_id = $2 AND b.tenant_id = $2
         UNION ALL
         SELECT 'Joined live class' as event, lc.title as detail, cp.joined_at as timestamp
         FROM class_participants cp
         JOIN live_classes lc ON cp.class_id = lc.id
         WHERE cp.user_id = $1 AND cp.tenant_id = $2 AND lc.tenant_id = $2
         ORDER BY timestamp DESC
         LIMIT 20`,
        [id, profileTenant]
      );
    }

    res.json({
      user,
      paidEnrollments,
      teacherBatches,
      demoSessions: user.role === 'student' ? demoRes.rows : [],
      attendanceLogs: user.role === 'student' ? attendanceLogs : [],
      passwordHistory: pwdHistory,
      recentActivity: activityRes.rows
    });
  } catch (error) {
    console.error('Get user profile error:', error);
    res.status(500).json({ error: 'Failed to load profile' });
  }
});

// Student 360° Progress Card (Polish 2: Parent-Teacher Meeting Ready)
router.get('/users/:id/progress-360', auth, async (req, res) => {
  try {
    const { id } = req.params;
    const viewer = req.user;
    const targetId = parseInt(id, 10);

    if (!Number.isInteger(targetId)) {
      return res.status(400).json({ error: 'Invalid student id' });
    }

    const isSelf = viewer.id === targetId;
    const isFinanceViewer = viewer.role === 'admin' || viewer.role === 'sub_admin';

    // This route used to be `auth`-only, so any logged-in account could read
    // any student's contacts and complete payment ledger by editing the id in
    // the URL. Access is now derived from who the viewer actually is.
    if (viewer.role === 'student' && !isSelf) {
      return res.status(403).json({ error: 'Access denied' });
    }
    if (viewer.is_demo && !isSelf) {
      return res.status(403).json({ error: 'Access denied' });
    }

    // Teachers and channel partners only see students who share one of their
    // batches; anything else (unknown roles included) is denied.
    if (!isFinanceViewer && !isSelf) {
      const scopeSql = viewer.role === 'teacher'
        ? `SELECT 1 AS ok
             FROM batch_students bs
             JOIN batch_teachers bt ON bt.batch_id = bs.batch_id
            WHERE bs.student_id = $1 AND bt.teacher_id = $2
            LIMIT 1`
        : `SELECT 1 AS ok
             FROM batch_students bs
             JOIN channel_partner_batches cpb ON cpb.batch_id = bs.batch_id
            WHERE bs.student_id = $1 AND cpb.partner_id = $2
            LIMIT 1`;

      const scopeRes = await pool.query(scopeSql, [targetId, viewer.id]);
      if (scopeRes.rows.length === 0) {
        return res.status(403).json({ error: 'Access denied' });
      }
    }

    // 1. Fetch user
    const userRes = await pool.query(
      `SELECT u.id, u.name, u.email, u.phone, u.role, u.created_at, u.branch_id, u.roll_number,
              b.name as branch_name
       FROM users u
       LEFT JOIN branches b ON u.branch_id = b.id
       WHERE u.id = $1`,
      [id]
    );

    if (userRes.rows.length === 0) {
      return res.status(404).json({ error: 'Student not found' });
    }
    // The 360 card carries contacts, attendance and the whole fee ledger, so the
    // target must be in the viewer's institute before anything is read.
    const cardGuard = assertSameTenant(req, userRes.rows[0]);
    if (!cardGuard.ok) return res.status(cardGuard.status).json({ error: cardGuard.error });
    const student = userRes.rows[0];
    const cardTenant = tenantIdOf(req.user);

    // Contact details stay masked for everyone except a full admin and the
    // student themself, matching the platform-wide PII policy.
    if (student.role === 'student' && !isSelf && viewer.role !== 'admin') {
      student.email = maskEmail(student.email, viewer.role);
      student.phone = maskPhone(student.phone, viewer.role);
    }

    // 2. Fetch enrolled batches
    const batchesRes = await pool.query(
      `SELECT bs.batch_id, bs.enrolled_at, bs.status, bs.total_units, bs.used_units, bs.remaining_units,
              bs.payment_status, bs.total_course_price, bs.paid_amount, bs.pending_amount,
              b.name as batch_name, b.start_date, b.end_date, b.total_classes,
              c.title as course_title, c.language, c.level
       FROM batch_students bs
       JOIN batches b ON bs.batch_id = b.id
       JOIN courses c ON b.course_id = c.id
       WHERE bs.student_id = $1 AND bs.tenant_id = $2 AND b.tenant_id = $2
       ORDER BY b.start_date DESC`,
      [id, cardTenant]
    );

    const batchIds = batchesRes.rows.map(b => b.batch_id);

    // 3. Attendance 360
    let totalClassesHeld = 0;
    let attendedCount = 0;
    let lateCount = 0;
    let absentCount = 0;
    let recentAttendance = [];

    if (batchIds.length > 0) {
      const heldRes = await pool.query(
        `SELECT lc.id, lc.title, lc.scheduled_at, lc.duration, lc.batch_id, b.name as batch_name,
                cp.joined_at, cp.left_at, cp.status, cp.duration_minutes
         FROM live_classes lc
         JOIN batches b ON lc.batch_id = b.id
         LEFT JOIN class_participants cp ON lc.id = cp.class_id AND cp.user_id = $1
         WHERE lc.batch_id = ANY($2::int[])
           AND (lc.status = 'completed' OR lc.scheduled_at < NOW())
           AND lc.tenant_id = $3
         ORDER BY lc.scheduled_at DESC`,
        [id, batchIds, cardTenant]
      );

      totalClassesHeld = heldRes.rows.length;
      recentAttendance = heldRes.rows.slice(0, 10).map(r => {
        let st = r.status || (r.joined_at ? 'present' : 'absent');
        if (r.joined_at && !r.status) {
          const diffMin = (new Date(r.joined_at) - new Date(r.scheduled_at)) / (1000 * 60);
          if (diffMin > 10) st = 'late';
        }
        return {
          id: r.id,
          title: r.title,
          batch_name: r.batch_name,
          scheduled_at: r.scheduled_at,
          joined_at: r.joined_at,
          status: st,
          duration_minutes: r.duration_minutes || (r.left_at ? Math.round((new Date(r.left_at) - new Date(r.joined_at)) / 60000) : r.duration)
        };
      });

      heldRes.rows.forEach(r => {
        if (r.joined_at || r.status === 'present' || r.status === 'late') {
          attendedCount++;
          if (r.status === 'late') lateCount++;
        } else {
          absentCount++;
        }
      });
    }

    const attendanceRate = totalClassesHeld > 0
      ? Math.round((attendedCount / totalClassesHeld) * 1000) / 10
      : 100;

    // 4. Homework & Assignments 360
    let totalAssignments = 0;
    let submittedCount = 0;
    let gradedCount = 0;
    let totalScore = 0;
    let totalMaxScore = 0;
    let recentSubmissions = [];

    if (batchIds.length > 0) {
      const assignRes = await pool.query(
        `SELECT a.id, a.title, a.due_date, a.max_score, b.name as batch_name,
                s.id as submission_id, s.submitted_at, s.grade, s.letter_grade, s.feedback
         FROM assignments a
         JOIN batches b ON a.batch_id = b.id
         LEFT JOIN assignment_submissions s ON a.id = s.assignment_id AND s.student_id = $1
         WHERE a.batch_id = ANY($2::int[]) AND a.tenant_id = $3
         ORDER BY a.due_date DESC`,
        [id, batchIds, cardTenant]
      );

      totalAssignments = assignRes.rows.length;
      assignRes.rows.forEach(a => {
        if (a.submission_id) {
          submittedCount++;
          if (a.grade !== null) {
            gradedCount++;
            totalScore += parseFloat(a.grade);
            totalMaxScore += parseFloat(a.max_score || 100);
          }
        }
      });

      recentSubmissions = assignRes.rows.slice(0, 8);
    }

    const homeworkSubmissionRate = totalAssignments > 0
      ? Math.round((submittedCount / totalAssignments) * 1000) / 10
      : 100;

    const averageGrade = totalMaxScore > 0
      ? Math.round((totalScore / totalMaxScore) * 1000) / 10
      : null;

    // 5. Financial Ledger 360
    const totalFee = batchesRes.rows.reduce((sum, b) => sum + parseFloat(b.total_course_price || 0), 0);
    const paidAmount = batchesRes.rows.reduce((sum, b) => sum + parseFloat(b.paid_amount || 0), 0);
    const dueAmount = batchesRes.rows.reduce((sum, b) => sum + parseFloat(b.pending_amount || 0), 0);

    // Transaction-level ledger detail (gateway ids, receipt numbers, amounts)
    // is finance-visible roles only; scoped staff get the aggregate below.
    let paymentTxns = [];
    if (isFinanceViewer) {
      const paymentTxnsRes = await pool.query(
        `SELECT id, amount, payment_method, payment_status, transaction_id, receipt_number, payment_date, created_at, notes
         FROM payments
         WHERE user_id = $1 AND tenant_id = $2
         ORDER BY created_at DESC`,
        [id, cardTenant]
      );
      paymentTxns = paymentTxnsRes.rows;
    }

    // 6. Institute info — tenant row wins, the deployment default (tenant 1) is
    // the fallback, mirroring getTenantSetting().
    const settingsRes = await pool.query(
      `SELECT DISTINCT ON (key) key, value FROM system_settings
        WHERE key LIKE 'institute_%' AND tenant_id IN ($1, 1)
        ORDER BY key, tenant_id DESC`,
      [cardTenant]
    );
    const settings = {};
    settingsRes.rows.forEach(r => { settings[r.key] = r.value; });

    // The tenant's admin-editable display name wins; the settings row is the
    // pre-036 fallback, and "Acadynex" is the only literal fallback.
    let tenantInstituteName = '';
    try {
      const tenantRes = await pool.query(
        `SELECT COALESCE(institute_name, name) AS name FROM tenants WHERE id = $1`,
        [cardTenant]
      );
      tenantInstituteName = String(tenantRes.rows[0]?.name || '').trim();
    } catch {
      // Pre-036 schema: fall through to system_settings.
    }

    res.json({
      student,
      batches: batchesRes.rows,
      attendance: {
        total_held: totalClassesHeld,
        attended: attendedCount,
        late: lateCount,
        absent: absentCount,
        attendance_rate: attendanceRate,
        recent: recentAttendance
      },
      homework: {
        total_assigned: totalAssignments,
        submitted: submittedCount,
        pending: totalAssignments - submittedCount,
        submission_rate: homeworkSubmissionRate,
        graded_count: gradedCount,
        average_grade: averageGrade,
        recent: recentSubmissions
      },
      financials: {
        total_fee: totalFee,
        paid_amount: paidAmount,
        due_amount: dueAmount,
        status: dueAmount <= 0 && totalFee > 0 ? 'completed' : paidAmount > 0 ? 'partial' : 'pending',
        transactions: paymentTxns
      },
      institute: {
        name: tenantInstituteName || settings.institute_name || 'Acadynex',
        address: settings.institute_address || 'Acadynex Hub, 4th Floor, Tech Innovation Park, Bengaluru, KA 560103',
    phone: settings.institute_phone || '+91 98765 43210',
    email: settings.institute_email || 'finance@acadynex.vita-m.com',
        signatory: settings.institute_authorized_signatory || 'Academic Director & Mentor'
      },
      generated_at: new Date().toISOString()
    });
  } catch (error) {
    console.error('Get progress 360 error:', error);
    res.status(500).json({ error: 'Server error generating 360 progress card' });
  }
});

// Update user password — institute owner only. A manager who could set any
// staff password could take over another sub_admin account.
router.put('/users/:id/password', auth, requireAdminOnly, async (req, res) => {
  try {
    const { id } = req.params;
    const { password } = req.body;

    const passwordCheck = validatePassword(password);
    if (!passwordCheck.ok) {
      return res.status(400).json({ error: passwordCheck.error });
    }

    const hashedPassword = await bcrypt.hash(password, 10);

    // Owner-only within the caller's own institute: a foreign id must not be
    // resettable, and must not be distinguishable from a missing one.
    const targetRes = await pool.query('SELECT id, tenant_id FROM users WHERE id = $1', [id]);
    const guard = assertSameTenant(req, targetRes.rows[0]);
    if (!guard.ok) return res.status(guard.status).json({ error: guard.error });

    await pool.query(
      'UPDATE users SET password = $1, updated_at = CURRENT_TIMESTAMP WHERE id = $2 AND tenant_id = $3',
      [hashedPassword, id, tenantIdOf(req.user)]
    );

    // Changing someone's password is a takeover action; every existing token
    // must stop working before the new password is used.
    const { revokeUserSessions } = require('../utils/sessions');
    await revokeUserSessions(id);

    res.json({ message: 'Password updated successfully' });
  } catch (error) {
    console.error('Update password error:', error);
    res.status(500).json({ error: 'Failed to update password' });
  }
});

// Get available languages with their levels for teacher assignment
router.get('/available-assignments', auth, authorize('admin'), async (req, res) => {
  try {
    // Get languages with their levels
    const result = await pool.query(`
      SELECT
        l.id as language_id,
        l.name as language_name,
        l.icon as language_icon,
        l.description as language_description,
        COALESCE(
          json_agg(
            json_build_object(
              'id', cl.id,
              'level', cl.level,
              'price', cl.price,
              'duration', cl.duration,
              'sort_order', cl.sort_order
            ) ORDER BY cl.sort_order
          ) FILTER (WHERE cl.id IS NOT NULL),
          '[]'
        ) as levels
      FROM languages l
      LEFT JOIN course_levels cl ON cl.language_id = l.id AND cl.tenant_id = l.tenant_id
      WHERE l.tenant_id = $1
      GROUP BY l.id, l.name, l.icon, l.description
      ORDER BY l.name
    `, [tenantIdOf(req.user)]);

    res.json({ languages: result.rows });
  } catch (error) {
    console.error('Get available assignments error:', error);
    res.status(500).json({ error: 'Server error' });
  }
});

// Get teacher's language/level assignments
router.get('/teachers/:teacherId/assignments', auth, authorize('admin'), async (req, res) => {
  try {
    const { teacherId } = req.params;

    const result = await pool.query(`
      SELECT
        tl.id,
        tl.language_id,
        tl.level_id,
        tl.assigned_at,
        l.name as language_name,
        l.icon as language_icon,
        cl.level,
        cl.price as level_price,
        cl.duration as level_duration
      FROM teacher_languages tl
      JOIN languages l ON tl.language_id = l.id
      LEFT JOIN course_levels cl ON tl.level_id = cl.id
      WHERE tl.teacher_id = $1 AND tl.tenant_id = $2
      ORDER BY l.name, cl.sort_order
    `, [teacherId, tenantIdOf(req.user)]);

    res.json({ assignments: result.rows });
  } catch (error) {
    console.error('Get teacher assignments error:', error);
    res.status(500).json({ error: 'Server error' });
  }
});

// Assign teacher to language (all levels) or specific level
router.post('/teachers/:teacherId/assignments', auth, authorize('admin'), async (req, res) => {
  try {
    const { teacherId } = req.params;
    const { language_id, level_id } = req.body;
    const assignTenant = tenantIdOf(req.user);

    // Verify teacher exists
    const teacherCheck = await pool.query(
      'SELECT id, role, tenant_id FROM users WHERE id = $1',
      [teacherId]
    );
    const guard = assertSameTenant(req, teacherCheck.rows[0]);
    if (!guard.ok) return res.status(guard.status).json({ error: guard.error });

    if (teacherCheck.rows[0].role !== 'teacher') {
      return res.status(400).json({ error: 'User is not a teacher' });
    }

    // Validate language_id is required
    if (!language_id) {
      return res.status(400).json({ error: 'language_id is required' });
    }

    // The language being assigned is a tenant-owned row too — taking the id from
    // the body unvalidated would let an institute point its teacher at another's
    // catalogue.
    const langRes = await pool.query(
      'SELECT id FROM languages WHERE id = $1 AND tenant_id = $2',
      [language_id, assignTenant]
    );
    if (langRes.rows.length === 0) {
      return res.status(404).json({ error: 'Language not found' });
    }

    // If level_id is provided, verify it belongs to the language
    if (level_id) {
      const levelCheck = await pool.query(
        'SELECT id FROM course_levels WHERE id = $1 AND language_id = $2 AND tenant_id = $3',
        [level_id, language_id, assignTenant]
      );
      if (levelCheck.rows.length === 0) {
        return res.status(400).json({ error: 'Level does not belong to this language' });
      }
    }

    // Duplicate guard: check if this exact assignment already exists
    const dupCheck = await pool.query(
      `SELECT id FROM teacher_languages
       WHERE teacher_id = $1 AND language_id = $2
         AND (level_id = $3 OR (level_id IS NULL AND $3 IS NULL))`,
      [teacherId, language_id, level_id || null]
    );
    if (dupCheck.rows.length > 0) {
      return res.status(400).json({ error: 'Teacher is already assigned to this language/level' });
    }

    // Conflict guard 1: adding a specific level but full-language access already exists
    if (level_id) {
      const fullLangCheck = await pool.query(
        `SELECT id FROM teacher_languages
         WHERE teacher_id = $1 AND language_id = $2 AND level_id IS NULL`,
        [teacherId, language_id]
      );
      if (fullLangCheck.rows.length > 0) {
        return res.status(400).json({
          error: 'Teacher already has Full Language Access (All Levels) for this language. A specific level assignment is redundant — remove the full-language assignment first if you want to restrict to specific levels.'
        });
      }
    }

    // Conflict guard 2: adding full-language but specific level assignments already exist
    if (!level_id) {
      const specificLevelsCheck = await pool.query(
        `SELECT id FROM teacher_languages
         WHERE teacher_id = $1 AND language_id = $2 AND level_id IS NOT NULL`,
        [teacherId, language_id]
      );
      if (specificLevelsCheck.rows.length > 0) {
        return res.status(400).json({
          error: 'Teacher already has specific level assignments for this language. Remove them first before assigning Full Language Access, or add the remaining levels individually.'
        });
      }
    }

    // Insert assignment (level_id NULL = full language access)
    const result = await pool.query(`
      INSERT INTO teacher_languages (teacher_id, language_id, level_id, assigned_by, tenant_id)
      VALUES ($1, $2, $3, $4, $5)
      RETURNING *
    `, [teacherId, language_id, level_id || null, req.user.id, assignTenant]);

    res.status(201).json({
      assignment: result.rows[0],
      message: level_id ? 'Teacher assigned to level successfully' : 'Teacher assigned to language (all levels)'
    });
  } catch (error) {
    console.error('Assign teacher error:', error);
    if (error.code === '23505') {
      return res.status(400).json({ error: 'Teacher already assigned to this language/level' });
    }
    res.status(500).json({ error: 'Server error' });
  }
});

// Sync teacher language/level assignments — replaces current state with desired state.
// PUT /admin/teachers/:teacherId/assignments/sync
// Body: { language_id, level_ids: [1,2,3] }
//   level_ids = [] → remove ALL assignments for this language
//   level_ids = [1,2] → keep/add those levels, remove any others
// This is the single source of truth for the checkbox UI.
router.put('/teachers/:teacherId/assignments/sync', auth, authorize('admin'), async (req, res) => {
  const client = await pool.connect();
  try {
    const { teacherId } = req.params;
    const { language_id, level_ids = [] } = req.body;
    const syncTenant = tenantIdOf(req.user);

    if (!language_id) {
      return res.status(400).json({ error: 'language_id is required' });
    }

    const langRes = await client.query(
      'SELECT id FROM languages WHERE id = $1 AND tenant_id = $2',
      [language_id, syncTenant]
    );
    if (langRes.rows.length === 0) {
      return res.status(404).json({ error: 'Language not found' });
    }

    // Only ever touch this institute's teacher, and only its own assignment rows.
    const teacherRes = await client.query('SELECT id, tenant_id FROM users WHERE id = $1', [teacherId]);
    const guard = assertSameTenant(req, teacherRes.rows[0]);
    if (!guard.ok) return res.status(guard.status).json({ error: guard.error });

    await client.query('BEGIN');

    // Fetch current assignments for this teacher + language
    const currentRes = await client.query(
      `SELECT id, level_id FROM teacher_languages
       WHERE teacher_id = $1 AND language_id = $2 AND tenant_id = $3`,
      [teacherId, language_id, syncTenant]
    );
    const current = currentRes.rows; // [{id, level_id}, ...]

    const desiredIds = level_ids.map(id => parseInt(id, 10));

    // IDs to remove: currently assigned but not in desired list
    const toRemove = current.filter(row => {
      if (row.level_id === null) return true; // always remove full-language access row
      return !desiredIds.includes(row.level_id);
    });

    // Level IDs to add: desired but not currently assigned
    const currentLevelIds = current
      .filter(r => r.level_id !== null)
      .map(r => r.level_id);
    const toAdd = desiredIds.filter(id => !currentLevelIds.includes(id));

    // Remove stale assignments
    for (const row of toRemove) {
      await client.query(
        'DELETE FROM teacher_languages WHERE id = $1',
        [row.id]
      );
    }

    // Add new assignments
    for (const levelId of toAdd) {
      await client.query(
        `INSERT INTO teacher_languages (teacher_id, language_id, level_id, assigned_by, tenant_id)
         VALUES ($1, $2, $3, $4, $5)
         ON CONFLICT DO NOTHING`,
        [teacherId, language_id, levelId, req.user.id, syncTenant]
      );
    }

    await client.query('COMMIT');

    // Return updated assignments for this teacher
    const updatedRes = await pool.query(
      `SELECT tl.*, l.name as language_name, l.icon as language_icon,
              cl.level, cl.id as level_id
       FROM teacher_languages tl
       JOIN languages l ON tl.language_id = l.id
       LEFT JOIN course_levels cl ON tl.level_id = cl.id
       WHERE tl.teacher_id = $1 AND tl.tenant_id = $2
       ORDER BY l.name, cl.level`,
      [teacherId, syncTenant]
    );

    res.json({
      message: 'Assignments synced successfully',
      assignments: updatedRes.rows,
      removed: toRemove.length,
      added: toAdd.length,
    });
  } catch (error) {
    await client.query('ROLLBACK');
    console.error('Sync teacher assignments error:', error);
    res.status(500).json({ error: 'Server error' });
  } finally {
    client.release();
  }
});

// Get available teachers for a specific batch based on teacher_languages assignments
router.get('/batches/:batchId/available-teachers', auth, authorize('admin', 'sub_admin', 'channel_partner'), async (req, res) => {
  try {
    const { batchId } = req.params;
    const avTenant = tenantIdOf(req.user);

    // Get batch info (language_id, level_id)
    const batchRes = await pool.query(
      'SELECT language_id, level_id FROM batches WHERE id = $1 AND tenant_id = $2 AND deleted_at IS NULL',
      [batchId, avTenant]
    );

    if (batchRes.rows.length === 0) {
      return res.status(404).json({ error: 'Batch not found' });
    }

    const { language_id, level_id } = batchRes.rows[0];

    // Get teachers who are assigned to this batch's language/level
    // Rules:
    // - If teacher has full language access (level_id = NULL), they can teach any level of that language
    // - If teacher has specific level assignment, they can only teach that specific level
    let query;
    let params;

    if (level_id) {
      // Batch has specific level - get teachers with:
      // 1. Full language access for this language, OR
      // 2. Specific level assignment for this level
      query = `
        SELECT DISTINCT u.id, u.name, u.email
        FROM users u
        JOIN teacher_languages tl ON u.id = tl.teacher_id
        WHERE u.role = 'teacher'
          AND tl.language_id = $1
          AND (tl.level_id IS NULL OR tl.level_id = $2)
          AND u.tenant_id = $3 AND tl.tenant_id = $3
        ORDER BY u.name
      `;
      params = [language_id, level_id, avTenant];
    } else {
      // Batch is for full language - get teachers with:
      // 1. Full language access (level_id = NULL)
      query = `
        SELECT DISTINCT u.id, u.name, u.email
        FROM users u
        JOIN teacher_languages tl ON u.id = tl.teacher_id
        WHERE u.role = 'teacher'
          AND tl.language_id = $1
          AND tl.level_id IS NULL
          AND u.tenant_id = $2 AND tl.tenant_id = $2
        ORDER BY u.name
      `;
      params = [language_id, avTenant];
    }

    const result = await pool.query(query, params);

    const hideEmails = req.user.role === 'sub_admin' || req.user.role === 'channel_partner';
    const teachers = result.rows.map(t => ({
      ...t,
      email: hideEmails ? maskEmail(t.email, req.user.role) : t.email
    }));

    res.json({ teachers });
  } catch (error) {
    console.error('Get available teachers error:', error);
    res.status(500).json({ error: 'Server error' });
  }
});

// Remove teacher assignment
router.delete('/teachers/:teacherId/assignments/:assignmentId', auth, authorize('admin'), async (req, res) => {
  try {
    const { teacherId, assignmentId } = req.params;

    const result = await pool.query(
      'DELETE FROM teacher_languages WHERE id = $1 AND teacher_id = $2 AND tenant_id = $3 RETURNING *',
      [assignmentId, teacherId, tenantIdOf(req.user)]
    );

    if (result.rows.length === 0) {
      return res.status(404).json({ error: 'Assignment not found' });
    }

    res.json({ message: 'Teacher assignment removed successfully' });
  } catch (error) {
    console.error('Remove teacher assignment error:', error);
    res.status(500).json({ error: 'Server error' });
  }
});

// Deactivate student from batch (temporary removal)
router.put('/batch-students/:batchId/:studentId/deactivate', auth, authorize('admin', 'sub_admin', 'channel_partner'), async (req, res) => {
  try {
    const { batchId, studentId } = req.params;

    if (req.user.role === 'channel_partner') {
      const partnerCheck = await pool.query(
        'SELECT 1 FROM channel_partner_batches WHERE partner_id = $1 AND batch_id = $2',
        [req.user.id, batchId]
      );
      if (partnerCheck.rows.length === 0) {
        return res.status(403).json({ error: 'Access denied: this batch is not assigned to you' });
      }
    }

    const result = await pool.query(
      `UPDATE batch_students 
       SET status = 'deactivated',
           -- Deactivation is an ADMIN hold, carried by status. Clear the
           -- system payment lock here so the financial sync (which only lifts
           -- a lock when access_status='locked') cannot mistake this hold for
           -- a pending-due lock and reactivate the student on the next payment.
           access_status = 'active',
           updated_at = NOW()
       WHERE batch_id = $1 AND student_id = $2 AND tenant_id = $3
       RETURNING *`,
      [batchId, studentId, tenantIdOf(req.user)]
    );

    if (result.rows.length === 0) {
      return res.status(404).json({ error: 'Student not found in this batch' });
    }

    const cache = require('../utils/cache');
    cache.invalidate(`student-batches:${studentId}`);
    cache.invalidate(`my-classes:${studentId}`);

    res.json({ message: 'Student deactivated from batch', assignment: result.rows[0] });
  } catch (error) {
    console.error('Deactivate student error:', error);
    res.status(500).json({ error: 'Server error' });
  }
});

// Reactivate student in batch
router.put('/batch-students/:batchId/:studentId/activate', auth, authorize('admin', 'sub_admin', 'channel_partner'), async (req, res) => {
  try {
    const { batchId, studentId } = req.params;

    if (req.user.role === 'channel_partner') {
      const partnerCheck = await pool.query(
        'SELECT 1 FROM channel_partner_batches WHERE partner_id = $1 AND batch_id = $2',
        [req.user.id, batchId]
      );
      if (partnerCheck.rows.length === 0) {
        return res.status(403).json({ error: 'Access denied: this batch is not assigned to you' });
      }
    }

    const result = await pool.query(
      `UPDATE batch_students 
       SET status = 'active',
           updated_at = NOW()
       WHERE batch_id = $1 AND student_id = $2 AND tenant_id = $3
       RETURNING *`,
      [batchId, studentId, tenantIdOf(req.user)]
    );

    if (result.rows.length === 0) {
      return res.status(404).json({ error: 'Student not found in this batch' });
    }

    // Lifting the admin hold must not blindly unlock the classroom: recompute
    // access_status from the credit balance so a student with zero credits is
    // still payment-locked (status active + access_status locked).
    const { syncStudentFinancials } = require('../services/financialSyncService');
    const updated = await syncStudentFinancials(null, batchId, studentId);

    const cache = require('../utils/cache');
    cache.invalidate(`student-batches:${studentId}`);
    cache.invalidate(`my-classes:${studentId}`);

    res.json({ message: 'Student reactivated in batch', assignment: updated });
  } catch (error) {
    console.error('Activate student error:', error);
    res.status(500).json({ error: 'Server error' });
  }
});

// Send admin notification to student
router.post('/notifications/send', auth, authorize('admin', 'sub_admin'), async (req, res) => {
  try {
    const { user_id, title, message, type } = req.body;

    if (!user_id || !title || !message) {
      return res.status(400).json({ error: 'user_id, title, and message are required' });
    }

    // Check if notifications table exists
    const tableCheck = await pool.query(
      `SELECT column_name FROM information_schema.columns
       WHERE table_name = 'notifications' AND column_name = 'user_id'`
    );

    if (tableCheck.rows.length === 0) {
      return res.status(501).json({ error: 'Notifications feature not available' });
    }

    // The recipient has to be one of this institute's accounts.
    const recipientRes = await pool.query('SELECT id, tenant_id FROM users WHERE id = $1', [user_id]);
    const guard = assertSameTenant(req, recipientRes.rows[0]);
    if (!guard.ok) return res.status(guard.status).json({ error: guard.error });

    const result = await pool.query(
      `INSERT INTO notifications (user_id, type, title, message, tenant_id)
       VALUES ($1, $2, $3, $4, $5)
       RETURNING *`,
      [user_id, type || 'admin_note', title, message, tenantIdOf(req.user)]
    );

    res.status(201).json({ 
      notification: result.rows[0],
      message: 'Notification sent successfully'
    });
  } catch (error) {
    console.error('Send notification error:', error);
    res.status(500).json({ error: 'Server error' });
  }
});

// Get notifications for current user
router.get('/notifications', auth, async (req, res) => {
  try {
    const notifCheck = await pool.query(
      `SELECT column_name FROM information_schema.columns
       WHERE table_name = 'notifications' AND column_name = 'user_id'`
    );
    if (notifCheck.rows.length === 0) {
      return res.json({ notifications: [], unread_count: 0 });
    }

    const result = await pool.query(
      `SELECT * FROM notifications
        WHERE user_id = $1 AND tenant_id = $2
        ORDER BY created_at DESC LIMIT 50`,
      [req.user.id, tenantIdOf(req.user)]
    );
    const unread = result.rows.filter(n => !n.is_read).length;
    res.json({ notifications: result.rows, unread_count: unread });
  } catch (error) {
    console.error('Get notifications error:', error);
    res.status(500).json({ error: 'Server error' });
  }
});

// Mark notification as read
router.put('/notifications/:id/read', auth, async (req, res) => {
  try {
    await pool.query(
      'UPDATE notifications SET is_read = true WHERE id = $1 AND user_id = $2 AND tenant_id = $3',
      [req.params.id, req.user.id, tenantIdOf(req.user)]
    );
    res.json({ message: 'Notification marked as read' });
  } catch (error) {
    res.status(500).json({ error: 'Server error' });
  }
});

// Mark all notifications as read
router.put('/notifications/read-all', auth, async (req, res) => {
  try {
    await pool.query(
      'UPDATE notifications SET is_read = true WHERE user_id = $1 AND tenant_id = $2',
      [req.user.id, tenantIdOf(req.user)]
    );
    res.json({ message: 'All notifications marked as read' });
  } catch (error) {
    res.status(500).json({ error: 'Server error' });
  }
});

// ============================================
// BATCH ANALYTICS (admin)
// ============================================

// Get batch analytics including class count, total duration, recordings
router.get('/batches/:batchId/analytics', auth, authorize('admin'), async (req, res) => {
  try {
    const { batchId } = req.params;
    const anTenant = tenantIdOf(req.user);

    const statsRes = await pool.query(
      `SELECT
         b.id, b.name, b.start_date, b.end_date,
         c.language, c.level, c.title as course_title,
         COUNT(DISTINCT lc.id) FILTER (WHERE lc.status = 'completed') as completed_classes,
         COUNT(DISTINCT lc.id) as total_classes,
         COALESCE(SUM(lc.duration) FILTER (WHERE lc.status = 'completed'), 0) as total_duration_minutes,
         COUNT(DISTINCT bs.student_id) FILTER (WHERE bs.status = 'active') as active_students
       FROM batches b
       JOIN courses c ON b.course_id = c.id
       LEFT JOIN live_classes lc ON lc.batch_id = b.id AND lc.tenant_id = b.tenant_id
       LEFT JOIN batch_students bs ON bs.batch_id = b.id AND bs.tenant_id = b.tenant_id
       WHERE b.id = $1 AND b.tenant_id = $2 AND b.deleted_at IS NULL
       GROUP BY b.id, b.name, b.start_date, b.end_date, c.language, c.level, c.title`,
      [batchId, anTenant]
    );

    if (statsRes.rows.length === 0) {
      return res.status(404).json({ error: 'Batch not found' });
    }

    // Get recordings for this batch
    const recordingsRes = await pool.query(
      `SELECT cr.id, cr.class_id, cr.file_path, cr.file_name, cr.duration, cr.file_size,
              cr.created_at,
              lc.title as class_title, lc.scheduled_at
       FROM class_recordings cr
       JOIN live_classes lc ON cr.class_id = lc.id
       WHERE lc.batch_id = $1 AND lc.tenant_id = $2 AND cr.tenant_id = $2
       ORDER BY lc.scheduled_at DESC`,
      [batchId, anTenant]
    );

    const recordings = recordingsRes.rows.map(r => {
      const rel = r.file_path || r.file_name;
      return {
        ...r,
        stream_url: rel
          ? `${process.env.BACKEND_URL || 'https://acadynex.vita-m.com'}/class-recordings/${rel}`
          : null
      };
    });

    res.json({ analytics: statsRes.rows[0], recordings });
  } catch (error) {
    console.error('Batch analytics error:', error);
    res.status(500).json({ error: 'Server error' });
  }
});

// Get all teachers (for batch creation dropdown)
router.get('/all-teachers', auth, authorize('admin', 'sub_admin', 'channel_partner'), async (req, res) => {
  try {
    const result = await pool.query(
      `SELECT id, name, email FROM users
        WHERE role = 'teacher' AND tenant_id = $1
        ORDER BY name`,
      [tenantIdOf(req.user)]
    );
    res.json({ teachers: result.rows });
  } catch (error) {
    res.status(500).json({ error: 'Server error' });
  }
});

// Get teachers filtered by language_id + level_id (for batch creation teacher dropdown)
// Returns teachers who have full language access OR the specific level assigned.
// ?language_id=X&level_id=Y  — both required for filtering; omit both to get all teachers.
router.get('/teachers/by-language-level', auth, authorize('admin'), async (req, res) => {
  try {
    const { language_id, level_id } = req.query;
    const tlTenant = tenantIdOf(req.user);

    if (!language_id) {
      // No filter — return all teachers
      const result = await pool.query(
        `SELECT id, name, email FROM users
          WHERE role = 'teacher' AND tenant_id = $1
          ORDER BY name`,
        [tlTenant]
      );
      return res.json({ teachers: result.rows });
    }

    // Teachers with full language access OR specific level assignment
    const result = await pool.query(
      `SELECT DISTINCT u.id, u.name, u.email
       FROM users u
       JOIN teacher_languages tl ON u.id = tl.teacher_id
       WHERE u.role = 'teacher'
         AND tl.language_id = $1
         AND (tl.level_id IS NULL OR ($2::int IS NOT NULL AND tl.level_id = $2::int))
         AND u.tenant_id = $3 AND tl.tenant_id = $3
       ORDER BY u.name`,
      [parseInt(language_id), level_id ? parseInt(level_id) : null, tlTenant]
    );

    res.json({ teachers: result.rows });
  } catch (error) {
    console.error('Get teachers by language/level error:', error);
    res.status(500).json({ error: 'Server error' });
  }
});

// Send notification to a user
router.post('/send-notification', auth, authorize('admin'), async (req, res) => {
  try {
    const { user_id, title, message, type } = req.body;
    if (!user_id || !title || !message) {
      return res.status(400).json({ error: 'user_id, title, and message are required' });
    }
    const recipientRes = await pool.query('SELECT id, tenant_id FROM users WHERE id = $1', [user_id]);
    const guard = assertSameTenant(req, recipientRes.rows[0]);
    if (!guard.ok) return res.status(guard.status).json({ error: guard.error });

    await pool.query(
      `INSERT INTO notifications (user_id, title, message, type, created_at, tenant_id)
       VALUES ($1, $2, $3, $4, NOW(), $5)`,
      [user_id, title, message, type || 'general', tenantIdOf(req.user)]
    );
    res.json({ message: 'Notification sent successfully' });
  } catch (error) {
    console.error('Send notification error:', error);
    res.status(500).json({ error: 'Server error' });
  }
});

// ============================================================
// FINANCIAL RECONCILIATION (admin only)
// POST /admin/financial/reconcile
// Reconciles all financial data for a batch or all batches.
// Use this to fix any data inconsistencies.
// ============================================================
router.post('/financial/reconcile', auth, authorize('admin'), requireAdminOnly, async (req, res) => {
  try {
    const { batch_id } = req.body;
    const { reconcileBatchFinancials, getFinancialSummary } = require('../services/financialSyncService');
    const recTenant = tenantIdOf(req.user);

    if (batch_id) {
      // Reconcile specific batch
      const batchRes = await pool.query(
        'SELECT id, tenant_id FROM batches WHERE id = $1',
        [batch_id]
      );
      const guard = assertSameTenant(req, batchRes.rows[0]);
      if (!guard.ok) return res.status(guard.status).json({ error: guard.error });

      const result = await reconcileBatchFinancials(batch_id);
      res.json({
        message: `Reconciliation complete for batch ${batch_id}`,
        ...result,
      });
    } else {
      // Reconcile all batches — this one rewrites rows, so it must never reach
      // past the caller's institute.
      const batchesRes = await pool.query(
        'SELECT id FROM batches WHERE (is_demo_batch = false OR is_demo_batch IS NULL) AND tenant_id = $1',
        [recTenant]
      );
      
      const results = [];
      for (const row of batchesRes.rows) {
        try {
          const result = await reconcileBatchFinancials(row.id);
          results.push(result);
        } catch (err) {
          console.error(`Reconciliation failed for batch ${row.id}:`, err.message);
          results.push({ batch_id: row.id, error: err.message });
        }
      }
      
      const summary = await getFinancialSummary(null, tenantIdOf(req.user));

      res.json({
        message: `Reconciliation complete for ${results.length} batch(es)`,
        batches_processed: results.length,
        batches_with_changes: results.filter(r => r.changed_count > 0).length,
        summary,
        details: results,
      });
    }
  } catch (error) {
    console.error('Financial reconciliation error:', error);
    res.status(500).json({ error: error.message });
  }
});

// ============================================================
// FINANCIAL SUMMARY (admin only)
// GET /admin/financial/summary
// Returns financial summary computed from payment ledger.
// ============================================================
router.get('/financial/summary', auth, authorize('admin'), requirePermission('payments', 'read'), async (req, res) => {
  try {
    const { batch_id } = req.query;
    const { getFinancialSummary } = require('../services/financialSyncService');

    let summary;
    if (batch_id) {
      const batchRes = await pool.query('SELECT id, tenant_id FROM batches WHERE id = $1', [parseInt(batch_id)]);
      const guard = assertSameTenant(req, batchRes.rows[0]);
      if (!guard.ok) return res.status(guard.status).json({ error: guard.error });
      summary = await getFinancialSummary(parseInt(batch_id), tenantIdOf(req.user));
    } else {
      // A tenant admin must see their institute, not the platform rollup.
      summary = await getFinancialSummary(null, tenantIdOf(req.user));
    }
    res.json({ summary });
  } catch (error) {
    console.error('Financial summary error:', error);
    res.status(500).json({ error: error.message });
  }
});

// ============================================================
// UNIT DEDUCTION BACKFILL (admin only)
// POST /admin/units/backfill
// Finds all completed classes that have no unit consumption record
// and triggers deduction for each. Safe to run multiple times (idempotent).
// ============================================================
router.post('/units/backfill', auth, authorize('admin'), requireAdminOnly, async (req, res) => {
  try {
    // Find completed classes that belong to a batch and have at least one
    // active student who has NOT yet had units consumed for that class.
    const result = await pool.query(`
      SELECT DISTINCT lc.id as class_id, lc.batch_id
      FROM live_classes lc
      JOIN batch_students bs ON bs.batch_id = lc.batch_id
        AND bs.status = 'active'
        AND bs.tenant_id = lc.tenant_id
      WHERE lc.status = 'completed'
        AND lc.batch_id IS NOT NULL
        AND lc.tenant_id = $1
        AND NOT EXISTS (
          SELECT 1 FROM class_unit_consumption cuc
          WHERE cuc.live_class_id = lc.id
            AND cuc.batch_student_id = bs.id
            AND cuc.tenant_id = lc.tenant_id
        )
      ORDER BY lc.id
    `, [tenantIdOf(req.user)]);

    const classes = result.rows;
    console.log(`🔄 Unit backfill: found ${classes.length} class(es) with missing deductions`);

    let processed = 0;
    const errors = [];

    for (const cls of classes) {
      try {
        await consumeUnitsForClass(cls.class_id, cls.batch_id);
        processed++;
      } catch (err) {
        console.error(`⚠️ Backfill failed for class ${cls.class_id}:`, err.message);
        errors.push({ class_id: cls.class_id, error: err.message });
      }
    }

    res.json({
      message: `Backfill complete. Processed ${processed} of ${classes.length} class(es).`,
      total_found: classes.length,
      processed,
      errors,
    });
  } catch (error) {
    console.error('Unit backfill error:', error);
    res.status(500).json({ error: 'Server error' });
  }
});

// ============================================================
// UNIT SYSTEM DIAGNOSTIC (admin only)
// GET /admin/units/diagnostic
// Shows the real DB state of live_classes — status, whether the
// completion condition is satisfied, and unit consumption counts.
// Use this to confirm whether classes are actually being marked completed.
// ============================================================
router.get('/units/diagnostic', auth, authorize('admin'), async (req, res) => {
  try {
    const diagTenant = tenantIdOf(req.user);
    // 1. Class status snapshot
    const classesRes = await pool.query(`
      SELECT
        lc.id,
        lc.status,
        lc.scheduled_at,
        lc.scheduled_at AT TIME ZONE 'Asia/Kolkata' AS scheduled_ist,
        lc.duration,
        (lc.scheduled_at + (lc.duration * INTERVAL '1 minute')) AT TIME ZONE 'Asia/Kolkata' AS end_time_ist,
        NOW() AT TIME ZONE 'Asia/Kolkata' AS now_ist,
        ((lc.scheduled_at + (lc.duration * INTERVAL '1 minute')) < NOW() - INTERVAL '5 minutes') AS completion_condition_met,
        b.name AS batch_name,
        b.id AS batch_id,
        (SELECT COUNT(*) FROM class_unit_consumption cuc WHERE cuc.live_class_id = lc.id
           AND cuc.tenant_id = lc.tenant_id) AS consumption_records
      FROM live_classes lc
      LEFT JOIN batches b ON lc.batch_id = b.id
      WHERE lc.tenant_id = $1
      ORDER BY lc.scheduled_at DESC
      LIMIT 30
    `, [diagTenant]);

    // 2. batch_students unit snapshot
    const studentsRes = await pool.query(`
      SELECT
        bs.id,
        bs.batch_id,
        b.name AS batch_name,
        u.name AS student_name,
        bs.status,
        bs.access_status,
        bs.total_units,
        bs.remaining_units,
        bs.used_units,
        u.is_demo
      FROM batch_students bs
      JOIN users u ON bs.student_id = u.id
      JOIN batches b ON bs.batch_id = b.id
      WHERE bs.status = 'active' AND bs.tenant_id = $1
        AND u.tenant_id = $1 AND b.tenant_id = $1
      ORDER BY b.name, u.name
    `, [diagTenant]);

    // 3. consumption table
    const consumptionRes = await pool.query(`
      SELECT
        cuc.id,
        cuc.batch_student_id,
        cuc.live_class_id,
        cuc.units_consumed,
        cuc.consumed_at,
        cuc.notes
      FROM class_unit_consumption cuc
      WHERE cuc.tenant_id = $1
      ORDER BY cuc.consumed_at DESC
      LIMIT 50
    `, [diagTenant]);

    // 4. DB server time
    const timeRes = await pool.query(`SELECT NOW() AS db_now, NOW() AT TIME ZONE 'Asia/Kolkata' AS db_now_ist`);

    res.json({
      db_time: timeRes.rows[0],
      classes: classesRes.rows,
      batch_students: studentsRes.rows,
      consumption_records: consumptionRes.rows,
      summary: {
        total_classes: classesRes.rows.length,
        completed: classesRes.rows.filter(r => r.status === 'completed').length,
        scheduled: classesRes.rows.filter(r => r.status === 'scheduled').length,
        live: classesRes.rows.filter(r => r.status === 'live').length,
        should_be_completed_but_arent: classesRes.rows.filter(
          r => r.completion_condition_met && r.status !== 'completed'
        ).length,
        total_consumption_records: consumptionRes.rows.length,
      }
    });
  } catch (error) {
    console.error('Diagnostic error:', error);
    res.status(500).json({ error: error.message });
  }
});

// ============================================================
// FORCE COMPLETE + DEDUCT (admin only)
// POST /admin/units/force-complete
// Immediately marks ALL classes where the completion condition is met
// as 'completed' and runs unit deduction. Use once to fix historical data.
// ============================================================
router.post('/units/force-complete', auth, authorize('admin'), requireAdminOnly, async (req, res) => {
  const { autoExpireClasses } = require('../controllers/liveClassController');
  try {
    console.log('🔧 force-complete: starting...');

    // Step 1: mark all overdue classes completed (same logic as autoExpireClasses)
    const expiredRes = await pool.query(`
      UPDATE live_classes
      SET status = 'completed'
      WHERE status IN ('live', 'scheduled')
        AND tenant_id = $1
        AND (scheduled_at + (duration * INTERVAL '1 minute')) < NOW() - INTERVAL '5 minutes'
      RETURNING id, batch_id, scheduled_at, duration
    `, [tenantIdOf(req.user)]);

    console.log(`🔧 force-complete: marked ${expiredRes.rows.length} class(es) as completed`);

    // Step 2: deduct units for each (awaited, not fire-and-forget)
    const results = [];
    for (const cls of expiredRes.rows) {
      try {
        await consumeUnitsForClass(cls.id, cls.batch_id);
        results.push({ class_id: cls.id, batch_id: cls.batch_id, status: 'deducted' });
      } catch (err) {
        console.error(`❌ force-complete deduction failed for class ${cls.id}:`, err.message);
        results.push({ class_id: cls.id, batch_id: cls.batch_id, status: 'error', error: err.message });
      }
    }

    // Step 3: also run backfill for any completed classes with missing consumption records
    const backfillRes = await pool.query(`
      SELECT DISTINCT lc.id AS class_id, lc.batch_id
      FROM live_classes lc
      JOIN batch_students bs ON bs.batch_id = lc.batch_id AND bs.status = 'active'
        AND bs.tenant_id = lc.tenant_id
      WHERE lc.status = 'completed'
        AND lc.batch_id IS NOT NULL
        AND lc.tenant_id = $1
        AND NOT EXISTS (
          SELECT 1 FROM class_unit_consumption cuc
          WHERE cuc.live_class_id = lc.id AND cuc.batch_student_id = bs.id
            AND cuc.tenant_id = lc.tenant_id
        )
      ORDER BY lc.id
    `, [tenantIdOf(req.user)]);

    console.log(`🔧 force-complete: backfilling ${backfillRes.rows.length} class(es) with missing deductions`);

    for (const cls of backfillRes.rows) {
      try {
        await consumeUnitsForClass(cls.class_id, cls.batch_id);
        results.push({ class_id: cls.class_id, batch_id: cls.batch_id, status: 'backfilled' });
      } catch (err) {
        console.error(`❌ force-complete backfill failed for class ${cls.class_id}:`, err.message);
        results.push({ class_id: cls.class_id, batch_id: cls.batch_id, status: 'error', error: err.message });
      }
    }

    res.json({
      message: 'Force-complete done',
      newly_completed: expiredRes.rows.length,
      backfilled: backfillRes.rows.length,
      results,
    });
  } catch (error) {
    console.error('Force-complete error:', error);
    res.status(500).json({ error: error.message });
  }
});

// ============================================================
// PLATFORM CONSISTENCY & INTEGRITY ENDPOINTS
// ============================================================

/**
 * GET /api/admin/platform/consistency-check
 * Run a full consistency check across the platform.
 * Returns status of data integrity checks and any orphan records found.
 */
router.get('/platform/consistency-check', auth, authorize('admin'), requireAdminOnly, async (req, res) => {
  try {
    const report = await platformSync.checkPlatformConsistency();
    res.json({
      timestamp: new Date().toISOString(),
      ...report
    });
  } catch (error) {
    console.error('Consistency check error:', error);
    res.status(500).json({ error: error.message });
  }
});

/**
 * POST /api/admin/platform/repair
 * Repair data inconsistencies across the platform.
 * Removes orphan records and invalidates stale caches.
 */
router.post('/platform/repair', auth, authorize('admin'), requireAdminOnly, async (req, res) => {
  try {
    const results = await platformSync.repairDataConsistency();
    res.json({
      message: 'Platform repair completed',
      timestamp: new Date().toISOString(),
      ...results
    });
  } catch (error) {
    console.error('Platform repair error:', error);
    res.status(500).json({ error: error.message });
  }
});

/**
 * GET /api/admin/platform/orphan-records
 * List all orphan records that would be cleaned up by repair.
 */
router.get('/platform/orphan-records', auth, authorize('admin'), requireAdminOnly, async (req, res) => {
  try {
    // Deliberately not tenant-filtered: the orphan_records view (000_complete_
    // schema.sql) projects only orphan_type/record_id/reference_id/description,
    // so there is no tenant axis to filter on until the view carries one.
    const result = await pool.query('SELECT * FROM orphan_records LIMIT 100');
    res.json({
      count: result.rowCount,
      records: result.rows
    });
  } catch (error) {
    console.error('Orphan records query error:', error);
    res.status(500).json({ error: error.message });
  }
});

/**
 * POST /api/admin/cache/invalidate
 * Invalidate all caches (useful after manual DB changes).
 */
router.post('/cache/invalidate', auth, authorize('admin'), async (req, res) => {
  try {
    const { pattern } = req.body;
    
    if (pattern) {
      cache.invalidate(pattern);
    } else {
      // Invalidate all known cache patterns. The courses family is keyed
      // per-tenant (see utils/cache#tenantKey), so it needs the namespaced call;
      // the rest still key globally in the controllers that write them.
      cache.invalidateTenant(tenantIdOf(req.user), 'courses:');
      cache.invalidate('batches:');
      cache.invalidate('users:');
      cache.invalidate('student-batches:');
      cache.invalidate('my-classes:');
    }
    
    res.json({ 
      message: pattern ? `Cache invalidated for pattern: ${pattern}` : 'All caches invalidated',
      timestamp: new Date().toISOString()
    });
  } catch (error) {
    console.error('Cache invalidation error:', error);
    res.status(500).json({ error: error.message });
  }
});

// ─────────────────────────────────────────────
// CHANNEL PARTNER BATCH ASSIGNMENTS
// ─────────────────────────────────────────────

// Get all batches for channel partner assignment
//
// Authorization note: this used to be `authorize('admin')` only, while the
// writes it feeds (POST /batches/:id/students and /batches/:id/teachers) allow
// `authorize('admin', 'sub_admin')` + `requirePermission('batches', 'write')`.
// A sub-admin with batches.write could therefore perform the assignment but the
// dropdown that lists the batches returned 403, making the flow impossible for
// them. The read now matches the write.
router.get('/batches-for-assignment', auth, authorize('admin', 'sub_admin'), async (req, res) => {
  try {
    const result = await pool.query(
      `SELECT b.id, b.name, b.start_date, b.is_active, b.is_demo_batch,
              c.title as course_title, c.language, c.level
       FROM batches b
       JOIN courses c ON b.course_id = c.id
       WHERE b.is_active = true AND b.deleted_at IS NULL AND b.tenant_id = $1
       ORDER BY b.start_date DESC`,
      [tenantIdOf(req.user)]
    );
    res.json({ batches: result.rows });
  } catch (error) {
    console.error('Get batches for assignment error:', error);
    res.status(500).json({ error: 'Server error' });
  }
});

// Get batches assigned to a channel partner (Admin only)
router.get('/channel-partners/:id/batches', auth, authorize('admin'), async (req, res) => {
  try {
    const { id } = req.params;
    const partnerRes = await pool.query('SELECT id, tenant_id FROM users WHERE id = $1', [id]);
    const guard = assertSameTenant(req, partnerRes.rows[0]);
    if (!guard.ok) return res.status(guard.status).json({ error: guard.error });

    const result = await pool.query(
      `SELECT b.id, b.name, b.start_date, c.title as course_title, c.language, c.level
       FROM channel_partner_batches cpb
       JOIN batches b ON cpb.batch_id = b.id
       JOIN courses c ON b.course_id = c.id
       WHERE cpb.partner_id = $1 AND cpb.tenant_id = $2 AND b.tenant_id = $2`,
      [id, tenantIdOf(req.user)]
    );
    res.json({ batches: result.rows });
  } catch (error) {
    console.error('Get partner batches error:', error);
    res.status(500).json({ error: 'Server error' });
  }
});

// Sync batches for a channel partner (Add new, remove unchecked) (Admin only)
router.put('/channel-partners/:id/batches/sync', auth, authorize('admin'), async (req, res) => {
  const client = await pool.connect();
  try {
    const { id } = req.params;
    const { batch_ids } = req.body; // Array of batch IDs
    const cpTenant = tenantIdOf(req.user);

    if (!Array.isArray(batch_ids)) {
      return res.status(400).json({ error: 'batch_ids must be an array' });
    }

    const partnerRes = await client.query('SELECT id, tenant_id FROM users WHERE id = $1', [id]);
    const guard = assertSameTenant(req, partnerRes.rows[0]);
    if (!guard.ok) return res.status(guard.status).json({ error: guard.error });

    // Every batch being attached has to be this institute's own.
    const ownBatches = await client.query(
      `SELECT id FROM batches WHERE id = ANY($1::int[]) AND tenant_id = $2`,
      [batch_ids, cpTenant]
    );
    if (ownBatches.rows.length !== new Set(batch_ids.map(Number)).size) {
      return res.status(404).json({ error: 'Batch not found' });
    }

    await client.query('BEGIN');

    // 1. Remove assignments not in the new list
    const removeRes = await client.query(
      'DELETE FROM channel_partner_batches WHERE partner_id = $1 AND tenant_id = $2 AND NOT (batch_id = ANY($3))',
      [id, cpTenant, batch_ids]
    );

    // 2. Add new assignments (skip existing ones)
    let added = 0;
    for (const batchId of batch_ids) {
      const insRes = await client.query(
        `INSERT INTO channel_partner_batches (partner_id, batch_id, assigned_by, tenant_id)
         VALUES ($1, $2, $3, $4)
         ON CONFLICT (partner_id, batch_id) DO NOTHING`,
        [id, batchId, req.user.id, cpTenant]
      );
      if (insRes.rowCount > 0) added++;
    }

    await client.query('COMMIT');

    // Invalidate batch caches so the partner sees updated assignments immediately
    const cache = require('../utils/cache');
    cache.invalidate(`batches:partner:${id}`);
    cache.invalidate('batches:all'); // Also invalidate global list just in case

    // Get updated list
    const updated = await client.query(
      `SELECT b.id, b.name, b.start_date, c.title as course_title, c.language, c.level
       FROM channel_partner_batches cpb
       JOIN batches b ON cpb.batch_id = b.id
       JOIN courses c ON b.course_id = c.id
       WHERE cpb.partner_id = $1 AND cpb.tenant_id = $2 AND b.tenant_id = $2`,
      [id, cpTenant]
    );

    res.json({
      message: 'Batches synced successfully',
      added,
      removed: removeRes.rowCount,
      batches: updated.rows
    });
  } catch (error) {
    await client.query('ROLLBACK');
    console.error('Sync partner batches error:', error);
    res.status(500).json({ error: 'Server error' });
  } finally {
    client.release();
  }
});

// ============================================
// DIGITAL STUDENT ID CARD GENERATOR (Polish 3)
// ============================================

// Helper to get institute settings — the tenant's own row wins, the deployment
// default (tenant 1) is the fallback, so an institute that has not customised
// anything still prints a card.
async function getInstituteSettings(tenantId = 1) {
  const settingsRes = await pool.query(
    `SELECT DISTINCT ON (key) key, value FROM system_settings
      WHERE key LIKE 'institute_%' AND tenant_id IN ($1, 1)
      ORDER BY key, tenant_id DESC`,
    [Number(tenantId) || 1]
  );
  const settings = {};
  settingsRes.rows.forEach(r => { settings[r.key] = r.value; });
  return {
    name: settings['institute_name'] || 'Institute',
    tagline: settings['institute_tagline'] || 'Excellence in Coaching & Learning',
    logo_url: settings['institute_logo_url'] || '/logo.png',
    address: settings['institute_address'] || 'Main Campus, Education Hub',
    phone: settings['institute_phone'] || '+91 98765 43210',
    email: settings['institute_email'] || 'contact@acadynex.com',
    website: settings['institute_website'] || 'https://acadynex.vita-m.com',
    id_card_theme: settings['institute_id_card_theme'] || 'blue'
  };
}

// A date-only column comes back as a JS Date at UTC midnight; toISOString()
// would push it to the previous day west of Greenwich. Strings that already
// carry a calendar date are returned untouched.
function toIsoDateString(value) {
  if (!value) return null;
  if (typeof value === 'string' && /^\d{4}-\d{2}-\d{2}/.test(value)) return value.slice(0, 10);
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return null;
  return date.toISOString().slice(0, 10);
}

// ── Profile photo upload ────────────────────────────────────────────────────
// The shared upload instance is sized for 2 GB recordings and accepts
// documents, so the photo routes narrow it here instead of adding another
// multer instance to middleware/upload.js. Multer's own errors would reach the
// global handler as a 500; this wrapper turns every rejection into a 400.
//
// The file is intentionally NOT unlinked when validation fails, and replacing
// a photo never removes the previous one: the uploads volume is shared with
// every other feature and this endpoint is not allowed to delete user data.
const PHOTO_MAX_BYTES = 5 * 1024 * 1024;
const PHOTO_EXTENSIONS = new Set(['jpg', 'jpeg', 'png', 'webp', 'gif', 'bmp']);

function profilePhotoUpload(req, res, next) {
  const declared = Number(req.headers['content-length'] || 0);
  // Cheap guard before multer spills a multi-gigabyte body to disk. Chunked
  // uploads can omit Content-Length, which is why the size is checked again
  // after the write.
  if (Number.isFinite(declared) && declared > PHOTO_MAX_BYTES + 1024 * 1024) {
    return res.status(400).json({ error: 'Photo must be 5 MB or smaller' });
  }

  upload.single('photo')(req, res, (err) => {
    if (err) {
      if (err.code === 'LIMIT_FILE_SIZE') {
        return res.status(400).json({ error: 'Photo must be 5 MB or smaller' });
      }
      return res.status(400).json({ error: err.message || 'Invalid photo upload' });
    }

    if (!req.file) {
      return res.status(400).json({ error: 'A photo file is required (form field "photo")' });
    }

    const mime = String(req.file.mimetype || '').toLowerCase();
    const ext = path.extname(req.file.filename || req.file.originalname || '')
      .toLowerCase()
      .replace(/^\./, '');

    // SVG is deliberately excluded: it is scriptable, and /uploads serves it as
    // an attachment, so it would save but never render as a photo.
    if (!mime.startsWith('image/') || !PHOTO_EXTENSIONS.has(ext)) {
      return res.status(400).json({ error: 'Photo must be a JPG, PNG, WebP, GIF or BMP image' });
    }
    if (req.file.size > PHOTO_MAX_BYTES) {
      return res.status(400).json({ error: 'Photo must be 5 MB or smaller' });
    }

    next();
  });
}

// 0. Upload / replace a profile photo. Used by the ID card, the admin user-edit
// modal and the student's own profile page. The shared upload middleware writes
// the file to the uploads volume and registers ownership in file_registry; the
// public path is what the card and profile pages render.
router.post(
  '/users/:id/photo',
  auth,
  authorize('admin', 'sub_admin', 'channel_partner'),
  profilePhotoUpload,
  async (req, res) => {
    try {
      const { id } = req.params;
      const isSelf = String(req.user.id) === String(id);

      // Channel partners may only touch students in their own batches.
      // Admins and sub-admins are tenant-scoped by the UPDATE predicate below.
      if (req.user.role === 'channel_partner' && !isSelf) {
        if (!(await canViewStudent(req.user, id))) {
          return res.status(403).json({ error: 'Access denied', code: 'OUT_OF_SCOPE' });
        }
      }

      const publicPath = `/uploads/${req.file.filename}`;
      const updateRes = await pool.query(
        `UPDATE users
            SET photo = $1,
                updated_at = CURRENT_TIMESTAMP
          WHERE id = $2 AND tenant_id = $3
          RETURNING id, name, photo`,
        [publicPath, id, tenantIdOf(req.user)]
      );

      if (updateRes.rows.length === 0) {
        return res.status(404).json({ error: 'Student not found' });
      }

      res.json({
        message: 'Profile photo updated successfully',
        photo: publicPath,
        user: updateRes.rows[0],
      });
    } catch (error) {
      console.error('Update profile photo error:', error);
      res.status(500).json({ error: 'Server error updating profile photo' });
    }
  }
);

// 1. Get ID Card data for a student
router.get('/users/:id/id-card-data', auth, async (req, res) => {
  try {
    const { id } = req.params;
    const isSelf = parseInt(req.user.id, 10) === parseInt(id, 10);
    const isStaff = ['admin', 'sub_admin', 'teacher'].includes(req.user.role);

    if (!isSelf && !isStaff) {
      return res.status(403).json({ error: 'Access denied' });
    }

    // A teacher may read the ID card of a student in one of THEIR batches —
    // not of any student in the institute. The response carries the guardian's
    // emergency contact, blood group and date of birth, so "is staff" was far
    // too wide a test: it let a teacher read the personal details of a student
    // in a different batch, or of another teacher entirely.
    if (!isSelf && req.user.role === 'teacher') {
      const { canViewStudent } = require('../middleware/scope');
      if (!(await canViewStudent(req.user, id))) {
        return res.status(403).json({ error: 'Access denied', code: 'OUT_OF_SCOPE' });
      }
    }

    const userRes = await pool.query(
      `SELECT id, name, email, phone, role, avatar, photo, roll_number, blood_group, emergency_contact, date_of_birth, created_at, tenant_id
       FROM users WHERE id = $1`,
      [id]
    );
    const cardTenant = tenantIdOf(req.user);

    if (userRes.rows.length === 0) {
      return res.status(404).json({ error: 'Student not found' });
    }
    const userGuard = assertSameTenant(req, userRes.rows[0]);
    if (!userGuard.ok) return res.status(userGuard.status).json({ error: userGuard.error });

    const student = userRes.rows[0];

    // Find active batch / course
    const batchRes = await pool.query(
      `SELECT b.id as batch_id, b.name as batch_name, b.start_date, b.end_date,
              c.title as course_title, c.level, c.language
       FROM batch_students bs
       JOIN batches b ON bs.batch_id = b.id
       JOIN courses c ON b.course_id = c.id
       WHERE bs.student_id = $1 AND bs.status IN ('active', 'completed')
         AND bs.tenant_id = $2 AND b.tenant_id = $2
       ORDER BY bs.enrolled_at DESC
       LIMIT 1`,
      [id, cardTenant]
    );

    const batch = batchRes.rows[0] || null;
    const institute = await getInstituteSettings(cardTenant);

    // Auto-generate roll number if not set: ED-{YYYY}-{ID.padStart(5, '0')}
    const currentYear = new Date().getFullYear();
    const formattedRoll = student.roll_number || `ED-${currentYear}-${String(student.id).padStart(5, '0')}`;

    // Verification data
    const validUntilStr = batch?.end_date ? new Date(batch.end_date).toLocaleDateString('en-GB') : `31/03/${currentYear + 1}`;
    // `valid_through` is the same instant in ISO form. The card formats it for
    // display, while `valid_until` stays for existing callers.
    const validThroughIso = toIsoDateString(batch?.end_date) || `${currentYear + 1}-03-31`;
    const verificationData = {
      id: student.id,
      roll: formattedRoll,
      name: student.name,
      batch: batch?.batch_name || 'General',
      institute: institute.name,
      valid_until: validUntilStr
    };

    res.json({
      student: {
        ...student,
        roll_number: formattedRoll,
        batch_id: batch?.batch_id || null,
        batch_name: batch?.batch_name || 'All-Batch Access',
        course_title: batch?.course_title || 'General Curriculum',
        valid_until: validUntilStr,
        valid_through: validThroughIso,
      },
      verification_payload: JSON.stringify(verificationData),
      institute
    });
  } catch (error) {
    console.error('Get ID Card data error:', error);
    res.status(500).json({ error: 'Server error retrieving ID card data' });
  }
});

// 2. Update Student ID Card Metadata (Roll number, blood group, emergency contact, DOB)
router.put('/users/:id/id-card-meta', auth, async (req, res) => {
  try {
    const { id } = req.params;
    const isSelf = parseInt(req.user.id, 10) === parseInt(id, 10);
    const isStaff = ['admin', 'sub_admin'].includes(req.user.role);

    if (!isSelf && !isStaff) {
      return res.status(403).json({ error: 'Access denied' });
    }

    const { roll_number, blood_group, emergency_contact, date_of_birth } = req.body;
    const allowedRoll = isStaff ? roll_number : undefined;

    const updateRes = await pool.query(
      `UPDATE users
       SET roll_number = COALESCE($1, roll_number),
           blood_group = COALESCE($2, blood_group),
           emergency_contact = COALESCE($3, emergency_contact),
           date_of_birth = COALESCE($4, date_of_birth),
           updated_at = CURRENT_TIMESTAMP
       WHERE id = $5 AND tenant_id = $6
       RETURNING id, name, email, roll_number, blood_group, emergency_contact, date_of_birth`,
      [allowedRoll !== undefined ? allowedRoll : null, blood_group || null, emergency_contact || null, date_of_birth || null, id, tenantIdOf(req.user)]
    );

    if (updateRes.rows.length === 0) {
      return res.status(404).json({ error: 'Student not found' });
    }

    res.json({
      message: 'ID card metadata updated successfully',
      student: updateRes.rows[0]
    });
  } catch (error) {
    console.error('Update ID card meta error:', error);
    res.status(500).json({ error: 'Server error updating ID card metadata' });
  }
});

// 3. Bulk Batch ID Cards for printable sheet
router.get('/batches/:batchId/batch-id-cards', auth, authorize('admin', 'sub_admin', 'teacher'), requireBatchScope('batchId'), async (req, res) => {
  try {
    const { batchId } = req.params;
    const sheetTenant = tenantIdOf(req.user);

    const batchRes = await pool.query(
      `SELECT b.id, b.name as batch_name, b.start_date, b.end_date, c.title as course_title
       FROM batches b
       JOIN courses c ON b.course_id = c.id
       WHERE b.id = $1 AND b.tenant_id = $2`,
      [batchId, sheetTenant]
    );

    if (batchRes.rows.length === 0) {
      return res.status(404).json({ error: 'Batch not found' });
    }

    const batch = batchRes.rows[0];
    const institute = await getInstituteSettings(sheetTenant);
    const currentYear = new Date().getFullYear();
    const validUntil = batch.end_date ? new Date(batch.end_date).toLocaleDateString('en-GB') : `31/03/${currentYear + 1}`;
    const validThroughIso = toIsoDateString(batch.end_date) || `${currentYear + 1}-03-31`;

    const studentsRes = await pool.query(
      `SELECT u.id, u.name, u.email, u.phone, u.avatar, u.photo, u.roll_number, u.blood_group, u.emergency_contact, u.date_of_birth
       FROM batch_students bs
       JOIN users u ON bs.student_id = u.id
       WHERE bs.batch_id = $1 AND bs.status IN ('active', 'completed')
         AND bs.tenant_id = $2 AND u.tenant_id = $2
       ORDER BY COALESCE(u.roll_number, u.name) ASC`,
      [batchId, sheetTenant]
    );

    const cards = studentsRes.rows.map(student => {
      const formattedRoll = student.roll_number || `ED-${currentYear}-${String(student.id).padStart(5, '0')}`;
      return {
        ...student,
        roll_number: formattedRoll,
        batch_name: batch.batch_name,
        course_title: batch.course_title,
        valid_until: validUntil,
        valid_through: validThroughIso,
        verification_payload: JSON.stringify({
          id: student.id,
          roll: formattedRoll,
          name: student.name,
          batch: batch.batch_name,
          institute: institute.name,
          valid_until: validUntil
        })
      };
    });

    res.json({
      batch,
      institute,
      total_students: cards.length,
      cards
    });
  } catch (error) {
    console.error('Batch ID cards bulk error:', error);
    res.status(500).json({ error: 'Server error retrieving batch ID cards' });
  }
});

// ============================================
// WHITE-LABEL INSTITUTE BRANDING (V4)
// ============================================
const BRANDING_KEYS = [
  'institute_name',
  'institute_tagline',
  'institute_logo_url',
  'brand_accent_color',
  'institute_address',
  'institute_phone',
  'institute_email',
  'institute_website',
  'institute_gstin',
  'institute_tax_rate_cgst',
  'institute_tax_rate_sgst',
];

// The tenants row owns the display name; system_settings remains the
// pre-036 fallback so an un-migrated database still prints something sane.
async function readTenantInstituteName(tenantId) {
  try {
    const r = await pool.query(
      `SELECT COALESCE(institute_name, name) AS name FROM tenants WHERE id = $1`,
      [Number(tenantId) || 1]
    );
    return String(r.rows[0]?.name || '').trim() || null;
  } catch {
    return null;
  }
}

router.get('/branding', auth, requireManagerPermission('settings', 'read'), async (req, res) => {
  try {
    const tenantId = tenantIdOf(req.user);
    const settingsRes = await pool.query(
      `SELECT DISTINCT ON (key) key, value FROM system_settings
        WHERE key = ANY($1::text[]) AND tenant_id IN ($2, 1)
        ORDER BY key, tenant_id DESC`,
      [BRANDING_KEYS, tenantId]
    );
    const settings = {};
    settingsRes.rows.forEach((r) => { settings[r.key] = r.value; });
    const tenantName = await readTenantInstituteName(tenantId);
    const branding = {
      institute_name: tenantName || settings.institute_name || 'Acadynex',
      institute_tagline: settings.institute_tagline || 'Excellence in Coaching & Learning',
      institute_logo_url: settings.institute_logo_url || '/logo.png',
      brand_accent_color: settings.brand_accent_color || '#2B4162',
      institute_address: settings.institute_address || 'Main Campus, Education Hub',
      institute_phone: settings.institute_phone || '+91 98765 43210',
      institute_email: settings.institute_email || 'contact@acadynex.com',
      institute_website: settings.institute_website || 'https://acadynex.vita-m.com',
      institute_gstin: settings.institute_gstin || '',
      institute_tax_rate_cgst: settings.institute_tax_rate_cgst ?? '9',
      institute_tax_rate_sgst: settings.institute_tax_rate_sgst ?? '9',
    };
    res.json({ branding, ...branding });
  } catch (error) {
    console.error('Get branding error:', error);
    res.status(500).json({ error: 'Server error retrieving branding settings' });
  }
});

router.put('/branding', auth, authorize('admin', 'sub_admin'), requireManagerPermission('settings', 'write'), requireAdminOnly, async (req, res) => {
  try {
    const tenantId = tenantIdOf(req.user);
    const body = req.body || {};
    const updates = {
      institute_name: body.institute_name ?? body.name,
      institute_tagline: body.institute_tagline ?? body.tagline,
      institute_logo_url: body.institute_logo_url ?? body.logo_url ?? body.logoUrl,
      brand_accent_color: body.brand_accent_color ?? body.accent_color ?? body.accentColor,
      institute_address: body.institute_address ?? body.address,
      institute_phone: body.institute_phone ?? body.phone,
      institute_email: body.institute_email ?? body.email,
      institute_website: body.institute_website ?? body.website,
      institute_gstin: body.institute_gstin ?? body.gstin,
      institute_tax_rate_cgst: body.institute_tax_rate_cgst ?? body.cgst,
      institute_tax_rate_sgst: body.institute_tax_rate_sgst ?? body.sgst,
    };

    for (const key of BRANDING_KEYS) {
      if (updates[key] !== undefined && updates[key] !== null) {
        await pool.query(
          `INSERT INTO system_settings (key, value, description, tenant_id, updated_at)
           VALUES ($1, $2, $3, $4, NOW())
           ON CONFLICT (tenant_id, key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()`,
          [key, String(updates[key]).trim(), `Tenant branding setting: ${key}`, tenantId]
        );
      }
    }

    // Keep the tenant row in step with the settings table: certificates and
    // print documents read the tenant name first after migration 036.
    if (updates.institute_name !== undefined && updates.institute_name !== null) {
      try {
        await pool.query(
          'UPDATE tenants SET institute_name = $1 WHERE id = $2',
          [String(updates.institute_name).trim(), tenantId]
        );
      } catch (err) {
        if (err.code !== '42703') throw err; // 42703 = column not yet migrated
      }
    }

    const settingsRes = await pool.query(
      `SELECT DISTINCT ON (key) key, value FROM system_settings
        WHERE key = ANY($1::text[]) AND tenant_id IN ($2, 1)
        ORDER BY key, tenant_id DESC`,
      [BRANDING_KEYS, tenantId]
    );
    const settings = {};
    settingsRes.rows.forEach((r) => { settings[r.key] = r.value; });
    const tenantName = await readTenantInstituteName(tenantId);
    const branding = {
      institute_name: tenantName || settings.institute_name || 'Acadynex',
      institute_tagline: settings.institute_tagline || 'Excellence in Coaching & Learning',
      institute_logo_url: settings.institute_logo_url || '/logo.png',
      brand_accent_color: settings.brand_accent_color || '#2B4162',
      institute_address: settings.institute_address || 'Main Campus, Education Hub',
      institute_phone: settings.institute_phone || '+91 98765 43210',
      institute_email: settings.institute_email || 'contact@acadynex.com',
      institute_website: settings.institute_website || 'https://acadynex.vita-m.com',
      institute_gstin: settings.institute_gstin || '',
      institute_tax_rate_cgst: settings.institute_tax_rate_cgst ?? '9',
      institute_tax_rate_sgst: settings.institute_tax_rate_sgst ?? '9',
    };

    res.json({ message: 'Branding updated successfully', branding, ...branding });
  } catch (error) {
    console.error('Update branding error:', error);
    res.status(500).json({ error: 'Server error updating branding settings' });
  }
});

// ── Global search ────────────────────────────────────────────────────────────
// "I can't find my student" is the recurring complaint against coaching ERPs
// (Entab/Teachmint reviews), and today the console has no answer for it. One
// indexed-ish query per group, tenant-scoped, capped, and PII-masked for the
// roles that do not own the contact details.
// Daily exceptions queue: the handful of things that need a decision today.
// Read-only and tenant-bounded; the client hides buckets a sub-admin's
// permission set cannot open, so a tile never bounces.
router.get('/exceptions', auth, authorize('admin', 'sub_admin'), inboxController.adminExceptions);

// The manager permission catalogue. Readable by a sub_admin so their own
// dialog can render from the same source the enforcer uses; editing someone
// else's permissions stays admin-only on the routes that write them.
router.get('/permission-catalogue', auth, authorize('admin', 'sub_admin'), (req, res) => {
  res.json(require('../permissions/catalogue').toPublicCatalogue());
});

router.get('/search', auth, async (req, res) => {
  const q = String(req.query.q || '').trim();
  const GROUP_LIMIT = 5;
  const ROW_LIMIT = 10;

  // One stable shape for "nothing to search" and every error-less empty result,
  // so the client never has to special-case an early return.
  const emptyResponse = () => ({
    query: q,
    students: [],
    batches: [],
    courses: [],
    receipts: [],
    leads: [],
    groups: {
      students: { items: [], total: 0 },
      cohorts: { items: [], total: 0 },
      payments: { items: [], total: 0 },
      leads: { items: [], total: 0 },
    },
  });

  if (q.length < 2) {
    return res.json(emptyResponse());
  }

  const tenant = tenantIdOf(req.user);
  // Escape LIKE metacharacters before building the pattern: without this a
  // search for "%" returns the whole tenant, and "_" silently widens the query.
  const needle = `%${q.replace(/[\\%_]/g, '\\$&')}%`;
  const role = req.user.role;
  const isAdmin = role === 'admin';
  const isStudent = role === 'student';
  const isTeacher = role === 'teacher';
  const isPartner = role === 'channel_partner';
  const privileged = isPrivileged(req.user);

  try {
    // ── Students ────────────────────────────────────────────────────────────
    // Teachers and partners are restricted in SQL, not after the fact: their
    // visible batches come from batchVisibilitySql, and a student must be
    // enrolled in one of them. The old version queried the whole tenant and
    // post-filtered in JS, which still shipped other teachers' roster rows to
    // the process and, on any early return, to the response.
    const studentParams = [tenant, needle];
    let studentScope = '';
    if (isStudent) {
      studentScope = ' AND 1 = 0';
    } else if (!privileged) {
      const visibleBatches = batchVisibilitySql(req.user, 'b', studentParams);
      studentScope = `
        AND EXISTS (
          SELECT 1
            FROM batch_students bs
            JOIN batches b ON b.id = bs.batch_id AND b.deleted_at IS NULL
           WHERE bs.student_id = u.id
             AND bs.tenant_id = u.tenant_id${visibleBatches}
        )`;
    }

    const studentQuery = pool.query(
      `SELECT u.id, u.name, u.roll_number, u.email, u.phone, u.role, u.is_demo,
              COUNT(*) OVER ()::int AS total_count
         FROM users u
        WHERE u.tenant_id = $1
          AND u.role = 'student'
          AND u.deleted_at IS NULL
          AND (u.name ILIKE $2 OR u.roll_number ILIKE $2
               OR u.email ILIKE $2 OR u.phone ILIKE $2)${studentScope}
        ORDER BY u.name
        LIMIT ${ROW_LIMIT}`,
      studentParams
    );

    // ── Cohorts (batches) ───────────────────────────────────────────────────
    const batchParams = [tenant, needle];
    const batchScope = batchVisibilitySql(req.user, 'b', batchParams);
    const batchQuery = pool.query(
      `SELECT b.id, b.name, b.course_id, b.is_active, b.start_date, b.end_date,
              c.title AS course_title,
              COUNT(*) OVER ()::int AS total_count
         FROM batches b
         LEFT JOIN courses c ON c.id = b.course_id AND c.tenant_id = b.tenant_id
        WHERE b.tenant_id = $1
          AND b.deleted_at IS NULL
          AND (b.name ILIKE $2 OR c.title ILIKE $2)${batchScope}
        ORDER BY b.created_at DESC
        LIMIT ${ROW_LIMIT}`,
      batchParams
    );

    // ── Courses (kept for the pre-existing top-level `courses` key) ─────────
    const courseQuery = pool.query(
      `SELECT id, title, language, level, is_published,
              COUNT(*) OVER ()::int AS total_count
         FROM courses
        WHERE tenant_id = $1
          AND title ILIKE $2
          AND ($3::boolean = true OR is_published = true)
        ORDER BY id DESC
        LIMIT 8`,
      [tenant, needle, !isStudent]
    );

    // ── Payments / receipts ─────────────────────────────────────────────────
    const paymentParams = [tenant, needle, q];
    let paymentScope = '';
    if (isStudent) {
      paymentParams.push(req.user.id);
      paymentScope = ` AND p.user_id = $${paymentParams.length}`;
    } else if (isPartner) {
      const visibleBatches = batchVisibilitySql(req.user, 'b', paymentParams);
      paymentScope = `
        AND EXISTS (
          SELECT 1 FROM batches b
           WHERE b.id = p.batch_id${visibleBatches}
        )`;
    }

    const paymentQuery = isTeacher
      ? Promise.resolve({ rows: [] })
      : pool.query(
          `SELECT p.id, p.amount, p.payment_date, p.payment_status, p.transaction_id,
                  p.receipt_number, u.name AS student_name, u.email AS student_email,
                  pb.name AS batch_name, p.user_id, p.batch_id,
                  COUNT(*) OVER ()::int AS total_count
             FROM payments p
             LEFT JOIN users u ON u.id = p.user_id AND u.tenant_id = p.tenant_id
             LEFT JOIN batches pb ON pb.id = p.batch_id AND pb.tenant_id = p.tenant_id
            WHERE p.tenant_id = $1
              AND (u.name ILIKE $2 OR u.email ILIKE $2 OR u.phone ILIKE $2
                   OR p.transaction_id ILIKE $2 OR p.receipt_number ILIKE $2
                   OR CAST(p.id AS TEXT) = $3)${paymentScope}
            ORDER BY p.payment_date DESC NULLS LAST
            LIMIT ${ROW_LIMIT}`,
          paymentParams
        );

    // ── Demo leads ──────────────────────────────────────────────────────────
    // Only the two roles that can open /dashboard/demo-requests. Teachers are
    // not lead owners and partners have no lead page in this shell, so they get
    // an empty group rather than rows that would bounce on click.
    const leadParams = [tenant, needle];
    const leadQuery = privileged
      ? pool.query(
          `SELECT dr.id, dr.full_name, dr.email, dr.phone, dr.status, dr.created_at,
                  c.title AS course_title,
                  COUNT(*) OVER ()::int AS total_count
             FROM demo_requests dr
             LEFT JOIN courses c ON c.id = dr.course_id AND c.tenant_id = dr.tenant_id
            WHERE dr.tenant_id = $1
              AND dr.deleted_at IS NULL
              AND (dr.full_name ILIKE $2 OR dr.phone ILIKE $2 OR dr.email ILIKE $2)
            ORDER BY dr.created_at DESC
            LIMIT ${ROW_LIMIT}`,
          leadParams
        )
      : Promise.resolve({ rows: [] });

    const [students, batches, courses, receipts, leads] = await Promise.all([
      studentQuery,
      batchQuery,
      courseQuery,
      paymentQuery,
      leadQuery,
    ]);

    // `total_count` is a window helper, not a field any caller asked for.
    const stripCount = (rows) => rows.map(({ total_count, ...row }) => row);
    const totalOf = (rows) => (rows.length ? Number(rows[0].total_count) || 0 : 0);

    // PII masking stays exactly where it was: only the owner role sees raw
    // student contact details; sub-admins, teachers and partners get masks.
    const studentRows = isAdmin
      ? students.rows
      : students.rows.map((r) => ({ ...r, email: maskEmail(r.email), phone: maskPhone(r.phone) }));

    const cleanStudents = stripCount(studentRows);
    const cleanBatches = stripCount(batches.rows);
    const cleanCourses = stripCount(courses.rows);
    const cleanReceipts = stripCount(receipts.rows);
    const cleanLeads = stripCount(leads.rows);

    res.json({
      query: q,
      // Backwards-compatible top-level arrays: same keys and row fields as
      // before, still capped at 10 (courses at 8).
      students: cleanStudents,
      batches: cleanBatches,
      courses: cleanCourses,
      receipts: cleanReceipts,
      leads: cleanLeads,
      // New grouped view for the command palette: five rows per section plus
      // the total match count for that section.
      groups: {
        students: { items: cleanStudents.slice(0, GROUP_LIMIT), total: totalOf(students.rows) },
        cohorts: { items: cleanBatches.slice(0, GROUP_LIMIT), total: totalOf(batches.rows) },
        payments: { items: cleanReceipts.slice(0, GROUP_LIMIT), total: totalOf(receipts.rows) },
        leads: { items: cleanLeads.slice(0, GROUP_LIMIT), total: totalOf(leads.rows) },
      },
    });
  } catch (error) {
    console.error('Global search error:', error.message);
    res.status(500).json({ error: 'Search is unavailable right now' });
  }
});

/**
 * GET /api/admin/dashboard-stats
 * Lightweight aggregated dashboard counts replacing full-table scans on AdminDashboard.
 */
router.get('/dashboard-stats', auth, authorize('admin', 'sub_admin', 'channel_partner'), async (req, res) => {
  try {
    const tid = tenantIdOf(req.user);
    const branchIdNum = Number(req.query.branch_id);
    const hasBranch = Number.isFinite(branchIdNum) && branchIdNum > 0;
    const isPartner = req.user.role === 'channel_partner';

    if (isPartner) {
      const pRes = await pool.query(
        `SELECT
           (SELECT COUNT(DISTINCT b.id)::int
              FROM batches b
              JOIN channel_partner_batches cpb ON cpb.batch_id = b.id AND cpb.tenant_id = b.tenant_id
             WHERE cpb.partner_id = $1 AND b.tenant_id = $2 AND b.deleted_at IS NULL
               AND b.is_active = true AND COALESCE(b.is_demo_batch, false) = false
               ${hasBranch ? 'AND b.branch_id = $3' : ''}) AS active_batches,
           (SELECT COUNT(DISTINCT bs.student_id)::int
              FROM batch_students bs
              JOIN channel_partner_batches cpb ON cpb.batch_id = bs.batch_id AND cpb.tenant_id = bs.tenant_id
              JOIN batches b ON b.id = bs.batch_id AND b.tenant_id = bs.tenant_id
             WHERE cpb.partner_id = $1 AND bs.tenant_id = $2 AND bs.status = 'active'
               AND b.deleted_at IS NULL ${hasBranch ? 'AND b.branch_id = $3' : ''}) AS students`,
        hasBranch ? [req.user.id, tid, branchIdNum] : [req.user.id, tid]
      );
      const r = pRes.rows[0] || {};
      return res.json({
        stats: {
          totalUsers: 0,
          students: Number(r.students) || 0,
          teachers: 0,
          activeBatches: Number(r.active_batches) || 0,
          totalLanguages: 0,
          totalLevels: 0,
          demoTaken: 0,
          pendingDemos: 0,
          totalEnrollments: 0,
        },
      });
    }

    const isSubAdmin = req.user.role === 'sub_admin';
    const uParams = [tid];
    let uFilter = `tenant_id = $1 AND COALESCE(is_demo, false) = false`;
    if (isSubAdmin) uFilter += ` AND role NOT IN ('admin', 'sub_admin', 'channel_partner')`;
    if (hasBranch) {
      uParams.push(branchIdNum);
      uFilter += ` AND branch_id = $${uParams.length}`;
    }

    const bParams = [tid];
    let bFilter = `tenant_id = $1 AND deleted_at IS NULL AND is_active = true AND COALESCE(is_demo_batch, false) = false`;
    if (hasBranch) {
      bParams.push(branchIdNum);
      bFilter += ` AND branch_id = $${bParams.length}`;
    }

    const dParams = [tid];
    let dBranch = '';
    if (hasBranch) {
      dParams.push(branchIdNum);
      dBranch = ` AND branch_id = $${dParams.length}`;
    }

    const [userRes, batchRes, langRes, demoRes] = await Promise.all([
      pool.query(
        `SELECT
           COUNT(*)::int AS total_users,
           COUNT(*) FILTER (WHERE role = 'student')::int AS students,
           COUNT(*) FILTER (WHERE role = 'teacher')::int AS teachers
         FROM users WHERE ${uFilter}`,
        uParams
      ),
      pool.query(`SELECT COUNT(*)::int AS active_batches FROM batches WHERE ${bFilter}`, bParams),
      pool.query(
        `SELECT
           (SELECT COUNT(*)::int FROM languages WHERE tenant_id = $1) AS total_languages,
           (SELECT COUNT(*)::int FROM language_levels ll JOIN languages l ON l.id = ll.language_id WHERE l.tenant_id = $1) AS total_levels`,
        [tid]
      ),
      pool.query(
        `SELECT
           COUNT(*) FILTER (WHERE status IN ('approved', 'scheduled', 'demo_taken'))::int AS demo_taken,
           COUNT(*) FILTER (WHERE status = 'pending')::int AS pending_demos,
           COUNT(*) FILTER (WHERE converted_to_user = true)::int AS total_enrollments
         FROM demo_requests
         WHERE tenant_id = $1 AND deleted_at IS NULL${dBranch}`,
        dParams
      ),
    ]);

    const u = userRes.rows[0] || {};
    const b = batchRes.rows[0] || {};
    const l = langRes.rows[0] || {};
    const d = demoRes.rows[0] || {};
    return res.json({
      stats: {
        totalUsers: Number(u.total_users) || 0,
        students: Number(u.students) || 0,
        teachers: Number(u.teachers) || 0,
        activeBatches: Number(b.active_batches) || 0,
        totalLanguages: Number(l.total_languages) || 0,
        totalLevels: Number(l.total_levels) || 0,
        demoTaken: Number(d.demo_taken) || 0,
        pendingDemos: Number(d.pending_demos) || 0,
        totalEnrollments: Number(d.total_enrollments) || 0,
      },
    });
  } catch (error) {
    console.error('Admin dashboard stats error:', error.message);
    res.status(500).json({ error: 'Could not load dashboard stats' });
  }
});

module.exports = router;
