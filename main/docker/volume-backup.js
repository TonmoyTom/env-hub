'use strict';

// Backup and restore of Docker volumes as .tar.gz files on this computer.
// A small helper container (alpine) reads or writes the volume; the archive streams through this process,
// so no folder of the computer is mounted into Docker and nothing is unpacked outside the volume.
//
//   backup:  docker run --rm -v <volume>:/from:ro alpine  tar -czvf - .         -> <dir>/<volume>--<time>.tar.gz
//   restore: <file> -> docker run --rm -i -v <volume>:/to alpine  (unpack into a temp folder, then swap)
//
// Restore never empties the volume before the archive has been unpacked completely: a broken file leaves
// the old data as it was. File owners are kept as numbers (mysql's files stay owned by user 999).

const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const { runDocker, firstLine } = require('./exec');

const HELPER_IMAGE = 'alpine:3.20';
const VOLUME_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,254}$/;
// <volume>--2026-11-25_10-04-59.tar.gz. The last "--" splits, so volume names with "--" still work.
const FILE_RE = /^(.+)--(\d{4}-\d{2}-\d{2})_(\d{2})-(\d{2})-(\d{2})\.tar\.gz$/;
const PROGRESS_MS = 250;

const BACKUP_SCRIPT = 'cd /from && echo "PDH_TOTAL $(find . -mindepth 1 | wc -l)" >&2 && tar --numeric-owner -czvf - .';
const RESTORE_SCRIPT = [
  'set -e',
  'T=/to/.pdh-restore',
  'rm -rf "$T"',
  'mkdir "$T"',
  'trap \'rm -rf "$T"\' EXIT',
  'tar --numeric-owner -xzf - -C "$T"',
  // Only now, with the whole archive unpacked, the old content goes and the new one moves in.
  'find /to -mindepth 1 -maxdepth 1 ! -name .pdh-restore -exec rm -rf {} +',
  'find "$T" -mindepth 1 -maxdepth 1 -exec mv {} /to/ \\;',
  'echo PDH_DONE',
].join('\n');

function assertVolume(name) {
  if (typeof name !== 'string' || !VOLUME_RE.test(name)) throw new Error('Invalid volume name');
  return name;
}

function pad(n) {
  return String(n).padStart(2, '0');
}

