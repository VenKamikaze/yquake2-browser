// SPDX-License-Identifier: GPL-2.0-or-later
//
// The hidden-tab ticker (src/backends/emscripten/web.c): a dedicated worker whose timer the browser does not throttle
// with a hidden page's. It posts a message every period (the page's first message, in ms); each one runs a pass of
// the game's main loop while the tab is hidden and a network game is under way. A file of the site's own, so a content
// security policy with worker-src 'self' allows it; web.c falls back to the same code from a blob: URL.
'use strict';
var t = 0;
onmessage = function (e) {
  clearInterval(t);
  t = setInterval(function () { postMessage(0); }, +e.data || 50);
};
