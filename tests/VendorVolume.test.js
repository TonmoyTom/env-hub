'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { laravelProject } = require('../main/stacks/laravel');
const { generateCompose } = require('../main/compose/generate');
const { applyServiceEdit, describeForEdit } = require('../main/stacks/edit');
const { describeVolumes } = require('../main/stacks/volumes');
const { vendorPlan, lockHash, syncVendorVolume, copyVendorWithTar, folderSize } = require('../main/project/vendor-volume');
const { EventEmitter } = require('events');
const { PassThrough } = require('stream');

// A stand-in for a spawned program: `output` comes out of stdout, then it closes with `code`.
// With `error`, it fails to start (like a missing tar).
function fakeChild({ output = '', code = 0, error = null } = {}) {
  const child = new EventEmitter();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.stdin = new PassThrough();
  child.kill = () => {};
  setImmediate(() => {
    if (error) {
      child.emit('error', error);
      return;
    }
    child.stdout.end(output);
    child.stderr.end();
    child.stdout.on('end', () => setImmediate(() => child.emit('close', code)));
    child.stdout.resume();
  });
  return child;
}

const FOLDER = path.resolve('/projects/shop');
const base = { name: 'shop', stack: 'laravel', phpVersion: '8.3', folder: FOLDER, options: { mysql: true } };

function phpOf(project) {
  return project.services.find((s) => s.name === 'php');
}

test('vendor volume: off by default, on only for the PHP service', () => {
  assert.strictEqual(phpOf(laravelProject(base)).dataVolumes, undefined);

  const project = laravelProject({ ...base, vendorVolume: true });
  assert.deepStrictEqual(phpOf(project).dataVolumes, [{ name: 'vendor', target: '/var/www/html/vendor' }]);
  assert.strictEqual(project.services.find((s) => s.name === 'nginx').dataVolumes, undefined);

  const compose = generateCompose(project);
  assert.ok(compose.volumes['envhub-shop-php-vendor']);
  assert.ok(compose.services.php.volumes.some((v) => v.type === 'volume' && v.target === '/var/www/html/vendor'));
});

test('vendor volume: the Volumes tab lists it as installed packages', () => {
  const list = describeVolumes(laravelProject({ ...base, vendorVolume: true }), 'shop').volumes;
  const vendor = list.find((v) => v.name === 'envhub-shop-php-vendor');
  assert.strictEqual(vendor.kind, 'cache');
});

test('vendor volume: saved for Laravel on Windows and Mac, never on Linux or another stack', () => {
  assert.strictEqual(applyServiceEdit(base, { vendorVolume: true }, 'win32').vendorVolume, true);
  assert.strictEqual(applyServiceEdit(base, { vendorVolume: true }, 'darwin').vendorVolume, true);
  assert.strictEqual(applyServiceEdit(base, { vendorVolume: true }, 'linux').vendorVolume, undefined);
  // A form that does not send the field keeps the saved choice; false turns it off.
  assert.strictEqual(applyServiceEdit({ ...base, vendorVolume: true }, {}, 'win32').vendorVolume, true);
  assert.strictEqual(applyServiceEdit({ ...base, vendorVolume: true }, { vendorVolume: false }, 'win32').vendorVolume, undefined);

  const node = { name: 'web', stack: 'nextjs', nodeVersion: '22', folder: FOLDER };
  assert.strictEqual(applyServiceEdit(node, { vendorVolume: true }, 'win32').vendorVolume, undefined);

  assert.strictEqual(describeForEdit({ ...base, vendorVolume: true }, 'win32').php.vendorVolume, true);
  assert.strictEqual(describeForEdit(base, 'win32').php.vendorVolumeAvailable, true);
  assert.strictEqual(describeForEdit(base, 'linux').php.vendorVolumeAvailable, false);
});

