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
 * The vnet net driver: Quake II's packets through rooms of a vnet relay
 * (ext/vnet), next to loopback and the OS's UDP sockets. The platform
 * network code (unix/network.c, windows/network.c) hands every address of
 * type NA_VNET to the functions below; the rest of the engine sees only
 * netadr_t and the few NET_* hooks declared in common.h.
 *
 * Addresses. An NA_VNET netadr_t is a member of a room: ip[0..3] is its
 * virtual address 10.0.0.N (the room's creator, the host, is 10.0.0.1),
 * port its port (network order, as for NA_IP), ipx[0..5] the room code and
 * scope_id the generation of the local vnet context it was seen on (0 for an
 * address made from a string: it means "the room's current context"). The
 * generation keeps a datagram for a room this process has left from reaching
 * whoever has the same virtual address in a later room. As text:
 *
 *   room:K7M2QX                  the room's host, port 0 (the caller's default)
 *   room:K7M2QX:27910            the room's host on that port
 *   room:K7M2QX/10.0.0.2:27901   any member (what NET_AdrToString prints)
 *
 * Codes are case-insensitive, 6 symbols from vnet's alphabet.
 *
 * Contexts. One vnet context per netsrc_t at most:
 *
 *   NS_SERVER  the host's room. While the network is configured for
 *              multiplayer (NET_Config(true)), a server is running with
 *              maxclients > 1 (> 0 for a dedicated server) and a relay is
 *              set, the driver creates a room with the server's socket on
 *              port "port" and prints "Room code: XXXXXX" once it is ready
 *              (the read-only cvar net_room holds the code). A map change
 *              keeps the room; the server stopping or NET_Config(false)
 *              leaves it. If the room fails, the host says so and makes a
 *              new one, the first time after 5 s, then backing off to 60 s.
 *   NS_CLIENT  a room joined to reach its host: created by the first packet
 *              sent to a room address ("connect room:CODE"). While it
 *              connects, up to NETV_PENDING packets are held and sent once it
 *              is in the room. A failure is final for that context; the
 *              client's connect ends with the reason (NET_RoomFailed). There
 *              is one joined room: while the client's connection uses it, a
 *              packet to another room (a ping, an rcon) is refused with a
 *              message. The socket's port is random (49152..65535).
 *
 * Relay configuration: the cvars net_relay_udp (native builds: the relay's
 * UDP "host:port"), net_relay (browser builds: its WebSocket URL),
 * net_relay_wt and net_relay_certhash (browser, WebTransport). All are
 * empty by default: without a relay nothing here creates a context and
 * room addresses are refused with "no relay is configured". In the
 * browser they are read-only, set from the environment the page gives
 * the game (Q2_NET_RELAY, Q2_NET_RELAY_WT, Q2_NET_RELAY_CERTHASH; web/page.js
 * takes them from web/config.js), and contexts use RELAY_AUTO
 * (WebTransport, falling back to the WebSocket) with vnet's wake callback
 * set to Sys_WebWake (backends/emscripten/web.c: a hidden tab runs a pass
 * when a datagram comes).
 *
 * Every vnet context is polled once per frame by NET_Frame (in every state,
 * draining nothing: NET_GetPacket drains). Datagrams pass through the
 * fragmentation shim (net_frag.h), one sender and one reassembly table per
 * context. Sends that vnet refuses for a moment (VNET_EAGAIN, VNET_EIO,
 * VNET_ENOTCONN) are drops, counted, as a full UDP socket buffer would be.
 *
 * Without USE_VNET (WITH_VNET=no) this file is a set of stubs: no rooms,
 * room addresses refused with "this build has no vnet support".
 *
 * Include common.h first.
 *
 * =======================================================================
 */

#ifndef NET_VNET_H
#define NET_VNET_H

#define NETV_PENDING 8                /* packets held while joining */

/* The state of one context (one netsrc_t). */
typedef enum
{
	NETV_OFF = 0,                     /* no context (no relay, nothing asked) */
	NETV_CONNECTING,                  /* entering a room */
	NETV_READY,                       /* in a room: code and address valid */
	NETV_FAILED                       /* the last context failed; error says why */
} netv_state_t;

typedef struct
{
	unsigned long sent;               /* packets handed to vnet */
	unsigned long received;           /* packets returned by NET_GetPacket */
	unsigned long send_dropped;       /* refused for a moment by vnet (EAGAIN, EIO, ENOTCONN) */
	unsigned long send_errors;        /* any other refusal (a bug) */
	unsigned long pending_dropped;    /* held while joining, queue full or join failed */
	unsigned long recv_reserved;      /* from 10.0.0.254/255 (the relay's own): dropped */
	unsigned long sent_whole;         /* see netf_stats_t */
	unsigned long sent_fragmented;
	unsigned long recv_whole;
	unsigned long recv_assembled;
	unsigned long frag_duplicates;
	unsigned long frag_expired;
	unsigned long frag_evicted;
	unsigned long frag_dropped;
} netv_counters_t;

/* What a lobby, the menus or the page can show about one context. */
typedef struct
{
	netv_state_t state;
	qboolean hosting;                 /* NS_SERVER: this is the host's room */
	char room[8];                     /* the room code once READY, else "" */
	char wanted[8];                   /* NS_CLIENT: the code being joined */
	char self[24];                    /* our virtual address once READY ("10.0.0.1") */
	int max_members;                  /* the room's member cap once READY, else 0 */
	int relay_rtt_ms;                 /* last round trip to the relay, -1 unknown */
	const char *transport;            /* "relay-udp", "relay-ws", "relay-wt" or "" */
	int error;                        /* vnet's VNET_E* code of the last failure, 0 if none */
	char error_text[256];             /* that failure as a sentence, "" if none */
	int retry_in_ms;                  /* NS_SERVER after a failure: next room in, -1 none */
	netv_counters_t counters;
} netv_status_t;

/* Called by the platform network code. */
void NETV_Init(void);                 /* from NET_Init: cvars, net_status */
void NETV_Config(qboolean multiplayer);   /* from NET_Config (and so NET_Shutdown) */
qboolean NETV_GetPacket(netsrc_t sock, netadr_t *from, sizebuf_t *msg);
void NETV_SendPacket(netsrc_t sock, int length, const void *data, netadr_t to);
qboolean NETV_StringToAdr(const char *s, netadr_t *a);   /* "room:..." only */
char *NETV_AdrToString(netadr_t a);
qboolean NETV_CompareAdr(netadr_t a, netadr_t b, qboolean port);

/* NET_Sleep of a dedicated server: with no UDP socket, wait for the room's
   datagrams (vnet_wait); with both, the longest select() that still lets
   the room's datagrams through in time. */
void NETV_Sleep(int msec);
int NETV_LimitSleep(int msec);

/* The status of the context of sock; false (and *out zeroed, state OFF)
   in a build without vnet. */
qboolean NETV_GetStatus(netsrc_t sock, netv_status_t *out);

/* Whether a relay is configured (rooms are offered at all). */
qboolean NETV_RelayConfigured(void);

/* Whether a network game is under way: a context is entering a room or
   is in one (the browser runs hidden passes only then, web.c). */
qboolean NETV_Active(void);

#endif /* NET_VNET_H */
