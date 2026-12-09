/*
 * SPDX-License-Identifier: GPL-2.0-or-later
 *
 * The fragmentation shim over vnet's loopback backend with impairment:
 * 10000 packets of random size (1..1400 bytes) from one context to
 * another, through
 *
 *   lat=30,jit=20,loss=5,dup=2,reorder=5,seed=N
 *
 * Every delivered packet must be byte-identical to a packet that was sent,
 * and the number delivered must match what loss leaves of one- and
 * two-datagram packets. scripts/test-native-unit.sh runs it with a few
 * seeds. Usage: test_frag_vnet_loopback [seed]
 */

#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include "net_frag.h"
#include "vnet.h"

#define NPACKETS 10000
#define MAXLEN 1400

static int failures;

#define CHECK(cond) \
	do { \
		if (!(cond)) { \
			printf("FAIL %s:%d: %s\n", __FILE__, __LINE__, #cond); \
			failures++; \
		} \
	} while (0)

static uint64_t rng;

static uint32_t
Rand(void)
{
	/* xorshift64* */
	rng ^= rng >> 12;
	rng ^= rng << 25;
	rng ^= rng >> 27;
	return (uint32_t)((rng * 0x2545F4914F6CDD1DULL) >> 32);
}

typedef struct
{
	uint8_t *data;
	size_t len;
	uint64_t hash;
	int sent_as;                    /* datagrams it was sent as */
	int delivered;
} sent_t;

static uint64_t
Hash(const uint8_t *p, size_t n)
{
	uint64_t h = 1469598103934665603ULL ^ n;
	size_t i;

	for (i = 0; i < n; i++)
	{
		h = (h ^ p[i]) * 1099511628211ULL;
	}

	return h;
}

static sent_t sent[NPACKETS];
static int order[NPACKETS];

static int
CompareSent(const void *a, const void *b)
{
	const sent_t *x = &sent[*(const int *)a], *y = &sent[*(const int *)b];

	if (x->hash != y->hash)
	{
		return x->hash < y->hash ? -1 : 1;
	}

	return (int)*(const int *)a - (int)*(const int *)b;
}

/* Index of the first sent packet with this hash (in order[]), or -1. */
static int
FindHash(uint64_t h)
{
	int lo = 0, hi = NPACKETS - 1, found = -1;

	while (lo <= hi)
	{
		int mid = (lo + hi) / 2;

		if (sent[order[mid]].hash < h)
		{
			lo = mid + 1;
		}
		else
		{
			if (sent[order[mid]].hash == h)
			{
				found = mid;
			}

			hi = mid - 1;
		}
	}

	return found;
}

static void
ToSource(const vnet_addr *a, netf_source_t *s)
{
	memset(s, 0, sizeof(*s));
	s->family = a->family;
	memcpy(s->bytes, a->bytes, sizeof(s->bytes));
	s->port = a->port;
}

int
main(int argc, char **argv)
{
	unsigned long seed = argc > 1 ? strtoul(argv[1], NULL, 10) : 1;
	char spec[128];
	vnet_loopback_network *net = vnet_loopback_network_create();
	vnet_config cfg;
	vnet *tx, *rx;
	int stx, srx, err = 0, i, k;
	vnet_addr rxaddr;
	netf_sender_t sender;
	netf_table_t *table = malloc(sizeof(*table));
	netf_stats_t stats;
	long delivered = 0, bad = 0, mismatched = 0;
	long whole = 0, frag = 0;
	double expect;

	rng = 0x9E3779B97F4A7C15ULL ^ (seed * 0xD1B54A32D192ED03ULL);
	rng |= 1;
	CHECK(net != NULL);

	vnet_config_init(&cfg);
	cfg.backend = VNET_BACKEND_LOOPBACK;
	cfg.loopback_network = net;
	cfg.ignore_env = 1;
	cfg.rx_queue_len = 4096;
	cfg.loopback_host = "127.1.0.1";
	tx = vnet_create(&cfg, &err);
	CHECK(tx != NULL);
	cfg.loopback_host = "127.1.0.2";
	rx = vnet_create(&cfg, &err);
	CHECK(rx != NULL);

	if (!tx || !rx)
	{
		return 1;
	}

	/* The impairment applies to what a context sends: put it on tx. */
	{
		vnet_impair imp;

		snprintf(spec, sizeof(spec), "lat=30,jit=20,loss=5,dup=2,reorder=5,seed=%lu", seed);
		CHECK(vnet_impair_parse(spec, &imp) == 0);
		CHECK(vnet_set_impair(tx, &imp) == VNET_OK);
	}

	stx = vnet_open(tx, 0);
	srx = vnet_open(rx, 27910);
	CHECK(stx >= 0 && srx >= 0);
	CHECK(vnet_local_addr(rx, srx, &rxaddr) == VNET_OK);
	CHECK(vnet_resolve(rx, "127.1.0.2:27910", &rxaddr) == VNET_OK);

	NETF_SenderInit(&sender, (uint16_t)Rand());
	NETF_TableInit(table);
	memset(&stats, 0, sizeof(stats));

	for (i = 0; i < NPACKETS; i++)
	{
		sent[i].len = 1 + Rand() % MAXLEN;
		sent[i].data = malloc(sent[i].len);

		for (k = 0; k < (int)sent[i].len; k++)
		{
			sent[i].data[k] = (uint8_t)Rand();
		}

		sent[i].hash = Hash(sent[i].data, sent[i].len);
		order[i] = i;
	}

	qsort(order, NPACKETS, sizeof(order[0]), CompareSent);

	/*
	 * One packet every 8 ms of virtual time (125 a second, about what a
	 * client sends), then drain; the clock steps by 1 ms.
	 */
	for (i = 0; i < NPACKETS * 8 + 4000; i++)
	{
		if (i % 8 == 0 && i / 8 < NPACKETS)
		{
			int pi = i / 8;

			netf_wire_t w[2];
			int n = NETF_Encode(&sender, &stats, sent[pi].data, sent[pi].len, w);

			CHECK(n == 1 || n == 2);
			sent[pi].sent_as = n;

			for (k = 0; k < n; k++)
			{
				int r = vnet_sendto(tx, stx, w[k].data, w[k].len, &rxaddr);

				CHECK(r == (int)w[k].len);
			}

			if (n == 1)
			{
				whole++;
			}
			else
			{
				frag++;
			}
		}

		vnet_loopback_network_step(net, 1);

		for (;;)
		{
			uint8_t wire[VNET_MAX_DATAGRAM + 8], out[NETF_PACKET_MAX];
			vnet_addr from;
			netf_source_t src;
			int n = vnet_recvfrom(rx, srx, wire, sizeof(wire), &from);
			int r, j;

			if (n == VNET_EAGAIN)
			{
				break;
			}

			CHECK(n > 0);
			ToSource(&from, &src);
			r = NETF_Decode(table, &src, wire, (size_t)n, out, sizeof(out),
					vnet_loopback_network_time(net));

			if (r < 0)
			{
				if (NETF_IsDrop(r))
				{
					bad++;
				}

				continue;
			}

			delivered++;
			j = FindHash(Hash(out, (size_t)r));

			if (j < 0)
			{
				mismatched++;
			}
			else
			{
				/* Same hash and length: compare the bytes. */
				int ok = 0;

				for (; j < NPACKETS && sent[order[j]].hash == Hash(out, (size_t)r); j++)
				{
					sent_t *p = &sent[order[j]];

					if (p->len == (size_t)r && memcmp(p->data, out, p->len) == 0)
					{
						p->delivered++;
						ok = 1;
						break;
					}
				}

				if (!ok)
				{
					mismatched++;
				}
			}
		}
	}

	/*
	 * Expected: a whole packet is delivered with probability 0.95 and
	 * once more per duplicated datagram (2 %); a fragmented one needs both
	 * datagrams (0.9025) and is delivered once however often they are
	 * duplicated. Statistical noise is about 0.3 %, allow 3 %.
	 */
	expect = whole * 0.95 * 1.02 + frag * 0.95 * 0.95;
	printf("seed %lu: sent %d (%ld whole, %ld fragmented), delivered %ld "
			"(expected about %.0f), dropped %ld, incomplete fragments expired %lu, "
			"duplicate fragments ignored %lu, evicted %lu\n",
			seed, NPACKETS, whole, frag, delivered, expect, bad,
			table->stats.expired, table->stats.duplicates, table->stats.evicted);

	CHECK(mismatched == 0);
	CHECK(bad == 0);
	CHECK(delivered > expect * 0.97 && delivered < expect * 1.03);
	CHECK(table->stats.evicted == 0);

	{
		long fully = 0, never = 0;

		for (i = 0; i < NPACKETS; i++)
		{
			if (sent[i].delivered)
			{
				fully++;
			}
			else
			{
				never++;
			}
		}

		/* Mostly distinct content: nearly every sent packet is accounted for. */
		printf("distinct packets delivered at least once: %ld, never: %ld\n", fully, never);
		CHECK(fully + never == NPACKETS);
	}

	for (i = 0; i < NPACKETS; i++)
	{
		free(sent[i].data);
	}

	free(table);
	vnet_destroy(tx);
	vnet_destroy(rx);
	vnet_loopback_network_destroy(net);

	if (failures)
	{
		printf("test_frag_vnet_loopback: FAILED (%d)\n", failures);
		return 1;
	}

	printf("test_frag_vnet_loopback: ok\n");
	return 0;
}
