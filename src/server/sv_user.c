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
 * Server side user (player entity) moving.
 *
 * =======================================================================
 */

#include "header/server.h"

#define MAX_STRINGCMDS 8

#define CMD_MARGIN 40 /* space in message reserved for command */
#define SAFE_MARGIN 24 /* space reserved for more data added elsewhere */

/* What is sent to the client asking (serverdata, configstrings,
   baselines, downloads) is put together in a reply buffer of
   netchan.message's size (SV_REPLY_SIZE), then sent whole by
   SV_SendReply: behind anything queued for the client (sv_send.c), and
   never overflowing what is already in its netchan.message.

   With share, a chunk of configstrings or baselines is sized as stock
   Quake II sizes it in netchan.message: the few bytes already waiting
   there (nothing queued behind them) count as filled, so that the
   chunk goes with them in the same packet. More than a quarter packet
   waiting is not counted (the chunk would come out too small): the
   whole chunk then goes in the next reliable packet. Returns the bytes
   counted, for SV_SendReply. */
static int
SV_BeginReply(sizebuf_t *msg, byte *buf, qboolean share)
{
	int fill = 0;

	SZ_Init(msg, buf, SV_REPLY_SIZE);
	msg->allowoverflow = true;

	if (share && !sv_client->backlog_len &&
		(sv_client->netchan.message.cursize <= MAX_MSGLEN / 4))
	{
		fill = sv_client->netchan.message.cursize;
	}

	msg->cursize = fill;
	return fill;
}

static void
SV_SendReply(const sizebuf_t *msg, int fill)
{
	sizebuf_t reply = *msg;

	if (!msg->overflowed)
	{
		reply.data += fill;
		reply.cursize -= fill;
		reply.maxsize -= fill;
	}

	SV_ClientReliableWrite(sv_client, &reply);
}

edict_t *sv_player;

static void
SV_BeginDemoserver(void)
{
	char name[MAX_OSPATH];

	Com_sprintf(name, sizeof(name), "demos/%s", sv.name);
	sv.demofile_left = FS_FOpenFile(name, &sv.demofile, false);

	if (!sv.demofile)
	{
		Com_Error(ERR_DROP, "Couldn't open %s\n", name);
	}
}

/*
 * Sends the first message from the server to a connected client.
 * This will be sent on the initial connection and upon each server load.
 */
static void
SV_New_f(void)
{
	static char *gamedir;
	int playernum;
	byte buf[SV_REPLY_SIZE];
	sizebuf_t msg;

	Com_DPrintf("New() from %s\n", sv_client->name);

	if (sv_client->state != cs_connected)
	{
		Com_Printf("New not valid -- already spawned\n");
		return;
	}

	/* demo servers just dump the file message */
	if (sv.state == ss_demo)
	{
		SV_BeginDemoserver();
		return;
	}

	/* serverdata needs to go over for all types of servers
	   to make sure the protocol is right, and to set the gamedir */
	gamedir = (char *)Cvar_VariableString("gamedir");

	/* send the serverdata */
	SV_BeginReply(&msg, buf, false);
	MSG_WriteByte(&msg, svc_serverdata);
	MSG_WriteLong(&msg, PROTOCOL_VERSION);
	MSG_WriteLong(&msg, svs.spawncount);
	MSG_WriteByte(&msg, sv.attractloop);
	MSG_WriteString(&msg, gamedir);

	if ((sv.state == ss_cinematic) || (sv.state == ss_pic))
	{
		playernum = -1;
	}
	else
	{
		playernum = sv_client - svs.clients;
	}

	MSG_WriteShort(&msg, playernum);

	/* send full levelname */
	MSG_WriteString(&msg, sv.configstrings[CS_NAME]);

	/* game server */
	if (sv.state == ss_game)
	{
		/* set up the entity for the client */
		CLNUM_EDICT(playernum)->s.number = playernum + 1;
		memset(&sv_client->lastcmd, 0, sizeof(sv_client->lastcmd));

		/* begin fetching configstrings */
		MSG_WriteByte(&msg, svc_stufftext);
		MSG_WriteString(&msg,
				va("cmd configstrings %i 0\n", svs.spawncount));
	}

	SV_SendReply(&msg, 0);
}

