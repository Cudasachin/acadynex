/**
 * plugnmeetAdapter.js — plugNmeet SDK integration for the Acadynex LMS.
 *
 * Implements the MeetingProvider interface using the official plugnmeet-sdk-js
 * package (v2.x). All secrets stay server-side — the browser only receives a
 * short-lived join token.
 *
 * Room ID convention: "acadynex-class-{classId}" (`edusuite-class-*` legacy ids still parsed)
 *
 * IMPORTANT (verified against plugnmeet-sdk-js v2.2.2 / plugnmeet-protocol-js):
 *  - The SDK request objects use camelCase fields and protobuf message types
 *    (e.g. metadata must be a RoomMetadata object, not a JSON string).
 *  - Recording is NOT controlled through SDK methods. When a room is created
 *    with `recordingFeatures.enableAutoCloudRecording = true`, the plugNmeet
 *    client auto-starts cloud recording as soon as the moderator (teacher)
 *    joins, and recording stops automatically when the room ends. Therefore
 *    `startRecording`/`stopRecording` are intentionally no-ops that rely on
 *    plugNmeet's native auto-recording.
 */

'use strict';

const { PlugNmeet } = require('plugnmeet-sdk-js');

// ── Configuration ────────────────────────────────────────────────────────────
const PLUGNMEET_SERVER_URL = process.env.PLUGNMEET_SERVER_URL || 'http://localhost:7880';
const PLUGNMEET_API_KEY    = process.env.PLUGNMEET_API_KEY    || 'ACADYNEX_PLUGNMEET_KEY';
const PLUGNMEET_API_SECRET = process.env.PLUGNMEET_API_SECRET || 'CHANGE_ME_acadynex_plugnmeet_secret_min_32_chars';
// Base URL of the plugNmeet web client. In production this is the same origin
// that nginx exposes as `/meet/` for acadynex.vita-m.com. Note the
// trailing slash is required: the client resolves `./assets/...` relatively, so
// a client served from `/meet` (no slash) would look for assets at the site
// root and 404.
const PLUGNMEET_CLIENT_URL = process.env.PLUGNMEET_CLIENT_URL || 'http://localhost:7880';
// Publicly-reachable base for the plugNmeet server. Used to build URLs that a
// BROWSER must be able to open (recording downloads). PLUGNMEET_SERVER_URL is
// an internal address (typically http://localhost:7880) and is only correct for
// server-to-server calls — redirecting a user to it would send them to their
// own localhost. Falls back to the client URL's origin.
const PLUGNMEET_PUBLIC_URL = process.env.PLUGNMEET_PUBLIC_URL
  || PLUGNMEET_CLIENT_URL
  || PLUGNMEET_SERVER_URL;
// Browser-facing theme assets are unhashed and nginx serves them with a long
// cache. The CDN therefore pinned the old classroom theme across deploys;
// version the URL so a new join always fetches the current file.
const THEME_ASSET_VERSION = '20261221';
// Where plugNmeet redirects the browser after logout. Must be a valid URI or
// the server rejects createRoom. Points at the LMS home page.
const LMS_PUBLIC_URL = process.env.LMS_PUBLIC_URL || 'https://acadynex.vita-m.com';

// Room defaults. The 8 GB / 2-core target shape documented in
// infrastructure/plugnmeet/config.yaml is what these numbers are sized against.
//
// ── How this number is enforced by plugNmeet (verified in the vendored source) ──
// `options.maxParticipants` is a PER-ROOM request. plugNmeet's
// `room_default_settings.max_participants` (config.yaml) is a CEILING: a request
// of 0 or of more than the ceiling is silently clamped DOWN to the ceiling
// (plugNmeet-protocol/utils/create_room.go:166-174). So the ceiling in
// config.yaml and MAX_PARTICIPANTS_CEILING here must stay equal, otherwise a
// "150-student" batch quietly becomes a smaller room with no error anywhere.
//
// ── Honesty about the number itself ──
// 150 is a PRODUCT/admission limit (what a plan may hold in one room), NOT a
// measured capacity. The media ceiling of this box is unknown until load-tested
// (plugNmeet publishes ~300-500 concurrent users in ONE room on 4 vCPU / 16 GB;
// this deployment is a fraction of that, on 2 vCPU shared with everything else).
// Do not put "150 students per class" on a pricing page on the strength of this
// config. See also: a recording slot, not a participant slot, is the scarcest
// resource — recorder-config.yaml `max_limit` bounds how many classes can be
// recorded at once, and rooms are created with auto-recording on by default.
const DEFAULT_MAX_PARTICIPANTS = 150;
// Must equal config.yaml -> room_default_settings.max_participants.
const MAX_PARTICIPANTS_CEILING = 150;
const DEFAULT_EMPTY_TIMEOUT_SECONDS = 300; // 5 min safety net
// Phase 8 #5: the room's own `allowed_number_rooms`, and therefore the most
// groups the LMS may pre-assign. plugNmeet REJECTS a createRoom whose
// preassigned list is longer than this (room_create.go:
// validatePreassignedBreakoutRooms), so the cap has to live next to the value
// that enforces it — a mismatch here would fail every class start.
const MAX_BREAKOUT_ROOMS = 6;

function positiveInt(raw) {
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : null;
}

/**
 * Resolve the participant cap for one room.
 *
 * STEP 1 — what was asked for (first valid value wins):
 *   1. options.maxParticipants            - per-batch (batches.max_students)
 *   2. PLUGNMEET_MAX_PARTICIPANTS         - per-tenant default (backend/.env)
 *   3. DEFAULT_MAX_PARTICIPANTS           - 150
 *
 * STEP 2 — the smallest of ALL limits that apply (not the first match):
 *   a. PLUGNMEET_MAX_PARTICIPANTS_CEILING - operator env ceiling, and the value
 *      config.yaml -> room_default_settings.max_participants must agree with
 *   b. options.tenantMaxStudentsPerRoom   - tenants.max_students_per_room (011),
 *      the per-plan room size the price book sells
 *   c. options.nodeMaxParticipantsCeiling - media_nodes.max_participants_ceiling
 *      of the node this room was actually placed on (012)
 *
 * The min() matters: plugNmeet clamps a request above its own ceiling DOWN
 * silently (plugNmeet-protocol/utils/create_room.go:166-174), so if the plan
 * says 50 and the batch says 150 the LMS has to be the one that decides — and
 * has to say out loud WHICH limit won, otherwise a "150-student" batch quietly
 * becomes a 50-seat room and nobody can tell why students were turned away.
 *
 * @param {object} options - createRoom options
 * @returns {number}
 */
