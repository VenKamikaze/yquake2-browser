/*
 * SPDX-License-Identifier: GPL-2.0-or-later
 *
 * q2probe: a tiny Quake II protocol client for the relay tests. It talks
 * to a server through the engine's own vnet net driver
 * (src/backends/generic/net_vnet.c, with net_frag.c and vnet), linked
 * here with stand-ins for the few engine functions the driver uses, or
 * over plain UDP to check that the old path still answers.
 *
 *   q2probe [options] room:CODE    through the relay (--relay HOST:PORT)
 *   q2probe [options] udp:HOST:PORT
 *
 * What it does, in order (each step resends every second until answered):
 *
 *   getchallenge             always; prints "probe: challenge N"
 *   --connect                connect with that challenge; prints
 *                            "probe: client_connect" (at the end the probe
 *                            sends "disconnect" over the new netchan)
 *   --long N                 an rcon "echo" OOB packet of N bytes (more than
 *                            1099 is sent as two fragments); prints the line
 *                            the server logs for it ("probe: long sent: ...")
 *                            and checks the echo comes back
 *   --rcon "CMD"             rcon CMD (--password, default x); prints every
 *                            reply as "probe: print <bytes> ..." and the
 *                            text to stdout after "probe: rcon output:"; the
 *                            reply ends after --quiet ms without a packet
 *   --check-cvarlist         the rcon output is cvarlist's: every complete
 *                            line in a reply packet must be a cvarlist line;
 *                            with --strict also all lines in order and as
 *                            many as its "N cvars" says (no packet lost)
 *   --drop-connect N         ignore the first N client_connect answers, as
 *                            if they were lost (the probe sends connect
 *                            again, from the same address and qport)
 *   --download FILE          (with --connect) ask for FILE over the netchan
 *                            ("download FILE", as a client lacking it does);
 *                            prints "probe: download FILE: refused" or
 *                            "probe: download FILE: sent, N bytes in the
 *                            first chunk (P%)"
 *   --qport N                the netchan's qport (default: from the pid), as
 *                            a client restarted in the same page keeps it
 *   --rejoin                 (with --connect) after the disconnect, at once
 *                            challenge, connect and --download again from
 *                            the same address and qport with a new netchan
 *                            ("probe: client_connect again")
 *   --name NAME, --skin SKIN the player's name and skin (q2probe, male/grunt)
 *   --load                   (with --connect) load the level as a client
 *                            does: "new", then each command the server
 *                            stuffs ("cmd configstrings ...", "cmd
 *                            baselines ...", "precache N" answered with
 *                            "begin N"), acknowledging its reliable
 *                            messages as a netchan does, until the first
 *                            svc_frame: prints "probe: load: in the game
 *                            (N configstrings, M baselines)", or "probe:
 *                            load: FAIL ..." on svc_disconnect,
 *                            svc_reconnect or no frame in --timeout s
 *   --stall                  (with --load) a client slow to answer: on the
 *                            first "cmd configstrings" acknowledge it, print
 *                            "probe: load: stalled", then read nothing and
 *                            send nothing until SIGUSR1 (over UDP it prints
 *                            "probe: load: a reliable packet waits" when the
 *                            server sends it reliable data meanwhile, and
 *                            drops the empty keepalives); then ask for the
 *                            configstrings without reading what came in
 *                            meanwhile (so without acknowledging it), print
 *                            "probe: load: asked, stalled", and wait for
 *                            another SIGUSR1 before going on
 *   --renames N              (with --connect) then change the userinfo N
 *                            times, 20 ms apart (skin, then name, as a
 *                            player trying skins in the menu does): each
 *                            change is a configstring the server sends
 *                            reliably to every client, loading ones too
 *   --hold MS                at the end stay MS ms (in the room, connected)
 *   --join-only              only join the room (and stay --hold ms)
 *   --fake-host "TEXT"       instead of all that: host a room (its code on
 *                            stdout, "Room code: X"), answer getchallenge,
 *                            and answer every connect with the print TEXT
 *                            (a refusal such as "Server is protocol version
 *                            35."), for --timeout s
 *
 * Exit status: 0 done; 1 a check failed; 2 bad arguments; 3 the room
 * failed (the driver's message is on stdout); 4 no answer in --timeout s.
 */

#include <errno.h>
#include <signal.h>
#include <stdarg.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <time.h>

#include <arpa/inet.h>
#include <netdb.h>
#include <sys/socket.h>
#include <unistd.h>

#include "../../src/common/header/common.h"
#include "../../src/backends/generic/header/net_vnet.h"

/* ------------------------------------------------------------------ */
/* Stand-ins for the engine functions the driver uses */

static cvar_t *cvars;

static int
Probe_Now(void)
{
	static struct timespec start;
	struct timespec ts;

	clock_gettime(CLOCK_MONOTONIC, &ts);

	if (!start.tv_sec && !start.tv_nsec)
	{
		start = ts;
	}

	return (int)((ts.tv_sec - start.tv_sec) * 1000 + (ts.tv_nsec - start.tv_nsec) / 1000000);
}

int curtime;

int
Sys_Milliseconds(void)
{
	curtime = Probe_Now();
	return curtime;
}

static cvar_t *
Probe_FindCvar(const char *name)
{
	cvar_t *v;

	for (v = cvars; v; v = v->next)
	{
		if (!strcmp(v->name, name))
		{
			return v;
		}
	}

	return NULL;
}

