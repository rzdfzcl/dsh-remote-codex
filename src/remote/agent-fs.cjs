#!/usr/bin/env node
'use strict';

/*
 * Remote file-operation helper for the DSH remote Codex workspace bridge.
 *
 * The local DSH plugin installs this single CommonJS file on a remote machine
 * (through OpenSSH) and runs it with the remote `node` as an ordinary process:
 *
 *   echo <base64(utf8 json request)> | node agent-fs.cjs
 *
 * It reads exactly one request from stdin and writes exactly one JSON object to
 * stdout: `{"ok":true,"result":...}` or `{"ok":false,"error":{"code":"FS_*","message":"..."}}`.
 * Both outcomes exit 0; only an uncaught crash is fatal. The script depends on
 * Node built-in modules only, so it can be copied verbatim to any Node 24 host
 * (POSIX or Windows) without an install step.
 *
 * The file-operation rules mirror DSH's `@deepseek-ai/dsh-util-file-operations`
 * (npm license: MIT) and the hunk application mirrors `@deepseek-ai/dsh-fs-patch`
 * (npm license: MIT), which in turn adapts OpenAI Codex rust-v0.158.0
 * `seek_sequence.rs` / `file_update.rs` (Apache-2.0 portions) for `applyHunks`.
 * Reference sources read from the installed DSH app.asar:
 *   /dsh/node_modules/@deepseek-ai/dsh-util-file-operations/src/index.ts
 *   /dsh/node_modules/@deepseek-ai/dsh-fs-patch/src/apply.ts
 *   /dsh/node_modules/@deepseek-ai/dsh-fs/src/types.ts
 * Ported portions keep the original diagnostics (`FS_*` codes and message
 * shapes) so the local bridge can project them unchanged.
 */

const fsp = require('node:fs/promises');
const fs = require('node:fs');
const P = require('node:path');
const zlib = require('node:zlib');
const crypto = require('node:crypto');
const { spawn } = require('node:child_process');

const HOST_WIN = process.platform === 'win32';

/** Exclusive byte bound on diff bases when the request omits `basisMaxBytes`. */
const DEFAULT_BASIS_MAX_BYTES = 1024 * 1024;
/** `exec` defaults: five minutes and 1 MiB per stream. */
const DEFAULT_EXEC_TIMEOUT_MS = 5 * 60 * 1000;
const DEFAULT_EXEC_MAX_OUTPUT_BYTES = 1024 * 1024;
/** Leading bytes a text read inspects for NUL; mutations reject any NUL. */
const SAMPLE_BYTES = 8192;

// ---------------------------------------------------------------------------
// Errors and errno classification (mirrors dsh-util-file-operations)
// ---------------------------------------------------------------------------

function fail(code, message, cause) {
  return Object.assign(new Error(message), cause === undefined ? { code } : { code, cause });
}

const codeOf = (error) => (error === null || error === undefined ? undefined : error.code);
const messageOf = (error) => {
  const message = error === null || error === undefined ? undefined : error.message;
  return typeof message === 'string' ? message : String(error);
};
const coded = (error) => typeof codeOf(error) === 'string' && String(codeOf(error)).startsWith('FS_');
const absent = (error) => codeOf(error) === 'ENOENT' || codeOf(error) === 'ENOTDIR';
const permission = (error) => codeOf(error) === 'EACCES' || codeOf(error) === 'EPERM';

const changed = (verb, display) => fail('FS_STALE_VERSION', `cannot ${verb} "${display}": file changed since it was read`);

function classify(verb, display, error) {
  if (coded(error) || typeof codeOf(error) !== 'string') return error;
  const failure = `cannot ${verb} "${display}"`;
  if (absent(error)) return fail('FS_NOT_FOUND', `${failure}: not found`, error);
  if (permission(error)) return fail('FS_PERMISSION_DENIED', `${failure}: permission denied`, error);
  if (codeOf(error) === 'EISDIR') return fail('FS_NOT_REGULAR_FILE', `${failure}: not a regular file`, error);
  return fail('FS_IO_ERROR', `${failure}: ${messageOf(error)}`, error);
}

function writeFailure(display, error) {
  if (coded(error)) return error;
  if (permission(error)) return fail('FS_PERMISSION_DENIED', `cannot write "${display}": permission denied`, error);
  if (typeof codeOf(error) === 'string') return fail('FS_IO_ERROR', `cannot write "${display}": ${messageOf(error)}`, error);
  return error;
}

// ---------------------------------------------------------------------------
// Request validation helpers
// ---------------------------------------------------------------------------

function requireStringValue(value, label) {
  if (typeof value !== 'string') throw fail('FS_IO_ERROR', `${label} must be a string`);
  return value;
}

function requirePathValue(value, label) {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw fail('FS_IO_ERROR', `${label} must be a non-empty string`);
  }
  return value;
}

function requireNonNegativeNumber(value, label) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
    throw fail('FS_IO_ERROR', `${label} must be a non-negative number`);
  }
  return value;
}

function requireNonNegativeInteger(value, label) {
  if (!Number.isInteger(value) || value < 0) {
    throw fail('FS_IO_ERROR', `${label} must be a non-negative integer`);
  }
  return value;
}

function basisBound(value) {
  if (value === undefined || value === null) return DEFAULT_BASIS_MAX_BYTES;
  return requireNonNegativeNumber(value, 'basisMaxBytes');
}

function displayOf(request, target) {
  return typeof request.display === 'string' && request.display !== '' ? request.display : target;
}

/**
 * Accept the DSH `FsWriteIntent` shape and, for callers that only hold a version
 * token, a bare version string or `{version}`.
 */