function resolveMaxParticipants(options = {}) {
  const tenantDefault = positiveInt(process.env.PLUGNMEET_MAX_PARTICIPANTS) || DEFAULT_MAX_PARTICIPANTS;
  const envCeiling = positiveInt(process.env.PLUGNMEET_MAX_PARTICIPANTS_CEILING) || MAX_PARTICIPANTS_CEILING;
  const batchRequested = positiveInt(options.maxParticipants);
  const requested = batchRequested ?? tenantDefault;

  // Which knob produced `requested` — needed for a warning a human can act on.
  const askedVia = batchRequested
    ? 'options.maxParticipants (per-batch, from batches.max_students)'
    : `tenant default PLUGNMEET_MAX_PARTICIPANTS (${tenantDefault})`;

  const limits = [
    { value: envCeiling, source: 'env ceiling PLUGNMEET_MAX_PARTICIPANTS_CEILING',
      fix: `raise PLUGNMEET_MAX_PARTICIPANTS_CEILING AND room_default_settings.max_participants in infrastructure/plugnmeet/config.yaml together, and only after the room has been load-tested.` },
  ];

  const tenantCeiling = positiveInt(options.tenantMaxStudentsPerRoom);
  if (tenantCeiling) {
    limits.push({ value: tenantCeiling, source: 'tenant plan limit tenants.max_students_per_room',
      fix: `that is the room size this institute paid for — raise it in the tenants row (migration 011) or upgrade the plan.` });
  }

  const nodeCeiling = positiveInt(options.nodeMaxParticipantsCeiling ?? options.nodeCeiling);
  if (nodeCeiling) {
    limits.push({ value: nodeCeiling, source: 'media node ceiling media_nodes.max_participants_ceiling',
      fix: `place the room on a node with a higher ceiling, or raise that column in media_nodes (012) after load-testing the node.` });
  }

  limits.sort((a, b) => a.value - b.value);
  const binding = limits[0];
  const cap = binding.value;

  if (requested > cap) {
    // Loud, because plugNmeet would otherwise clamp silently server-side.
    console.warn(
      `[PLUGNMEET] room size reduced: requested maxParticipants=${requested} via ${askedVia}; ` +
      `using ${cap}. BINDING LIMIT: ${binding.source}=${cap} ` +
      `(other limits considered: ${limits.filter((l) => l !== binding).map((l) => `${l.source}=${l.value}`).join(', ') || 'none'}). ` +
      `To raise it: ${binding.fix} Load-tested capacity for this box is still unknown.`
    );
    return cap;
  }
  return requested;
}

/**
 * Which of the applied limits is the one that binds (smallest wins). Exposed so
 * the live-class flow can tell the moderator the same thing the log says,
 * instead of a second copy of this arithmetic drifting. Silent by design —
 * resolveMaxParticipants() owns the warning so one room logs once.
 */
function bindingRoomSizeLimit(options = {}) {
  const tenantDefault = positiveInt(process.env.PLUGNMEET_MAX_PARTICIPANTS) || DEFAULT_MAX_PARTICIPANTS;
  const batchRequested = positiveInt(options.maxParticipants);
  const requested = batchRequested ?? tenantDefault;

  const limits = [
    { value: positiveInt(process.env.PLUGNMEET_MAX_PARTICIPANTS_CEILING) || MAX_PARTICIPANTS_CEILING, source: 'env_ceiling' },
  ];
  const tenantCeiling = positiveInt(options.tenantMaxStudentsPerRoom);
  if (tenantCeiling) limits.push({ value: tenantCeiling, source: 'tenant_plan' });
  const nodeCeiling = positiveInt(options.nodeMaxParticipantsCeiling ?? options.nodeCeiling);
  if (nodeCeiling) limits.push({ value: nodeCeiling, source: 'media_node' });

  limits.sort((a, b) => a.value - b.value);
  const binding = limits[0];
  return {
    source: binding.source,
    value: binding.value,
    requested,
    effective: Math.min(requested, binding.value),
    applied: limits,
  };
}

/**
 * Should this room auto-start cloud recording?
 *
 * Auto-recording is the default (a recorded class is the product), but recording
 * slots are the scarce resource: with `max_limit` N on the box, class N+1 either
 * fails to record or overruns the recorder — plugNmeet v2.4.0 does NOT reject
 * dispatch when the recorder is full (see recorder-config.yaml header).
 * `PLUGNMEET_AUTO_RECORD=false` turns recording off tenant-wide so the operator
 * can admit more live classes than there are recording slots.
 *
 * @param {object} options - createRoom options
 * @returns {boolean}
 */
function shouldAutoRecord(options = {}) {
  if (options.autoRecord === false) return false;
  if (String(process.env.PLUGNMEET_AUTO_RECORD || '').toLowerCase() === 'false') return false;
  return true;
}

/**
 * Warn once if the api_secret is still the shipped placeholder.
 *
 * This is deliberately a WARNING, not a hard failure: when the backend and
 * infrastructure/plugnmeet/config.yaml both still carry the same CHANGE_ME
 * string, signatures actually match and the classroom works (insecurely). Exiting
 * here would take a running deployment offline for a reason the operator may not
 * yet be able to fix. The warning tells them to rotate both sides together.
 */
let _placeholderWarned = false;
function warnIfPlaceholderSecret() {
  if (_placeholderWarned) return;
  if (PLUGNMEET_API_SECRET && !PLUGNMEET_API_SECRET.startsWith('CHANGE_ME')) return;
  _placeholderWarned = true;
  console.warn(
    '\x1b[33m⚠️  PLUGNMEET_API_SECRET is missing or still the CHANGE_ME placeholder.\x1b[0m\n' +
    '   Join tokens are signed with it, and plugNmeet verifies with the `secret:`\n' +
    '   in infrastructure/plugnmeet/config.yaml. If the two differ, every join is\n' +
    '   rejected with an opaque "unauthorised" screen. Rotate BOTH to the same\n' +
    '   random value (>=32 chars) — see PLUGNMEET_INTEGRATION.md §4.\n'
  );
}

// ── SDK instance (singleton) ─────────────────────────────────────────────────
// Every outbound call is bounded. The SDK's axios client sets no timeout, so a
// plugNmeet-server that accepts TCP but stalls would hang joinClass/endRoom
// forever, and a hung recording reconcile would hold its mutex — silently
// disabling the 15-minute self-heal loop (docs/upgrade/04 F1).
const PNM_CALL_TIMEOUT_DEFAULT_MS = 10000;