static qboolean
_EnoughSpaceInBuffer(const sizebuf_t *msg, size_t datalen, int is_opt)
{
	/* original check logic */
	if (!is_opt && (msg->cursize >= (MAX_MSGLEN / 2)))
	{
		return false;
	}

	if ((msg->cursize + datalen) >
		(MAX_MSGLEN - (CMD_MARGIN + SAFE_MARGIN)))
	{
		return false;
	}

	return true;
}

static void
PrintOverflowConfigstrings(void)
{
	int i, n;

	n = StringList_Len(&sv.configstrings_overflow);

	if (!n)
	{
		return;
	}

	Com_Printf("Failed to load %i resources: configstrings overflowed\n", n);

	for (i = 0; i < n; i++)
	{
		Com_Printf("  %s\n", StringList_Elem(&sv.configstrings_overflow, i));
	}
}

/* Wrote this function because the optimizer was replacing
   strlen(cs) / sizeof(sv.configstrings[i]) with 0
   which is not the correct result for the statusbar string
 */
static int
_NumIndexSkips(int start, int end)
{
	int i;

	for (i = start;
		i < (end - 1) && sv.configstrings[i][sizeof(sv.configstrings[i]) - 1] != '\0';
		i++);

	return i - start;
}

static void
SV_AddBaselines(sizebuf_t *msg, int start, qboolean allow_zero)
{
	int i, is_opt;

	if (start < 0)
	{
		start = 0;
	}

	is_opt = SV_Optimizations() & OPTIMIZE_MSGUTIL;

	for (i = start; i < sv.numbaselines; i++)
	{
		const entity_state_t *base = &sv.baselines[i];

		if (base->modelindex || base->sound || base->effects)
		{
			if (!_EnoughSpaceInBuffer(msg,
				MSG_DeltaEntity_Size(NULL, base, true, true), is_opt))
			{
				break;
			}

			MSG_WriteByte(msg, svc_spawnbaseline);
			MSG_WriteDeltaEntity(NULL, base, msg, true, true);
		}
	}

	if (!allow_zero &&
		(i == start) && (i < sv.numbaselines))
	{
		Com_Printf("%s: skipping index %i: too big to send\n",
			__func__, i);
		i++;
	}

	/* send next command */
	if (i >= sv.numbaselines)
	{
		MSG_WriteByte(msg, svc_stufftext);
		MSG_WriteString(msg,
				va("precache %i\n", svs.spawncount));
	}
	else
	{
		MSG_WriteByte(msg, svc_stufftext);
		MSG_WriteString(msg,
				va("cmd baselines %i %i\n", svs.spawncount, i));
	}
}

