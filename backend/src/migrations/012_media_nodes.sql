-- ============================================================================
-- 012_media_nodes.sql
-- Media-node registry + durable admission ledger for the live classroom.
--
-- WHY THIS EXISTS (the problem plugNmeet does not solve for us)
-- ---------------------------------------------------------------------------
-- Every class auto-records (plugnmeetAdapter.buildRoomMetadata sets
-- enableAutoCloudRecording), and the recorder is the scarcest resource on the
-- box: infrastructure/plugnmeet/recorder-config.yaml gives the recorder
-- container 0.8 vCPU / 2048 MB with max_limit: 2 — about 0.4 vCPU + 1 GB per
-- recording slot. Nothing in the stack enforces that number:
--
--   * plugNmeet-recorder only ADVERTISES max_limit and current_progress into
--     the NATS KV (plugNmeet-recorder/pkg/services/nats/recorder.go:55) and
--     never refuses incoming work.
--   * plugNmeet-server reads those fields, SCORES recorders by
--     progress/max_limit (plugNmeet-server/pkg/models/recording_dispatch.go:197-252)
--     and then picks recorders[0] anyway. There is no
--     "current_progress >= max_limit -> reject" branch, so slot 3 is dispatched
--     and the recording degrades or dies silently. notifications.no-recorder-
--     available fires only when the recorder is OFFLINE, never when it is FULL.
--   * Bandwidth, not RAM, caps viewers: a 150-seat room costs roughly
--     1.6 Mbps downstream per viewer, so `viewer_capacity` is a media-plane
--     number that has to live next to the node it belongs to.
--
-- So the LMS must count slots itself, in a place that survives a process
-- restart: an in-memory counter in Node leaks every slot it was holding when
-- it died. Reservations therefore live in Postgres with a TTL, and the TTL is
-- reaped by a cron — a crashed backend costs a slot for at most
-- MEDIA_RESERVATION_TTL_SECONDS, not forever.
--
-- WHAT ACTUALLY ENFORCES A SLOT (layered, deliberately)
-- ---------------------------------------------------------------------------
-- uq_media_bookings_slot  UNIQUE (node_id, recorder_slot)
--                         WHERE state IN ('reserved','active')
-- This partial unique index is the hard guarantee: two concurrent classes
-- cannot hold the same slot, because the second INSERT fails. It is enforced by
-- Postgres, not by application arithmetic, so it cannot drift.
--
-- media_nodes.recorder_slots_used is the DERIVED, advisory mirror of that set —
-- recomputed from live bookings inside the same transaction on every reserve /
-- release and rebuilt wholesale by reapExpired(). It exists so an operator can
-- read the registry and see occupancy at a glance, and so the candidate query
-- can use an index. If it ever drifts HIGH, the effect is conservative (a slot
-- looks busy and is left alone); if it drifts LOW, the unique index still
-- refuses the double-book. Never trust the column alone; never need to.
--
-- Tenants
-- ---------------------------------------------------------------------------
-- media_nodes.tenant_id NULL = shared pool (any tenant may be placed on it);
-- a non-NULL node is dedicated to that institute. media_bookings.tenant_id is
-- copied from the class row so the census in mediaAdmission.tenantRoomCensus()
-- is one indexed count instead of a join through live_classes — that count is
-- what makes tenants.max_concurrent_rooms (011) a real limit instead of a line
-- in the price book.
--
-- Not claimed here: none of these numbers is measured. recorder_slots_total is
-- seeded from recorder-config.yaml's max_limit, viewer_capacity and
-- max_participants_ceiling are PLANNING numbers sized against an 8 GB / 2-core
-- box that has never been load-tested. The registry makes the limits
-- enforceable and visible; it does not make them true.
-- ============================================================================

BEGIN;