function pnmCallTimeoutMs() {
  const configured = Number(process.env.PLUGNMEET_CALL_TIMEOUT_MS);
  return Number.isFinite(configured) && configured > 0
    ? configured
    : PNM_CALL_TIMEOUT_DEFAULT_MS;
}

// Some calls are LEGITIMATELY slow: plugNmeet's EndRoom waits up to 30s for
// participants to disconnect before it tears the room down. The default 10s
// budget misreported that graceful wait as "unreachable" (seen live on GCP:
// endRoom timed out while the server was happily finishing the end).
const PNM_CALL_TIMEOUT_OVERRIDES_MS = { endRoom: 45000 };

function withTimeout(promise, label, ms = pnmCallTimeoutMs()) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => {
      const err = new Error(
        `${label} timed out after ${ms}ms (plugNmeet-server unreachable or stalled)`
      );
      err.code = 'PLUGNMEET_TIMEOUT';
      reject(err);
    }, ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

// Proxy so methods inherited via the prototype chain are wrapped too; a plain
// Object.keys walk would miss them and silently leave calls unbounded.
function withCallTimeouts(target) {
  return new Proxy(target, {
    get(t, prop, receiver) {
      const value = Reflect.get(t, prop, receiver);
      if (typeof value !== 'function') return value;
      return (...args) =>
        withTimeout(
          Promise.resolve().then(() => value.apply(t, args)),
          `plugNmeet.${String(prop)}`,
          PNM_CALL_TIMEOUT_OVERRIDES_MS[String(prop)] || pnmCallTimeoutMs()
        );
    },
  });
}

let _pnm = null;
function getPnm() {
  if (!_pnm) {
    _pnm = withCallTimeouts(
      new PlugNmeet(PLUGNMEET_SERVER_URL, PLUGNMEET_API_KEY, PLUGNMEET_API_SECRET)
    );
  }
  return _pnm;
}

// ── Room ID mapping ──────────────────────────────────────────────────────────
// Canonical prefix is `acadynex-`. The legacy `edusuite-` spelling is accepted
// on every parse path so rooms, tokens and recordings created before the
// rebrand keep resolving; nothing new is ever minted with it.
const ROOM_PREFIX = 'acadynex-class-';
const LEGACY_ROOM_PREFIXES = ['edusuite-class-'];
const USER_PREFIX = 'acadynex-user-';
const LEGACY_USER_PREFIXES = ['edusuite-user-'];

function toRoomId(classId) {
  return `${ROOM_PREFIX}${classId}`;
}

function toUserId(userId) {
  return `${USER_PREFIX}${userId}`;
}

function parseRoomId(roomId) {
  for (const p of [ROOM_PREFIX, ...LEGACY_ROOM_PREFIXES]) {
    if (roomId && roomId.startsWith(p)) return roomId.slice(p.length);
  }
  return null;
}

function parseUserId(userId) {
  for (const p of [USER_PREFIX, ...LEGACY_USER_PREFIXES]) {
    if (userId && String(userId).startsWith(p)) return String(userId).slice(p.length);
  }
  return null;
}

/**
 * Build the plugNmeet RoomMetadata message (protobuf) for a class.
 *
 * The Acadynex class/batch mapping is carried in `extraData` so webhook events
 * can resolve the LMS class id even when the room payload omits metadata
 * (e.g. recording events only carry room_id).
 *
 * @param {number|string} classId
 * @param {number|string} batchId
 * @param {object} options - { title, maxParticipants, emptyTimeout, autoRecord, roomFeatures }
 */
