# Availability calendar

API under `/v1/calendar/*` and `/v1/availability/now`; web page at `/calendario/` (files in `vigia/web/`).
Database: `<VIGIA_DATA_DIR>/calendar.db`. Times are stored as wall-clock time in the calendar's time
zone (`VIGIA_TIMEZONE`, default `Europe/Madrid`, see `tz.ts`), so a 09:00 class stays at 09:00 across daylight saving changes.

From another module: `app.calendar.availability.decide(tier, at)` and `.record(outcome, at)`.

With `VIGIA_CALENDAR_ENABLED=false` the web page and the API are not mounted. The database still
opens: alerts follow the default rule and the repair budgets keep their stored values.

The page's language follows the vigía's `LANGUAGE`: the server sets `<html lang>` and `web/i18n.js`
holds both dictionaries.

## Authentication

The API is never open. Without `VIGIA_API_KEY` or Access configured it answers 503 to everything.

| Variable | Purpose |
|---|---|
| `VIGIA_API_KEY` | machine clients: `Authorization: Bearer <key>` |
| `VIGIA_ACCESS_TEAM` | Cloudflare Access team (`your-team`) |
| `VIGIA_ACCESS_AUD` | AUD of this host's Access application |
| `VIGIA_ALLOWED_USERS` | optional, allowed emails (comma-separated list) |

A typical path is your public hostname, Cloudflare Access (with any identity provider), a Cloudflare
tunnel and the vigía. Access adds the `Cf-Access-Jwt-Assertion` header to every request:

1. The vigía verifies that JWT on every request: RS256 signature against the team's keys, `aud`, `iss` and `exp`. The keys are kept in memory and fetched again when an unknown `kid` arrives.
2. The identity is the JWT's `email` claim. No unsigned header counts, because anyone on the LAN can reach `HOST:VIGIA_PORT` and write one.
3. Without `VIGIA_ACCESS_TEAM` and `VIGIA_ACCESS_AUD` the JWT path is off.
4. If the keys cannot be fetched, it answers 503. A malformed, expired or foreign token gets 401; a valid token outside `VIGIA_ALLOWED_USERS` gets 403, and the email is logged.
5. Writes that arrive with a cross-origin `Sec-Fetch-Site` are refused: the Access cookie travels on its own, and this keeps another site from writing to your calendar. The API also accepts only `application/json`.

The page itself (`/calendario/`) carries no data: it is static files with a strict CSP. The data always comes from the authenticated API.

The webhooks (`/v1/hooks/*`) and `/v1/incidents`, `/v1/status` and `/v1/brain` do not use this JWT: they keep requiring their own secret on the public host too.

## Decisions

- A fixed block always has a recurrence and a variable block never does: one-off events go in variable.
- Variable beats fixed even when it is less strict: a variable "normal" is a cancelled class.
  Between two blocks of the same calendar the stricter one wins.
- "Until tomorrow" in the quick status ends at 08:00 the next day.
- Statistics: 30-minute slots per weekday, each sample loses half its weight every 4 weeks, and a
  slot counts once it has 3 samples and an accumulated weight of 1.5. `called_back` counts as
  reachable.
- Suggestions only propose: a pattern needs 3 busy weeks out of the last 8 and at most a third of
  weeks in which you answered. Once accepted, it is created as "important only" so a P1 still calls.