cvar_t *
Cvar_ForceSet(const char *name, const char *value)
{
	cvar_t *v = Probe_FindCvar(name);

	if (!v)
	{
		v = calloc(1, sizeof(*v));
		v->name = strdup(name);
		v->string = strdup("");
		v->next = cvars;
		cvars = v;
	}

	if (strcmp(v->string, value))
	{
		free(v->string);
		v->string = strdup(value);
		v->value = (float)atof(value);
		v->modified = true;
	}

	return v;
}

cvar_t *
Cvar_Get(const char *name, const char *value, int flags)
{
	cvar_t *v = Probe_FindCvar(name);

	if (!v)
	{
		v = Cvar_ForceSet(name, value);
		v->modified = true;
	}

	v->flags |= flags;

	return v;
}

float
Cvar_VariableValue(const char *name)
{
	cvar_t *v = Probe_FindCvar(name);

	return v ? v->value : 0;
}

void
Com_Printf(const char *fmt, ...)
{
	va_list ap;

	va_start(ap, fmt);
	vprintf(fmt, ap);
	va_end(ap);
	fflush(stdout);
}

static qboolean verbose;

void
Com_DPrintf(const char *fmt, ...)
{
	va_list ap;

	if (!verbose)
	{
		return;
	}

	va_start(ap, fmt);
	vprintf(fmt, ap);
	va_end(ap);
	fflush(stdout);
}

static qboolean fake_host;

int
Com_ServerState(void)
{
	/* a server only with --fake-host: the driver makes a host room */
	return fake_host ? 2 : 0;
}

void
Cmd_AddCommand(const char *name, xcommand_t function)
{
}

/* ------------------------------------------------------------------ */

static const char *target;
static qboolean use_udp;
static int udp_socket = -1;
static struct sockaddr_storage udp_to;
static socklen_t udp_tolen;
static netadr_t room_to;
static int timeout_ms = 20000;
static int quiet_ms = 1500;
static int failures;
static int drop_connect;

static void
Probe_Sleep(int ms)
{
	struct timespec ts = {ms / 1000, (ms % 1000) * 1000000L};

	nanosleep(&ts, NULL);
}

/* a connectionless packet: it starts with the 32-bit -1 */
static qboolean
Probe_IsOOB(const byte *buf)
{
	int marker;

	memcpy(&marker, buf, sizeof(marker));
	return marker == -1;
}

static void
Probe_Send(const void *data, int len)
{
	if (use_udp)
	{
		sendto(udp_socket, data, len, 0, (struct sockaddr *)&udp_to, udp_tolen);
	}
	else
	{
		NETV_SendPacket(NS_CLIENT, len, data, room_to);
	}
}

static void
Probe_SendOOB(const char *text, int len)
{
	static byte buf[MAX_MSGLEN + 4];

	if (len + 4 > (int)sizeof(buf))
	{
		printf("probe: OOB packet of %d bytes is too long\n", len + 4);
		exit(2);
	}

	memset(buf, 0xff, 4);
	memcpy(buf + 4, text, len);
	Probe_Send(buf, len + 4);
}

/* One packet, or 0 if none for now. Ends the program if the room failed. */
static int
Probe_Receive(byte *buf, int cap)
{
	if (use_udp)
	{
		int n = (int)recvfrom(udp_socket, buf, cap, MSG_DONTWAIT, NULL, NULL);

		return n > 0 ? n : 0;
	}
	else
	{
		static sizebuf_t msg;
		netadr_t from;

		NET_Frame();

		if (NET_RoomFailed(target))
		{
			printf("probe: failed: the room failed (see above)\n");
			exit(3);
		}

		msg.data = buf;
		msg.maxsize = cap;
		msg.cursize = 0;

		if (NETV_GetPacket(NS_CLIENT, &from, &msg))
		{
			return msg.cursize;
		}
	}

	return 0;
}

/* Sends text as an OOB packet every second until a reply starting with
   want arrives (copied to reply, NUL-terminated). */
static int
Probe_Ask(const char *text, int len, const char *want, char *reply, int replycap)
{
	byte buf[4096];
	int start = Sys_Milliseconds();
	int last = start - 1000;

	for (;;)
	{
		int n;

		if (Sys_Milliseconds() - last >= 1000)
		{
			Probe_SendOOB(text, len);
			last = Sys_Milliseconds();
		}

		while ((n = Probe_Receive(buf, sizeof(buf) - 1)) > 0)
		{
			buf[n] = 0;

			if ((n > 4) && (Probe_IsOOB(buf)) && !strncmp((char *)buf + 4, want, strlen(want)))
			{
				if (!strcmp(want, "client_connect") && (drop_connect > 0))
				{
					drop_connect--;
					printf("probe: ignored a client_connect (--drop-connect)\n");
					continue;
				}

				snprintf(reply, replycap, "%s", (char *)buf + 4);
				return n;
			}
		}

		if (Sys_Milliseconds() - start > timeout_ms)
		{
			printf("probe: no \"%s\" answer in %d s\n", want, timeout_ms / 1000);
			exit(4);
		}

		Probe_Sleep(1);
	}
}

static qboolean
Probe_CvarLine(const char *line, size_t len)
{
	size_t i;

	/* "*US- name \"value\"" */
	if (len < 9)
	{
		return false;
	}

	if (!strchr("* ", line[0]) || !strchr("U ", line[1]) ||
		!strchr("S ", line[2]) || !strchr("-L ", line[3]) || (line[4] != ' '))
	{
		return false;
	}

	for (i = 5; i < len && line[i] != ' '; i++)
	{
		if ((line[i] <= ' ') || (line[i] > '~'))
		{
			return false;
		}
	}

	if ((i == 5) || (i + 2 >= len) || (line[i + 1] != '"') || (line[len - 1] != '"'))
	{
		return false;
	}

	return true;
}

