/**
 * meetingProvider.js — Meeting Integration Layer for the Live Classroom.
 *
 * Acadynex runs on plugNmeet (Go + LiveKit) as its single meeting engine.
 * The custom mediasoup engine was removed; plugNmeet is no longer swappable
 * because leaving the old engine mounted behind a flag is what allowed the
 * UI to silently fall back to a dead SFU whenever a join URL went missing.
 *
 * The LMS stays authoritative for everything business-critical:
 * classes, batches, enrolment, class credits (units), attendance, recording
 * metadata and payment state. plugNmeet owns meeting infrastructure only.
 *
 * The provider contract is implemented by ./plugnmeetAdapter.js:
 *   createRoom(classId, batchId, options)          -> { roomId, externalRoomId, maxParticipants, autoRecord, roomSize }
 *   endRoom(classId)                               -> { ok }
 *   getJoinCredentials(classId, user, isModerator) -> { joinUrl, token, isModerator }
 *   startRecording(classId)                        -> { recordingId }
 *   stopRecording(classId)                         -> { ok }
 *   isRoomActive(classId)                          -> boolean
 *   fetchRecordings(classId)                       -> Array
 *   getRecordingDownloadToken(classId, recordId)   -> { token, url }
 *   // Phase 8 #3 — post-meeting engagement reports (analytics artifacts)
 *   fetchArtifacts(classId, opts)                  -> Array<{artifactId, roomId, created, fileName, fileSize}>
 *   getArtifactInfo(artifactId)                    -> { artifactId, roomId, classId, created, fileName } | null
 *   downloadArtifact(artifactId)                   -> { buffer, contentType } | null
 *   // Phase 8 #5 — LMS-driven classroom interaction
 *   createPoll(classId, poll)                      -> { ok, pollId, msg }
 *   // Admission helpers (not transport; exported for liveClassController and
 *   // tests/plugnmeet-adapter.test.cjs). A provider that cannot record must be
 *   // able to say so, otherwise capacity policy has nowhere to hook in:
 *   shouldAutoRecord(options)                      -> boolean
 *   resolveMaxParticipants(options)                -> number   (the room size actually requested)
 *   bindingRoomSizeLimit(options)                  -> { source, value, requested, effective }
 *
 * `createRoom` options (all optional, all DB-free — the caller resolves them):
 *   maxParticipants              per-batch cap, normally batches.max_students
 *   tenantMaxStudentsPerRoom     tenants.max_students_per_room (011) — the size
 *                                the plan sells. The adapter takes the MIN across
 *                                batch / tenant / env ceiling / node ceiling and
 *                                logs which one bound the room.
 *   nodeMaxParticipantsCeiling   media_nodes.max_participants_ceiling (012) of
 *                                the node the room was placed on.
 *   autoRecord                   false forces an unrecorded room (used when
 *                                mediaAdmission had to degrade to no-slot).
 *
 * Capacity knobs (see plugnmeetAdapter.js for the full precedence):
 *   - `options.maxParticipants` is the per-batch cap; omit it to use the
 *     tenant default (PLUGNMEET_MAX_PARTICIPANTS, 150 if unset) — both are
 *     clamped to the ceiling plugNmeet enforces in config.yaml.
 *   - Recording slots are the scarce resource. `PLUGNMEET_AUTO_RECORD=false`
 *     (or `autoRecord: false` for one class) admits live classes beyond the
 *     number of concurrent recordings the box can carry.
 *
 * WHO DECIDES CAPACITY: not this module. plugNmeet never rejects a full
 * recorder (recording_dispatch.go scores recorders and dispatches anyway), so
 * the counting lives in ./mediaAdmission.js against the media_nodes /
 * media_bookings tables (migration 012). The order a class takes is:
 *   mediaAdmission.reserveForClass()  -> node + recorder slot (durable, TTL)
 *   provider.createRoom()             -> the room on that node, clamped size
 *   mediaAdmission.markActive()       -> lease becomes a live room
 *   ... endClass / autoExpire / reap ...
 *   mediaAdmission.release()          -> slot returned
 * A provider must stay free of that bookkeeping: it is the transport, and the
 * ledger has to survive a provider swap or a process restart.
 */

'use strict';

let _provider = null;

/**
 * Returns the plugNmeet provider singleton.
 *
 * The require is lazy so the plugNmeet SDK stays out of the module load path
 * (and so the adapter can read a fully-populated process.env).
 */
function getProvider() {
  if (!_provider) {
    _provider = require('./plugnmeetAdapter');
    console.log('✅ Meeting provider: plugNmeet (LiveKit SFU)');
  }
  return _provider;
}

/** The value persisted to live_classes.meeting_provider. */
const PROVIDER_NAME = 'plugnmeet';

/** Kept as a named export for call sites that only need to know the engine. */
function isAcadynexMeeting() {
  return true;
}

module.exports = {
  getProvider,
  isAcadynexMeeting,
  // Pre-rename alias; the test-suite asserts the new name.
  PROVIDER_NAME,
};
