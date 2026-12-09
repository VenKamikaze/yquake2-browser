/*
 * Copyright (C) 2026 the Yamagi Quake II browser port contributors
 *
 * This program is free software; you can redistribute it and/or modify
 * it under the terms of the GNU General Public License as published by
 * the Free Software Foundation; either version 2 of the License, or (at
 * your option) any later version.
 *
 * This program is distributed in the hope that it will be useful, but
 * WITHOUT ANY WARRANTY; without even the implied warranty of
 * MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.
 *
 * See the GNU General Public License for more details.
 *
 * =======================================================================
 *
 * The browser build only: what passes between the game and the page
 * around it (web/page.js).
 *
 * Hidden tabs. A tab in the background gets no animation frames, so
 * Emscripten's main loop (requestAnimationFrame, frame.c) stops, and its
 * timers run about once a second (Chrome: about once a minute after five
 * minutes hidden). A network game must go on all the same: a hidden host
 * still runs the server for its joiners, a hidden joiner still answers.
 * So while the page is hidden and a network game is under way (a relay
 * context is entering a room or is in one, NETV_Active), the page runs
 * passes of the main loop itself, Sys_WebHiddenPass(), from
 *
 *   - vnet's wake (vnet_config.wake = Sys_WebWake): the browser event
 *     that queued a datagram, or changed the transport's state, posts a
 *     message through a MessageChannel (not throttled; coalesced: one
 *     message waits at a time), and the message runs a pass;
 *   - a ticker: a small worker posts a message every WEB_TICK_MS (a
 *     dedicated worker's timers are not throttled with the page's), so
 *     the server's 10 Hz frames and vnet's own deadlines go on when no
 *     datagram comes (a room whose players are all hidden, a host
 *     waiting for joiners). The worker is the page's own file
 *     (Module.q2TickerUrl, web/ticker.js: a site whose content security
 *     policy says worker-src 'self' allows it), else the same code from
 *     a blob: URL. Each is tried at most once per page: one that fails
 *     (a policy that refuses it, a missing file) is not tried again, as
 *     every refused try is a console error and maybe a report sent to
 *     the site. Without a worker the wake and the timer below remain;
 *   - a timer of 250 ms (which the browser stretches) as the last resort.
 *
 * A hidden pass is an ordinary Sys_WebFrame(): Qcommon_Frame with the
 * elapsed time clamped (frame.c), but nothing is drawn (Sys_WebDraw):
 * the server and the client run, read and send as in any frame. A hidden
 * single-player game, or a hidden page without a network game, gets no
 * passes: it pauses as before. Sound is off during hidden passes
 * (S_Activate: the listener is not updated without a drawn view, and
 * nobody listens), on again when the page is shown.
 * Module.q2Hidden.stat counts what happened for the tests. Design:
 * doc/browser-port/PLAN.md D10 and C5; it follows
 * the Doom Legacy browser port (doomlegacy-browser src/sdl/i_web.c: the
 * wake through a MessageChannel, the hidden pass, the counters).
 *
 * The page also gets, after every pass, Module.q2Stats (frame counters,
 * the server's frame number, the client's state and how long the server
 * has been silent) and, when it changed, Module.q2NetStatus(status) (the
 * rooms and how the client's network game ended), and on a new room
 * Module.q2NetRoom(code). Before every pass the console commands queued
 * in Module.q2Commands (an array of strings) are run.
 *
 * =======================================================================
 */

#ifdef __EMSCRIPTEN__

#include <emscripten.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include "../../client/header/client.h"
#include "../generic/header/net_vnet.h"

/* the ticker's period: 20 passes a second keep the server's 10 Hz */
#define WEB_TICK_MS 50

/* A pass this long after the last one: the page was frozen (a busy
   script, a debugger, a suspended tab), not merely slow. */
#define WEB_FROZEN_MS 3000

/* the sound's switch (sound.c): S_Activate sets it, focus loss too */
extern qboolean s_active;