function buildRoomMetadata(classId, batchId, options = {}) {
  // Pre-assigned breakout groups (Phase 8 #5). Clamped rather than rejected:
  // a roster that yields 8 groups must not take the whole class start down.
  const breakoutRooms = (Array.isArray(options.breakoutRooms) ? options.breakoutRooms : [])
    .filter((room) => room && room.title)
    .slice(0, MAX_BREAKOUT_ROOMS);

  const roomFeatures = {
    // Media — Audio-First Dynamic Simulcast enabled
    allowWebcams: true,
    muteOnStart: false,
    allowScreenShare: true,
    allowVirtualBg: false, // Disabled virtual background to save 25% client CPU on student devices
    allowRaiseHand: true,
    allowReactions: true,
    allowRtmp: false,
    allowViewOtherWebcams: true,
    allowViewOtherUsersList: true,
    adminOnlyWebcams: false,
    // Phase 8 #3: without this the room-end export runs but the server drops
    // the report ("analytics feature was not enabled for this room"), so the
    // artifacts list would always be empty. Costs a little CPU per session on
    // the 2-core host; the report is the per-session engagement summary the
    // LMS downloads.
    enableAnalytics: true,
    // NOTE: simulcast / dynacast are NOT fields of RoomCreateFeatures in
    // plugNmeet 2.4.0 (see plugnmeet_create_room.proto). Setting them here was
    // silently dropped, which made the room look tuned when it was not. The
    // real switches live in the client's config.js (livekit.simulcast/dynacast).

    // Recording — automatic cloud recording (server-side recorder).
    // The plugNmeet client auto-starts recording when the teacher joins.
    // Opt out per class (`autoRecord: false`) or per tenant
    // (`PLUGNMEET_AUTO_RECORD=false`) — see shouldAutoRecord(): recording slots,
    // not participant slots, are the binding constraint on this box.
    recordingFeatures: {
      isAllow: true,
      isAllowCloud: true,
      enableAutoCloudRecording: shouldAutoRecord(options),
      isAllowLocal: false,
      onlyRecordAdminWebcams: false,
    },

    // Chat
    chatFeatures: {
      isAllow: true,
      isAllowFileUpload: true,
      allowedFileTypes: ['jpg', 'jpeg', 'png', 'webp', 'gif', 'svg', 'pdf', 'doc', 'docx', 'xls', 'xlsx', 'ppt', 'pptx', 'csv', 'txt', 'zip', 'mp4', 'webm', 'mp3'],
      maxFileSize: '50',
    },

    // Polls
    pollsFeatures: {
      isAllow: true,
      isActive: false,
    },

    // External Media Player & Link Sharing
    externalMediaPlayerFeatures: {
      isAllow: true,
      isActive: false,
    },
    displayExternalLinkFeatures: {
      isAllow: true,
      isActive: false,
    },

    // Whiteboard — enabled for interactive classroom instruction
    whiteboardFeatures: {
      isAllow: true,
      visible: false,
      ...(options.preloadFile ? { preloadFile: options.preloadFile } : {}),
    },

    // Shared notepad — off for v1
    sharedNotePadFeatures: {
      isAllow: false,
      isActive: false,
      visible: false,
    },

    // Waiting room — DISABLED: teacher presence is the gate (LMS enforced)
    waitingRoomFeatures: {
      isActive: false,
    },

    // Breakout rooms
    breakoutRoomFeatures: {
      isAllow: true,
      // Internal to plugNmeet: the room always starts with breakout rooms off
      // and the moderator turns them on (room_create.go writes this itself).
      isActive: false,
      allowedNumberRooms: MAX_BREAKOUT_ROOMS,
      // Phase 8 #5 — groups the LMS pre-assigned from the batch roster. The
      // server validates the list at room creation (count must fit
      // allowed_number_rooms, no user in two rooms — room_create.go
      // validatePreassignedBreakoutRooms), so a bad list would fail the whole
      // createRoom: the adapter clamps the count, and the caller is expected
      // to have de-duplicated the students.
      ...(breakoutRooms.length
        ? {
          preassignedRooms: breakoutRooms.map((room) => ({
            title: room.title,
            userIds: Array.isArray(room.userIds) ? room.userIds : [],
          })),
        }
        : {}),
    },

    ...(options.roomFeatures || {}),
  };

  // Broadcast (webinar) classes are one-way: students watch and do not get a
  // microphone, a camera or a screen-share button. plugNmeet applies a room's
  // default locks to every NON-admin participant, and an admin (the instructor)
  // always joins unlocked — so this is the instructor-only presentation model the
  // feature asks for, using the vendor's own mechanism rather than a custom one.
  // Chat and raise-hand stay open so students can still ask, and the moderator
  // can unlock an individual participant live via plugNmeet's own control.
  const broadcast = !!options.broadcastMode;
  const defaultLockSettings = {
    lockMicrophone: broadcast,
    lockWebcam: broadcast,
    lockScreenSharing: broadcast,
    lockChat: false,
    lockChatSendMessage: false,
    lockChatFileShare: false,
    lockPrivateChat: false,
    lockWhiteboard: false,
    lockSharedNotepad: false,
    lockReactions: false,
  };

  return {
    roomTitle: options.title || `Class ${classId}`,
    welcomeMessage: '',
    isRecording: false,
    isActiveRtmp: false,
    parentRoomId: '',
    isBreakoutRoom: false,
    startedAt: '0',
    // Server requires a valid URI here (rejected otherwise). Points at the
    // class list, not the LMS root: this is where every participant lands
    // after the session ends (the footer's red button, a teacher ending the
    // class, or an expiry), so it must be the screen they started from.
    logoutUrl: `${String(LMS_PUBLIC_URL || '').replace(/\/+$/, '')}/dashboard/classes`,
    roomFeatures,
    defaultLockSettings,
    // Deterministic LMS → plugNmeet mapping (used by webhooks). The acadynex_*
    // keys are canonical; the legacy edusuite_* spellings are still emitted so
    // older webhook consumers keep resolving during rollout.
    extraData: {
      acadynex_class_id: String(classId),
      acadynex_batch_id: String(batchId),
      edusuite_class_id: String(classId),
      edusuite_batch_id: String(batchId),
    },
  };
}

// ── Interface implementation ─────────────────────────────────────────────────

/**
 * Create (or ensure) a plugNmeet room for a live class.
 * Called when a teacher starts a class, AFTER mediaAdmission has placed the
 * room on a node (the admission decision supplies `tenantMaxStudentsPerRoom`
 * and `nodeMaxParticipantsCeiling`, and `autoRecord:false` when there was no
 * recorder slot and the degradation policy allowed an unrecorded class).
 *
 * @param {number|string} classId - live_classes.id
 * @param {number|string} batchId - batches.id
 * @param {object} options - Optional overrides ({ title, maxParticipants,
 *   tenantMaxStudentsPerRoom, nodeMaxParticipantsCeiling, emptyTimeout,
 *   autoRecord, preloadFile, roomFeatures }).
 *   `maxParticipants` should come from the batch (batches.max_students), not a
 *   literal — see resolveMaxParticipants() for the full precedence + ceilings.
 * @returns {{ roomId: string, externalRoomId: string, maxParticipants: number,
 *             autoRecord: boolean, roomSize: object }}
 */
async function createRoom(classId, batchId, options = {}) {
  warnIfPlaceholderSecret();
  const pnm = getPnm();
  const roomId = toRoomId(classId);

  const maxParticipants = resolveMaxParticipants(options);
  const roomOptions = {
    roomId,
    emptyTimeout: options.emptyTimeout || DEFAULT_EMPTY_TIMEOUT_SECONDS,
    maxParticipants,
    metadata: buildRoomMetadata(classId, batchId, options),
  };
  const autoRecord = shouldAutoRecord(options);
  const roomSize = bindingRoomSizeLimit(options);

  try {
    const res = await pnm.createRoom(roomOptions);

    if (res.status) {
      console.log(`[PLUGNMEET] Room created: ${roomId} for class ${classId} (cap=${maxParticipants} via ${roomSize.source}, autoRecord=${autoRecord})`);
      return { roomId, externalRoomId: roomId, maxParticipants, autoRecord, roomSize };
    }

    // Room might already exist — that's fine (idempotent)
    if (res.msg && res.msg.includes('already exists')) {
      console.log(`[PLUGNMEET] Room already exists: ${roomId}`);
      return { roomId, externalRoomId: roomId, maxParticipants, autoRecord, roomSize };
    }

    throw new Error(res.msg || 'Failed to create room');
  } catch (err) {
    if (err.message && err.message.includes('already exists')) {
      console.log(`[PLUGNMEET] Room already exists: ${roomId}`);
      return { roomId, externalRoomId: roomId, maxParticipants, autoRecord, roomSize };
    }
    console.error(`[PLUGNMEET] createRoom error for class ${classId}:`, err.message);
    throw err;
  }
}

/**
 * End a plugNmeet room. This disconnects all participants and stops recording.
 *
 * @param {number|string} classId
 * @returns {{ ok: boolean }}
 */
