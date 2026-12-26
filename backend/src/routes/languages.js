const express = require('express');
const router = express.Router();
const pool = require('../config/database');
const { auth, authorize, requirePermission } = require('../middleware/auth');
const cache = require('../utils/cache');
const upload = require('../middleware/upload');
const { tenantIdOf, assertSameTenant } = require('../middleware/scope');

/**
 * Tenancy: `languages`, `course_levels` and `teacher_languages` all carry
 * `tenant_id` (011_tenancy.sql), so each institute publishes its own catalogue.
 *
 * The GET routes here are PUBLIC (no `auth`), which is what makes the cache key
 * the dangerous part: `languages:public` was one global slot, so the first
 * visitor's tenant pinned the catalogue for every other institute's storefront.
 * Every read and write therefore carries the caller's tenant, and the cache is
 * keyed per tenant via cache.tenantKey()/getFor()/setFor().
 *
 * An anonymous request has no tenant axis until subdomain→tenant resolution
 * exists (a main-thread item). It is served the DEFAULT tenant (1) catalogue —
 * the deployment's own institute — and never another tenant's, which is the
 * fail-closed reading of "no context object".
 */

/** Resolve the tenant a (possibly anonymous) request is served from. */
function requesterTenant(req) {
  return tenantIdOf(req.user);
}

// ── GET all languages (public) ──────────────────────────────────────────────
// ?all=true returns drafts too and is ADMIN-ONLY.
//
// This used to gate on a permission check that was an empty comment block, so
// `?all=true` was open to any caller and unpublished (draft) languages were
// readable by anyone — including anonymous visitors, since this route is public.
router.get('/', async (req, res) => {
  try {
    const showAll = req.query.all === 'true';
    // The tenant whose catalogue is served. For ?all=true this is re-derived
    // from the verified staff principal below, because this route is public and
    // req.user is only populated opportunistically — reading tenant 1's draft
    // languages as a tenant 2 admin would be a leak.
    let tenant = requesterTenant(req);

    if (showAll) {
      // Verify the token first (best-effort: this route is public by design, so
      // a missing/invalid token simply means "not staff" rather than an error).
      let user = req.user;
      if (!user) {
        const token = req.headers.authorization?.replace(/^Bearer\s+/i, '');
        if (token) {
          try {
            const { verifyToken } = require('../utils/jwt');
            // verifyToken returns the decoded PAYLOAD ({ id }), not the id itself.
            // Passing the payload straight into `WHERE id = $1` made Postgres throw,
            // the catch below swallowed it, and every admin asking for ?all=true got
            // "admin access required" — i.e. the gate failed closed on the right
            // people instead of the wrong ones.
            const decoded = verifyToken(token);
            const u = await pool.query(
              `SELECT id, role, permissions, tenant_id FROM users WHERE id = $1 AND COALESCE(is_active, true) = true AND COALESCE(is_suspended, false) = false`,
              [decoded.id]
            );
            if (u.rows.length > 0) user = u.rows[0];
          } catch {
            user = null;
          }
        }
      }

      const isAdmin = user && (user.role === 'admin' || user.role === 'sub_admin');
      if (!isAdmin) {
        return res.status(403).json({ error: 'admin access required to list draft languages' });
      }

      // A sub_admin must additionally hold courses.read, mirroring
      // requirePermission('courses', 'read') — including its deny-on-NULL rule
      // and the explicit { all: true } grant. The old `&& user.permissions`
      // guard skipped the check entirely for NULL, which was a fail-open.
      if (user.role === 'sub_admin' && user.permissions?.all !== true) {
        const v = (user.permissions || {}).courses;
        const denied = v === false || v === null || v === undefined ||
          (typeof v === 'object' && v.read !== true);
        if (denied) {
          return res.status(403).json({
            error: 'You do not have permission to view draft languages',
            code: 'PERMISSION_DENIED',
          });
        }
      }

      // Drafts are only ever the caller's own institute's. The tenant used for
      // the query and the cache slot is the verified principal's — this route
      // has no `auth`, so req.user may be empty even though the bearer token
      // resolved to a staff account.
      tenant = tenantIdOf(user);
    }

    // Cache the public (non-admin) language list — changes very rarely. Read and
    // write through getFor()/setFor() so the key is `t<id>:languages:…`, which is
    // the shape invalidateTenant() below deletes. Building the key by hand with the
    // tenant as a SUFFIX (`languages:public:t1`) left the two unable to match, so
    // every write "invalidated" nothing and the stale list was served for the rest
    // of the 300-second TTL — a newly added level stayed invisible while the toast
    // said it had been created.
    const cacheName = showAll ? 'languages:all' : 'languages:public';
    const hit = cache.getFor(tenant, cacheName);
    if (hit) return res.json(hit);

    const result = await pool.query(`
      SELECT 
        l.*,
        json_agg(
          json_build_object(
            'id', cl.id,
            'level', cl.level,
            'description', cl.description,
            'available_classes', cl.available_classes,
            'duration', cl.duration,
            'applicable_for', cl.applicable_for,
            'modules', cl.modules,
            'is_active', cl.is_active,
            'sort_order', cl.sort_order,
            'batch_count', (
              SELECT COUNT(*) FROM batches b
              LEFT JOIN courses c ON b.course_id = c.id
              WHERE (b.level_id = cl.id OR c.level_id = cl.id)
                AND b.is_active = true
                AND b.deleted_at IS NULL
                AND b.tenant_id = $1
            )
          ) ORDER BY cl.sort_order
        ) FILTER (WHERE cl.id IS NOT NULL) as levels
      FROM languages l
      LEFT JOIN course_levels cl ON cl.language_id = l.id AND cl.is_active = true
        AND cl.tenant_id = $1 AND cl.tenant_id = l.tenant_id
      WHERE l.tenant_id = $1
      ${showAll ? '' : 'AND l.is_published = true'}
      GROUP BY l.id
      ORDER BY l.name
    `, [tenant]);
    const payload = { languages: result.rows };
    cache.setFor(tenant, cacheName, payload, 300); // 5-minute TTL — languages change very rarely
    res.json(payload);
  } catch (error) {
    console.error('Get languages error:', error);
    res.status(500).json({ error: 'Server error' });
  }
});

