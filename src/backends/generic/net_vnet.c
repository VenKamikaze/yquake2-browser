/*
 * Copyright (C) 2025 the Yamagi Quake II browser port contributors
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
 * The vnet net driver: rooms of a vnet relay as a third transport next to
 * loopback and UDP. See header/net_vnet.h. The status API follows the
 * vnet driver of the Doom Legacy browser port (doomlegacy-browser
 * src/i_vnet.h); the code is this engine's own.
 *
 * =======================================================================
 */

#include <stdarg.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <time.h>

#include "../../common/header/common.h"
#include "header/net_vnet.h"

/* "room:" followed by the code. */
#define ROOM_PREFIX "room:"
#define ROOM_PREFIX_LEN 5
#define ROOM_CODE_LEN 6

qboolean
NET_IsRoomAddress(const char *s)
{
	int i;

	if (!s)
	{
		return false;
	}

	for (i = 0; i < ROOM_PREFIX_LEN; i++)
	{
		char c = s[i];

		if ((c >= 'A') && (c <= 'Z'))
		{
			c = c - 'A' + 'a';
		}

		if (c != ROOM_PREFIX[i])
		{
			return false;
		}
	}

	return true;
}

/* vnet's room codes: 6 symbols of this alphabet (no I, O, 0, 1). */
static const char room_alphabet[] = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";

qboolean
NET_BareRoomCode(const char *s, char *out)
{
	int i;

	if (!s || (strlen(s) != ROOM_CODE_LEN))
	{
		return false;
	}

	for (i = 0; i < ROOM_CODE_LEN; i++)
	{
		char c = s[i];

		if ((c >= 'a') && (c <= 'z'))
		{
			c = c - 'a' + 'A';
		}

		if (!strchr(room_alphabet, c))
		{
			return false;
		}

		out[i] = c;
	}

	out[ROOM_CODE_LEN] = '\0';

	return true;
}

#ifdef USE_VNET

/* Upper-cases a code of exactly 6 symbols of the alphabet into out (7 bytes).
   s may continue after the code (len says where the code ends). */
static qboolean
NETV_ParseCode(const char *s, size_t len, char *out)
{
	size_t i;

	if (len != ROOM_CODE_LEN)
	{
		return false;
	}

	for (i = 0; i < ROOM_CODE_LEN; i++)
	{
		char c = s[i];

		if ((c >= 'a') && (c <= 'z'))
		{
			c = c - 'a' + 'A';
		}

		if (!c || !strchr(room_alphabet, c))
		{
			return false;
		}

		out[i] = c;
	}

	out[ROOM_CODE_LEN] = '\0';

	return true;
}
#endif

#ifndef USE_VNET

/* ---------------------------------------------------------------------
   A build without vnet (WITH_VNET=no): no rooms. */

void NETV_Init(void) {}
void NETV_Config(qboolean multiplayer) {}
void NET_Frame(void) {}
void NET_LeaveRoomSoon(void) {}
void NETV_Sleep(int msec) {}

int
NETV_LimitSleep(int msec)
{
	return msec;
}

qboolean
NETV_GetPacket(netsrc_t sock, netadr_t *from, sizebuf_t *msg)
{
	return false;
}

void
NETV_SendPacket(netsrc_t sock, int length, const void *data, netadr_t to)
{
}

qboolean
NETV_StringToAdr(const char *s, netadr_t *a)
{
	Com_Printf("%s: this build has no vnet support (rooms need WITH_VNET=yes)\n", s);
	return false;
}

char *
NETV_AdrToString(netadr_t a)
{
	return "room:?";
}

qboolean
NETV_CompareAdr(netadr_t a, netadr_t b, qboolean port)
{
	return false;
}

qboolean
NETV_GetStatus(netsrc_t sock, netv_status_t *out)
{
	memset(out, 0, sizeof(*out));
	out->relay_rtt_ms = -1;
	out->retry_in_ms = -1;
	out->transport = "";
	return false;
}

qboolean
NETV_RelayConfigured(void)
{
	return false;
}

qboolean
NETV_Active(void)
{
	return false;
}

qboolean
NET_RoomFailed(const char *servername)
{
	return false;
}

qboolean
NET_AddressGone(netadr_t adr)
{
	return false;
}

#else /* USE_VNET */

#include "header/net_frag.h"
#include "vnet.h"

/* What to check when the relay can't be reached: natively the player's
   net_relay_udp, in the browser the page's relay (web/config.js). */
#ifdef __EMSCRIPTEN__
#define RELAY_HINT "is the relay running, and does it accept this page's origin?"
#define RELAY_NONE "this page has no relay configured (web/config.js)"
#define RELAY_STATUS_NONE "none configured (web/config.js)"
#else
#define RELAY_HINT "is net_relay_udp right, and is the relay running?"
#define RELAY_NONE "no relay is configured (set net_relay_udp to the relay's host:port)"
#define RELAY_STATUS_NONE "none configured (net_relay_udp)"
#endif

/* A joiner whose context failed asks again at most this often. */
#define CLIENT_RETRY_MS 5000

/* A client that disconnected leaves its room after this long, unless it
   sends to it again ("reconnect" waits 1.5 s, CL_Reconnect_f). */
#define CLIENT_LEAVE_MS 5000

/* The client's connection asks about its room every frame
   (NET_RoomFailed); a room asked about this recently is in use. */
#define CLIENT_IN_USE_MS 3000

/* The host's next room after a failure: 5 s, doubling up to 60 s. */
#define HOST_RETRY_FIRST_MS 5000
#define HOST_RETRY_MAX_MS 60000

/* NET_Sleep of a dedicated server that also has UDP sockets: select() on
   them for at most this long, so the room's datagrams wait no longer. */
#define MIXED_SLEEP_MS 2

typedef struct
{
	netadr_t to;
	int len;
	byte data[MAX_MSGLEN];
} netv_pending_t;