async function endRoom(classId) {
  warnIfPlaceholderSecret();
  const pnm = getPnm();
  const roomId = toRoomId(classId);

  try {
    const res = await pnm.endRoom({ roomId });

    if (res.status) {
      console.log(`[PLUGNMEET] Room ended: ${roomId}`);
      return { ok: true };
    }

    // Room might already be ended
    if (res.msg && (res.msg.includes('not active') || res.msg.includes('not found'))) {
      console.log(`[PLUGNMEET] Room already ended or not found: ${roomId}`);
      return { ok: true };
    }

    throw new Error(res.msg || 'Failed to end room');
  } catch (err) {
    if (err.message && (err.message.includes('not active') || err.message.includes('not found'))) {
      console.log(`[PLUGNMEET] Room not active/found (already ended): ${roomId}`);
      return { ok: true };
    }
    console.error(`[PLUGNMEET] endRoom error for class ${classId}:`, err.message);
    throw err;
  }
}

/**
 * Generate join credentials for a user.
 *
 * Authorization has ALREADY been validated by liveClassController.joinClass
 * before this method is called. This method only generates the token.
 *
 * @param {number|string} classId
 * @param {object} user - { id, name, email, role }
 * @param {boolean} isModerator - Whether the user is teacher/admin
 * @returns {{ joinUrl: string, token: string, isModerator: boolean }}
 */
/**
 * The public base URL the plugNmeet client is served from.
 *
 * `origin` is the origin the LMS itself is being served on (the caller passes
 * it from the request). It is only trusted when it is a plain http(s) origin
 * and it carries the same `/meet` path as the configured URL, so a hostile
 * `Origin`/`Host` header cannot point a student at a classroom on someone
 * else's server. Otherwise the configured PLUGNMEET_CLIENT_URL is used.
 */
function resolveClientBase(origin) {
  // The configured client base, with any trailing slashes removed.
  //
  // Written without a regular expression on the env value: the previous
  // version used .replace(/\/+$/, '') directly on
  // process.env.PLUGNMEET_CLIENT_URL and produced an EMPTY base in the
  // integration test, which silently turned every join URL into a relative path
  // (the classroom then loaded the LMS root instead of /meet/). The base is
  // trimmed with an explicit loop, so the behaviour cannot depend on how the
  // string arrived.
  //
  // UNSET must not collapse to '': with no env var at all the module default
  // (line 34) is the right answer, otherwise every join URL degrades to '/' —
  // the LMS root with an access_token query and a blank classroom frame
  // (docs/upgrade/04 F5). An explicitly EMPTY string keeps the legacy '/'
  // behaviour that plugnmeet-live-integration pins.
  const rawEnv = process.env.PLUGNMEET_CLIENT_URL;
  const configured = trimTrailingSlashes(
    String((rawEnv === undefined ? PLUGNMEET_CLIENT_URL : rawEnv) || '').trim()
  );

  if (origin) {
    try {
      const parsed = new URL(origin);
      if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
        // The /meet path the client is served from, taken from the configured
        // URL so a request origin without a path still resolves to it.
        let configuredPath = '';
        let configuredHost = '';
        if (configured) {
          try {
            const configuredUrl = new URL(configured);
            configuredPath = trimTrailingSlashes(configuredUrl.pathname);
            configuredHost = configuredUrl.hostname;
          } catch { configuredPath = ''; configuredHost = ''; }
        }
        const originPath = trimTrailingSlashes(parsed.pathname);

        // Same site as the configured client: the CONFIGURED base wins.
        //
        // The configured URL is the authoritative answer for this deployment —
        // it carries the port the client is really served on. A reverse proxy
        // that rewrites the Host header without its port would otherwise
        // produce "http://localhost/meet/?access_token=..." for an app served
        // on port 8080: a classroom link to a port where nothing listens, and
        // a blank classroom frame. Comparing HOSTNAMES (not the full host)
        // leaves the port question entirely with the configuration.
        if (configuredHost && parsed.hostname === configuredHost) {
          return configured + '/';
        }

        // Same /meet path, or the request origin carries no path at all: the
        // request's own origin is safe to use, and it is what keeps the
        // classroom SAME-ORIGIN with the page that frames it (nginx sets
        // X-Frame-Options: SAMEORIGIN on /meet/, so a cross-origin frame is
        // refused and the classroom is a blank rectangle).
        if (originPath === configuredPath || (configuredPath && originPath === '')) {
          return parsed.origin + (configuredPath || '') + '/';
        }
        if (!configuredPath && originPath === '') {
          return parsed.origin + '/';
        }
      }
    } catch {
      /* fall through to the configured URL */
    }
  }

  return configured + '/';
}

/** Remove trailing slashes from a path, without a regular expression. */
function trimTrailingSlashes(value) {
  let s = String(value || '');
  while (s.length > 1 && s.endsWith('/')) s = s.slice(0, -1);
  // A bare '/' is the root, which is the same as "no path" for the purpose of
  // comparing an origin's path with the configured /meet path.
  if (s === '/') return '';
  return s;
}

