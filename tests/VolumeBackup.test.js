'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { EventEmitter, once } = require('events');
const { PassThrough, Writable } = require('stream');
const vb = require('../main/docker/volume-backup');

function tempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'vb-'));
}

// A fake `docker run` child: what it prints and how it ends is set by the test.
function fakeChild() {
  const child = new EventEmitter();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.received = [];
  child.stdin = new Writable({
    write(chunk, enc, done) {
      child.received.push(chunk);
      done();
    },
  });
  child.kill = () => {};
  child.end = (code) => {
    child.stdout.end();
    child.stderr.end();
    setImmediate(() => child.emit('close', code));
  };
  return child;
}

test('backup file names carry the volume and the local time, and are read back', () => {
  const name = vb.backupFileName('envhub-shop-mysql-data', new Date(2026, 10, 25, 9, 5, 3));
  assert.strictEqual(name, 'envhub-shop-mysql-data--2026-11-25_09-05-03.tar.gz');
  const info = vb.parseBackupName(name);
  assert.strictEqual(info.volume, 'envhub-shop-mysql-data');
  assert.strictEqual(new Date(info.at).getHours(), 9);
  assert.strictEqual(vb.parseBackupName('a--b--2026-11-25_09-05-03.tar.gz').volume, 'a--b');
  assert.strictEqual(vb.parseBackupName('notes.txt'), null);
  assert.throws(() => vb.backupFileName('bad name'), /Invalid volume/);
});