static void
SV_Configstrings_f(void)
{
	const char *cs;
	byte buf[SV_REPLY_SIZE];
	sizebuf_t reply, *msg = &reply;
	int i, start, fill;
	int opt;

	start = (Cmd_Argc() > 2) ? (int)strtol(Cmd_Argv(2), (char **)NULL, 10) : 0;

	Com_DPrintf("Configstrings(%i) from %s\n", start, sv_client->name);

	if (sv_client->state != cs_connected)
	{
		Com_Printf("configstrings not valid -- already spawned\n");
		return;
	}

	/* handle the case of a level changing while a client was connecting */
	if ((Cmd_Argc() <= 1) ||
		((int)strtol(Cmd_Argv(1), (char **)NULL, 10) != svs.spawncount))
	{
		Com_Printf("SV_Configstrings_f from different level\n");
		SV_New_f();
		return;
	}

	if (start < 0)
	{
		start = 0;
	}

	fill = SV_BeginReply(msg, buf, true);
	opt = SV_Optimizations();
	i = start;

	while (i < MAX_CONFIGSTRINGS)
	{
		cs = sv.configstrings[i];

		if (*cs != '\0')
		{
			if (!_EnoughSpaceInBuffer(msg, MSG_ConfigString_Size(cs), opt & OPTIMIZE_MSGUTIL))
			{
				break;
			}

			MSG_WriteByte(msg, svc_configstring);
			MSG_WriteConfigString(msg, i, cs);
		}

		/* statusbar code is sent as one big string */
		if ((opt & OPTIMIZE_HUDSEND) &&
			(i >= CS_STATUSBAR) && (i < CS_STATUSBAR_END))
		{
			i += 1 + _NumIndexSkips(i, CS_STATUSBAR_END);
		}
		else
		{
			i++;
		}
	}

	if ((i == start) && (i < MAX_CONFIGSTRINGS))
	{
		Com_Printf("%s: skipping index %i: too big to send\n",
			__func__, i);

		/* statusbar code is sent as one big string */
		if ((opt & OPTIMIZE_HUDSEND) &&
			(i >= CS_STATUSBAR) && (i < CS_STATUSBAR_END))
		{
			i += 1 + _NumIndexSkips(i, CS_STATUSBAR_END);
		}
		else
		{
			i++;
		}
	}

	/* send next command */
	if (i >= MAX_CONFIGSTRINGS)
	{
		PrintOverflowConfigstrings();

		if (opt & OPTIMIZE_CSBASE)
		{
			/* try use remainder of packet for baselines */
			SV_AddBaselines(msg, 0, true);
		}
		else
		{
			MSG_WriteByte(msg, svc_stufftext);
			MSG_WriteString(msg, va("cmd baselines %i 0\n", svs.spawncount));
		}
	}
	else
	{
		MSG_WriteByte(msg, svc_stufftext);
		MSG_WriteString(msg, 
			va("cmd configstrings %i %i\n", svs.spawncount, i));
	}

	SV_SendReply(msg, fill);
}

static void
SV_Baselines_f(void)
{
	int start = (Cmd_Argc() > 2) ? (int)strtol(Cmd_Argv(2), (char **)NULL, 10) : 0;
	byte buf[SV_REPLY_SIZE];
	sizebuf_t msg;
	int fill;

	Com_DPrintf("Baselines(%i) from %s\n", start, sv_client->name);

	if (sv_client->state != cs_connected)
	{
		Com_Printf("baselines not valid -- already spawned\n");
		return;
	}

	/* handle the case of a level changing while a client was connecting */
	if ((Cmd_Argc() <= 1) ||
		((int)strtol(Cmd_Argv(1), (char **)NULL, 10) != svs.spawncount))
	{
		Com_Printf("SV_Baselines_f from different level\n");
		SV_New_f();
		return;
	}

	fill = SV_BeginReply(&msg, buf, true);
	SV_AddBaselines(&msg, start, false);
	SV_SendReply(&msg, fill);
}

static void
SV_Begin_f(void)
{
	Com_DPrintf("Begin() from %s\n", sv_client->name);

	/* handle the case of a level changing while a client was connecting */
	if ((int)strtol(Cmd_Argv(1), (char **)NULL, 10) != svs.spawncount)
	{
		Com_Printf("SV_Begin_f from different level\n");
		SV_New_f();
		return;
	}

	sv_client->state = cs_spawned;

	/* call the game begin function */
	ge->ClientBegin(sv_player);

	Cbuf_InsertFromDefer();
}

