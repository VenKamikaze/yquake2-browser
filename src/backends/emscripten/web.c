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
 * A network game asked for before it is under way (the page's Host or
 * Join, which set Module.q2NetPending to the time of the request) also
 * gets hidden passes, for up to WEB_PENDING_MS or until a room is being
 * entered: a player who clicks Host and switches to another tab at once
 * must still get a room, though the game's first frame (an animation
 * frame) never comes while the tab is hidden.
 *
 * The page also gets, after every pass, Module.q2Stats (frame counters,
 * the server's frame number, the client's state and how long the server
 * has been silent) and, when it changed, Module.q2NetStatus(status) (the
 * rooms, the players, the map, and how the client's network game ended:
 * the room panel and the plain-words failures of web/lobby.js), and
 * Module.q2NetRoom(code) once the host's own player is in the game in a
 * new room (the room is announced only then, in the game too: a player
 * joining while the host's own client still loads the map can overflow
 * the host's reliable buffer, and the server then drops the host's own
 * player). Before every pass the console commands queued in
 * Module.q2Commands (an array of strings) are run.
 *
 * =======================================================================
 */

#ifdef __EMSCRIPTEN__

#include <dirent.h>
#include <emscripten.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include "../../client/header/client.h"
#include "../generic/header/net_vnet.h"
#include "vnet.h"

int M_WebMenuDepth(void);   /* menu.c */

/* the ticker's period: 20 passes a second keep the server's 10 Hz */
#define WEB_TICK_MS 50

/* A pass this long after the last one: the page was frozen (a busy
   script, a debugger, a suspended tab), not merely slow. */
#define WEB_FROZEN_MS 3000

/* A network game the page asked for gets hidden passes this long at
   most before a room is being entered (Module.q2NetPending). */
#define WEB_PENDING_MS 30000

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
static char web_reason[24];         /* ... as a fixed word for the page (lobby.js) */
static char web_what[64];           /* ... and what it is about (a game, a map) */
static char web_ended[256];         /* how the last one ended, for the page */
static char web_ended_reason[24];
static char web_ended_what[64];
static int web_full_refusals;       /* "Server is full." answers to this connect */
static qboolean web_host_was_ready; /* the host's room was ready since its last failure */
static qboolean web_join_was_ready; /* ... the joined room's */
static const char *web_host_reason = "";  /* why the host's room failed, a fixed word */
static const char *web_join_reason = "";
static int web_last_state;          /* cls.state after the last pass */
static qboolean web_last_remote;    /* ... connected to another machine */
static char web_last_server[MAX_QPATH]; /* ... its address */
static char web_last_print[256];    /* the server's last message to us */
static char web_last_status[8192];
static char web_last_room[8];       /* the room last announced */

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
		/* Hidden already (a click on Host, then another tab at once):
		   no animation frame will start the game. This runs inside
		   main(), so the first pass comes from a message, after it. */
		s.timer = setTimeout(timer, 250);
		s.posted = true;
		chan.port2.postMessage(0);
	}
});

EM_JS(int, web_doc_hidden, (void), {
	return (typeof document !== 'undefined' && document.hidden) ? 1 : 0;
});

/* A test hook (q2Test.holdLoad, test pages only): while
   Module.q2HoldLoad is set, the client's requests for configstrings
   ("cmd configstrings ...", as the server stuffs them) wait
   (Sys_WebHoldRequest, CL_ForwardToServer_f), as on a slow link: the tests make players
   join while the host's own client is still loading. */
EM_JS(int, web_hold_load, (void), {
	return Module.q2HoldLoad ? 1 : 0;
});

static char web_held[256];      /* the request waiting, "" none */

qboolean
Sys_WebHoldRequest(const char *request)
{
	if (strncmp(request, "configstrings ", 14) || !web_hold_load())
	{
		return false;
	}

	Com_sprintf(web_held, sizeof(web_held), "cmd %s", request);
	Com_Printf("Test hook: \"%s\" waits (q2Test.holdLoad)\n", web_held);
	return true;
}

/* A failure proof of the tests (page.js nogate=1): hidden passes
   without a network game too. */