static qboolean web_page_hidden;    /* document.hidden in this pass */
static qboolean web_hidden;         /* a pass for a hidden tab: draw nothing */
static unsigned int web_frames;
static unsigned int web_hidden_frames;
static unsigned int web_skipped;    /* screen updates left out while hidden */
static unsigned int web_drawn_hidden; /* screen updates while the page was hidden */

static qboolean web_muted;          /* sound turned off for hidden passes */
static int web_last_pass;           /* Sys_Milliseconds() of the last pass */
static int web_freeze_ms;           /* the last freeze in this network game */
static int web_thaw_at;             /* ... ended then */

static char web_note[256];          /* why the client's network game ends */
static char web_ended[256];         /* how the last one ended, for the page */
static int web_last_state;          /* cls.state after the last pass */
static qboolean web_last_remote;    /* ... connected to another machine */
static char web_last_status[1536];
static char web_last_room[8];

/* ------------------------------------------------------------------- */

/* The page's hidden-tab driver (see the top of this file). */
EM_JS(void, web_install, (int tick_ms), {
	if (Module.q2Hidden) {
		return;
	}
	var s = Module.q2Hidden = {
		stat: { wakes: 0, wakesLet: 0, passes: 0, byWake: 0, byTick: 0, byTimer: 0, idle: 0,
				maxGapMs: 0, ticker: "", tickerTries: 0, tickerFailures: [] },
		posted: false, timer: 0, worker: null, url: "", last: 0, stopped: false,
		sources: [], source: 0
	};
	var chan = new MessageChannel();
	/* The ticker's code: the same as web/ticker.js (the period comes in
	   the first message). */
	var TICKER = "var t = 0; onmessage = function (e) { clearInterval(t); " +
		"t = setInterval(function () { postMessage(0); }, +e.data || 50); };";

	if (typeof Module.q2TickerUrl === "string" && Module.q2TickerUrl) {
		s.sources.push(Module.q2TickerUrl);
	}
	s.sources.push("blob");

	function stopTicker() {
		if (s.worker) {
			s.worker.terminate();
			s.worker = null;
		}
		if (s.url) {
			URL.revokeObjectURL(s.url);
			s.url = "";
		}
	}
	/* The ticker from this source failed: never again (the next pass
	   tries the next source, if any). */
	function tickerFailed(src, why) {
		s.stat.tickerFailures.push(src + ": " + why);
		s.stat.ticker = "none: " + why;
		if (s.sources[s.source] === src) {
			s.source++;
		}
		stopTicker();
	}
	function startTicker() {
		if (s.worker || s.stopped || Module.q2NoTicker || s.source >= s.sources.length) {
			return;
		}
		var src = s.sources[s.source], w;
		s.stat.tickerTries++;
		try {
			if (src === "blob") {
				s.url = URL.createObjectURL(new Blob([TICKER], { type: "text/javascript" }));
			}
			w = new Worker(src === "blob" ? s.url : src);
		} catch (e) {
			tickerFailed(src, e && e.message ? e.message : String(e));
			return;
		}
		s.worker = w;
		w.onmessage = function () {
			if (s.worker === w) {
				pass("byTick");
			}
		};
		/* a refused or missing script (also after construction) */
		w.onerror = function (e) {
			if (e && e.preventDefault) {
				e.preventDefault();
			}
			if (s.worker === w) {
				tickerFailed(src, (e && e.message) || "the worker failed");
			}
		};
		w.postMessage(tick_ms);
		s.stat.ticker = "worker (" + (src === "blob" ? "blob" : "file") + ")";
	}
	/* One pass, if the page is hidden: the game decides whether a
	   network game is under way (1: it ran a pass). */
	function pass(why) {
		if (s.stopped || !document.hidden || Module.q2Fast) {
			return;
		}
		var t0 = performance.now(), r = 0;
		try {
			r = Module._Sys_WebHiddenPass();
		} catch (e) {
			if (e === 'unwind') {
				r = 1;
			} else {
				s.stop();
				if (e && e.name === 'ExitStatus') {
					return;           /* the game ended: Module.onExit says the rest */
				}
				throw e;              /* the page's error handler shows it */
			}
		}
		if (r) {
			s.stat.passes++;
			s.stat[why]++;
			if (s.last && t0 - s.last > s.stat.maxGapMs) {
				s.stat.maxGapMs = t0 - s.last;
			}
			s.last = t0;
			startTicker();
		} else {
			s.stat.idle++;
			stopTicker();
		}
	}
	function timer() {
		s.timer = 0;
		pass('byTimer');
		if (document.hidden && !s.stopped) {
			s.timer = setTimeout(timer, 250);
		}
	}
	function onvis() {
		if (document.hidden) {
			if (!s.timer && !s.stopped) {
				s.timer = setTimeout(timer, 250);
			}
			pass('byTimer');
		} else {
			stopTicker();
			clearTimeout(s.timer);
			s.timer = 0;
			s.last = 0;
		}
	}
	chan.port1.onmessage = function () {
		s.posted = false;
		pass('byWake');
	};
	/* vnet's wake: called from a browser event, must not call vnet */
	s.wake = function () {
		s.stat.wakes++;
		var every = Module.q2WakeEvery;     /* test knob: only every Nth wake, 0: none */
		if (typeof every === 'number' && (every <= 0 || (s.stat.wakes % every) !== 0)) {
			return;
		}
		s.stat.wakesLet++;
		if (!s.posted && !s.stopped && document.hidden && !Module.q2Fast) {
			s.posted = true;
			chan.port2.postMessage(0);
		}
	};
	s.stop = function () {
		s.stopped = true;
		stopTicker();
		clearTimeout(s.timer);
		s.timer = 0;
		document.removeEventListener('visibilitychange', onvis);
	};
	document.addEventListener('visibilitychange', onvis);
	if (document.hidden) {
		onvis();
	}
});