function normalizeWriteIntent(expected) {
  if (expected === undefined || expected === null) return undefined;
  if (typeof expected === 'string') return { kind: 'replaceIfVersion', version: expected };
  if (typeof expected === 'object') {
    if (expected.kind === 'createIfAbsent') return { kind: 'createIfAbsent' };
    if (expected.kind === 'replaceIfVersion') {
      if (typeof expected.version !== 'string') throw fail('FS_IO_ERROR', 'expected.version must be a string');
      return { kind: 'replaceIfVersion', version: expected.version };
    }
    if (typeof expected.version === 'string') return { kind: 'replaceIfVersion', version: expected.version };
  }
  throw fail('FS_IO_ERROR', 'expected must be {kind:"createIfAbsent"} or {kind:"replaceIfVersion",version}');
}

/** Accept a bare version token or `{version}` for edit/delete/patch/move-source guards. */
function normalizeVersionExpected(expected) {
  if (expected === undefined || expected === null) return undefined;
  if (typeof expected === 'string') return expected;
  if (typeof expected === 'object') {
    if (typeof expected.version === 'string') return expected.version;
  }
  throw fail('FS_IO_ERROR', 'expected must be a version string');
}

// ---------------------------------------------------------------------------
// Metadata and versions
// ---------------------------------------------------------------------------

const versionOf = (info) => `${info.dev}:${info.ino}:${info.size}:${info.mtimeNs}:${info.ctimeNs}`;

function typeOfEntry(info) {
  if (info.isSymbolicLink()) return 'symlink';
  if (info.isFile()) return 'file';
  if (info.isDirectory()) return 'directory';
  return 'other';
}

function describe(info) {
  return {
    version: versionOf(info),
    type: typeOfEntry(info),
    size: Number(info.size),
  };
}

// Absent (ENOENT, or ENOTDIR for a file-valued parent segment) is null; another
// failure is a metadata fault. Mirrors `probe` in dsh-util-file-operations.
async function probe(target, follow = true) {
  try {
    return await (follow ? fsp.stat(target, { bigint: true }) : fsp.lstat(target, { bigint: true }));
  } catch (error) {
    if (absent(error)) return null;
    throw classify('stat', target, error);
  }
}

async function requireFile(target, display, verb, expected) {
  const existing = await probe(target);
  if (existing === null) throw changed(verb, display);
  if (!existing.isFile()) throw fail('FS_NOT_REGULAR_FILE', `cannot ${verb} "${display}": not a regular file`);
  if (expected !== undefined && versionOf(existing) !== expected) throw changed(verb, display);
  return existing;
}

async function writeTarget(target, display, expected) {
  const existing = await probe(target);
  if (existing !== null && !existing.isFile()) {
    throw fail('FS_NOT_REGULAR_FILE', `cannot write "${display}": not a regular file`);
  }
  if (expected !== undefined && expected.kind === 'replaceIfVersion') {
    if (existing === null) throw fail('FS_STALE_VERSION', `cannot write "${display}": file no longer exists`);
    if (versionOf(existing) !== expected.version) throw changed('write', display);
  } else if (expected !== undefined && expected.kind === 'createIfAbsent' && existing !== null) {
    throw fail('FS_NOT_OBSERVED', `cannot overwrite existing "${display}" without reading it first`);
  }
  return existing;
}

async function versionAfter(target) {
  const after = await probe(target);
  return after === null ? `missing:${target}` : versionOf(after);
}

// ---------------------------------------------------------------------------
// Path resolution (ported from resolveTarget / displayPath)
// ---------------------------------------------------------------------------

// Native drive semantics on Windows; elsewhere a spelling with `..` keeps
// physical parent traversal for realpath.
function displayPath(cwd, rawPath) {
  const driveRelative = HOST_WIN && /^[A-Za-z]:(?![\\/])/u.test(cwd);
  const absoluteCwd = P.isAbsolute(cwd) || driveRelative ? cwd : `${process.cwd()}${P.sep}${cwd}`;
  const raw = P.isAbsolute(rawPath) ? rawPath : `${absoluteCwd}${P.sep}${rawPath}`;
  const physical = /(?:^|[\\/])\.\.(?:[\\/]|$)/u.test(raw) ? raw : P.resolve(absoluteCwd, rawPath);
  return HOST_WIN ? P.resolve(absoluteCwd, rawPath) : physical;
}

// A missing target keeps its identity across creation: the nearest existing
// ancestor's realpath plus the remaining segments.
async function resolveTarget(cwd, rawPath) {
  if (typeof rawPath !== 'string' || rawPath.trim().length === 0) {
    throw fail('FS_NOT_FOUND', 'file_path must be a non-empty string');
  }
  const display = displayPath(cwd, rawPath);
  try {
    return { display, real: await fsp.realpath(display) };
  } catch (error) {
    if (codeOf(error) === 'ENOTDIR') {
      throw fail('FS_NOT_FOUND', `cannot resolve "${display}": a parent path segment is not a directory`);
    }
    if (codeOf(error) !== 'ENOENT') throw classify('resolve', display, error);
  }
  const missing = [P.basename(display)];
  for (let ancestor = P.dirname(display); ; ancestor = P.dirname(ancestor)) {
    try {
      const real = await fsp.realpath(ancestor);
      if (missing.includes('..')) {
        throw fail('FS_NOT_FOUND', `cannot resolve "${display}": parent traversal crosses a missing directory`);
      }
      // Windows realpaths a regular file where POSIX reports ENOTDIR for `file/child`.
      if (HOST_WIN && !(await fsp.stat(real)).isDirectory()) {
        throw fail('FS_NOT_FOUND', `cannot resolve "${display}": a parent path segment is not a directory`);
      }
      return { display, real: P.join(real, ...missing) };
    } catch (error) {
      if (coded(error)) throw error;
      if (codeOf(error) !== 'ENOENT') throw classify('resolve', display, error);
      if (P.dirname(ancestor) === ancestor) return { display, real: display };
      missing.unshift(P.basename(ancestor));
    }
  }
}

// ---------------------------------------------------------------------------
// Write policy (helper-side fence for remote mutations)
// ---------------------------------------------------------------------------

const POLICY_MODES = new Set(['read-only', 'workspace-write', 'danger-full-access']);

