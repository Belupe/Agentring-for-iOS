---
name: cerebro
description: Knowledge graph of the infrastructure (hosts, VMs, services, containers, units, tunnels, DNS, databases). Read it before exploring a server to learn what exists, what something belongs to, or what goes down with it. Use it whenever you set up, move or retire a project or service, to register the change.
---

# Cerebro

The cerebro knows which services, containers, units, URLs and databases exist and how they depend
on each other. Read it before exploring: it costs nothing and saves going machine by machine. The
full model is in `docs/cerebro.md`.

Run every command from the root of the repository.

## Look things up

```sh
cerebro/bin/cerebro search grafana                     # searches names and observations
cerebro/bin/cerebro show myapp                         # facts, relations and how to restart it
cerebro/bin/cerebro show myapp.example.com             # also takes a container, unit, URL or hostname
cerebro/bin/cerebro impact myapp-supabase-db           # what goes down if this goes down
cerebro/bin/cerebro path myapp cloudflared-main        # how two things are connected
```

If the graph lives in mcp-memory and you have it as an MCP server, you can read with `search_nodes`
and `open_nodes`. For impact always use `cerebro impact`: mcp-memory's traversal follows relations
both ways and gives wrong results.

## Register changes

**When you set up, move or retire a project or service, register it in the same task, before you
call the task done.** An outdated graph is worse than none, because the vigía and the repair agent
trust it.

### New project

Each command rewrites `cerebro/snapshot/`, `cerebro/REVISION.md` and `cerebro/export/`. Example
with a native service that uses the host PostgreSQL cluster and is published through the tunnel:

```sh
cerebro/bin/cerebro add project:myapp --type project --repo /home/agentring/myapp

cerebro/bin/cerebro add unit:myapp.service --type systemd_unit

cerebro/bin/cerebro add https://myapp.example.com --type url

cerebro/bin/cerebro add db:postgresql@18-main/myapp --type database --part-of postgresql@18-main

cerebro/bin/cerebro add myapp --type service \
  --kind systemd \
  --owner myapp \
  --check "curl -fsS http://192.168.1.10:8950/health" \
  --restart "sudo systemctl restart myapp.service" \
  --repo /home/agentring/myapp \
  --runs-on server \
  --part-of project:myapp \
  --stores-in db:postgresql@18-main/myapp \
  --depends-on cloudflared-main \
  --exposed-by https://myapp.example.com \
  --note "Sends notices by email through the SMTP relay"

cerebro/bin/cerebro link unit:myapp.service part_of myapp
```

Rules:

- **Names**: services use the bare name. Everything else has a prefix: `container:`, `unit:`,
  `db:`, `project:`. URLs are written in full.
- **Containers**: add `container:<name>` with `--type container` and link it with
  `link container:<name> part_of <service>`. Give the service `--runs-on docker`.
- **Databases**: use `--stores-in db:<node>`. The CLI also adds `depends_on` to the service that
  owns that database. Every target of a relation must already exist, so add the `db:` node first if
  `show` does not find it.
- **Published through a tunnel**: add `--depends-on cloudflared-main` (or the tunnel's service).
  Without it, a tunnel outage would not include this service.
- **Tier**: do not set `--tier` on your own. Without it the service gets a proposed P2 for the
  operator to review. Set it only when the operator told you to, because `--tier` records it as
  their decision and the collector will no longer change it.
- **Guesses**: if you deduce a dependency, add `--inferred --evidence "why"`. Do not present a
  deduction as a fact.

The command warns when a service is missing `tier`, `owner_project`, `check` or `restart`. Fix it.

### Changes

```sh
cerebro/bin/cerebro update myapp --restart "sudo systemctl restart myapp.service"  # corrects a fact
cerebro/bin/cerebro update myapp --note "Moved to PostgreSQL 18"                   # adds a note
cerebro/bin/cerebro update myapp --depends-on myapp-supabase-db                    # adds a relation
cerebro/bin/cerebro unlink myapp depends_on postgresql@18-main                     # removes a relation
cerebro/bin/cerebro remove myapp                                                   # removes a node and its relations
```

When you retire a project, also remove its `unit:`, `container:`, `route:`, `dns:`, URL and
`project:` nodes. Check which they are with `show` before removing.

### After registering

1. Check the result with `cerebro/bin/cerebro show myapp` and
   `cerebro/bin/cerebro impact postgresql@18-main`.
2. The snapshot files are git-ignored: they are a map of the operator's network and never go into
   a commit.
3. If there is a live store, apply the same change there:

```sh
# mcp-memory: repeat the same command with --mcp, especially update and remove
CEREBRO_MCP_TOKEN=... cerebro/bin/cerebro update myapp --note "..." --mcp "$CEREBRO_MCP_URL"

# New project in mcp-memory: import adds what is missing and deletes nothing
CEREBRO_MCP_TOKEN=... cerebro/bin/cerebro import --mcp "$CEREBRO_MCP_URL"

# The vigía's SQLite store, on the server: replaces everything except incidents
cerebro/bin/cerebro import --db /home/agentring/agentring-ios/data/vigia/cerebro.db
```

## Never

- **Never write secrets.** No tokens, passwords, keys or `.env` values. Naming a variable is fine
  (`uses DATABASE_URL`); giving its value is not. Writes reject them, but do not rely on that.
- **Never edit by hand** `cerebro/snapshot/`, `cerebro/REVISION.md` or `cerebro/export/`. They are
  CLI output.
- **Never change tiers** unless the operator asks. Tier rules live in `cerebro/rules.json`.

## Refresh from the real host

On the server, read-only. It writes the snapshot files, and what you set by hand is kept:

```sh
cerebro/bin/cerebro collect --local
```

If the rules or the files in `cerebro/raw/` change, rebuild from anywhere with
`cerebro/bin/cerebro collect`. To compare before applying, collect into a copy with
`CEREBRO_DIR=/path/to/copy`.

## mcp-memory pitfalls

- Quote names with hyphens in `search_nodes`: `"myapp-supabase-db"`. Without quotes the FTS5 search
  returns nothing.
- Do not delete entities from the live graph (`delete_entities`). A bug in mcp-memory 5.2.1 makes
  `search_nodes` stop finding any word of a deleted name, for good, even if you create it again. If
  a project goes away, mark it with an observation (`status: gone`).
- `upsert_entities` creates no relations; dependencies go through `create_relations`.
- `add_observations` does not deduplicate: read first, or use `upsert_entities`.