// ── GET single language with levels ────────────────────────────────────────
router.get('/:id', async (req, res) => {
  try {
    const { id } = req.params;
    const tenant = requesterTenant(req);
    const result = await pool.query(`
      SELECT l.*,
        json_agg(
          json_build_object('id', cl.id, 'level', cl.level, 'description', cl.description,
            'available_classes', cl.available_classes, 'duration', cl.duration,
            'applicable_for', cl.applicable_for, 'modules', cl.modules,
            'is_active', cl.is_active, 'sort_order', cl.sort_order)
          ORDER BY cl.sort_order
        ) FILTER (WHERE cl.id IS NOT NULL) as levels
      FROM languages l
      LEFT JOIN course_levels cl ON cl.language_id = l.id
        AND cl.tenant_id = $2 AND cl.tenant_id = l.tenant_id
      WHERE l.id = $1 AND l.tenant_id = $2
      GROUP BY l.id
    `, [id, tenant]);
    if (!result.rows[0]) return res.status(404).json({ error: 'Course not found' });
    res.json({ language: result.rows[0] });
  } catch (error) {
    res.status(500).json({ error: 'Server error' });
  }
});

// ── GET levels for a language ───────────────────────────────────────────────
router.get('/:id/levels', async (req, res) => {
  try {
    const result = await pool.query(
      'SELECT * FROM course_levels WHERE language_id = $1 AND tenant_id = $2 ORDER BY sort_order',
      [req.params.id, requesterTenant(req)]
    );
    res.json({ levels: result.rows });
  } catch (error) {
    res.status(500).json({ error: 'Server error' });
  }
});

// ── ADMIN: Create language ──────────────────────────────────────────────────
router.post('/', auth, authorize('admin'), requirePermission('courses', 'write'), upload.single('file'), upload.scan, async (req, res) => {
  try {
    const { name, icon, description } = req.body;
    if (!name) return res.status(400).json({ error: 'Course name is required' });

    let finalIcon = icon;
    if (req.file) {
      finalIcon = `/uploads/${req.file.filename}`;
    }

    const tenant = tenantIdOf(req.user);
    const result = await pool.query(
      'INSERT INTO languages (name, icon, description, tenant_id) VALUES ($1, $2, $3, $4) RETURNING *',
      [name, finalIcon || '🎓', description || `Comprehensive ${name} program with expert faculty`, tenant]
    );
    cache.invalidateTenant(tenant, 'languages:');
    res.status(201).json({ language: result.rows[0] });
  } catch (error) {
    if (error.code === '23505') return res.status(400).json({ error: 'Course already exists' });
    res.status(500).json({ error: 'Server error' });
  }
});

