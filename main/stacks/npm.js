'use strict';

// The `npm install` that runs inside a Node container (Linux) before the dev server starts.
// When the plain install fails, it runs again with --force. The usual cause is a package made for another
// system in package.json (for example esbuild-windows-64, added on a Windows computer): npm on Linux refuses
// it with EBADPLATFORM, the container stops, starts again and never gets to the dev server. With --force
// npm installs it anyway; it is simply not used on Linux. A real problem (no network) fails both times.
const NPM_INSTALL =
  '{ npm install || { echo "npm install failed. ProjectDockHub tries again with npm install --force (this allows packages made for another system, such as esbuild-windows-64)"; npm install --force; }; }';

// "npm install && npm run dev" with the install above.
function withNpmInstall(run) {
  return `${NPM_INSTALL} && ${run}`;
}

module.exports = { NPM_INSTALL, withNpmInstall };
