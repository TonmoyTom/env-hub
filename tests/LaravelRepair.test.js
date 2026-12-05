'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const lr = require('../main/project/laravel-repair');

function fakeLaravel() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lr-'));
  fs.writeFileSync(path.join(dir, 'artisan'), '<?php');
  return dir;
}

test('the missing storage and bootstrap/cache folders are made, existing ones are left alone', () => {
  const dir = fakeLaravel();
  try {
    fs.mkdirSync(path.join(dir, 'storage', 'logs'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'storage', 'logs', 'laravel.log'), 'keep me');
    const made = lr.ensureLaravelDirs(dir);
    assert.ok(made.includes('storage/framework/views'));
    assert.ok(made.includes('bootstrap/cache'));
    assert.ok(!made.includes('storage/logs'));
    assert.strictEqual(fs.readFileSync(path.join(dir, 'storage', 'logs', 'laravel.log'), 'utf8'), 'keep me');
    assert.deepStrictEqual(lr.ensureLaravelDirs(dir), [], 'a second run makes nothing');
    const notLaravel = fs.mkdtempSync(path.join(os.tmpdir(), 'lr-'));
    assert.deepStrictEqual(lr.ensureLaravelDirs(notLaravel), [], 'a folder without artisan is never touched');
    assert.deepStrictEqual(fs.readdirSync(notLaravel), []);
    fs.rmSync(notLaravel, { recursive: true, force: true });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Laravel storage problems are recognised in log text', () => {
  assert.ok(lr.laravelStorageProblem('RuntimeException\n\n  View path not found.'));
  assert.ok(lr.laravelStorageProblem('The stream or file "/var/www/html/storage/logs/laravel.log" could not be opened in append mode'));
  assert.ok(lr.laravelStorageProblem('The /var/www/html/bootstrap/cache directory must be present and writable.'));
  assert.ok(lr.laravelStorageProblem('file_put_contents(/var/www/html/storage/framework/views/abc.php): Failed to open stream'));
  assert.ok(!lr.laravelStorageProblem('GET /login 200'));
});

test('repair: folders, old caches, then optimize:clear in the running php container', async () => {
  const dir = fakeLaravel();
  try {
    fs.mkdirSync(path.join(dir, 'bootstrap', 'cache'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'bootstrap', 'cache', 'config.php'), "<?php return ['view' => ['compiled' => false]];");
    fs.writeFileSync(path.join(dir, 'bootstrap', 'cache', 'packages.php'), '<?php return [];');
    const calls = [];
    const run = async (args) => {
      calls.push(args);
      if (args[0] === 'inspect') return { ok: true, stdout: 'true\n', stderr: '' };
      return { ok: true, stdout: '   INFO  Clearing cached bootstrap files.\n  views ... DONE\n', stderr: '' };
    };
    const res = await lr.repairLaravel({ folder: dir, container: 'envhub-shop-php', run });
    assert.strictEqual(res.ok, true);
    assert.strictEqual(res.ran, true);
    assert.deepStrictEqual(res.removed, ['bootstrap/cache/config.php']);
    assert.ok(fs.existsSync(path.join(dir, 'bootstrap', 'cache', 'packages.php')), 'only the caches with old paths go');
    assert.ok(fs.existsSync(path.join(dir, 'storage', 'framework', 'views')));
    assert.deepStrictEqual(calls[1].slice(0, 4), ['exec', '-w', '/var/www/html', 'envhub-shop-php']);
    assert.match(calls[1].at(-1), /php artisan optimize:clear/);
    assert.match(res.output, /views \.\.\. DONE/);

    const stopped = await lr.repairLaravel({ folder: dir, container: 'envhub-shop-php', run: async () => ({ ok: true, stdout: 'false\n', stderr: '' }) });
    assert.deepStrictEqual([stopped.ok, stopped.ran], [true, false], 'a stopped project still gets its folders');
    await assert.rejects(() => lr.repairLaravel({ folder: os.tmpdir(), container: 'x', run }), /not a Laravel project/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