typedef struct
{
	vnet *ctx;
	int sock;                         /* vnet socket handle */
	netv_state_t state;
	unsigned int generation;          /* of ctx; addresses carry it in scope_id */
	char wanted[ROOM_CODE_LEN + 1];   /* NS_CLIENT: the code to join */
	char room[ROOM_CODE_LEN + 1];     /* the room's code once READY */
	char self[24];
	int max_members;
	int relay_rtt_ms;
	const char *transport;
	qboolean was_ready;               /* this context reached READY */

	int error;
	char error_text[256];
	int failed_ms;                    /* when the last context failed */

	int retry_ms;                     /* NS_SERVER: next room at (if retrying) */
	int retry_delay;                  /* NS_SERVER: the wait after the next failure */
	qboolean retrying;
	qboolean permanent;               /* NS_SERVER: no retry until the relay changes */

	qboolean leaving;                 /* NS_CLIENT: leave at leave_ms */
	int leave_ms;
	int in_use_ms;                    /* NS_CLIENT: the client's connection
	                                     last asked about this room then */

	char relay_key[512];              /* the relay settings of the last context */

	netf_sender_t sender;
	netv_pending_t pending[NETV_PENDING];
	int npending;
	netv_counters_t counters;
	netf_table_t table;
} netv_slot_t;

static netv_slot_t slots[2];          /* NS_CLIENT, NS_SERVER */
static unsigned int netv_generation;
static qboolean netv_multiplayer;
static qboolean netv_initialized;
static int netv_last_frame_ms;

static cvar_t *net_relay;
static cvar_t *net_relay_udp;
static cvar_t *net_relay_wt;
static cvar_t *net_relay_certhash;
static cvar_t *net_room;

#ifdef __EMSCRIPTEN__
/* The page's relay, from the environment at the start (NETV_Init). The
   cvars only show it: "set net_relay URL u" (Cvar_FullSet) would get
   past their CVAR_NOSET, so nothing reads them. */
static char netv_page_relay[512];
static char netv_page_relay_wt[512];
static char netv_page_certhash[80];
#endif

static void NETV_Status_f(void);

/* ------------------------------------------------------------------- */

/* Milliseconds since then, without signed overflow when the clock wraps. */
static int
NETV_Since(int then)
{
	return (int)((unsigned int)Sys_Milliseconds() - (unsigned int)then);
}

static unsigned short
NETV_PortFromNet(unsigned short port)
{
	const byte *b = (const byte *)&port;

	return (unsigned short)((b[0] << 8) | b[1]);
}

static unsigned short
NETV_PortToNet(unsigned short port)
{
	unsigned short out;
	byte *b = (byte *)&out;

	b[0] = (byte)(port >> 8);
	b[1] = (byte)(port & 0xff);

	return out;
}

/* splitmix64: spreads the bits of the inputs to a packet id seed */
static uint64_t
NETV_Mix(uint64_t x)
{
	x += 0x9E3779B97F4A7C15ULL;
	x = (x ^ (x >> 30)) * 0xBF58476D1CE4E5B9ULL;
	x = (x ^ (x >> 27)) * 0x94D049BB133111EBULL;
	return x ^ (x >> 31);
}

/* A random number that differs between runs and between processes started
   together (randk() is the same sequence in every run). */
static uint64_t
NETV_Random(void)
{
	static uint64_t state;
	int local;

	state = NETV_Mix(state ^ (uint64_t)time(NULL) ^
			((uint64_t)(unsigned int)Sys_Milliseconds() << 24) ^
			((uint64_t)(size_t)&local << 8));

	return state;
}

static void
NETV_Log(void *user, int level, const char *msg)
{
	/* vnet's errors; and the line that shows vnet itself took the
	   impairment from VNET_IMPAIR (the relay tests look for it) */
	if ((level <= VNET_LOG_ERROR) ||
		((level == VNET_LOG_INFO) && !strncmp(msg, "impairment from ", 16)))
	{
		Com_Printf("vnet: %s\n", msg);
	}
	else
	{
		Com_DPrintf("vnet: %s\n", msg);
	}
}

/* A message about a room: the console and stdout, flushed at once, as a
   dedicated server's log is often a file or a pipe (the room code must
   reach whoever hosts without waiting for the buffer to fill). */
static void
NETV_Say(const char *fmt, ...)
{
	char text[1024];
	va_list ap;

	va_start(ap, fmt);
	vsnprintf(text, sizeof(text), fmt, ap);
	va_end(ap);

	Com_Printf("%s", text);
	fflush(stdout);
}

/* The relay as this build uses it: the UDP address natively, the
   WebSocket URL in the browser. "" if none. */
static const char *
NETV_RelayName(void)
{
#ifdef __EMSCRIPTEN__
	return netv_page_relay;
#else
	if (net_relay_udp && net_relay_udp->string[0])
	{
		return net_relay_udp->string;
	}

	/* vnet natively also takes `relay` when it has no scheme */
	if (net_relay && net_relay->string[0] && !strstr(net_relay->string, "://"))
	{
		return net_relay->string;
	}

	return "";
#endif
}

qboolean
NETV_RelayConfigured(void)
{
	return NETV_RelayName()[0] != '\0';
}

static qboolean NETV_WantHost(void);

qboolean
NETV_Active(void)
{
	int i;

	for (i = 0; i < 2; i++)
	{
		if (slots[i].ctx && ((slots[i].state == NETV_CONNECTING) ||
			(slots[i].state == NETV_READY)))
		{
			return true;
		}
	}

	/* a host between two rooms (the next one comes after a wait) */
	return slots[NS_SERVER].retrying && !slots[NS_SERVER].permanent &&
		NETV_WantHost();
}

/* All the relay settings in one string, to see whether they changed since
   a context was made. */
static void
NETV_RelayKey(char *out, size_t size)
{
#ifdef __EMSCRIPTEN__
	snprintf(out, size, "%s\n%s\n%s", netv_page_relay, netv_page_relay_wt, netv_page_certhash);
#else
	snprintf(out, size, "%s\n%s\n%s\n%s", net_relay->string, net_relay_udp->string,
			net_relay_wt->string, net_relay_certhash->string);
#endif
}