static void
SV_NextDownload_f(void)
{
	int r;
	int percent;
	int size;
	byte buf[SV_REPLY_SIZE];
	sizebuf_t msg;

	if (!sv_client->download)
	{
		return;
	}

	r = sv_client->downloadsize - sv_client->downloadcount;

	if (r > 1024)
	{
		r = 1024;
	}

	SV_BeginReply(&msg, buf, false);
	MSG_WriteByte(&msg, svc_download);
	MSG_WriteShort(&msg, r);

	sv_client->downloadcount += r;
	size = sv_client->downloadsize;

	if (!size)
	{
		size = 1;
	}

	percent = sv_client->downloadcount * 100 / size;
	MSG_WriteByte(&msg, percent);
	SZ_Write(&msg,
			sv_client->download + sv_client->downloadcount - r, r);
	SV_SendReply(&msg, 0);

	if (sv_client->downloadcount != sv_client->downloadsize)
	{
		return;
	}

	FS_FreeFile(sv_client->download);
	sv_client->download = NULL;
}

/* svc_download -1: the client has no file to wait for */
static void
SV_RefuseDownload(void)
{
	byte buf[SV_REPLY_SIZE];
	sizebuf_t msg;

	SV_BeginReply(&msg, buf, false);
	MSG_WriteByte(&msg, svc_download);
	MSG_WriteShort(&msg, -1);
	MSG_WriteByte(&msg, 0);
	SV_SendReply(&msg, 0);
}

/* A file name with the extension of a program library anywhere among the
   dot-separated parts of its last part: .wasm, .so, .dll or .dylib, in
   any case (game.so, libx.so.1, game.dll.bak, GAME.WASM, .so). */
static qboolean
SV_IsProgramCode(const char *name)
{
	static const char *ext[] = {"wasm", "so", "dll", "dylib"};
	const char *base = strrchr(name, '/');
	const char *p, *end;
	size_t i;

	base = base ? base + 1 : name;

	for (p = strchr(base, '.'); p; p = strchr(p + 1, '.'))
	{
		end = strchr(p + 1, '.');

		for (i = 0; i < sizeof(ext) / sizeof(ext[0]); i++)
		{
			size_t e = strlen(ext[i]);

			if ((end ? (size_t)(end - p - 1) : strlen(p + 1)) == e &&
				!Q_strncasecmp(p + 1, ext[i], e))
			{
				return true;
			}
		}
	}

	return false;
}

/* A name some host's file system reads as another file: a part ending in
   a dot or a space (Windows drops them: "game.dll." is game.dll), an
   empty part (a trailing or double slash), a '~' (Windows' short names:
   GAME~1.WAS), a ':' (NTFS streams, refused before too) or a control
   character. The extension rules can't see through those. */
static qboolean
SV_IsAmbiguousName(const char *name)
{
	const char *p;

	for (p = name; *p; p++)
	{
		if ((*p == '~') || (*p == ':') || ((unsigned char)*p < 32) || (*p == 127))
		{
			return true;
		}

		if (((*p == '.') || (*p == ' ')) && ((p[1] == '/') || (p[1] == '\0')))
		{
			return true;
		}

		if ((*p == '/') && ((p[1] == '/') || (p[1] == '\0')))
		{
			return true;
		}
	}

	return false;
}

/* Is the client the server is talking to a relay player? In the browser
   always: a page has no plain UDP. */
static qboolean
SV_ClientIsRelayPlayer(void)
{
#ifdef __EMSCRIPTEN__
	return true;
#else
	return sv_client->netchan.remote_address.type == NA_VNET;
#endif
}