EM_JS(int, web_doc_hidden, (void), {
	return (typeof document !== 'undefined' && document.hidden) ? 1 : 0;
});

/* A failure proof of the tests (page.js nogate=1): hidden passes
   without a network game too. */
EM_JS(int, web_no_gate, (void), {
	return Module.q2NoGate ? 1 : 0;
});

EM_JS(void, web_wake, (void), {
	if (Module.q2Hidden) {
		Module.q2Hidden.wake();
	}
});

EM_JS_DEPS(web_deps, "$stringToNewUTF8,$UTF8ToString");

/* The next console command the page queued, or NULL (free it). */
EM_JS(char *, web_next_command, (void), {
	var q = Module.q2Commands;
	if (!q || !q.length) {
		return 0;
	}
	return stringToNewUTF8(String(q.shift()).slice(0, 1000));
});

EM_JS(void, web_stats, (int frames, int hidden_frames, int skipped, int drawn_hidden,
		int net_active, int sv_frame, int sv_clients, int cl_state, int cl_serverframe,
		int cl_silent_ms, int freeze_ms, int since_thaw_ms), {
	var o = Module.q2Stats || (Module.q2Stats = {});
	o.frames = frames;
	o.hiddenFrames = hidden_frames;
	o.skippedDraws = skipped;
	o.drawnHidden = drawn_hidden;
	o.netActive = net_active;
	o.svFrame = sv_frame;
	o.svClients = sv_clients;
	o.clState = cl_state;
	o.clServerFrame = cl_serverframe;
	o.clSilentMs = cl_silent_ms;
	o.freezeMs = freeze_ms;
	o.sinceThawMs = since_thaw_ms;
	o.at = performance.now();
});

EM_JS(void, web_net_status, (const char *json), {
	var text = UTF8ToString(json), st;
	try {
		st = JSON.parse(text);
	} catch (e) {
		console.warn('bad network status from the game:', text);
		return;
	}
	Module.q2Net = st;
	if (typeof Module.q2NetStatus === 'function') {
		Module.q2NetStatus(st);
	}
});

EM_JS(void, web_net_room, (const char *code), {
	if (typeof Module.q2NetRoom === 'function') {
		Module.q2NetRoom(UTF8ToString(code));
	}
});

/* ------------------------------------------------------------------- */

void
Sys_WebInit(void)
{
	web_install(WEB_TICK_MS);
}

void
Sys_WebWake(void *user)
{
	(void)user;
	web_wake();
}

