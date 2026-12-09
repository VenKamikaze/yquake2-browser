/*
 * SPDX-License-Identifier: GPL-2.0-or-later
 *
 * Unit tests of the fragmentation shim (src/backends/generic/net_frag.c).
 * Plain C, no engine, no vnet. scripts/test-native-unit.sh builds and runs
 * it, also with -fsanitize=address,undefined: wire buffers are allocated
 * with exactly the tested length, so an out-of-bounds read is reported.
 */

#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include "net_frag.h"

static int failures;
static int checks;

#define CHECK(cond) \
	do { \
		checks++; \
		if (!(cond)) { \
			printf("FAIL %s:%d: %s\n", __FILE__, __LINE__, #cond); \
			failures++; \
		} \
	} while (0)

static uint32_t rng_state = 12345;

static uint32_t
Rand(void)
{
	rng_state ^= rng_state << 13;
	rng_state ^= rng_state >> 17;
	rng_state ^= rng_state << 5;
	return rng_state;
}

static void
Fill(uint8_t *p, size_t n, uint32_t seed)
{
	size_t i;

	for (i = 0; i < n; i++)
	{
		seed = seed * 1664525u + 1013904223u;
		p[i] = (uint8_t)(seed >> 24);
	}
}

static netf_source_t
Src(uint8_t host, uint16_t port)
{
	netf_source_t s;

	memset(&s, 0, sizeof(s));
	s.family = 4;
	s.bytes[0] = 10;
	s.bytes[3] = host;
	s.port = port;
	return s;
}

/* A copy of the datagram in a buffer of exactly its size (for ASan). */
static uint8_t *
Exact(const void *p, size_t n)
{
	uint8_t *c = malloc(n ? n : 1);

	if (n)
	{
		memcpy(c, p, n);
	}

	return c;
}

static int
DecodeExact(netf_table_t *t, const netf_source_t *from, const void *wire,
		size_t len, void *out, size_t outcap, uint64_t now)
{
	uint8_t *c = Exact(wire, len);
	int r = NETF_Decode(t, from, c, len, out, outcap, now);

	free(c);
	return r;
}

static void
TestRoundTrip(size_t len, int expect_wires)
{
	netf_sender_t s;
	netf_table_t *t = malloc(sizeof(*t));
	netf_wire_t w[2];
	uint8_t pkt[NETF_PACKET_MAX], out[NETF_PACKET_MAX + 8];
	netf_source_t from = Src(2, 27910);
	int n, r, i;

	NETF_SenderInit(&s, 0);
	NETF_TableInit(t);
	Fill(pkt, sizeof(pkt), (uint32_t)len + 7);
	memset(out, 0xAA, sizeof(out));

	n = NETF_Encode(&s, NULL, pkt, len, w);
	CHECK(n == expect_wires);

	if (n != expect_wires)
	{
		free(t);
		return;
	}

	for (i = 0; i < n; i++)
	{
		CHECK(w[i].len <= NETF_WIRE_MAX);
		CHECK((w[i].data[0] >> 4) == NETF_VERSION);
	}

	if (n == 1)
	{
		CHECK(w[0].len == len + 1);
		CHECK(w[0].data[0] == 0x10);
	}
	else
	{
		CHECK(w[0].len == NETF_WIRE_MAX);
		CHECK(w[1].len == NETF_FRAG_HEADER + (len - NETF_SLICE_MAX));
		CHECK(w[0].data[0] == 0x11 && w[0].data[1] == 0x02);
		CHECK(w[1].data[0] == 0x11 && w[1].data[1] == 0x12);
		CHECK(w[0].data[2] == w[1].data[2] && w[0].data[3] == w[1].data[3]);
	}

	for (i = 0; i < n - 1; i++)
	{
		r = DecodeExact(t, &from, w[i].data, w[i].len, out, sizeof(out), 0);
		CHECK(r == NETF_PENDING);
	}

	r = DecodeExact(t, &from, w[n - 1].data, w[n - 1].len, out, sizeof(out), 0);
	CHECK(r == (int)len);
	CHECK(memcmp(out, pkt, len) == 0);
	CHECK(out[len] == 0xAA);                 /* nothing written past it */
	free(t);
}

static void
TestSizes(void)
{
	netf_sender_t s;
	netf_wire_t w[2];
	uint8_t pkt[NETF_PACKET_MAX + 1];

	TestRoundTrip(0, 1);
	TestRoundTrip(1, 1);
	TestRoundTrip(1099, 1);
	TestRoundTrip(1100, 2);
	TestRoundTrip(1101, 2);
	TestRoundTrip(1400, 2);
	TestRoundTrip(2191, 2);
	TestRoundTrip(2192, 2);

	NETF_SenderInit(&s, 5);
	memset(pkt, 0, sizeof(pkt));
	CHECK(NETF_Encode(&s, NULL, pkt, 2193, w) == NETF_E_TOOBIG);
	CHECK(NETF_Encode(&s, NULL, pkt, 100000, w) == NETF_E_TOOBIG);
	CHECK(NETF_Encode(&s, NULL, NULL, 10, w) == NETF_E_TOOBIG);
	CHECK(s.next_id == 5);                   /* a rejected packet uses no id */
	CHECK(NETF_Encode(&s, NULL, NULL, 0, w) == 1);
}

static void
TestOutOfOrderAndDuplicates(void)
{
	netf_sender_t s;
	netf_table_t *t = malloc(sizeof(*t));
	netf_wire_t w[2];
	uint8_t pkt[1400], out[NETF_PACKET_MAX];
	netf_source_t from = Src(3, 1000);

	NETF_SenderInit(&s, 100);
	NETF_TableInit(t);
	Fill(pkt, sizeof(pkt), 1);

	/* Second fragment first. */
	NETF_Encode(&s, NULL, pkt, 1400, w);
	CHECK(DecodeExact(t, &from, w[1].data, w[1].len, out, sizeof(out), 0) == NETF_PENDING);
	CHECK(DecodeExact(t, &from, w[0].data, w[0].len, out, sizeof(out), 1) == 1400);
	CHECK(memcmp(out, pkt, 1400) == 0);

	/* Duplicated fragments before completion, then after delivery. */
	Fill(pkt, sizeof(pkt), 2);
	NETF_Encode(&s, NULL, pkt, 1400, w);
	CHECK(DecodeExact(t, &from, w[0].data, w[0].len, out, sizeof(out), 10) == NETF_PENDING);
	CHECK(DecodeExact(t, &from, w[0].data, w[0].len, out, sizeof(out), 11) == NETF_DUPLICATE);
	CHECK(DecodeExact(t, &from, w[1].data, w[1].len, out, sizeof(out), 12) == 1400);
	CHECK(memcmp(out, pkt, 1400) == 0);
	CHECK(DecodeExact(t, &from, w[1].data, w[1].len, out, sizeof(out), 13) == NETF_DUPLICATE);
	CHECK(DecodeExact(t, &from, w[0].data, w[0].len, out, sizeof(out), 14) == NETF_DUPLICATE);
	CHECK(t->stats.duplicates == 3);
	CHECK(t->stats.recv_assembled == 2);

	/* A duplicated whole packet is delivered twice (netchan drops it). */
	NETF_Encode(&s, NULL, pkt, 500, w);
	CHECK(DecodeExact(t, &from, w[0].data, w[0].len, out, sizeof(out), 20) == 500);
	CHECK(DecodeExact(t, &from, w[0].data, w[0].len, out, sizeof(out), 20) == 500);

	/* Two packets interleaved. */
	{
		netf_wire_t a[2], b[2];
		uint8_t pa[1300], pb[1500];

		Fill(pa, sizeof(pa), 3);
		Fill(pb, sizeof(pb), 4);
		NETF_Encode(&s, NULL, pa, sizeof(pa), a);
		NETF_Encode(&s, NULL, pb, sizeof(pb), b);
		CHECK(DecodeExact(t, &from, a[0].data, a[0].len, out, sizeof(out), 30) == NETF_PENDING);
		CHECK(DecodeExact(t, &from, b[1].data, b[1].len, out, sizeof(out), 30) == NETF_PENDING);
		CHECK(DecodeExact(t, &from, b[0].data, b[0].len, out, sizeof(out), 30) == 1500);
		CHECK(memcmp(out, pb, 1500) == 0);
		CHECK(DecodeExact(t, &from, a[1].data, a[1].len, out, sizeof(out), 30) == 1300);
		CHECK(memcmp(out, pa, 1300) == 0);
	}

	free(t);
}

static void
TestSources(void)
{
	netf_table_t *t = malloc(sizeof(*t));
	netf_wire_t a[2], b[2];
	netf_sender_t sa, sb;
	uint8_t pa[1400], pb[1400], out[1400];
	netf_source_t fa = Src(2, 27910), fb = Src(3, 27910), fc = Src(2, 27911);

	NETF_TableInit(t);
	NETF_SenderInit(&sa, 77);
	NETF_SenderInit(&sb, 77);           /* the same id from two senders */
	Fill(pa, sizeof(pa), 10);
	Fill(pb, sizeof(pb), 11);
	NETF_Encode(&sa, NULL, pa, 1400, a);
	NETF_Encode(&sb, NULL, pb, 1400, b);
	CHECK(a[0].data[3] == b[0].data[3]);

	CHECK(DecodeExact(t, &fa, a[0].data, a[0].len, out, sizeof(out), 0) == NETF_PENDING);
	CHECK(DecodeExact(t, &fb, b[0].data, b[0].len, out, sizeof(out), 0) == NETF_PENDING);
	/* Same host, other port: also another source. */
	CHECK(DecodeExact(t, &fc, a[1].data, a[1].len, out, sizeof(out), 0) == NETF_PENDING);
	CHECK(DecodeExact(t, &fb, b[1].data, b[1].len, out, sizeof(out), 0) == 1400);
	CHECK(memcmp(out, pb, 1400) == 0);
	CHECK(DecodeExact(t, &fa, a[1].data, a[1].len, out, sizeof(out), 0) == 1400);
	CHECK(memcmp(out, pa, 1400) == 0);
	free(t);
}

static void
TestExpiryAndEviction(void)
{
	netf_table_t *t = malloc(sizeof(*t));
	netf_wire_t w[2];
	netf_sender_t s;
	uint8_t pkt[1400], out[1400];
	netf_source_t from = Src(2, 5000);
	int i;

	NETF_TableInit(t);
	NETF_SenderInit(&s, 0);
	Fill(pkt, sizeof(pkt), 20);

	/* The second half arrives 1 s after the first: too late. */
	NETF_Encode(&s, NULL, pkt, 1400, w);
	CHECK(DecodeExact(t, &from, w[0].data, w[0].len, out, sizeof(out), 1000) == NETF_PENDING);
	CHECK(DecodeExact(t, &from, w[1].data, w[1].len, out, sizeof(out), 1999) == 1400);

	NETF_Encode(&s, NULL, pkt, 1400, w);
	CHECK(DecodeExact(t, &from, w[0].data, w[0].len, out, sizeof(out), 5000) == NETF_PENDING);
	CHECK(DecodeExact(t, &from, w[1].data, w[1].len, out, sizeof(out), 6000) == NETF_PENDING);
	CHECK(t->stats.expired == 1);
	/* The id may be reused afterwards. */
	NETF_Expire(t, 100000);
	CHECK(DecodeExact(t, &from, w[1].data, w[1].len, out, sizeof(out), 100000) == NETF_PENDING);

	/* A clock that steps back does not expire or underflow. */
	CHECK(DecodeExact(t, &from, w[0].data, w[0].len, out, sizeof(out), 5) == 1400);

	/* More incomplete packets than slots: the oldest is evicted. */
	NETF_TableInit(t);
	NETF_SenderInit(&s, 0);

	for (i = 0; i < NETF_SLOTS + 3; i++)
	{
		netf_wire_t x[2];

		Fill(pkt, sizeof(pkt), 100 + i);
		NETF_Encode(&s, NULL, pkt, 1400, x);

		if (i == 0)
		{
			w[0] = x[0];
			w[1] = x[1];
		}

		CHECK(DecodeExact(t, &from, x[0].data, x[0].len, out, sizeof(out), (uint64_t)i) == NETF_PENDING);
	}

	CHECK(t->stats.evicted == 3);
	/* Packet 0 was evicted: its second half starts a new entry. */
	CHECK(DecodeExact(t, &from, w[1].data, w[1].len, out, sizeof(out), 50) == NETF_PENDING);
	free(t);
}

static void
TestSourcePadding(void)
{
	netf_table_t *t = malloc(sizeof(*t));
	netf_sender_t s;
	netf_wire_t w[2];
	uint8_t pkt[1400], out[1400];
	netf_source_t a, b, c;

	NETF_TableInit(t);
	NETF_SenderInit(&s, 3);
	Fill(pkt, sizeof(pkt), 60);

	/* The same peer, with other bytes in the padding and in the tail of
	   the IPv4 address (a copy of a vnet_addr need not keep them equal). */
	memset(&a, 0x00, sizeof(a));
	memset(&b, 0xFF, sizeof(b));
	a.family = b.family = 4;
	a.bytes[0] = b.bytes[0] = 10;
	a.bytes[3] = b.bytes[3] = 2;
	b.bytes[1] = b.bytes[2] = 0;       /* the tail, bytes 4..15, stays 0xFF */
	a.port = b.port = 27910;
	CHECK(memcmp(&a, &b, sizeof(a)) != 0);

	NETF_Encode(&s, NULL, pkt, 1400, w);
	CHECK(DecodeExact(t, &a, w[0].data, w[0].len, out, sizeof(out), 0) == NETF_PENDING);
	CHECK(DecodeExact(t, &b, w[1].data, w[1].len, out, sizeof(out), 0) == 1400);
	CHECK(memcmp(out, pkt, 1400) == 0);

	/* IPv6 uses all 16 bytes; another family or port is another source. */
	memset(&a, 0, sizeof(a));
	memset(&b, 0xFF, sizeof(b));
	a.family = b.family = 6;
	memset(a.bytes, 7, 16);
	memset(b.bytes, 7, 16);
	a.port = b.port = 1;
	c = a;
	c.bytes[15] = 8;
	NETF_Encode(&s, NULL, pkt, 1400, w);
	CHECK(DecodeExact(t, &a, w[0].data, w[0].len, out, sizeof(out), 0) == NETF_PENDING);
	CHECK(DecodeExact(t, &c, w[1].data, w[1].len, out, sizeof(out), 0) == NETF_PENDING);
	CHECK(DecodeExact(t, &b, w[1].data, w[1].len, out, sizeof(out), 0) == 1400);
	free(t);
}

static void
TestClockStepBack(void)
{
	netf_table_t *t = malloc(sizeof(*t));
	netf_sender_t s;
	netf_wire_t w[2];
	uint8_t pkt[1400], out[1400];
	netf_source_t from = Src(2, 9);

	NETF_TableInit(t);
	NETF_SenderInit(&s, 0);
	Fill(pkt, sizeof(pkt), 70);
	NETF_Encode(&s, NULL, pkt, 1400, w);
	CHECK(DecodeExact(t, &from, w[0].data, w[0].len, out, sizeof(out), 5000) == NETF_PENDING);
	/* The clock is now far behind; the entry must still age out. */
	NETF_Expire(t, 100);
	CHECK(t->stats.expired == 0);
	NETF_Expire(t, 1100);
	CHECK(t->stats.expired == 1);
	free(t);
}

static void
TestEvictionOrder(void)
{
	netf_table_t *t = malloc(sizeof(*t));
	netf_sender_t s;
	netf_wire_t first[2], w[2], x[2];
	uint8_t pkt[1400], out[1400];
	netf_source_t from = Src(2, 11);
	int i;

	NETF_TableInit(t);
	NETF_SenderInit(&s, 0);
	Fill(pkt, sizeof(pkt), 80);

	/* NETF_SLOTS - 1 waiting entries, the first one the oldest... */
	for (i = 0; i < NETF_SLOTS - 1; i++)
	{
		NETF_Encode(&s, NULL, pkt, 1400, w);

		if (i == 0)
		{
			first[0] = w[0];
			first[1] = w[1];
		}

		CHECK(DecodeExact(t, &from, w[0].data, w[0].len, out, sizeof(out), (uint64_t)i) == NETF_PENDING);
	}

	/* ...and a delivered one, the newest: the table is full. */
	NETF_Encode(&s, NULL, pkt, 1400, x);
	CHECK(DecodeExact(t, &from, x[0].data, x[0].len, out, sizeof(out), 100) == NETF_PENDING);
	CHECK(DecodeExact(t, &from, x[1].data, x[1].len, out, sizeof(out), 100) == 1400);

	/* A new packet takes the delivered entry, not the oldest waiting one. */
	NETF_Encode(&s, NULL, pkt, 1400, w);
	CHECK(DecodeExact(t, &from, w[0].data, w[0].len, out, sizeof(out), 101) == NETF_PENDING);
	CHECK(t->stats.evicted == 0);
	CHECK(DecodeExact(t, &from, first[1].data, first[1].len, out, sizeof(out), 102) == 1400);

	/* Only when every slot is waiting is a waiting one evicted. */
	for (i = 0; i < NETF_SLOTS; i++)
	{
		NETF_Encode(&s, NULL, pkt, 1400, w);
		DecodeExact(t, &from, w[0].data, w[0].len, out, sizeof(out), 103);
	}

	CHECK(t->stats.evicted > 0);
	free(t);
}

static void
TestIdWrap(void)
{
	netf_sender_t s;
	netf_table_t *t = malloc(sizeof(*t));
	netf_wire_t w[2];
	uint8_t pkt[1400], out[1400];
	netf_source_t from = Src(2, 1);
	int i;

	NETF_TableInit(t);
	NETF_SenderInit(&s, 0xFFFE);
	Fill(pkt, sizeof(pkt), 30);

	for (i = 0; i < 4; i++)
	{
		uint16_t expect = (uint16_t)(0xFFFE + i);

		NETF_Encode(&s, NULL, pkt, 1400, w);
		CHECK(w[0].data[2] == (expect >> 8) && w[0].data[3] == (expect & 0xff));
		CHECK(DecodeExact(t, &from, w[1].data, w[1].len, out, sizeof(out), (uint64_t)i * 2000) == NETF_PENDING);
		CHECK(DecodeExact(t, &from, w[0].data, w[0].len, out, sizeof(out), (uint64_t)i * 2000) == 1400);
		CHECK(memcmp(out, pkt, 1400) == 0);
	}

	CHECK(s.next_id == 2);
	free(t);
}

static void
TestMalformed(void)
{
	netf_table_t *t = malloc(sizeof(*t));
	netf_source_t from = Src(2, 1);
	uint8_t wire[NETF_WIRE_MAX + 20], out[64];
	uint8_t big[1400];
	int len, r;

	NETF_TableInit(t);
	memset(wire, 0x55, sizeof(wire));

	/* Empty. */
	CHECK(NETF_Decode(t, &from, wire, 0, out, sizeof(out), 0) == NETF_DROP_TRUNCATED);
	CHECK(NETF_Decode(t, &from, NULL, 5, out, sizeof(out), 0) == NETF_DROP_TRUNCATED);

	/* Every unknown version / kind, with every possible length 1..8. */
	for (len = 1; len <= 8; len++)
	{
		int b;

		for (b = 0; b < 256; b++)
		{
			int version = b >> 4, kind = b & 15;

			memset(wire, 0, 8);
			wire[0] = (uint8_t)b;
			wire[1] = 0x12;
			wire[2] = 1;
			r = DecodeExact(t, &from, wire, (size_t)len, out, sizeof(out), 0);

			if (version != NETF_VERSION)
			{
				CHECK(r == NETF_DROP_VERSION);
			}
			else if (kind > 1)
			{
				CHECK(r == NETF_DROP_KIND);
			}
			else if (kind == 0)
			{
				CHECK(r == len - 1);
			}
			else if (len < 5)
			{
				CHECK(r == NETF_DROP_TRUNCATED);
			}
			else
			{
				CHECK(r < 0);
			}
		}
	}

	/* Fragment header problems. */
	memset(wire, 1, sizeof(wire));
	wire[0] = 0x11;
	wire[2] = 0;
	wire[3] = 9;
	wire[1] = 0x03;             /* count 3, slice 0 of the right size */
	CHECK(DecodeExact(t, &from, wire, NETF_WIRE_MAX, out, sizeof(out), 0) == NETF_DROP_BADFRAG);
	wire[1] = 0x01;             /* count 1 */
	CHECK(DecodeExact(t, &from, wire, NETF_WIRE_MAX, out, sizeof(out), 0) == NETF_DROP_BADFRAG);
	wire[1] = 0x00;             /* count 0 */
	CHECK(DecodeExact(t, &from, wire, NETF_WIRE_MAX, out, sizeof(out), 0) == NETF_DROP_BADFRAG);
	wire[1] = 0x13;             /* count 3, slice 1 */
	CHECK(DecodeExact(t, &from, wire, 100, out, sizeof(out), 0) == NETF_DROP_BADFRAG);
	wire[1] = 0x11;             /* count 1, slice 1 */
	CHECK(DecodeExact(t, &from, wire, 100, out, sizeof(out), 0) == NETF_DROP_BADFRAG);
	wire[1] = 0x10;             /* count 0, slice 1 */
	CHECK(DecodeExact(t, &from, wire, 100, out, sizeof(out), 0) == NETF_DROP_BADFRAG);
	wire[1] = 0x22;             /* index 2 of 2 */
	CHECK(DecodeExact(t, &from, wire, 100, out, sizeof(out), 0) == NETF_DROP_BADFRAG);
	wire[1] = 0xF2;
	CHECK(DecodeExact(t, &from, wire, 100, out, sizeof(out), 0) == NETF_DROP_BADFRAG);
	wire[1] = 0x02;             /* slice 0 shorter than 1096 */
	CHECK(DecodeExact(t, &from, wire, 100, out, sizeof(out), 0) == NETF_DROP_BADFRAG);
	CHECK(DecodeExact(t, &from, wire, NETF_WIRE_MAX - 1, big, sizeof(big), 0) == NETF_DROP_BADFRAG);
	wire[1] = 0x12;             /* slice 1, no data */
	CHECK(DecodeExact(t, &from, wire, 4, out, sizeof(out), 0) == NETF_DROP_TRUNCATED);

	/* Too long. */
	wire[0] = 0x10;
	CHECK(DecodeExact(t, &from, wire, NETF_WIRE_MAX + 1, big, sizeof(big), 0) == NETF_DROP_TOOBIG);
	CHECK(DecodeExact(t, &from, wire, NETF_WIRE_MAX + 20, big, sizeof(big), 0) == NETF_DROP_TOOBIG);
	CHECK(DecodeExact(t, &from, wire, NETF_WIRE_MAX, big, sizeof(big), 0) == NETF_WHOLE_MAX);

	/* All of it was counted. */
	{
		unsigned long sum = 0;
		int i;

		for (i = 0; i < 9; i++)
		{
			sum += t->stats.dropped_reason[i];
		}

		CHECK(sum == t->stats.dropped && sum > 0);
	}

	free(t);
}

static void
TestSmallOutput(void)
{
	netf_table_t *t = malloc(sizeof(*t));
	netf_sender_t s;
	netf_wire_t w[2];
	uint8_t pkt[1400], out[1400];
	uint8_t *small;
	netf_source_t from = Src(2, 1);

	NETF_TableInit(t);
	NETF_SenderInit(&s, 0);
	Fill(pkt, sizeof(pkt), 40);

	/* Whole packet into a buffer one byte too small, allocated exactly. */
	NETF_Encode(&s, NULL, pkt, 200, w);
	small = malloc(199);
	CHECK(NETF_Decode(t, &from, w[0].data, w[0].len, small, 199, 0) == NETF_DROP_NOSPACE);
	CHECK(NETF_Decode(t, &from, w[0].data, w[0].len, small, 0, 0) == NETF_DROP_NOSPACE);
	free(small);
	small = malloc(200);
	CHECK(NETF_Decode(t, &from, w[0].data, w[0].len, small, 200, 0) == 200);
	CHECK(memcmp(small, pkt, 200) == 0);
	free(small);

	/* Zero-length packet into a zero-length buffer. */
	NETF_Encode(&s, NULL, pkt, 0, w);
	CHECK(NETF_Decode(t, &from, w[0].data, w[0].len, NULL, 0, 0) == 0);

	/* Fragmented, 1399 bytes of room for 1400. */
	NETF_Encode(&s, NULL, pkt, 1400, w);
	small = malloc(1399);
	CHECK(NETF_Decode(t, &from, w[0].data, w[0].len, small, 1399, 0) == NETF_PENDING);
	CHECK(NETF_Decode(t, &from, w[1].data, w[1].len, small, 1399, 0) == NETF_DROP_NOSPACE);
	/* The refused packet is not delivered by a repeat either. */
	CHECK(NETF_Decode(t, &from, w[1].data, w[1].len, small, 1399, 1) == NETF_DUPLICATE);
	free(small);

	/* Room for the 1100 bytes of the first slice, but not the packet. */
	NETF_Encode(&s, NULL, pkt, 1400, w);
	small = malloc(1100);
	CHECK(NETF_Decode(t, &from, w[0].data, w[0].len, small, 1100, 2) == NETF_PENDING);
	CHECK(NETF_Decode(t, &from, w[1].data, w[1].len, small, 1100, 2) == NETF_DROP_NOSPACE);
	free(small);
	(void)out;
	free(t);
}

/* Random garbage and random mutations of valid datagrams. */
static void
TestFuzz(void)
{
	netf_table_t *t = malloc(sizeof(*t));
	netf_sender_t s;
	netf_wire_t w[2];
	uint8_t pkt[NETF_PACKET_MAX], out[NETF_PACKET_MAX];
	netf_source_t from = Src(2, 1);
	int i;
	uint64_t now = 0;

	NETF_TableInit(t);
	NETF_SenderInit(&s, 0);
	Fill(pkt, sizeof(pkt), 50);

	for (i = 0; i < 20000; i++)
	{
		size_t len = Rand() % (NETF_WIRE_MAX + 40);
		uint8_t *c = malloc(len ? len : 1);
		size_t k;
		int r;

		if (Rand() % 2)
		{
			for (k = 0; k < len; k++)
			{
				c[k] = (uint8_t)Rand();
			}

			if (len > 0 && Rand() % 2)
			{
				c[0] = (uint8_t)(0x10 | (Rand() % 2));
			}

			if (len > 1 && Rand() % 2)
			{
				c[1] = (uint8_t)(((Rand() % 3) << 4) | 2);
			}
		}
		else
		{
			size_t plen = 1 + Rand() % NETF_PACKET_MAX;
			int n = NETF_Encode(&s, NULL, pkt, plen, w);
			size_t cut;

			free(c);
			cut = w[Rand() % (size_t)n].len;
			cut = Rand() % (cut + 1);
			c = malloc(cut ? cut : 1);
			memcpy(c, w[0].data, cut);

			if (cut > 0 && Rand() % 2)
			{
				c[Rand() % cut] ^= (uint8_t)(1 << (Rand() % 8));
			}

			len = cut;
		}

		now += Rand() % 300;
		r = NETF_Decode(t, &from, c, len, out, sizeof(out), now);
		CHECK(r >= 0 ? (size_t)r <= NETF_PACKET_MAX : r >= NETF_DROP_NOSPACE);
		free(c);
	}

	free(t);
}

static void
TestStats(void)
{
	netf_sender_t s;
	netf_stats_t st;
	netf_wire_t w[2];
	uint8_t pkt[1400];

	memset(&st, 0, sizeof(st));
	NETF_SenderInit(&s, 0);
	memset(pkt, 0, sizeof(pkt));
	NETF_Encode(&s, &st, pkt, 10, w);
	NETF_Encode(&s, &st, pkt, 1400, w);
	CHECK(st.sent_whole == 1 && st.sent_fragmented == 1);
}

int
main(void)
{
	TestSizes();
	TestOutOfOrderAndDuplicates();
	TestSources();
	TestExpiryAndEviction();
	TestSourcePadding();
	TestClockStepBack();
	TestEvictionOrder();
	TestIdWrap();
	TestMalformed();
	TestSmallOutput();
	TestFuzz();
	TestStats();

	if (failures)
	{
		printf("test_net_frag: %d of %d checks FAILED\n", failures, checks);
		return 1;
	}

	printf("test_net_frag: %d checks passed\n", checks);
	return 0;
}