// ── ADMIN: Update language ──────────────────────────────────────────────────
router.put('/:id', auth, authorize('admin'), requirePermission('courses', 'write'), upload.single('file'), upload.scan, async (req, res) => {
  try {
    const { name, icon, description, is_published } = req.body;

    let finalIcon = icon;
    if (req.file) {
      finalIcon = `/uploads/${req.file.filename}`;
    }

    const tenant = tenantIdOf(req.user);
    const result = await pool.query(
      `UPDATE languages SET
        name = COALESCE($1, name),
        icon = COALESCE($2, icon),
        description = COALESCE($3, description),
        is_published = COALESCE($4, is_published)
       WHERE id = $5 AND tenant_id = $6 RETURNING *`,
      [name, finalIcon, description, is_published, req.params.id, tenant]
    );
    if (!result.rows[0]) return res.status(404).json({ error: 'Course not found' });
    cache.invalidateTenant(tenant, 'languages:');
    res.json({ language: result.rows[0] });
  } catch (error) {
    res.status(500).json({ error: 'Server error' });
  }
});

// ── ADMIN: Delete language ──────────────────────────────────────────────────
router.delete('/:id', auth, authorize('admin'), requirePermission('courses', 'write'), async (req, res) => {
  try {
    const tenant = tenantIdOf(req.user);
    const deleted = await pool.query('DELETE FROM languages WHERE id = $1 AND tenant_id = $2 RETURNING id',
      [req.params.id, tenant]);
    if (deleted.rows.length === 0) return res.status(404).json({ error: 'Course not found' });
    cache.invalidateTenant(tenant, 'languages:');
    res.json({ message: 'Course deleted' });
  } catch (error) {
    res.status(500).json({ error: 'Server error' });
  }
});

// ── ADMIN: Add level to language ────────────────────────────────────────────
router.post('/:id/levels', auth, authorize('admin'), requirePermission('courses', 'write'), async (req, res) => {
  try {
    const { level, description, available_classes, duration, applicable_for, modules, sort_order } = req.body;
    if (!level) return res.status(400).json({ error: 'Sub-course name is required' });

    const tenant = tenantIdOf(req.user);

    // The parent language must be the caller's own, or a level would be bolted
    // onto another institute's catalogue entry.
    const parent = await pool.query('SELECT id, tenant_id FROM languages WHERE id = $1', [req.params.id]);
    const guard = assertSameTenant(req, parent.rows[0]);
    if (!guard.ok) return res.status(guard.status).json({ error: guard.error });

    const result = await pool.query(
      `INSERT INTO course_levels (language_id, level, description, available_classes, duration, applicable_for, modules, sort_order, tenant_id)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9) RETURNING *`,
      [
        req.params.id, 
        level, 
        description || '', 
        available_classes || 'Group', 
        duration || '3 months', 
        applicable_for || 'All Learners', 
        modules || 'Core Concepts, Problem Solving, Assessments, Doubt Clearing', 
        sort_order || 99,
        tenant
      ]
    );
    cache.invalidateTenant(tenant, 'languages:');
    res.status(201).json({ level: result.rows[0] });
  } catch (error) {
    if (error.code === '23505') return res.status(400).json({ error: 'Sub-course already exists for this course' });
    res.status(500).json({ error: 'Server error' });
  }
});

// ── ADMIN: Update level ─────────────────────────────────────────────────────
router.put('/:id/levels/:levelId', auth, authorize('admin'), requirePermission('courses', 'write'), async (req, res) => {
  try {
    const { level, description, available_classes, duration, applicable_for, modules, is_active, sort_order } = req.body;
    const tenant = tenantIdOf(req.user);
    const result = await pool.query(
      `UPDATE course_levels SET
        level = COALESCE($1, level),
        description = COALESCE($2, description),
        available_classes = COALESCE($3, available_classes),
        duration = COALESCE($4, duration),
        applicable_for = COALESCE($5, applicable_for),
        modules = COALESCE($6, modules),
        is_active = COALESCE($7, is_active),
        sort_order = COALESCE($8, sort_order)
       WHERE id = $9 AND language_id = $10 AND tenant_id = $11 RETURNING *`,
      [level, description, available_classes, duration, applicable_for, modules, is_active, sort_order, req.params.levelId, req.params.id, tenant]
    );
    if (!result.rows[0]) return res.status(404).json({ error: 'Level not found' });
    cache.invalidateTenant(tenant, 'languages:');
    res.json({ level: result.rows[0] });
  } catch (error) {
    res.status(500).json({ error: 'Server error' });
  }
});

