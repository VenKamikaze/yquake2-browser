/*
 * SPDX-License-Identifier: CC0-1.0
 *
 * SHA-256 (FIPS 180-4). Public domain: no rights reserved.
 *
 * Written for this repository from the specification; the test vectors
 * are those of FIPS 180-2 and RFC 6234 (tests/net/test_sha256.c).
 * Used to recognise id Software's pak files (filesystem.c).
 */

#ifndef COMMON_SHA256_H
#define COMMON_SHA256_H

#include <stddef.h>
#include <stdint.h>

typedef struct
{
	uint32_t state[8];
	uint64_t length; /* bytes hashed so far */
	uint8_t block[64];
	size_t used; /* bytes in block */
} sha256_ctx_t;

void SHA256_Init(sha256_ctx_t *ctx);
void SHA256_Update(sha256_ctx_t *ctx, const void *data, size_t len);
void SHA256_Final(sha256_ctx_t *ctx, uint8_t digest[32]);

/* digest as 64 lower case hex digits and a terminating 0 */
void SHA256_Hex(const uint8_t digest[32], char hex[65]);

#endif