EM_JS(int, web_no_gate, (void), {
	return Module.q2NoGate ? 1 : 0;
});

/* A network game the page asked for (Host, Join) that is not under way
   yet: 1 while Module.q2NetPending is set and not older than ms. */
EM_JS(int, web_net_pending, (int ms), {
	var t = Module.q2NetPending;
	if (!t) {
		return 0;
	}
	if (performance.now() - t > ms) {
		Module.q2NetPending = 0;
		return 0;
	}
	return 1;
});

EM_JS(void, web_net_pending_done, (void), {
	Module.q2NetPending = 0;
});

EM_JS(void, web_wake, (void), {
	if (Module.q2Hidden) {
		Module.q2Hidden.wake();
	}
});

/* The config or a saved game was just written below the persisted folder
   (the game's home): the page writes it to IndexedDB (IDBFS) now, after a
   moment's wait for further writes (page.js, Module.q2SyncPersistent). */
EM_JS(void, web_sync_persistent, (void), {
	if (Module.q2SyncPersistent) {
		Module.q2SyncPersistent();
	}
});

void
Sys_SyncPersistent(void)
{
	web_sync_persistent();
}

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
		int cl_silent_ms, int freeze_ms, int since_thaw_ms, int key_dest, int menu_depth), {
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
	o.keyDest = ['game', 'console', 'message', 'menu'][key_dest] || String(key_dest);
	o.menuDepth = menu_depth;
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
   pauses). Under way: a room being entered or in use, a request of the
   page not yet that far, or the client still connecting to or playing
   with another machine (it must see its room fail, or time out, and say
   so, even after the room is gone). */