function compareKey(value) {
  const resolved = P.resolve(value);
  return HOST_WIN ? resolved.toLowerCase() : resolved;
}

function isInsideRoot(target, root) {
  const targetKey = compareKey(target);
  const rootKey = compareKey(root);
  if (targetKey === rootKey) return true;
  const prefix = rootKey.endsWith(P.sep) ? rootKey : `${rootKey}${P.sep}`;
  return targetKey.startsWith(prefix);
}

function sandboxDenied(verb, display, mode) {
  return fail('FS_SANDBOX_DENIED', `cannot ${verb} "${display}": file access denied under ${mode} mode`);
}

async function targetIdentity(value) {
  return (await resolveTarget(process.cwd(), value)).real;
}

/**
 * Check one mutation target against the request policy. An absent policy means
 * danger-full-access; read-only refuses every mutation; workspace-write allows a
 * target whose realpath-normalized identity is inside workspaceRoot or one of
 * additionalWritableRoots (case-insensitive on Windows). Unknown modes fail closed.
 */
async function checkPolicy(policy, verb, target, display) {
  if (policy === undefined || policy === null) return;
  if (typeof policy !== 'object') throw fail('FS_IO_ERROR', 'policy must be an object');
  const mode = policy.mode;
  if (mode === 'danger-full-access') return;
  if (!POLICY_MODES.has(mode)) throw sandboxDenied(verb, display, String(mode));
  if (mode === 'read-only') throw sandboxDenied(verb, display, mode);

  const roots = [];
  if (typeof policy.workspaceRoot === 'string' && policy.workspaceRoot.trim() !== '') roots.push(policy.workspaceRoot);
  if (Array.isArray(policy.additionalWritableRoots)) {
    for (const root of policy.additionalWritableRoots) {
      if (typeof root === 'string' && root.trim() !== '') roots.push(root);
    }
  }
  const realTarget = await targetIdentity(target);
  for (const root of roots) {
    let realRoot;
    try {
      realRoot = await targetIdentity(root);
    } catch (error) {
      // An unresolvable root cannot grant access; skip it.
      if (coded(error)) continue;
      throw error;
    }
    if (isInsideRoot(realTarget, realRoot)) return;
  }
  throw sandboxDenied(verb, display, mode);
}

// ---------------------------------------------------------------------------
// Text handling (ported from dsh-util-file-operations)
// ---------------------------------------------------------------------------

const normalize = (text) => text.replaceAll('\r\n', '\n');

function crlfOf(raw) {
  const sample = raw.slice(0, 4096);
  const crlf = sample.split('\r\n').length - 1;
  return crlf > sample.split('\n').length - 1 - crlf;
}

const restore = (content, crlf) => (crlf ? normalize(content).split('\n').join('\r\n') : content);

function assertBytes(bytes, verb, display) {
  if (bytes.includes(0)) throw fail('FS_NOT_TEXT', `cannot ${verb} "${display}": binary file`);
}

function decodeUtf8(bytes, verb, display) {
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch (invalid) {
    throw fail('FS_NOT_TEXT', `cannot ${verb} "${display}": invalid UTF-8 text`, invalid);
  }
}

// A read samples its leading bytes; a mutation that rewrites the file rejects any NUL.
function decodeText(bytes, verb, display, sampleOnly) {
  assertBytes(sampleOnly ? bytes.subarray(0, SAMPLE_BYTES) : bytes, verb, display);
  return decodeUtf8(bytes, verb, display);
}

async function readFileBytes(target, display, verb) {
  try {
    return await fsp.readFile(target);
  } catch (error) {
    throw classify(verb, display, error);
  }
}

async function statRegular(target, display, verb = 'read') {
  let info;
  try {
    info = await fsp.stat(target, { bigint: true });
  } catch (error) {
    throw classify(verb, display, error);
  }
  if (!info.isFile()) throw fail('FS_NOT_REGULAR_FILE', `cannot ${verb} "${display}": not a regular file`);
  return info;
}

// Text for a literal edit, patch or move: any NUL rejects, and the result is
// LF-normalized together with the stored CRLF style.
async function readForEdit(target, display, verb) {
  const raw = decodeText(await readFileBytes(target, display, verb), verb, display, false);
  return { content: normalize(raw), crlf: crlfOf(raw) };
}

function literalEdit(content, edit, display) {
  if (typeof edit !== 'object' || edit === null) throw fail('FS_IO_ERROR', 'edit must be an object');
  if (typeof edit.oldString !== 'string' || typeof edit.newString !== 'string') {
    throw fail('FS_IO_ERROR', 'edit.oldString and edit.newString must be strings');
  }
  const oldString = normalize(edit.oldString);
  if (oldString.length === 0) throw fail('FS_EDIT_NOT_FOUND', 'old_string must be a non-empty string');
  let matches = 0;
  for (let index = content.indexOf(oldString); index !== -1; index = content.indexOf(oldString, index + oldString.length)) {
    matches += 1;
  }
  if (matches === 0) throw fail('FS_EDIT_NOT_FOUND', `old_string was not found in "${display}"`);
  if (!edit.replaceAll && matches > 1) {
    throw fail('FS_AMBIGUOUS_EDIT', `old_string matched ${matches} times in "${display}"; provide a more specific old_string or set replace_all to true`);
  }
  return content.split(oldString).join(normalize(edit.newString));
}

// ---------------------------------------------------------------------------
// Diff basis (best-effort LF-normalized previous text)
// ---------------------------------------------------------------------------