/* ------------------------------------------------------------------- */
/* Addresses */

static void
NETV_ToVnetAddr(const netadr_t *a, vnet_addr *v)
{
	memset(v, 0, sizeof(*v));
	v->family = VNET_AF_IPV4;
	memcpy(v->bytes, a->ip, 4);
	v->port = NETV_PortFromNet(a->port);
}

static void
NETV_FromVnetAddr(const netv_slot_t *slot, const vnet_addr *v, netadr_t *a)
{
	memset(a, 0, sizeof(*a));
	a->type = NA_VNET;
	memcpy(a->ip, v->bytes, 4);
	a->port = NETV_PortToNet(v->port);
	memcpy(a->ipx, slot->room, ROOM_CODE_LEN);
	a->scope_id = slot->generation;
}

qboolean
NETV_StringToAdr(const char *s, netadr_t *a)
{
	const char *p, *end;
	char code[ROOM_CODE_LEN + 1];
	int ip[4] = {10, 0, 0, 1};
	long port = 0;

	memset(a, 0, sizeof(*a));

	if (!NET_IsRoomAddress(s))
	{
		return false;
	}

	p = s + ROOM_PREFIX_LEN;

	for (end = p; *end && *end != '/' && *end != ':'; end++)
	{
	}

	if (!NETV_ParseCode(p, end - p, code))
	{
		Com_Printf("%s is not a room address: the code is 6 letters and digits (room:K7M2QX)\n", s);
		return false;
	}

	p = end;

	if (*p == '/')
	{
		int n = 0;

		if ((sscanf(p + 1, "%3d.%3d.%3d.%3d%n", &ip[0], &ip[1], &ip[2], &ip[3], &n) != 4) ||
			(ip[0] < 0) || (ip[0] > 255) || (ip[1] < 0) || (ip[1] > 255) ||
			(ip[2] < 0) || (ip[2] > 255) || (ip[3] < 0) || (ip[3] > 255))
		{
			Com_Printf("%s is not a room address: bad member address\n", s);
			return false;
		}

		p += 1 + n;
	}

	if (*p == ':')
	{
		char *after;

		port = strtol(p + 1, &after, 10);

		if ((after == p + 1) || *after || (port < 1) || (port > 65535))
		{
			Com_Printf("%s is not a room address: bad port\n", s);
			return false;
		}

		p = after;
	}

	if (*p)
	{
		Com_Printf("%s is not a room address (room:CODE)\n", s);
		return false;
	}

	if (!NETV_RelayConfigured())
	{
		Com_Printf("Can't reach %s: " RELAY_NONE "\n", s);
		return false;
	}

	a->type = NA_VNET;
	a->ip[0] = ip[0];
	a->ip[1] = ip[1];
	a->ip[2] = ip[2];
	a->ip[3] = ip[3];
	a->port = NETV_PortToNet((unsigned short)port);
	memcpy(a->ipx, code, ROOM_CODE_LEN);
	a->scope_id = 0;

	return true;
}

char *
NETV_AdrToString(netadr_t a)
{
	static char s[64];
	char code[ROOM_CODE_LEN + 1];

	memcpy(code, a.ipx, ROOM_CODE_LEN);
	code[ROOM_CODE_LEN] = '\0';

	snprintf(s, sizeof(s), "room:%s/%i.%i.%i.%i:%i", code, a.ip[0], a.ip[1],
			a.ip[2], a.ip[3], NETV_PortFromNet(a.port));

	return s;
}

qboolean
NETV_CompareAdr(netadr_t a, netadr_t b, qboolean port)
{
	if ((a.type != NA_VNET) || (b.type != NA_VNET))
	{
		return false;
	}

	if (memcmp(a.ip, b.ip, 4) || memcmp(a.ipx, b.ipx, ROOM_CODE_LEN) ||
		(a.scope_id != b.scope_id))
	{
		return false;
	}

	return !port || (a.port == b.port);
}

/* ------------------------------------------------------------------- */
/* Contexts */

static const char *
NETV_Reason(int err, qboolean was_ready)
{
	switch (err)
	{
		case VNET_ETIMEDOUT:
			return was_ready ? "timed out: the relay went silent" :
				"timed out: the relay did not answer (" RELAY_HINT ")";
		case VNET_ECONNREFUSED:
			return "relay unreachable (" RELAY_HINT ")";
		case VNET_ENOROOM:
			return "no such room (check the code)";
		default:
			return vnet_strerror(err);
	}
}

static void
NETV_ResetFrag(netv_slot_t *slot)
{
	uint64_t seed;

	/* A random first packet id for each context, so that a sender that
	   restarts with the same address can't have a stale fragment joined
	   to a new one (randk() is the same sequence in every run). */
	seed = NETV_Mix((uint64_t)time(NULL) ^ NETV_Mix(vnet_time(slot->ctx)) ^
			NETV_Mix((uint64_t)(size_t)slot ^ ((uint64_t)netv_generation << 32)) ^
			(uint64_t)(unsigned int)Sys_Milliseconds());

	NETF_SenderInit(&slot->sender, (uint16_t)(seed >> 16));
	NETF_TableInit(&slot->table);
}

static void
NETV_Destroy(netv_slot_t *slot)
{
	if (slot->ctx)
	{
		vnet_destroy(slot->ctx);
		slot->ctx = NULL;
	}

	slot->sock = -1;
	slot->counters.pending_dropped += slot->npending;
	slot->npending = 0;
	slot->room[0] = '\0';
	slot->self[0] = '\0';
	slot->max_members = 0;
	slot->relay_rtt_ms = -1;
	slot->transport = "";
	slot->leaving = false;
}

/* Records a failure: the context is destroyed (it leaves its room), the
   slot stays FAILED with the reason until it is reported or replaced. */
