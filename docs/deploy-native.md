# Native deployment

This guide installs the agentring server side on one Linux machine as systemd services, without
Docker: the relay, the LiveKit media server, and optionally the vigia (watchdog), the local voice
AI, coturn for TURN over TLS and the cerebro knowledge graph.

The examples use these values. Replace them with yours:

| Placeholder | Meaning |
|---|---|
| `192.168.1.10` | the server's LAN IPv4 address (`HOST` in `.env`) |
| `203.0.113.10` | your public IPv4 address |
| `relay.example.com` | public host name of the relay |
| `turn.example.com` | host name for TURN over TLS |
| `vigia.example.com` | public host name of the vigia's web pages (optional) |
| `agentring` | the system user that owns the checkout and runs every service |
| `/home/agentring/agentring-ios` | the checkout on the server |

## How it fits together

- The **relay** (`agentring-relay`) handles pairing, events, push and call signalling. Phones reach
  it over HTTPS through a tunnel or reverse proxy you provide.
- **LiveKit** (`livekit`) carries call audio over WebRTC. Its signalling shares the relay's public
  host under `/rtc`. Audio does not go through the tunnel: phones on the LAN connect directly, and
  phones outside it come in through TURN on a forwarded UDP port.
- **coturn** (`agentring-coturn`, optional) adds TURN over TLS for networks that block UDP.
- The **vigia** (`agentring-vigia`, optional) watches Docker, systemd, disks and the internet link,
  and alerts you through the relay, by email and by phone call.
- The **voice AI** (`agentring-llm`, `agentring-agent`, optional) answers calls with local models.
- **cerebro** (`cerebro`, optional) is the knowledge graph the vigia uses to triage failures.