async function getJoinCredentials(classId, user, isModerator, options = {}) {
  warnIfPlaceholderSecret();
  const pnm = getPnm();
  const roomId = toRoomId(classId);

  // A broadcast class locks every non-moderator's microphone, camera and screen
  // share. Room defaults already do this, but the room is created once and the
  // flag can be flipped afterwards, so the participant's own token carries the
  // lock too. plugNmeet merges room defaults into a participant's lock set only
  // where that set leaves a field UNSET (see AssignLockSettingsToUser in the
  // vendored server), so stating it here is authoritative and cannot be
  // silently widened by a stale room. Moderators are deliberately excluded:
  // plugNmeet replaces an admin's lock set on join, and the instructor must be
  // able to present and to unlock a student live.
  const broadcastLocks = options.broadcastMode && !isModerator
    ? { lockMicrophone: true, lockWebcam: true, lockScreenSharing: true }
    : null;

  try {
    const tokenOptions = {
      roomId,
      userInfo: {
        userId: toUserId(user.id),
        name: user.name || `User ${user.id}`,
        isAdmin: !!isModerator,
        isHidden: false,
        // WEB = 0 (standard plugNmeet web client)
        clientType: 0,
        ...(broadcastLocks
          ? {
            userMetadata: {
              isAdmin: false,
              isPresenter: false,
              waitForApproval: false,
              lockSettings: broadcastLocks,
            },
          }
          : {}),
      },
    };

    const res = await pnm.getJoinToken(tokenOptions);

    if (res.status && res.token) {
      // Build the full join URL the client will load.
      //
      // The token is a short-lived plugNmeet access token. The plugNmeet client
      // builds its asset URLs relative to the document, so the base MUST end in
      // a slash — otherwise `/meet?access_token=…` makes the client request
      // `/assets/...` from the LMS root and every asset 404s (blank room).
      // Which origin the classroom is served from.
      //
      // This used to be the single global PLUGNMEET_CLIENT_URL, so the LMS on
      // any other host framed a plugNmeet on a DIFFERENT origin: nginx's
      // `X-Frame-Options: SAMEORIGIN` on /meet/ then made the browser refuse
      // the frame and the classroom was a blank rectangle. The Android app's
      // default server host is exactly such a second host. The request's own
      // origin is used when the caller supplies it, with the configured URL as
      // the fallback.
      const clientBase = resolveClientBase(options.origin);

      // The plugNmeet client merges `custom_design` over its own
      // `designCustomization` block, so any accent the brand touches should be
      // supplied here — a partial object leaves the remaining accents violet
      // (the client's built-in #7c3aed defaults).
      //
      // Only ACCENTS are sent. Surfaces (canvas, header, footer, side panel,
      // primary/secondary buttons) are owned by the client's --pnm-* palette
      // (src/styles/variables.css), which ships BOTH a light and a dark
      // variant: a server-sent surface colour can only describe one theme, and
      // the old dark-navy values painted a black canvas onto the white theme.
      // Each accent therefore also has a dark_* twin for body.dark.
      const customDesign = {
        // The room's accents are the Acadynex navy ramp: Acadynex Navy on the
        // light theme, its lightened twin #A9BFE2 on the dark theme (navy on a
        // dark field cannot carry a fill). Semantic colours (reds for
        // leave/end, status greens/ambers) live in separate tokens and are
        // untouched.
        primary_color: '#2B4162',       // light-theme accent — Acadynex Navy
        dark_primary_color: '#A9BFE2',  // dark-theme accent — Navy lightened for dark surfaces
        secondary_color: '#3F4B60',     // slate ink — secondary accents, excalidraw lights
        dark_secondary_color: '#C9D3E4',
        // Two marks, one per header theme: the white mark vanishes on the
        // white light-theme header and the navy mark vanishes on the dark
        // one. The client fills `main_logo_light` from custom_logo_dark when
        // present (useClientCustomization) and keeps the single-logo behaviour
        // otherwise, so an older client build degrades to the light mark.
        custom_logo: `${(LMS_PUBLIC_URL || '').replace(/\/+$/, '')}/brand/acadynex-mark-light.svg?v=${THEME_ASSET_VERSION}`,
        custom_logo_dark: `${(LMS_PUBLIC_URL || '').replace(/\/+$/, '')}/brand/acadynex-mark-navy.svg?v=${THEME_ASSET_VERSION}`,
        custom_css_url: `${(LMS_PUBLIC_URL || '').replace(/\/+$/, '')}/plugnmeet-theme.css?v=${THEME_ASSET_VERSION}`,
      };
      const joinUrl =
        `${clientBase}?access_token=${encodeURIComponent(res.token)}` +
        `&custom_design=${encodeURIComponent(JSON.stringify(customDesign))}`;

      console.log(`[PLUGNMEET] Join token generated for user ${user.id} in room ${roomId} (moderator: ${isModerator}${broadcastLocks ? ', broadcast: mic/camera/screen locked' : ''})`);
      return {
        joinUrl,
        token: res.token,
        isModerator: !!isModerator,
        // Drives the classroom's own notice. `canPublish` is what the LMS asked
        // for, not a promise about LiveKit grants: plugNmeet mints the media
        // token with publishing allowed and enforces the lock at the session
        // layer (a locked participant's already-published track is unpublished).
        broadcastMode: !!options.broadcastMode,
        canPublish: isModerator || !options.broadcastMode,
      };
    }

    throw new Error(res.msg || 'Failed to generate join token');
  } catch (err) {
    console.error(`[PLUGNMEET] getJoinCredentials error for user ${user.id}, class ${classId}:`, err.message);
    throw err;
  }
}

/**
 * Start recording for a room.
 *
 * plugNmeet v2 does NOT expose a server-side "start recording" SDK method.
 * Recording is automatic: rooms are created with
 * `recordingFeatures.enableAutoCloudRecording = true`, so the plugNmeet client
 * auto-starts the cloud recorder when the teacher (moderator) joins, and the
 * recording stops/finalizes automatically when the room ends.
 *
 * This method is intentionally a no-op that documents that behavior.
 *
 * @param {number|string} classId
 * @returns {{ recordingId: string|null }}
 */
async function startRecording(classId) {
  console.log(`[PLUGNMEET] startRecording(${classId}) — no-op: auto cloud recording enabled via room features`);
  return { recordingId: null };
}

/**
 * Stop recording for a room.
 *
 * No-op: recording stops automatically when the room ends (endRoom / teacher
 * ends class). See startRecording() for the full rationale.
 *
 * @param {number|string} classId
 * @returns {{ ok: boolean }}
 */
async function stopRecording(classId) {
  console.log(`[PLUGNMEET] stopRecording(${classId}) — no-op: recording stops automatically when the room ends`);
  return { ok: true };
}

/**
 * Check if a room is currently active in plugNmeet.
 *
 * @param {number|string} classId
 * @returns {boolean}
 */
async function isRoomActive(classId) {
  warnIfPlaceholderSecret();
  const pnm = getPnm();
  const roomId = toRoomId(classId);

  try {
    const res = await pnm.isRoomActive({ roomId });
    // NOTE: `res.status` only reflects whether the API call succeeded — the
    // actual room state is `res.isActive` (verified live against v2.4.0:
    // active -> {status:true, isActive:true}, ended -> {status:true, isActive:false}).
    return res.status === true && res.isActive === true;
  } catch (err) {
    console.error(`[PLUGNMEET] isRoomActive error for class ${classId}:`, err.message);
    return false;
  }
}

/**
 * Is the plugNmeet server reachable?
 *
 * `isRoomActive` swallows its own errors and returns `false`, so it cannot be
 * used to tell "the server is down" from "the room has ended". The recording
 * reconciler needs exactly that distinction: while the server is unreachable
 * it must leave healthy rows alone instead of marking them failed.
 *
 * @returns {Promise<{reachable: boolean, status: boolean, error?: string}>}
 */
// The SDK swallows transport failures: sendRequest catches axios errors and
// returns {status:false, msg:<axios message>}, and every method copies that
// into `msg`. So `status:false` alone cannot distinguish "server answered:
// room not active" from "server unreachable" — the reconciler used to treat
// outages as "answered" and flipped healthy rows to failed (04 F3).
const TRANSPORT_ERROR_RE =
  /ECONNREFUSED|ECONNRESET|ECONNABORTED|ETIMEDOUT|EAI_AGAIN|ENOTFOUND|EHOSTUNREACH|ENETUNREACH|socket hang up|socket disconnect|network error|timeout of \d+ms exceeded|getaddrinfo|certificate|WebSocket|PLUGNMEET_TIMEOUT/i;