static qboolean
web_net_game(void)
{
	return NETV_Active() || web_net_pending(WEB_PENDING_MS) || web_no_gate() ||
		((cls.state != ca_disconnected) && strcmp(cls.servername, "localhost"));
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

static void web_one_line(char *out, size_t size, const char *text);

/* Why the client's network game ends: reason is one of the fixed words
   lobby.js knows (never text from the host), what what it is about (a
   game's name, a map; shown, never matched), why a sentence for the
   page's status line and the console. */
void
Sys_WebNetNote(const char *reason, const char *what, const char *why)
{
	Q_strlcpy(web_reason, reason, sizeof(web_reason));
	web_one_line(web_what, sizeof(web_what), what);
	Q_strlcpy(web_note, why, sizeof(web_note));
}

/* text, one line: newlines become spaces, the ends trimmed, Quake's
   coloured letters plain, anything else unprintable left out. */
static void
web_one_line(char *out, size_t size, const char *text)
{
	size_t n = 0;

	for (; *text && (n + 1 < size); text++)
	{
		unsigned char c = (unsigned char)*text & 0x7f;

		if ((c == '\n') || (c == '\r') || (c == '\t'))
		{
			c = ' ';
		}

		if ((c < ' ') || (c == 0x7f) || ((c == ' ') && ((n == 0) || (out[n - 1] == ' '))))
		{
			continue;
		}

		out[n++] = c;
	}

	while ((n > 0) && (out[n - 1] == ' '))
	{
		n--;
	}

	out[n] = '\0';
}

/* A message the server printed to this client (cl_parse.c), NULL at the
   start of each server message: the server's own reason for a
   disconnect (SV_FinalMessage, kick) is a PRINT_HIGH line in the same
   message as the svc_disconnect. Players' chat is PRINT_CHAT. */
void
Sys_WebNetPrint(int level, const char *text)
{
	if (!text)
	{
		web_last_print[0] = '\0';
	}
	else if (level == PRINT_HIGH)
	{
		web_one_line(web_last_print, sizeof(web_last_print), text);
	}
}

/* The server disconnected us (svc_disconnect, cl_parse.c). Only the
   server's own words count, whole (sv_cmd.c's kick, SV_Shutdown's
   messages); anything else is "dropped". */
void
Sys_WebNetDisconnected(void)
{
	const char *p = web_last_print;

	if (!strcmp(p, "You were kicked from the game"))
	{
		Sys_WebNetNote("kicked", "", "the host kicked this player out of the game");
	}
	else if (!strcmp(p, "Server was killed.") || !strcmp(p, "Server quit") ||
			 !strcmp(p, "Server is changing games.") || !strncmp(p, "Server crashed: ", 16) ||
			 !strncmp(p, "Server fatal crashed: ", 22))
	{
		Sys_WebNetNote("host-ended", "", va("the host ended the game (\"%s\")", p));
	}
	else
	{
		Sys_WebNetNote("dropped", "", "the host ended the game or dropped this player");
	}
}

/* An out-of-band print from the server while connecting (cl_network.c):
   the answers of SVC_DirectConnect (sv_conless.c) that refuse the
   connect for good end it here (natively the client asks again every
   3 s, for ever). "Bad challenge." and "No challenge for address." can
   pass (the next try may work). */
qboolean
Sys_WebConnectRefused(const char *text)
{
	char line[256], why[256];
	int version;
	size_t n;

	web_one_line(line, sizeof(line), text);

	if ((sscanf(line, "Server is protocol version %i.", &version) == 1) && (version != PROTOCOL_VERSION))
	{
		Sys_WebNetNote("version", "", va("a different game version: the host speaks protocol %i, this game %i (\"%s\")",
				version, PROTOCOL_VERSION, line));
		return true;
	}

	if (!strcmp(line, "Server is full."))
	{
		/* A place may be free in a moment: a player who just left
		   keeps it for zombietime (2 s). The client asks again in
		   3 s; full a second time, it gives up. */
		if (++web_full_refusals < 2)
		{
			return false;
		}

		Sys_WebNetNote("full", "", "the host's game is full (\"Server is full.\")");
		return true;
	}

	/* SVC_DirectConnect: "Connection refused." after the game's own
	   reason (rejmsg), if any, on the line before */
	n = strlen(line);

	if ((n >= 19) && !strcmp(line + n - 19, "Connection refused."))
	{
		line[n - 19] = '\0';
		web_one_line(why, sizeof(why), line);
		Sys_WebNetNote("refused", why, va("the host refused this player (\"%s\")", why[0] ? why : "no reason given"));
		return true;
	}

	return false;
}

/* The official addons need their own data (paks), which is never sent
   between players: a joiner without it can't play the host's game.
   Other game directories may hold loose files the host can send. */
static const struct
{
	const char *dir;
	const char *name;
} web_addons[] = {
	{"ctf", "Capture the Flag"},
	{"xatrix", "The Reckoning"},
	{"rogue", "Ground Zero"},
};

static qboolean
web_has_paks(const char *dir)
{
	char path[MAX_OSPATH];
	struct dirent *e;
	qboolean found = false;
	DIR *d;

	snprintf(path, sizeof(path), "%s/%s", datadir, dir);

	if (!(d = opendir(path)))
	{
		return false;
	}

	while (!found && (e = readdir(d)))
	{
		size_t n = strlen(e->d_name);

		found = (n > 4) && (!Q_strcasecmp(e->d_name + n - 4, ".pak") ||
				!Q_strcasecmp(e->d_name + n - 4, ".pk3"));
	}

	closedir(d);

	return found;
}

qboolean
Sys_WebGameDataMissing(const char *gamedir)
{
	size_t i;

	for (i = 0; i < sizeof(web_addons) / sizeof(web_addons[0]); i++)
	{
		if (!Q_strcasecmp(gamedir, web_addons[i].dir) && !web_has_paks(web_addons[i].dir))
		{
			Sys_WebNetNote("no-data", web_addons[i].name,
					va("the host plays %s (%s), and this page has no game data for it: add its data first "
					"(id Software's paks are never sent between players)", web_addons[i].name, web_addons[i].dir));
			return true;
		}
	}

	return false;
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
		char secs[16];

		snprintf(secs, sizeof(secs), "%i", (web_freeze_ms + 500) / 1000);
		Sys_WebNetNote("frozen", secs,
				va("this page was frozen for %s s; the host has probably dropped this player", secs));
	}
	else
	{
		Sys_WebNetNote("timeout", "", "the host stopped answering (timed out)");
	}
}