async function basis(target, maxBytes) {
  try {
    const handle = await fsp.open(target, 'r');
    let buffer;
    let total = 0;
    let openedSize = 0;
    try {
      const info = await handle.stat();
      if (!info.isFile() || info.size >= maxBytes) return null;
      openedSize = info.size;
      // One extra byte detects growth after the descriptor stat.
      buffer = Buffer.allocUnsafe(openedSize + 1);
      while (total < buffer.length) {
        const { bytesRead } = await handle.read(buffer, total, Math.min(buffer.length - total, 64 * 1024), null);
        if (bytesRead === 0) break;
        total += bytesRead;
      }
    } finally {
      await handle.close();
    }
    if (total !== openedSize) return null;
    try {
      return normalize(decodeText(buffer.subarray(0, total), 'edit', target, false));
    } catch (_notText) {
      // A binary or non-UTF-8 previous file costs only the optional basis.
      return null;
    }
  } catch (error) {
    if (coded(error)) throw error;
    // A descriptor-phase errno costs only the optional basis.
    if (typeof codeOf(error) === 'string') return null;
    throw error;
  }
}

// ---------------------------------------------------------------------------
// Hunk application — ported from @deepseek-ai/dsh-fs-patch src/apply.ts
// (MIT; adapted from OpenAI Codex rust-v0.158.0 seek_sequence.rs/file_update.rs,
// Copyright 2025 OpenAI, Apache-2.0 portions and modification notice: LICENSE).
// ---------------------------------------------------------------------------

const WHITE_SPACE = /\p{White_Space}/u;

function trimWhitespace(value, leading) {
  let start = 0;
  let end = value.length;
  if (leading) {
    while (start < end && WHITE_SPACE.test(value.charAt(start))) start += 1;
  }
  while (end > start && WHITE_SPACE.test(value.charAt(end - 1))) end -= 1;
  return value.slice(start, end);
}

function normalizePunctuation(value) {
  return trimWhitespace(value, true)
    .replace(/[\u2010-\u2015\u2212]/gu, '-')
    .replace(/[\u2018-\u201B]/gu, "'")
    .replace(/[\u201C-\u201F]/gu, '"')
    .replace(/[\u00A0\u2002-\u200A\u202F\u205F\u3000]/gu, ' ');
}

const MATCH_PASSES = [
  (value) => value,
  (value) => trimWhitespace(value, false),
  (value) => trimWhitespace(value, true),
  normalizePunctuation,
];

// NormalizeToLf checks only the tail candidate for EOF, even before the cursor.
function seekSequence(lines, pattern, start, eof) {
  if (pattern.length === 0) return start;
  if (pattern.length > lines.length) return undefined;
  const last = lines.length - pattern.length;
  const first = eof ? last : start;
  for (const normalizePass of MATCH_PASSES) {
    const expected = pattern.map(normalizePass);
    for (let index = first; index <= last; index += 1) {
      if (expected.every((line, offset) => normalizePass(lines[index + offset]) === line)) return index;
    }
  }
  return undefined;
}

/**
 * Apply parsed hunks to LF-normalized text without I/O or input mutation.
 * All searches use the original text; a failed search returns no partial text.
 * Successful nonempty output ends in LF, including initially unterminated text.
 * CR characters receive no line-ending handling.
 * @returns `{ok:true,after}` or `{ok:false,failure:{hunkLineNumber,stage,searchStart,pattern}}`.
 */
function applyHunks(before, hunks) {
  const original = before.split('\n');
  if (original.at(-1) === '') original.pop();
  const replacements = [];
  let lineIndex = 0;

  for (const hunk of hunks) {
    if (hunk.context !== undefined) {
      const pattern = [hunk.context];
      const found = seekSequence(original, pattern, lineIndex, false);
      if (found === undefined) {
        return { ok: false, failure: { hunkLineNumber: hunk.lineNumber, stage: 'context', searchStart: lineIndex, pattern } };
      }
      lineIndex = found + 1;
    }
    if (hunk.oldLines.length === 0) {
      const start = original.at(-1) === '' ? original.length - 1 : original.length;
      replacements.push({ start, oldLength: 0, newLines: hunk.newLines });
      continue;
    }

    let pattern = hunk.oldLines;
    let newLines = hunk.newLines;
    let found = seekSequence(original, pattern, lineIndex, hunk.isEndOfFile);
    if (found === undefined && pattern.at(-1) === '') {
      pattern = pattern.slice(0, -1);
      if (newLines.at(-1) === '') newLines = newLines.slice(0, -1);
      found = seekSequence(original, pattern, lineIndex, hunk.isEndOfFile);
    }
    if (found === undefined) {
      return {
        ok: false,
        failure: { hunkLineNumber: hunk.lineNumber, stage: 'oldLines', searchStart: lineIndex, pattern: [...hunk.oldLines] },
      };
    }
    replacements.push({ start: found, oldLength: pattern.length, newLines });
    lineIndex = found + pattern.length;
  }

  // Stable ordering also preserves patch order for insertions at the same source index.
  replacements.sort((left, right) => left.start - right.start);
  let lines = original;
  for (const replacement of replacements.reverse()) {
    lines = [
      ...lines.slice(0, replacement.start),
      ...replacement.newLines,
      ...lines.slice(replacement.start + replacement.oldLength),
    ];
  }
  if (lines.at(-1) !== '') lines.push('');
  return { ok: true, after: lines.join('\n') };
}

function normalizeHunks(value) {
  if (value === undefined || value === null) return undefined;
  if (!Array.isArray(value)) throw fail('FS_IO_ERROR', 'hunks must be an array');
  return value.map((hunk, index) => {
    if (typeof hunk !== 'object' || hunk === null) throw fail('FS_IO_ERROR', `hunk ${index + 1} must be an object`);
    const oldLines = hunk.oldLines === undefined ? [] : hunk.oldLines;
    const newLines = hunk.newLines === undefined ? [] : hunk.newLines;
    if (!Array.isArray(oldLines) || !oldLines.every((line) => typeof line === 'string')) {
      throw fail('FS_IO_ERROR', `hunk ${index + 1} oldLines must be an array of strings`);
    }
    if (!Array.isArray(newLines) || !newLines.every((line) => typeof line === 'string')) {
      throw fail('FS_IO_ERROR', `hunk ${index + 1} newLines must be an array of strings`);
    }
    if (hunk.context !== undefined && typeof hunk.context !== 'string') {
      throw fail('FS_IO_ERROR', `hunk ${index + 1} context must be a string`);
    }
    return {
      lineNumber: Number.isInteger(hunk.lineNumber) ? hunk.lineNumber : index + 1,
      context: hunk.context,
      oldLines: [...oldLines],
      newLines: [...newLines],
      isEndOfFile: hunk.isEndOfFile === true,
    };
  });
}