test('vendor volume: what to do when the project starts', () => {
  // An empty volume is filled from the project folder, or with composer when there is no vendor folder.
  assert.strictEqual(vendorPlan({ hasAutoload: false, stamp: '', lock: 'a', hostHasVendor: true }), 'copy');
  assert.strictEqual(vendorPlan({ hasAutoload: false, stamp: '', lock: 'a', hostHasVendor: false }), 'install');
  // A filled volume is left alone until composer.lock changes.
  assert.strictEqual(vendorPlan({ hasAutoload: true, stamp: 'a', lock: 'a', hostHasVendor: true }), 'none');
  assert.strictEqual(vendorPlan({ hasAutoload: true, stamp: 'a', lock: 'b', hostHasVendor: true }), 'install');
  assert.strictEqual(vendorPlan({ hasAutoload: true, stamp: '', lock: '', hostHasVendor: true }), 'none');
});

test('vendor volume: the first start copies vendor once, the next start does nothing', async () => {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'envhub-vendor-'));
  try {
    fs.mkdirSync(path.join(folder, 'vendor'));
    fs.writeFileSync(path.join(folder, 'vendor', 'autoload.php'), '<?php');
    fs.writeFileSync(path.join(folder, 'composer.lock'), '{"packages":[]}');
    const lock = lockHash(folder);
    assert.match(lock, /^[0-9a-f]{16}$/);

    let filled = false;
    const streamed = [];
    const ran = [];
    const run = async (args) => {
      ran.push(args);
      const script = args[4] || '';
      if (script.includes('echo autoload=yes')) return { ok: true, stdout: filled ? `autoload=yes\nstamp=${lock}\n` : 'stamp=\n', stderr: '' };
      return { ok: true, stdout: '', stderr: '' };
    };
    // The first start tries composer install in the container (here it fails: no network), then copies.
    let composerWorks = false;
    const stream = async (args) => {
      streamed.push(args);
      if (args.includes('composer') && !composerWorks) return { ok: false, tail: ['Could not resolve host: repo.packagist.org'] };
      filled = true;
      return { ok: true, tail: [] };
    };

    // No tar here: the fast copy fails at once, and the copy through the shared folder is used.
    const noTar = () => fakeChild({ error: Object.assign(new Error('spawn tar ENOENT'), { code: 'ENOENT' }) });
    const first = await syncVendorVolume({ projectName: 'shop', folder, run, stream, spawnFn: noTar });
    assert.deepStrictEqual(first, { ok: true, action: 'copy' });
    assert.strictEqual(streamed.length, 2);
    assert.ok(streamed[0].includes('composer'), 'composer install is tried first');
    assert.ok(streamed[1].includes(`type=bind,source=${path.join(folder, 'vendor')},target=/src,readonly`));
    assert.ok(streamed[1].includes('type=volume,source=envhub-shop-php-vendor,target=/dst'));
    assert.ok(streamed[1].includes('envhub-shop-php-vendor-copy'), 'the helper has a name, so Cancel can remove it');
    composerWorks = true;
    // The fingerprint of composer.lock is passed as an argument, not pasted into the shell text.
    assert.strictEqual(ran[ran.length - 1][ran[ran.length - 1].length - 1], lock);

    const second = await syncVendorVolume({ projectName: 'shop', folder, run, stream });
    assert.deepStrictEqual(second, { ok: true, action: 'none' });
    assert.strictEqual(streamed.length, 2);

    // composer.lock changed (git pull): composer install runs inside the PHP container.
    fs.writeFileSync(path.join(folder, 'composer.lock'), '{"packages":[1]}');
    const third = await syncVendorVolume({ projectName: 'shop', folder, run, stream });
    assert.strictEqual(third.action, 'install');
    assert.deepStrictEqual(streamed[2].slice(-5), ['composer', 'install', '--no-interaction', '--prefer-dist', '--no-progress']);
  } finally {
    fs.rmSync(folder, { recursive: true, force: true });
  }
});

