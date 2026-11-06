# Repairs with Claude

When you ask the vigia to repair something ("fix it", by voice or message), a worker inside the vigia
drives Claude through the Anthropic API to bring the failed service back. It finishes the repair on
its own without leaving you manual steps; at most it asks for a signature on your phone.

Repairs are off by default (`VIGIA_REPAIR_ENABLED=false`). While they are off,
`POST /v1/incidents/:id/repair` answers 503 and everything else in the vigia works as usual.

## How a request flows

**With or without an open incident.** A request for a service with no open incident ("restart
grafana") first opens a manual incident with `POST /v1/incidents` (`service`, `note`,
`requested_by`), with the tier and resources the cerebro knows for it. It then goes through the same
repair route, so admission, budget, guard and signatures are the same. The text of the message is the
request, never an approval.

**A question is not a request.** "Can it be repaired?" or "what happens if I restart it?" asks for
nothing: the voice and text router answers "Do you want me to repair it?" and only a yes within the
next 5 minutes in that call or chat starts the repair. A service name the router doesn't recognise,
with exactly one incident open, is handled the same way, naming the service it would repair, because
speech recognition mixes up names.

**The local AI never reports repair status itself.** Status and log tools are read out as they are,
without the LLM, and any LLM sentence about status, repairs, errors or logs is replaced before it
reaches the speech output or the message.

**On a call, Claude asks its questions before you hang up.** Once the request is accepted, the agent
says it is handing over to Claude and polls `repair.current.phase` in `GET /v1/status` every second:

| `phase` | What the agent does |
|---|---|
| `checking_doubts` | Waits. After 8 s it says Claude is still thinking; after 30 s with no news it says goodbye and hangs up |
| `question` | Reads the question (up to 280 characters), listens and sends your answer to `/v1/incidents/:id/answer` |
| `working` | Says Claude has no questions and is starting, and hangs up |

During that phase the guard blocks every tool except `ask_user` and `no_doubts`. A question asked
during a call is held back from messages and email for `VIGIA_REPAIR_LIVE_CALL_HOLD_S` (default 90 s);
if you hang up or stay silent, it goes out in writing and the repair keeps waiting for your answer,
up to `VIGIA_REPAIR_ANSWER_TIMEOUT_S`.

What you answer, by voice or text, reaches Claude as information. It never approves anything.

## Parts

| Part | Where | What it does |
|---|---|---|
| Worker | `vigia/src/repair/` | The loop with Claude, budget, reports, and the `ToolGuard` that decides which tool call goes through |
| Root helper | `deploy/native/vigia-repair`, installed as `/usr/local/libexec/vigia-repair` | Runs as root with a closed list of verbs. The last fence |
| Socket | `vigia-repair.socket`, `vigia-repair@.service` | One helper instance per connection on `/run/vigia-repair.sock`, for the `vigia` group only |
| Policy | `/etc/agentring/vigia-repair.json` | Root-owned: user, projects directory and extra protected units, containers and paths |
| Approvers | `/etc/agentring/approvers.json` | Public keys of the phones that may sign. Only root writes it, with `vigia-approver` |
| App | `app-ios/Agentring/Features/Approvals/` | Signing key in the Secure Enclave and the approval screen |

The vigia talks to the helper over a socket instead of sudo so that it keeps its own sandbox
(`NoNewPrivileges`), no setuid binary is involved, and values travel in the request body, never in a
command line. The vigia holds no general-purpose credential for repairs.

## What a repair may do

| Level | Actions |
|---|---|
| Without asking | Read logs, state and configuration; restart the affected service if it is not P1, up to 3 times per target; edit files listed in `editable_files` |
| With your signature | `edit_compose`, `compose_up` (2 per repair), `set_env_var`, restarting a P1 service, editing a file outside `editable_files` |
| Never | See below |

Never, not even with a signature:

- restart or change a protected unit or container (built-in list below, plus your policy file);
- read `.env` files, keys, or paths excluded by the policy;
- edit files that run code: `package.json`, lock files, CI configuration, `Dockerfile`, process
  manager configs;
- follow a symbolic link anywhere along a path;
- change anything in a compose file outside `environment`, `healthcheck`, `restart`, memory and CPU
  limits, or the image tag within the same repository.

`editable_files` comes from the cerebro and is empty by default. It is an observation on the service,
written by hand (source `manual`), with paths relative to the project:

```text
editable_files: conf/app.yml, nginx.conf
```

Observations written by the collector or by a repair don't count.

## Policy file

The helper and the vigia read the same root-owned policy, `/etc/agentring/vigia-repair.json`.
`install.sh` writes it once with your `AGENTRING_USER` and its home directory; after that it is yours
to edit:

```json
{
  "run_as": "agentring",
  "projects_dir": "/home/agentring",
  "protected": {
    "units": ["my-database", "backup-.*"],
    "containers": ["password-manager", "auth-.*"],
    "paths": ["/home/agentring/password-manager", "/home/agentring/auth-server"]
  }
}
```