/**
 * Apply optional hunks to LF-normalized content. `undefined` leaves the text
 * unchanged; an array always goes through `applyHunks`, including `[]`.
 */
function patched(display, content, hunks) {
  if (hunks === undefined) return content;
  const result = applyHunks(content, hunks);
  if (!result.ok) {
    throw fail(
      'FS_PATCH_MISMATCH',
      `cannot patch "${display}": hunk at patch line ${result.failure.hunkLineNumber} (${result.failure.stage}) does not match`,
    );
  }
  return result.after;
}

// ---------------------------------------------------------------------------
// Atomic publication (same-directory temp file + rename, cleanup on failure)
// ---------------------------------------------------------------------------

/**
 * Atomically publish `content` at `target`. The temp file is created in the
 * target's directory, synced, chmod-ed and renamed over the destination;
 * `beforeRename` re-checks version/creation guards immediately before the
 * rename. Failures clean up the temp file.
 */
async function publish(target, display, content, mode, options = {}) {
  const directory = P.dirname(target);
  try {
    await fsp.mkdir(directory, { recursive: true });
  } catch (error) {
    throw writeFailure(display, error);
  }
  const tempPath = P.join(
    directory,
    `.${P.basename(target)}.${process.pid.toString(36)}.${crypto.randomBytes(6).toString('hex')}.tmp`,
  );
  let handle;
  let tempCreated = false;
  try {
    // Mirror publish(): new text files use 0644 subject to umask on POSIX, new
    // byte or Windows files use 0600, and replacements keep the captured mode.
    const newText = mode === undefined && typeof content === 'string' && !HOST_WIN;
    const createMode = newText ? 0o644 : 0o600;
    handle = await fsp.open(tempPath, 'wx', createMode);
    tempCreated = true;
    const capturedMode = newText ? (await handle.stat()).mode & createMode : undefined;
    if (newText) await handle.chmod(0o600);
    if (typeof content === 'string') await handle.writeFile(content, { encoding: 'utf8' });
    else await handle.writeFile(content);
    await handle.sync();
    if (mode !== undefined) await handle.chmod(mode);
    else if (capturedMode !== undefined) await handle.chmod(capturedMode);
    await handle.close();
    handle = undefined;
    if (options.beforeRename !== undefined) await options.beforeRename();
    await fsp.rename(tempPath, target);
    tempCreated = false;
  } catch (error) {
    const failure = writeFailure(display, error);
    if (handle !== undefined) {
      try {
        await handle.close();
      } catch (_closeFailure) {
        // The primary failure is reported; a double fault adds nothing useful.
      }
    }
    if (tempCreated) {
      try {
        await fsp.unlink(tempPath);
      } catch (_cleanupFailure) {
        // Best-effort cleanup of the private temp file.
      }
    }
    throw failure;
  }
}

/**
 * Remove one regular file, returning the failure a delete throws and a move
 * reports, or null once the file is gone.
 */
async function removeFile(target, display) {
  try {
    await fsp.unlink(target);
    return null;
  } catch (error) {
    const code = permission(error) ? 'FS_PERMISSION_DENIED' : 'FS_IO_ERROR';
    return { code, message: `cannot delete "${display}": ${messageOf(error)}`, cause: error };
  }
}

// ---------------------------------------------------------------------------
// Mutating operations
// ---------------------------------------------------------------------------

async function opWriteText(request) {
  const target = requirePathValue(request.path, 'path');
  const display = displayOf(request, target);
  const content = requireStringValue(request.content, 'content');
  const expected = normalizeWriteIntent(request.expected);
  const basisMaxBytes = basisBound(request.basisMaxBytes);

  await checkPolicy(request.policy, 'write', target, display);
  const existing = await writeTarget(target, display, expected);
  const before = existing !== null && Buffer.byteLength(content, 'utf8') < basisMaxBytes
    ? await basis(target, basisMaxBytes)
    : null;
  await publish(target, display, content, existing === null ? undefined : Number(existing.mode & 0o777n), {
    beforeRename: expected === undefined ? undefined : () => writeTarget(target, display, expected),
  });
  return {
    operation: existing === null ? 'create' : 'update',
    version: await versionAfter(target),
    before,
  };
}

async function opWriteBytes(request) {
  const target = requirePathValue(request.path, 'path');
  const display = displayOf(request, target);
  const contentBase64 = requireStringValue(request.contentBase64, 'contentBase64');
  const content = Buffer.from(contentBase64, 'base64');
  const expected = normalizeWriteIntent(request.expected);

  await checkPolicy(request.policy, 'write', target, display);
  const existing = await writeTarget(target, display, expected);
  await publish(target, display, content, existing === null ? undefined : Number(existing.mode & 0o777n), {
    beforeRename: expected === undefined ? undefined : () => writeTarget(target, display, expected),
  });
  return {
    operation: existing === null ? 'create' : 'update',
    version: await versionAfter(target),
  };
}

async function opEditText(request) {
  const target = requirePathValue(request.path, 'path');
  const display = displayOf(request, target);
  const expected = normalizeVersionExpected(request.expected);
  const edit = request.edit;

  await checkPolicy(request.policy, 'edit', target, display);
  // The guard precedes matching, so an edit based on an old read reports a
  // stale version, not a match failure.
  const existing = await requireFile(target, display, 'edit', expected);
  const { content: before, crlf } = await readForEdit(target, display, 'edit');
  const after = literalEdit(before, edit, display);
  await publish(target, display, restore(after, crlf), Number(existing.mode & 0o777n), {
    // Re-check the loaded version immediately before publication, as the
    // load + store pair of dsh-util-file-operations does.
    beforeRename: () => requireFile(target, display, 'edit', versionOf(existing)),
  });
  return { version: await versionAfter(target), before, after };
}

