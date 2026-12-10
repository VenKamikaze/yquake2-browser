// SPDX-License-Identifier: GPL-2.0-or-later
//
// The browser tests' way to Playwright: returns require('playwright') after checking that it is the version
// package.json pins (devDependencies.playwright, with package-lock.json): `npm ci` in the repository root installs
// exactly that into node_modules/, which Node finds before any global copy. Chromium itself is the one in
// PLAYWRIGHT_BROWSERS_PATH (never run `playwright install`). PW_ANY_VERSION=1 skips the check (a different
// Playwright found through NODE_PATH, for a one-off try).
'use strict';
const path = require('path');
const fs = require('fs');

const repo = path.resolve(__dirname, '..', '..');
const want = JSON.parse(fs.readFileSync(path.join(repo, 'package.json'), 'utf8')).devDependencies.playwright;

let pw;
try {
  pw = require('playwright');
} catch (e) {
  throw new Error('Playwright is not installed: run `npm ci` in ' + repo + ' (package.json pins ' + want + '). ' + e.message);
}
if (process.env.PW_ANY_VERSION !== '1') {
  let have = '?';
  try { have = require('playwright/package.json').version; } catch (e) { /* exports map: try the resolved path */
    try { have = JSON.parse(fs.readFileSync(path.join(path.dirname(require.resolve('playwright')), 'package.json'), 'utf8')).version; } catch (e2) { /* unknown */ }
  }
  if (have !== want) {
    throw new Error('Playwright ' + have + ' was found, package.json pins ' + want + ': run `npm ci` in ' + repo +
      ' (PW_ANY_VERSION=1 skips this check).');
  }
}
module.exports = pw;
