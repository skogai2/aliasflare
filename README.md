# skogmail

Headless Cloudflare Email Routing alias, verification code, reverse-reply, and MCP platform built with TypeScript, `cf`, `wrangler`, `mise`, and `usage`.

## Overview

`skogmail` runs as a single Cloudflare Worker backed by D1 and Email Routing:

- **Inbound email (`email` handler):** Catch-all routing receives mail for any address on configured `DOMAIN` zones, auto-creates aliases (unless `AUTO_CREATE=false`), blocks disabled aliases, strips tracking pixels (`BLOCK_TRACKERS=true`), extracts 4–8 digit verification/OTP codes (`CODE_IN_SUBJECT=true`), tags forwarded mail with an informational banner (`BANNER=true`), and sets `Reply-To: reply+<token>@<domain>` for anonymous replies.
- **Reverse-alias replies:** Replies from `DESTINATION` to `reply+<token>@<domain>` verify SPF/DKIM/DMARC, scrub the real `DESTINATION` address from text/HTML, clean `[code]` prefixes from subjects, and send back out as the alias via Resend (`RESEND_API_KEY`) or Cloudflare Email Sending (`EMAIL`).
- **Headless HTTP API (`/api/*`) & MCP (`/mcp`):** Authenticated JSON REST API and Streamable HTTP JSON-RPC 2.0 MCP server (`2025-06-18`) for managing aliases, reading recent messages, fetching verification codes, and sending outbound alias mail.
- **Cloudflare operations (`mise-tasks/`):** Standalone `cf` + `wrangler` + `jq` automation for Email Routing DNS, rules, catch-alls, destination addresses, Cloudflare Access setup, D1 migrations/queries, secrets, builds, deploys, log tailing, and headless CLI mail control.

## Quick Start

```bash
mise trust
npm install
cp .dev.vars.example .dev.vars   # sets ACCESS_MODE=none for local dev
mise run check                   # fmt, bash -n, usage lint, tsc, node --test, cf deploy --dry-run
mise run dev                     # starts local Worker dev server via cf dev
```

In another shell (targeting local dev):

```bash
export SKOGMAIL_URL=http://127.0.0.1:8787
mise run mail:health --deep
mise run mail:create --note github --domain skogai.se
mise run mail:aliases
```

## Authentication (Cloudflare Access)

Production deploys default to `ACCESS_MODE=enforce` in `cloudflare.config.ts` and validate `Cf-Access-Jwt-Assertion` RS256 JWTs against `https://<ACCESS_TEAM_DOMAIN>/cdn-cgi/access/certs`:

- `ACCESS_MODE=enforce` (default): requires non-empty `ACCESS_AUD` and fails closed (`500`) if misconfigured.
- `ACCESS_MODE=none`: local development only (set in `.dev.vars.example`).
- Only `GET /health` is unauthenticated (for shallow uptime checks); `/`, `/api/*`, and `/mcp` require a valid Access JWT when `ACCESS_MODE=enforce`.

For headless CLI or MCP requests against `https://mail.skogai.se`:

```bash
export CF_ACCESS_CLIENT_ID="..."
export CF_ACCESS_CLIENT_SECRET="..."
# or:
export CF_ACCESS_JWT="$(cloudflared access token -app=https://mail.skogai.se)"
```

## HTTP & MCP Endpoints

| Endpoint | Method | Auth | Purpose |
| --- | --- | --- | --- |
| `/health` | `GET` | Public | Shallow liveness check |
| `/` | `GET` | Access | Service metadata & auth identity JSON |
| `/api/health` | `GET` | Access | D1 ping + config + stats |
| `/api/config` | `GET` | Access | Active Worker configuration & stats |
| `/api/aliases` | `GET`, `POST` | Access | List (`?q=&limit=`) or create aliases |
| `/api/aliases/:id` | `PATCH`, `DELETE` | Access | Update (`enabled`, `note`) or delete alias |
| `/api/messages` | `GET` | Access | List message logs (`?alias=&alias_id=&limit=`) |
| `/api/code` | `GET` | Access | Latest OTP code (`?alias=&since=`) |
| `/api/send` | `POST` | Access | Send email from an enabled alias |
| `/mcp` | `POST`, `DELETE` | Access | Streamable HTTP MCP server |

MCP tools exposed on `/mcp`:

- `create_alias`
- `list_aliases`
- `set_alias_enabled`
- `get_latest_code`
- `recent_messages`
- `send_from_alias`

