const multer = require('multer');
const path = require('path');
const fs = require('fs');
const pool = require('../config/database');
const { generateStoredName, recordRequestUploads } = require('../utils/upload');

// Tenant daily upload bytes (plan §15.2: 2 GB/day per tenant). Enforced in
// withRegistry below, after multer writes and before the registry row lands:
// over-quota files are unlinked and the request answers 429. A registry outage
// never fails an upload — the check fails open with a loud log.
const TENANT_DAILY_BYTES_DEFAULT = 2 * 1024 * 1024 * 1024;

async function tenantDailyBytes(tenantId) {
  const r = await pool.query(
    `SELECT COALESCE(SUM(bytes),0)::bigint AS total FROM file_registry
      WHERE tenant_id = $1 AND created_at > NOW() - INTERVAL '24 hours' AND bytes IS NOT NULL`,
    [tenantId]
  );
  return Number(r.rows[0].total);
}

// Ensure uploads directory exists and is writable on startup — crash if it's read-only
const uploadDir = path.resolve(__dirname, '../../uploads');
const testFile = path.join(uploadDir, '.write-test');
try {
  if (!fs.existsSync(uploadDir)) {
    fs.mkdirSync(uploadDir, { recursive: true });
  }
  // Try write test
  fs.writeFileSync(testFile, 'test');
  fs.unlinkSync(testFile);
} catch (err) {
  console.error('');
  console.error('╔══════════════════════════════════════════════════════════════╗');
  console.error('║  🚨 CRITICAL: Uploads directory is not writable!            ║');
  console.error('║  Server cannot start without writable uploads folder.        ║');
  console.error(`║  Error: ${err.message.padEnd(52)} ║`);
  console.error('╚══════════════════════════════════════════════════════════════╝');
  console.error('');
  process.exit(1);
}

// Helper: verify a written file's magic bytes against its claimed extension.
//
// Two layers. Layer 1 rejects executable headers whatever the extension claims.
// Layer 2 requires the header to MATCH the extension for types with a known
// signature, so a renamed .exe (or polyglot) cannot ride in as a .png. Types
// without a reliable signature (txt, csv, code) skip layer 2 — text sniffing
// false-positives on legitimate work, and the serve path forces anything
// scriptable to download with a sandbox CSP regardless.
function bufferStartsWith(buffer, ascii, offset = 0) {
  for (let i = 0; i < ascii.length; i++) {
    if (buffer[offset + i] !== ascii.charCodeAt(i)) return false;
  }
  return true;
}

function bufferEqualsAt(buffer, bytes, offset = 0) {
  if (buffer.length < offset + bytes.length) return false;
  for (let i = 0; i < bytes.length; i++) {
    if (buffer[offset + i] !== bytes[i]) return false;
  }
  return true;
}

function isExecutableHeader(buffer) {
  if (buffer.length < 4) return false;
  // MZ (Windows EXE/DLL)
  if (buffer[0] === 0x4d && buffer[1] === 0x5a) return true;
  // ELF (Linux executable)
  if (bufferEqualsAt(buffer, [0x7f, 0x45, 0x4c, 0x46])) return true;
  // Java class
  if (bufferEqualsAt(buffer, [0xca, 0xfe, 0xba, 0xbe])) return true;
  // Mach-O (all four magic variants, both endiannesses)
  if (bufferEqualsAt(buffer, [0xce, 0xfa, 0xed, 0xfe])
    || bufferEqualsAt(buffer, [0xcf, 0xfa, 0xed, 0xfe])
    || bufferEqualsAt(buffer, [0xfe, 0xed, 0xfa, 0xce])
    || bufferEqualsAt(buffer, [0xfe, 0xed, 0xfa, 0xcf])) return true;
  return false;
}