function looksLikeTransportFailure(msg) {
  const text = String(msg || '');
  // An HTTP-level error carries the server's JSON body — the server answered.
  if (text.trimStart().startsWith('{')) return false;
  return TRANSPORT_ERROR_RE.test(text);
}

async function probeReachable() {
  try {
    const pnm = getPnm();
    const res = await pnm.isRoomActive({ roomId: '__sync_probe__' });
    if (res?.status === true) return { reachable: true, status: true };
    if (looksLikeTransportFailure(res?.msg)) {
      return { reachable: false, status: false, error: String(res.msg) };
    }
    return { reachable: true, status: false };
  } catch (err) {
    // F1 timeout or a thrown transport error — both mean unreachable.
    return { reachable: false, status: false, error: err.message };
  }
}

/**
 * Fetch recordings for a room from plugNmeet.
 *
 * @param {number|string} classId
 * @returns {Array}
 */
async function fetchRecordings(classId) {
  const pnm = getPnm();
  const roomId = toRoomId(classId);

  try {
    const res = await pnm.fetchRecordings({ roomIds: [roomId] });
    // The SDK is protobuf-es, so the field names are the proto LOCAL names:
    // `recordingsList`, not `recordings_list`. The old snake_case check never
    // matched, so this function always returned [] and the whole self-healing
    // recording pipeline (recordingSyncService) repaired nothing.
    // Both spellings are accepted so a future SDK rename cannot silently
    // disable the repair path again.
    const list = res?.result?.recordingsList || res?.result?.recordings_list;
    if (res?.status && Array.isArray(list)) {
      return list;
    }
    if (Array.isArray(list)) return list;
    return [];
  } catch (err) {
    console.error(`[PLUGNMEET] fetchRecordings error for class ${classId}:`, err.message);
    return [];
  }
}

/**
 * Get a short-lived download token for a plugNmeet recording.
 *
 * Returns a URL built from the PUBLIC plugNmeet base so a browser redirect
 * actually resolves. The LMS must only expose this after authorizing the
 * requester (see recordingController.downloadRecording).
 *
 * @param {number|string} classId
 * @param {string} recordId - plugNmeet recording id
 * @returns {{ token: string|null, url: string|null }}
 */
async function getRecordingDownloadToken(classId, recordId) {
  const pnm = getPnm();

  if (!recordId) {
    return { token: null, url: null };
  }

  try {
    const res = await pnm.getRecordingDownloadToken({ recordId });

    if (res.status && res.token) {
      return {
        token: res.token,
        url: `${PLUGNMEET_PUBLIC_URL.replace(/\/+$/, '')}/download/recording/${encodeURIComponent(res.token)}`,
      };
    }
    return { token: null, url: null };
  } catch (err) {
    console.error(`[PLUGNMEET] getRecordingDownloadToken error for class ${classId}, record ${recordId}:`, err.message);
    return { token: null, url: null };
  }
}

// plugnmeet_room_artifacts.proto:
//   enum RoomArtifactType { UNKNOWN_ARTIFACT = 0; MEETING_ANALYTICS = 1; … }
// Hard-coded instead of imported: plugnmeet-protocol-js is only a TRANSITIVE
// dependency of plugnmeet-sdk-js, so requiring it here would work by accident
// of hoisting and break on a flat/strict install.
const ARTIFACT_TYPE_MEETING_ANALYTICS = 1;

/**
 * List a class's post-meeting artifacts (Phase 8 #3).
 *
 * One artifact per session: plugNmeet exports the engagement report (joins,
 * leaves, talk time, poll results) as JSON at room end and stores it under the
 * room id, which for us is `acadynex-class-{classId}`.
 *
 * An empty list is the normal answer for a class that has not ended a session
 * since analytics was switched on — the server answers NotFoundErr, and the
 * SDK can surface that either as `status:false` or as a throw.
 *
 * @param {number|string} classId
 * @param {{ limit?: number, from?: number }} [opts]
 * @returns {Promise<Array<{artifactId: string, roomId: string, type: number,
 *                          created: string, fileName: string|null, fileSize: number|null}>>}
 */
async function fetchArtifacts(classId, opts = {}) {
  const pnm = getPnm();

  try {
    const res = await pnm.fetchArtifacts({
      roomIds: [toRoomId(classId)],
      type: ARTIFACT_TYPE_MEETING_ANALYTICS,
      from: opts.from || 0,
      limit: opts.limit || 50,
      orderBy: 'DESC',
    });

    // Same dual-spelling rule as fetchRecordings above: protobuf-es exposes the
    // proto LOCAL name (artifactsList), but a rename must not empty the list.
    const list = res?.result?.artifactsList || res?.result?.artifacts_list;
    if (!Array.isArray(list)) return [];

    return list.map((a) => {
      const info = a.metadata?.fileInfo || a.metadata?.file_info || null;
      // RoomArtifactFileInfo carries file_path/file_size/mimeType — the name
      // lives in the path (meeting_analytics/<room>/analytics-<sid>-<ms>.json).
      const filePath = info?.filePath || info?.file_path || null;
      return {
        artifactId: a.artifactId || a.artifact_id || null,
        roomId: a.roomId || a.room_id || null,
        type: a.type,
        created: a.created || null,
        filePath,
        fileName: filePath ? filePath.split('/').pop() : null,
        fileSize: info?.fileSize ?? info?.file_size ?? null,
      };
    }).filter((a) => a.artifactId);
  } catch (err) {
    console.error(`[PLUGNMEET] fetchArtifacts error for class ${classId}:`, err.message);
    return [];
  }
}

/**
 * Resolve one artifact to the room (and therefore the LMS class) it belongs to.
 *
 * This is what makes the download endpoint authorizable: the caller presents an
 * opaque artifact id, and the room id inside it is the only thing that ties it
 * back to a class the user may read.
 *
 * @param {string} artifactId
 * @returns {Promise<{artifactId: string, roomId: string, classId: number|null,
 *                    created: string|null, fileName: string|null}|null>}
 */
