/**
 * signedUrlGenerator.js — player URLs the browser can actually fetch.
 *
 * The player runs in the browser and loads library files, content media and
 * resume state with plain tags and jQuery.ajax — none of which can send an
 * Authorization header. So the model this generator produces carries
 * capability URLs instead of relying on bearer auth:
 *
 *   - library + core files: plain public paths (open-source static code,
 *     zero user data — auth would only break caching, never protect anything)
 *   - content media: `/content/<id>/<sig>/<file>` with a short-lived HMAC
 *     over the content id (routes/h5p.js verifies before serving)
 *   - resume/finished endpoints: the package's designed csrfProtection seam,
 *     with per-user tokens the routes verify and synthesize req.user from
 *
 * Constructed once per runtime (stateless: every signature derives from the
 * call arguments plus the clock).
 */

'use strict';

const { signUserToken, signFileToken } = require('./signedUrls');

function createSignedUrlGenerator(h5p, config) {
  if (!h5p || typeof h5p.UrlGenerator !== 'function') {
    throw new Error('UrlGenerator is not available in @lumieducation/h5p-server');
  }

  class SignedUrlGenerator extends h5p.UrlGenerator {
    constructor() {
      super(config, {
        protectContentUserData: true,
        protectSetFinished: true,
        queryParamGenerator: (user) => ({
          name: 'h5p_user_token',
          // Role rides along because batch access branches on it: without it
          // every token reads as a student and staff state calls 403.
          value: signUserToken({
            id: user && user.id !== undefined ? user.id : null,
            tenant_id: user && (user.tenant_id !== undefined ? user.tenant_id : user.tenantId),
            role: user && user.role ? user.role : undefined,
          }),
        }),
      });
    }

    contentFilesUrl(contentId) {
      const base = `${config.baseUrl}${config.contentFilesUrl}/${contentId}`;
      return `${base}/${signFileToken(contentId)}`;
    }
  }

  return new SignedUrlGenerator();
}

module.exports = { createSignedUrlGenerator };
