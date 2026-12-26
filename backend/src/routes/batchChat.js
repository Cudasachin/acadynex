const express = require('express');
const router = express.Router();

const batchChatController = require('../controllers/batchChatController');
const { auth, authorize } = require('../middleware/auth');
const { chatLimiter } = require('../middleware/security');
const upload = require('../middleware/upload');

// ============================================
// COHORT CHAT HUB
// ============================================

// Every cohort this user may open (student enrolled, teacher assigned, admin
// in tenant), with opaque chat key, last message, unread count and members.
router.get('/cohorts', auth, batchChatController.getCohorts);
router.get('/unread-counts', auth, batchChatController.getUnreadCounts);

// Legacy numeric link -> opaque chat key. The old dashboard links keep working
// without making the numeric id the public address again.
router.get('/resolve/:batchId', auth, batchChatController.resolveBatchKey);

// ============================================
// BATCH CHAT ROUTES
// ============================================
//
// `:batchKey` is the opaque 32-hex `batches.chat_key`; numeric ids remain
// accepted for existing links. resolveChatBatch proves membership before any
// handler runs and exposes the real batch as req.chatBatch — handlers never
// trust the raw URL value. A non-member gets 403 OUT_OF_SCOPE.

// Mark the standard cohort chat as read (drives the hub unread badge)
router.post('/:batchKey/read', auth, batchChatController.resolveChatBatch, batchChatController.markRead);

// Get batch messages (with pagination)
router.get('/:batchKey/messages', auth, batchChatController.resolveChatBatch, batchChatController.getBatchMessages);

// Send message to batch
router.post('/:batchKey/messages', auth, batchChatController.resolveChatBatch, chatLimiter, batchChatController.sendMessage);

// Upload media to batch chat — 50MB max. Scope runs BEFORE multer so a
// non-member cannot write a 50MB file to disk only to be rejected afterwards.
router.post('/:batchKey/upload', auth, batchChatController.resolveChatBatch, (req, res, next) => {
  upload.chat.single('file')(req, res, (err) => {
    if (err) {
      if (err.code === 'LIMIT_FILE_SIZE') {
        return res.status(400).json({ error: 'File too large (max 50MB)' });
      }
      return res.status(400).json({ error: err.message });
    }

    if (req.file) {
      const fs = require('fs');
      const isImage = req.file.mimetype.startsWith('image/');
      const maxImageSize = 25 * 1024 * 1024; // 25MB
      const maxDocSize = 50 * 1024 * 1024; // 50MB

      if (isImage && req.file.size > maxImageSize) {
        try { fs.unlinkSync(req.file.path); } catch (e) {}
        return res.status(400).json({ error: 'Image file too large (max 25MB)' });
      }

      if (!isImage && req.file.size > maxDocSize) {
        try { fs.unlinkSync(req.file.path); } catch (e) {}
        return res.status(400).json({ error: 'Document file too large (max 50MB)' });
      }
    }

    // Scan file magic bytes for security verification
    upload.scan(req, res, next);
  });
}, batchChatController.uploadMedia);

// Delete message (own message or admin). Message ids are opaque strings from
// the JSON store, so they are not numeric-guarded here.
router.delete('/:batchKey/messages/:messageId', auth, batchChatController.resolveChatBatch, batchChatController.deleteMessage);

// Get batch chat statistics
router.get('/:batchKey/stats', auth, batchChatController.resolveChatBatch, batchChatController.getBatchChatStats);

// Clear all batch chat messages (admin only)
router.delete('/:batchKey/clear', auth, authorize('admin'), batchChatController.resolveChatBatch, batchChatController.clearBatchChat);

module.exports = router;
