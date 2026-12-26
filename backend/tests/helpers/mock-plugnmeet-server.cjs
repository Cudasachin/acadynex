/**
 * mock-plugnmeet-server.cjs — a plugNmeet API server for tests.
 *
 * WHY THIS EXISTS
 * ---------------------------------------------------------------------------
 * The plugNmeet server is a Go binary published for Linux only, and this
 * environment has no Docker and no Go toolchain, so the real server cannot be
 * started here. But the integration we most need to verify — the LMS adapter's
 * wire contract with plugNmeet — is fully expressible, because the contract is
 * defined by TWO things that ARE present:
 *
 *   1. `plugnmeet-sdk-js` — the exact HTTP paths, the header format and the
 *      request/response encoding the LMS uses.
 *   2. `plugnmeet-protocol-js` — the protobuf message definitions, including
 *      the FIELD NAMES. These are the ones that bite: the SDK parses the
 *      response with `fromJsonString(FetchRecordingsResSchema, ...)`, which
 *      yields camelCase local names (`recordingsList`, `recordId`, `filePath`).
 *      An adapter that reads `recordings_list` gets `undefined` and silently
 *      disables the entire recording-repair pipeline. That is exactly the bug
 *      this server exists to catch.
 *
 * So this server implements the same paths, the same HMAC header contract and
 * the same protobuf-JSON response encoding as the real server, using the REAL
 * protocol schemas to build the responses. The SDK used against it is the real
 * one, so a mismatch anywhere in the chain fails the test.
 *
 * It also VERIFIES the request signature, so a test that passes proves the
 * adapter signs its requests with the configured key/secret.
 *
 * The responses are produced with `toJsonString(schema, message)` from the
 * protocol package, so the wire bytes are exactly what plugNmeet would send.
 */

'use strict';

const http = require('http');
const crypto = require('crypto');
const {
  create,
  toJsonString,
} = require('@bufbuild/protobuf');
const proto = require('plugnmeet-protocol-js');

/** The paths the SDK uses, mapped to the handler that answers them. */
class MockPlugNmeet {
  /**
   * @param {object} [opts]
   * @param {string} [opts.apiKey]
   * @param {string} [opts.apiSecret]
   */
  constructor(opts = {}) {
    this.apiKey = opts.apiKey || 'ACADYNEX_PLUGNMEET_KEY';
    this.apiSecret = opts.apiSecret || 'acadynex_test_private_secret_32_chars_ok';

    /** @type {Array<{path:string, body:string, headers:object}>} */
    this.requests = [];
    /** The recordings the fake server will report. */
    this.recordings = [];
    /** Rooms the fake server knows about. */
    this.rooms = new Map();
    /** The join token the server will mint. */
    this.joinToken = 'test-join-token';
    /** When set, every request is answered with this HTTP status. */
    this.failWith = null;

    this.server = http.createServer((req, res) => this._handle(req, res));
  }

  async listen(port = 0) {
    await new Promise((resolve) => this.server.listen(port, '127.0.0.1', resolve));
    const { port: actual } = this.server.address();
    this.port = actual;
    this.baseUrl = `http://127.0.0.1:${actual}`;
    // The SDK appends '/auth' to the server URL.
    this.apiBaseUrl = `${this.baseUrl}/auth`;
    return this.baseUrl;
  }

  async close() {
    await new Promise((resolve) => this.server.close(resolve));
  }

  /** Add a recording the fake server will report from /recording/fetch. */
  addRecording(rec) {
    this.recordings.push({
      recordId: rec.recordId || `rec-${this.recordings.length + 1}`,
      roomId: rec.roomId || 'acadynex-class-1',
      roomSid: rec.roomSid || 'RM_abc',
      filePath: rec.filePath || '/recordings/node_01/acadynex-class-1/rec.mp4',
      fileSize: rec.fileSize ?? 524288000.5,
      // `creation_time` is int64 [jstype = JS_STRING]: a Unix timestamp as a
      // NUMERIC STRING. The protocol schema rejects an ISO date here, which is
      // exactly the sort of thing the mock is here to catch.
      creationTime: rec.creationTime !== undefined
        ? String(rec.creationTime)
        : String(Math.floor(Date.parse('2026-10-20T10:00:00Z') / 1000)),
      ...rec,
    });
    return this.recordings[this.recordings.length - 1];
  }