/* The host's map (maps/X.bsp) is not in this page's data: it was not
   sent (it is in the host's pak, or the host sends no maps). */
qboolean
Sys_WebMapMissing(const char *map)
{
	char name[MAX_QPATH];
	size_t n;

	if (!map[0] || FS_FileExists(map))
	{
		return false;
	}

	Q_strlcpy(name, !strncmp(map, "maps/", 5) ? map + 5 : map, sizeof(name));

	if (((n = strlen(name)) > 4) && !Q_strcasecmp(name + n - 4, ".bsp"))
	{
		name[n - 4] = '\0';
	}

	Sys_WebNetNote("no-map", name, va("the host plays the map %s, and this page's game data does not have it", name));
	return true;
}

/* Why a room failed, as a fixed word for the page: vnet's error, and
   whether the room had been ready (then the relay was lost, else it
   could not be reached or refused). */
static const char *
web_room_reason(int error, qboolean was_ready)
{
	switch (error)
	{
		case VNET_ENOROOM:
			return "no-room";
		case VNET_EROOMFULL:
			return "room-full";
		case VNET_ELIMIT:
			return "relay-limit";
		case VNET_ECONNREFUSED:
			return "relay-unreachable";
		case VNET_ETIMEDOUT:
		case VNET_ECLOSED:
			return was_ready ? "relay-lost" : "relay-unreachable";
		default:
			return was_ready ? "relay-lost" : "relay-other";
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

	/* the test hook's request goes once the hold ends (if still loading) */
	if (web_held[0] && !web_hold_load())
	{
		if (cls.state == ca_connected)
		{
			Com_Printf("Test hook: \"%s\" goes\n", web_held);
			Cbuf_AddText(web_held);
			Cbuf_AddText("\n");
		}

		web_held[0] = '\0';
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
web_json_room(char *out, size_t size, const char *name, const netv_status_t *st, const char *reason)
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
	Q_strlcat(out, ",\"reason\":", size);
	web_json_string(out, size, reason);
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

/* The players and the game, for the room panel: the server's list on
   the host, the client's configstrings on a joiner. Names one line,
   plain ASCII, at most WEB_NAME_CHARS; at most WEB_MAX_NAMES of them
   (a room has 8 places; a native host may allow more), the rest only
   counted: the status stays well inside its buffer. */
#define WEB_MAX_NAMES 32
#define WEB_NAME_CHARS 16

static void
web_json_players(char *out, size_t size, qboolean hosting)
{
	char names[MAX_CLIENTS * 20];
	char name[64];
	int listed = 0;
	const char *map;
	char *p, *nl;
	int i, max = 0, count = 0;
	size_t n;

	names[0] = '\0';

	if (!hosting || (SV_WebPlayers(names, sizeof(names), &max) < 0))
	{
		names[0] = '\0';
		max = 0;

		if (cls.state >= ca_connected)
		{
			max = (int)strtol(cl.configstrings[CS_MAXCLIENTS], NULL, 10);

			for (i = 0; i < MAX_CLIENTS; i++)
			{
				const char *cs = cl.configstrings[CS_PLAYERSKINS + i];
				const char *end = strchr(cs, '\\');
				size_t len = end ? (size_t)(end - cs) : strlen(cs);

				if (!len || (len >= sizeof(name)))
				{
					continue;
				}

				memcpy(name, cs, len);
				name[len] = '\0';
				Q_strlcat(names, name, sizeof(names));
				Q_strlcat(names, "\n", sizeof(names));
			}
		}
	}

	Q_strlcat(out, ",\"players\":[", size);

	for (p = names; *p && (nl = strchr(p, '\n')); p = nl + 1)
	{
		*nl = '\0';
		count++;

		if (listed >= WEB_MAX_NAMES)
		{
			continue;
		}

		web_one_line(name, WEB_NAME_CHARS + 1, p);

		if (listed++)
		{
			Q_strlcat(out, ",", size);
		}

		web_json_string(out, size, name);
	}

	n = strlen(out);
	snprintf(out + n, size - n, "],\"playerCount\":%i,\"maxPlayers\":%i,\"map\":", count, max);

	/* "maps/demo1.bsp" -> "demo1" */
	map = (cls.state >= ca_connected) ? cl.configstrings[CS_MODELS + 1] : "";
	Q_strlcpy(name, map, sizeof(name));

	if (!strncmp(name, "maps/", 5))
	{
		memmove(name, name + 5, strlen(name + 5) + 1);
	}

	if ((n = strlen(name)) > 4 && !Q_strcasecmp(name + n - 4, ".bsp"))
	{
		name[n - 4] = '\0';
	}

	web_json_string(out, size, name);
	Q_strlcat(out, ",\"game\":", size);
	web_json_string(out, size, (cls.state >= ca_connected) ? cl.gamedir : "");
	Q_strlcat(out, ",\"mode\":", size);
	web_json_string(out, size, !hosting ? "" : Cvar_VariableValue("deathmatch") ? "deathmatch" :
			Cvar_VariableValue("coop") ? "coop" : "");
}

/* Follows a room's state: whether it was ready since its last failure,
   and on a failure the reason, kept until the room is tried again. */
static void
web_room_track(const netv_status_t *st, qboolean *was_ready, const char **reason)
{
	if (st->state == NETV_READY)
	{
		*was_ready = true;
		*reason = "";
	}
	else if (st->state == NETV_FAILED)
	{
		if (!(*reason)[0])
		{
			*reason = web_room_reason(st->error, *was_ready);
		}

		*was_ready = false;
	}
	else if (st->state == NETV_CONNECTING)
	{
		*reason = "";
	}
}

/* The host's room is ready and its own player is in the game: the room
   can be announced (see the top of this file). */
static void
web_announce_room(const netv_status_t *host)
{
	const char *code = host->room;

	Com_Printf("Room code: %s\n", code);
	Com_Printf("Room %s: connected to the relay by %s.\n", code, host->transport);
	Com_Printf("Your room code is %s: others join with it (the page's Join, or \"connect %s\"; you are %s, "
			"the room takes %i members).\n", code, code, host->self, host->max_members);
	SCR_CenterPrint(va("Room code: %s\nOthers join with this code.", code));
	web_net_room(code);
}

void
Sys_WebEndFrame(void)
{
	netv_status_t host, join;
	char json[sizeof(web_last_status)];
	int sv_frame, sv_clients;
	qboolean remote, hosting, host_in;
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
			web_freeze_ms, web_freeze_ms ? Sys_Milliseconds() - web_thaw_at : -1,
			cls.key_dest, M_WebMenuDepth());

	/* a network game the page asked for is under way */
	if (NETV_Active())
	{
		web_net_pending_done();
	}

	/* how the client's game with another machine ended, or why its
	   connect did (refused, the room failed) */
	if ((cls.state == ca_disconnected) && (web_last_state >= ca_connecting) && web_last_remote)
	{
		char code[8], tmp[8];
		const char *p = web_last_server + 5;
		size_t len = strcspn(p, ":/");

		NETV_GetStatus(NS_CLIENT, &join);
		code[0] = '\0';

		if (NET_IsRoomAddress(web_last_server) && (len < sizeof(tmp)))
		{
			memcpy(tmp, p, len);
			tmp[len] = '\0';

			if (!NET_BareRoomCode(tmp, code))
			{
				code[0] = '\0';
			}
		}

		web_ended_what[0] = '\0';

		if (web_note[0])
		{
			Q_strlcpy(web_ended, web_note, sizeof(web_ended));
			Q_strlcpy(web_ended_reason, web_reason, sizeof(web_ended_reason));
			Q_strlcpy(web_ended_what, web_what, sizeof(web_ended_what));
		}
		else if (join.error_text[0] && code[0] && !strcmp(code, join.wanted))
		{
			if (web_last_state >= ca_connected)
			{
				snprintf(web_ended, sizeof(web_ended), "the room closed: %s", join.error_text);
			}
			else
			{
				snprintf(web_ended, sizeof(web_ended), "can't join room %s: %s", code, join.error_text);
			}

			Q_strlcpy(web_ended_reason, web_room_reason(join.error, web_last_state >= ca_connected),
					sizeof(web_ended_reason));
		}
		else if (web_last_state >= ca_connected)
		{
			Q_strlcpy(web_ended, "disconnected", sizeof(web_ended));
			Q_strlcpy(web_ended_reason, "disconnected", sizeof(web_ended_reason));
		}
		else
		{
			Q_strlcpy(web_ended, "the connect was given up", sizeof(web_ended));
			Q_strlcpy(web_ended_reason, "given-up", sizeof(web_ended_reason));
		}
	}
	else if ((cls.state == ca_connecting) && (web_last_state != ca_connecting))
	{
		/* a new connect */
		web_ended[0] = '\0';
		web_ended_reason[0] = '\0';
		web_ended_what[0] = '\0';
		web_full_refusals = 0;
	}

	if (cls.state != ca_disconnected)
	{
		if (cls.state < ca_connected)
		{
			web_note[0] = '\0';
			web_reason[0] = '\0';
			web_what[0] = '\0';
			web_last_print[0] = '\0';
		}

		web_last_remote = remote;
		Q_strlcpy(web_last_server, cls.servername, sizeof(web_last_server));
	}

	web_last_state = cls.state;

	/* the rooms, when something changed; why one failed, once */
	NETV_GetStatus(NS_SERVER, &host);
	NETV_GetStatus(NS_CLIENT, &join);
	web_room_track(&host, &web_host_was_ready, &web_host_reason);
	web_room_track(&join, &web_join_was_ready, &web_join_reason);

	/* this page runs the server, and its own player is in the game */
	hosting = (sv_frame >= 0);
	host_in = hosting && (cls.state == ca_active) && !strcmp(cls.servername, "localhost");

	/* the room is announced once the host's own player is in the game,
	   and stays so while it is ready (a map change included) */
	if ((host.state == NETV_READY) && host_in && strcmp(host.room, web_last_room))
	{
		Q_strlcpy(web_last_room, host.room, sizeof(web_last_room));
		web_announce_room(&host);
	}
	else if (host.state != NETV_READY)
	{
		web_last_room[0] = '\0';
	}

	json[0] = '{';
	json[1] = '\0';
	web_json_room(json, sizeof(json), "host", &host, web_host_reason);
	Q_strlcat(json, ",", sizeof(json));
	web_json_room(json, sizeof(json), "join", &join, web_join_reason);
	Q_strlcat(json, ",\"relay\":", sizeof(json));
	web_json_string(json, sizeof(json), NETV_RelayConfigured() ? "yes" : "");
	Q_strlcat(json, ",\"client\":", sizeof(json));
	web_json_string(json, sizeof(json), web_client_state_name(cls.state));
	Q_strlcat(json, ",\"server\":", sizeof(json));
	web_json_string(json, sizeof(json), (cls.state != ca_disconnected) ? cls.servername : "");
	Q_strlcat(json, ",\"ended\":", sizeof(json));
	web_json_string(json, sizeof(json), web_ended);
	Q_strlcat(json, ",\"endedReason\":", sizeof(json));
	web_json_string(json, sizeof(json), web_ended_reason);
	Q_strlcat(json, ",\"endedWhat\":", sizeof(json));
	web_json_string(json, sizeof(json), web_ended_what);
	Q_strlcat(json, host_in ? ",\"hostInGame\":true" : ",\"hostInGame\":false", sizeof(json));
	Q_strlcat(json, ",\"announced\":", sizeof(json));
	web_json_string(json, sizeof(json), web_last_room);
	web_json_players(json, sizeof(json), hosting);
	Q_strlcat(json, "}", sizeof(json));

	/* cut off (Q_strlcat fills the buffer to its end, and nothing more
	   gets in): never send broken JSON; the bounds above keep it far
	   from that */
	if (strlen(json) >= sizeof(json) - 1)
	{
		Q_strlcpy(json, "{\"overflow\":true}", sizeof(json));
	}

	if (strcmp(json, web_last_status))
	{
		Q_strlcpy(web_last_status, json, sizeof(web_last_status));
		web_net_status(json);
	}

}

#endif /* __EMSCRIPTEN__ */