test('vendor volume: the fast copy streams vendor with tar into the volume and reports progress', async () => {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'envhub-vendor-'));
  try {
    fs.mkdirSync(path.join(folder, 'vendor', 'laravel'), { recursive: true });
    fs.writeFileSync(path.join(folder, 'vendor', 'autoload.php'), '<?php');
    fs.writeFileSync(path.join(folder, 'vendor', 'laravel', 'big.php'), 'x'.repeat(5000));
    const spawned = [];
    const spawnFn = (command, args) => {
      spawned.push([command, ...args]);
      return fakeChild({ output: command === 'tar' ? 'y'.repeat(6000) : '', code: 0 });
    };
    const res = await copyVendorWithTar({
      hostVendor: path.join(folder, 'vendor'),
      volume: 'envhub-shop-php-vendor',
      image: 'envhub-shop-php',
      log: () => {},
      progress: (fraction, text) => { spawned.lastProgress = [fraction, text]; },
      total: await folderSize(path.join(folder, 'vendor')),
      spawnFn,
    });
    assert.deepStrictEqual(res, { ok: true });
    assert.deepStrictEqual(spawned[0], ['tar', '-cf', '-', '-C', path.join(folder, 'vendor'), '.']);
    assert.ok(spawned[1].includes('type=volume,source=envhub-shop-php-vendor,target=/dst'));
    assert.strictEqual(spawned[1][spawned[1].length - 1], 'tar -xf - -C /dst');
    assert.strictEqual(spawned.lastProgress[0], 1);
    const size = await folderSize(path.join(folder, 'vendor'));
    assert.deepStrictEqual(size, { bytes: 5005, files: 2 });
  } finally {
    fs.rmSync(folder, { recursive: true, force: true });
  }
});

test('vendor volume: a failed copy is reported, with the last lines Docker printed', async () => {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'envhub-vendor-'));
  try {
    const res = await syncVendorVolume({
      projectName: 'shop',
      folder,
      run: async () => ({ ok: true, stdout: 'stamp=\n', stderr: '' }),
      stream: async () => ({ ok: false, tail: ['no network'] }),
    });
    assert.strictEqual(res.ok, false);
    assert.match(res.error, /composer install failed: no network/);
  } finally {
    fs.rmSync(folder, { recursive: true, force: true });
  }
});

test('composer is not blocked by security advisories in the PHP container (old Laravel projects)', () => {
  const env = phpOf(laravelProject(base)).env;
  assert.strictEqual(env.COMPOSER_NO_BLOCKING, '1');
  assert.strictEqual(env.COMPOSER_NO_SECURITY_BLOCKING, '1');
  // The container still gets the php.ini hash, and the compose file accepts the variables.
  assert.ok(env.ENVHUB_PHP_INI);
  assert.strictEqual(generateCompose(laravelProject(base)).services.php.environment.COMPOSER_NO_BLOCKING, '1');
});

test('composer hints: the common failures get a plain sentence, an unknown one gets none', () => {
  const { composerHint } = require('../main/project/composer-hints');
  assert.match(composerHint(['x', 'but these were not loaded, because they are affected by security advisories']), /known security problems/);
  assert.match(composerHint('your php version (8.4.27) does not satisfy that requirement.'), /too old for PHP 8\.4\.27/);
  assert.match(composerHint(['laravel/framework replaces illuminate/support and thus cannot coexist with it.']), /new Laravel version/);
  assert.match(composerHint('Allowed memory size of 1610612736 bytes exhausted'), /COMPOSER_MEMORY_LIMIT/);
  assert.strictEqual(composerHint(['something else']), '');
  assert.strictEqual(composerHint(undefined), '');
});

test('vendor volume: composer output moves the progress bar', () => {
  const { composerProgress } = require('../main/project/vendor-volume');
  const read = composerProgress();
  assert.strictEqual(read('Installing dependencies from lock file (including require-dev)'), null);
  assert.strictEqual(read('Package operations: 2 installs, 0 updates, 0 removals').fraction, 0);
  assert.deepStrictEqual(read('- Downloading a/b (1.0.0)'), { fraction: 0.225, text: 'Downloading packages: 1 of 2' });
  read('- Downloading c/d (1.0.0)');
  read('- Installing a/b (1.0.0): Extracting archive');
  assert.deepStrictEqual(read('- Installing c/d (1.0.0): Extracting archive'), { fraction: 0.9, text: 'Installing packages: 2 of 2' });
  assert.strictEqual(read('Generating optimized autoload files').fraction, 0.92);
  assert.strictEqual(read('> @php artisan package:discover --ansi').fraction, 0.96);
});
