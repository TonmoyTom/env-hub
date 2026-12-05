'use strict';

// Import and export of a SQL database (MySQL, MariaDB, PostgreSQL) through `docker exec`, without the upload
// limits of phpMyAdmin. The file streams through this process into the database client in the container, so
// a dump of several GB works. A .sql.gz is unpacked here (zlib), so the container needs no gzip.
// The root password never leaves the container: the scripts read it from the container's own environment
// (MYSQL_ROOT_PASSWORD, MARIADB_ROOT_PASSWORD, POSTGRES_PASSWORD). The database name is passed as "$1",
// never put into the script text, and it is checked against DB_NAME_RE first.

const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const { spawn } = require('child_process');
const { runDocker, firstLine, trackChild } = require('./exec');

const DB_NAME_RE = /^[A-Za-z0-9_][A-Za-z0-9_$-]{0,63}$/;
const CONTAINER_RE = /^[a-z0-9][a-z0-9_.-]{0,127}$/;
const SYSTEM_DBS = new Set(['information_schema', 'mysql', 'performance_schema', 'sys', 'postgres', 'template0', 'template1']);
const PROGRESS_MS = 300;

// Faster big imports: one transaction, no checks while loading (the same settings mysqldump --opt files use).
const MYSQL_BEFORE = 'SET autocommit=0;\nSET unique_checks=0;\nSET foreign_key_checks=0;\n';
const MYSQL_AFTER = '\nCOMMIT;\nSET unique_checks=1;\nSET foreign_key_checks=1;\n';

const MYSQL_ENV = 'export MYSQL_PWD="${MYSQL_ROOT_PASSWORD:-$MARIADB_ROOT_PASSWORD}"; C=$(command -v mysql || command -v mariadb)';
const PG_ENV = 'export PGPASSWORD="$POSTGRES_PASSWORD"; U="${POSTGRES_USER:-postgres}"';

const SCRIPTS = {
  mysql: {
    list: `${MYSQL_ENV}; "$C" -uroot -N -e "SHOW DATABASES"`,
    // \\` is a backtick for the shell inside double quotes. $1 is a checked name.
    import: `${MYSQL_ENV}; if [ "$2" = reset ]; then "$C" -uroot -e "DROP DATABASE IF EXISTS \\\`$1\\\`" || exit 1; fi; "$C" -uroot -e "CREATE DATABASE IF NOT EXISTS \\\`$1\\\`" && "$C" -uroot --default-character-set=utf8mb4 --max-allowed-packet=1G "$1"`,
    export: `${MYSQL_ENV}; D=$(command -v mysqldump || command -v mariadb-dump); "$D" -uroot --single-transaction --quick --routines --triggers --default-character-set=utf8mb4 "$1"`,
  },
  postgres: {
    list: `${PG_ENV}; psql -U "$U" -d postgres -Atc "SELECT datname FROM pg_database WHERE NOT datistemplate"`,
    import: `${PG_ENV}; if [ "$2" = reset ]; then dropdb -U "$U" --if-exists "$1" || exit 1; fi; createdb -U "$U" "$1" 2>/dev/null; psql -U "$U" -d "$1" -v ON_ERROR_STOP=1 -q`,
    export: `${PG_ENV}; pg_dump -U "$U" --no-owner "$1"`,
  },
};

// "mysql:8.0", "mariadb:11", "bitnami/postgresql" -> the client family, or null.
function sqlKind(image) {
  const repo = String(image || '').toLowerCase().split(':')[0];
  if (/(^|\/)(mysql|mariadb|percona|percona-server)$/.test(repo)) return 'mysql';
  if (/(^|\/)(postgres|postgresql|postgis|timescaledb|pgvector)$/.test(repo)) return 'postgres';
  return null;
}

function assertDb(name) {
  if (typeof name !== 'string' || !DB_NAME_RE.test(name)) throw new Error('Invalid database name: use letters, digits, _ and -');
  return name;
}