static qboolean
Probe_CountLine(const char *line, size_t len, int *count)
{
	char tmp[64];

	if ((len >= sizeof(tmp)) || (len < 7))
	{
		return false;
	}

	memcpy(tmp, line, len);
	tmp[len] = 0;

	return sscanf(tmp, "%d cvars", count) == 1 && strstr(tmp, " cvars") && !strstr(tmp, "\"");
}

/* --fake-host: a room whose "server" answers getchallenge and refuses
   every connect with text (another protocol version, say), as a real
   server's SVC_DirectConnect does. */
static int
Probe_FakeHost(const char *relay, const char *text)
{
	byte buf[MAX_MSGLEN];
	char reply[MAX_MSGLEN];
	int start = Sys_Milliseconds();
	static sizebuf_t msg;
	netadr_t from;

	if (!relay)
	{
		printf("q2probe: --fake-host needs --relay\n");
		return 2;
	}

	NETV_Init();
	Cvar_ForceSet("net_relay_udp", relay);
	Cvar_ForceSet("dedicated", "1");
	Cvar_ForceSet("maxclients", "8");
	NETV_Config(true);

	while (Sys_Milliseconds() - start < timeout_ms)
	{
		NET_Frame();

		msg.data = buf;
		msg.maxsize = sizeof(buf) - 1;
		msg.cursize = 0;

		while (NETV_GetPacket(NS_SERVER, &from, &msg))
		{
			int len = 0;

			buf[msg.cursize] = 0;

			if ((msg.cursize > 4) && (Probe_IsOOB(buf)))
			{
				const char *c = (const char *)buf + 4;

				if (!strncmp(c, "getchallenge", 12))
				{
					len = snprintf(reply + 4, sizeof(reply) - 4, "challenge 1234");
				}
				else if (!strncmp(c, "connect ", 8))
				{
					len = snprintf(reply + 4, sizeof(reply) - 4, "print\n%s\n", text);
					printf("probe: refused a connect: %s\n", text);
				}
			}

			if (len >= (int)sizeof(reply) - 4)
			{
				printf("q2probe: --fake-host: the text is too long\n");
				return 2;
			}

			if (len > 0)
			{
				memset(reply, 0xff, 4);
				NETV_SendPacket(NS_SERVER, len + 4, reply, from);
			}

			msg.cursize = 0;
		}

		Probe_Sleep(1);
	}

	return 0;
}

/* --download: "download FILE" over the netchan (sequence *seq on), until
   the server answers; 0, 2 a bad name, or 4 with no answer in time */
static int
Probe_Download(const char *download, int qport, int *seq)
{
	/* netchan: sequence, ack 0, qport, clc_stringcmd "download FILE",
	   a new sequence on every try (one already seen is dropped);
	   the answer: the server's packet starting with svc_download
	   ([short] chunk size, -1 refused; [byte] percent; the chunk) */
	byte pkt[MAX_QPATH + 32], buf[4096];
	int n, len, start = Sys_Milliseconds(), last = start - 1000;
	short size;
	qboolean done = false;

	if (strlen(download) > MAX_QPATH)
	{
		printf("q2probe: --download: the name is too long\n");
		return 2;
	}

	while (!done)
	{
		if (Sys_Milliseconds() - last >= 1000)
		{
			memset(pkt, 0, sizeof(pkt));
			pkt[0] = *seq & 0xff;
			pkt[1] = (*seq >> 8) & 0xff;
			(*seq)++;
			len = 8;
			pkt[len++] = qport & 0xff;
			pkt[len++] = (qport >> 8) & 0xff;
			pkt[len++] = clc_stringcmd;
			len += snprintf((char *)pkt + len, sizeof(pkt) - len, "download %s", download) + 1;
			Probe_Send(pkt, len);
			last = Sys_Milliseconds();
		}

		while (!done && ((n = Probe_Receive(buf, sizeof(buf))) > 0))
		{
			if ((Probe_IsOOB(buf)) || (n < 11) || (buf[8] != svc_download))
			{
				continue;
			}

			size = (short)(buf[9] | (buf[10] << 8));

			if (size < 0)
			{
				printf("probe: download %s: refused\n", download);
			}
			else
			{
				printf("probe: download %s: sent, %d bytes in the first chunk (%d%%)\n",
						download, (int)size, buf[11]);
			}

			done = true;
		}

		if (!done && (Sys_Milliseconds() - start > timeout_ms))
		{
			printf("probe: no answer to download %s in %d s\n", download, timeout_ms / 1000);
			return 4;
		}

		Probe_Sleep(1);
	}

	return 0;
}

/* ------------------------------------------------------------------ */
/* --load: a loading client on a minimal netchan (as netchan.c's
   Netchan_Transmit and Netchan_Process do it on the client's side) */

static int nc_out_seq = 1;          /* next outgoing sequence */
static int nc_in_seq;               /* last incoming sequence */
static int nc_in_rel;               /* incoming reliable sequence bit */
static volatile sig_atomic_t stall_signals;

static void
Probe_OnUsr1(int sig)
{
	(void)sig;
	stall_signals++;
}