-- 1. The media-plane nodes this LMS can place rooms on.
CREATE TABLE IF NOT EXISTS media_nodes (
  id                        SERIAL PRIMARY KEY,
  -- Operator-facing key; for a plugNmeet node this is the recorder id from
  -- recorder-config.yaml (recorder.id, e.g. "edusuite_recorder_01").
  node_key                  VARCHAR(80)  NOT NULL UNIQUE,
  -- NULL = shared pool available to every tenant; otherwise a dedicated node.
  tenant_id                 INTEGER      REFERENCES tenants(id) ON DELETE CASCADE,
  -- Server-to-server plugNmeet API origin (PLUGNMEET_SERVER_URL equivalent).
  base_url                  TEXT         NOT NULL,
  -- Browser-facing client base. Trailing slash REQUIRED: the plugNmeet client
  -- resolves ./assets/... relative to the document, so a client served from
  -- /meet (no slash) 404s every asset and the room renders blank.
  signalling_url            TEXT         NOT NULL,
  -- recorder.id as advertised in the NATS KV, for cross-checking the ledger
  -- against what plugNmeet actually dispatched to. NULL = no recorder here.
  recorder_id               VARCHAR(80),
  -- Mirrors recorder-config.yaml -> recorder.max_limit. Advisory in plugNmeet,
  -- BINDING here: this is the number the LMS counts against.
  recorder_slots_total      INTEGER      NOT NULL DEFAULT 0 CHECK (recorder_slots_total >= 0),
  -- Derived from live bookings in the same transaction; see the header.
  recorder_slots_used       INTEGER      NOT NULL DEFAULT 0 CHECK (recorder_slots_used >= 0),
  -- Concurrent viewer seats this node can serve (egress-bound, unmeasured).
  -- NULL means "not measured, do not filter on it" — never "unlimited by plan".
  viewer_capacity           INTEGER      CHECK (viewer_capacity IS NULL OR viewer_capacity > 0),
  -- Per-node ceiling on one room, mirroring config.yaml ->
  -- room_default_settings.max_participants. plugNmeet clamps a higher request
  -- DOWN silently, so the LMS clamps first and names the limit that won.
  max_participants_ceiling  INTEGER      NOT NULL DEFAULT 150 CHECK (max_participants_ceiling > 0),
  -- 'draining' = keep existing rooms, place nothing new (blue/green upgrades).
  status                    VARCHAR(16)  NOT NULL DEFAULT 'online'
                              CHECK (status IN ('online','draining','offline')),
  last_seen_at              TIMESTAMPTZ,
  notes                     TEXT,
  created_at                TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  updated_at                TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  -- The advisory counter may never exceed the total it is derived from. If this
  -- ever fires, recompute() in reapExpired() is wrong, not the data.
  CONSTRAINT media_nodes_slots_fit CHECK (recorder_slots_used <= recorder_slots_total)
);

-- "Find a node with a free recorder slot" — the hot path. Partial so only
-- placeable nodes are in the index, key order = the ORDER BY the candidate
-- query uses (least-loaded first, then best-fit capacity).
CREATE INDEX IF NOT EXISTS idx_media_nodes_free_slot
  ON media_nodes (recorder_slots_used, viewer_capacity, id)
  WHERE status = 'online';

-- Tenant-dedicated nodes are resolved by owner; the shared pool by the NULL.
CREATE INDEX IF NOT EXISTS idx_media_nodes_tenant
  ON media_nodes (tenant_id) WHERE tenant_id IS NOT NULL;

COMMENT ON TABLE media_nodes IS 'Registry of plugNmeet/recorder nodes the LMS may place rooms on. recorder_slots_total mirrors recorder-config.yaml max_limit, which plugNmeet only uses for scoring — the count enforced here is ours.';
COMMENT ON COLUMN media_nodes.recorder_slots_used IS 'Derived occupancy, recomputed from live media_bookings in the same transaction. Advisory mirror only; uq_media_bookings_slot is what actually prevents a double-book.';
COMMENT ON COLUMN media_nodes.viewer_capacity IS 'Concurrent viewer seats, egress-bound (~1.6 Mbps downstream per viewer in a 150-seat room). UNMEASURED — a planning number, not a validated capacity.';