  _handle(req, res) {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const body = Buffer.concat(chunks).toString('utf8');
      this.requests.push({ path: req.url, body, headers: req.headers });

      if (this.failWith) {
        res.writeHead(this.failWith, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'mock failure' }));
        return;
      }

      // The SDK sends `API-KEY` and `HASH-SIGNATURE` (HMAC-SHA256 of the body).
      // Verifying it here proves the adapter signs correctly.
      const key = req.headers['api-key'];
      const sig = req.headers['hash-signature'];
      const expected = crypto.createHmac('sha256', this.apiSecret).update(body).digest('hex');
      if (key !== this.apiKey || sig !== expected) {
        res.writeHead(401, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'invalid signature' }));
        return;
      }

      const path = req.url.split('?')[0];
      const out = this._respond(path, body);
      if (out === null) {
        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: `no mock for ${path}` }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(out);
    });
  }

  _respond(path, body) {
    switch (path) {
      case '/auth/room/create': {
        const msg = create(proto.CreateRoomReqSchema, JSON.parse(body || '{}'));
        const roomId = msg.roomId || 'acadynex-class-1';
        this.rooms.set(roomId, { roomId, active: true, createdAt: Date.now() });
        return toJsonString(
          proto.CreateRoomResSchema,
          create(proto.CreateRoomResSchema, {
            status: true,
            msg: 'room created',
            roomSid: `RM_${roomId}`,
          })
        );
      }

      case '/auth/room/endRoom': {
        const msg = create(proto.RoomEndReqSchema, JSON.parse(body || '{}'));
        const room = this.rooms.get(msg.roomId);
        if (room) room.active = false;
        return toJsonString(
          proto.RoomEndResSchema,
          create(proto.RoomEndResSchema, { status: true, msg: 'ended' })
        );
      }

      case '/auth/room/isRoomActive': {
        const msg = create(proto.IsRoomActiveReqSchema, JSON.parse(body || '{}'));
        const room = this.rooms.get(msg.roomId);
        return toJsonString(
          proto.IsRoomActiveResSchema,
          create(proto.IsRoomActiveResSchema, {
            status: true,
            msg: 'ok',
            // The real server returns `isActive` — NOT `status` — for the room
            // state. The adapter reads `res.isActive`.
            isActive: Boolean(room && room.active),
          })
        );
      }

      case '/auth/room/getJoinToken': {
        const msg = create(proto.GenerateTokenReqSchema, JSON.parse(body || '{}'));
        return toJsonString(
          proto.GenerateTokenResSchema,
          create(proto.GenerateTokenResSchema, {
            status: true,
            msg: 'token',
            token: this.joinToken,
          })
        );
      }

      case '/auth/recording/fetch': {
        const msg = create(proto.FetchRecordingsReqSchema, JSON.parse(body || '{}'));
        const wanted = new Set(msg.roomIds || []);
        const list = this.recordings
          .filter((r) => wanted.size === 0 || wanted.has(r.roomId))
          .map((r) => create(proto.RecordingInfoSchema, r));
        return toJsonString(
          proto.FetchRecordingsResSchema,
          create(proto.FetchRecordingsResSchema, {
            status: true,
            msg: 'ok',
            result: create(proto.FetchRecordingsResultSchema, {
              totalRecordings: String(list.length),
              from: 0,
              limit: list.length,
              orderBy: 'desc',
              recordingsList: list,
            }),
          })
        );
      }

      case '/auth/recording/getDownloadToken': {
        return toJsonString(
          proto.GetDownloadTokenResSchema,
          create(proto.GetDownloadTokenResSchema, {
            status: true,
            msg: 'ok',
            token: 'test-download-token',
          })
        );
      }

      default:
        return null;
    }
  }
}

module.exports = { MockPlugNmeet };