async function getArtifactInfo(artifactId) {
  const pnm = getPnm();
  if (!artifactId) return null;

  try {
    const res = await pnm.getArtifactInfo({ artifactId });
    const info = res?.artifactInfo || res?.artifact_info;
    if (!res?.status || !info) return null;

    const roomId = info.roomId || info.room_id || '';
    const parsedClassId = parseRoomId(roomId);
    const fi = info.metadata?.fileInfo || info.metadata?.file_info || null;
    const filePath = fi?.filePath || fi?.file_path || null;
    return {
      artifactId: info.artifactId || info.artifact_id || artifactId,
      roomId,
      // null for a room this LMS did not create — the controller refuses those.
      classId: parsedClassId !== null && /^\d+$/.test(parsedClassId) ? Number(parsedClassId) : null,
      created: info.created || null,
      fileName: filePath ? filePath.split('/').pop() : null,
    };
  } catch (err) {
    console.error(`[PLUGNMEET] getArtifactInfo error for ${artifactId}:`, err.message);
    return null;
  }
}

/**
 * Pull the artifact's bytes server-side.
 *
 * The obvious alternative — mint a token and 302 the browser to
 * `/download/artifact/<token>` — only works when the meeting server is on the
 * SAME origin as the LMS (it is in production, where nginx fronts both at
 * `/meet/`) and breaks in local dev, where the browser would be fetching
 * http://localhost:7880 from a different origin. Fetching here keeps the
 * download single-origin and keeps the LMS's authorization the only gate.
 *
 * @param {string} artifactId
 * @returns {Promise<{ buffer: Buffer, contentType: string }|null>}
 */
async function downloadArtifact(artifactId) {
  const pnm = getPnm();
  if (!artifactId) return null;

  try {
    const res = await pnm.getArtifactDownloadToken({ artifactId });
    if (!res?.status || !res?.token) return null;

    const base = PLUGNMEET_SERVER_URL.replace(/\/+$/, '');
    const upstream = await fetch(`${base}/download/artifact/${encodeURIComponent(res.token)}`);
    if (!upstream.ok) {
      console.error(`[PLUGNMEET] artifact download failed for ${artifactId}: HTTP ${upstream.status}`);
      return null;
    }
    return {
      buffer: Buffer.from(await upstream.arrayBuffer()),
      contentType: upstream.headers.get('content-type') || 'application/json',
    };
  } catch (err) {
    console.error(`[PLUGNMEET] downloadArtifact error for ${artifactId}:`, err.message);
    return null;
  }
}

/**
 * Push a poll into a LIVE class's room (Phase 8 #5).
 *
 * This is upstream's documented `/auth/room/createPoll`
 * (docs/api/room/create-poll.md; `HandleCreatePollAuth` in the vendored
 * v2.5.7 server). Once it lands, plugNmeet does the rest: everyone in the room
 * gets the new-poll notification and votes inside the meeting client, and the
 * moderator closes it and publishes the results from the client's own poll
 * controls. The room must be active — the server answers `room-not-active`
 * otherwise, which this returns as `msg` rather than throwing.
 *
 * `userId` is the LMS user id; it is mapped to the same `acadynex-user-*`
 * identifier the participant joins with, so the poll is attributed to the
 * teacher who is actually in the room. Left empty, plugNmeet attributes it to
 * `external-api`.
 *
 * @param {number|string} classId
 * @param {{question: string, options: string[], userId?: number|string,
 *          duration?: number, isAnonymous?: boolean, isMultiple?: boolean,
 *          isQuiz?: boolean, correctIndexes?: number[]}} poll
 * @returns {Promise<{ok: boolean, pollId: string|null, msg: string|null}>}
 */
async function createPoll(classId, poll = {}) {
  const pnm = getPnm();
  const question = String(poll.question || '').trim();
  const texts = (Array.isArray(poll.options) ? poll.options : [])
    .map((o) => String(o == null ? '' : o).trim())
    .filter(Boolean);

  if (!question) return { ok: false, pollId: null, msg: 'The poll needs a question.' };
  if (texts.length < 2) {
    return { ok: false, pollId: null, msg: 'The poll needs at least two options.' };
  }

  const correct = new Set(
    (Array.isArray(poll.correctIndexes) ? poll.correctIndexes : []).map((n) => Number(n))
  );
  const isQuiz = !!poll.isQuiz || correct.size > 0;

  try {
    const res = await pnm.createPoll({
      roomId: toRoomId(classId),
      ...(poll.userId ? { userId: toUserId(poll.userId) } : {}),
      question,
      options: texts.map((text, i) => ({
        id: i + 1,
        text,
        ...(isQuiz ? { isCorrect: correct.has(i) } : {}),
      })),
      isAnonymous: !!poll.isAnonymous,
      isMultiple: !!poll.isMultiple,
      isQuiz,
      //0 = no auto-close. The server caps it at 3600s (60 minutes).
      duration: Math.min(Math.max(0, Number(poll.duration) || 0), 3600),
    });

    if (res?.status) return { ok: true, pollId: res.pollId || null, msg: null };
    return { ok: false, pollId: null, msg: res?.msg || 'The meeting server refused the poll.' };
  } catch (err) {
    console.error(`[PLUGNMEET] createPoll error for class ${classId}:`, err.message);
    return { ok: false, pollId: null, msg: err.message };
  }
}

module.exports = {
  // Exported for tests: the join-URL base resolver is the one piece of the
  // plugNmeet wire contract that is pure string logic, and it is exactly where
  // a bug turns into a blank classroom.
  __resolveClientBase: resolveClientBase,
  createRoom,
  endRoom,
  getJoinCredentials,
  startRecording,
  stopRecording,
  isRoomActive,
  probeReachable,
  fetchRecordings,
  getRecordingDownloadToken,
  // Phase 8 #3: post-meeting engagement reports (analytics artifacts)
  fetchArtifacts,
  getArtifactInfo,
  downloadArtifact,
  // Phase 8 #5: LMS-driven polls + pre-assigned breakout groups
  createPoll,
  // Exported for testing / webhook handler
  toRoomId,
  toUserId,
  parseRoomId,
  parseUserId,
  getPnm,
  buildRoomMetadata,
  // Exported for admission control / diagnostics: the cap a room will actually
  // get, and whether it will record. Callers that need to refuse a class when no
  // recording slot is free should use these rather than guessing.
  resolveMaxParticipants,
  bindingRoomSizeLimit,
  shouldAutoRecord,
  DEFAULT_MAX_PARTICIPANTS,
  MAX_PARTICIPANTS_CEILING,
  // Phase 8 #5: the ceiling on pre-assigned breakout groups, so the caller can
  // validate a group count against the same number the room will be created
  // with instead of hard-coding 6 in two places.
  MAX_BREAKOUT_ROOMS,
};