- `run_as`: the unprivileged user that runs `docker compose config` when the compose file is owned by
  root. It cannot be `root`.
- `projects_dir`: projects live in its direct subfolders. Compose projects under
  `/etc/dokploy/compose/<name>/code` are also recognised.
- `protected.units` and `protected.containers`: regular expressions matched against the whole name
  (units without `.service`).
- `protected.paths`: absolute path prefixes that a repair may not read or change. Use them for
  projects that hold credentials for everything else.

Every key is optional. Entries are **added** to the built-in lists; the file can never remove one:

- units: `agentring-vigia`, `vigia-repair.*`, `cerebro`, `cloudflared.*`, `dokploy.*`, `docker`,
  `containerd`, `ssh`, `sshd`, `systemd-.*`, `networking`, `NetworkManager`;
- containers: `agentring-vigia`, `cerebro`, `mcp-memory`, `cloudflared.*`, `dokploy.*`, `traefik.*`,
  `.*-traefik`;
- paths: the checkout's `vigia`, `deploy` and `data` folders, and `/etc/dokploy/compose/authelia-*`
  and `lldap-*`.

A missing file means the defaults (`run_as` `agentring`, `projects_dir` `/home/agentring`). A
malformed file fails closed: the vigia refuses to start, and the helper answers every request with
an error saying the policy is invalid. The helper only ever reads the root-owned file, so the vigia
cannot loosen what it allows. Changes take effect on the next helper connection; restart the vigia
too so its guard reads them.