/* one netchan packet with the stringcmd cmd (none if NULL) */
static void
Probe_NetchanSend(int qport, const char *cmd)
{
	byte pkt[MAX_MSGLEN];
	unsigned w1 = (unsigned)nc_out_seq++ & ~(1U << 31);
	unsigned w2 = ((unsigned)nc_in_seq & ~(1U << 31)) | ((unsigned)nc_in_rel << 31);
	int len = 0, i;

	for (i = 0; i < 4; i++)
	{
		pkt[len + i] = (w1 >> (8 * i)) & 0xff;
		pkt[len + 4 + i] = (w2 >> (8 * i)) & 0xff;
	}

	len = 8;
	pkt[len++] = qport & 0xff;
	pkt[len++] = (qport >> 8) & 0xff;

	if (cmd)
	{
		pkt[len++] = clc_stringcmd;
		len += snprintf((char *)pkt + len, sizeof(pkt) - len, "%s", cmd) + 1;
	}
	else
	{
		pkt[len++] = clc_nop;
	}

	Probe_Send(pkt, len);
}

typedef struct
{
	const byte *data;
	int len, pos;
	qboolean bad;
} probe_msg_t;

static int
PM_Byte(probe_msg_t *m)
{
	if (m->pos + 1 > m->len)
	{
		m->bad = true;
		return 0;
	}

	return m->data[m->pos++];
}

static int
PM_Short(probe_msg_t *m)
{
	int lo = PM_Byte(m);

	return (short)(lo | (PM_Byte(m) << 8));
}

static int
PM_Long(probe_msg_t *m)
{
	unsigned lo = (unsigned)PM_Short(m) & 0xffff;
	unsigned hi = (unsigned)PM_Short(m) & 0xffff;

	return (int)(lo | (hi << 16));
}

static const char *
PM_String(probe_msg_t *m)
{
	static char s[2048];
	int n = 0, c;

	while ((c = PM_Byte(m)) != 0 && !m->bad)
	{
		if (n < (int)sizeof(s) - 1)
		{
			s[n++] = (char)c;
		}
	}

	s[n] = 0;
	return s;
}

/* skips an svc_spawnbaseline's entity (MSG_WriteDeltaEntity's fields) */
static void
PM_SkipEntity(probe_msg_t *m)
{
	unsigned bits = PM_Byte(m);

	if (bits & U_MOREBITS1)
	{
		bits |= PM_Byte(m) << 8;
	}

	if (bits & U_MOREBITS2)
	{
		bits |= PM_Byte(m) << 16;
	}

	if (bits & U_MOREBITS3)
	{
		bits |= (unsigned)PM_Byte(m) << 24;
	}

	m->pos += (bits & U_NUMBER16) ? 2 : 1;
	m->pos += !!(bits & U_MODEL) + !!(bits & U_MODEL2) + !!(bits & U_MODEL3) + !!(bits & U_MODEL4);
	m->pos += (bits & U_FRAME8) ? 1 : 0;
	m->pos += (bits & U_FRAME16) ? 2 : 0;
	m->pos += ((bits & U_SKIN8) && (bits & U_SKIN16)) ? 4 : (bits & U_SKIN8) ? 1 : (bits & U_SKIN16) ? 2 : 0;
	m->pos += ((bits & U_EFFECTS8) && (bits & U_EFFECTS16)) ? 4 : (bits & U_EFFECTS8) ? 1 : (bits & U_EFFECTS16) ? 2 : 0;
	m->pos += ((bits & U_RENDERFX8) && (bits & U_RENDERFX16)) ? 4 : (bits & U_RENDERFX8) ? 1 : (bits & U_RENDERFX16) ? 2 : 0;
	m->pos += 2 * (!!(bits & U_ORIGIN1) + !!(bits & U_ORIGIN2) + !!(bits & U_ORIGIN3));
	m->pos += !!(bits & U_ANGLE1) + !!(bits & U_ANGLE2) + !!(bits & U_ANGLE3);
	m->pos += (bits & U_OLDORIGIN) ? 6 : 0;
	m->pos += !!(bits & U_SOUND) + !!(bits & U_EVENT);
	m->pos += (bits & U_SOLID) ? 2 : 0;

	if (m->pos > m->len)
	{
		m->bad = true;
	}
}

/* While stalled (plain UDP): says once when a reliable packet waits
   unread ("probe: load: a reliable packet waits"), without reading it;
   packets before it without reliable data (the server's keepalives to a
   loading client carry nothing) are taken off the socket unprocessed. */
static void
Probe_PeekReliable(void)
{
	static qboolean said;
	byte buf[16];
	int n;

	while (use_udp && !said &&
		((n = (int)recvfrom(udp_socket, buf, sizeof(buf), MSG_PEEK | MSG_DONTWAIT, NULL, NULL)) > 0))
	{
		if ((n >= 8) && !Probe_IsOOB(buf) && (buf[3] & 0x80))
		{
			printf("probe: load: a reliable packet waits\n");
			said = true;
			break;
		}

		recvfrom(udp_socket, buf, sizeof(buf), MSG_DONTWAIT, NULL, NULL);
	}
}

/* --stall: reads and sends nothing until the nth SIGUSR1 (false if none
   comes in --timeout s); the first stall says when a reliable packet
   waits */
static qboolean
Probe_StallWait(int nth)
{
	int start = Sys_Milliseconds();

	while (stall_signals < nth)
	{
		if (nth == 1)
		{
			Probe_PeekReliable();
		}

		if (Sys_Milliseconds() - start > timeout_ms)
		{
			printf("probe: load: FAIL no SIGUSR1 to end the stall in %d s\n", timeout_ms / 1000);
			return false;
		}

		Probe_Sleep(1);
	}

	return true;
}

