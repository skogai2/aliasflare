# AGENTS.md

## What This Repo Is

`skogmail` is a standalone Cloudflare mail platform Worker + operational CLI built with TypeScript, `cf`, `wrangler`, `mise`, and `usage`.

- Worker config: `cloudflare.config.ts`, `vite.config.ts`, `tsconfig.json`
- Worker runtime source: `src/` (`index.ts`, `auth.ts`, `api.ts`, `mcp.ts`, `email.ts`, `send.ts`, `service.ts`, `db.ts`, `util.ts`, `types.ts`)
- Unit & integration tests: `test/*.test.ts` (run directly on Node >=24 via `node --test`, SQLite-backed D1 mock in `test/helpers.ts`, real Web Crypto RS256 Access JWT tests)
- D1 schema migrations: `migrations/0001_init.sql` (live D1 database `aliasflare`, UUID `31aad04f-91ce-4a61-a80a-2227a7071d24`)
- Standalone shell tasks: `lib/cf.sh` and `mise-tasks/` (zero dependencies on sibling monorepo directories)

## Non-Negotiable Safety & Tooling Rules

- **`cf` pin:** `mise.toml` pins `"npm:cf" = "1.0.0-rc.2"` and `CLOUDFLARE_ACCOUNT_ID = "ae931e241550e8326149eeda10ada60d"` so user-global `cloudflare-cf` never shadows it and API calls never hit another account.
- **Dry-run by default:** Every mutating `mise` task (`deploy`, `db:migrate`, `secrets:rm`, `routing:dns --sync`, `routing:catchall`, `routing:rule-add`, `routing:rule-rm`, `access:setup`, `mail:rm`, `mail:send`) runs in `--dry-run` or preview mode unless `--apply` is explicitly passed. Never run `--apply` unless asked to mutate live state.
- **D1 compatibility:** Preserve existing tables/columns (`aliases`, `contacts`, `messages`) in `migrations/0001_init.sql`. Any future schema change belongs in `migrations/0002_*.sql` with backwards-compatible queries.
- **Auth fail-closed:** Keep `ACCESS_MODE=enforce` in `cloudflare.config.ts`. Never allow `verifyAccessJwt` to bypass verification when `ACCESS_AUD` is empty unless `ACCESS_MODE=none` (local `.dev.vars` only).
- **TypeScript runtime rules:** Use explicit `.ts` extensions on relative imports, `import type` for type-only imports (`verbatimModuleSyntax`), and erasable TypeScript syntax (`erasableSyntaxOnly`) so both Vite/Workers builds and native `node --test` work without extra transpilers.

## Verification Commands

- Full repo gate: `mise run check` (`mise fmt --check`, `cf 1.0.0-rc.2`, `bash -n`, executable bit check, `usage lint`, `tsc --noEmit`, `node --test test/*.test.ts`, `cf deploy --dry-run`)
- Typecheck only: `npm run typecheck`
- Tests only: `npm test`
