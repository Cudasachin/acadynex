/**
 * assessments.js — question bank, papers, delivery, results, mark sheets.
 *
 * Every route is authenticated; scope is enforced inside the controller (it
 * needs the row's batch, which the URL id does not tell us), so no route here
 * is bare `auth` on a resource id.
 */

const express = require('express');
const router = express.Router();

// Every primary key in this schema is an integer. A non-numeric id is a
// malformed request, not a server fault: guard it here so it answers 404
// instead of failing a Postgres integer cast and returning 500.
const { numericIdParam } = require('../utils/params');

router.param('id', numericIdParam('id'));
router.param('attemptId', numericIdParam('attemptId'));
router.param('batchId', numericIdParam('batchId'));

const assessment = require('../controllers/assessmentController');
const { auth, authorize, requireManagerPermission } = require('../middleware/auth');
const { examAutosaveLimiter } = require('../middleware/security');

// ── Students ────────────────────────────────────────────────────────────────
router.get('/my/tests', auth, assessment.getMyTests);
router.post('/:id/start', auth, assessment.startAttempt);
router.get('/attempts/:attemptId', auth, assessment.getMyAttempt);
router.put('/attempts/:attemptId/respond', auth, examAutosaveLimiter, assessment.saveResponse);
router.post('/attempts/:attemptId/submit', auth, assessment.submitAttempt);
router.post('/attempts/:attemptId/integrity', auth, assessment.logIntegrityEvent);

// ── Authoring (teacher / admin / partner scoped in-controller) ───────────────
router.post('/', auth, authorize('teacher', 'admin', 'sub_admin'), requireManagerPermission('assessments', 'write'), assessment.createAssessment);
router.put('/:id', auth, authorize('teacher', 'admin', 'sub_admin'), requireManagerPermission('assessments', 'write'), assessment.updateAssessment);
router.post('/:id/questions', auth, authorize('teacher', 'admin', 'sub_admin'), requireManagerPermission('assessments', 'write'), assessment.addQuestion);
// Compose from what already exists instead of retyping it.
router.post('/:id/questions/from-bank', auth, authorize('teacher', 'admin', 'sub_admin'), requireManagerPermission('assessments', 'write'), assessment.attachBankQuestions);
// Section grouping + printed order.
router.put('/:id/questions/order', auth, authorize('teacher', 'admin', 'sub_admin'), requireManagerPermission('assessments', 'write'), assessment.reorderPaperQuestions);
// The paper itself (not the marks — that is publish-results below).
router.post('/:id/publish', auth, authorize('teacher', 'admin', 'sub_admin'), requireManagerPermission('assessments', 'write'), assessment.publishPaper);
// Bank-only authoring: a question that belongs to no paper yet.
router.post('/questions', auth, authorize('teacher', 'admin', 'sub_admin'), requireManagerPermission('assessments', 'write'), assessment.addQuestion);
router.post('/questions/bulk', auth, authorize('teacher', 'admin', 'sub_admin'), requireManagerPermission('assessments', 'write'), assessment.bulkAddQuestions);
router.put('/questions/:id', auth, authorize('teacher', 'admin', 'sub_admin'), requireManagerPermission('assessments', 'write'), assessment.updateQuestion);
router.delete('/questions/:id', auth, authorize('teacher', 'admin', 'sub_admin'), requireManagerPermission('assessments', 'write'), assessment.deleteQuestion);

// ── Results & analysis ───────────────────────────────────────────────────────
router.post('/:id/publish-results', auth, authorize('teacher', 'admin', 'sub_admin'), requireManagerPermission('assessments', 'write'), assessment.publishResults);
router.get('/:id/item-analysis', auth, authorize('teacher', 'admin', 'sub_admin'), requireManagerPermission('assessments', 'read'), assessment.getItemAnalysis);
router.get('/:id/integrity', auth, authorize('teacher', 'admin', 'sub_admin'), requireManagerPermission('assessments', 'read'), assessment.getIntegrityReport);
// The teacher's decision after reading the signals — the human half of integrity.
router.post('/:id/integrity/:attemptId/review', auth, authorize('teacher', 'admin', 'sub_admin'), requireManagerPermission('assessments', 'write'), assessment.reviewIntegrityAttempt);
router.get('/batch/:batchId/report-cards', auth, assessment.getBatchReportCards);
router.get('/report-card', auth, assessment.getReportCard);

// ── Reads (scope-checked in controller; ordering matters: specific paths first) ─
router.get('/questions/facets', auth, assessment.getQuestionFacets);
router.get('/questions', auth, assessment.listQuestions);
router.get('/:id/results', auth, assessment.getResults);
router.get('/:id', auth, assessment.getAssessment);
router.get('/', auth, assessment.listAssessments);

module.exports = router;
