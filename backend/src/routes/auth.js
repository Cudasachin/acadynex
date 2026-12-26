const express = require('express');
const path = require('path');
const router = express.Router();
const authController = require('../controllers/authController');
const { auth } = require('../middleware/auth');
const upload = require('../middleware/upload');
const { loginLimiter, loginIpLimiter, publicFormLimiter, resetLimiter, deviceOtpLimiter, demoEmailLimiter } = require('../middleware/security');

// ── Self-service profile photo ──────────────────────────────────────────────
// Same limits as POST /api/admin/users/:id/photo. The shared `upload` instance
// is built for 2 GB recordings and accepts documents, so the type and size are
// narrowed around it here; every rejection is a 400, never multer's 500.
//
// Nothing is unlinked on rejection and replacing a photo never removes the
// previous file: the uploads volume is shared with every other feature and this
// route is not allowed to delete user data.
const PHOTO_MAX_BYTES = 5 * 1024 * 1024;
const PHOTO_EXTENSIONS = new Set(['jpg', 'jpeg', 'png', 'webp', 'gif', 'bmp']);

function photoUpload(req, res, next) {
  const declared = Number(req.headers['content-length'] || 0);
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

    if (!mime.startsWith('image/') || !PHOTO_EXTENSIONS.has(ext)) {
      return res.status(400).json({ error: 'Photo must be a JPG, PNG, WebP, GIF or BMP image' });
    }
    if (req.file.size > PHOTO_MAX_BYTES) {
      return res.status(400).json({ error: 'Photo must be 5 MB or smaller' });
    }

    next();
  });
}

router.post('/login', loginIpLimiter, loginLimiter, authController.login);

// Device enrolment is the second half of sign-in, but it is a CODE REDEMPTION,
// not a password guess — so it borrows the password-reset limiter rather than
// the login one. Sharing the login budget meant a student mistyping their code
// a few times could lock themselves out of signing in at all. The service
// caps guesses per challenge separately.
router.post('/device/verify', publicFormLimiter, resetLimiter, deviceOtpLimiter, authController.verifyDeviceEnrolment);

// Both public. `forgot-password` answers identically whether or not the address
// exists; `reset-password` is gated by a 64-char single-use hash, not by a
// session, so it is the only unauthenticated route that can change a credential
// and gets the tightest limiter on the box.
router.post('/forgot-password', publicFormLimiter, resetLimiter, demoEmailLimiter, authController.forgotPassword);
router.post('/reset-password', publicFormLimiter, resetLimiter, authController.resetPassword);

router.post('/logout', auth, authController.logout);
router.get('/me', auth, authController.getMe);
router.post('/me/photo', auth, photoUpload, authController.uploadMyPhoto);
router.put('/profile', auth, authController.updateProfile);
router.put('/change-password', auth, authController.changePassword);
// Self-service sign-in history. `user_sessions` has been written by login since
// long before anything could read it, so device locking had no second half.
router.get('/sessions', auth, authController.listSessions);
router.delete('/sessions/:id', auth, authController.revokeSession);
router.post('/sessions/revoke-others', auth, authController.revokeOtherSessions);

// The student's own named devices — see them, retire them, no admin needed.
router.get('/devices', auth, authController.listMyDevices);
router.delete('/devices/:id', auth, authController.revokeMyDevice);

module.exports = router;
