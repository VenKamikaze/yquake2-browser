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
 * The fragmentation shim between Quake II's packets (up to MAX_MSGLEN,
 * 1400 bytes) and vnet's datagrams (VNET_MAX_DATAGRAM, 1100 bytes). It is
 * pure: no sockets, no engine headers, no allocation, so that it is tested
 * on its own (tests/net/test_net_frag.c). The vnet net driver (net_vnet.c)
 * uses it for every datagram it sends or receives.
 *
 * Wire format (PLAN.md D8). Byte 0 is (version << 4) | kind, version 1:
 *
 *   kind 0  whole packet:  bytes 1.. are the packet (at most 1099 bytes)
 *   kind 1  fragment:      byte 1 is (index << 4) | count (count 2, index
 *                          0 or 1), bytes 2..3 the packet id (big endian,
 *                          one counter per sending socket), bytes 4.. the
 *                          slice. Slice 0 is exactly 1096 bytes, slice 1 is
 *                          1..1096 bytes: a packet of 1100..2192 bytes is
 *                          sent as two fragments.
 *
 * Anything else is dropped and counted. Reassembly keeps up to
 * NETF_SLOTS packets in flight per receiving socket, keyed by (source, id);
 * an entry is dropped 1000 ms after its first fragment arrived, the oldest
 * entry is evicted when the table is full. A fragment of a packet that was
 * already delivered (or already seen) is ignored until its entry expires,
 * so a datagram duplicated by the network does not deliver a packet twice.
 * Whole packets carry no id and are delivered as often as they arrive;
 * Netchan_Process discards the repeats by sequence number.
 */

#ifndef NET_FRAG_H
#define NET_FRAG_H

#include <stddef.h>
#include <stdint.h>

#define NETF_VERSION 1
#define NETF_KIND_WHOLE 0
#define NETF_KIND_FRAGMENT 1

#define NETF_WIRE_MAX 1100            /* VNET_MAX_DATAGRAM */
#define NETF_WHOLE_MAX 1099           /* packet bytes in a whole datagram */
#define NETF_FRAG_HEADER 4
#define NETF_SLICE_MAX 1096           /* NETF_WIRE_MAX - NETF_FRAG_HEADER */
#define NETF_PACKET_MAX 2192          /* 2 * NETF_SLICE_MAX */
#define NETF_SLOTS 32                 /* packets being reassembled, per table */
#define NETF_EXPIRY_MS 1000

/* NETF_Decode() results: a length >= 0 is a packet; these are not. */
#define NETF_PENDING (-1)             /* fragment stored, packet incomplete */
#define NETF_DUPLICATE (-2)           /* fragment already seen: ignored */
/* Everything from here on is a drop (NETF_IsDrop) and is counted. */
#define NETF_DROP_TRUNCATED (-3)      /* empty datagram, or a fragment without a slice */
#define NETF_DROP_VERSION (-4)        /* unknown version */
#define NETF_DROP_KIND (-5)           /* unknown kind */
#define NETF_DROP_BADFRAG (-6)        /* count != 2, index >= count, bad slice size */
#define NETF_DROP_TOOBIG (-7)         /* datagram longer than NETF_WIRE_MAX */
#define NETF_DROP_NOSPACE (-8)        /* the packet does not fit the caller's buffer */

/* NETF_Encode() error. */
#define NETF_E_TOOBIG (-1)            /* packet longer than NETF_PACKET_MAX, or a NULL buffer */

#define NETF_IsDrop(r) ((r) <= NETF_DROP_TRUNCATED)

/* The sending side of one socket: the packet id counter. */
typedef struct
{
	uint16_t next_id;
} netf_sender_t;

/* One datagram to send. */
typedef struct
{
	uint8_t data[NETF_WIRE_MAX];
	size_t len;
} netf_wire_t;

/*
 * Who sent a datagram. Layout of vnet_addr (family, 16 address bytes, port)
 * so the driver copies one into the other. Sources are compared field by
 * field (family, port, 4 or 16 address bytes), never bytewise: padding and
 * the unused tail of an IPv4 address do not matter.
 */
typedef struct
{
	uint8_t family;
	uint8_t bytes[16];
	uint16_t port;
} netf_source_t;

typedef struct
{
	netf_source_t source;
	uint16_t id;
	uint8_t state;                    /* 0 free, 1 waiting for the rest, 2 delivered */
	uint8_t have;                     /* bit n: slice n stored */
	uint64_t first_ms;                /* when the first fragment arrived */
	uint16_t len1;                    /* length of slice 1 once stored */
	uint8_t slice[NETF_PACKET_MAX];
} netf_slot_t;

typedef struct
{
	unsigned long sent_whole;
	unsigned long sent_fragmented;    /* packets sent as two fragments */
	unsigned long recv_whole;
	unsigned long recv_assembled;     /* packets put together from fragments */
	unsigned long recv_fragments;     /* fragments stored */
	unsigned long duplicates;         /* fragments ignored as duplicates */
	unsigned long expired;            /* entries dropped incomplete */
	unsigned long evicted;            /* entries pushed out of a full table */
	unsigned long dropped;            /* datagrams dropped, any reason */
	unsigned long dropped_reason[9];  /* index: -result, see NETF_DROP_* */
} netf_stats_t;

/* The receiving side of one socket. */
typedef struct
{
	netf_slot_t slots[NETF_SLOTS];
	netf_stats_t stats;
} netf_table_t;

/* Start the id counter at start_id (tests use it to reach the wrap). */
void NETF_SenderInit(netf_sender_t *s, uint16_t start_id);

/* Clears the table and the counters. */
void NETF_TableInit(netf_table_t *t);

/*
 * Turns one packet of 0..NETF_PACKET_MAX bytes into one or two datagrams
 * in out[0], out[1]. Returns 1 or 2, or NETF_E_TOOBIG (nothing is written
 * and the id counter is unchanged). Counts into stats if given (may be
 * NULL).
 */
int NETF_Encode(netf_sender_t *s, netf_stats_t *stats, const void *pkt,
		size_t len, netf_wire_t out[2]);

/*
 * Takes one received datagram. Returns the length of a packet that is now
 * complete (copied to out, which holds outcap bytes; 0 is a valid length),
 * or a negative NETF_* value. Never reads outside wire[0..len) or writes
 * outside out[0..outcap). now_ms is a monotonic clock in milliseconds;
 * a clock that steps back is treated as no time passed.
 */
int NETF_Decode(netf_table_t *t, const netf_source_t *from, const void *wire,
		size_t len, void *out, size_t outcap, uint64_t now_ms);

/* Drops the entries older than NETF_EXPIRY_MS. NETF_Decode() does this too. */
void NETF_Expire(netf_table_t *t, uint64_t now_ms);

#endif /* NET_FRAG_H */
