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
 * The fragmentation shim, see header/net_frag.h.
 *
 * =======================================================================
 */

#include <string.h>

#include "header/net_frag.h"

#define SLOT_FREE 0
#define SLOT_WAITING 1
#define SLOT_DONE 2

void
NETF_SenderInit(netf_sender_t *s, uint16_t start_id)
{
	s->next_id = start_id;
}

void
NETF_TableInit(netf_table_t *t)
{
	memset(t, 0, sizeof(*t));
}

int
NETF_Encode(netf_sender_t *s, netf_stats_t *stats, const void *pkt,
		size_t len, netf_wire_t out[2])
{
	const uint8_t *p = pkt;

	if (len > NETF_PACKET_MAX || (len > 0 && pkt == NULL))
	{
		return NETF_E_TOOBIG;
	}

	if (len <= NETF_WHOLE_MAX)
	{
		out[0].data[0] = (NETF_VERSION << 4) | NETF_KIND_WHOLE;

		if (len > 0)
		{
			memcpy(out[0].data + 1, p, len);
		}

		out[0].len = len + 1;

		if (stats)
		{
			stats->sent_whole++;
		}

		return 1;
	}
	else
	{
		uint16_t id = s->next_id++;
		size_t rest = len - NETF_SLICE_MAX;
		int i;

		for (i = 0; i < 2; i++)
		{
			size_t n = (i == 0) ? NETF_SLICE_MAX : rest;

			out[i].data[0] = (NETF_VERSION << 4) | NETF_KIND_FRAGMENT;
			out[i].data[1] = (uint8_t)((i << 4) | 2);
			out[i].data[2] = (uint8_t)(id >> 8);
			out[i].data[3] = (uint8_t)(id & 0xff);
			memcpy(out[i].data + NETF_FRAG_HEADER,
					p + (i == 0 ? 0 : NETF_SLICE_MAX), n);
			out[i].len = NETF_FRAG_HEADER + n;
		}

		if (stats)
		{
			stats->sent_fragmented++;
		}

		return 2;
	}
}

static int
Drop(netf_table_t *t, int reason)
{
	t->stats.dropped++;
	t->stats.dropped_reason[-reason]++;
	return reason;
}

/*
 * Age of an entry. A clock that went backwards re-stamps the entry with
 * the new time, so that it still expires and is not the newest for eviction.
 */
static uint64_t
Age(netf_slot_t *e, uint64_t now_ms)
{
	if (now_ms < e->first_ms)
	{
		e->first_ms = now_ms;
	}

	return now_ms - e->first_ms;
}

/* Same source? Field by field, padding bytes and the unused tail of an
   IPv4 address do not count (as vnet_addr_equal). */
static int
SameSource(const netf_source_t *a, const netf_source_t *b)
{
	size_t n = (a->family == 4) ? 4 : sizeof(a->bytes);

	return a->family == b->family && a->port == b->port &&
			memcmp(a->bytes, b->bytes, n) == 0;
}

void
NETF_Expire(netf_table_t *t, uint64_t now_ms)
{
	int i;

	for (i = 0; i < NETF_SLOTS; i++)
	{
		netf_slot_t *e = &t->slots[i];

		if (e->state != SLOT_FREE && Age(e, now_ms) >= NETF_EXPIRY_MS)
		{
			if (e->state == SLOT_WAITING)
			{
				t->stats.expired++;
			}

			e->state = SLOT_FREE;
		}
	}
}

static netf_slot_t *
Find(netf_table_t *t, const netf_source_t *from, uint16_t id)
{
	int i;

	for (i = 0; i < NETF_SLOTS; i++)
	{
		netf_slot_t *e = &t->slots[i];

		if (e->state != SLOT_FREE && e->id == id &&
				SameSource(&e->source, from))
		{
			return e;
		}
	}

	return NULL;
}

/* A free slot, else the oldest one (delivered entries first). */
static netf_slot_t *
Alloc(netf_table_t *t)
{
	netf_slot_t *best = NULL;
	int i;

	for (i = 0; i < NETF_SLOTS; i++)
	{
		netf_slot_t *e = &t->slots[i];

		if (e->state == SLOT_FREE)
		{
			return e;
		}

		if (best == NULL ||
				(e->state == SLOT_DONE && best->state != SLOT_DONE) ||
				(e->state == best->state && e->first_ms < best->first_ms))
		{
			best = e;
		}
	}

	if (best->state == SLOT_WAITING)
	{
		t->stats.evicted++;
	}

	return best;
}

int
NETF_Decode(netf_table_t *t, const netf_source_t *from, const void *wire,
		size_t len, void *out, size_t outcap, uint64_t now_ms)
{
	const uint8_t *w = wire;
	netf_slot_t *e;
	uint16_t id;
	size_t n, total;
	int index;

	NETF_Expire(t, now_ms);

	if (len == 0 || w == NULL)
	{
		return Drop(t, NETF_DROP_TRUNCATED);
	}

	if (len > NETF_WIRE_MAX)
	{
		return Drop(t, NETF_DROP_TOOBIG);
	}

	if ((w[0] >> 4) != NETF_VERSION)
	{
		return Drop(t, NETF_DROP_VERSION);
	}

	switch (w[0] & 0x0f)
	{
		case NETF_KIND_WHOLE:
			n = len - 1;

			if (n > outcap)
			{
				return Drop(t, NETF_DROP_NOSPACE);
			}

			if (n > 0)
			{
				memmove(out, w + 1, n);
			}

			t->stats.recv_whole++;
			return (int)n;

		case NETF_KIND_FRAGMENT:
			break;

		default:
			return Drop(t, NETF_DROP_KIND);
	}

	/* A fragment: header and at least one byte of slice. */
	if (len < NETF_FRAG_HEADER + 1)
	{
		return Drop(t, NETF_DROP_TRUNCATED);
	}

	index = w[1] >> 4;
	n = len - NETF_FRAG_HEADER;

	if ((w[1] & 0x0f) != 2 || index > 1 ||
			(index == 0 && n != NETF_SLICE_MAX))
	{
		return Drop(t, NETF_DROP_BADFRAG);
	}

	id = (uint16_t)((w[2] << 8) | w[3]);
	e = Find(t, from, id);

	if (e != NULL && (e->have & (1 << index)))
	{
		t->stats.duplicates++;
		return NETF_DUPLICATE;
	}

	if (e == NULL)
	{
		e = Alloc(t);
		memset(e, 0, offsetof(netf_slot_t, slice));
		e->source = *from;
		e->id = id;
		e->state = SLOT_WAITING;
		e->first_ms = now_ms;
	}

	memcpy(e->slice + index * NETF_SLICE_MAX, w + NETF_FRAG_HEADER, n);
	e->have |= (uint8_t)(1 << index);

	if (index == 1)
	{
		e->len1 = (uint16_t)n;
	}

	t->stats.recv_fragments++;

	if (e->have != 3)
	{
		return NETF_PENDING;
	}

	total = NETF_SLICE_MAX + e->len1;

	/* Keep the entry as "delivered" even when it did not fit, a duplicate
	   of the fragments must not be tried again. */
	e->state = SLOT_DONE;

	if (total > outcap)
	{
		return Drop(t, NETF_DROP_NOSPACE);
	}

	memcpy(out, e->slice, total);
	t->stats.recv_assembled++;
	return (int)total;
}
