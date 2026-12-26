const express = require('express');
const router = express.Router();
const h5pController = require('../controllers/h5pController');
const { auth, authorize } = require('../middleware/auth');
const upload = require('../middleware/upload');

// Public routes
router.get('/content-types', h5pController.getH5PContentTypes);
// The activity theme stylesheet. Public: static CSS with zero user data,
// version-pinned by query string so it caches forever.
router.get('/theme/player.css', h5pController.serveThemeCss);

// The honest support ledger — separate from /content-types, which lists stored
// content. This answers "what can this deployment actually run", and every type
// starts 'untested' because no content type has a verified runtime yet. Read
// only, and staff-only, because it is an operational statement.
router.get('/content-type-registry', auth, authorize('teacher', 'admin', 'sub_admin'), (req, res) => {
  const registry = require('../h5p/contentTypeRegistry');
  res.json({
    categories: registry.CATEGORIES,
    types: registry.allTypes(),
    summary: registry.summary(),
  });
});

// ---- Official player surface -------------------------------------------
// Literal paths first: `/:id` below would swallow them, and the Lumi file
// router's `/libraries/:uberName/:file` would swallow `/libraries/installed`.
// Order here is load-bearing; do not reorder without reading this comment.
router.get('/player/:id/model', auth, h5pController.playerModel);
router.post(
  '/upload',
  auth,
  authorize('teacher', 'admin'),
  upload.h5p.single('package'),
  upload.scan,
  h5pController.uploadPackage
);
router.get('/libraries/installed', auth, authorize('teacher', 'admin', 'sub_admin'), h5pController.listInstalledLibraries);
router.get('/runtime-health', auth, authorize('teacher', 'admin', 'sub_admin'), h5pController.runtimeHealth);

// Signed content media. MUST precede both the Lumi mount (whose generic
// /content/:id/:file route stays disabled) and `/:id` below.
router.get('/content/:id/:sig/{*rest}', h5pController.serveContentFile);

// Lumi file-serving routes, each gated for how the browser actually fetches
// it. Tags and media elements cannot send Authorization headers, so bearer
// auth here would 401 every library script — which is exactly what the first
// version of this mount did. Instead:
//   /libraries/*, /core/*  — public. Open-source static code, zero user data.
//   /contentUserData/*, /finishedData/* — per-user signed token (?h5p_user_token)
//     minted into the player model; verified here, then req.user is
//     synthesized so the permission system below still sees a real user.
// Built lazily on first hit because the runtime constructs asynchronously; a
// failed build 503s only these paths, never the LMS routes around them.
// Editor ajax, temp files, params-as-files and package download stay
// disabled: the player model carries params, and nothing needs the rest.
let h5pFileRouterPromise = null;
function h5pFileRouter() {
  if (!h5pFileRouterPromise) {
    const path = require('path');
    h5pFileRouterPromise = (async () => {
      const h5pRuntime = require('../h5p/runtime');
      const { h5pAjaxExpressRouter } = require('@lumieducation/h5p-express');
      const runtime = await h5pRuntime.getRuntime();
      return h5pAjaxExpressRouter(
        runtime.editor,
        path.join(__dirname, '..', '..', 'h5p', 'core'),
        path.join(__dirname, '..', '..', 'h5p', 'editor'),
        {
          routeGetLibraryFile: true,
          routeCoreFiles: true,
          routeContentUserData: true,
          routeFinishedData: true,
        }
      );
    })().catch((error) => {
      h5pFileRouterPromise = null;
      throw error;
    });
  }
  return h5pFileRouterPromise;
}
router.use((req, res, next) => {
  if (/^\/(libraries|core)(\/|$)/.test(req.path)) {
    return h5pFileRouter().then(
      (fileRouter) => fileRouter(req, res, next),
      () => res.status(503).json({ error: 'Interactive playback is temporarily unavailable.' })
    );
  }
  if (/^\/(contentUserData|finishedData)(\/|$)/.test(req.path)) {
    const { verifyUserToken } = require('../h5p/signedUrls');
    const verified = verifyUserToken(req.query.h5p_user_token);
    if (!verified) {
      return res.status(401).json({ error: 'Missing or expired playback token. Reopen the activity.' });
    }
    // The token carries id + tenant + role — just enough for the membership
    // checks below. Role staleness is bounded by the 2h token TTL, which is
    // stricter than the product's own 7-day JWTs.
    req.user = { id: Number(verified.userId), tenant_id: Number(verified.tenantId), role: verified.role };
    return h5pFileRouter().then(
      (fileRouter) => fileRouter(req, res, next),
      () => res.status(503).json({ error: 'Interactive playback is temporarily unavailable.' })
    );
  }
  return next();
});

// Protected routes
router.get('/course/:courseId', auth, h5pController.getCourseH5PContent);
router.get('/batch/:batchId', auth, h5pController.getBatchH5PContent);
router.get('/:id', auth, h5pController.getH5PContent);
router.post('/:id/submit', auth, h5pController.submitH5PResult);
// The SPA posts every one of its 8 interactive results to `/result`, not
// `/submit`, so student scores 404'd and were silently discarded.
router.post('/:id/result', auth, h5pController.submitH5PResult);
router.get('/:id/statistics', auth, authorize('teacher', 'admin'), h5pController.getH5PStatistics);
router.get('/progress/:courseId', auth, h5pController.getUserH5PProgress);

// Teacher/Admin only routes
router.post('/', auth, authorize('teacher', 'admin'), h5pController.createH5PContent);
router.put('/:id', auth, authorize('teacher', 'admin'), h5pController.updateH5PContent);
router.delete('/:id', auth, authorize('teacher', 'admin'), h5pController.deleteH5PContent);

module.exports = router;