static void
SV_BeginDownload_f(void)
{
	char *name;
	extern cvar_t *allow_download;
	extern cvar_t *allow_download_players;
	extern cvar_t *allow_download_models;
	extern cvar_t *allow_download_sounds;
	extern cvar_t *allow_download_maps;
	extern qboolean file_from_protected_pak;
	extern qboolean file_from_pak;
	int offset = 0;

	name = Cmd_Argv(1);

	if (Cmd_Argc() > 2)
	{
		offset = (int)strtol(Cmd_Argv(2), (char **)NULL, 10); /* downloaded offset */
	}

	/* hacked by zoid to allow more conrol over download
	   first off, no .. or global allow check. The folder names are
	   compared ignoring case: pak lookups (and a Windows host's file
	   system) ignore it, so "MAPS/x.bsp" must not get past them. */
	if (strstr(name, "..") || strstr(name, "\\") || strstr(name, ":") || !allow_download->value
		/* leading dot is no good */
		|| (*name == '.')
		/* leading slash bad as well, must be in subdir */
		|| (*name == '/')
		/* next up, skin check */
		|| ((Q_strncasecmp(name, "players/", 8) == 0) && !allow_download_players->value)
		/* now models */
		|| ((Q_strncasecmp(name, "models/", 7) == 0) && !allow_download_models->value)
		/* now sounds */
		|| ((Q_strncasecmp(name, "sound/", 6) == 0) && !allow_download_sounds->value)
		/* now maps (note special case for maps, must not be in pak) */
		|| ((Q_strncasecmp(name, "maps/", 5) == 0) && !allow_download_maps->value)
		/* MUST be in a subdirectory */
		|| !strstr(name, "/"))
	{
		SV_RefuseDownload();
		return;
	}

	/* Relay players (a browser host has no other kind) never get video/ or
	   music/: those are id's cinematics and tracks, the game never asks for
	   them, and they are not in a pak so the pak rule below can't see them. */
	if (SV_ClientIsRelayPlayer() &&
		(Q_strncasecmp(name, "video/", 6) == 0 || Q_strncasecmp(name, "music/", 6) == 0))
	{
		Com_Printf("Not sending %s to %s: video and music files are never sent to relay players.\n",
				name, sv_client->name);
		SV_RefuseDownload();
		return;
	}

	/* A name another host's file system could read as a program file
	   (SV_IsAmbiguousName) is not sent to a relay player either. */
	if (SV_ClientIsRelayPlayer() && SV_IsAmbiguousName(name))
	{
		Com_Printf("Not sending %s to %s: a name that ends in a dot, a space or a slash, or has a '~', "
				"is never sent to relay players.\n", name, sv_client->name);
		SV_RefuseDownload();
		return;
	}

	/* Program code never goes to a relay player (in the browser to no
	   player at all): game modules and other libraries (.wasm, .so,
	   .dll, .dylib among the extensions of the name's last part, in any
	   case and any folder, loose or in a pak). In Quake II only the server
	   runs the game module; a player joining a mod gets its maps, models
	   and sounds, never its code. */
	if (SV_ClientIsRelayPlayer() && SV_IsProgramCode(name))
	{
		Com_Printf("Not sending %s to %s: program code (game modules, libraries) is never sent to relay players.\n",
				name, sv_client->name);
		SV_RefuseDownload();
		return;
	}

	if (sv_client->download)
	{
		FS_FreeFile(sv_client->download);
	}

	sv_client->downloadsize = FS_LoadFile(name, (void **)&sv_client->download);
	sv_client->downloadcount = offset;

	if (offset > sv_client->downloadsize)
	{
		sv_client->downloadcount = sv_client->downloadsize;
	}

	/* Files from id Software's paks never go to a player in a relay room
	   (a browser host has no other kind of player): the demo's and the
	   retail data are id's. Which paks those are, FS_LastFileFromIdPak()
	   says: a known SHA-256 or MD5, or an id name in an id game directory.
	   Files from anyone else's pak (a custom map pack) are sent, and in a
	   native game so are loose files, as are all files to plain UDP
	   players, as always; what a host shares is the host's responsibility
	   (doc/browser-port/playing-online.md). In the browser the loose files
	   in baseq2, ctf, xatrix and rogue are the page's copy of id's data and
	   are not sent; those of a mod the player added (another game
	   directory of the data directory, web/data.js) are, like a native
	   host's (program code, video and music were refused above). */
	if (sv_client->download && SV_ClientIsRelayPlayer())
	{
		const char *pakname = NULL, *why = NULL;

		if (file_from_pak)
		{
			if (FS_LastFileFromIdPak(&pakname, &why))
			{
				Com_Printf("Not sending %s to %s: it is in %s, an id Software pak (%s), and those are never sent to relay players.\n",
						name, sv_client->name, pakname, why);
				FS_FreeFile(sv_client->download);
				sv_client->download = NULL;
			}
		}
#ifdef __EMSCRIPTEN__
		else if (!FS_LastFileFromModDir(NULL))
		{
			/* In the browser the loose files of the official game
			   directories were put there by the page from the player's
			   own data (the demo, a retail install, the 3.20 files): id's,
			   so never sent. So is anything else that is not a mod's
			   (the page's home directory: downloads, saves). */
			Com_Printf("Not sending %s to %s: this page's loose game files come from id's data and are never sent to relay players.\n",
					name, sv_client->name);
			FS_FreeFile(sv_client->download);
			sv_client->download = NULL;
		}
#endif
	}

	if (!sv_client->download || ((Q_strncasecmp(name, "maps/", 5) == 0) && file_from_protected_pak))
	{
		Com_DPrintf("Couldn't download %s to %s\n", name, sv_client->name);

		if (sv_client->download)
		{
			FS_FreeFile(sv_client->download);
			sv_client->download = NULL;
		}

		SV_RefuseDownload();
		return;
	}

	SV_NextDownload_f();
	Com_DPrintf("Downloading %s to %s\n", name, sv_client->name);
}