/* Called by the page's driver while the page is hidden: runs a pass if a
   network game is under way, else nothing (a hidden single-player game
   pauses). */
static qboolean
web_net_game(void)
{
	return NETV_Active() || web_no_gate();
}

EMSCRIPTEN_KEEPALIVE int
Sys_WebHiddenPass(void)
{
	if (!web_doc_hidden() || !web_net_game())
	{
		return 0;
	}

	web_hidden_frames++;
	Sys_WebFrame();

	return 1;
}

qboolean
Sys_WebDraw(void)
{
	if (web_hidden)
	{
		web_skipped++;
		return false;
	}

	if (web_page_hidden)
	{
		web_drawn_hidden++;
	}

	return true;
}

void
Sys_WebNetNote(const char *why)
{
	Q_strlcpy(web_note, why, sizeof(web_note));
}

/* The client timed out (cl_network.c). If this page was frozen and
   nothing new came after the thaw (what came was queued during the
   freeze), it's this page that went silent: the host has dropped it. */
void
Sys_WebNetTimedOut(void)
{
	if ((web_freeze_ms >= WEB_FROZEN_MS) &&
		(cls.netchan.last_received - web_thaw_at < 2000))
	{
		snprintf(web_note, sizeof(web_note),
				"this page was frozen for %i s; the host has probably dropped this player",
				(web_freeze_ms + 500) / 1000);
	}
	else
	{
		Q_strlcpy(web_note, "the host stopped answering (timed out)", sizeof(web_note));
	}
}

void
Sys_WebBeginFrame(void)
{
	char *cmd;

	int now = Sys_Milliseconds();

	web_frames++;
	web_page_hidden = web_doc_hidden();
	web_hidden = web_page_hidden && web_net_game();

	/* a freeze during a game with another machine (for the page's
	   words when that game ends) */
	if ((cls.state < ca_connected) || !strcmp(cls.servername, "localhost"))
	{
		web_freeze_ms = 0;
	}
	else if (web_last_pass && (now - web_last_pass >= WEB_FROZEN_MS))
	{
		web_freeze_ms = now - web_last_pass;
		web_thaw_at = now;
	}

	web_last_pass = now;

	/* no sound in hidden passes; back when the page is shown (unless
	   it was off already: s_muteonfocusloss) */
	if (web_hidden && s_active)
	{
		web_muted = true;
		S_Activate(false);
	}
	else if (!web_page_hidden && web_muted)
	{
		web_muted = false;
		S_Activate(true);
	}

	while ((cmd = web_next_command()) != NULL)
	{
		Cbuf_AddText(cmd);
		Cbuf_AddText("\n");
		free(cmd);
	}
}

/* Appends s to the JSON text at out as a string, escaped. */
static void
web_json_string(char *out, size_t size, const char *s)
{
	size_t n = strlen(out);

	if (n + 2 >= size)
	{
		return;
	}

	out[n++] = '"';

	for (; *s && (n + 8 < size); s++)
	{
		unsigned char c = (unsigned char)*s;

		if ((c == '"') || (c == '\\'))
		{
			out[n++] = '\\';
			out[n++] = c;
		}
		else if (c < 0x20)
		{
			n += snprintf(out + n, size - n, "\\u%04x", c);
		}
		else
		{
			out[n++] = c;
		}
	}

	out[n++] = '"';
	out[n] = '\0';
}

static const char *
web_state_name(netv_state_t state)
{
	switch (state)
	{
		case NETV_CONNECTING:
			return "connecting";
		case NETV_READY:
			return "ready";
		case NETV_FAILED:
			return "failed";
		default:
			return "off";
	}
}