function matchesClaimedType(buffer, ext) {
  switch (ext) {
    case 'png':
      return bufferEqualsAt(buffer, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    case 'jpg':
    case 'jpeg':
      return buffer.length >= 3 && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff;
    case 'gif':
      return bufferStartsWith(buffer, 'GIF87a') || bufferStartsWith(buffer, 'GIF89a');
    case 'bmp':
      return bufferStartsWith(buffer, 'BM');
    case 'webp':
      return bufferStartsWith(buffer, 'RIFF') && bufferStartsWith(buffer, 'WEBP', 8);
    case 'pdf':
      return bufferStartsWith(buffer, '%PDF');
    case 'zip':
    case 'h5p':
    case 'docx':
    case 'xlsx':
    case 'pptx':
      // Local file header, empty archive, or spanned archive.
      return bufferStartsWith(buffer, 'PK')
        && (bufferEqualsAt(buffer, [0x03, 0x04], 2) || bufferEqualsAt(buffer, [0x05, 0x06], 2) || bufferEqualsAt(buffer, [0x07, 0x08], 2));
    case 'doc':
    case 'xls':
    case 'ppt':
      return bufferEqualsAt(buffer, [0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]);
    case 'mp4':
    case 'mov':
    case 'm4a':
      return bufferStartsWith(buffer, 'ftyp', 4);
    case 'webm':
    case 'mkv':
      return bufferEqualsAt(buffer, [0x1a, 0x45, 0xdf, 0xa3]);
    case 'mp3':
      return bufferStartsWith(buffer, 'ID3') || (buffer.length >= 2 && buffer[0] === 0xff && (buffer[1] & 0xe0) === 0xe0);
    case 'wav':
      return bufferStartsWith(buffer, 'RIFF') && bufferStartsWith(buffer, 'WAVE', 8);
    case 'ogg':
      return bufferStartsWith(buffer, 'OggS');
    case 'avi':
      return bufferStartsWith(buffer, 'RIFF') && bufferStartsWith(buffer, 'AVI ', 8);
    default:
      return null; // no verifiable signature for this type — skip layer 2
  }
}

// SVG is XML the browser executes: <script>, event handlers and foreignObject
// survive inside an "image". Static diagrams pass; anything scriptable does
// not. HTML submissions are NOT scanned here — student coursework legitimately
// contains scripts, and the serve path already forces html to download inside
// a sandboxed null-CSP context.
const SVG_SCRIPT_PATTERNS = ['<script', 'javascript:', '<foreignobject', '<handler', 'onload=', 'onerror='];

function svgContainsScript(filePath) {
  let fd;
  try {
    fd = fs.openSync(filePath, 'r');
    const stat = fs.fstatSync(fd);
    const size = Math.min(Number(stat.size) || 0, 65536);
    if (size === 0) return false;
    const buffer = Buffer.alloc(size);
    fs.readSync(fd, buffer, 0, size, 0);
    const head = buffer.toString('utf8').toLowerCase();
    return SVG_SCRIPT_PATTERNS.some((pattern) => head.includes(pattern));
  } catch (err) {
    console.error('[UPLOAD-SECURITY] SVG scan failed:', err.message);
    return true; // unscannable SVG is rejected, not trusted
  } finally {
    if (fd !== undefined) { try { fs.closeSync(fd); } catch (_) { /* ignore */ } }
  }
}

function validateUploadedFile(filePath, claimedExt = '') {
  let fd;
  try {
    if (!fs.existsSync(filePath)) return true;
    fd = fs.openSync(filePath, 'r');
    const buffer = Buffer.alloc(512);
    const bytesRead = fs.readSync(fd, buffer, 0, 512, 0);
    const header = buffer.subarray(0, bytesRead);

    if (isExecutableHeader(header)) return false;

    const ext = String(claimedExt || '').toLowerCase();
    if (ext === 'svg' && svgContainsScript(filePath)) return false;

    const match = ext ? matchesClaimedType(header, ext) : null;
    if (match === false) return false;

    return true;
  } catch (err) {
    console.error('[UPLOAD-SECURITY] Magic bytes validation failed:', err.message);
    // Fail closed when bytes exist but cannot be read; a file that is already
    // gone has nothing to protect and the route will 404 on it.
    try {
      return !fs.existsSync(filePath);
    } catch (_) {
      return false;
    }
  } finally {
    if (fd !== undefined) { try { fs.closeSync(fd); } catch (_) { /* ignore */ } }
  }
}

// Configure storage
const storage = multer.diskStorage({
  destination: function (req, file, cb) {
    cb(null, uploadDir);
  },
  filename: function (req, file, cb) {
    // Math.random() filenames were predictable enough to enumerate, which
    // mattered while /uploads was unauthenticated and still matters for defence
    // in depth. Extension is sanitised so a name like ".pdf.exe" can't slip by.
    //
    // The generator now lives in utils/upload.js so the name written to disk and
    // the `stored_name` written to file_registry (migration 017) are produced by
    // exactly one function, and so the read path can validate a name against the
    // same pattern it was created with.
    cb(null, generateStoredName(file.originalname));
  }
});

// File filter for media/document uploads (study materials, H5P, etc.)
const MEDIA_DOC_EXTS = new Set([
  'jpeg','jpg','png','gif','webp','bmp','svg','pdf','doc','docx','txt','zip',
  'mp3','mp4','avi','webm','mkv','mov','m4a','wav','ogg','xls','xlsx','ppt','pptx','rtf','csv','json',
]);

// Students submit code and notes, so the assignment path accepts more types —
// but never binaries, and anything scriptable is forced to download by the
// /uploads handler rather than rendered on our origin.
const ASSIGNMENT_EXTS = new Set([
  ...MEDIA_DOC_EXTS,
  'py','java','c','cpp','cs','js','ts','html','htm','css','md','rtf','7z','rar','ipynb','sql','xml','yaml','yml','log',
]);

const BLOCKED_EXTS = new Set([
  'exe','dll','so','dylib','bin','sh','bat','cmd','msi','apk','jar','com','scr','ps1','vbs','jsm','deb','rpm',
]);

function buildFilter(allowedExts) {
  return (req, file, cb) => {
    const ext = path.extname(file.originalname).toLowerCase().replace(/^\./, '');

    if (BLOCKED_EXTS.has(ext)) {
      return cb(new Error('Executable files are not allowed.'));
    }
    if (!allowedExts.has(ext)) {
      return cb(new Error(`File type .${ext} is not allowed.`));
    }
    // Extension is necessary but not sufficient: the declared MIME must at
    // least be plausible for what the extension claims to be.
    const mime = String(file.mimetype || '').toLowerCase();
    const plausible =
      mime.startsWith('image/') || mime.startsWith('audio/') || mime.startsWith('video/') ||
      mime === 'application/pdf' || mime.startsWith('text/') || mime === 'application/json' ||
      mime.startsWith('application/zip') || mime.includes('officedocument') ||
      mime === 'application/msword' || mime === 'application/x-zip-compressed' ||
      mime === 'application/octet-stream' || mime === 'application/x-tar' ||
      mime.includes('csv') || mime.includes('excel') || mime.includes('powerpoint');

    if (!plausible) {
      return cb(new Error('Invalid file type. Only documents, media and data files are allowed.'));
    }
    cb(null, true);
  };
}

const fileFilter = buildFilter(MEDIA_DOC_EXTS);
const assignmentFilter = buildFilter(ASSIGNMENT_EXTS);

// ---------------------------------------------------------------------------
// Ownership registry — migration 017 / utils/upload.js
// ---------------------------------------------------------------------------
// multer has never recorded WHO put a file on disk, so the read side had nothing
// to enforce tenancy against: `/uploads/:filename` could only ask "is this
// account logged in and active?". These wrappers run as soon as multer has
// finished writing, while req.user is still the authenticated principal that
// caused the write, and record (stored_name -> tenant_id, uploaded_by, kind,
// bytes) for every saved file.
//
// Deliberate properties:
//   * Best effort. A registry outage never fails an upload: the bytes are
//     already on disk and the domain row is about to reference them, so failing
//     the request would destroy the user's 50 MB submission to protect metadata.
//     It logs loudly instead, because a silent gap is an unauditable file later.
//   * Magic bytes are re-checked before registering, so a file `upload.scan` is
//     about to unlink never leaves a registry row pointing at deleted bytes.
//   * `kind` comes from which instance accepted the file. A route can refine it
//     by setting `req.uploadKind` ('study_material', 'h5p', 'language_icon')
//     before multer runs, which is what makes the registry useful for policy
//     rather than only for byte accounting.
const MULTER_METHODS = ['single', 'array', 'fields', 'none', 'any'];

function collectFiles(req) {
  const files = [];
  if (req.file) files.push(req.file);
  if (Array.isArray(req.files)) files.push(...req.files);
  else if (req.files && typeof req.files === 'object') {
    for (const value of Object.values(req.files)) {
      if (Array.isArray(value)) files.push(...value);
      else if (value) files.push(value);
    }
  }
  return files.filter(Boolean);
}

async function registerSavedFiles(req, kind) {
  const files = collectFiles(req);
  if (files.length === 0) return;
  // Skip anything the executable-header scan is about to delete, caching the
  // validation verdict on the file object so upload.scan doesn't re-read disk.
  const registrable = files.filter((file) => {
    if (!file.path) return true;
    const ext = path.extname(file.originalname || '').toLowerCase().replace(/^\./, '');
    const ok = validateUploadedFile(file.path, ext);
    file._scanVerified = ok;
    return ok;
  });
  if (registrable.length === 0) return;
  await recordRequestUploads(req, kind, registrable);
}

function withRegistry(instance, kind) {
  for (const method of MULTER_METHODS) {
    const original = instance[method].bind(instance);
    instance[method] = function wrappedMulterMethod(...args) {
      const middleware = original(...args);
      return function multerWithRegistry(req, res, next) {
        middleware(req, res, (err) => {
          if (err) return next(err);
          // Quota runs before registration so an over-cap upload leaves
          // neither bytes on disk nor a registry row behind it.
          enforceUploadQuota(req, res, () => {
            // Awaited: the controller that runs next writes the domain row that
            // references this file, so the ownership row must exist before that
            // reference can be read by anybody.
            registerSavedFiles(req, req.uploadKind || kind)
              .catch((error) => console.error('[FILE_REGISTRY] registration errored:', error.message))
              .finally(() => next());
          });
        });
      };
    };
  }
  return instance;
}

function enforceUploadQuota(req, res, next) {
  // Anonymous contexts have no tenant to charge; the global per-account upload
  // limiter already counted the request.
  const tenantId = Number(req.user && req.user.tenant_id);
  if (!Number.isFinite(tenantId) || tenantId <= 0) return next();
  const cap = Number(process.env.UPLOAD_TENANT_DAILY_BYTES) || TENANT_DAILY_BYTES_DEFAULT;
  tenantDailyBytes(tenantId).then((total) => {
    if (total < cap) return next();
    for (const file of collectFiles(req)) {
      try { if (file && file.path) fs.unlinkSync(file.path); } catch (_) { /* best effort */ }
    }
    console.warn(`[UPLOAD-QUOTA] tenant ${tenantId} over daily bytes cap (${total} >= ${cap})`);
    res.set('Retry-After', '3600');
    return res.status(429).json({
      error: 'Daily upload quota reached for your institute. Please try again tomorrow.',
      code: 'RATE_LIMITED',
      retryAfterSec: 3600,
    });
  }).catch((error) => {
    console.warn(`[UPLOAD-QUOTA] check skipped (non-fatal): ${error.message}`);
    next();
  });
}

// Standard upload — used for study materials, H5P, etc.
const upload = withRegistry(multer({
  storage: storage,
  limits: {
    fileSize: 2 * 1024 * 1024 * 1024, // 2GB max — Jibri recordings can be large
    files: 10, // per-request file count, so one request cannot carry an unbounded batch
  },
  fileFilter: fileFilter,
}), 'standard');

// Assignment upload — accepts code and notes (students submit code, text, PDFs).
// Previously this had NO fileFilter at all, so any extension could be stored.
// kind 'assignment' is what makes /api/files/sign enforce "uploader, their
// teacher or an admin only" instead of "anyone in the institute".
upload.assignment = withRegistry(multer({
  storage: storage,
  limits: {
    fileSize: 50 * 1024 * 1024, // 50MB max for assignment submissions
    files: 10,
  },
  fileFilter: assignmentFilter,
}), 'assignment');

// Chat upload — 50MB max for chat messages
upload.chat = withRegistry(multer({
  storage: storage,
  limits: {
    fileSize: 50 * 1024 * 1024, // 50MB max for chat images/files
    files: 10,
  },
  fileFilter: fileFilter,
}), 'chat');

// Spreadsheet upload — for the bulk student importer.
//
// A separate instance because the shared `upload` allows 2 GB (recordings),
// which is a denial-of-service surface for a form that only ever accepts a
// roster. A student roster is a few hundred rows; 5 MB is generous.
//
// DELIBERATELY NOT WRAPPED IN withRegistry. The registry exists to record
// ownership of files that are STORED and later served; a spreadsheet is an
// INPUT that the parser reads once and the route then deletes. Registering it
// would leave a file_registry row pointing at a file that no longer exists —
// an orphan in the one table whose whole job is to be trustworthy.
const SPREADSHEET_EXTS = new Set(['csv', 'xlsx']);

upload.spreadsheet = multer({
  storage: storage,
  limits: {
    fileSize: 5 * 1024 * 1024, // 5MB max for a student roster
    files: 1,
  },
  fileFilter: buildFilter(SPREADSHEET_EXTS),
});

// H5P package upload — for teacher-imported `.h5p` content bundles.
//
// DELIBERATELY NOT WRAPPED IN withRegistry, for the same reason as the
// spreadsheet above: the package is an INPUT the importer reads once (into
// the H5P library/content stores) and the route then deletes. 50 MB matches
// the H5P runtime's own maxFileSize so the two limits cannot disagree about
// what fits.
const H5P_EXTS = new Set(['h5p']);

upload.h5p = multer({
  storage: storage,
  limits: {
    fileSize: 50 * 1024 * 1024,
    files: 1,
  },
  fileFilter: buildFilter(H5P_EXTS),
});

// Middleware to scan uploaded files for executable binary headers
upload.scan = (req, res, next) => {
  const filesToScan = [];
  if (req.file) filesToScan.push(req.file);
  if (Array.isArray(req.files)) filesToScan.push(...req.files);
  else if (req.files && typeof req.files === 'object') {
    Object.values(req.files).forEach(f => {
      if (Array.isArray(f)) filesToScan.push(...f);
      else if (f) filesToScan.push(f);
    });
  }

  for (const f of filesToScan) {
    if (f && f.path) {
      let isValid = f._scanVerified;
      if (isValid === undefined) {
        const ext = path.extname(f.originalname || '').toLowerCase().replace(/^\./, '');
        isValid = validateUploadedFile(f.path, ext);
      }
      if (!isValid) {
        console.warn(`[SECURITY-ALERT] Blocked upload with executable or mismatched content: ${f.path}`);
        for (const all of filesToScan) {
          if (all && all.path) {
            fs.promises.unlink(all.path).catch(() => {});
          }
        }
        return res.status(400).json({ error: 'Security alert: file content does not match its type, or executables are not allowed.' });
      }
    }
  }
  next();
};

module.exports = upload;