async function opPatchText(request) {
  const target = requirePathValue(request.path, 'path');
  const display = displayOf(request, target);
  const expected = normalizeVersionExpected(request.expected);
  const hunks = normalizeHunks(request.hunks);

  await checkPolicy(request.policy, 'patch', target, display);
  const existing = await requireFile(target, display, 'patch', expected);
  const { content: before, crlf } = await readForEdit(target, display, 'patch');
  const after = patched(display, before, hunks);
  await publish(target, display, restore(after, crlf), Number(existing.mode & 0o777n), {
    beforeRename: () => requireFile(target, display, 'patch', versionOf(existing)),
  });
  return { version: await versionAfter(target), before, after };
}

async function opDeleteFile(request) {
  const target = requirePathValue(request.path, 'path');
  const display = displayOf(request, target);
  const expected = normalizeVersionExpected(request.expected);
  const basisMaxBytes = basisBound(request.basisMaxBytes);

  await checkPolicy(request.policy, 'delete', target, display);
  await requireFile(target, display, 'delete', expected);
  const before = await basis(target, basisMaxBytes);
  const failure = await removeFile(target, display);
  if (failure !== null) throw fail(failure.code, failure.message, failure.cause);
  return { before };
}

function normalizeLocation(value, label) {
  if (typeof value !== 'object' || value === null) throw fail('FS_IO_ERROR', `${label} must be {path, display}`);
  const target = requirePathValue(value.path, `${label}.path`);
  return { path: target, display: typeof value.display === 'string' && value.display !== '' ? value.display : target };
}

async function opMoveFile(request) {
  const source = normalizeLocation(request.source, 'source');
  const destination = normalizeLocation(request.destination, 'destination');
  const expectedSource = normalizeVersionExpected(request.expectedSource);
  const expectedDestination = normalizeWriteIntent(request.expectedDestination);
  const basisMaxBytes = basisBound(request.basisMaxBytes);
  const hunks = normalizeHunks(request.hunks);

  // Same-target identity uses the realpath-resolved target on both sides, so
  // aliases (case on Windows, symlinks, `..`) collapse to one target.
  const sourceReal = await targetIdentity(source.path);
  const destinationReal = await targetIdentity(destination.path);
  if (compareKey(sourceReal) === compareKey(destinationReal)) {
    throw fail('FS_SAME_TARGET', `cannot move "${source.display}" to itself`);
  }
  await checkPolicy(request.policy, 'move', source.path, source.display);
  await checkPolicy(request.policy, 'move', destination.path, destination.display);

  // First guard pair, mirroring the `load` step: source exists at the expected
  // version and the destination is writable under the expected intent.
  const loaded = await requireFile(source.path, source.display, 'move', expectedSource);
  await writeTarget(destination.path, destination.display, expectedDestination);

  const { content, crlf } = await readForEdit(source.path, source.display, 'move');
  const after = patched(source.display, content, hunks);

  // Second guard pair, mirroring the `move` step: the source must still be the
  // version that was loaded, and the destination metadata from here drives the
  // create/update outcome and the bounded diff basis.
  const sourceInfo = await requireFile(source.path, source.display, 'move', versionOf(loaded));
  const existing = await writeTarget(destination.path, destination.display, expectedDestination);
  const stored = restore(after, crlf);
  const sourceBefore = Buffer.byteLength(content, 'utf8') < basisMaxBytes ? content : null;
  const before = existing !== null && Buffer.byteLength(stored, 'utf8') < basisMaxBytes
    ? await basis(destination.path, basisMaxBytes)
    : null;

  await publish(destination.path, destination.display, stored, Number(sourceInfo.mode & 0o777n), {
    beforeRename: () => writeTarget(destination.path, destination.display, expectedDestination),
  });
  const operation = existing === null ? 'create' : 'update';
  const version = await versionAfter(destination.path);
  const failure = await removeFile(source.path, source.display);
  const result = {
    sourceBefore,
    destination: { operation, version, before, after },
    sourceDeleted: failure === null,
  };
  if (failure !== null) result.sourceFailure = { code: failure.code, message: failure.message };
  return result;
}

// ---------------------------------------------------------------------------
// Read operations
// ---------------------------------------------------------------------------

async function opStat(request) {
  const target = requirePathValue(request.path, 'path');
  const info = await probe(target);
  return info === null ? null : describe(info);
}

async function opLstat(request) {
  if (typeof request.path !== 'string' || request.path.trim().length === 0) {
    throw fail('FS_NOT_FOUND', 'file_path must be a non-empty string');
  }
  const cwd = typeof request.cwd === 'string' ? request.cwd : process.cwd();
  const info = await probe(displayPath(cwd, request.path), false);
  return info === null ? null : describe(info);
}

async function opList(request) {
  const target = requirePathValue(request.path, 'path');
  const display = displayOf(request, target);
  let info;
  try {
    info = await fsp.stat(target, { bigint: true });
  } catch (error) {
    if (!absent(error)) throw classify('list', display, error);
    info = null;
  }
  if (info === null) throw fail('FS_NOT_FOUND', `cannot list "${display}": not found`);
  if (!info.isDirectory()) throw fail('FS_NOT_DIRECTORY', `cannot list "${display}": not a directory`);
  let names;
  try {
    names = await fsp.readdir(target, { encoding: 'utf8' });
  } catch (error) {
    throw classify('list', display, error);
  }
  const entries = [];
  for (const name of names.sort((left, right) => left.localeCompare(right))) {
    // A child that cannot be resolved or inspected fails the listing with its
    // own resolution or metadata failure.
    const { real } = await resolveTarget(target, name);
    const child = await probe(real);
    entries.push({
      name,
      display: displayPath(display, name),
      real,
      info: child === null ? null : describe(child),
    });
  }
  return entries;
}