## Task Reference

Every mutating task defaults to `--dry-run` (or previews the HTTP call) unless `--apply` is passed. Pass `--json` to structured tasks for machine-readable output.

### Build, Test, Deploy & Logs

| Task | Description |
| --- | --- |
| `mise run check` | Verify `mise.toml`, `cf 1.0.0-rc.2`, shell syntax, `usage lint`, `tsc --noEmit`, `node --test`, and `cf deploy --dry-run` |
| `mise run typecheck` | Run `tsc --noEmit` |
| `mise run test` | Run `node --test test/*.test.ts` |
| `mise run dev` | Run local Worker dev server (`cf dev`) |
| `mise run build` | Build Worker bundle (`cf build`) |
| `mise run deploy` | Deploy Worker (`--dry-run` unless `--apply`) |
| `mise run tail` | Tail live Worker logs (`wrangler tail skogmail`) |
| `mise run types` | Generate runtime binding types (`cf workers types`) |

### Database (`D1`)

| Task | Description |
| --- | --- |
| `mise run db:status` | Show D1 database info, pending migrations, and table row counts |
| `mise run db:migrate` | Apply `migrations/` (`--dry-run` unless `--apply`; supports `--local`) |
| `mise run db:query "<sql>"` | Run SQL query (`--local`, `--json`) |

### Secrets & Cloudflare Access

| Task | Description |
| --- | --- |
| `mise run secrets:list` | List Worker secrets bound to `skogmail` |
| `mise run secrets:rm <name>` | Delete Worker secret (`--dry-run` unless `--apply`) |
| `mise run access:setup [domain]` | Create or update Access app (`mail.skogai.se`; `--policy` / `--emails`, `--dry-run` unless `--apply`) |

### Email Routing

| Task | Description |
| --- | --- |
| `mise run routing:status [zone]` | Show Email Routing status, catch-all target, rule counts, and DNS issues |
| `mise run routing:dns <zone>` | Check required MX/SPF/DKIM records (`--sync` creates missing, `--apply` commits) |
| `mise run routing:addresses` | List verified & pending Email Routing destination addresses |
| `mise run routing:rules [zone]` | List custom Email Routing rules |
| `mise run routing:catchall <zone> <action> [value]` | Update catch-all rule (`worker`, `forward`, `drop`; `--dry-run` unless `--apply`) |
| `mise run routing:rule-add <zone> <address> <action> [value]` | Add literal rule (`--dry-run` unless `--apply`) |
| `mise run routing:rule-rm <zone> <id_or_address>` | Remove literal rule (`--dry-run` unless `--apply`) |

### Headless Mail CLI

| Task | Description |
| --- | --- |
| `mise run mail:health [--deep]` | Check `/health` or `/api/health` |
| `mise run mail:config` | Inspect `/api/config` |
| `mise run mail:aliases` | List aliases (`--query`, `--limit`) |
| `mise run mail:create` | Create alias (`--note`, `--local`, `--domain`, `--address`) |
| `mise run mail:toggle <id_or_address> <on\|off>` | Enable or disable an alias |
| `mise run mail:rm <id_or_address>` | Delete alias (`--dry-run` unless `--apply`) |
| `mise run mail:messages` | List recent messages (`--alias`, `--limit`) |
| `mise run mail:code` | Get latest OTP code (`--alias`, `--since`) |
| `mise run mail:send` | Send mail from an alias (`--alias`, `--to`, `--subject`, `--text`, `--apply`) |

## Live Cutover Sequence

When promoting this rewrite live on account `ae931e241550e8326149eeda10ada60d`:

1. Create the Access application and capture its `aud`:
   `mise run access:setup mail.skogai.se --policy "cloudflare skogix" --apply`
2. Set `ACCESS_AUD` in `cloudflare.config.ts` to the returned `aud`.
3. Deploy the Worker:
   `mise run deploy --apply`
4. Sync missing MX/SPF Email Routing DNS records on `skogai.se` (if ready to route `skogai.se`):
   `mise run routing:dns skogai.se --sync --apply`
5. Point Email Routing catch-alls from `aliasflare` to `skogmail`:
   `mise run routing:catchall skogsund.se worker skogmail --apply`
   `mise run routing:catchall skogai.se worker skogmail --apply`
6. Remove the legacy shared secret after verifying Access auth:
   `mise run secrets:rm ADMIN_TOKEN --apply`