/* --load (see the top): 0 in the game, 1 dropped, 4 no frame in time */
static int
Probe_Load(int qport, qboolean stall)
{
	byte buf[4096];
	char cmds[8][256];
	int ncmds = 0, n, i, configstrings = 0, baselines = 0, stalls = 0;
	int start = Sys_Milliseconds(), last_sent;
	qboolean in_game = false;

	signal(SIGUSR1, Probe_OnUsr1);
	Probe_NetchanSend(qport, "new");
	last_sent = Sys_Milliseconds();

	while (!in_game)
	{
		qboolean got = false;

		while (!in_game && ((n = Probe_Receive(buf, sizeof(buf))) > 0))
		{
			probe_msg_t m = {buf, n, 0, false};
			unsigned seq;

			if ((n < 8) || (Probe_IsOOB(buf)))
			{
				continue;
			}

			/* Netchan_Process: a stale or repeated packet is dropped */
			seq = (unsigned)PM_Long(&m);
			(void)PM_Long(&m);

			if ((int)(seq & ~(1U << 31)) <= nc_in_seq)
			{
				continue;
			}

			nc_in_seq = seq & ~(1U << 31);

			if (seq >> 31)
			{
				nc_in_rel ^= 1;
			}

			got = true;

			while (!in_game && (m.pos < m.len) && !m.bad)
			{
				int c = PM_Byte(&m);
				const char *s;

				switch (c)
				{
					case svc_nop:
						break;
					case svc_disconnect:
						printf("probe: load: FAIL the server dropped us (svc_disconnect)\n");
						return 1;
					case svc_reconnect:
						printf("probe: load: FAIL the server sent svc_reconnect\n");
						return 1;
					case svc_print:
						(void)PM_Byte(&m);
						printf("probe: load: print: %s", PM_String(&m));
						break;
					case svc_centerprint:
						(void)PM_String(&m);
						break;
					case svc_stufftext:
						s = PM_String(&m);

						if (!strncmp(s, "cmd ", 4) && (ncmds < 8))
						{
							snprintf(cmds[ncmds], sizeof(cmds[0]), "%s", s + 4);
							cmds[ncmds][strcspn(cmds[ncmds], "\n")] = 0;
							ncmds++;
						}
						else if (!strncmp(s, "precache ", 9) && (ncmds < 8))
						{
							snprintf(cmds[ncmds], sizeof(cmds[0]), "begin %d", atoi(s + 9));
							ncmds++;
						}

						break;
					case svc_serverdata:
						(void)PM_Long(&m);
						(void)PM_Long(&m);
						(void)PM_Byte(&m);
						(void)PM_String(&m);
						(void)PM_Short(&m);
						printf("probe: load: serverdata, level \"%s\"\n", PM_String(&m));
						break;
					case svc_configstring:
						(void)PM_Short(&m);
						(void)PM_String(&m);
						configstrings++;
						break;
					case svc_spawnbaseline:
						PM_SkipEntity(&m);
						baselines++;
						break;
					case svc_download:
						i = PM_Short(&m);
						(void)PM_Byte(&m);
						m.pos += (i > 0) ? i : 0;
						break;
					case svc_frame:
						in_game = true;
						break;
					default:
						/* nothing else comes before the first frame
						   (sounds, temp entities: only to players in the game) */
						printf("probe: load: FAIL unexpected server message %d\n", c);
						return 1;
				}
			}

			if (m.bad)
			{
				printf("probe: load: FAIL a server message ends early\n");
				return 1;
			}
		}

		if (in_game)
		{
			break;
		}

		/* --stall: the first configstrings request waits (see the top) */
		if (stall && !stalls && (ncmds > 0) && !strncmp(cmds[0], "configstrings ", 14))
		{
			Probe_NetchanSend(qport, NULL);
			printf("probe: load: stalled\n");

			stalls = 1;

			if (!Probe_StallWait(1))
			{
				return 4;
			}

			Probe_NetchanSend(qport, cmds[0]);
			memmove(cmds, cmds + 1, sizeof(cmds[0]) * (--ncmds));
			printf("probe: load: asked, stalled\n");
			if (!Probe_StallWait(2))
			{
				return 4;
			}

			printf("probe: load: going on\n");
			last_sent = Sys_Milliseconds();
			continue;
		}

		/* the stuffed commands, then (as a client sends a packet each
		   frame) an acknowledgement of what came */
		for (i = 0; i < ncmds; i++)
		{
			Probe_NetchanSend(qport, cmds[i]);
		}

		if (!ncmds && (got || (Sys_Milliseconds() - last_sent >= 100)))
		{
			Probe_NetchanSend(qport, NULL);
		}

		if (ncmds || got)
		{
			last_sent = Sys_Milliseconds();
		}

		ncmds = 0;

		if (Sys_Milliseconds() - start > timeout_ms)
		{
			printf("probe: load: FAIL not in the game in %d s (%d configstrings, %d baselines)\n",
					timeout_ms / 1000, configstrings, baselines);
			return 4;
		}

		Probe_Sleep(1);
	}

	printf("probe: load: in the game (%d configstrings, %d baselines)\n", configstrings, baselines);
	return 0;
}