static void
NETV_Fail(netv_slot_t *slot, int err, const char *text)
{
	slot->error = err;
	snprintf(slot->error_text, sizeof(slot->error_text), "%s", text);
	slot->failed_ms = Sys_Milliseconds();
	slot->state = NETV_FAILED;
	NETV_Destroy(slot);
}

/* Makes a new context: a room is created (code NULL) or joined. False with
   the reason in slot->error_text if vnet refused at once. */
static qboolean
NETV_Create(netv_slot_t *slot, const char *code, int port)
{
	vnet_config cfg;
	int err = VNET_OK;
	char text[256];
	const char *relay = NETV_RelayName();
#ifndef __EMSCRIPTEN__
	vnet_addr relay_addr;
	char numeric[64];
#endif

	NETV_Destroy(slot);
	memset(&slot->counters, 0, sizeof(slot->counters));
	slot->error = 0;
	slot->error_text[0] = '\0';
	slot->was_ready = false;

	if (++netv_generation == 0)
	{
		netv_generation = 1;
	}

	slot->generation = netv_generation;
	slot->in_use_ms = Sys_Milliseconds() - CLIENT_IN_USE_MS;
	NETV_RelayKey(slot->relay_key, sizeof(slot->relay_key));

	vnet_config_init(&cfg);
	cfg.backend = VNET_BACKEND_RELAY_AUTO;
	cfg.room = code;
	cfg.log = NETV_Log;

#ifdef __EMSCRIPTEN__
	cfg.relay = relay;
	cfg.relay_wt = netv_page_relay_wt[0] ? netv_page_relay_wt : NULL;
	cfg.relay_cert_sha256 = netv_page_certhash[0] ? netv_page_certhash : NULL;
	/* A datagram or a change of the transport wakes the page, which
	   runs a pass of the main loop if the tab is hidden (web.c): a
	   hidden tab gets no animation frames and slow timers. */
	cfg.wake = Sys_WebWake;
#else
	/* A host name is looked up here, once (it blocks like any other
	   lookup of the engine's, NET_StringToAdr), and vnet gets the number. */
	err = vnet_resolve_host(relay, VNET_FAMILY_ANY, &relay_addr);

	if ((err < 0) || (vnet_addr_to_string(&relay_addr, numeric, sizeof(numeric)) < 0))
	{
		snprintf(text, sizeof(text), "can't resolve the relay address \"%s\" (%s; expected host:port)",
				relay, vnet_strerror(err < 0 ? err : VNET_EINVAL));
		NETV_Fail(slot, err < 0 ? err : VNET_EINVAL, text);
		return false;
	}

	cfg.relay_udp = numeric;
#endif

	slot->ctx = vnet_create(&cfg, &err);

	if (!slot->ctx)
	{
		snprintf(text, sizeof(text), "vnet refused the relay settings (%s)", vnet_strerror(err));
		NETV_Fail(slot, err, text);
		return false;
	}

	if (port)
	{
		slot->sock = vnet_open(slot->ctx, (uint16_t)port);
	}
	else
	{
		int tries;

		/* A joiner's port is random (49152..65535), not vnet's first
		   free one: the relay gives a new member the lowest free
		   10.0.0.N, so a player who vanished without a disconnect (a
		   crash, a closed tab) and the next one to join would have
		   the same address and port, and the server would reject the
		   new one as a "reconnect too soon" until the old one timed
		   out. */
		for (tries = 0; tries < 16; tries++)
		{
			slot->sock = vnet_open(slot->ctx,
					(uint16_t)(49152 + NETV_Random() % 16384));

			if (slot->sock != VNET_EADDRINUSE)
			{
				break;
			}
		}

		if (slot->sock == VNET_EADDRINUSE)
		{
			slot->sock = vnet_open(slot->ctx, 0);
		}
	}

	if (slot->sock < 0)
	{
		snprintf(text, sizeof(text), "can't open a socket in the room (%s)", vnet_strerror(slot->sock));
		NETV_Fail(slot, slot->sock, text);
		return false;
	}

	NETV_ResetFrag(slot);
	slot->state = NETV_CONNECTING;
	slot->transport = "";

	return true;
}

/* Polls a context and notices a change of state. Returns the new state
   when it changed, else -1. */
static int
NETV_Pump(netv_slot_t *slot)
{
	vnet_status_info st;
	int state;

	if (!slot->ctx)
	{
		return -1;
	}

	vnet_poll(slot->ctx);
	state = vnet_status(slot->ctx, &st);

	if (state == VNET_STATUS_READY)
	{
		slot->relay_rtt_ms = st.relay_rtt_ms;

		if (slot->state == NETV_READY)
		{
			return -1;
		}

		/* the relay's code goes to the console, net_room, userinfo
		   "ip" and addresses: only a well-formed one */
		size_t len = 0;

		while ((len < sizeof(st.room)) && st.room[len])
		{
			len++;
		}

		if (!NETV_ParseCode(st.room, len, slot->room))
		{
			slot->room[0] = '\0';
			slot->error = VNET_EPROTO;
			return NETV_FAILED;
		}
		snprintf(slot->self, sizeof(slot->self), "%i.%i.%i.%i", st.self.bytes[0],
				st.self.bytes[1], st.self.bytes[2], st.self.bytes[3]);

		slot->max_members = st.max_members;
		slot->transport = st.transport ? st.transport : "";
		slot->state = NETV_READY;
		slot->was_ready = true;

		return NETV_READY;
	}

	if (state == VNET_STATUS_FAILED)
	{
		slot->error = st.error;
		return NETV_FAILED;
	}

	return -1;
}