static void
web_json_room(char *out, size_t size, const char *name, const netv_status_t *st)
{
	size_t n = strlen(out);

	snprintf(out + n, size - n, "\"%s\":{\"state\":\"%s\",\"room\":", name, web_state_name(st->state));
	web_json_string(out, size, st->room);
	Q_strlcat(out, ",\"wanted\":", size);
	web_json_string(out, size, st->wanted);
	Q_strlcat(out, ",\"self\":", size);
	web_json_string(out, size, st->self);
	Q_strlcat(out, ",\"transport\":", size);
	web_json_string(out, size, st->transport);
	Q_strlcat(out, ",\"error\":", size);
	web_json_string(out, size, st->error_text);
	n = strlen(out);
	snprintf(out + n, size - n, ",\"max\":%i,\"retryMs\":%i}", st->max_members,
			st->retry_in_ms >= 0 ? (st->retry_in_ms + 999) / 1000 * 1000 : -1);
}

static const char *
web_client_state_name(int state)
{
	switch (state)
	{
		case ca_connecting:
			return "connecting";
		case ca_connected:
			return "connected";
		case ca_active:
			return "active";
		default:
			return "disconnected";
	}
}

void
Sys_WebEndFrame(void)
{
	netv_status_t host, join;
	char json[sizeof(web_last_status)];
	int sv_frame, sv_clients;
	qboolean remote;
	int silent = -1;

	sv_frame = SV_WebFrameNum(&sv_clients);
	remote = (cls.state != ca_disconnected) && strcmp(cls.servername, "localhost");

	if (cls.state >= ca_connected)
	{
		silent = Sys_Milliseconds() - cls.netchan.last_received;
	}

	web_stats(web_frames, web_hidden_frames, web_skipped, web_drawn_hidden,
			NETV_Active(), sv_frame, sv_clients, cls.state,
			cl.frame.valid ? cl.frame.serverframe : -1, silent,
			web_freeze_ms, web_freeze_ms ? Sys_Milliseconds() - web_thaw_at : -1);

	/* how the client's game with another machine ended */
	if ((cls.state == ca_disconnected) && (web_last_state >= ca_connected) && web_last_remote)
	{
		NETV_GetStatus(NS_CLIENT, &join);

		if (web_note[0])
		{
			Q_strlcpy(web_ended, web_note, sizeof(web_ended));
		}
		else if (join.state == NETV_FAILED && join.error_text[0])
		{
			snprintf(web_ended, sizeof(web_ended), "the room closed: %s", join.error_text);
		}
		else
		{
			Q_strlcpy(web_ended, "disconnected", sizeof(web_ended));
		}
	}
	else if ((cls.state == ca_connecting) && (web_last_state != ca_connecting))
	{
		web_ended[0] = '\0'; /* a new connect */
	}

	if (cls.state != ca_disconnected)
	{
		if (cls.state < ca_connected)
		{
			web_note[0] = '\0';
		}

		web_last_remote = remote;
	}

	web_last_state = cls.state;

	/* the rooms, when something changed */
	NETV_GetStatus(NS_SERVER, &host);
	NETV_GetStatus(NS_CLIENT, &join);

	json[0] = '{';
	json[1] = '\0';
	web_json_room(json, sizeof(json), "host", &host);
	Q_strlcat(json, ",", sizeof(json));
	web_json_room(json, sizeof(json), "join", &join);
	Q_strlcat(json, ",\"relay\":", sizeof(json));
	web_json_string(json, sizeof(json), NETV_RelayConfigured() ? "yes" : "");
	Q_strlcat(json, ",\"client\":", sizeof(json));
	web_json_string(json, sizeof(json), web_client_state_name(cls.state));
	Q_strlcat(json, ",\"server\":", sizeof(json));
	web_json_string(json, sizeof(json), (cls.state != ca_disconnected) ? cls.servername : "");
	Q_strlcat(json, ",\"ended\":", sizeof(json));
	web_json_string(json, sizeof(json), web_ended);
	Q_strlcat(json, "}", sizeof(json));

	if (strcmp(json, web_last_status))
	{
		Q_strlcpy(web_last_status, json, sizeof(web_last_status));
		web_net_status(json);
	}

	if ((host.state == NETV_READY) && strcmp(host.room, web_last_room))
	{
		Q_strlcpy(web_last_room, host.room, sizeof(web_last_room));
		web_net_room(host.room);
	}
	else if (host.state != NETV_READY)
	{
		web_last_room[0] = '\0';
	}
}

#endif /* __EMSCRIPTEN__ */
