/**
 * reportCardController.js — the report-card API surface.
 *
 * Every route is staff-only and every batch is checked through scope.js.
 * Teachers may configure and override only their assigned cohorts; an admin or
 * sub_admin acts on the whole tenant, including the tenant-default template.
 * Student and channel-partner roles are rejected at the router.
 *
 * The engine owns computation; this file owns authorization, input validation,
 * persistence of templates/overrides, and HTTP shapes.
 */

'use strict';

const pool = require('../config/database');
const engine = require('../services/features/reportCardEngine');
const { canAccessBatch, isPrivileged, tenantIdOf } = require('../middleware/scope');
const { parseId } = require('../utils/params');

function roundScore(value) {
  return Math.round((Number(value) + Number.EPSILON) * 100) / 100;
}

function parseBodyBatchId(value) {
  if (value === null || value === undefined || value === '') {
    return { ok: true, batchId: null };
  }
  const parsed = parseId(value);
  if (parsed === null) return { ok: false, batchId: null };
  return { ok: true, batchId: parsed };
}

function normaliseRemarks(value) {
  if (value === null || value === undefined) return { ok: true, remarks: null };
  const text = String(value).trim();
  if (text.length > 2000) {
    return { ok: false, remarks: null, error: 'Remarks must be 2000 characters or fewer.' };
  }
  return { ok: true, remarks: text.length > 0 ? text : null };
}

async function requireBatch(req, res, batchId) {
  if (!(await canAccessBatch(req.user, batchId))) {
    res.status(403).json({ error: 'Access denied', code: 'OUT_OF_SCOPE' });
    return false;
  }
  return true;
}

/** GET /api/report-cards/templates?batch_id=123 */
exports.getTemplate = async (req, res) => {
  try {
    const tenantId = tenantIdOf(req.user);
    const rawBatchId = req.query.batch_id;
    let batchId = null;

    if (rawBatchId !== undefined && rawBatchId !== null && String(rawBatchId).trim() !== '') {
      batchId = parseId(rawBatchId);
      if (batchId === null) {
        return res.status(400).json({ error: 'Invalid batch_id' });
      }
      if (!(await requireBatch(req, res, batchId))) return undefined;
    } else if (!isPrivileged(req.user)) {
      return res.status(403).json({
        error: 'batch_id is required; teachers may only read templates for their cohorts.',
        code: 'OUT_OF_SCOPE',
      });
    }

    const templateInfo = await engine.loadResolvedTemplate(tenantId, batchId);
    // The editor renders a control per component, so it needs the definitions
    // beside the template. They are static, and shipping them here keeps the
    // authoring UI from hard-coding a list that the engine owns.
    return res.json({ batch_id: batchId, ...templateInfo, component_definitions: engine.COMPONENTS });
  } catch (error) {
    console.error('Get report card template error:', error);
    return res.status(500).json({ error: 'Could not load the report card template' });
  }
};