/* --renames: N userinfo changes over the netchan (sequence *seq on) */
static void
Probe_Renames(int qport, int *seq, int count, const char *name, const char *skin)
{
	byte pkt[MAX_MSGLEN], reply[4096];
	int i, len, start;

	for (i = 0; i < count; i++)
	{
		memset(pkt, 0, 8);
		pkt[0] = *seq & 0xff;
		pkt[1] = (*seq >> 8) & 0xff;
		pkt[2] = (*seq >> 16) & 0xff;
		(*seq)++;
		len = 8;
		pkt[len++] = qport & 0xff;
		pkt[len++] = (qport >> 8) & 0xff;
		pkt[len++] = clc_userinfo;
		len += snprintf((char *)pkt + len, sizeof(pkt) - len,
				"\\name\\%.11s%04d\\skin\\%s%d\\rate\\25000\\msg\\1\\hand\\2", name, i % 10000, skin, i) + 1;
		Probe_Send(pkt, len);

		for (start = Sys_Milliseconds(); Sys_Milliseconds() - start < 20; Probe_Sleep(1))
		{
			while (Probe_Receive(reply, sizeof(reply)) > 0)
			{
			}
		}
	}

	printf("probe: %d userinfo changes sent\n", count);
}

/* "disconnect" over the netchan, with sequence seq */
static void
Probe_Disconnect(int qport, int seq)
{
	byte pkt[32], reply[4096];
	int i, len = 0;

	memset(pkt, 0, sizeof(pkt));
	pkt[0] = seq & 0xff;
	pkt[1] = (seq >> 8) & 0xff;
	len = 8;
	pkt[len++] = qport & 0xff;
	pkt[len++] = (qport >> 8) & 0xff;
	pkt[len++] = clc_stringcmd;
	memcpy(pkt + len, "disconnect", 11);
	len += 11;

	for (i = 0; i < 3; i++)
	{
		Probe_Send(pkt, len);
		Probe_Receive(reply, sizeof(reply));
	}

	printf("probe: disconnect sent\n");
}

