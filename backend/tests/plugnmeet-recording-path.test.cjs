/**
 * plugnmeet-recording-path.test.cjs
 *
 * plugNmeet's recorder writes into a shared bind mount
 * (backend/class-recordings -> /recordings) and reports CONTAINER-ABSOLUTE
 * paths in `recording_info.file_path`, e.g. "/recordings/node_01/1699_abc.mp4".
 *
 * Storing that verbatim previously broke three things:
 *   1. stream_url became /class-recordings/%2Frecordings%2F... -> HTTP 400,
 *      so no recording was ever playable in the LMS;
 *   2. disk cleanup could never unlink the file, leaking MP4s forever;
 *   3. every download 404'd.
 *
 * These checks lock in the normalisation that fixes all three.
 *
 * Run: node tests/plugnmeet-recording-path.test.cjs
 */

'use strict';

// webhookController pulls in the DB pool at module load, which is irrelevant to
// this pure function and would try to connect. Stub it before requiring.
const Module = require('module');
const originalLoad = Module._load;
Module._load = function (request, parent, isMain) {
  if (request === '../config/database') {
    return { query: async () => ({ rows: [] }) };
  }
  return originalLoad.apply(this, arguments);
};

const { normalizeRecordingPath } = require('../src/controllers/webhookController');

let passed = 0;
let failed = 0;

function check(label, actual, expected) {
  const ok = JSON.stringify(actual) === JSON.stringify(expected);
  if (ok) {
    passed++;
    console.log(`  ✅ ${label}`);
  } else {
    failed++;
    console.error(`  ❌ ${label}`);
    console.error(`       expected: ${JSON.stringify(expected)}`);
    console.error(`       actual:   ${JSON.stringify(actual)}`);
  }
}

console.log('\nPLUGNMEET RECORDING PATH NORMALISATION\n');

// The exact shape plugNmeet reports (container mount + recorder sub_path)
check('strips /recordings/<sub_path>/ container prefix', normalizeRecordingPath('/recordings/node_01/1699_abc.mp4'), {
  relPath: 'node_01/1699_abc.mp4',
  basename: '1699_abc.mp4',
});

check('handles a path with no sub_path', normalizeRecordingPath('/recordings/1699_abc.mp4'), {
  relPath: '1699_abc.mp4',
  basename: '1699_abc.mp4',
});

check('handles a bare basename', normalizeRecordingPath('1699_abc.mp4'), {
  relPath: '1699_abc.mp4',
  basename: '1699_abc.mp4',
});

check('handles a leading ./', normalizeRecordingPath('./recordings/node_01/a.mp4'), {
  relPath: 'node_01/a.mp4',
  basename: 'a.mp4',
});

check('collapses duplicate slashes', normalizeRecordingPath('/recordings//node_01//a.mp4'), {
  relPath: 'node_01/a.mp4',
  basename: 'a.mp4',
});

check('normalises Windows separators', normalizeRecordingPath('recordings\\node_01\\a.mp4'), {
  relPath: 'node_01/a.mp4',
  basename: 'a.mp4',
});

check('strips traversal segments', normalizeRecordingPath('/recordings/../../etc/passwd'), {
  relPath: 'etc/passwd',
  basename: 'passwd',
});

check('null stays null', normalizeRecordingPath(null), { relPath: null, basename: null });
check('undefined stays null', normalizeRecordingPath(undefined), { relPath: null, basename: null });
check('empty string stays null', normalizeRecordingPath(''), { relPath: null, basename: null });
check('non-string stays null', normalizeRecordingPath(42), { relPath: null, basename: null });
check('bare mount point yields null', normalizeRecordingPath('/recordings/'), { relPath: null, basename: null });
check('dot-only yields null', normalizeRecordingPath('.'), { relPath: null, basename: null });

// The static route in server.js does:
//     path.join(__dirname, '../class-recordings', req.params[0])
// and then falls back to '../class-recordings/node_01/<filename>'.
// So the URL path must be RELATIVE to class-recordings. The old behaviour kept
// the container mount segment, producing "recordings/node_01/…" which resolves
// to class-recordings/recordings/node_01/… — a path that never exists, i.e. a
// 404 for every recording even though the file is on disk.
const path = require('path');
const RECORDINGS_DIR = '/srv/class-recordings';

function urlPathFor(relPath) {
  return relPath.split('/').filter(Boolean).map(encodeURIComponent).join('/');
}

const normalised = normalizeRecordingPath('/recordings/node_01/1699_abc.mp4');
const built = urlPathFor(normalised.relPath);

// Both sides are resolved with path.resolve, never path.join.
//
// RECORDINGS_DIR is a POSIX-style absolute path ('/srv/...'), which is what the
// deployment uses, but the suite also runs on Windows. There, path.resolve
// anchors a leading-slash path to the CURRENT DRIVE ('C:\\srv\\...') while
// path.join keeps it root-relative ('\\srv\\...') — the two describe the same
// location but are different strings, so a path.join/resolve mix compared the
// answers as unequal on Windows and passed on Linux. Resolving both sides puts
// them in the same coordinate system on every platform, and keeps the
// assertion strict (a wrong drive still fails).
const expectedFile = path.resolve(RECORDINGS_DIR, 'node_01/1699_abc.mp4');

check('normalised path is relative to the recordings dir',
  path.resolve(RECORDINGS_DIR, built), expectedFile);

const legacyPath = '/recordings/node_01/1699_abc.mp4';
const legacyResolved = path.resolve(RECORDINGS_DIR, urlPathFor(legacyPath));
check('legacy path resolved OUTSIDE the expected location (the original bug)',
  legacyResolved !== expectedFile, true);
check('legacy path duplicated the mount segment (the original bug)',
  path.relative(RECORDINGS_DIR, legacyResolved).split(path.sep)[0], 'recordings');

console.log(`\n${failed === 0 ? '✅' : '❌'} ${passed} passed, ${failed} failed\n`);
process.exit(failed === 0 ? 0 : 1);