/** PUT /api/report-cards/templates — create or update a cohort/default template. */
exports.saveTemplate = async (req, res) => {
  try {
    const tenantId = tenantIdOf(req.user);
    const parsedBatch = parseBodyBatchId(req.body?.batch_id);
    if (!parsedBatch.ok) {
      return res.status(400).json({ error: 'Invalid batch_id' });
    }
    const batchId = parsedBatch.batchId;

    if (batchId === null) {
      if (!isPrivileged(req.user)) {
        return res.status(403).json({
          error: 'Only an administrator may edit the tenant-default template.',
          code: 'OUT_OF_SCOPE',
        });
      }
    } else if (!(await requireBatch(req, res, batchId))) {
      return undefined;
    }

    const weights = engine.validateWeights(req.body?.weights);
    const bands = engine.validateGradeBands(req.body?.grade_bands);
    if (!weights.ok || !bands.ok) {
      return res.status(400).json({
        error: 'Invalid report card template',
        details: [...weights.errors, ...bands.errors],
      });
    }

    const rawName = req.body?.name === undefined || req.body?.name === null
      ? ''
      : String(req.body.name).trim();
    if (rawName.length > 120) {
      return res.status(400).json({ error: 'Template name must be 120 characters or fewer.' });
    }
    const name = rawName || (batchId === null ? 'Institute default report card' : 'Cohort report card');

    const saved = await pool.query(
      `INSERT INTO report_card_templates
         (tenant_id, batch_id, name, weights, grade_bands, created_by, updated_by)
       VALUES ($1, $2, $3, $4::jsonb, $5::jsonb, $6, $6)
       ON CONFLICT (tenant_id, batch_id) DO UPDATE
         SET name = EXCLUDED.name,
             weights = EXCLUDED.weights,
             grade_bands = EXCLUDED.grade_bands,
             updated_by = EXCLUDED.updated_by,
             updated_at = NOW()
       RETURNING *`,
      [
        tenantId,
        batchId,
        name,
        JSON.stringify(weights.weights),
        JSON.stringify(bands.bands),
        req.user.id,
      ]
    );

    const templateInfo = await engine.loadResolvedTemplate(tenantId, batchId);
    return res.json({
      message: batchId === null ? 'Tenant default template saved' : 'Cohort template saved',
      saved_template: saved.rows[0],
      ...templateInfo,
    });
  } catch (error) {
    console.error('Save report card template error:', error);
    return res.status(500).json({ error: 'Could not save the report card template' });
  }
};

/** DELETE /api/report-cards/templates?batch_id=123 — fall back to the layer below. */
exports.deleteTemplate = async (req, res) => {
  try {
    const tenantId = tenantIdOf(req.user);
    const rawBatchId = req.query.batch_id;
    let batchId = null;

    if (rawBatchId !== undefined && rawBatchId !== null && String(rawBatchId).trim() !== '') {
      batchId = parseId(rawBatchId);
      if (batchId === null) {
        return res.status(400).json({ error: 'Invalid batch_id' });
      }
      if (!(await requireBatch(req, res, batchId))) return undefined;
    } else if (!isPrivileged(req.user)) {
      return res.status(403).json({
        error: 'Only an administrator may remove the tenant-default template.',
        code: 'OUT_OF_SCOPE',
      });
    }

    const deleted = await pool.query(
      `DELETE FROM report_card_templates
        WHERE tenant_id = $1
          AND batch_id IS NOT DISTINCT FROM $2`,
      [tenantId, batchId]
    );

    const templateInfo = await engine.loadResolvedTemplate(tenantId, batchId);
    return res.json({
      removed: deleted.rowCount > 0,
      message: batchId === null
        ? 'Tenant default removed; the built-in defaults now apply.'
        : 'Cohort template removed; the tenant default now applies.',
      ...templateInfo,
    });
  } catch (error) {
    console.error('Delete report card template error:', error);
    return res.status(500).json({ error: 'Could not remove the report card template' });
  }
};

/** GET /api/report-cards/batch/:batchId — computed cards for the whole cohort. */
exports.getBatchReportCards = async (req, res) => {
  try {
    const batchId = Number(req.params.batchId);
    if (!(await requireBatch(req, res, batchId))) return undefined;

    const result = await engine.buildBatchCards(tenantIdOf(req.user), batchId);
    if (!result.batch) return res.status(404).json({ error: 'Batch not found' });
    return res.json(result);
  } catch (error) {
    console.error('Build batch report cards error:', error);
    return res.status(500).json({ error: 'Could not build the report cards' });
  }
};

/** GET /api/report-cards/batch/:batchId/students/:studentId */
exports.getStudentReportCard = async (req, res) => {
  try {
    const batchId = Number(req.params.batchId);
    const studentId = Number(req.params.studentId);
    if (!(await requireBatch(req, res, batchId))) return undefined;

    const result = await engine.buildStudentCard(tenantIdOf(req.user), batchId, studentId);
    if (!result) return res.status(404).json({ error: 'Student is not actively enrolled in this batch' });
    return res.json(result);
  } catch (error) {
    console.error('Build student report card error:', error);
    return res.status(500).json({ error: 'Could not build the report card' });
  }
};

