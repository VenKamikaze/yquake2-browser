/*
 * SPDX-License-Identifier: CC0-1.0
 *
 * MD5 (RFC 1321). Public domain: written for this repository from the
 * specification, no rights reserved. See header/md5.h.
 */

#include <string.h>

#include "header/md5.h"

static const uint32_t K[64] = {
	0xd76aa478, 0xe8c7b756, 0x242070db, 0xc1bdceee, 0xf57c0faf, 0x4787c62a, 0xa8304613, 0xfd469501,
	0x698098d8, 0x8b44f7af, 0xffff5bb1, 0x895cd7be, 0x6b901122, 0xfd987193, 0xa679438e, 0x49b40821,
	0xf61e2562, 0xc040b340, 0x265e5a51, 0xe9b6c7aa, 0xd62f105d, 0x02441453, 0xd8a1e681, 0xe7d3fbc8,
	0x21e1cde6, 0xc33707d6, 0xf4d50d87, 0x455a14ed, 0xa9e3e905, 0xfcefa3f8, 0x676f02d9, 0x8d2a4c8a,
	0xfffa3942, 0x8771f681, 0x6d9d6122, 0xfde5380c, 0xa4beea44, 0x4bdecfa9, 0xf6bb4b60, 0xbebfbc70,
	0x289b7ec6, 0xeaa127fa, 0xd4ef3085, 0x04881d05, 0xd9d4d039, 0xe6db99e5, 0x1fa27cf8, 0xc4ac5665,
	0xf4292244, 0x432aff97, 0xab9423a7, 0xfc93a039, 0x655b59c3, 0x8f0ccc92, 0xffeff47d, 0x85845dd1,
	0x6fa87e4f, 0xfe2ce6e0, 0xa3014314, 0x4e0811a1, 0xf7537e82, 0xbd3af235, 0x2ad7d2bb, 0xeb86d391
};

static const uint8_t S[64] = {
	7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22,
	5, 9, 14, 20, 5, 9, 14, 20, 5, 9, 14, 20, 5, 9, 14, 20,
	4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23,
	6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21
};

static uint32_t
rol(uint32_t x, unsigned n)
{
	return (x << n) | (x >> (32 - n));
}

static void
MD5_Block(md5_ctx_t *ctx, const uint8_t *p)
{
	uint32_t m[16], a = ctx->state[0], b = ctx->state[1], c = ctx->state[2], d = ctx->state[3];
	unsigned i;

	for (i = 0; i < 16; i++)
	{
		m[i] = (uint32_t)p[i * 4] | ((uint32_t)p[i * 4 + 1] << 8) |
				((uint32_t)p[i * 4 + 2] << 16) | ((uint32_t)p[i * 4 + 3] << 24);
	}

	for (i = 0; i < 64; i++)
	{
		uint32_t f, t;
		unsigned g;

		if (i < 16)
		{
			f = (b & c) | (~b & d);
			g = i;
		}
		else if (i < 32)
		{
			f = (d & b) | (~d & c);
			g = (5 * i + 1) & 15;
		}
		else if (i < 48)
		{
			f = b ^ c ^ d;
			g = (3 * i + 5) & 15;
		}
		else
		{
			f = c ^ (b | ~d);
			g = (7 * i) & 15;
		}

		t = d;
		d = c;
		c = b;
		b = b + rol(a + f + K[i] + m[g], S[i]);
		a = t;
	}

	ctx->state[0] += a;
	ctx->state[1] += b;
	ctx->state[2] += c;
	ctx->state[3] += d;
}

void
MD5_Init(md5_ctx_t *ctx)
{
	ctx->state[0] = 0x67452301;
	ctx->state[1] = 0xefcdab89;
	ctx->state[2] = 0x98badcfe;
	ctx->state[3] = 0x10325476;
	ctx->length = 0;
	ctx->used = 0;
}

void
MD5_Update(md5_ctx_t *ctx, const void *data, size_t len)
{
	const uint8_t *p = data;

	ctx->length += len;

	if (ctx->used)
	{
		size_t n = 64 - ctx->used;

		if (n > len)
		{
			n = len;
		}

		memcpy(ctx->block + ctx->used, p, n);
		ctx->used += n;
		p += n;
		len -= n;

		if (ctx->used < 64)
		{
			return;
		}

		MD5_Block(ctx, ctx->block);
		ctx->used = 0;
	}

	while (len >= 64)
	{
		MD5_Block(ctx, p);
		p += 64;
		len -= 64;
	}

	if (len)
	{
		memcpy(ctx->block, p, len);
		ctx->used = len;
	}
}

void
MD5_Final(md5_ctx_t *ctx, uint8_t digest[16])
{
	uint64_t bits = ctx->length * 8;
	uint8_t pad = 0x80, zero = 0, lenbytes[8];
	unsigned i;

	for (i = 0; i < 8; i++)
	{
		lenbytes[i] = (uint8_t)(bits >> (8 * i));
	}

	MD5_Update(ctx, &pad, 1);

	while (ctx->used != 56)
	{
		MD5_Update(ctx, &zero, 1);
	}

	MD5_Update(ctx, lenbytes, 8);

	for (i = 0; i < 16; i++)
	{
		digest[i] = (uint8_t)(ctx->state[i / 4] >> (8 * (i % 4)));
	}
}

void
MD5_Hex(const uint8_t digest[16], char hex[33])
{
	static const char digits[] = "0123456789abcdef";
	unsigned i;

	for (i = 0; i < 16; i++)
	{
		hex[i * 2] = digits[digest[i] >> 4];
		hex[i * 2 + 1] = digits[digest[i] & 15];
	}

	hex[32] = '\0';
}
