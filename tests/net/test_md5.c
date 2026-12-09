/* SPDX-License-Identifier: GPL-2.0-or-later */
/* MD5 (src/common/md5.c) against the RFC 1321 test suite, with odd update sizes. */
#include <stdio.h>
#include <string.h>

#include "header/md5.h"

static int failed;

static void
check(const char *data, size_t step, const char *want)
{
	md5_ctx_t ctx;
	uint8_t d[16];
	char hex[33];
	size_t i, len = strlen(data);

	MD5_Init(&ctx);

	for (i = 0; i < len; i += step)
	{
		MD5_Update(&ctx, data + i, (len - i < step) ? len - i : step);
	}

	MD5_Final(&ctx, d);
	MD5_Hex(d, hex);

	if (strcmp(hex, want))
	{
		printf("FAIL \"%s\" (step %zu): %s, want %s\n", data, step, hex, want);
		failed++;
	}
}

int
main(void)
{
	static const size_t steps[] = {1, 3, 55, 56, 63, 64, 65, 1000};
	size_t i;

	for (i = 0; i < sizeof(steps) / sizeof(steps[0]); i++)
	{
		check("", steps[i], "d41d8cd98f00b204e9800998ecf8427e");
		check("a", steps[i], "0cc175b9c0f1b6a831c399e269772661");
		check("abc", steps[i], "900150983cd24fb0d6963f7d28e17f72");
		check("message digest", steps[i], "f96b697d7cb7938d525a2f31aaf161d0");
		check("abcdefghijklmnopqrstuvwxyz", steps[i], "c3fcd3d76192e4007dfb496cca67e13b");
		check("ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789", steps[i],
			"d174ab98d277d9f5a5611c2c9f419d9f");
		check("12345678901234567890123456789012345678901234567890123456789012345678901234567890", steps[i],
			"57edf4a22be3c955ac49da2e2107b67a");
	}

	printf(failed ? "test_md5: %d FAILED\n" : "test_md5: all passed\n", failed);

	return failed != 0;
}