async function opReadText(request) {
  const target = requirePathValue(request.path, 'path');
  const display = displayOf(request, target);
  await statRegular(target, display);
  const bytes = await readFileBytes(target, display, 'read');
  return decodeText(bytes, 'read', display, true);
}

async function opReadBytes(request) {
  const target = requirePathValue(request.path, 'path');
  const display = displayOf(request, target);
  const maxBytes = requireNonNegativeInteger(request.maxBytes, 'maxBytes');
  const info = await statRegular(target, display);
  if (info.size > BigInt(maxBytes)) {
    throw fail('FS_TOO_LARGE', `cannot read "${display}": ${info.size} bytes exceeds the ${maxBytes}-byte limit`);
  }
  // Reading one byte beyond the bound detects growth after the size check.
  const chunks = [];
  let total = 0;
  let handle;
  try {
    handle = await fsp.open(target, 'r');
    while (total <= maxBytes) {
      const chunk = Buffer.allocUnsafe(Math.min(64 * 1024, maxBytes + 1 - total));
      const { bytesRead } = await handle.read(chunk, 0, chunk.length, null);
      if (bytesRead === 0) break;
      chunks.push(chunk.subarray(0, bytesRead));
      total += bytesRead;
    }
  } catch (error) {
    throw classify('read', display, error);
  } finally {
    if (handle !== undefined) await handle.close();
  }
  if (total > maxBytes) {
    throw fail('FS_TOO_LARGE', `cannot read "${display}": content exceeds the ${maxBytes}-byte limit`);
  }
  const data = Buffer.concat(chunks, total);
  return { dataBase64: data.toString('base64'), bytes: total };
}

async function opReadByteRange(request) {
  const target = requirePathValue(request.path, 'path');
  const display = displayOf(request, target);
  const offset = requireNonNegativeInteger(request.offset, 'offset');
  const length = requireNonNegativeInteger(request.length, 'length');
  await statRegular(target, display);
  if (length === 0) return { dataBase64: '' };
  const chunks = [];
  let total = 0;
  let handle;
  try {
    handle = await fsp.open(target, 'r');
    while (total < length) {
      const chunk = Buffer.allocUnsafe(Math.min(64 * 1024, length - total));
      const { bytesRead } = await handle.read(chunk, 0, chunk.length, offset + total);
      if (bytesRead === 0) break;
      chunks.push(chunk.subarray(0, bytesRead));
      total += bytesRead;
    }
  } catch (error) {
    throw classify('read', display, error);
  } finally {
    if (handle !== undefined) await handle.close();
  }
  return { dataBase64: Buffer.concat(chunks, total).toString('base64') };
}

// ---------------------------------------------------------------------------
// Local-environment operations (info / which / cacheWrite / exec)
// ---------------------------------------------------------------------------

function opInfo() {
  return { platform: process.platform, arch: process.arch, node: process.version };
}

async function isExecutableFile(file) {
  try {
    const info = await fsp.stat(file);
    if (!info.isFile()) return false;
    if (HOST_WIN) return true;
    try {
      await fsp.access(file, fs.constants.X_OK);
      return true;
    } catch (_notExecutable) {
      return false;
    }
  } catch (_absentOrInaccessible) {
    return false;
  }
}

/** Resolve a command the way a shell would look it up on this host. */
async function whichCommand(command) {
  if (typeof command !== 'string' || command.trim() === '') return null;
  const extensions = HOST_WIN
    ? (process.env.PATHEXT || '.COM;.EXE;.BAT;.CMD').split(';').filter((ext) => ext !== '')
    : [''];
  const hasSeparator = command.includes('/') || command.includes('\\');
  const hasExtension = HOST_WIN && P.extname(command) !== '';
  const candidatesFor = (base) => {
    if (!HOST_WIN || hasExtension) return [base];
    return [base, ...extensions.map((ext) => `${base}${ext}`)];
  };
  if (P.isAbsolute(command) || hasSeparator) {
    const base = P.resolve(process.cwd(), command);
    for (const candidate of candidatesFor(base)) {
      if (await isExecutableFile(candidate)) return candidate;
    }
    return null;
  }
  const pathValue = process.env.PATH || process.env.Path || '';
  for (const entry of pathValue.split(P.delimiter)) {
    const directory = entry === '' ? process.cwd() : entry.replace(/^"|"$/g, '');
    const base = P.join(directory, command);
    for (const candidate of candidatesFor(base)) {
      if (await isExecutableFile(candidate)) return candidate;
    }
  }
  return null;
}

async function opCacheWrite(request) {
  const target = requirePathValue(request.path, 'path');
  const gzipBase64 = requireStringValue(request.gzipBase64, 'gzipBase64');
  let data;
  try {
    data = zlib.gunzipSync(Buffer.from(gzipBase64, 'base64'));
  } catch (error) {
    throw fail('FS_IO_ERROR', `cannot unpack cache file "${target}": ${messageOf(error)}`, error);
  }
  // Internal trusted operation: no write policy applies to helper caches.
  const absolute = P.resolve(target);
  await publish(absolute, target, data, undefined, {});
  return { path: absolute, bytes: data.length };
}

function execFailure(file, error) {
  const failure = `cannot execute "${file}"`;
  if (codeOf(error) === 'ENOENT') return fail('FS_NOT_FOUND', `${failure}: not found`, error);
  if (permission(error)) return fail('FS_PERMISSION_DENIED', `${failure}: permission denied`, error);
  return fail('FS_IO_ERROR', `${failure}: ${messageOf(error)}`, error);
}

function appendChunk(state, chunk, limit) {
  if (chunk.length === 0) return;
  if (state.bytes >= limit) {
    state.truncated = true;
    return;
  }
  const room = limit - state.bytes;
  if (chunk.length > room) {
    if (room > 0) state.chunks.push(chunk.subarray(0, room));
    state.bytes += room;
    state.truncated = true;
  } else {
    state.chunks.push(chunk);
    state.bytes += chunk.length;
  }
}

function decodeStream(state) {
  return new TextDecoder('utf-8').decode(Buffer.concat(state.chunks));
}