/* Hands one packet to vnet through the shim. */
static void
NETV_Transmit(netv_slot_t *slot, const void *data, int length, const netadr_t *to)
{
	netf_wire_t wire[2];
	netf_stats_t stats;
	vnet_addr addr;
	int n, i, r;

	memset(&stats, 0, sizeof(stats));
	n = NETF_Encode(&slot->sender, &stats, data, (size_t)length, wire);

	if (n < 0)
	{
		slot->counters.send_errors++;
		Com_DPrintf("NETV_SendPacket: packet of %i bytes is too long\n", length);
		return;
	}

	slot->counters.sent++;
	slot->counters.sent_whole += stats.sent_whole;
	slot->counters.sent_fragmented += stats.sent_fragmented;
	NETV_ToVnetAddr(to, &addr);

	for (i = 0; i < n; i++)
	{
		r = vnet_sendto(slot->ctx, slot->sock, wire[i].data, wire[i].len, &addr);

		if (r >= 0)
		{
			continue;
		}

		/* EAGAIN, EIO and ENOTCONN are a dropped datagram, as a full
		   socket buffer is over UDP: netchan resends what matters */
		if ((r == VNET_EAGAIN) || (r == VNET_EIO) || (r == VNET_ENOTCONN))
		{
			slot->counters.send_dropped++;
		}
		else
		{
			slot->counters.send_errors++;
			Com_DPrintf("NETV_SendPacket: %s to %s\n", vnet_strerror(r), NETV_AdrToString(*to));
		}
	}
}

static void
NETV_FlushPending(netv_slot_t *slot)
{
	int i;

	for (i = 0; i < slot->npending; i++)
	{
		NETV_Transmit(slot, slot->pending[i].data, slot->pending[i].len, &slot->pending[i].to);
	}

	slot->npending = 0;
}

static void
NETV_Hold(netv_slot_t *slot, const void *data, int length, const netadr_t *to)
{
	netv_pending_t *p;

	if ((slot->npending >= NETV_PENDING) || (length > MAX_MSGLEN) || (length < 0))
	{
		slot->counters.pending_dropped++;
		return;
	}

	p = &slot->pending[slot->npending++];
	p->to = *to;
	p->len = length;
	memcpy(p->data, data, length);
}

/* ------------------------------------------------------------------- */
/* The host's room (NS_SERVER) */

static qboolean
NETV_WantHost(void)
{
	float dedicated = Cvar_VariableValue("dedicated");
	float maxclients = Cvar_VariableValue("maxclients");

	/* a dedicated server's single player is remote too */
	return netv_multiplayer && NETV_RelayConfigured() &&
		(Com_ServerState() != 0) && (maxclients > (dedicated ? 0 : 1));
}

static int
NETV_HostPort(void)
{
	int port = (int)Cvar_VariableValue("port");

	if ((port <= 0) || (port > 65535))
	{
		port = PORT_SERVER;
	}

	return port;
}

static void
NETV_SetRoomCvar(const char *code)
{
	if (net_room && strcmp(net_room->string, code))
	{
		Cvar_ForceSet("net_room", code);
	}
}

static void
NETV_HostRetry(netv_slot_t *slot, const char *what)
{
	char text[512];

	if ((slot->error == VNET_EPROTO) || (slot->error == VNET_EINVAL) ||
		(slot->error == VNET_ENOTSUP))
	{
		slot->permanent = true;
		snprintf(text, sizeof(text), "%s. Rooms are off until the relay setting changes.", what);
	}
	else
	{
		if (slot->retry_delay < HOST_RETRY_FIRST_MS)
		{
			slot->retry_delay = HOST_RETRY_FIRST_MS;
		}

		slot->retrying = true;
		slot->retry_ms = Sys_Milliseconds() + slot->retry_delay;
		snprintf(text, sizeof(text), "%s. A new room in %i s.", what, slot->retry_delay / 1000);

		slot->retry_delay *= 2;

		if (slot->retry_delay > HOST_RETRY_MAX_MS)
		{
			slot->retry_delay = HOST_RETRY_MAX_MS;
		}
	}

	NETV_Say("%s\n", text);
}

static void
NETV_HostFrame(void)
{
	netv_slot_t *slot = &slots[NS_SERVER];
	char what[512];
	char room[ROOM_CODE_LEN + 1];
	int changed;

	if (!NETV_WantHost())
	{
		if (slot->ctx)
		{
			if (slot->state == NETV_READY)
			{
				NETV_Say("Left room %s.\n", slot->room);
			}

			NETV_Destroy(slot);
		}

		slot->state = NETV_OFF;
		slot->retrying = false;
		slot->retry_delay = 0;
		NETV_SetRoomCvar("");
		return;
	}

	if (!slot->ctx)
	{
		if (slot->permanent)
		{
			return;
		}

		if (slot->retrying && (NETV_Since(slot->retry_ms) < 0))
		{
			return;
		}

		slot->retrying = false;

		if (!NETV_Create(slot, NULL, NETV_HostPort()))
		{
			snprintf(what, sizeof(what), "Can't create a room on relay %s: %s",
					NETV_RelayName(), slot->error_text);
			NETV_HostRetry(slot, what);
		}

		return;
	}

	changed = NETV_Pump(slot);

	if (changed == NETV_READY)
	{
		int players = (int)Cvar_VariableValue("maxclients");

		if (!Cvar_VariableValue("dedicated"))
		{
			players--; /* the host's own player is local */
		}

		slot->retry_delay = 0;
		NETV_SetRoomCvar(slot->room);
#ifndef __EMSCRIPTEN__
		NETV_Say("Room code: %s\n", slot->room);
		NETV_Say("Players join with \"connect room:%s\" (relay %s; you are %s, the room takes %i members).\n",
				slot->room, NETV_RelayName(), slot->self, slot->max_members);
#else
		/* The browser says the code once the host's own player is in
		   the game (web.c), not while it still loads the map: a player
		   joining then can overflow the host's reliable buffer.
		   WebTransport, or the WebSocket it fell back to: */
		NETV_Say("Room made: connected to the relay by %s.\n", slot->transport);
#endif

		if ((slot->max_members > 0) && (players > slot->max_members - 1))
		{
			NETV_Say("Warning: maxclients allows %i players from outside, the room only %i besides the host.\n",
					players, slot->max_members - 1);
		}
	}
	else if (changed == NETV_FAILED)
	{
		qboolean was_ready = slot->was_ready;

		snprintf(room, sizeof(room), "%s", slot->room);

		if (was_ready)
		{
			snprintf(what, sizeof(what), "Room %s closed: %s", room, NETV_Reason(slot->error, true));
		}
		else
		{
			snprintf(what, sizeof(what), "Can't create a room on relay %s: %s",
					NETV_RelayName(), NETV_Reason(slot->error, false));
		}

		NETV_Fail(slot, slot->error, NETV_Reason(slot->error, was_ready));
		NETV_SetRoomCvar("");
		NETV_HostRetry(slot, what);
	}
}

