'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const zlib = require('zlib');
const { EventEmitter, once } = require('events');
const { PassThrough, Writable } = require('stream');
const db = require('../main/docker/db-transfer');
const exec = require('../main/docker/exec');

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
  child.killed = false;
  child.kill = () => {
    child.killed = true;
  };
  child.end = (code) => {
    child.stdout.end();
    child.stderr.end();
    setImmediate(() => child.emit('close', code));
  };
  return child;
}

test('which images are SQL databases', () => {
  assert.strictEqual(db.sqlKind('mysql:8.0'), 'mysql');
  assert.strictEqual(db.sqlKind('mariadb:11'), 'mysql');
  assert.strictEqual(db.sqlKind('bitnami/postgresql:16'), 'postgres');
  assert.strictEqual(db.sqlKind('postgres'), 'postgres');
  assert.strictEqual(db.sqlKind('redis:7'), null);
});

test('import: a .sql.gz is unpacked here and loaded in one transaction, the name goes in as $1', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dbt-'));
  try {
    const file = path.join(dir, 'dump.sql.gz');
    fs.writeFileSync(file, zlib.gzipSync('INSERT INTO t VALUES (1);\n'));
    const child = fakeChild();
    let args = null;
    const job = db.importDatabase({ container: 'envhub-shop-mysql', kind: 'mysql', database: 'shop', file, reset: true, spawnFn: (cmd, a) => { args = a; return child; } });
    await once(child.stdin, 'finish');
    const sent = Buffer.concat(child.received).toString();
    assert.ok(sent.startsWith(db.MYSQL_BEFORE));
    assert.ok(sent.includes('INSERT INTO t VALUES (1);'));
    assert.ok(sent.endsWith(db.MYSQL_AFTER));
    assert.deepStrictEqual(args.slice(0, 4), ['exec', '-i', 'envhub-shop-mysql', 'sh']);
    assert.deepStrictEqual(args.slice(-2), ['shop', 'reset']);
    assert.ok(!args[4].includes('shop'), 'the database name is not pasted into the script');
    child.end(0);
    assert.strictEqual((await job).ok, true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('import: the database error is reported, password warnings are left out', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dbt-'));
  try {
    const file = path.join(dir, 'bad.sql');
    fs.writeFileSync(file, 'NOT SQL;\n');
    const child = fakeChild();
    const job = db.importDatabase({ container: 'envhub-shop-mysql', kind: 'mysql', database: 'shop', file, spawnFn: () => child });
    await once(child.stdin, 'finish');
    child.stderr.write('mysql: [Warning] Using a password on the command line interface can be insecure.\nERROR 1064 (42000) at line 4: You have an error in your SQL syntax\n');
    child.end(1);
    await assert.rejects(job, (err) => /ERROR 1064/.test(err.message) && !/Warning/.test(err.message));
    assert.throws(() => db.importDatabase({ container: 'envhub-shop-mysql', kind: 'mysql', database: 'x`; DROP', file }), /Invalid database name/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('export: the dump is gzipped into a .part file and renamed only when it worked', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dbt-'));
  try {
    const child = fakeChild();
    const job = db.exportDatabase({ container: 'envhub-shop-mysql', kind: 'mysql', database: 'shop', dir, now: new Date(2026, 11, 5, 9, 0, 0), spawnFn: () => child });
    child.stdout.write('CREATE TABLE t (id int);\n');
    child.end(0);
    const res = await job;
    assert.strictEqual(path.basename(res.file), 'shop--2026-12-05_09-00-00.sql.gz');
    assert.strictEqual(zlib.gunzipSync(fs.readFileSync(res.file)).toString(), 'CREATE TABLE t (id int);\n');
    assert.deepStrictEqual(db.listDumps(dir).map((d) => d.file), [path.basename(res.file)]);

    const broken = fakeChild();
    const failing = db.exportDatabase({ container: 'envhub-shop-mysql', kind: 'mysql', database: 'shop', dir, now: new Date(2026, 11, 5, 9, 1, 0), spawnFn: () => broken });
    broken.stderr.write("mysqldump: Got error: 1049: Unknown database 'shop'\n");
    broken.end(2);
    await assert.rejects(failing, /Unknown database/);
    assert.deepStrictEqual(fs.readdirSync(dir), [path.basename(res.file)], 'no half file is left');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('jobs: Cancel kills the tracked programs, runs the cleanups, and refuses later docker calls', async () => {
  const child = fakeChild();
  let cleaned = false;
  let later = null;
  const job = exec.runJob('shop', async () => {
    exec.trackChild(child);
    exec.onJobCancel(() => { cleaned = true; });
    await exec.cancelJob('shop');
    assert.strictEqual(exec.jobCancelled(), true);
    later = await exec.runDocker(['ps']);
    return 'done';
  });
  assert.strictEqual(await job, 'done');
  assert.strictEqual(child.killed, true);
  assert.strictEqual(cleaned, true);
  assert.deepStrictEqual([later.ok, later.code], [false, 'CANCELLED']);
  assert.strictEqual(exec.isJobRunning('shop'), false, 'the job is gone when it ends');
  assert.strictEqual(await exec.cancelJob('shop'), false, 'nothing to cancel any more');
  assert.strictEqual(exec.jobCancelled(), false, 'outside a job nothing is cancelled');
});

test('jobs: when Docker stops, every running job is cancelled with the reason', async () => {
  const reasons = [];
  const work = (name) => exec.runJob(name, async () => {
    await new Promise((resolve) => setTimeout(resolve, 30));
    reasons.push([name, exec.jobCancelled(), exec.jobCancelReason()]);
  });
  const a = work('one');
  const b = work('two');
  const cancelled = await exec.cancelAllJobs('Docker stopped');
  await Promise.all([a, b]);
  assert.deepStrictEqual(cancelled.sort(), ['one', 'two']);
  assert.deepStrictEqual(reasons.sort(), [['one', true, 'Docker stopped'], ['two', true, 'Docker stopped']]);
});