async function opExec(request) {
  const file = requirePathValue(request.file, 'file');
  const args = request.args === undefined ? [] : request.args;
  if (!Array.isArray(args) || !args.every((arg) => typeof arg === 'string')) {
    throw fail('FS_IO_ERROR', 'args must be an array of strings');
  }
  const cwd = typeof request.cwd === 'string' && request.cwd !== '' ? request.cwd : process.cwd();
  const timeoutMs = request.timeoutMs === undefined || request.timeoutMs === null
    ? DEFAULT_EXEC_TIMEOUT_MS
    : requireNonNegativeNumber(request.timeoutMs, 'timeoutMs');
  const maxOutputBytes = request.maxOutputBytes === undefined || request.maxOutputBytes === null
    ? DEFAULT_EXEC_MAX_OUTPUT_BYTES
    : requireNonNegativeInteger(request.maxOutputBytes, 'maxOutputBytes');

  try {
    const info = await fsp.stat(cwd);
    if (!info.isDirectory()) throw fail('FS_NOT_FOUND', `cannot execute "${file}": working directory "${cwd}" is not a directory`);
  } catch (error) {
    if (coded(error)) throw error;
    if (absent(error)) throw fail('FS_NOT_FOUND', `cannot execute "${file}": working directory "${cwd}" not found`, error);
    throw classify('stat', cwd, error);
  }

  return await new Promise((resolve, reject) => {
    let child;
    try {
      // No shell: the file and argument vector go straight to the OS.
      child = spawn(file, args, { cwd, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true, shell: false, env: process.env });
    } catch (error) {
      reject(execFailure(file, error));
      return;
    }
    const stdout = { chunks: [], bytes: 0, truncated: false };
    const stderr = { chunks: [], bytes: 0, truncated: false };
    let settled = false;
    let timedOut = false;
    let timer;
    let fallback;

    const finish = (value, error) => {
      if (settled) return;
      settled = true;
      if (timer !== undefined) clearTimeout(timer);
      if (fallback !== undefined) clearTimeout(fallback);
      if (error !== undefined) reject(error);
      else resolve(value);
    };
    const snapshot = () => {
      const result = {
        exitCode: null,
        signal: null,
        stdout: decodeStream(stdout),
        stderr: decodeStream(stderr),
      };
      if (stdout.truncated) result.stdoutTruncated = true;
      if (stderr.truncated) result.stderrTruncated = true;
      if (timedOut) result.timedOut = true;
      return result;
    };

    child.stdout.on('data', (chunk) => appendChunk(stdout, chunk, maxOutputBytes));
    child.stderr.on('data', (chunk) => appendChunk(stderr, chunk, maxOutputBytes));
    child.on('error', (error) => finish(undefined, execFailure(file, error)));
    child.on('close', (code, signal) => {
      const result = snapshot();
      result.exitCode = code === undefined ? null : code;
      result.signal = signal === undefined ? null : signal;
      finish(result);
    });
    if (timeoutMs > 0) {
      timer = setTimeout(() => {
        timedOut = true;
        try {
          child.kill('SIGKILL');
        } catch (_alreadyGone) {
          // Fall through to the close handler or the fallback below.
        }
        // A child that ignores the kill must not keep the helper alive forever.
        fallback = setTimeout(() => finish(snapshot()), 2000);
      }, timeoutMs);
    }
  });
}

// ---------------------------------------------------------------------------
// Request dispatch and stdio protocol
// ---------------------------------------------------------------------------

async function handleRequest(request) {
  if (typeof request !== 'object' || request === null || Array.isArray(request)) {
    throw fail('FS_IO_ERROR', 'request must be a JSON object');
  }
  const cwd = typeof request.cwd === 'string' ? request.cwd : process.cwd();
  switch (request.op) {
    case 'info':
      return opInfo();
    case 'which':
      return whichCommand(request.command);
    case 'cacheWrite':
      return opCacheWrite(request);
    case 'exec':
      return opExec(request);
    case 'resolve':
      return resolveTarget(cwd, request.path);
    case 'stat':
      return opStat(request);
    case 'lstat':
      return opLstat(request);
    case 'list':
      return opList(request);
    case 'readText':
      return opReadText(request);
    case 'readBytes':
      return opReadBytes(request);
    case 'readByteRange':
      return opReadByteRange(request);
    case 'writeText':
      return opWriteText(request);
    case 'writeBytes':
      return opWriteBytes(request);
    case 'editText':
      return opEditText(request);
    case 'patchText':
      return opPatchText(request);
    case 'deleteFile':
      return opDeleteFile(request);
    case 'moveFile':
      return opMoveFile(request);
    default:
      throw fail('FS_IO_ERROR', `unknown op ${JSON.stringify(request.op)}`);
  }
}

function emit(payload) {
  process.stdout.write(JSON.stringify(payload));
}

function emitFailure(error) {
  const code = typeof codeOf(error) === 'string' && String(codeOf(error)).startsWith('FS_') ? String(codeOf(error)) : 'FS_IO_ERROR';
  emit({ ok: false, error: { code, message: messageOf(error) } });
}

async function readStdin() {
  const chunks = [];
  for await (const chunk of process.stdin) {
    chunks.push(typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk);
  }
  return Buffer.concat(chunks).toString('utf8');
}

async function main() {
  try {
    const input = await readStdin();
    let request;
    try {
      const json = Buffer.from(input.replace(/\s+/gu, ''), 'base64').toString('utf8');
      request = JSON.parse(json);
    } catch (error) {
      throw fail('FS_IO_ERROR', `invalid request: ${messageOf(error)}`);
    }
    const result = await handleRequest(request);
    emit({ ok: true, result });
  } catch (error) {
    emitFailure(error);
  }
}

if (require.main === module) {
  main().catch((error) => {
    emitFailure(error);
  });
}

module.exports = {
  applyHunks,
  literalEdit,
  handleRequest,
  resolveTarget,
};