test('listBackups: only backup files, newest first; backupPath refuses paths', () => {
  const dir = tempDir();
  try {
    fs.writeFileSync(path.join(dir, 'shop-data--2026-01-01_10-00-00.tar.gz'), 'a');
    fs.writeFileSync(path.join(dir, 'shop-data--2026-03-01_10-00-00.tar.gz'), 'bb');
    fs.writeFileSync(path.join(dir, 'readme.txt'), 'x');
    fs.writeFileSync(path.join(dir, 'shop-data--2026-04-01_10-00-00.tar.gz.part'), 'x');
    const list = vb.listBackups(dir);
    assert.deepStrictEqual(list.map((b) => [b.file, b.bytes]), [['shop-data--2026-03-01_10-00-00.tar.gz', 2], ['shop-data--2026-01-01_10-00-00.tar.gz', 1]]);
    assert.deepStrictEqual(vb.listBackups(path.join(dir, 'missing')), []);
    assert.strictEqual(vb.backupPath(dir, list[0].file), path.join(dir, list[0].file));
    assert.throws(() => vb.backupPath(dir, '../shop-data--2026-03-01_10-00-00.tar.gz'), /Invalid backup/);
    assert.throws(() => vb.backupPath(dir, 'readme.txt'), /Invalid backup/);
    assert.throws(() => vb.backupPath(dir, 'shop-data--2026-05-01_10-00-00.tar.gz'), /not there/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('backup streams the archive into a .part file, counts files, and renames it when done', async () => {
  const dir = tempDir();
  try {
    const child = fakeChild();
    let args = null;
    const progress = [];
    const job = vb.backupVolume({
      volume: 'shop-data', dir, now: new Date(2026, 0, 2, 3, 4, 5), onProgress: (p) => progress.push(p),
      spawnFn: (cmd, a) => {
        args = a;
        return child;
      },
    });
    assert.deepStrictEqual(args.slice(0, 4), ['run', '--rm', '-v', 'shop-data:/from:ro'], 'the volume is mounted read-only');
    child.stderr.write('PDH_TOTAL 2\n./\n./a\n./b\n');
    child.stdout.write(Buffer.from('ARCHIVE'));
    child.end(0);
    const res = await job;
    assert.strictEqual(path.basename(res.file), 'shop-data--2026-01-02_03-04-05.tar.gz');
    assert.strictEqual(fs.readFileSync(res.file, 'utf8'), 'ARCHIVE');
    assert.deepStrictEqual(progress.at(-1), { files: 2, total: 2, bytes: 7 });
    assert.deepStrictEqual(fs.readdirSync(dir), [path.basename(res.file)], 'no .part file is left');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a failed backup leaves no file behind and says why', async () => {
  const dir = tempDir();
  try {
    const child = fakeChild();
    const job = vb.backupVolume({ volume: 'shop-data', dir, spawnFn: () => child });
    child.stderr.write('docker: Error response from daemon: no such volume\n');
    child.end(125);
    await assert.rejects(job, /no such volume/);
    assert.deepStrictEqual(fs.readdirSync(dir), []);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('restore sends the file to the helper and only succeeds when the swap finished', async () => {
  const dir = tempDir();
  try {
    const file = path.join(dir, 'b.tar.gz');
    fs.writeFileSync(file, 'ARCHIVE-BYTES');
    const child = fakeChild();
    let args = null;
    const job = vb.restoreVolume({ volume: 'shop-data', file, spawnFn: (cmd, a) => { args = a; return child; } });
    assert.ok(args.includes('-i') && args.includes('shop-data:/to'));
    assert.match(args.at(-1), /tar --numeric-owner -xzf - -C "\$T"[\s\S]*find \/to -mindepth 1 -maxdepth 1 ! -name \.pdh-restore -exec rm -rf/, 'unpacks first, then removes the old data');
    await once(child.stdin, 'finish');
    assert.strictEqual(Buffer.concat(child.received).toString(), 'ARCHIVE-BYTES');
    child.stdout.write('PDH_DONE\n');
    child.end(0);
    assert.deepStrictEqual(await job, { ok: true, bytes: 13 });

    const broken = fakeChild();
    const failing = vb.restoreVolume({ volume: 'shop-data', file, spawnFn: () => broken });
    broken.stderr.write('tar: invalid magic\n');
    broken.end(1);
    await assert.rejects(failing, /volume was not changed\. tar: invalid magic/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('running users and volume checks use docker with the volume name only', async () => {
  const calls = [];
  const run = async (args) => {
    calls.push(args);
    return { ok: true, stdout: 'envhub-shop-mysql\n', stderr: '' };
  };
  assert.deepStrictEqual(await vb.runningUsers('envhub-shop-mysql-data', run), ['envhub-shop-mysql']);
  assert.deepStrictEqual(calls[0], ['ps', '--filter', 'volume=envhub-shop-mysql-data', '--format', '{{.Names}}']);
  await assert.rejects(() => vb.runningUsers('x; rm -rf /', run), /Invalid volume/);
});

test('deleting a project volume removes only the containers of that project first, and refuses a shared one', async () => {
  const { removeProjectVolume } = require('../main/docker/containers');
  const calls = [];
  const fake = (all, ours) => async (args) => {
    calls.push(args);
    if (args[0] === 'ps') return { ok: true, stdout: `${(args.length > 6 ? ours : all).join('\n')}\n`, stderr: '' };
    return { ok: true, stdout: '', stderr: '' };
  };
  const res = await removeProjectVolume('shop', 'envhub-shop-mysql-data', fake(['aaaaaaaaaaaa'], ['aaaaaaaaaaaa']));
  assert.deepStrictEqual(res, { ok: true, removedContainers: 1 });
  assert.deepStrictEqual(calls.slice(-2), [['rm', '-f', 'aaaaaaaaaaaa'], ['volume', 'rm', 'envhub-shop-mysql-data']]);
  calls.length = 0;
  await assert.rejects(() => removeProjectVolume('shop', 'shared', fake(['aaaaaaaaaaaa', 'bbbbbbbbbbbb'], ['aaaaaaaaaaaa'])), /Another container/);
  assert.ok(!calls.some((a) => a[0] === 'rm' || a[0] === 'volume'), 'nothing is removed when another app uses it');
  await assert.rejects(() => removeProjectVolume('shop', '-f', fake([], [])), /Invalid volume/);
});

test('Clean up Docker removes the project containers, the picked volumes and images, and tolerates missing ones', async () => {
  const { purgeProject } = require('../main/docker/containers');
  const calls = [];
  const run = async (args) => {
    calls.push(args);
    if (args[0] === 'ps') return { ok: true, stdout: 'aaaaaaaaaaaa\n', stderr: '' };
    if (args[0] === 'volume' && args[2] === 'gone') return { ok: false, stdout: '', stderr: 'Error: No such volume: gone' };
    return { ok: true, stdout: '', stderr: '' };
  };
  const res = await purgeProject('shop', { volumes: ['envhub-shop-php-vendor', 'gone'], images: ['envhub-shop-php'] }, run);
  assert.deepStrictEqual(res, { ok: true, containers: 1, volumes: ['envhub-shop-php-vendor'], images: ['envhub-shop-php'], failed: [] });
  assert.ok(calls[0].includes('label=com.envhub.project=shop'), 'only this project is found');
  assert.deepStrictEqual(calls[1], ['rm', '-f', '-v', 'aaaaaaaaaaaa']);
  assert.deepStrictEqual(calls.at(-1), ['network', 'rm', 'envhub-shop_default']);
  await assert.rejects(() => purgeProject('shop', { volumes: ['-f'] }, run), /Invalid volume/);
  await assert.rejects(() => purgeProject('shop', { images: ['x; rm'] }, run), /Invalid image/);
});
