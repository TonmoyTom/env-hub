'use strict';

const { execFile, spawn } = require('child_process');
const { AsyncLocalStorage } = require('async_hooks');

// ---------- Jobs: everything one Start / Apply runs, so the Cancel button can stop all of it ----------
// runJob(name, fn) runs fn with a job in AsyncLocalStorage; every docker program started inside it (also after
// awaits) is tracked. cancelJob(name) kills them, runs the cleanups that were registered (for work that goes on
// inside a container after its docker client is gone), and makes every later docker call in the job fail at once.
const jobStore = new AsyncLocalStorage();
const jobs = new Map();

function runJob(name, fn) {
  const job = { name, cancelled: false, children: new Set(), cleanups: [] };
  jobs.set(name, job);
  return jobStore.run(job, async () => {
    try {
      return await fn();
    } finally {
      if (jobs.get(name) === job) jobs.delete(name);
    }
  });
}

function trackChild(child) {
  const job = jobStore.getStore();
  if (!job || !child) return child;
  if (job.cancelled) {
    child.kill();
    return child;
  }
  job.children.add(child);
  const forget = () => job.children.delete(child);
  child.on('close', forget);
  child.on('error', forget);
  return child;
}

// Work that keeps running after its docker client is killed (docker exec, docker run without -i): how to stop it.
function onJobCancel(cleanup) {
  const job = jobStore.getStore();
  if (!job) return () => {};
  job.cleanups.push(cleanup);
  return () => {
    job.cleanups = job.cleanups.filter((c) => c !== cleanup);
  };
}

function jobCancelled() {
  const job = jobStore.getStore();
  return Boolean(job && job.cancelled);
}

function isJobRunning(name) {
  return jobs.has(name);
}

// Why the job of the current call was cancelled: '' when the user clicked Cancel, else a sentence.
function jobCancelReason() {
  const job = jobStore.getStore();
  return job && job.cancelled ? job.reason || '' : '';
}

async function cancelJob(name, reason = '') {
  const job = jobs.get(name);
  if (!job) return false;
  job.cancelled = true;
  job.reason = reason;
  for (const child of job.children) child.kill();
  const cleanups = job.cleanups.splice(0);
  // Cleanups run outside the job, so their own docker calls are not refused.
  await Promise.all(cleanups.map((cleanup) => Promise.resolve().then(cleanup).catch(() => {})));
  return true;
}

const DEFAULT_TIMEOUT_MS = 15000;
const MAX_BUFFER = 10 * 1024 * 1024;

// Every docker call goes through here.
// Arguments are always an array of strings. No shell is ever involved.
function runDocker(args, options = {}) {
  if (!Array.isArray(args) || args.some((a) => typeof a !== 'string')) {
    throw new TypeError('docker arguments must be an array of strings');
  }

  const timeout = options.timeout || DEFAULT_TIMEOUT_MS;
  if (jobCancelled()) return Promise.resolve({ ok: false, code: 'CANCELLED', stdout: '', stderr: 'Cancelled' });

  return new Promise((resolve) => {
    const child = execFile('docker', args, { timeout, windowsHide: true, maxBuffer: MAX_BUFFER }, (err, stdout, stderr) => {
      const out = String(stdout || '');
      const errText = String(stderr || '');
      if (err) {
        resolve({ ok: false, code: err.code, stdout: out, stderr: errText });
        return;
      }
      resolve({ ok: true, code: 0, stdout: out, stderr: errText });
    });
    trackChild(child);
  });
}

// Runs docker and calls `onLine` for every line it prints, while it runs.
// Progress bars redraw with a carriage return, so those count as line breaks too.
// Resolves with { ok, code, tail } where tail holds the last lines, for error messages.
function streamDocker(args, onLine, options = {}) {
  if (!Array.isArray(args) || args.some((a) => typeof a !== 'string')) {
    throw new TypeError('docker arguments must be an array of strings');
  }

  if (jobCancelled()) return Promise.resolve({ ok: false, code: 'CANCELLED', tail: ['Cancelled'] });

  return new Promise((resolve) => {
    const child = trackChild(spawn('docker', args, {
      windowsHide: true,
      env: { ...process.env, ...(options.env || {}) },
    }));

    const tail = [];
    const pending = { out: '', err: '' };

    function handle(line) {
      const text = line.trim();
      if (!text) return;
      tail.push(text);
      if (tail.length > 30) tail.shift();
      onLine(text);
    }

    function feed(kind, chunk) {
      pending[kind] += chunk.toString();
      const parts = pending[kind].split(/\r\n|\n|\r/);
      pending[kind] = parts.pop();
      parts.forEach(handle);
    }

    const timer = setTimeout(() => child.kill(), options.timeout || DEFAULT_TIMEOUT_MS);

    child.stdout.on('data', (chunk) => feed('out', chunk));
    child.stderr.on('data', (chunk) => feed('err', chunk));

    child.on('error', (err) => {
      clearTimeout(timer);
      resolve({ ok: false, code: err.code, tail: [String(err.message)] });
    });

    child.on('close', (code) => {
      clearTimeout(timer);
      handle(pending.out);
      handle(pending.err);
      resolve({ ok: code === 0, code, tail });
    });
  });
}

function firstLine(text) {
  return String(text || '').split('\n').find((line) => line.trim()) || '';
}

// Every running job, for example when Docker itself stopped. Returns the names that were cancelled.
async function cancelAllJobs(reason) {
  const names = [...jobs.keys()];
  await Promise.all(names.map((name) => cancelJob(name, reason)));
  return names;
}

module.exports = { runDocker, streamDocker, firstLine, runJob, cancelJob, cancelAllJobs, jobCancelled, jobCancelReason, trackChild, onJobCancel, isJobRunning };