/* ------------------------------------------------------------------- */
/* The client's room (NS_CLIENT) */

static void
NETV_ClientFrame(void)
{
	netv_slot_t *slot = &slots[NS_CLIENT];
	char text[512];
	int changed;

	if (!slot->ctx)
	{
		return;
	}

	if (slot->leaving && (NETV_Since(slot->leave_ms) >= 0))
	{
		Com_DPrintf("Left room %s.\n", slot->wanted);
		NETV_Destroy(slot);
		slot->state = NETV_OFF;
		return;
	}

	changed = NETV_Pump(slot);

	if (changed == NETV_READY)
	{
		NETV_Say("Joined room %s as %s.\n", slot->room, slot->self);
#ifdef __EMSCRIPTEN__
		NETV_Say("Room %s: connected to the relay by %s.\n", slot->room, slot->transport);
#endif
		NETV_FlushPending(slot);
	}
	else if (changed == NETV_FAILED)
	{
		qboolean was_ready = slot->was_ready;

		if (was_ready)
		{
			snprintf(text, sizeof(text), "Lost room %s: %s.", slot->wanted,
					NETV_Reason(slot->error, true));
		}
		else
		{
			snprintf(text, sizeof(text), "Can't join room %s on relay %s: %s.",
					slot->wanted, NETV_RelayName(), NETV_Reason(slot->error, false));
		}

		NETV_Say("%s\n", text);
		NETV_Fail(slot, slot->error, NETV_Reason(slot->error, was_ready));
	}
}

static void
NETV_ClientSend(netv_slot_t *slot, int length, const void *data, netadr_t to)
{
	char code[ROOM_CODE_LEN + 1];
	char text[512];

	memcpy(code, to.ipx, ROOM_CODE_LEN);
	code[ROOM_CODE_LEN] = '\0';

	if (strcmp(code, slot->wanted) || (slot->state == NETV_OFF))
	{
		/* another room: only an address from a string starts a join (one
		   seen on an earlier context belongs to a room left since) */
		if (to.scope_id != 0)
		{
			return;
		}

		/* There is one joined room. The client's connection (connecting
		   or in the game) keeps it: a ping or an rcon to another room
		   would end that connection, so it is refused. "connect"
		   disconnects first, which lets the room go. */
		if (slot->ctx && !slot->leaving && (slot->state != NETV_FAILED) &&
			(NETV_Since(slot->in_use_ms) < CLIENT_IN_USE_MS))
		{
			Com_Printf("Not sent to room %s: this client is in room %s, one room at a time (disconnect first).\n",
					code, slot->wanted);
			slot->counters.send_dropped++;
			return;
		}

		NETV_Destroy(slot);
		slot->state = NETV_OFF;
		snprintf(slot->wanted, sizeof(slot->wanted), "%s", code);

		if (!NETV_Create(slot, code, 0))
		{
			snprintf(text, sizeof(text), "Can't join room %s on relay %s: %s.",
					code, NETV_RelayName(), slot->error_text);
			NETV_Say("%s\n", text);
			return;
		}
	}
	else if (slot->state == NETV_FAILED)
	{
		if ((to.scope_id != 0) || (NETV_Since(slot->failed_ms) < CLIENT_RETRY_MS))
		{
			slot->counters.pending_dropped++;
			return;
		}

		if (!NETV_Create(slot, code, 0))
		{
			snprintf(text, sizeof(text), "Can't join room %s on relay %s: %s.",
					code, NETV_RelayName(), slot->error_text);
			NETV_Say("%s\n", text);
			return;
		}
	}
	else if (to.scope_id && (to.scope_id != slot->generation))
	{
		return;
	}

	slot->leaving = false;

	if (slot->state == NETV_CONNECTING)
	{
		NETV_Hold(slot, data, length, &to);
	}
	else if (slot->state == NETV_READY)
	{
		NETV_Transmit(slot, data, length, &to);
	}
}

/* ------------------------------------------------------------------- */
/* The driver's entry points */

