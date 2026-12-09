/* SPDX-License-Identifier: GPL-2.0-or-later */
/* SHA-256 (src/common/sha256.c) against the FIPS 180-2 / RFC 6234 vectors, with odd update sizes. */
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include "header/sha256.h"

static int failed;

static void
check(const char *what, const char *data, size_t len, size_t step, const char *want)
{
	sha256_ctx_t ctx;
	uint8_t d[32];
	char hex[65];
	size_t i;

	SHA256_Init(&ctx);

	for (i = 0; i < len; i += step)
	{
		SHA256_Update(&ctx, data + i, (len - i < step) ? len - i : step);
	}

	SHA256_Final(&ctx, d);
	SHA256_Hex(d, hex);

	if (strcmp(hex, want))
	{
		printf("FAIL %s (step %zu): %s, want %s\n", what, step, hex, want);
		failed++;
	}
}

int
main(void)
{
	static const size_t steps[] = {1, 3, 55, 56, 63, 64, 65, 1000000};
	const char *two = "abcdbcdecdefdefgefghfghighijhijkijkljklmklmnlmnomnopnopq";
	char *million = malloc(1000000);
	size_t i;

	memset(million, 'a', 1000000);

	for (i = 0; i < sizeof(steps) / sizeof(steps[0]); i++)
	{
		check("empty", "", 0, steps[i], "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855");
		check("abc", "abc", 3, steps[i], "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
		check("448 bits", two, strlen(two), steps[i], "248d6a61d20638b8e5c026930c3e6039a33ce45964ff2167f6ecedd419db06c1");
		check("a x 1000000", million, 1000000, steps[i], "cdc76e5c9914fb9281a1c7e284d73e67f1809a48a497200e046d39ccc7112cd0");
	}

	free(million);
	printf(failed ? "test_sha256: %d FAILED\n" : "test_sha256: all passed\n", failed);

	return failed != 0;
}
