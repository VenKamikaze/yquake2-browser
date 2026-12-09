/*
 * Copyright (C) 1997-2001 Id Software, Inc.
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
 * You should have received a copy of the GNU General Public License
 * along with this program; if not, write to the Free Software
 * Foundation, Inc., 59 Temple Place - Suite 330, Boston, MA
 * 02111-1307, USA.
 *
 * =======================================================================
 *
 * Test of the game module ABI of the browser build. Linked with the same
 * main module flags as quake2 (see CMakeLists.txt), it dlopen()s
 * the game module named on the command line (default /baseq2/game.wasm,
 * a side module; baseq2, ctf, xatrix and rogue are tested), calls GetGameAPI() and ge->Init()
 * with stub imports, lets the game call gi.error(), which longjmp()s back
 * into this module, and checks that symbols defined both here and in the
 * game stay separate. Prints "gameload: PASS" or "gameload: FAIL ...".
 *
 * Run by tests/web/gameload.js, which puts game.wasm into the file system.
 *
 * =======================================================================
 */

#include <dlfcn.h>
#include <setjmp.h>
#include <stdarg.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include "../../src/common/header/shared.h"
#include "../../src/game/header/game.h"

/* Same names as globals of the game. The game must keep its own. */
Q2_DLL_EXPORTED cvar_t *maxclients;
Q2_DLL_EXPORTED cvar_t *dedicated;
Q2_DLL_EXPORTED char com_token[MAX_TOKEN_CHARS];

static jmp_buf abortframe;
static char last_error[256];
static int num_cvars;
static int failures;

Q2_DLL_EXPORTED void
Com_Printf(const char *fmt, ...)
{
	/* the game has its own Com_Printf, this one must not be called */
	(void)fmt;
	printf("gameload: FAIL: engine Com_Printf called by the game\n");
	failures++;
}

static void
check(qboolean ok, const char *what)
{
	printf("gameload: %s: %s\n", ok ? "ok" : "FAIL", what);

	if (!ok)
	{
		failures++;
	}
}

static void
stub_dprintf(const char *fmt, ...)
{
	char buf[1024];
	va_list argptr;

	va_start(argptr, fmt);
	vsnprintf(buf, sizeof(buf), fmt, argptr);
	va_end(argptr);

	printf("game: %s", buf);
}

YQ2_ATTR_NORETURN_FUNCPTR static void
stub_error(const char *fmt, ...)
{
	va_list argptr;

	va_start(argptr, fmt);
	vsnprintf(last_error, sizeof(last_error), fmt, argptr);
	va_end(argptr);

	printf("game error: %s\n", last_error);
	longjmp(abortframe, 1);
}

static cvar_t *
stub_cvar(const char *name, const char *value, int flags)
{
	cvar_t *var = calloc(1, sizeof(*var));

	var->name = strdup(name);
	var->string = strdup(value);
	var->value = (float)atof(value);
	var->flags = flags;
	num_cvars++;

	return var;
}

static cvar_t *
stub_cvar_set(const char *name, const char *value)
{
	/* the addons force deathmatch and similar in Init() */
	return stub_cvar(name, value, 0);
}

static void
stub_AddCommandString(const char *text)
{
	(void)text;
}

static int
stub_index(const char *name)
{
	(void)name;
	return 1;
}

static void
stub_configstring(int num, const char *string)
{
	(void)num;
	(void)string;
}

static void *
stub_TagMalloc(int size, int tag)
{
	(void)tag;
	return calloc(1, size);
}

static void
stub_TagFree(void *block)
{
	(void)block;
}

static void
stub_FreeTags(int tag)
{
	/* the test leaks, it is short-lived */
	(void)tag;
}

int
main(int argc, char **argv)
{
	typedef game_export_t *(*getgameapi_t)(game_import_t *);

	const char *path = argc > 1 ? argv[1] : "/baseq2/game.wasm";
	static game_import_t gi;
	game_export_t *ge;
	getgameapi_t GetGameAPI;
	void *handle;

	handle = dlopen(path, RTLD_NOW);

	if (!handle)
	{
		printf("gameload: FAIL: dlopen %s: %s\n", path, dlerror());
		return 1;
	}

	GetGameAPI = (getgameapi_t)dlsym(handle, "GetGameAPI");

	if (!GetGameAPI)
	{
		printf("gameload: FAIL: no GetGameAPI in %s\n", path);
		return 1;
	}

	check(dlsym(handle, "InitGame") == NULL, "game internals (InitGame) are not exported");
	check(dlsym(handle, "Com_Printf") == NULL, "game internals (Com_Printf) are not exported");

	gi.dprintf = stub_dprintf;
	gi.error = stub_error;
	gi.cvar = stub_cvar;
	gi.cvar_set = stub_cvar_set;
	gi.cvar_forceset = stub_cvar_set;
	gi.AddCommandString = stub_AddCommandString;
	gi.modelindex = stub_index;
	gi.soundindex = stub_index;
	gi.imageindex = stub_index;
	gi.configstring = stub_configstring;
	gi.TagMalloc = stub_TagMalloc;
	gi.TagFree = stub_TagFree;
	gi.FreeTags = stub_FreeTags;

	ge = GetGameAPI(&gi);

	if (!ge)
	{
		printf("gameload: FAIL: GetGameAPI returned NULL\n");
		return 1;
	}

	printf("gameload: apiversion %d, edict_size %d\n", ge->apiversion, ge->edict_size);
	check(ge->apiversion == GAME_API_VERSION, "apiversion");

	ge->Init();

	printf("gameload: num_edicts %d, max_edicts %d, %d cvars\n",
			ge->num_edicts, ge->max_edicts, num_cvars);
	check(ge->max_edicts == 1024, "max_edicts from the maxentities cvar");
	check(ge->num_edicts == 5, "num_edicts is maxclients (4) + 1");
	check(maxclients == NULL && dedicated == NULL && com_token[0] == '\0',
			"the game's colliding globals are private");

	if (setjmp(abortframe) == 0)
	{
		ge->ReadGame("/nonexistent/game.ssv");

		/* A multiplayer-only game (ctf) skips ReadGame: break the entity
		   string instead, which makes the game call gi.error() too. */
		static char brokenents[] = "{ \"classname\" \"worldspawn\"";
		ge->SpawnEntities("test", brokenents, "");
		check(false, "gi.error() did not return to the engine");
	}
	else
	{
		check(strstr(last_error, "Couldn't open") != NULL ||
				strstr(last_error, "ED_ParseEntity") != NULL ||
				strstr(last_error, "ED_ParseEdict") != NULL,
				"gi.error() longjmp()ed back from the game");
	}

	/* the module still works after the longjmp */
	ge->Shutdown();
	check(true, "ge->Shutdown() after the longjmp");

	if (failures)
	{
		printf("gameload: FAIL (%d checks failed)\n", failures);
		return 1;
	}

	printf("gameload: PASS\n");
	return 0;
}
