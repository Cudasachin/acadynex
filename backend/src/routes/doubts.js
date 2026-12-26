const express = require('express');
const router = express.Router();

// Every primary key in this schema is an integer. A non-numeric id is a
// malformed request, not a server fault: guard it here so it answers 404
// instead of failing a Postgres integer cast and returning 500.
const { numericIdParam } = require('../utils/params');

router.param('id', numericIdParam('id'));
router.param('answerId', numericIdParam('answerId'));
router.param('batchId', numericIdParam('batchId'));

const doubtController = require('../controllers/doubtController');
const { auth, authorize, requireManagerPermission } = require('../middleware/auth');
const { chatLimiter, pollReactionLimiter } = require('../middleware/security');
const upload = require('../middleware/upload');

// ============================================
// BATCH DOUBTS & DISCUSSION BOARD ROUTES
// ============================================

// Upload image for doubt/answer attachment
router.post('/upload', auth, (req, res) => {
  upload.chat.single('file')(req, res, (err) => {
    if (err) {
      if (err.code === 'LIMIT_FILE_SIZE') {
        return res.status(400).json({ error: 'File too large (max 20MB)' });
      }
      return res.status(400).json({ error: err.message });
    }
    if (!req.file) {
      return res.status(400).json({ error: 'No file uploaded' });
    }
    // The chat multer only checks the extension. Run the same magic-byte scan
    // every other upload path uses (assignments, study materials, H5P, …) so a
    // mismatched or executable file cannot be stored and served from /uploads.
    // On rejection upload.scan answers 400 itself and does not call this cb.
    upload.scan(req, res, () => {
      // multer writes flat into backend/uploads (see middleware/upload.js), so the
      // old `/uploads/chat/...` path pointed at a directory that never existed and
      // every doubt/answer image 404'd.
      const fileUrl = `/uploads/${req.file.filename}`;
      res.json({ file_url: fileUrl, filename: req.file.originalname });
    });
  });
});

// List doubts in a batch (supports ?status=open|resolved &search= &subject=)
router.get('/batch/:batchId', auth, doubtController.getBatchDoubts);

// Get single doubt thread with all answers
// The institute-wide backlog. Declared before /:id on purpose: `open` is a
// word, and the numeric id guard would answer 404 for it.
const officeOnly = authorize('admin', 'sub_admin');
router.get('/open', auth, officeOnly, requireManagerPermission('doubts', 'read'), doubtController.getOpenDoubts);
router.post('/:id/notify', auth, officeOnly, requireManagerPermission('doubts', 'write'), doubtController.notifyDoubtTeachers);

router.get('/:id', auth, doubtController.getDoubtThread);

// Post a new doubt in a batch
router.post('/batch/:batchId', auth, chatLimiter, doubtController.createDoubt);

// Post an answer to a doubt
router.post('/:id/answers', auth, chatLimiter, doubtController.postAnswer);

// Verify an answer (Teachers & Admins only)
router.put('/:id/answers/:answerId/verify', auth, doubtController.verifyAnswer);

// Mark a doubt as solved without verifying a specific answer
// (doubt author, batch teacher or admin)
router.put('/:id/resolve', auth, doubtController.resolveDoubt);

// Toggle upvote on a doubt
router.post('/:id/upvote', auth, pollReactionLimiter, doubtController.toggleUpvote);

module.exports = router;
