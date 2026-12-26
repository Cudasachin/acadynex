/**
 * permissions.js — the H5P runtime's authorization, in our tenancy model.
 *
 * Every content read the player performs (parameters, content files, resume
 * state) flows through these four checks with OUR user object — the ajax
 * router passes `req.user` straight through, so the shape here is the LMS
 * session ({ id, role, ... }), not a Lumi IUser. The rules mirror
 * h5pController.getH5PContent exactly: same tenant, and batch members (or
 * staff with assignment) only. Anything this file cannot prove allowed
 * answers false; fail-closed, never fail-open.
 *
 * `query` is injectable so the suite can run these rules without Postgres.
 */

'use strict';

const pool = require('../config/database');
const { isPrivileged, tenantIdOf, canAccessBatch } = require('../middleware/scope');

// Mirror of the lumi ContentPermission / UserDataPermission numeric enums.
// Compared by value, never by import, so this file has no dependency on the
// vendor package's export layout (which has moved between minors before).
const ContentPermission = { Create: 0, Delete: 1, Download: 2, Edit: 3, Embed: 4, List: 5, View: 6 };

function asDbId(contentId) {
  // Lumi content ids are the LMS row ids stringified 1:1 (see bridge.js), so
  // anything that is not a positive integer cannot name our content at all.
  const id = Number(contentId);
  return Number.isInteger(id) && id > 0 ? id : null;
}

class AcadynexPermissionSystem {
  constructor({ query } = {}) {
    this.query = query || ((text, params) => pool.query(text, params));
  }

  async loadRow(contentId, tenantId) {
    const id = asDbId(contentId);
    if (id === null) return null;
    const result = await this.query(
      'SELECT id, batch_id, tenant_id, is_published FROM h5p_contents WHERE id = $1 AND tenant_id = $2',
      [id, tenantId]
    );
    return result.rows[0] || null;
  }

  async canViewContent(user, contentId) {
    if (!user || user.id === undefined || user.id === null) return false;
    let tenantId;
    try {
      tenantId = tenantIdOf(user);
    } catch {
      return false;
    }
    const row = await this.loadRow(contentId, tenantId);
    if (!row) return false;
    if (row.is_published === false && !this.isStaff(user)) return false;
    // No batch attached: tenant membership (proven by the row lookup) is the
    // whole rule — mirrors getH5PContent, which only checks batches.
    if (!row.batch_id) return true;
    try {
      return await canAccessBatch(user, row.batch_id);
    } catch {
      return false;
    }
  }

  isStaff(user) {
    if (!user) return false;
    try {
      return isPrivileged(user) || user.role === 'teacher' || user.role === 'sub_admin';
    } catch {
      return false;
    }
  }

  // eslint-disable-next-line no-unused-vars
  async checkForContent(actingUser, permission, contentId) {
    switch (permission) {
      case ContentPermission.View:
      case ContentPermission.Embed:
      case ContentPermission.Download:
        // Download hands over the whole package including answers — but
        // anyone who can play it can already see them, so it shares the
        // View rule rather than inventing a stricter one.
        if (contentId === undefined) return false;
        return this.canViewContent(actingUser, contentId);
      case ContentPermission.Create:
      case ContentPermission.Edit:
      case ContentPermission.Delete:
      case ContentPermission.List:
        return this.isStaff(actingUser);
      default:
        return false;
    }
  }

  async checkForUserData(actingUser, permission, contentId, affectedUserId) {
    // Resume state and finished flags: a learner may only ever touch their
    // own, and only inside content they can already open. Staff auditing a
    // cohort may read (never write) a student's state.
    const ownId = actingUser ? String(actingUser.id) : null;
    const targetId = affectedUserId !== undefined && affectedUserId !== null
      ? String(affectedUserId)
      : ownId;
    if (!ownId || !targetId) return false;
    const isOwn = targetId === ownId;
    // ViewState=2, ListStates=3 are reads; Edit/Delete/Finished writes are
    // 0,1,4,5,6. Reads of someone else's state are staff-only.
    const isRead = permission === 2 || permission === 3;
    if (!isOwn && !(isRead && this.isStaff(actingUser))) return false;
    if (!isOwn && isRead) {
      // Staff read: still scoped to the content's own institute + batch.
      return this.canViewContent(actingUser, contentId);
    }
    if (!isOwn) return false;
    return this.canViewContent(actingUser, contentId);
  }

  // eslint-disable-next-line no-unused-vars
  async checkForTemporaryFile(actingUser, permission, filename) {
    // Temporary names are unguessable per upload session; any signed-in user
    // may use their own. There is no cross-user listing to protect.
    return Boolean(actingUser && actingUser.id !== undefined && actingUser.id !== null);
  }

  // eslint-disable-next-line no-unused-vars
  async checkForGeneralAction(actingUser, permission) {
    // Installing or updating libraries (hub or upload) is staff-only.
    return this.isStaff(actingUser);
  }
}

module.exports = { AcadynexPermissionSystem, ContentPermission };