Rules about your setup that Claude should follow (for example "services bind to 192.168.1.10, never
localhost") go in a text file named by `VIGIA_REPAIR_RULES_FILE`. They are added to the repair prompt
and grant no permissions.

## compose_up and the validator

`compose_up` takes a container. The service, project and files come from Docker's compose labels,
not from the model. The command is always:

```text
docker compose ... up -d --no-deps --no-build --pull never <service>
```

`--pull missing` is used only when the image tag changed.

The validator runs in the helper and compares two outputs of `docker compose config`, with anchors,
overrides and variables already resolved:

1. **Baseline:** the configuration that is running. Compose's config hash ties it to the live
   container. If the file on disk does not match what runs, the change is refused and you decide.
2. **Candidate:** the change, applied to a temporary copy. `config` runs as the file's owner, never as
   root, so `env_file: /etc/shadow` fails instead of printing the file.
3. **Rule:** a list of allowed keys, not of forbidden ones. Everything else in the project must stay
   identical.

It runs when editing and again when applying, because a changed `.env` also changes the result. If
the service does not come up healthy within 60 seconds, the helper restores the files and brings the
previous version back.

Projects deployed by a platform that regenerates the compose file (Dokploy, for example) keep the fix
only until the next redeploy. Containers without compose labels are refused.

## set_env_var

Write-only. The helper finds the file from the compose labels or from `systemctl show`, and refuses a
file shared between projects or units, such as the agentring `.env`. The answer is the same whether
or not the value changed. The variable must already exist in the file exactly once.

If the value is a secret, Claude leaves `value` out. You type it on the phone and it goes to the
helper without passing through Claude, the incident log or the logs.

## Approvals

Only a signature authorizes. An answer to `ask_user` is text that Claude reads, as is anything you
say on a call.

1. The tool call stops. The vigia stores the action as JSON and sends only a link with its id
   (`<VIGIA_PUBLIC_URL>/aprobar/<id>`).
2. The phone takes the id from the link and fetches the action from the vigia address set by hand in
   the app's settings, never from the address in the message.
3. It shows the verb and the arguments as they are, apart from anything Claude wrote.
4. With Face ID it signs `vigia-approval-v1\n<decision>\n<sha256 of the JSON>\n<sha256 of the value>`.
5. The vigia verifies the signature. For `compose_apply`, `compose_up` and `set_env_var` the helper
   verifies it again against what it is about to run: single use, expiring after
   `VIGIA_APPROVAL_TTL_S` (default 30 minutes).

Injected text cannot approve itself, because the private key is not on the server. Neither
`VIGIA_API_KEY` nor the relay's tokens can sign. Restarting a P1 service and editing outside
`editable_files` are verified by the vigia only, since only it knows those lists.

**Browser approval page.** If root sets `"allow_access_page": true` in `approvers.json`,
`/aprobar/:id` lets you decide from a browser behind Cloudflare Access. It requires your email in
`VIGIA_ALLOWED_USERS` and an Access session less than 15 minutes old. It is weaker than the phone: no
per-action biometrics, and the helper trusts the vigia's word for it.

### Enroll a phone

There is no API for this on purpose: anything the vigia could do, an injected prompt could ask for.
You need root on the server.

1. In the app: Settings, Repair approvals, enter the vigia's public address, then Create approval
   key.
2. Copy the public key.
3. On the server: `sudo vigia-approver add '<public key>' "My iPhone"`.
4. Compare the whole fingerprint it prints with the one in the app, and type `match`.

`sudo vigia-approver list` shows the enrolled phones; `sudo vigia-approver remove <id>` removes one.
Adding a face to Face ID invalidates the key, and you have to enroll again.

## What the `vigia` user protects

With repairs enabled the vigia runs as its own `vigia` user, from a root-owned copy in
`/opt/agentring-vigia`, with its data in `/var/lib/vigia` and its settings in
`/etc/agentring/vigia.env`.

**It protects against** another agentring service being compromised: that service can't read the
Anthropic key, change the vigia's code or the helper, edit the approvers list, or connect to the
helper's socket.

**It does not protect against** a compromised vigia. `vigia` is still in the `docker` group, which is
equivalent to root (`docker run -v /:/host`). Whoever takes over the vigia process takes the server,
helper or not. The signature checks protect against mistakes and prompt injection, not against that.
To close the gap, put a read-only Docker API proxy in front of the socket, point
`VIGIA_DOCKER_SOCKET` at it, and remove `docker` from the unit's `SupplementaryGroups`.

The other agentring services can still write to their own projects, including changing a file before
a repair reads it. The helper does not follow links, and the validator refuses a compose file that
does not match what runs.

## Budget

Limits are `repairBudgetUsd` (per repair) and `monthlyBudgetUsd` in the calendar settings, read on
every turn. Before each turn the worst case is booked; if the process dies or the stream breaks,
that worst case counts as spent. `GET /v1/status` shows the month's spending under `repair`.

## Enable repairs

1. In `.env`:

   ```sh
   VIGIA_REPAIR_ENABLED=true
   ANTHROPIC_API_KEY_FILE=/etc/agentring/anthropic-api-key
   VIGIA_PUBLIC_URL=https://vigia.example.com
   VIGIA_ALLOWED_USERS=you@example.com
   ```

   Upload it with `deploy/native/push-env.sh`. Never put the key itself in `.env`: the relay and the
   voice agent read that file too.

2. Run `install.sh`:

   ```sh
   sudo /home/agentring/agentring-ios/deploy/native/install.sh
   ```

   The first run creates the `vigia` user and group and `/etc/agentring`, then stops if the key file
   is missing and prints the command that stores it as `root:vigia` with mode 0440. Run that command,
   paste the key, and run `install.sh` again. If the file exists with other ownership or mode, it
   prints the `chown` and `chmod` that fix it.

   With the key in place it copies the vigia's data to `/var/lib/vigia` (once), writes
   `/etc/agentring/vigia.env`, copies every file a `*_FILE` variable points to into
   `/etc/agentring/vigia/` (files already under `/etc/agentring` stay where they are), writes the
   policy file if it does not exist, and installs the helper, the socket and the drop-in. After
   changing `.env` or one of those files, run `install.sh` again to refresh the copies.

3. Review `/etc/agentring/vigia-repair.json` and add your own protected units, containers and paths.

4. Check the helper (needs `socat`):

   ```sh
   systemctl status vigia-repair.socket agentring-vigia
   echo '{"verb":"docker_ps","args":{}}' | sudo -u vigia socat - UNIX-CONNECT:/run/vigia-repair.sock
   curl -s -H "Authorization: Bearer <VIGIA_API_KEY>" http://192.168.1.10:8097/v1/status | jq .repair
   ```

   `enabled` must be `true`; otherwise `disabled_reason` says why.

5. If you publish the vigia through Cloudflare Access, add a Bypass policy for `/v1/approvals/*` and
   `/v1/incidents/*/answer` on `vigia.example.com`: the app has no Access session and these routes
   check their own signature or key. Keep `/aprobar/*` behind Access.

6. Enroll your phone (see above).

7. Set low limits in the calendar settings for the first tests.

To turn repairs off again, set `VIGIA_REPAIR_ENABLED=false` and run `install.sh`. The vigia goes back
to the agentring user and its old data in `data/vigia`; what it wrote meanwhile stays in
`/var/lib/vigia`.

## First test

1. Start a throwaway container with compose, for example `vigia-canary`, register it in the cerebro as
   a P3 service with a LAN health check URL, and check that the vigia sees it.
2. Stop it with `docker stop` and wait for the incident to open.
3. Ask for the repair:

   ```sh
   curl -s -X POST -H "Authorization: Bearer <VIGIA_API_KEY>" -H 'content-type: application/json' \
     -d '{"note":"test: start the container"}' http://192.168.1.10:8097/v1/incidents/<id>/repair
   ```

4. Check that the result is `repaired`, that the report lists `restart_container vigia-canary`, and
   that `month_spent_usd` in `/v1/status` matches the report. From the second turn on,
   `month_tokens.cache_read` should grow.
5. For the signed path, ask for a compose change such as `raise mem_limit to 256m and apply it`. The
   phone should receive two approvals, one for `edit_compose` and one for `compose_up`.
6. Remove the canary.

If the incident log shows cache diagnostic lines with `*_changed`, they say where the prompt prefix
diverged between turns. `VIGIA_REPAIR_CACHE_DIAGNOSTICS=off` turns them off.