void
NETV_Init(void)
{
	int i;

	if (netv_initialized)
	{
		return;
	}

	netv_initialized = true;

	for (i = 0; i < 2; i++)
	{
		slots[i].sock = -1;
		slots[i].relay_rtt_ms = -1;
		slots[i].transport = "";
	}

	/* Empty by default: no relay address is built in (the browser page
	   sets net_relay from its configuration). Only the native relay is
	   kept in config.cfg; the browser's comes from the page each time. */
#ifdef __EMSCRIPTEN__
	/* The browser's relay is the page's alone (web/config.js, or a
	   test page's relay= on this machine): the page hands it over in
	   the environment, read here once, and nothing in the game (a
	   command line from a link, the console, a config) can point the
	   game at another relay. The cvars show it, read-only. */
	{
		const char *e;

		e = getenv("Q2_NET_RELAY");
		Q_strlcpy(netv_page_relay, e ? e : "", sizeof(netv_page_relay));
		e = getenv("Q2_NET_RELAY_WT");
		Q_strlcpy(netv_page_relay_wt, e ? e : "", sizeof(netv_page_relay_wt));
		e = getenv("Q2_NET_RELAY_CERTHASH");
		Q_strlcpy(netv_page_certhash, e ? e : "", sizeof(netv_page_certhash));
	}

	net_relay = Cvar_Get("net_relay", "", CVAR_NOSET);
	net_relay_udp = Cvar_Get("net_relay_udp", "", CVAR_NOSET);
	net_relay_wt = Cvar_Get("net_relay_wt", "", CVAR_NOSET);
	net_relay_certhash = Cvar_Get("net_relay_certhash", "", CVAR_NOSET);
	Cvar_ForceSet("net_relay", netv_page_relay);
	Cvar_ForceSet("net_relay_udp", "");
	Cvar_ForceSet("net_relay_wt", netv_page_relay_wt);
	Cvar_ForceSet("net_relay_certhash", netv_page_certhash);
#else
	net_relay = Cvar_Get("net_relay", "", 0);
	net_relay_udp = Cvar_Get("net_relay_udp", "", CVAR_ARCHIVE);
	net_relay_wt = Cvar_Get("net_relay_wt", "", 0);
	net_relay_certhash = Cvar_Get("net_relay_certhash", "", 0);
#endif
	net_room = Cvar_Get("net_room", "", CVAR_NOSET);

	/* a code left over from a configuration file means nothing */
	Cvar_ForceSet("net_room", "");

	Cmd_AddCommand("net_status", NETV_Status_f);
}

void
NETV_Config(qboolean multiplayer)
{
	int i;

	netv_multiplayer = multiplayer;

	if (multiplayer)
	{
		return;
	}

	for (i = 0; i < 2; i++)
	{
		if ((i == NS_SERVER) && (slots[i].state == NETV_READY))
		{
			NETV_Say("Left room %s.\n", slots[i].room);
		}

		NETV_Destroy(&slots[i]);
		slots[i].state = NETV_OFF;
		slots[i].retrying = false;
		slots[i].retry_delay = 0;
	}

	if (net_room)
	{
		NETV_SetRoomCvar("");
	}
}

void
NET_Frame(void)
{
	int now;
	int i;

	if (!netv_initialized)
	{
		return;
	}

	/* The native main loop comes here many times a millisecond. */
	now = Sys_Milliseconds();

	if (now == netv_last_frame_ms)
	{
		return;
	}

	netv_last_frame_ms = now;

	/* A new relay: leave the rooms on the old one. Only a context made
	   with other settings goes: one made after the change (a join that
	   started before this frame) is already on the new relay. */
	if (net_relay->modified || net_relay_udp->modified ||
		net_relay_wt->modified || net_relay_certhash->modified)
	{
		char key[sizeof(slots[0].relay_key)];

		net_relay->modified = false;
		net_relay_udp->modified = false;
		net_relay_wt->modified = false;
		net_relay_certhash->modified = false;
		NETV_RelayKey(key, sizeof(key));

		for (i = 0; i < 2; i++)
		{
			if (!strcmp(slots[i].relay_key, key))
			{
				continue;
			}

			slots[i].relay_key[0] = '\0';

			if (slots[i].ctx && (i == NS_SERVER) && (slots[i].state == NETV_READY))
			{
				NETV_Say("Left room %s: the relay setting changed.\n", slots[i].room);
			}

			NETV_Destroy(&slots[i]);
			slots[i].state = NETV_OFF;
			slots[i].retrying = false;
			slots[i].retry_delay = 0;
			slots[i].permanent = false;

			if (i == NS_SERVER)
			{
				NETV_SetRoomCvar("");
			}
		}
	}

	NETV_HostFrame();
	NETV_ClientFrame();
}

qboolean
NETV_GetPacket(netsrc_t sock, netadr_t *from, sizebuf_t *msg)
{
	netv_slot_t *slot = &slots[sock];
	byte buf[VNET_MAX_DATAGRAM];
	netf_source_t src;
	vnet_addr va;
	int n, r;

	if (!slot->ctx || (slot->state != NETV_READY))
	{
		return false;
	}

	for (;;)
	{
		n = vnet_recvfrom(slot->ctx, slot->sock, buf, sizeof(buf), &va);

		if (n == VNET_EMSGSIZE)
		{
			continue; /* consumed by vnet; can't happen with this buffer */
		}

		if (n < 0)
		{
			/* nothing more (EAGAIN), a transient error (EIO), or one
			   that would repeat (EBADF, any later code): next frame */
			return false;
		}

		/* 10.0.0.254 and .255 are the relay's own, never a member */
		if ((va.family != VNET_AF_IPV4) || (va.bytes[3] >= 254))
		{
			slot->counters.recv_reserved++;
			continue;
		}

		memset(&src, 0, sizeof(src));
		src.family = va.family;
		memcpy(src.bytes, va.bytes, sizeof(src.bytes));
		src.port = va.port;

		r = NETF_Decode(&slot->table, &src, buf, (size_t)n, msg->data,
				(size_t)msg->maxsize, vnet_time(slot->ctx));

		if (r >= 0)
		{
			NETV_FromVnetAddr(slot, &va, from);
			msg->cursize = r;
			slot->counters.received++;
			return true;
		}
	}
}

void
NETV_SendPacket(netsrc_t sock, int length, const void *data, netadr_t to)
{
	netv_slot_t *slot = &slots[sock];

	if (!netv_multiplayer || (to.type != NA_VNET))
	{
		return;
	}

	if (sock == NS_CLIENT)
	{
		NETV_ClientSend(slot, length, data, to);
		return;
	}

	/* the server answers only in its own room */
	if (!slot->ctx || (slot->state != NETV_READY))
	{
		return;
	}

	if (to.scope_id ? (to.scope_id != slot->generation) :
		memcmp(to.ipx, slot->room, ROOM_CODE_LEN))
	{
		return;
	}

	NETV_Transmit(slot, data, length, &to);
}

void
NETV_Sleep(int msec)
{
	netv_slot_t *slot = &slots[NS_SERVER];

	if (slot->ctx && (msec > 0) && (vnet_wait(slot->ctx, msec) == VNET_ENOTSUP))
	{
		return; /* the browser: nothing waits */
	}
}

