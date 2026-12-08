'use strict';

const { phpImage } = require('../naming');
const path = require('path');
const { NAME_RE } = require('../compose/generate');
const svc = require('./services');

const registry = require('../registry/versions');
const { iniHash } = require('./php-extensions');
const { withNpmInstall } = require('./npm');

// Node for the Vite dev server of a Laravel project. Fixed, as it was before versions could be chosen.
const NODE_VERSION = '22';
// Old Laravel projects (8, 9...) depend on package versions that Composer 2.9 and newer refuse to install because of
// security advisories ("composer update" stops with "affected by security advisories"). ProjectDockHub runs projects
// on the developer's own computer, so Composer is told not to block them. The first name is the old one, the second
// the current one; an older Composer ignores what it does not know.
const COMPOSER_ENV = { COMPOSER_NO_SECURITY_BLOCKING: '1', COMPOSER_NO_BLOCKING: '1' };

const OPTION_KEYS = ['mysql', 'redis', 'phpmyadmin', 'node', 'mailpit'];

// Projects created before options existed had these services.
const LEGACY_OPTIONS = { mysql: true, redis: true, phpmyadmin: false, node: false, mailpit: true };

// Older Laravel projects build their assets with Laravel Mix instead of Vite. `npm run dev` then builds once and
// exits, so the container restarted forever. Mix has no dev server: it runs `mix watch` instead, polling, because
// file changes in a Windows or Mac folder do not reach the container as events. A project whose "dev" script is
// Vite gets the Vite dev server, even when laravel-mix is still in package.json.
// Laravel Mix 6 (its last version) does not work with the newest webpack. Without a package-lock.json npm installs it:
//   webpack 5.107.0 and newer no longer have lib/SizeFormatHelpers (mix stops with "Cannot find module");
//   webpack 5.106.0 and newer check the ProgressPlugin options later (hooks.validate), after webpackbar (used by
//   Mix) replaced them with its own, so mix stops with "Invalid options object. Progress Plugin".
// Both are checked in the files, not by version number. The last webpack without either problem is put in
// node_modules (--no-save: package.json is not changed; --force: see npm.js).
const MIX_WEBPACK = '5.105.4';
const MIX_FIX =
  'if [ -d node_modules/laravel-mix ] && [ -d node_modules/webpack ] && { [ ! -f node_modules/webpack/lib/SizeFormatHelpers.js ] || grep -q "hooks.validate" node_modules/webpack/lib/ProgressPlugin.js; }; ' +
  `then echo "This webpack is too new for Laravel Mix. ProjectDockHub installs webpack ${MIX_WEBPACK} (package.json is not changed)"; ` +
  `npm install --no-save --force webpack@${MIX_WEBPACK}; fi`;
const MIX_WATCH =
  `${MIX_FIX}; if grep -q '"watch-poll"' package.json; then npm run watch-poll; else npx mix watch -- --watch-options-poll=1000; fi`;
const FRONTEND_RUN =
  `if grep -q '"laravel-mix"' package.json && ! grep -Eq '"dev"[[:space:]]*:[[:space:]]*"[^"]*vite' package.json; ` +
  `then echo "Laravel Mix project: running mix watch (it builds the assets, there is no dev server)"; ${MIX_WATCH}; ` +
  'else npm run dev -- --host 0.0.0.0; fi';
const VITE_COMMAND =
  `if [ -f package.json ]; then ${withNpmInstall(`{ ${FRONTEND_RUN}; }`)}; ` +
  "else echo 'No package.json yet'; tail -f /dev/null; fi";

// Returns { mysql, redis, phpmyadmin, node, mailpit } as booleans. Throws on a bad combination.
function normalizeOptions(options) {
  if (options === undefined || options === null) {
    return { ...LEGACY_OPTIONS };
  }
  if (typeof options !== 'object' || Array.isArray(options)) {
    throw new Error('Invalid options');
  }

  const result = {};
  for (const key of OPTION_KEYS) {
    result[key] = options[key] === true;
  }
  if (result.phpmyadmin && !result.mysql) {
    throw new Error('phpMyAdmin needs MySQL');
  }
  return result;
}

// The php.ini additions of a project. They are mounted after the image's own files, so they win.
const PHP_INI_FILE = 'custom.ini';
const PHP_INI_TARGET = '/usr/local/etc/php/conf.d/zz-custom.ini';

// The folder with the PHP Dockerfile and custom.ini. An existing project keeps it in ProjectDockHub's
// data folder (supportDir), a new project in its own folder (docker/php).
function phpSupportDir(spec) {
  return path.join(spec.supportDir || path.join(spec.folder, 'docker'), 'php');
}

// Builds the service list for a Laravel project.
// `folder` is the project folder on the user's machine. It is mounted into nginx, PHP and Node.
// `vendorVolume` keeps vendor/ in a Docker volume, so PHP reads it fast (see project/vendor-volume.js).
function laravelProject({ name, phpVersion, folder, dbPassword, options, versions, supportDir, phpIni, vendorVolume }) {
  if (typeof name !== 'string' || !NAME_RE.test(name)) {
    throw new Error('Invalid project name');
  }
  if (!registry.has('php', phpVersion)) {
    throw new Error('Unsupported PHP version');
  }

  const opts = normalizeOptions(options);
  const password = String(dbPassword || '');
  const webRoot = '/var/www/html';
  // An existing project keeps its own folder clean: its PHP Dockerfile and nginx file live in ProjectDockHub's data folder.
  const support = supportDir || path.join(folder, 'docker');
  const nginxConf = path.join(support, 'nginx', 'default.conf');
  const phpContext = path.join(support, 'php');

  const services = [
    {
      name: 'nginx',
      image: 'nginx:stable',
      ports: [{ host: 8080, container: 80 }],
      volumes: [
        { source: folder, target: webRoot },
        { source: nginxConf, target: '/etc/nginx/conf.d/default.conf' },
      ],
    },
    {
      name: 'php',
      image: phpImage(name),
      build: { context: phpContext, dockerfile: 'Dockerfile' },
      // The hash makes Docker recreate the container when php.ini changes, so PHP reads the new file.
      env: { ENVHUB_PHP_INI: iniHash(phpIni), ...COMPOSER_ENV },
      volumes: [
        { source: folder, target: webRoot },
        { source: path.join(phpContext, PHP_INI_FILE), target: PHP_INI_TARGET, readOnly: true },
      ],
      ...(vendorVolume === true ? { dataVolumes: [{ name: 'vendor', target: `${webRoot}/vendor` }] } : {}),
    },
  ];

  if (opts.mysql) services.push(svc.mysql(password, versions && versions.mysql));
  if (opts.redis) services.push(svc.redis(versions && versions.redis));
  if (opts.phpmyadmin) services.push(svc.phpmyadmin(password));
  if (opts.mailpit) services.push(svc.mailpit());

  if (opts.node) {
    // Runs npm and the Vite dev server. Polling is needed for file changes to show up
    // when the folder is shared from Windows.
    services.push({
      name: 'node',
      image: `node:${NODE_VERSION}-alpine`,
      ports: [{ host: 5173, container: 5173 }],
      env: { CHOKIDAR_USEPOLLING: 'true' },
      workingDir: webRoot,
      command: ['sh', '-c', VITE_COMMAND],
      volumes: [{ source: folder, target: webRoot }],
    });
  }

  return { name, stack: 'laravel', phpVersion, services };
}

module.exports = { COMPOSER_ENV, laravelProject, normalizeOptions, VITE_COMMAND, phpSupportDir, PHP_INI_FILE };
