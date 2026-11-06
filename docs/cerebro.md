# Cerebro: the knowledge graph of your infrastructure

The cerebro is one place that knows which services, containers, systemd units, URLs, tunnels,
databases and DNS records you run, and how they depend on each other. The vigía and the Claude
repair agent read it; you and your coding agent keep it up to date with `cerebro/bin/cerebro`.

## Why it exists

When something fails, most of the work is finding out what it is: which project owns a container,
which database it uses, which tunnel publishes it, how it is checked and restarted. Without a map,
an agent has to explore the server to learn that every time, and exploring costs tokens.

With the cerebro:

1. The vigía knows which service a failing container belongs to, what else goes down with it, and
   how urgent that is.
2. The repair agent starts with a service sheet built from the graph (dependencies, impact, project
   folder, check and restart commands) and can look up more with its `cerebro_search` and
   `cerebro_read` tools. For a project it already knows the tunnel, the database and the web app,
   so it goes straight to the fault instead of rediscovering the setup.
3. When a repair or an incident ends, a dated summary is written back to the affected service, so
   "what happened to this last time" is one lookup.
4. When a coding agent sets up, moves or retires a project, it registers the change with the CLI
   (see `cerebro/SKILL.md`), so the graph stays current without a full rescan.

## 1. Model

Three pieces, the same ones mcp-memory uses:

- **Entities**: unique name, type and observations.
- **Relations**: directed, from a source to a target, with a type.
- **Observations**: facts with a date and a source (`collector`, `manual` or `incident`).

### Node types

Service nodes use the bare name. Everything else has a prefix so names do not collide: the
container `grafana` and the service `grafana` are two different nodes.

| Type | Name | Example |
|---|---|---|
| `host` | bare | `proxmox`, `nas`, `gateway` |
| `vm` | bare | `server`, `media-vm` |
| `service` | bare | `myapp`, `myapp-supabase-db`, `internet-wan` |
| `container` | `container:` | `container:eager_turing` |
| `systemd_unit` | `unit:` | `unit:myapp.service` |
| `database` | `db:` | `db:postgresql@18-main/myapp` |
| `url` | the URL, or `wan:` for a port forward | `https://myapp.example.com`, `wan:51820/udp` |
| `dns_record` | `dns:` | `dns:myapp.example.com` |
| `tunnel_route` | `route:` | `route:main-tunnel/myapp.example.com` |
| `project` | `project:` | `project:myapp` |

A service is something that can go down and that you care about. Each compose service is a
separate service, because `myapp-supabase-db` can be P1 while its `imgproxy` is not. The project
ties them together.

### Relation types

| Relation | Reads as | Example |
|---|---|---|
| `runs_on` | A runs on B | `myapp-supabase-db` on `docker`, `docker` on `server`, `server` on `proxmox` |
| `depends_on` | A stops working if B goes down | `myapp-supabase-rest` on `myapp-supabase-db` |
| `exposed_by` | A is reached through B | a service through a URL, a URL through a tunnel route and a DNS record |
| `part_of` | A is a piece of B | a container of a service, a service of a project |
| `stores_data_in` | A keeps its data in B | `myapp` in `db:postgresql@18-main/myapp` |

Every relation says whether it is **inferred** and why. An inferred relation is a deduction, not
something read from configuration.

### Required facts

Observations of the form `key: value`, with one current value per key.

| Key | Purpose | Set by |
|---|---|---|
| `tier` | P1, P2 or P3 | your rules, or you |
| `tier_source` | `rule`, `proposed` or `user` | the system |
| `owner_project` | owning project | collector or by hand |
| `check` | how to check it | collector or by hand |
| `restart` | how to restart it | collector or by hand |
| `repo_path` | project folder | collector or by hand |
| `note: ...` | free notes, any number | anyone |

There are also context keys: `kind`, `status`, `monitored`, `image`, `compose_project`, `ports`,
`points_to`, `protected_by` and `uncertain`. With `monitored: false` the vigía should not alert
(one-shot jobs, disabled units, stopped VMs). `uncertain` records what still needs confirming.

A repair may only edit files inside the service's `repo_path`, and only those listed in an
`editable_files` fact written by hand. The collector never writes that fact.

