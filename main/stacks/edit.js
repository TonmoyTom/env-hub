'use strict';

const fs = require('fs');
const path = require('path');

const { CREATABLE_STACKS, stackLabel } = require('./index');
const { packageRule, normalizeDockerInput } = require('./docker');
const { normalizeOptions } = require('./laravel');
const { normalizeNodeOptions, NODE_STACKS } = require('./node');
const { normalizeExtraServices, MAX_EXTRAS } = require('./extras');
const { commandText } = require('./links');
const registry = require('../registry/versions');
const { extensionList, normalizeExtensions, normalizePhpIni } = require('./php-extensions');
const { normalizeDbName, dbNameOf, normalizeDbUser, dbUserOf, normalizePassword, normalizeMail } = require('./services');

// Editing the services of a project that already exists.
// Everything here is pure: it takes a saved spec and returns a new one, nothing is written.

// "python:3.12-slim" -> { image, repo: "python", tag: "3.12-slim" }. No tag means "latest".
function splitImage(image) {
  const text = String(image || '');
  const slash = text.lastIndexOf('/');
  const colon = text.lastIndexOf(':');
  if (colon > slash) return { image: text, repo: text.slice(0, colon), tag: text.slice(colon + 1) };
  return { image: text, repo: text, tag: 'latest' };
}

// The language an image runs, in words for the form: "python" -> Python.
const IMAGE_LANGUAGES = [
  [/(^|\/)python$/, 'Python'], [/(^|\/)node$/, 'Node.js'], [/(^|\/)golang$/, 'Go'], [/(^|\/)ruby$/, 'Ruby'],
  [/(^|\/)php$/, 'PHP'], [/(^|\/)(openjdk|eclipse-temurin|amazoncorretto|maven|gradle)$/, 'Java'],
  [/dotnet/, '.NET'], [/(^|\/)rust$/, 'Rust'], [/(^|\/)elixir$/, 'Elixir'], [/(^|\/)(oven\/bun|bun)$/, 'Bun'],
  [/deno/, 'Deno'],
];

function languageOfImage(image) {
  const repo = splitImage(image).repo.toLowerCase();
  const hit = IMAGE_LANGUAGES.find(([re]) => re.test(repo));
  return hit ? hit[1] : '';
}

// The "php" line of composer.json ("^8.2"), or '' when there is none or it cannot be read.
function composerPhpOf(folder) {
  if (!folder) return '';
  try {
    const data = JSON.parse(fs.readFileSync(path.join(folder, 'composer.json'), 'utf8'));
    const php = data && data.require && data.require.php;
    return typeof php === 'string' ? php.slice(0, 100) : '';
  } catch (err) {
    return '';
  }
}

function isEditable(spec) {
  return Boolean(spec) && CREATABLE_STACKS.includes(spec.stack);
}

function assertEditable(spec) {
  if (!isEditable(spec)) {
    throw new Error('This project cannot be edited');
  }
}

// Laravel has its own list of options, every other stack uses the Node list.
function normalizerFor(spec) {
  return spec.stack === 'laravel' ? normalizeOptions : normalizeNodeOptions;
}

// The options as they are now. A project saved without options gets the defaults of its stack.
function currentOptions(spec) {
  return normalizerFor(spec)(spec.options);
}

function envText(env) {
  return Object.entries(env || {})
    .map(([key, value]) => `${key}=${value}`)
    .join('\n');
}

// What the Edit services form shows: the tick boxes that fit the stack, and the extra services as text.
function describeForEdit(spec, platform = process.platform) {
  assertEditable(spec);
  const options = currentOptions(spec);
  return {
    name: spec.name,
    stack: spec.stack,
    label: stackLabel(spec),
    folder: spec.folder || '',
    optionKeys: Object.keys(options),
    options,
    dbName: dbNameOf(spec),
    dbUser: dbUserOf(spec),
    dbPassword: spec.dbPassword || '',
    redisPassword: spec.redisPassword || '',
    lanShare: spec.lanShare === true,
    packagesLabel: spec.stack === 'docker' && packageRule(spec.image) ? packageRule(spec.image).label : '',
    keepPackages: spec.keepPackages === true,
    versions: Object.fromEntries(registry.SERVICE_KEYS.map((key) => [key, registry.serviceVersion(spec.versions, key)])),
    mail: spec.mail || { host: '', port: '', username: '', password: '' },
    // The language version of the other stacks: Node projects pick a Node version, Docker image projects
    // (Python, Go, Ruby ...) change the image tag. Changing it makes a new container on Save and apply.
    node: NODE_STACKS.includes(spec.stack)
      ? { version: String(spec.nodeVersion), versions: registry.list('node').map(String) }
      : null,
    image: spec.stack === 'docker' ? { ...splitImage(spec.image), language: languageOfImage(spec.image) } : null,
    // Only Laravel projects have a PHP container whose extensions and php.ini can be changed.
    php: spec.stack === 'laravel'
      ? {
        // The PHP version can be changed too: the PHP image is built again from the new version on the next start.
        version: String(spec.phpVersion),
        versions: registry.list('php').map(String),
        // What the project's composer.json asks for ("^8.2"), so the form can warn about a version it does not allow.
        composerPhp: composerPhpOf(spec.folder),
        extensions: normalizeExtensions(spec.phpExtensions),
        available: extensionList(),
        ini: spec.phpIni || '',
        // vendor/ in a Docker volume. Linux reads the project folder at full speed, so it is not offered there.
        vendorVolume: spec.vendorVolume === true,
        vendorVolumeAvailable: platform !== 'linux',
        // True when the saved list of extensions is not what the PHP image was last built with.
        // Also true after the PHP version changed (phpBuiltVersion is saved after each good start).
        rebuildNeeded: JSON.stringify(normalizeExtensions(spec.phpExtensions)) !== JSON.stringify(normalizeExtensions(spec.phpBuilt))
          || Boolean(spec.phpBuiltVersion && String(spec.phpBuiltVersion) !== String(spec.phpVersion)),
      }
      : null,
    extras: (spec.extraServices || []).map((extra) => ({
      name: extra.name,
      image: extra.image,
      ports: (extra.ports || []).join(','),
      env: envText(extra.env),
      command: commandText(extra.command || []),
    })),
    maxExtras: MAX_EXTRAS,
  };
}

