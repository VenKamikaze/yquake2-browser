/*
 * SPDX-License-Identifier: GPL-2.0-or-later
 *
 * Unit check of the co-op fallback in an addon's SelectSpawnPoint (xatrix,
 * rogue; see the coop-spawn patches in patches/addons and tests/addons/coopspawn.sh,
 * which extracts the function from the fetched sources and builds this file
 * with it, using the addon's own headers).
 *
 * The map: a start spot at the origin and four info_player_coop, the first
 * one 1000 units away (out of range, as the first one is in the demo's
 * demo2), then three within 550 units. With coop on and no spot from
 * SelectCoopSpawnPoint, player 0 stays on the start spot and players 1, 2
 * and 3 take the first, second and third coop spot in range. An alarm turns
 * an endless loop into a failure.
 */

#include <stdio.h>
#include <string.h>
#include <unistd.h>

#include "header/local.h"

game_locals_t game;
level_locals_t level;
game_import_t gi;
cvar_t *deathmatch;
cvar_t *coop;
edict_t *g_edicts;

static edict_t *
SelectDeathmatchSpawnPoint(void)
{
	return NULL;
}

static edict_t *
SelectCoopSpawnPoint(edict_t *ent)
{
	(void)ent;
	return NULL;
}

edict_t *
G_Find(edict_t *from, int fieldofs, G_FIND_MATCH_TYPE match)
{
	if (!from)
	{
		from = g_edicts;
	}
	else
	{
		from++;
	}

	for ( ; from < &g_edicts[game.maxentities]; from++)
	{
		const char *s = *(char **)((byte *)from + fieldofs);

		if (from->inuse && s && !Q_stricmp(s, match))
		{
			return from;
		}
	}

	return NULL;
}

/* the function under test, cut out of the addon's player/client.c */
#include SPAWN_FN_FILE

static int failures;

static void
expect(int index, const edict_t *want, const char *what)
{
	static gclient_t clients[8];
	edict_t ent;
	vec3_t origin, angles;

	memset(&ent, 0, sizeof(ent));
	game.clients = clients;
	ent.client = &clients[index];
	SelectSpawnPoint(&ent, origin, angles);

	if (origin[0] != want->s.origin[0] || origin[1] != want->s.origin[1] ||
			origin[2] != want->s.origin[2] + 9)
	{
		printf("coopspawn: FAIL: player %d: %s (got %g %g %g)\n", index, what,
				origin[0], origin[1], origin[2]);
		failures++;
	}
	else
	{
		printf("coopspawn: ok: player %d: %s\n", index, what);
	}
}

void
Com_Printf(const char *fmt, ...)
{
	(void)fmt;
}

YQ2_ATTR_NORETURN_FUNCPTR static void
gi_error(const char *fmt, ...)
{
	(void)fmt;
	printf("coopspawn: FAIL: gi.error\n");
	_exit(1);
}

int
main(void)
{
	static edict_t edicts[16];
	static cvar_t coopvar = { .value = 1 }, dmvar = { .value = 0 };
	static const float dist[4] = { 1000, 100, 200, 300 };
	int i;

	alarm(5);
	g_edicts = edicts;
	game.maxentities = 16;
	gi.error = gi_error;
	coop = &coopvar;
	deathmatch = &dmvar;
	strcpy(level.mapname, "test");

	edicts[1].inuse = true;
	edicts[1].classname = "info_player_start";
	for (i = 0; i < 4; i++)
	{
		edicts[2 + i].inuse = true;
		edicts[2 + i].classname = "info_player_coop";
		edicts[2 + i].s.origin[0] = dist[i];
	}

	expect(0, &edicts[1], "stays on the start spot");
	expect(1, &edicts[3], "first coop spot in range");
	expect(2, &edicts[4], "second coop spot in range");
	expect(3, &edicts[5], "third coop spot in range");

	/* only the far spot: nobody finds one in range, the loop ends */
	edicts[3].inuse = edicts[4].inuse = edicts[5].inuse = false;
	expect(1, &edicts[1], "no spot in range: the start spot, and no endless loop");

#ifdef HAVE_XSHIP
	/* xship's coop spots are far from the start: the range is 2500 there,
	   so the spot 1000 units away is the first one in range */
	edicts[3].inuse = edicts[4].inuse = edicts[5].inuse = true;
	strcpy(level.mapname, "xship");
	expect(1, &edicts[2], "xship: the range is 2500, the far spot is the first");
	expect(2, &edicts[3], "xship: second");
	expect(3, &edicts[4], "xship: third");
#endif

	if (failures)
	{
		printf("coopspawn: FAIL (%d)\n", failures);
		return 1;
	}

	printf("coopspawn: PASS\n");
	return 0;
}
