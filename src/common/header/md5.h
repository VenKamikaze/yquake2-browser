/*
 * SPDX-License-Identifier: CC0-1.0
 *
 * MD5 (RFC 1321). Public domain: written for this repository from the
 * specification, no rights reserved. Not for security: it only recognises
 * id Software's retail paks by the MD5 sums that doc/020_installation.md
 * documents (filesystem.c). The test vectors are those of RFC 1321
 * (tests/net/test_md5.c).
 */

#ifndef COMMON_MD5_H
#define COMMON_MD5_H

#include <stddef.h>
#include <stdint.h>

typedef struct
{
	uint32_t state[4];
	uint64_t length; /* bytes hashed so far */
	uint8_t block[64];
	size_t used; /* bytes in block */
} md5_ctx_t;

void MD5_Init(md5_ctx_t *ctx);
void MD5_Update(md5_ctx_t *ctx, const void *data, size_t len);
void MD5_Final(md5_ctx_t *ctx, uint8_t digest[16]);

/* digest as 32 lower case hex digits and a terminating 0 */
void MD5_Hex(const uint8_t digest[16], char hex[33]);

#endif