function assertTarget({ container, kind }) {
  if (typeof container !== 'string' || !CONTAINER_RE.test(container)) throw new Error('Invalid container');
  if (!SCRIPTS[kind]) throw new Error('Not a SQL database');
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

// The client's messages, without its warnings about passwords.
function errorText(stderr) {
  return String(stderr || '').split('\n').map((l) => l.trim())
    .filter((l) => l && !/\[Warning\]|^Warning:/i.test(l))
    .slice(-3).join(' ');
}

async function listDatabases(target, run = runDocker) {
  assertTarget(target);
  const res = await run(['exec', target.container, 'sh', '-c', SCRIPTS[target.kind].list]);
  if (!res.ok) throw new Error(errorText(res.stderr) || firstLine(res.stdout) || 'Could not list the databases (is the database running?)');
  return res.stdout.split('\n').map((s) => s.trim()).filter((s) => s && !SYSTEM_DBS.has(s)).sort();
}

// Streams a .sql or .sql.gz file into one database. reset: empty it first. onProgress({ bytes, total }).
function importDatabase({ container, kind, database, file, reset = false, onProgress = () => {}, spawnFn = spawn }) {
  assertTarget({ container, kind });
  assertDb(database);
  const total = fs.statSync(file).size;
  const gz = /\.gz$/i.test(file);
  return new Promise((resolve, reject) => {
    // Cancel kills this client: the database client in the container then gets the end of its input without the
    // final COMMIT, so the rows of the open transaction are rolled back.
    const child = trackChild(spawnFn('docker', ['exec', '-i', container, 'sh', '-c', SCRIPTS[kind].import, 'sh', database, reset ? 'reset' : ''], { windowsHide: true }));
    const input = fs.createReadStream(file);
    const report = throttle(onProgress);
    let bytes = 0;
    let stderr = '';
    let readError = '';
    input.on('data', (chunk) => {
      bytes += chunk.length;
      report({ bytes, total });
    });
    input.on('error', (err) => {
      readError = `Could not read the file: ${err.message}`;
      child.kill();
    });
    child.stdin.on('error', () => {});
    child.stderr.on('data', (chunk) => {
      stderr += chunk.toString();
      if (stderr.length > 20000) stderr = stderr.slice(-20000);
    });
    child.on('error', (err) => reject(new Error(`Could not run docker: ${err.message}`)));
    if (kind === 'mysql') child.stdin.write(MYSQL_BEFORE);
    const source = gz ? input.pipe(zlib.createGunzip()) : input;
    source.on('error', (err) => {
      readError = `The file is not a valid .gz file: ${err.message}`;
      child.kill();
    });
    source.on('end', () => {
      if (kind === 'mysql') child.stdin.write(MYSQL_AFTER);
      child.stdin.end();
    });
    source.pipe(child.stdin, { end: false });
    child.on('close', (code) => {
      if (code === 0 && !readError) {
        report({ bytes: total, total }, true);
        resolve({ ok: true, bytes: total });
        return;
      }
      reject(new Error(readError || errorText(stderr) || `The import stopped (exit code ${code})`));
    });
  });
}

function pad(n) {
  return String(n).padStart(2, '0');
}

function exportFileName(database, date = new Date()) {
  return `${assertDb(database)}--${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}_${pad(date.getHours())}-${pad(date.getMinutes())}-${pad(date.getSeconds())}.sql.gz`;
}

// Writes <dir>/<database>--<time>.sql.gz. onProgress({ bytes }): bytes of SQL dumped so far.
function exportDatabase({ container, kind, database, dir, onProgress = () => {}, spawnFn = spawn, now = new Date() }) {
  assertTarget({ container, kind });
  assertDb(database);
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, exportFileName(database, now));
  const part = `${file}.part`;
  return new Promise((resolve, reject) => {
    const child = trackChild(spawnFn('docker', ['exec', container, 'sh', '-c', SCRIPTS[kind].export, 'sh', database], { windowsHide: true }));
    const gzip = zlib.createGzip({ level: 6 });
    const out = fs.createWriteStream(part);
    const report = throttle(onProgress);
    let bytes = 0;
    let stderr = '';
    let code = null;
    let written = false;
    const finish = () => {
      if (code === null || !written) return;
      if (code === 0) {
        fs.renameSync(part, file);
        report({ bytes }, true);
        resolve({ file, bytes, size: fs.statSync(file).size });
      } else {
        fs.rmSync(part, { force: true });
        reject(new Error(errorText(stderr) || `The export stopped (exit code ${code})`));
      }
    };
    child.stdout.on('data', (chunk) => {
      bytes += chunk.length;
      report({ bytes });
    });
    child.stderr.on('data', (chunk) => {
      stderr += chunk.toString();
    });
    child.stdout.pipe(gzip).pipe(out);
    out.on('finish', () => {
      written = true;
      finish();
    });
    child.on('error', (err) => {
      out.destroy();
      fs.rmSync(part, { force: true });
      reject(new Error(`Could not run docker: ${err.message}`));
    });
    child.on('close', (exit) => {
      code = exit === null ? -1 : exit;
      finish();
    });
  });
}

// Exports and dumps in one folder, newest first: [{ file, bytes, at }].
function listDumps(dir) {
  let names = [];
  try {
    names = fs.readdirSync(dir);
  } catch (err) {
    return [];
  }
  return names
    .filter((n) => /\.sql(\.gz)?$/i.test(n))
    .map((file) => {
      const stat = fs.statSync(path.join(dir, file));
      return { file, bytes: stat.size, at: stat.mtime.toISOString() };
    })
    .sort((a, b) => b.at.localeCompare(a.at));
}

module.exports = { sqlKind, listDatabases, importDatabase, exportDatabase, exportFileName, listDumps, SCRIPTS, DB_NAME_RE, MYSQL_BEFORE, MYSQL_AFTER };