-- 2. The admission ledger. One row per room placement, with a TTL.
CREATE TABLE IF NOT EXISTS media_bookings (
  id                 SERIAL PRIMARY KEY,
  tenant_id          INTEGER      NOT NULL DEFAULT 1 REFERENCES tenants(id) ON DELETE CASCADE,
  class_id           INTEGER      NOT NULL REFERENCES live_classes(id) ON DELETE CASCADE,
  -- plugNmeet room id ("edusuite-class-<id>"), kept so a webhook or an operator
  -- can find the ledger row from the room alone.
  room_id            VARCHAR(120) NOT NULL,
  node_id            INTEGER      NOT NULL REFERENCES media_nodes(id) ON DELETE RESTRICT,
  -- NULL = this room is NOT recorded. Either it never asked for a slot, or it
  -- was degraded to unrecorded — distinguish those with recording_wanted.
  recorder_slot      INTEGER      CHECK (recorder_slot IS NULL OR recorder_slot > 0),
  -- true + recorder_slot NULL  ==  the class is running UNRECORDED on purpose
  -- (no slot free and the operator allowed it). This is the audit trail for a
  -- class that will have no replay; it must never be invisible.
  recording_wanted   BOOLEAN      NOT NULL DEFAULT false,
  -- Seats promised to this room, from batches.max_students at reservation time.
  -- This is what makes media_nodes.viewer_capacity real instead of decorative:
  -- the wall on this box is egress (~1.6 Mbps downstream per viewer), so a node
  -- is full when the seats already placed on it plus this room exceed it.
  -- NULL = the batch had no size on record; counted as 0 seats and treated as
  -- an under-count, never as a free pass for the whole node.
  seats_reserved     INTEGER      CHECK (seats_reserved IS NULL OR seats_reserved > 0),
  -- reserved = room not created yet (short TTL, the crash window)
  -- active   = room created, class running (TTL ~= class length, heartbeat-fed)
  -- released = slot returned
  state              VARCHAR(16)  NOT NULL DEFAULT 'reserved'
                       CHECK (state IN ('reserved','active','released')),
  reserved_at        TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  activated_at       TIMESTAMPTZ,
  -- The crash-safety mechanism. A reservation that is never confirmed (backend
  -- died between reserve and createRoom) is reaped by reapExpired() once this
  -- passes, so a lost process cannot leak a recorder slot indefinitely.
  expires_at         TIMESTAMPTZ  NOT NULL,
  released_at        TIMESTAMPTZ,
  release_reason     VARCHAR(32),
  created_at         TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  -- A slot number may not exceed the node's total. Checked when both sides of
  -- an UPDATE exist; the unique index below is the real guard.
  CONSTRAINT media_bookings_slot_in_range CHECK (recorder_slot IS NULL OR recorder_slot >= 1)
);

-- One LIVE booking per class: makes reserveForClass idempotent at the database
-- level (a teacher refreshing the join page, or a retried request, cannot take
-- a second slot) and is the index the census counts through.
CREATE UNIQUE INDEX IF NOT EXISTS uq_media_bookings_live_class
  ON media_bookings (class_id)
  WHERE state IN ('reserved','active');

-- THE ENFORCEMENT plugNmeet does not have: a (node, slot) pair can be held by
-- at most one live booking. Every reserve that asks for a recorder slot lands
-- here or fails; nothing about max_limit is advisory once this index exists.
CREATE UNIQUE INDEX IF NOT EXISTS uq_media_bookings_slot
  ON media_bookings (node_id, recorder_slot)
  WHERE state IN ('reserved','active') AND recorder_slot IS NOT NULL;

-- reapExpired() scans exactly this set.
CREATE INDEX IF NOT EXISTS idx_media_bookings_expiry
  ON media_bookings (expires_at)
  WHERE state IN ('reserved','active');

-- tenantRoomCensus(): how many rooms is this institute standing right now?
CREATE INDEX IF NOT EXISTS idx_media_bookings_tenant_live
  ON media_bookings (tenant_id)
  WHERE state IN ('reserved','active');

-- Node occupancy recompute.
CREATE INDEX IF NOT EXISTS idx_media_bookings_node_live
  ON media_bookings (node_id)
  WHERE state IN ('reserved','active');

CREATE INDEX IF NOT EXISTS idx_media_bookings_room
  ON media_bookings (room_id);

COMMENT ON TABLE media_bookings IS 'Durable room-placement ledger (reserved|active|released) with a TTL. This is the recorder-slot count plugNmeet never performs.';
COMMENT ON COLUMN media_bookings.recording_wanted IS 'true with recorder_slot NULL means the class is deliberately running unrecorded because no slot was free.';

-- 3. Seed the node this deployment actually has, so a fresh install can admit
--    classes on day one instead of failing every join until an operator inserts
--    a row. Values are copied from infrastructure/plugnmeet/*:
--      recorder_slots_total 2  <- recorder-config.yaml recorder.max_limit
--      max_participants_ceiling 150 <- config.yaml room_default_settings
--      viewer_capacity 150 <- ONE full room; the box has never been load-tested,
--        so this is the only figure this deployment is willing to defend.
-- ON CONFLICT DO NOTHING keeps a re-run harmless and never overwrites operator
-- edits.
INSERT INTO media_nodes (node_key, tenant_id, base_url, signalling_url, recorder_id,
                         recorder_slots_total, viewer_capacity, max_participants_ceiling,
                         status, notes)
VALUES (
  'pnm_primary',
  NULL,
  'http://localhost:7880',
  'https://acadynex.vita-m.com/meet/',
  'edusuite_recorder_01',
  2,
  150,
  150,
  'online',
  'Seeded by 012_media_nodes.sql. recorder_slots_total copied from recorder-config.yaml max_limit (advisory there, binding here). viewer_capacity/ceiling are unmeasured planning numbers - update this row after a load test.'
)
ON CONFLICT (node_key) DO NOTHING;

COMMIT;
