'use strict';

// What a Laravel project's packages need from PHP, read from composer.lock (and composer.json):
//   - the PHP extensions (ext-exif, ext-gd ...), so missing ones can be added to the PHP image before
//     `composer install` fails on them;
//   - which PHP versions every installed package allows, so a version that is too new or too old is caught
//     before the image is built, with the packages that block it named.
// Only reads files. Composer's version rules are covered as far as packages use them in practice:
// ||, |, AND by space or comma, ranges "A - B", ^, ~, >=, >, <=, <, !=, *, 8.1.*, exact versions.

const fs = require('fs');
const path = require('path');
const { EXTENSIONS, normalizeExtensions } = require('../stacks/php-extensions');

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (err) {
    return null;
  }
}

// [{ name, require }] of every package composer install puts in vendor (dev packages too: it installs them).
function lockedPackages(folder) {
  const lock = readJson(path.join(folder, 'composer.lock'));
  if (!lock) return [];
  return [...(lock.packages || []), ...(lock['packages-dev'] || [])]
    .filter((p) => p && typeof p.name === 'string')
    .map((p) => ({ name: p.name, version: p.version || '', require: p.require || {} }));
}

// Extension names without "ext-" (exif, gd ...) that composer.lock or composer.json ask for. Sorted.
function neededExtensions(folder) {
  const names = new Set();
  const add = (req) => {
    for (const key of Object.keys(req || {})) {
      const m = /^ext-([a-z0-9_]+)$/i.exec(key);
      if (m) names.add(m[1].toLowerCase());
    }
  };
  for (const pkg of lockedPackages(folder)) add(pkg.require);
  const json = readJson(path.join(folder, 'composer.json'));
  if (json) {
    add(json.require);
    add(json['require-dev']);
  }
  return [...names].sort();
}

// The extensions the packages need that the PHP image can add and that are not chosen yet.
// Names that are not in the list of stacks/php-extensions.js are part of the PHP image already, or not offered.
function missingExtensions(folder, chosen = []) {
  const have = new Set(chosen);
  return neededExtensions(folder).filter((name) => Object.prototype.hasOwnProperty.call(EXTENSIONS, name) && !have.has(name));
}

// The chosen extensions plus the needed ones, in the order of the list.
function withNeededExtensions(folder, chosen = []) {
  return normalizeExtensions([...chosen, ...missingExtensions(folder, chosen)]);
}

// "8.4.1" -> [8, 4, 1]. Missing parts are 0.
function parts(text) {
  const nums = String(text).replace(/^v/i, '').split('.').map((n) => Number.parseInt(n, 10));
  return [nums[0] || 0, nums[1] || 0, nums[2] || 0];
}

function compare(a, b) {
  for (let i = 0; i < 3; i += 1) {
    if (a[i] !== b[i]) return a[i] < b[i] ? -1 : 1;
  }
  return 0;
}

// How many numbers were written ("8.1" -> 2): ^ and ~ and wildcards depend on it.
function precision(text) {
  return String(text).replace(/^v/i, '').split('.').filter((p) => p !== '').length;
}

// One term ("^8.2", "<8.5.0", "8.1.*") -> a test for a version [x, y, z].
function termTest(raw) {
  const term = raw.trim();
  if (!term || term === '*' || /^\*/.test(term)) return () => true;
  let m = /^(>=|<=|>|<|!=|==|=)?\s*v?([\d.]+)(\.\*|\.x)?(@\w+)?$/i.exec(term);
  if (m && !/^[\^~]/.test(term)) {
    const op = m[1] || '';
    const base = parts(m[2]);
    if (m[3]) {
      // 8.1.* -> >=8.1.0 <8.2.0
      const p = precision(m[2]);
      const upper = [...base];
      upper[p - 1] += 1;
      for (let i = p; i < 3; i += 1) upper[i] = 0;
      return (v) => compare(v, base) >= 0 && compare(v, upper) < 0;
    }
    if (!op || op === '=' || op === '==') {
      const p = precision(m[2]);
      if (p >= 3) return (v) => compare(v, base) === 0;
      const upper = [...base];
      upper[p - 1] += 1;
      return (v) => compare(v, base) >= 0 && compare(v, upper) < 0;
    }
    return {
      '>=': (v) => compare(v, base) >= 0,
      '>': (v) => compare(v, base) > 0,
      '<=': (v) => compare(v, base) <= 0,
      '<': (v) => compare(v, base) < 0,
      '!=': (v) => compare(v, base) !== 0,
    }[op];
  }
  m = /^\^v?([\d.]+)/.exec(term);
  if (m) {
    const base = parts(m[1]);
    const upper = base[0] > 0 ? [base[0] + 1, 0, 0] : base[1] > 0 ? [0, base[1] + 1, 0] : [0, 0, base[2] + 1];
    return (v) => compare(v, base) >= 0 && compare(v, upper) < 0;
  }
  m = /^~v?([\d.]+)/.exec(term);
  if (m) {
    const base = parts(m[1]);
    const p = precision(m[1]);
    const upper = p <= 1 ? [base[0] + 1, 0, 0] : p === 2 ? [base[0] + 1, 0, 0] : [base[0], base[1] + 1, 0];
    return (v) => compare(v, base) >= 0 && compare(v, upper) < 0;
  }
  // Something unusual: do not block on it.
  return () => true;
}

// One AND group: "A - B" ranges, or terms split by spaces / commas.
function groupTest(group) {
  const hyphen = /^\s*v?([\d.]+)\s+-\s+v?([\d.]+)\s*$/.exec(group);
  if (hyphen) {
    const low = parts(hyphen[1]);
    const p = precision(hyphen[2]);
    const high = parts(hyphen[2]);
    if (p >= 3) return (v) => compare(v, low) >= 0 && compare(v, high) <= 0;
    const upper = [...high];
    upper[p - 1] += 1;
    for (let i = p; i < 3; i += 1) upper[i] = 0;
    return (v) => compare(v, low) >= 0 && compare(v, upper) < 0;
  }
  const terms = group.replace(/(>=|<=|>|<|!=|=)\s+/g, '$1').split(/[\s,]+/).filter(Boolean).map(termTest);
  return (v) => terms.every((t) => t(v));
}

// Does a composer "php" constraint allow PHP X.Y (some patch release of it)?
function phpAllows(constraint, version) {
  if (!constraint || typeof constraint !== 'string') return true;
  const groups = constraint.split(/\|\|?/).map(groupTest);
  const [x, y] = parts(version);
  // Any patch of X.Y counts: check the first and a late one.
  return [[x, y, 0], [x, y, 99]].some((v) => groups.some((g) => g(v)));
}

// The installed packages whose "php" line does not allow PHP X.Y: [{ name, constraint }].
function phpBlockers(folder, version) {
  return lockedPackages(folder)
    .filter((p) => typeof p.require.php === 'string' && !phpAllows(p.require.php, version))
    .map((p) => ({ name: p.name, constraint: p.require.php }));
}

// The highest of `versions` ("8.4", "8.3" ...) that every installed package allows, or '' when none does.
function highestAllowedPhp(folder, versions) {
  const sorted = [...versions].map(String).sort((a, b) => compare(parts(b), parts(a)));
  return sorted.find((v) => phpBlockers(folder, v).length === 0) || '';
}

module.exports = { neededExtensions, missingExtensions, withNeededExtensions, phpAllows, phpBlockers, highestAllowedPhp, lockedPackages };