// Local time, so the file names match the clock of the user.
function stamp(date) {
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}_${pad(date.getHours())}-${pad(date.getMinutes())}-${pad(date.getSeconds())}`;
}

function backupFileName(volume, date = new Date()) {
  return `${assertVolume(volume)}--${stamp(date)}.tar.gz`;
}

function parseBackupName(file) {
  const m = FILE_RE.exec(String(file || ''));
  if (!m || !VOLUME_RE.test(m[1])) return null;
  const [y, mo, d] = m[2].split('-').map(Number);
  const at = new Date(y, mo - 1, d, Number(m[3]), Number(m[4]), Number(m[5]));
  return { volume: m[1], at: at.toISOString() };
}

// Backups in one folder, newest first: [{ file, volume, at, bytes }]. A missing folder is an empty list.
function listBackups(dir) {
  let names = [];
  try {
    names = fs.readdirSync(dir);
  } catch (err) {
    return [];
  }
  const out = [];
  for (const file of names) {
    const info = parseBackupName(file);
    if (!info) continue;
    try {
      const stat = fs.statSync(path.join(dir, file));
      if (stat.isFile()) out.push({ file, ...info, bytes: stat.size });
    } catch (err) {
      // Gone in the meantime.
    }
  }
  return out.sort((a, b) => b.at.localeCompare(a.at) || b.file.localeCompare(a.file));
}

// A file name from the renderer, checked to be a backup inside `dir` (never a path elsewhere).
function backupPath(dir, file) {
  if (typeof file !== 'string' || path.basename(file) !== file || !parseBackupName(file)) throw new Error('Invalid backup file');
  const full = path.join(dir, file);
  if (!fs.existsSync(full)) throw new Error('This backup file is not there any more');
  return full;
}

async function volumeExists(volume, run = runDocker) {
  const res = await run(['volume', 'inspect', '--format', '{{.Name}}', assertVolume(volume)]);
  return res.ok;
}

// Names of the running containers that use the volume. Restoring under a running database would break it.
async function runningUsers(volume, run = runDocker) {
  const res = await run(['ps', '--filter', `volume=${assertVolume(volume)}`, '--format', '{{.Names}}']);
  if (!res.ok) throw new Error(firstLine(res.stderr) || 'Could not check the containers');
  return res.stdout.split('\n').map((s) => s.trim()).filter(Boolean);
}

// The helper image is small; it is downloaded once, the first time.
async function ensureHelper(run = runDocker) {
  const has = await run(['image', 'inspect', '--format', '{{.Id}}', HELPER_IMAGE]);
  if (has.ok) return;
  const pulled = await run(['pull', HELPER_IMAGE], { timeout: 5 * 60 * 1000 });
  if (!pulled.ok) throw new Error(`Could not download ${HELPER_IMAGE}: ${firstLine(pulled.stderr) || 'unknown error'}`);
}

function throttle(fn) {
  let last = 0;
  return (data, force = false) => {
    const now = Date.now();
    if (!force && now - last < PROGRESS_MS) return;
    last = now;
    fn(data);
  };
}

// Writes <dir>/<volume>--<time>.tar.gz. onProgress({ files, total, bytes }): files packed so far and how many there are.
function backupVolume({ volume, dir, onProgress = () => {}, spawnFn = spawn, now = new Date() }) {
  assertVolume(volume);
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, backupFileName(volume, now));
  const part = `${file}.part`;

  return new Promise((resolve, reject) => {
    const out = fs.createWriteStream(part);
    const child = spawnFn('docker', ['run', '--rm', '-v', `${volume}:/from:ro`, '--entrypoint', 'sh', HELPER_IMAGE, '-c', BACKUP_SCRIPT], { windowsHide: true });
    const report = throttle(onProgress);
    const errors = [];
    let total = null;
    let files = 0;
    let bytes = 0;
    let buffer = '';
    let code = null;
    let written = false;
    let failed = null;

    const finish = () => {
      if (code === null || !written) return;
      if (code === 0 && !failed) {
        fs.renameSync(part, file);
        report({ files, total: total === null ? files : total, bytes }, true);
        resolve({ file, bytes, files });
      } else {
        fs.rmSync(part, { force: true });
        reject(new Error(failed || errors.slice(-2).join(' ') || `The backup stopped (exit code ${code})`));
      }
    };

    child.stdout.on('data', (chunk) => {
      bytes += chunk.length;
      report({ files, total, bytes });
    });
    child.stdout.pipe(out);
    child.stderr.on('data', (chunk) => {
      buffer += chunk.toString();
      let nl = buffer.indexOf('\n');
      while (nl >= 0) {
        const line = buffer.slice(0, nl).trim();
        buffer = buffer.slice(nl + 1);
        nl = buffer.indexOf('\n');
        const m = /^PDH_TOTAL (\d+)$/.exec(line);
        if (m) total = Number(m[1]);
        else if (line.startsWith('./')) {
          if (line !== './') files += 1;
        } else if (line) errors.push(line);
      }
      report({ files, total, bytes });
    });
    out.on('finish', () => {
      written = true;
      finish();
    });
    out.on('error', (err) => {
      failed = `Could not write the backup file: ${err.message}`;
      child.kill();
    });
    child.on('error', (err) => {
      failed = `Could not run docker: ${err.message}`;
      out.end();
      code = -1;
      finish();
    });
    child.on('close', (exit) => {
      code = exit === null ? -1 : exit;
      finish();
    });
  });
}

// Puts a backup file back into a volume. The volume must exist and no running container may use it.
// onProgress({ bytes, total }): bytes of the file sent so far.
function restoreVolume({ volume, file, onProgress = () => {}, spawnFn = spawn }) {
  assertVolume(volume);
  const total = fs.statSync(file).size;
  return new Promise((resolve, reject) => {
    const child = spawnFn('docker', ['run', '--rm', '-i', '-v', `${volume}:/to`, '--entrypoint', 'sh', HELPER_IMAGE, '-c', RESTORE_SCRIPT], { windowsHide: true });
    const input = fs.createReadStream(file);
    const report = throttle(onProgress);
    let bytes = 0;
    let stdout = '';
    let stderr = '';
    input.on('data', (chunk) => {
      bytes += chunk.length;
      report({ bytes, total });
    });
    input.on('error', (err) => {
      stderr += `Could not read the backup file: ${err.message}\n`;
      child.kill();
    });
    // The container ending early (a broken archive) closes its input: that is reported below, not thrown.
    child.stdin.on('error', () => {});
    input.pipe(child.stdin);
    child.stdout.on('data', (chunk) => {
      stdout += chunk.toString();
    });
    child.stderr.on('data', (chunk) => {
      stderr += chunk.toString();
    });
    child.on('error', (err) => reject(new Error(`Could not run docker: ${err.message}`)));
    child.on('close', (exit) => {
      if (exit === 0 && stdout.includes('PDH_DONE')) {
        report({ bytes: total, total }, true);
        resolve({ ok: true, bytes: total });
        return;
      }
      const why = stderr.split('\n').map((s) => s.trim()).filter(Boolean).slice(-2).join(' ');
      reject(new Error(`The restore did not finish, the volume was not changed. ${why || `Exit code ${exit}`}`.trim()));
    });
  });
}

module.exports = {
  HELPER_IMAGE,
  BACKUP_SCRIPT,
  RESTORE_SCRIPT,
  backupFileName,
  parseBackupName,
  listBackups,
  backupPath,
  volumeExists,
  runningUsers,
  ensureHelper,
  backupVolume,
  restoreVolume,
};