int
main(int argc, char **argv)
{
	const char *relay = NULL;
	const char *password = "x";
	const char *rcon = NULL;
	const char *fake_text = NULL;
	const char *download = NULL;
	int seq = 1, qport_arg = -1;
	qboolean do_connect = false, check_cvarlist = false, strict = false;
	qboolean join_only = false, rejoin = false, load = false, stall = false;
	const char *name = "q2probe", *skin = "male/grunt";
	int long_len = 0, hold_ms = 0, renames = 0;
	int i, n, challenge, qport;
	char reply[4096];
	char text[MAX_MSGLEN];

	setvbuf(stdout, NULL, _IOLBF, 0);

	for (i = 1; i < argc; i++)
	{
		if (!strcmp(argv[i], "--relay") && (i + 1 < argc))
		{
			relay = argv[++i];
		}
		else if (!strcmp(argv[i], "--password") && (i + 1 < argc))
		{
			password = argv[++i];
		}
		else if (!strcmp(argv[i], "--rcon") && (i + 1 < argc))
		{
			rcon = argv[++i];
		}
		else if (!strcmp(argv[i], "--long") && (i + 1 < argc))
		{
			long_len = atoi(argv[++i]);
		}
		else if (!strcmp(argv[i], "--timeout") && (i + 1 < argc))
		{
			timeout_ms = atoi(argv[++i]) * 1000;
		}
		else if (!strcmp(argv[i], "--quiet") && (i + 1 < argc))
		{
			quiet_ms = atoi(argv[++i]);
		}
		else if (!strcmp(argv[i], "--hold") && (i + 1 < argc))
		{
			hold_ms = atoi(argv[++i]);
		}
		else if (!strcmp(argv[i], "--drop-connect") && (i + 1 < argc))
		{
			drop_connect = atoi(argv[++i]);
		}
		else if (!strcmp(argv[i], "--qport") && (i + 1 < argc))
		{
			qport_arg = atoi(argv[++i]) & 0xffff;
		}
		else if (!strcmp(argv[i], "--download") && (i + 1 < argc))
		{
			download = argv[++i];
		}
		else if (!strcmp(argv[i], "--name") && (i + 1 < argc))
		{
			name = argv[++i];
		}
		else if (!strcmp(argv[i], "--skin") && (i + 1 < argc))
		{
			skin = argv[++i];
		}
		else if (!strcmp(argv[i], "--renames") && (i + 1 < argc))
		{
			renames = atoi(argv[++i]);
		}
		else if (!strcmp(argv[i], "--load"))
		{
			load = true;
		}
		else if (!strcmp(argv[i], "--stall"))
		{
			stall = true;
		}
		else if (!strcmp(argv[i], "--connect"))
		{
			do_connect = true;
		}
		else if (!strcmp(argv[i], "--check-cvarlist"))
		{
			check_cvarlist = true;
		}
		else if (!strcmp(argv[i], "--strict"))
		{
			strict = true;
		}
		else if (!strcmp(argv[i], "--fake-host") && (i + 1 < argc))
		{
			fake_text = argv[++i];
			fake_host = true;
		}
		else if (!strcmp(argv[i], "--rejoin"))
		{
			rejoin = true;
		}
		else if (!strcmp(argv[i], "--join-only"))
		{
			join_only = true;
		}
		else if (!strcmp(argv[i], "--verbose"))
		{
			verbose = true;
		}
		else if ((argv[i][0] != '-') && !target)
		{
			target = argv[i];
		}
		else
		{
			printf("usage: q2probe [--relay HOST:PORT] [--connect [--drop-connect N] [--download FILE] [--qport N] [--rejoin]\n"
				   "               [--name NAME] [--skin SKIN] [--load [--stall]] [--renames N]]\n"
				   "               [--long N] [--rcon CMD] [--password PW] [--check-cvarlist [--strict]] [--join-only --hold MS]\n"
				   "               [--timeout S] [--quiet MS] [--verbose] room:CODE|udp:HOST:PORT\n"
				   "       q2probe --relay HOST:PORT --fake-host TEXT [--timeout S]\n");
			return 2;
		}
	}

	if (fake_host)
	{
		return Probe_FakeHost(relay, fake_text);
	}

	if (!target)
	{
		printf("q2probe: no target (room:CODE or udp:HOST:PORT)\n");
		return 2;
	}

	/* netchan's qport: anything, but not the same in every run */
	qport = (int)((unsigned)getpid() * 2654435761u >> 16) & 0xffff;

	if (qport_arg >= 0)
	{
		qport = qport_arg;
	}

	if (!strncmp(target, "udp:", 4))
	{
		char host[256], *colon;
		struct addrinfo hints, *res;

		use_udp = true;
		snprintf(host, sizeof(host), "%s", target + 4);
		colon = strrchr(host, ':');

		if (!colon)
		{
			printf("q2probe: udp:HOST:PORT\n");
			return 2;
		}

		*colon = 0;
		memset(&hints, 0, sizeof(hints));
		hints.ai_socktype = SOCK_DGRAM;

		if (getaddrinfo(host, colon + 1, &hints, &res))
		{
			printf("q2probe: can't resolve %s\n", target + 4);
			return 2;
		}

		memcpy(&udp_to, res->ai_addr, res->ai_addrlen);
		udp_tolen = res->ai_addrlen;
		udp_socket = socket(res->ai_family, SOCK_DGRAM, 0);
		freeaddrinfo(res);

		if (udp_socket < 0)
		{
			printf("q2probe: socket: %s\n", strerror(errno));
			return 2;
		}
	}
	else
	{
		NETV_Init();

		if (relay)
		{
			Cvar_ForceSet("net_relay_udp", relay);
		}

		NETV_Config(true);

		if (!NETV_StringToAdr(target, &room_to))
		{
			printf("probe: failed: bad target (see above)\n");
			return 3;
		}

		if (!room_to.port)
		{
			room_to.port = htons(PORT_SERVER);
		}
	}

	if (join_only)
	{
		int start = Sys_Milliseconds();
		netv_status_t st;

		/* a packet starts the join (it is held until the room is entered) */
		Probe_SendOOB("info 34", 7);

		for (;;)
		{
			byte buf[MAX_MSGLEN];

			Probe_Receive(buf, sizeof(buf));
			NETV_GetStatus(NS_CLIENT, &st);

			if ((st.state == NETV_READY) && (hold_ms >= 0) &&
				(Sys_Milliseconds() - start >= hold_ms))
			{
				printf("probe: in room %s as %s\n", st.room, st.self);
				return 0;
			}

			if ((st.state != NETV_READY) && (Sys_Milliseconds() - start > timeout_ms))
			{
				printf("probe: not in the room after %d s\n", timeout_ms / 1000);
				return 4;
			}

			Probe_Sleep(1);
		}
	}

	/* challenge */
	Probe_Ask("getchallenge\n", 13, "challenge", reply, sizeof(reply));
	challenge = atoi(reply + 10);
	printf("probe: challenge %d\n", challenge);

	if (do_connect)
	{
		n = snprintf(text, sizeof(text),
				"connect %d %d %d \"\\name\\%s\\skin\\%s\\rate\\25000\\msg\\1\\hand\\2\"\n",
				PROTOCOL_VERSION, qport, challenge, name, skin);
		Probe_Ask(text, n, "client_connect", reply, sizeof(reply));
		printf("probe: client_connect\n");
	}

	if (do_connect && load)
	{
		if ((n = Probe_Load(qport, stall)) != 0)
		{
			return n;
		}

		seq = nc_out_seq;
	}

	if (do_connect && download && ((n = Probe_Download(download, qport, &seq)) != 0))
	{
		return n;
	}

	if (do_connect && (renames > 0))
	{
		Probe_Renames(qport, &seq, renames, name, skin);
	}

	if (long_len > 0)
	{
		/* "rcon PW echo q2probe-long-N t0001... t0002..." with the NUL,
		   long_len bytes after the 4-byte OOB marker */
		char marker[64];
		int len, t = 0;

		if ((long_len > MAX_MSGLEN - 4) || (long_len < 64))
		{
			printf("q2probe: --long takes 64..%d\n", MAX_MSGLEN - 4);
			return 2;
		}

		snprintf(marker, sizeof(marker), "q2probe-long-%d-%d", long_len, qport);
		len = snprintf(text, sizeof(text), "rcon %s echo %s", password, marker);

		while (len < long_len - 1)
		{
			int room = long_len - 1 - len;

			if (room >= 34)
			{
				len += snprintf(text + len, sizeof(text) - len,
						" t%04d-abcdefghijklmnopqrstuvwxyz", ++t);
			}
			else if (room >= 2)
			{
				text[len++] = ' ';
				memset(text + len, 'y', room - 1);
				len += room - 1;
			}
			else
			{
				text[len++] = 'z';
			}
		}

		text[len] = 0;
		printf("probe: long sent: %s\n", text);
		Probe_Ask(text, len + 1, "print", reply, sizeof(reply));

		if (!strstr(reply, marker))
		{
			printf("probe: FAIL the long echo came back without its marker: %s\n", reply);
			failures++;
		}
		else
		{
			printf("probe: long echo answered (%d bytes sent)\n", len + 1 + 4);
		}
	}

	if (rcon)
	{
		static char output[1 << 20];
		byte buf[4096];
		int outlen = 0, packets = 0, fragmented = 0, last, start, bad = 0, sent;
		int count = -1, reqlen;

		reqlen = snprintf(text, sizeof(text), "rcon %s %s", password, rcon) + 1;
		Probe_SendOOB(text, reqlen);
		start = last = sent = Sys_Milliseconds();

		while ((Sys_Milliseconds() - last < quiet_ms) || !packets)
		{
			/* the request again every second until a reply comes (it
			   may have been lost) */
			if (!packets && (Sys_Milliseconds() - sent >= 1000))
			{
				Probe_SendOOB(text, reqlen);
				sent = Sys_Milliseconds();
			}

			while ((n = Probe_Receive(buf, sizeof(buf) - 1)) > 0)
			{
				char *body, *line, *nl;

				buf[n] = 0;

				if ((n < 10) || (!Probe_IsOOB(buf)) || strncmp((char *)buf + 4, "print\n", 6))
				{
					continue;
				}

				last = Sys_Milliseconds();
				packets++;
				fragmented += (n > 1099);
				body = (char *)buf + 10;
				printf("probe: print %d bytes%s\n", n, n > 1099 ? " (sent as two fragments)" : "");

				if ((int)strlen(body) != n - 10 - 1 && (int)strlen(body) != n - 10)
				{
					printf("probe: FAIL a reply has a NUL inside (%d of %d bytes)\n", (int)strlen(body), n - 10);
					bad++;
				}

				if (outlen + n < (int)sizeof(output))
				{
					memcpy(output + outlen, body, strlen(body));
					outlen += (int)strlen(body);
				}

				if (check_cvarlist)
				{
					/* the complete lines inside this packet: the first piece
					   may continue the last packet's line, the last piece
					   may go on in the next */
					line = body;

					for (i = 0; (nl = strchr(line, '\n')); i++, line = nl + 1)
					{
						int dummy;

						if (i == 0)
						{
							continue;
						}

						if (!Probe_CvarLine(line, nl - line) && !Probe_CountLine(line, nl - line, &dummy))
						{
							printf("probe: FAIL not a cvarlist line: %.*s\n", (int)(nl - line), line);
							bad++;
						}
					}
				}
			}

			if (Sys_Milliseconds() - start > timeout_ms)
			{
				printf("probe: no rcon reply in %d s\n", timeout_ms / 1000);
				return 4;
			}

			Probe_Sleep(1);
		}

		output[outlen] = 0;
		printf("probe: rcon output: %d packets, %d bytes, %d fragmented\n", packets, outlen, fragmented);
		fwrite(output, 1, outlen, stdout);
		printf("probe: rcon output end\n");

		if (check_cvarlist && strict)
		{
			char *line = output, *nl;
			int lines = 0;

			while ((nl = strchr(line, '\n')))
			{
				if (Probe_CountLine(line, nl - line, &count))
				{
					break;
				}

				if (!Probe_CvarLine(line, nl - line))
				{
					printf("probe: FAIL not a cvarlist line: %.*s\n", (int)(nl - line), line);
					bad++;
				}

				lines++;
				line = nl + 1;
			}

			if (count != lines)
			{
				printf("probe: FAIL cvarlist says %d cvars, %d lines came\n", count, lines);
				bad++;
			}
			else
			{
				printf("probe: cvarlist complete: %d cvars\n", count);
			}
		}

		failures += bad;
	}

	/* --hold: stay (in the room, connected) for a while */
	if (hold_ms > 0)
	{
		int start = Sys_Milliseconds();

		while (Sys_Milliseconds() - start < hold_ms)
		{
			while (Probe_Receive((byte *)reply, sizeof(reply)) > 0)
			{
			}

			Probe_Sleep(1);
		}

		printf("probe: held %d ms\n", hold_ms);
	}

	if (do_connect)
	{
		Probe_Disconnect(qport, seq);
	}

	/* --rejoin: at once the same again from the same room address and
	   qport, a new netchan (sequences from 1), as a page does that
	   leaves a game and joins it again */
	if (do_connect && rejoin)
	{
		Probe_Ask("getchallenge\n", 13, "challenge", reply, sizeof(reply));
		challenge = atoi(reply + 10);
		n = snprintf(text, sizeof(text),
				"connect %d %d %d \"\\name\\%s\\skin\\%s\\rate\\25000\\msg\\1\\hand\\2\"\n",
				PROTOCOL_VERSION, qport, challenge, name, skin);
		Probe_Ask(text, n, "client_connect", reply, sizeof(reply));
		printf("probe: client_connect again\n");
		seq = 1;

		if (download && ((n = Probe_Download(download, qport, &seq)) != 0))
		{
			return n;
		}

		Probe_Disconnect(qport, seq);
	}

	/* let the last datagrams leave before the context goes */
	for (i = 0; i < 50; i++)
	{
		Probe_Receive((byte *)reply, sizeof(reply));
		Probe_Sleep(2);
	}

	if (failures)
	{
		printf("probe: %d check(s) failed\n", failures);
		return 1;
	}

	printf("probe: done\n");
	return 0;
}