/*
 * The client is going to disconnect, so remove the connection immediately
 */
static void
SV_Disconnect_f(void)
{
	SV_DropClient(sv_client);
}

/*
 * Dumps the serverinfo info string
 */
static void
SV_ShowServerinfo_f(void)
{
	Info_Print(Cvar_Serverinfo());
}

void
SV_Nextserver(void)
{
	const char *v;

	if ((sv.state == ss_game) ||
		((sv.state == ss_pic) &&
		 !Cvar_VariableValue("coop")))
	{
		return; /* can't nextserver while playing a normal game */
	}

	svs.spawncount++; /* make sure another doesn't sneak in */
	v = Cvar_VariableString("nextserver");

	if (!v[0])
	{
		Cbuf_AddText("killserver\n");
	}
	else
	{
		Cbuf_AddText((char *)v);
		Cbuf_AddText("\n");
	}

	Cvar_Set("nextserver", "");
}

/*
 * A cinematic has completed or been aborted by a client, so move
 * to the next server,
 */
static void
SV_Nextserver_f(void)
{
	if ((int)strtol(Cmd_Argv(1), (char **)NULL, 10) != svs.spawncount)
	{
		Com_DPrintf("Nextserver() from wrong level, from %s\n", sv_client->name);
		return; /* leftover from last server */
	}

	Com_DPrintf("Nextserver() from %s\n", sv_client->name);

	SV_Nextserver();
}

typedef struct
{
	char *name;
	void (*func)(void);
} ucmd_t;

ucmd_t ucmds[] = {
	/* auto issued */
	{"new", SV_New_f},
	{"configstrings", SV_Configstrings_f},
	{"baselines", SV_Baselines_f},
	{"begin", SV_Begin_f},
	{"nextserver", SV_Nextserver_f},
	{"disconnect", SV_Disconnect_f},

	/* issued by hand at client consoles */
	{"info", SV_ShowServerinfo_f},

	{"download", SV_BeginDownload_f},
	{"nextdl", SV_NextDownload_f},

	{NULL, NULL}
};

void
SV_ExecuteUserCommand(char *s)
{
	ucmd_t *u;

	/* Security Fix... This is being set to false so that client's can't
	   macro expand variables on the server.  It seems unlikely that a
	   client ever ought to need to be able to do this... */
	Cmd_TokenizeString(s, false);
	sv_player = CL_EDICT(sv_client);

	for (u = ucmds; u->name; u++)
	{
		if (!strcmp(Cmd_Argv(0), u->name))
		{
			u->func();
			break;
		}
	}

	if (!u->name && (sv.state == ss_game))
	{
		ge->ClientCommand(sv_player);
	}
}