// ── ADMIN: Delete level ─────────────────────────────────────────────────────
router.delete('/:id/levels/:levelId', auth, authorize('admin'), requirePermission('courses', 'write'), async (req, res) => {
  try {
    const tenant = tenantIdOf(req.user);
    const batchCheck = await pool.query(
      'SELECT COUNT(*) FROM batches WHERE level_id = $1 AND tenant_id = $2',
      [req.params.levelId, tenant]
    );
    if (parseInt(batchCheck.rows[0].count) > 0) {
      return res.status(400).json({ error: 'Cannot delete level with existing batches' });
    }
    const deleted = await pool.query(
      'DELETE FROM course_levels WHERE id = $1 AND language_id = $2 AND tenant_id = $3 RETURNING id',
      [req.params.levelId, req.params.id, tenant]);
    if (deleted.rows.length === 0) return res.status(404).json({ error: 'Level not found' });
    cache.invalidateTenant(tenant, 'languages:');
    res.json({ message: 'Level deleted' });
  } catch (error) {
    res.status(500).json({ error: 'Server error' });
  }
});

// ── ADMIN: Assign teacher to language ───────────────────────────────────────
router.post('/:id/teachers', auth, authorize('admin'), requirePermission('courses', 'write'), async (req, res) => {
  try {
    const { teacher_id } = req.body;
    const tenant = tenantIdOf(req.user);

    // Both sides of the link must be the caller's: the catalogue row and the
    // teacher account. Linking a foreign teacher to a local language would
    // expose that teacher in this institute's roster.
    const parent = await pool.query('SELECT id, tenant_id FROM languages WHERE id = $1', [req.params.id]);
    const guard = assertSameTenant(req, parent.rows[0]);
    if (!guard.ok) return res.status(guard.status).json({ error: guard.error });

    const teacher = await pool.query("SELECT id FROM users WHERE id = $1 AND tenant_id = $2 AND role = 'teacher'",
      [teacher_id, tenant]);
    if (teacher.rows.length === 0) return res.status(404).json({ error: 'Language not found' });

    await pool.query(
      `INSERT INTO teacher_languages (language_id, teacher_id, assigned_by, tenant_id)
       VALUES ($1, $2, $3, $4) ON CONFLICT DO NOTHING`,
      [req.params.id, teacher_id, req.user.id, tenant]
    );
    res.status(201).json({ message: 'Teacher assigned to language' });
  } catch (error) {
    res.status(500).json({ error: 'Server error' });
  }
});

// ── ADMIN: Remove teacher from language ─────────────────────────────────────
router.delete('/:id/teachers/:teacherId', auth, authorize('admin'), requirePermission('courses', 'write'), async (req, res) => {
  try {
    await pool.query(
      'DELETE FROM teacher_languages WHERE language_id = $1 AND teacher_id = $2 AND tenant_id = $3',
      [req.params.id, req.params.teacherId, tenantIdOf(req.user)]
    );
    res.json({ message: 'Teacher removed from language' });
  } catch (error) {
    res.status(500).json({ error: 'Server error' });
  }
});

// ── GET teachers for a language ─────────────────────────────────────────────
router.get('/:id/teachers', auth, async (req, res) => {
  try {
    const result = await pool.query(
      `SELECT u.id, u.name, u.email, tl.assigned_at
       FROM teacher_languages tl
       JOIN users u ON tl.teacher_id = u.id AND u.tenant_id = tl.tenant_id
       WHERE tl.language_id = $1 AND tl.tenant_id = $2`,
      [req.params.id, tenantIdOf(req.user)]
    );
    res.json({ teachers: result.rows });
  } catch (error) {
    res.status(500).json({ error: 'Server error' });
  }
});

module.exports = router;