// Returns a copy of the spec with the new options and extra services. Throws on anything wrong.
// Whatever the form leaves out stays as it is.
function applyServiceEdit(spec, input, platform = process.platform) {
  assertEditable(spec);
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new Error('Invalid input');
  }

  const options = normalizerFor(spec)(input.options === undefined ? currentOptions(spec) : input.options);
  const extraServices = normalizeExtraServices(
    input.extraServices === undefined ? spec.extraServices : input.extraServices,
    spec.extraServices || [],
  );

  // A missing dbName keeps the saved one. An empty value goes back to the default `app`.
  const dbName = input.dbName === undefined ? spec.dbName : normalizeDbName(input.dbName);
  const dbUser = input.dbUser === undefined ? spec.dbUser : normalizeDbUser(input.dbUser);

  // Passwords: a missing field keeps the saved one, an empty field clears it (default password, no Redis password).
  const dbPassword = input.dbPassword === undefined
    ? spec.dbPassword
    : normalizePassword(input.dbPassword, 'Database password') || undefined;
  const redisPassword = input.redisPassword === undefined
    ? spec.redisPassword
    : normalizePassword(input.redisPassword, 'Redis password') || undefined;

  // Share the web page with other computers on the same network. Missing = keep.
  const lanShare = input.lanShare === undefined ? spec.lanShare : input.lanShare === true;
  const keepPackages = input.keepPackages === undefined ? spec.keepPackages : input.keepPackages === true;

  // Versions of the database services. A missing field keeps the saved ones.
  const versions = registry.normalizeVersions(input.versions, spec.versions);

  // Mail: a missing field keeps the saved one. An empty host clears it (Mailpit is used again).
  const mail = input.mail === undefined ? spec.mail : normalizeMail(input.mail) || undefined;

  // PHP extensions and php.ini: Laravel only. A missing field keeps the saved value, an empty one clears it.
  const isLaravel = spec.stack === 'laravel';
  const phpExtensions = !isLaravel || input.phpExtensions === undefined
    ? spec.phpExtensions
    : normalizeExtensions(input.phpExtensions);
  const phpIni = !isLaravel || input.phpIni === undefined ? spec.phpIni : normalizePhpIni(input.phpIni);
  // Node version (Node stacks) and image (Docker image projects). A missing field keeps the saved one.
  let nodeVersion = spec.nodeVersion;
  if (NODE_STACKS.includes(spec.stack) && input.nodeVersion !== undefined && input.nodeVersion !== null && input.nodeVersion !== '') {
    if (!registry.has('node', String(input.nodeVersion))) throw new Error('Unsupported Node version');
    nodeVersion = String(input.nodeVersion);
  }
  let image = spec.image;
  if (spec.stack === 'docker' && typeof input.image === 'string' && input.image.trim() !== '') {
    image = normalizeDockerInput({ image: input.image, containerPort: spec.containerPort, command: spec.command }).image;
  }

  // A missing field keeps the saved version. Only versions ProjectDockHub offers are accepted.
  let phpVersion = spec.phpVersion;
  if (isLaravel && input.phpVersion !== undefined && input.phpVersion !== null && input.phpVersion !== '') {
    if (!registry.has('php', String(input.phpVersion))) throw new Error('Unsupported PHP version');
    phpVersion = String(input.phpVersion);
  }
  const vendorVolume = input.vendorVolume === undefined ? spec.vendorVolume : input.vendorVolume === true;

  return {
    ...spec,
    options,
    phpExtensions: phpExtensions && phpExtensions.length > 0 ? phpExtensions : undefined,
    phpIni: phpIni || undefined,
    phpVersion,
    nodeVersion,
    image,
    vendorVolume: vendorVolume === true && isLaravel && platform !== 'linux' ? true : undefined,
    extraServices: extraServices.length > 0 ? extraServices : undefined,
    dbName,
    dbUser,
    dbPassword,
    redisPassword,
    lanShare: lanShare === true ? true : undefined,
    keepPackages: keepPackages === true && spec.stack === 'docker' && packageRule(image) ? true : undefined,
    versions,
    mail,
  };
}

// Compares two built configs by service name: which were added, removed or changed.
function diffServices(before, after) {
  const was = new Map(before.services.map((s) => [s.name, JSON.stringify(s)]));
  const now = new Map(after.services.map((s) => [s.name, JSON.stringify(s)]));

  return {
    added: [...now.keys()].filter((name) => !was.has(name)),
    removed: [...was.keys()].filter((name) => !now.has(name)),
    changed: [...now.keys()].filter((name) => was.has(name) && was.get(name) !== now.get(name)),
  };
}

module.exports = {
  splitImage,
  languageOfImage, isEditable, describeForEdit, applyServiceEdit, diffServices };