### Incidents

An incident is a dated observation on the affected service, with source `incident`:

```
2026-11-02: incident inc-2026-11-02-001, 4 min. Disk full on myapp-supabase-db. Restarted after cleanup.
```

The vigía writes it with `remember()`. The full record stays in the vigía's log; the cerebro keeps
the summary and the id.

### No secrets

Environment variable values, tokens, passwords and keys are never stored. This is enforced twice:

- **When collecting**: from Docker only the variable names that hint at a dependency get through.
  Their values, the command line (where the `cloudflared` token lives) and labels unrelated to
  compose are dropped in `sanitizeContainer`. From `.env` files only names are read.
- **When writing**: every write goes through a filter that rejects anything that looks like a
  secret, such as a JWT, a private key, a URL with credentials or `password=...`. Naming a variable
  is allowed; giving its value is not.

## 2. Priorities

Each service, host and VM has a tier. The tier decides how the vigía tells you about a failure.

### Where they live

Tiers come from the `tiers` array in `cerebro/rules.json`. Start from the example:

```sh
cp cerebro/rules.example.json cerebro/rules.json
```

`rules.json` and the collected data (`cerebro/raw/`, `cerebro/snapshot/`, `cerebro/export/`,
`cerebro/REVISION.md`) are git-ignored, because together they are a full map of your network. If
`rules.json` is missing, `cerebro collect` warns and uses `rules.example.json`.

Each rule matches by `name` (a glob on the node name, `*` is the only wildcard) or by `url` (an
exact hostname: the rule applies to the service exposed at that hostname). The first rule that
matches wins:

```json
"tiers": [
  { "name": "proxmox", "tier": "P1" },
  { "name": "server", "tier": "P1" },
  { "name": "cloudflared-*", "tier": "P1" },
  { "name": "myapp-supabase-db", "tier": "P1" },
  { "name": "myapp", "tier": "P2" },
  { "name": "demo*", "tier": "P3", "note": "Test project: it can wait for the daily digest." },
  { "url": "status.example.com", "tier": "P3" },
  { "name": "grafana", "tier": "P2", "proposed": true }
]
```

A service no rule matches gets a proposed P2 (`tier_source: proposed`), listed in
`cerebro/REVISION.md` for you to review. `"proposed": true` on a rule does the same with the tier
you chose. If you set a tier by hand (`cerebro update myapp --tier P1`), it becomes
`tier_source: user` and the collector no longer touches it.

### What each tier does

The decision combines the tier with the **rule in force** from the availability calendar
(`vigia/src/calendar/`): `normal`, `important_only` or `do_not_disturb`. The rule in force is the
active calendar block's rule; a variable block beats a fixed one, and between blocks of the same
calendar the stricter rule wins. With no active block, the default rule from the calendar settings
applies. "Busy, I'll call back" in the quick status creates a variable `do_not_disturb` block.