/**
 * PUT /api/report-cards/batch/:batchId/students/:studentId/override
 * body: { score: 0-100, remarks?: string }
 *
 * Stores the final score, remarks, who and when, plus a snapshot of the
 * computed card at that moment. The computed card is recomputed and returned
 * beside the override so the teacher's correction never hides its basis.
 */
exports.saveOverride = async (req, res) => {
  try {
    const tenantId = tenantIdOf(req.user);
    const batchId = Number(req.params.batchId);
    const studentId = Number(req.params.studentId);
    if (!(await requireBatch(req, res, batchId))) return undefined;

    const score = Number(req.body?.score ?? req.body?.override_score);
    if (!Number.isFinite(score) || score < 0 || score > 100) {
      return res.status(400).json({ error: 'Score must be a number between 0 and 100.' });
    }

    const remarks = normaliseRemarks(req.body?.remarks);
    if (!remarks.ok) return res.status(400).json({ error: remarks.error });

    const current = await engine.buildStudentCard(tenantId, batchId, studentId);
    if (!current) {
      return res.status(404).json({ error: 'Student is not actively enrolled in this batch' });
    }

    const saved = await pool.query(
      `INSERT INTO report_card_overrides
         (tenant_id, batch_id, student_id, template_id, override_score, remarks,
          computed_percentage_snapshot, computed_grade_snapshot, overridden_by,
          overridden_at, created_at, updated_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, NOW(), NOW(), NOW())
       ON CONFLICT (tenant_id, batch_id, student_id) DO UPDATE
         SET template_id = EXCLUDED.template_id,
             override_score = EXCLUDED.override_score,
             remarks = EXCLUDED.remarks,
             computed_percentage_snapshot = EXCLUDED.computed_percentage_snapshot,
             computed_grade_snapshot = EXCLUDED.computed_grade_snapshot,
             overridden_by = EXCLUDED.overridden_by,
             overridden_at = NOW(),
             updated_at = NOW()
       RETURNING *`,
      [
        tenantId,
        batchId,
        studentId,
        current.template?.id || null,
        roundScore(score),
        remarks.remarks,
        current.card.computed_percentage,
        current.card.computed_grade,
        req.user.id,
      ]
    );

    const overrideRow = { ...saved.rows[0], overridden_by_name: req.user.name || null };
    const card = engine.applyOverride(
      current.card,
      overrideRow,
      current.template.grade_bands
    );

    return res.json({
      message: 'Override saved',
      override: card.override,
      card,
    });
  } catch (error) {
    console.error('Save report card override error:', error);
    return res.status(500).json({ error: 'Could not save the override' });
  }
};

/** DELETE /api/report-cards/batch/:batchId/students/:studentId/override */
exports.clearOverride = async (req, res) => {
  try {
    const tenantId = tenantIdOf(req.user);
    const batchId = Number(req.params.batchId);
    const studentId = Number(req.params.studentId);
    if (!(await requireBatch(req, res, batchId))) return undefined;

    const current = await engine.buildStudentCard(tenantId, batchId, studentId);
    if (!current) {
      return res.status(404).json({ error: 'Student is not actively enrolled in this batch' });
    }

    const deleted = await pool.query(
      `DELETE FROM report_card_overrides
        WHERE tenant_id = $1 AND batch_id = $2 AND student_id = $3`,
      [tenantId, batchId, studentId]
    );

    const card = engine.applyOverride(current.card, null, current.template.grade_bands);
    return res.json({
      removed: deleted.rowCount > 0,
      message: 'Override removed; the computed score is final again.',
      card,
    });
  } catch (error) {
    console.error('Clear report card override error:', error);
    return res.status(500).json({ error: 'Could not remove the override' });
  }
};