Every service binds to `HOST`, never to `0.0.0.0` or localhost. The one exception is LiveKit's
ICE/TCP port (see [Firewall](#firewall)).

## Requirements

- An x86-64 machine running a recent Ubuntu Server release (systemd and apt). The LiveKit binary
  that `install.sh` downloads is `linux_amd64`.
- A fixed LAN address for the server.
- Node.js 22.13 or later at `/usr/bin/node`, with npm. The relay uses `node:sqlite`. Ubuntu's own
  `nodejs` package may be older; the NodeSource packages install to `/usr/bin/node`.
- `git`, `curl`, `openssl`, `tar`, `sha256sum` and `iproute2` (`ip`, `ss`).
- For the vigia: Docker, so that the `docker` group exists.
- For repairs: `python3`, `openssl` and the Docker Compose plugin.
- For the voice AI: a C/C++ toolchain, `cmake`, `binutils` (`objdump`), `bzip2` and `python3-venv`.
  On Ubuntu: `sudo apt install build-essential cmake python3-venv bzip2`.
- For TURN over TLS: a DNS zone on Cloudflare (certificates are issued with the Cloudflare DNS-01
  plugin) and an email address for Let's Encrypt. `install.sh` installs `coturn`, `certbot` and
  `python3-certbot-dns-cloudflare` with apt.
- For iOS push: an APNs key, see [apns-setup.md](apns-setup.md).
- For calls from outside your LAN: a public IPv4 address on your router (no CGNAT) and the ability
  to forward one UDP port.

## Files

Everything lives in [`deploy/native/`](../deploy/native/), plus `.env.example` at the repo root.

| File | Purpose |
|---|---|
| `setup-deploy-key.sh` | Read-only GitHub deploy key for the `agentring` user and first clone |
| `push-env.sh` | Uploads your local `.env` to the server (mode 0600) without printing it |
| `install.sh` | Idempotent install, driven by the switches in `.env` |
| `update.sh` | `git pull`, rebuild, restart and health checks |
| `lib.sh` | Shared by `install.sh` and `update.sh`: reads `.env` and renders the templates |
| `ai-build.sh` | Builds llama.cpp, downloads the voice models and creates the Python venv |
| `*.service`, `vigia-repair.socket` | systemd unit templates; `install.sh` fills in the `@NAME@` placeholders |
| `livekit.yaml`, `turnserver.conf` | LiveKit and coturn configuration templates |
| `turn-cert-deploy.sh` | certbot deploy hook that copies the renewed TURN certificate and restarts coturn |
| `wait-for-ip.sh` | `ExecStartPre` helper: waits until `HOST` is configured |
| `vigia-repair`, `vigia-approver`, `vigia-sync.sh` | Repair helper and its tools, see [vigia-repair.md](vigia-repair.md) |

To change a template, edit it in `deploy/native/` and run `install.sh` again. The rendered copies
in `/etc/systemd/system` and `data/` are overwritten on every run.

## Install

### 1. Create the user

```sh
sudo adduser --disabled-password --gecos "" agentring
```

`push-env.sh` uploads `.env` over SSH as this user by default, so add your public key to
`/home/agentring/.ssh/authorized_keys`, or pass another `user@host` that can write to the checkout.

### 2. Clone the repository

For the public repository, a plain clone as the `agentring` user is enough:

```sh
sudo -u agentring git clone https://github.com/Belupe/Agentring-for-iOS.git /home/agentring/agentring-ios
```

For a private fork, `setup-deploy-key.sh` creates a read-only deploy key for `agentring` and clones
over SSH. It runs before the checkout exists, so you feed it from your machine:

```sh
ssh admin@192.168.1.10 "sudo env AGENTRING_USER=agentring AGENTRING_REPO=owner/repo \
  AGENTRING_CHECKOUT=/home/agentring/agentring-ios bash -s" < deploy/native/setup-deploy-key.sh
```

If GitHub does not know the key yet, the script prints the public key and exits with code 2. Add it
to the repository as a deploy key without write access and run the script again.

### 3. Fill in `.env`

On your own machine, in your local clone:

```sh
cp .env.example .env
```

Every variable is described in `.env.example`. The file uses systemd `EnvironmentFile` syntax:
literal values, no quotes, no `$VAR` expansion. At minimum set `LANGUAGE`, `AGENTRING_USER`, `HOST`,
`PORT`, `VIGIA_PORT`, `AGENTRING_PUBLIC_URL` and the feature switches.

Set `AGENTRING_CHECKOUT` only when the checkout on the server is not at `<home>/<local folder name>`.

Generate the vigia's inbound secrets with `openssl rand -hex 32`: `VIGIA_HOOK_SECRET`,
`VIGIA_API_KEY` and `VIGIA_BRAIN_TOKEN`. A route whose secret is empty answers 503.

Leave `LIVEKIT_API_KEY` empty. `install.sh` generates the LiveKit key pair on the server and writes
the key id into `.env`. The secret never leaves the server.

### 4. Upload `.env`

```sh
deploy/native/push-env.sh                     # to AGENTRING_USER@HOST
deploy/native/push-env.sh admin@192.168.1.10  # or to another account
```

`.env` never goes through git. Run `push-env.sh` again whenever you change it, then restart the
services that read it (see [Update](#update)).

### 5. Run install.sh

On the server:

```sh
sudo /home/agentring/agentring-ios/deploy/native/install.sh
```

The only option is `--email ADDRESS`, the Let's Encrypt account for the first TURN certificate. It
overrides `ACME_EMAIL`. Everything else comes from `.env`.

`install.sh` always:

1. Checks that it runs as root, that Node is 22.13 or later and that the ports it needs are free
   (skipped for services that are already running).
2. Creates `data/{relay,secrets,livekit,vigia}` (0700, owned by `agentring`) and adds `/data/` to
   `.git/info/exclude`.
3. Generates the LiveKit key pair once, in `data/livekit/keys.yaml` and
   `data/secrets/livekit-api-secret`, and writes `LIVEKIT_API_KEY` into `.env`.
4. Renders `data/livekit/livekit.yaml`.
5. Runs `npm ci && npm run build` in `relay/` (and in `vigia/` when enabled) as `agentring`.
6. Downloads `livekit-server` from LiveKit's GitHub release and checks it against the SHA-256 pinned
   in the script before installing it to `/usr/local/bin`.
7. Installs, enables and restarts the units, then checks each service and prints a summary.

The rest depends on the switches. A part switched off is stopped and disabled, and its units are
removed.

| Switch | Default | What it installs |
|---|---|---|
| `VIGIA_ENABLED` | `true` | `agentring-vigia.service` |
| `VIGIA_REPAIR_ENABLED` | `false` | The `vigia` user, `/opt/agentring-vigia`, `/etc/agentring/vigia.env`, the root helper on `/run/vigia-repair.sock`, its policy file `/etc/agentring/vigia-repair.json` and a drop-in that runs the vigia as `vigia`. Needs `VIGIA_ENABLED=true` and an existing `ANTHROPIC_API_KEY_FILE`. See [vigia-repair.md](vigia-repair.md) |
| `VOICE_AI_ENABLED` | `true` | `agentring-llm.service` and `agentring-agent.service`, after running `ai-build.sh`. `agentring-stt.service` only if you gave a whisper-server, and it stays stopped |
| `TURN_TLS_ENABLED` | `false` | `agentring-coturn.service`, coturn and certbot from apt, a shared TURN secret and a Let's Encrypt certificate for `TURN_DOMAIN` |
| `CEREBRO_ENABLED` | `true` | `cerebro.service`, only if mcp-memory is in `CEREBRO_DIR` (see [Cerebro](#cerebro-mcp-memory)). Without it the vigia keeps its graph in a local SQLite file |

`VIGIA_EMAIL_ENABLED`, `VIGIA_CALLS_ENABLED` and `VIGIA_CALENDAR_ENABLED` are read by the vigia at
start and install nothing.

The relay generates the daemon API key on first start and stores it in `data/relay/api_key`:

```sh
sudo cat /home/agentring/agentring-ios/data/relay/api_key
```

## Layout on the server

```
/home/agentring/agentring-ios/        the checkout
  .env                                configuration (0600, ignored by git)
  data/                               state, kept out of git through .git/info/exclude
    relay/                            relay.db, api_key
    vigia/                            the vigia's databases and incident notes
    secrets/                          livekit-api-secret, your APNs .p8 and other key files
    livekit/                          keys.yaml, livekit.yaml (rendered), turn-secret
    coturn/                           turnserver.conf (rendered), turn.crt, turn.key
/home/agentring/agentring-ai/         voice AI: llama.cpp, models, venv (AGENTRING_AI_DIR)
/home/agentring/mcp-memory/           cerebro (CEREBRO_DIR)
/usr/local/bin/livekit-server
/usr/local/libexec/agentring/wait-for-ip
/etc/systemd/system/*.service         rendered units
/etc/letsencrypt/cloudflare-agentring.ini              DNS-01 token (TURN/TLS only)
/etc/letsencrypt/renewal-hooks/deploy/agentring-coturn certificate hook (TURN/TLS only)
```

## Ports

All defaults come from `.env.example`. `PORT` and `VIGIA_PORT` have no built-in default and must be
set.

| Variable | Default | Protocol | What listens | Exposure |
|---|---|---|---|---|
| `PORT` | 8080 | TCP | relay HTTP and WebSocket | through your tunnel or reverse proxy |
| `LIVEKIT_PORT` | 7880 | TCP | LiveKit signalling and API | tunnel or proxy, only `/rtc` |
| `LIVEKIT_TCP_PORT` | 7881 | TCP | LiveKit ICE over TCP, on every address | LAN only |
| `LIVEKIT_UDP_START`-`LIVEKIT_UDP_END` | 50000-50100 | UDP | LiveKit media | LAN only; outside callers use TURN |
| `LIVEKIT_TURN_RELAY_START`-`_END` | 30000-40000 | UDP | relay sockets of LiveKit's TURN | not exposed |
| `TURN_UDP_PORT` | 3478 | UDP | LiveKit's built-in TURN | forward from the router |
| `TURN_TLS_PORT` | 5349 | TCP | coturn TURN over TLS | forward from the router (TURN/TLS only) |
| `COTURN_RELAY_START`-`_END` | 40100-40199 | UDP | relay sockets of coturn | not exposed |
| `VIGIA_PORT` | 8097 | TCP | the vigia | LAN; optionally its web pages through a tunnel |
| `LLM_PORT` | 8095 | TCP | llama-server | this machine only |
| `STT_PORT` | 8796 | TCP | whisper-server (optional) | this machine only |
| `CEREBRO_PORT` | 8096 | TCP | mcp-memory | LAN |

The relay ranges must not overlap each other or the media range. `llama-server` and
`whisper-server` have no authentication, so their units add `IPAddressDeny=any` and
`IPAddressAllow=HOST`: only processes on the server itself can reach them.

## Expose the relay

Phones need the relay at `AGENTRING_PUBLIC_URL` over HTTPS, and LiveKit signalling under `/rtc` on
the same host. LiveKit's admin API (`/twirp/`) and the relay's LiveKit webhook should stay private:
the relay and LiveKit talk to each other on the LAN. The routes, first match wins:

| Path | Target |
|---|---|
| `^/twirp/` | 404 |
| `^/v1/livekit/webhook` | 404 |
| `^/rtc` | `http://192.168.1.10:7880` (LiveKit) |
| everything else | `http://192.168.1.10:8080` (relay) |

The proxy must pass WebSockets. With `LIVEKIT_URL` empty the relay hands out
`wss://relay.example.com`, which reaches LiveKit through the `/rtc` route.

**Cloudflare tunnel.** In a remotely managed tunnel, add four public hostname rules for
`relay.example.com` in the order above, using the path field for the regex and `http_status:404`
as the service of the first two. Cloudflare's edge provides the certificate.

**Reverse proxy.** Any proxy with WebSocket support works. A Caddy example:

```
relay.example.com {
	@private path /twirp/* /v1/livekit/webhook*
	respond @private 404
	reverse_proxy /rtc* 192.168.1.10:7880
	reverse_proxy 192.168.1.10:8080
}
```

## Calls from outside the LAN: TURN

A tunnel or HTTP proxy cannot carry WebRTC audio. Phones on the LAN reach LiveKit's media ports
directly. Phones outside it go through TURN, which LiveKit announces to the app in the join response
together with short-lived credentials. Nothing needs configuring in the app or the relay.

### TURN over UDP (always on)

LiveKit's built-in TURN listens on `HOST:TURN_UDP_PORT`. At start LiveKit asks a STUN server for
your public address and announces TURN as `turn:<public IP>:3478`.

1. On your router, forward UDP 3478 to `192.168.1.10:3478`. No other port needs forwarding: the
   relay sockets only talk to LiveKit on the same machine.
2. If your public IP changes, restart LiveKit so it picks up the new one:
   `sudo systemctl restart livekit`.

### TURN over TLS (optional)

For networks that block UDP. LiveKit's own TURN/TLS always announces port 443, which is often taken
on a home connection, so coturn provides it instead on `TURN_TLS_PORT`.

1. Create a DNS record `A turn.example.com → 203.0.113.10`. On Cloudflare, set it to DNS only (not
   proxied): the phone connects to it directly and checks the certificate against that name.
2. Forward TCP 5349 to `192.168.1.10:5349`.
3. Create a Cloudflare API token with the **Edit zone DNS** template, limited to the zone of
   `turn.example.com` (`Zone · DNS · Edit`).
4. In `.env`: `TURN_TLS_ENABLED=true`, `TURN_DOMAIN=turn.example.com`, `ACME_EMAIL` and
   `CLOUDFLARE_API_TOKEN`. `install.sh` writes the token to `/etc/letsencrypt/cloudflare-agentring.ini`
   (root, 0600) the first time. If the variable is empty and the shell is interactive, it asks for
   it. You can also create that file yourself with the line
   `dns_cloudflare_api_token = <token>`.
5. Run `install.sh` again.

The certificate is issued with the DNS-01 challenge, so ports 80 and 443 can stay with another
service. Ubuntu's `certbot.timer` renews it, and the deploy hook copies the new files to
`data/coturn/` and restarts coturn. LiveKit is not restarted, so calls over UDP are not cut. To test
renewal: `sudo certbot renew --dry-run`.

LiveKit signs the TURN credentials with a secret it shares with coturn (`data/livekit/turn-secret`).
coturn only relays to `HOST`, so a leaked credential does not turn it into an open relay.

Check the listener and the certificate:

```sh
openssl s_client -connect 192.168.1.10:5349 -servername turn.example.com </dev/null
```

It should end with `Verify return code: 0 (ok)`. Run the same against `turn.example.com:5349` from
outside your network to test the forward. If your public IP changes, update the A record as well as
restarting LiveKit.

## Firewall

`install.sh` does not change any firewall rule. If the server runs one, allow:

- TCP `PORT` and `LIVEKIT_PORT` from wherever your tunnel connector or reverse proxy runs (for
  example a Docker bridge);
- TCP `VIGIA_PORT` from the LAN and from your monitoring tool;
- UDP `TURN_UDP_PORT` and, with TURN/TLS, TCP `TURN_TLS_PORT` from anywhere;
- UDP `LIVEKIT_UDP_START`-`LIVEKIT_UDP_END` and TCP `LIVEKIT_TCP_PORT` from the LAN;
- TCP `CEREBRO_PORT` from the LAN, if other machines use the graph.

LiveKit listens on `LIVEKIT_TCP_PORT` on every address; it has no setting to bind that port. As long
as nothing forwards it, only the LAN reaches it. To turn ICE over TCP off entirely, set
`rtc.tcp_port: 0` in `deploy/native/livekit.yaml` and run `install.sh` again.

## Push notifications

Without APNs credentials the phone only receives events while the app is open. Copy the key into
`data/secrets/`, set the four `APNS_*` variables in `.env` and restart the relay:

```sh
sudo install -m 0400 -o agentring -g agentring AuthKey_ABC123DEFG.p8 /home/agentring/agentring-ios/data/secrets/
sudo systemctl restart agentring-relay
```

Details in [apns-setup.md](apns-setup.md).

## Pair a phone

The voice agent (`agentring-agent`) is already a daemon connected to the relay. To use a daemon on
another machine instead, give it the relay URL and the API key:

```sh
agentring init --relay https://relay.example.com --api-key "$(ssh admin@192.168.1.10 sudo cat /home/agentring/agentring-ios/data/relay/api_key)"
agentring pair
agentring serve
```

`agentring pair` shows a QR code for the app. The QR code always carries `AGENTRING_PUBLIC_URL`. A
daemon on the LAN can use `--relay http://192.168.1.10:8080`.

While `agentring serve --ai` runs on the server, don't run `agentring call --ai` or the `call` tool of
`agentring mcp` with the same API key: both would join the call as `agent` and LiveKit would drop one.

## Vigia

With `VIGIA_ENABLED=true` the vigia starts after the relay, because it reads the relay's API key at
start. If that key changes, restart it.

**Email.** Set `VIGIA_EMAIL_ENABLED=true`, `VIGIA_EMAIL_TO`, `VIGIA_EMAIL_FROM` and a key file for
SMTP2GO:

```sh
sudo install -m 0400 -o agentring -g agentring /dev/stdin /home/agentring/agentring-ios/data/secrets/smtp2go-api-key
# paste the key, press Enter, then Ctrl-D
```

Set `SMTP2GO_API_KEY_FILE` to that path. Email is the fallback channel when the relay is down.

**Monitoring webhooks.** Both routes require `Authorization: Bearer <VIGIA_HOOK_SECRET>`.

- Uptime Kuma: add a Webhook notification with URL `http://192.168.1.10:8097/v1/hooks/kuma`, method
  POST, body `application/json`, and the header as additional headers:
  `{"Authorization": "Bearer <VIGIA_HOOK_SECRET>"}`. Apply it to your monitors.
- Anything else, including Grafana alerting: `POST http://192.168.1.10:8097/v1/hooks/generic` with
  `{"resource": "<service>", "status": "down", "message": "..."}` (`status` is `down`, `up`,
  `firing` or `resolved`), or Grafana's own webhook payload.

**Calendar web.** The calendar decides when the vigia may call you. To reach it from outside, publish
`vigia.example.com` through a tunnel to `http://192.168.1.10:8097` behind Cloudflare Access, and set
`VIGIA_ACCESS_TEAM`, `VIGIA_ACCESS_AUD` and, if the Access policy is shared with other apps,
`VIGIA_ALLOWED_USERS`. See `vigia/src/calendar/README.md`.

**Graph.** With `CEREBRO_MCP_URL` and `CEREBRO_MCP_TOKEN_FILE` set, the vigia uses mcp-memory. Without
them it keeps a local SQLite graph in `VIGIA_DATA_DIR`.

## Voice AI

With `VOICE_AI_ENABLED=true` calls are answered by local models, with no paid API.

| Part | Where it runs | Detail |
|---|---|---|
| VAD, STT, TTS | inside `agentring-agent` | Silero VAD on onnxruntime, Kroko streaming STT on sherpa-onnx, Piper TTS |
| LLM | `agentring-llm` on `HOST:LLM_PORT` | llama.cpp with LFM2.5-350M (Q4_0); unloads the model after 15 minutes idle |
| Whisper STT (optional) | `agentring-stt` on `HOST:STT_PORT` | fallback, installed stopped |

`install.sh` runs `ai-build.sh` as `agentring`, which works in `AGENTRING_AI_DIR` (default
`/home/agentring/agentring-ai`):

- builds llama.cpp at a pinned tag with only SSE4.2 (no AVX), so it runs on older CPUs, and checks
  the binaries for AVX instructions;
- downloads the models for `LANGUAGE`: the Kroko model and the Piper voice `en_US-lessac-medium` for
  English, or `es_ES-davefx-medium` for Spanish. The LLM is the same for both;
- extracts Silero VAD as ONNX from the official wheel and checks its SHA-256;
- creates a venv and installs the daemon from `daemon/`.

The first run compiles llama.cpp at low priority and can take a while on a small CPU. Later runs
skip what already exists. If you change `LANGUAGE`, run `install.sh` again to fetch the other models.

`agentring-llm` runs with 3 threads; on a CPU that is busy with other services, more threads can be
slower. The agent unit sets its own defaults for `AGENTRING_LOCAL_MODELS_DIR`, `AGENTRING_LOCAL_LLM_URL`
and `AGENTRING_LOCAL_VIGIA_URL`; the same names in `.env` take precedence.

`VIGIA_VOICE_AI=1` tells the vigia that the agent answers its calls. With `0`, an answered call is
silent and the vigia sends a written summary.

**Whisper fallback.** Set `WHISPER_SERVER_BIN` and `WHISPER_MODEL` to an existing whisper-server build
and model; `ai-build.sh` copies them into `AGENTRING_AI_DIR/whisper`. To use it, set
`AGENTRING_LOCAL_STT=whisper:http://192.168.1.10:8796` and run
`sudo systemctl enable --now agentring-stt`.

**If a model fails.** At start the agent runs each model once. If one fails, it never connects to the
relay, the relay reports the agent offline and phone calls are refused instead of being answered in
silence. Check `journalctl -u agentring-agent`.

## Cerebro (mcp-memory)

cerebro is the knowledge graph of your infrastructure: services, containers, units, URLs and how
they depend on each other. What it holds and how the vigia uses it: [cerebro.md](cerebro.md).

The repository does not ship mcp-memory. `cerebro.service` expects this layout in `CEREBRO_DIR`
(default `/home/agentring/mcp-memory`), owned by `agentring`:

| Path | Content |
|---|---|
| `bin/mcp-memory` | the mcp-memory binary (from crates.io) |
| `data/` | writable by the service; the database is `data/cerebro.db` |
| `secrets/auth-token` | the bearer token, mode 0600 |

For example, with a Rust toolchain installed for `agentring`:

```sh
sudo -u agentring -i
cargo install --locked --root ~/mcp-memory mcp-memory
mkdir -p -m 0700 ~/mcp-memory/data ~/mcp-memory/secrets
openssl rand -hex 32 | tr -d '\n' > ~/mcp-memory/secrets/auth-token
chmod 0600 ~/mcp-memory/secrets/auth-token
```

Then set `CEREBRO_ENABLED=true` and run `install.sh`. The service serves MCP over HTTP on
`HOST:CEREBRO_PORT`. Point the vigia at it in `.env`:

```sh
CEREBRO_MCP_URL=http://192.168.1.10:8096/mcp
CEREBRO_MCP_TOKEN_FILE=/home/agentring/mcp-memory/secrets/auth-token
```

The service unit does not enable mcp-memory's vector search. Back up `data/cerebro.db` with the rest
of your server.

## Update

```sh
sudo /home/agentring/agentring-ios/deploy/native/update.sh
```

As `agentring`, it runs `git pull --ff-only`, rebuilds the relay and the vigia, reinstalls the
daemon into the voice AI's venv, restarts those services and checks their health. LiveKit and coturn
are not touched. If a template in `deploy/native/` or a switch in `.env` changed, it says so: run
`install.sh` to apply it.

Services read `.env` only at start. After `push-env.sh`:

```sh
sudo systemctl restart agentring-relay agentring-vigia agentring-agent
```

With repairs enabled, the vigia reads a copy in `/etc/agentring/vigia.env` instead, which only
`install.sh` refreshes.

## Health checks

```sh
curl -s http://192.168.1.10:8080/healthz            # relay: {"ok":true}
curl -s http://192.168.1.10:7880/                   # LiveKit: OK
curl -s http://192.168.1.10:8097/healthz            # vigia: {"ok":true}
curl -s http://192.168.1.10:8095/health             # LLM
curl -s -H "Authorization: Bearer $(sudo cat /home/agentring/agentring-ios/data/relay/api_key)" \
  http://192.168.1.10:8080/v1/status                # relay status, push provider, agent online
curl -s -H "Authorization: Bearer <VIGIA_API_KEY>" http://192.168.1.10:8097/v1/status
ss -lun 'sport = :3478'                             # TURN/UDP listening
systemctl status livekit agentring-relay agentring-vigia agentring-agent agentring-llm
journalctl -u agentring-relay -f
```

`install.sh` runs the same checks at the end and prints the `journalctl` command for anything that
fails. After installing, make a test call from the phone with Wi-Fi off to exercise TURN.

## Troubleshooting

**A service fails at boot with `EADDRNOTAVAIL` or never starts.** Every unit waits up to 60 seconds
for `HOST` to appear (`wait-for-ip`) and then retries every 2 seconds forever. Check that `HOST`
matches the address in `ip -4 addr` and that the address is static.

**The relay or the vigia crashes with a permission error on start.** `AGENTRING_DATA_DIR` or
`VIGIA_DATA_DIR` points outside `data/`. The units only allow writes in
`data/relay` and `data/vigia`.

**Calls fail with `calls_unavailable`.** `LIVEKIT_API_KEY` or `LIVEKIT_API_SECRET_FILE` is missing.
The relay log says "LiveKit is not configured" at start.

**The phone rings but there is no audio outside the LAN.** Check the UDP forward for `TURN_UDP_PORT`,
that your router has a public IPv4 address (not CGNAT), and that `journalctl -u livekit` shows the
public IP it found through STUN. Restart LiveKit after an IP change.

**Calls fail on networks that block UDP.** Enable TURN over TLS and test the certificate with
`openssl s_client` from outside your network.

**`install.sh` says a port is taken.** Another program uses it. Change the matching port variable in
`.env`, push it, and run `install.sh` again.

**The voice agent restarts in a loop.** A model failed its start-up test, or the agent cannot read
`AGENTRING_API_KEY_FILE`. `journalctl -u agentring-agent -n 50` shows which.

**Logs.** Each service logs to the journal under its unit name: `journalctl -u <unit> -f`.

## Uninstall

Turn every switch off in `.env` and run `install.sh` once, which removes the optional units. Then:

```sh
sudo systemctl disable --now agentring-relay livekit
sudo rm /etc/systemd/system/agentring-relay.service /etc/systemd/system/livekit.service
sudo rm -r /usr/local/libexec/agentring
sudo rm /usr/local/bin/livekit-server
sudo systemctl daemon-reload
# With TURN/TLS:
sudo certbot delete --cert-name turn.example.com
sudo rm /etc/letsencrypt/cloudflare-agentring.ini
sudo apt-get remove coturn && sudo systemctl unmask coturn.service
# Data, keys and configuration. This cannot be undone:
#   sudo rm -r /home/agentring/agentring-ios/data /home/agentring/agentring-ios/.env
```

Also remove the tunnel or proxy routes, the router forwards, the `turn` DNS record, the Cloudflare
token and any deploy key.