- **P1**: urgent call. Answer-rate statistics never hold it back. Only a `do_not_disturb` rule in
  force stops the call, and then you get a message and an email instead ("myapp is down, call me
  when you can.").
- **P2**: a normal call, only when the rule in force is `normal` and either there is no history for
  that 30-minute weekday slot yet or your answer rate in it is above the threshold (default 40 %,
  set in the calendar settings). Otherwise a message and an email.
- **P3**: no call and no message at the time. It goes into the daily digest, sent at
  `VIGIA_DIGEST_HOUR` (default 8) as one email and a short message.

A slot counts as having history once it has 3 samples; older samples lose half their weight every
4 weeks.

An incident's tier is the highest tier of everything it takes down, so a P3 container that breaks a
P1 service raises a P1 incident. A failing resource that is not in the graph counts as P2: an
unknown failure still alerts.

## 3. Building it

### Files

| Path | What |
|---|---|
| `cerebro/rules.json` | What cannot be read anywhere: project aliases, tier rules, owners of addresses and hostnames. Copy of `rules.example.json`, git-ignored |
| `cerebro/raw/external.json` | Inventory from outside the host: physical hosts, Proxmox VMs, Cloudflare tunnels, DNS records, Access-protected hostnames, port forwards, `wanAddress` and `hostAddress` (the LAN address of the collected host) |
| `cerebro/raw/local.json` | Inventory of the host itself: containers, units, listeners, databases, project folders |
| `cerebro/snapshot/*.jsonl` | The reviewable graph: entities, observations and relations, one sorted JSON per line |
| `cerebro/REVISION.md` | Generated review page: tiers, open questions and inferences |
| `cerebro/export/mcp-memory.json` | The same graph in mcp-memory's format, generated |
| `cerebro/SKILL.md` | Instructions for a coding agent |

The format of both raw files is `ExternalInventory` and `LocalInventory` in
`vigia/src/brain/collect/types.ts`. Everything in them is already sanitized: names, never secret values.

### Collecting

```sh
cerebro/bin/cerebro collect           # rebuild from raw/external.json and raw/local.json, anywhere
cerebro/bin/cerebro collect --local   # on the server: read the host live instead of raw/local.json
```

`--local` reads Docker, systemd, listening ports, PostgreSQL databases and the project folders, and
needs Docker access and sudo (for `ss` and `psql` as `postgres`). If one source fails the whole run
aborts, so nothing is marked as gone by mistake. The external inventory always comes from
`raw/external.json`, because reading Cloudflare, the gateway and Proxmox from the server would mean
giving it those credentials.

`CEREBRO_DIR` points the CLI at another folder, which is how you collect into a copy and compare.

### Rules file keys

All keys from the `Rules` type in `vigia/src/brain/collect/types.ts`:

| Key | What |
|---|---|
| `projectAliases` | compose project or service name to project name (`"docker": "infrastructure"`) |
| `ignoreDirs` | folders under the projects directory that are not projects |
| `tiers` | tier rules, see above |
| `addressOwners` | `ip:port` or bare `ip` to the node behind it |
| `hostnameOwners` | hostname to the service behind it, for hosts the collector cannot trace |
| `serviceDatabases` | service to its database in the host PostgreSQL cluster |
| `extraUnits` | host units to track beyond those in `/etc/systemd/system` |
| `extraRelations` | relations to add, always marked as inferred, with `evidence` |
| `notes`, `uncertain` | notes and open questions to attach to nodes |
| `hostName` | graph name of the collected host; `VIGIA_HOST_NAME` wins over it, the collected hostname comes after, `server` last |
| `hostVmid` | Proxmox VM id of the collected host, when its VM has another name |
| `wanNode` | node for the internet link, default `internet-wan` |
| `gatewayNode` | node for the router, default `gateway` |

Hosts, VMs, the internet link and the host's Docker belong to the project `infrastructure`.

### Refreshing

The collector is read-only, and when it refreshes:

- What you wrote by hand always wins.
- What disappears is marked `status: gone`, not deleted. You delete it with `cerebro remove`.
- If nothing changed, there is no diff.

There is no daily timer, on purpose. Applied blindly, a refresh can lose data:

- Without root it cannot read the projects' `.env` files, so relations inferred from variable
  names disappear without a warning.
- `collect --local` does not gather database roles or git remotes, so notes added from them by
  hand are not refreshed.
- `raw/external.json` is a fixed file: new tunnel routes appear only after you regenerate it.
- It records whatever is running at that moment, throwaway containers included, and what enters is
  not deleted.

To refresh, run it on a copy with `CEREBRO_DIR`, review the diff and apply by hand.

## 4. Storage

Everything goes through the `GraphStore` interface (`vigia/src/brain/store.ts`); only
`open-store.ts` picks the implementation. There are two:

- **SQLite** (`sqlite-store.ts`): `node:sqlite`, no extra dependency, in
  `<VIGIA_DATA_DIR>/cerebro.db`. It uses FTS5 when the runtime has it and falls back to `LIKE`
  otherwise.
- **mcp-memory** (`mcp-memory-store.ts`): speaks MCP Streamable HTTP. It is used when
  `CEREBRO_MCP_URL` is set, with the token in `CEREBRO_MCP_TOKEN_FILE` (read at each start) or
  `CEREBRO_MCP_TOKEN`.

`CEREBRO_SNAPSHOT_DIR` seeds an empty store from the snapshot files. `CEREBRO_ENABLED=false` turns
the graph off: every failure stands alone as P2 and repairs have no project to act on.

mcp-memory stores no dates on observations and no extra data on relations, so the adapter puts them
inside plain observations that anyone can read:

```
[2026-11-02 collector] tier: P1
relation_meta: {"to":"myapp-supabase-db","type":"depends_on","inferred":true,"evidence":"env name PGRST_DB_URI and shared network","source":"collector"}
```

Anything written straight through MCP without that format reads as an undated manual fact. Other
differences from SQLite:

- **No transactions**: if a write fails halfway, what was written stays.
- **No type changes**: `upsert_entities` only sets the type on creation, so the adapter refuses.
- **Import only adds**: other clients write to mcp-memory too, and replacing would delete their nodes.

**Impact does not use mcp-memory's traversal**, which follows relations both ways and would list an
app's database as affected when the app goes down. `impactOf` asks for the relations with a filter
and walks one direction itself, in either store.

## 5. How impact is computed

`impactOf` starts from the service and walks `depends_on` and `runs_on` backwards. `runs_on` is
needed so that when the server goes down, everything on it shows up.

A service published through the tunnel depends on it: if `cloudflared-main` goes down the service
is still running, but nobody outside can reach it. So **impact means "stops working or stops being
reachable from outside"**. Hosts and VMs do not depend on the tunnel; otherwise a tunnel outage
would take down Proxmox on paper.

## 6. API

Every route is under `/v1/brain` and requires `Authorization: Bearer $VIGIA_BRAIN_TOKEN`, reads
included, because the graph is a map of your whole infrastructure. Without a token configured they
answer 503.

| Method and route | What it does |
|---|---|
| `GET /search?q=` | Searches services and nodes |
| `GET /service/:name` | Detail of a node and its owning service |
| `GET /impact/:name` | What goes down if this goes down |
| `GET /path?from=&to=` | Path between two nodes |
| `POST /nodes` | Creates or edits a node |
| `DELETE /nodes/:name` | Deletes a node |
| `POST /relations` | Creates a relation |
| `DELETE /relations?from=&to=&type=` | Deletes a relation |
| `POST /remember` | Adds a dated fact |

## 7. Known limits

- **Dependencies that leave no trace are missing.** Inference uses only compose labels, shared
  networks and variable names. Two containers on the same network with no hint in a variable name
  are not linked, so one outage does not look like it drags the whole stack down.
- **Variable names do not say the target.** `SUPABASE_URL` in `myapp` is assumed to point to
  `myapp-supabase` because of the project name.
- **The host PostgreSQL cluster is assumed to be `postgresql@18-main` and the hypervisor node
  `proxmox`.** Both names are constants in `build.ts`.
- **Uptime Kuma monitors are not collected.**

## 8. mcp-memory notes

Checked against mcp-memory 5.2.1. Install and maintenance: [`deploy-native.md`](deploy-native.md),
section "Cerebro (mcp-memory)". Its tools do not all behave as `tools.json` says:

| Tool | What it really does |
|---|---|
| `search_nodes` | Passes the query to FTS5 as is and answers `[]` when the syntax fails: `myapp-supabase-db` without quotes finds nothing, `"myapp-supabase-db"` does. Returns no relations |
| `describe_entity` | Returns only name, type and observations: no relations, neighbours or degree |
| `open_nodes` | Returns the relations of the requested nodes: this is the reading tool |
| `add_observations` | Does not drop duplicates |
| `upsert_entities` | Drops duplicate observations, but creates no relations and does change the type of an existing entity |
| `read_graph`, `search_relations` | Cut off at 1000 results. `search_relations` has no paging |

**Do not delete entities without a reason.** After an entity is deleted, `search_nodes` no longer
finds by name any word of that name, even if the entity is created again: deleting
`container:two` leaves `container` answering `[]`. The delete in `name_fts` is sent with empty
text and no tool rebuilds the index; the only way out is restoring an export into a new database.
Mark what disappeared with `status: gone`, as the collector does.

`McpMemoryStore.search` does not depend on this: it matches names itself with `read_graph` and adds
whatever `search_nodes` finds in observations.