static void
SV_ClientThink(client_t *cl, usercmd_t *cmd)
{
	cl->commandMsec -= cmd->msec;

	if ((cl->commandMsec < 0) && sv_enforcetime->value)
	{
		Com_DPrintf("commandMsec underflow from %s\n", cl->name);
		return;
	}

	ge->ClientThink(CL_EDICT(cl), cmd);
}

/*
 * The current net_message is parsed for the given client
 */
void
SV_ExecuteClientMessage(client_t *cl)
{
	int c;
	char *s;

	usercmd_t nullcmd;
	usercmd_t oldest, oldcmd, newcmd;
	int net_drop;
	int stringCmdCount;
	int checksum, calculatedChecksum;
	int checksumIndex;
	qboolean move_issued;
	int lastframe;

	sv_client = cl;
	sv_player = CL_EDICT(sv_client);

	/* only allow one move command */
	move_issued = false;
	stringCmdCount = 0;

	while (1)
	{
		if (net_message.readcount > net_message.cursize)
		{
			Com_Printf("SV_ReadClientMessage: badread\n");
			SV_DropClient(cl);
			return;
		}

		c = MSG_ReadByte(&net_message);

		if (c == -1)
		{
			break;
		}

		switch (c)
		{
			default:
				Com_Printf("SV_ReadClientMessage: unknown command char\n");
				SV_DropClient(cl);
				return;

			case clc_nop:
				break;

			case clc_userinfo:
				Q_strlcpy(cl->userinfo, MSG_ReadString(&net_message), sizeof(cl->userinfo));
				SV_UserinfoChanged(cl);
				break;

			case clc_move:

				if (move_issued)
				{
					return; /* someone is trying to cheat... */
				}

				move_issued = true;
				checksumIndex = net_message.readcount;
				checksum = MSG_ReadByte(&net_message);
				lastframe = MSG_ReadLong(&net_message);

				if (lastframe != cl->lastframe)
				{
					cl->lastframe = lastframe;

					if (cl->lastframe > 0)
					{
						cl->frame_latency[cl->lastframe & (LATENCY_COUNTS - 1)] =
							svs.realtime - cl->frames[cl->lastframe & UPDATE_MASK].senttime;
					}
				}

				memset(&nullcmd, 0, sizeof(nullcmd));
				MSG_ReadDeltaUsercmd(&net_message, &nullcmd, &oldest);
				MSG_ReadDeltaUsercmd(&net_message, &oldest, &oldcmd);
				MSG_ReadDeltaUsercmd(&net_message, &oldcmd, &newcmd);

				if (cl->state != cs_spawned)
				{
					cl->lastframe = -1;
					break;
				}

				/* if the checksum fails, ignore the rest of the packet */
				calculatedChecksum = COM_BlockSequenceCRCByte(
					net_message.data + checksumIndex + 1,
					net_message.readcount - checksumIndex - 1,
					cl->netchan.incoming_sequence);

				if (calculatedChecksum != checksum)
				{
					Com_DPrintf("Failed command checksum for %s (%d != %d)/%d\n",
							cl->name, calculatedChecksum, checksum,
							cl->netchan.incoming_sequence);
					return;
				}

				if (!sv_paused->value)
				{
					net_drop = cl->netchan.dropped;

					if (net_drop < 20)
					{
						while (net_drop > 2)
						{
							SV_ClientThink(cl, &cl->lastcmd);

							net_drop--;
						}

						if (net_drop > 1)
						{
							SV_ClientThink(cl, &oldest);
						}

						if (net_drop > 0)
						{
							SV_ClientThink(cl, &oldcmd);
						}
					}

					SV_ClientThink(cl, &newcmd);
				}

				cl->lastcmd = newcmd;
				break;

			case clc_stringcmd:
				s = MSG_ReadString(&net_message);

				/* malicious users may try using too many string commands */
				if (++stringCmdCount < MAX_STRINGCMDS)
				{
					SV_ExecuteUserCommand(s);
				}

				if (cl->state == cs_zombie)
				{
					return; /* disconnect command */
				}

				break;
		}
	}
}

