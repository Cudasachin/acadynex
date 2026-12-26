'use strict';

const express = require('express');
const rateLimit = require('express-rate-limit');
const { auth, authorize, requireAdminOnly, requireManagerPermission } = require('../middleware/auth');
const certificates = require('../services/features/certificates');

const router = express.Router();

const verifyLimiter = rateLimit({
  windowMs: 60 * 1000,
  limit: 60,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many verification attempts. Please try again later.' },
});

// Public verification. Deliberately returns only what is printed on the
// certificate; no email, phone, student id or internal notes.
router.get('/verify/:code', verifyLimiter, async (req, res) => {
  try {
    const code = String(req.params.code || '').trim().toUpperCase();
    if (!/^ACAD-[A-Z0-9]{4}-[A-Z0-9]{4}$/.test(code)) {
      return res.status(404).json({ valid: false, error: 'Certificate not found' });
    }
    const certificate = await certificates.verifyCode(code);
    if (!certificate) return res.status(404).json({ valid: false, error: 'Certificate not found' });
    return res.json({ valid: certificate.status === 'valid', certificate });
  } catch (error) {
    console.error('Certificate verification error:', error);
    return res.status(500).json({ error: 'Could not verify the certificate' });
  }
});

router.get('/my', auth, async (req, res) => {
  try {
    const list = await certificates.listForStudent(req.user);
    res.json({ certificates: list });
  } catch (error) {
    console.error('List certificates error:', error);
    res.status(500).json({ error: 'Could not load certificates' });
  }
});

router.post('/assessment/:assessmentId/issue', auth, authorize('teacher', 'admin', 'sub_admin'), requireManagerPermission('certificates', 'write'), async (req, res) => {
  try {
    const id = parseInt(req.params.assessmentId, 10);
    if (!Number.isInteger(id) || id <= 0) return res.status(400).json({ error: 'Invalid assessment id' });

    const result = await certificates.issueForAssessment({ user: req.user, assessmentId: id });
    if (result.status !== 200) {
      return res.status(result.status).json({ error: result.error, code: result.code });
    }
    return res.json({
      issued: result.issued,
      existing: result.existing,
      total: result.certificates.length,
      certificates: result.certificates.map(certificates.publicCertificateView),
    });
  } catch (error) {
    console.error('Issue certificates error:', error);
    res.status(500).json({ error: 'Could not issue certificates' });
  }
});

router.post('/manual', auth, authorize('teacher', 'admin', 'sub_admin'), requireManagerPermission('certificates', 'write'), async (req, res) => {
  try {
    const result = await certificates.issueManual({
      user: req.user,
      studentId: req.body?.student_id,
      batchId: req.body?.batch_id || null,
      title: req.body?.title,
      courseTitle: req.body?.course_title,
      batchName: req.body?.batch_name,
      grade: req.body?.grade,
      percentage: req.body?.percentage,
    });
    if (result.status !== 201) {
      return res.status(result.status).json({ error: result.error, code: result.code });
    }
    return res.status(201).json({ certificate: certificates.publicCertificateView(result.certificate) });
  } catch (error) {
    console.error('Issue manual certificate error:', error);
    return res.status(500).json({ error: 'Could not issue certificate' });
  }
});

router.post('/:id/revoke', auth, requireAdminOnly, async (req, res) => {
  try {
    const id = parseInt(req.params.id, 10);
    if (!Number.isInteger(id) || id <= 0) return res.status(400).json({ error: 'Invalid certificate id' });
    if (!req.body?.reason || String(req.body.reason).trim().length < 3) {
      return res.status(400).json({ error: 'A revocation reason is required' });
    }
    const revoked = await certificates.revoke({ user: req.user, id, reason: req.body.reason });
    if (!revoked) return res.status(404).json({ error: 'Certificate not found or already revoked' });
    res.json({ certificate: certificates.publicCertificateView(revoked) });
  } catch (error) {
    console.error('Revoke certificate error:', error);
    res.status(500).json({ error: 'Could not revoke the certificate' });
  }
});

module.exports = router;