int
NETV_LimitSleep(int msec)
{
	if (slots[NS_SERVER].ctx && (msec > MIXED_SLEEP_MS))
	{
		return MIXED_SLEEP_MS;
	}

	return msec;
}

qboolean
NETV_GetStatus(netsrc_t sock, netv_status_t *out)
{
	netv_slot_t *slot = &slots[sock];
	const netf_stats_t *fs = &slot->table.stats;

	memset(out, 0, sizeof(*out));
	out->state = slot->state;
	out->hosting = (sock == NS_SERVER);
	memcpy(out->room, slot->room, sizeof(slot->room));

	if (sock == NS_CLIENT)
	{
		memcpy(out->wanted, slot->wanted, sizeof(slot->wanted));
	}

	snprintf(out->self, sizeof(out->self), "%s", slot->self);
	out->max_members = slot->max_members;
	out->relay_rtt_ms = slot->relay_rtt_ms;
	out->transport = slot->transport ? slot->transport : "";
	out->error = slot->error;
	snprintf(out->error_text, sizeof(out->error_text), "%s", slot->error_text);
	out->retry_in_ms = -1;

	if ((sock == NS_SERVER) && !slot->ctx && slot->retrying)
	{
		out->retry_in_ms = -NETV_Since(slot->retry_ms);

		if (out->retry_in_ms < 0)
		{
			out->retry_in_ms = 0;
		}
	}

	out->counters = slot->counters;
	out->counters.recv_whole = fs->recv_whole;
	out->counters.recv_assembled = fs->recv_assembled;
	out->counters.frag_duplicates = fs->duplicates;
	out->counters.frag_expired = fs->expired;
	out->counters.frag_evicted = fs->evicted;
	out->counters.frag_dropped = fs->dropped;

	return true;
}

/* ------------------------------------------------------------------- */
/* Engine hooks (common.h) */

qboolean
NET_RoomFailed(const char *servername)
{
	netv_slot_t *slot = &slots[NS_CLIENT];
	char code[ROOM_CODE_LEN + 1];
	const char *p, *end;

	if (!NET_IsRoomAddress(servername) || (slot->state == NETV_OFF))
	{
		return false;
	}

	p = servername + ROOM_PREFIX_LEN;

	for (end = p; *end && *end != '/' && *end != ':'; end++)
	{
	}

	if (!NETV_ParseCode(p, end - p, code) || strcmp(code, slot->wanted))
	{
		return false;
	}

	/* the client's connection is to this room (see NETV_ClientSend) */
	slot->in_use_ms = Sys_Milliseconds();

	if (slot->state != NETV_FAILED)
	{
		return false;
	}

	/* reported: the next connect starts afresh */
	slot->state = NETV_OFF;

	return true;
}

void
NET_LeaveRoomSoon(void)
{
	netv_slot_t *slot = &slots[NS_CLIENT];

	/* no connection uses the room now */
	slot->in_use_ms = Sys_Milliseconds() - CLIENT_IN_USE_MS;

	if (slot->ctx && !slot->leaving)
	{
		slot->leaving = true;
		slot->leave_ms = Sys_Milliseconds() + CLIENT_LEAVE_MS;
	}

	/* A failure nobody reported (an rcon or a ping that could not join)
	   must not end the next connect to that room at once. */
	if (slot->state == NETV_FAILED)
	{
		slot->state = NETV_OFF;
	}
}

qboolean
NET_AddressGone(netadr_t adr)
{
	const netv_slot_t *slot = &slots[NS_SERVER];

	if (adr.type != NA_VNET)
	{
		return false;
	}

	return !slot->ctx || (slot->state != NETV_READY) ||
		(adr.scope_id != slot->generation);
}

/* ------------------------------------------------------------------- */

static const char *
NETV_StateName(netv_state_t state)
{
	switch (state)
	{
		case NETV_CONNECTING:
			return "connecting";
		case NETV_READY:
			return "in the room";
		case NETV_FAILED:
			return "failed";
		default:
			return "off";
	}
}

static void
NETV_Status_f(void)
{
	int i;

	Com_Printf("relay: %s\n", NETV_RelayConfigured() ? NETV_RelayName() :
			RELAY_STATUS_NONE);

	for (i = NS_SERVER; i >= NS_CLIENT; i--)
	{
		netv_status_t st;
		const netv_counters_t *c = &st.counters;

		NETV_GetStatus(i, &st);

		Com_Printf("%s: %s", i == NS_SERVER ? "host room" : "joined room",
				NETV_StateName(st.state));

		if (st.state == NETV_READY)
		{
			Com_Printf(" %s as %s, %i members max, %s, relay rtt %i ms",
					st.room, st.self, st.max_members, st.transport, st.relay_rtt_ms);
		}
		else if ((i == NS_CLIENT) && st.wanted[0] && (st.state != NETV_OFF))
		{
			Com_Printf(" (%s)", st.wanted);
		}

		Com_Printf("\n");

		if (st.error_text[0])
		{
			Com_Printf("  last failure: %s\n", st.error_text);
		}

		if (st.retry_in_ms >= 0)
		{
			Com_Printf("  next room in %i ms\n", st.retry_in_ms);
		}

		if (st.state != NETV_OFF)
		{
			Com_Printf("  sent %lu (whole %lu, fragmented %lu), dropped %lu, errors %lu, held and lost %lu\n",
					c->sent, c->sent_whole, c->sent_fragmented, c->send_dropped,
					c->send_errors, c->pending_dropped);
			Com_Printf("  received %lu (whole %lu, assembled %lu), fragments: duplicate %lu, expired %lu, evicted %lu, dropped %lu\n",
					c->received, c->recv_whole, c->recv_assembled, c->frag_duplicates,
					c->frag_expired, c->frag_evicted, c->frag_dropped);
		}
	}
}

#endif /* USE_VNET */
