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

			if ((n > 4) && (*(int *)buf == -1) && !strncmp((char *)buf + 4, want, strlen(want)))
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

			if ((msg.cursize > 4) && (*(int *)buf == -1))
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
			if ((*(int *)buf == -1) || (n < 11) || (buf[8] != svc_download))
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
	qboolean join_only = false, rejoin = false;
	int long_len = 0, hold_ms = 0;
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
			printf("usage: q2probe [--relay HOST:PORT] [--connect [--drop-connect N] [--download FILE] [--qport N] [--rejoin]]\n"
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
				"connect %d %d %d \"\\name\\q2probe\\skin\\male/grunt\\rate\\25000\\msg\\1\\hand\\2\"\n",
				PROTOCOL_VERSION, qport, challenge);
		Probe_Ask(text, n, "client_connect", reply, sizeof(reply));
		printf("probe: client_connect\n");
	}

	if (do_connect && download && ((n = Probe_Download(download, qport, &seq)) != 0))
	{
		return n;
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

				if ((n < 10) || (*(int *)buf != -1) || strncmp((char *)buf + 4, "print\n", 6))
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
				"connect %d %d %d \"\\name\\q2probe\\skin\\male/grunt\\rate\\25000\\msg\\1\\hand\\2\"\n",
				PROTOCOL_VERSION, qport, challenge);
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
