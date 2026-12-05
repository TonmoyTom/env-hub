'use strict';

// Laravel needs a few folders under storage/ and bootstrap/cache to exist and be writable. A fresh git clone
// often has none of them (.gitignore leaves them out), and a config cache made while they were missing keeps
// a broken path ("View path not found"). This file makes the folders, removes stale caches, and runs
// `php artisan optimize:clear` in the php container.

const fs = require('fs');
const path = require('path');
const { runDocker, firstLine } = require('../docker/exec');

const LARAVEL_DIRS = [
  'storage/app/public',
  'storage/framework/cache/data',
  'storage/framework/sessions',
  'storage/framework/testing',
  'storage/framework/views',
  'storage/logs',
  'bootstrap/cache',
];

// Cached files that keep old paths and settings. Laravel makes them again when it needs them.
const STALE_CACHES = ['bootstrap/cache/config.php', 'bootstrap/cache/routes-v7.php', 'bootstrap/cache/routes.php', 'bootstrap/cache/events.php'];

// What Laravel prints when these folders are missing or cannot be written. Used to offer the fix.
const STORAGE_PROBLEMS = [
  /View path not found/i,
  /Please provide a valid cache path/i,
  /storage[\\/]logs[\\/]laravel\.log" could not be opened/i,
  /bootstrap[\\/]cache directory must be present and writable/i,
  /(failed to open stream|Failed to open stream): (Permission denied|No such file or directory)[^\n]*storage[\\/]/i,
  /file_put_contents\([^)]*storage[\\/]framework/i,
];

function isLaravelFolder(folder) {
  return Boolean(folder) && fs.existsSync(path.join(folder, 'artisan'));
}

// Makes the folders that are missing. Returns the ones it made. Nothing is ever deleted here.
function ensureLaravelDirs(folder) {
  if (!isLaravelFolder(folder)) return [];
  const made = [];
  for (const dir of LARAVEL_DIRS) {
    const full = path.join(folder, ...dir.split('/'));
    if (fs.existsSync(full)) continue;
    fs.mkdirSync(full, { recursive: true });
    made.push(dir);
  }
  return made;
}

function removeStaleCaches(folder) {
  const removed = [];
  for (const file of STALE_CACHES) {
    const full = path.join(folder, ...file.split('/'));
    if (fs.existsSync(full)) {
      fs.rmSync(full, { force: true });
      removed.push(file);
    }
  }
  return removed;
}

function laravelStorageProblem(text) {
  return STORAGE_PROBLEMS.some((re) => re.test(String(text || '')));
}

// The whole fix. `container` is the php container; when it runs, permissions are opened up for the web server
// and `php artisan optimize:clear` runs there. Returns what was done, for the message in the window.
async function repairLaravel({ folder, container, run = runDocker }) {
  if (!isLaravelFolder(folder)) throw new Error('This folder has no artisan file, so it is not a Laravel project');
  const created = ensureLaravelDirs(folder);
  const removed = removeStaleCaches(folder);
  const state = await run(['inspect', '--format', '{{.State.Running}}', container]);
  const running = state.ok && state.stdout.trim() === 'true';
  if (!running) return { ok: true, created, removed, ran: false, output: '' };
  const res = await run([
    'exec', '-w', '/var/www/html', container, 'sh', '-c',
    'chmod -R ug+rwX storage bootstrap/cache 2>/dev/null; php artisan optimize:clear 2>&1',
  ], { timeout: 120000 });
  const output = `${res.stdout || ''}${res.stderr || ''}`.trim();
  return {
    ok: res.ok,
    created,
    removed,
    ran: true,
    output: output.split('\n').slice(-20).join('\n'),
    error: res.ok ? '' : firstLine(res.stderr) || firstLine(res.stdout) || 'php artisan optimize:clear failed',
  };
}

module.exports = { LARAVEL_DIRS, STALE_CACHES, ensureLaravelDirs, removeStaleCaches, laravelStorageProblem, repairLaravel, isLaravelFolder };
