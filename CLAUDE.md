# CLAUDE.md — mcp-yandex-direct

MCP server for the Yandex Direct API v5 (TypeScript, stdio). Tools wrap the JSON
services; `raw_request` is the escape hatch for everything without a dedicated tool.

## Commands

```bash
npm run dev        # run from source (tsx watch)
npm test           # unit tests, no network
npm run typecheck  # types for src + tests
npm run build      # emit dist/
npm run smoke      # live READ-ONLY calls (needs YANDEX_DIRECT_TOKEN)
npm run integration  # live e2e on the demo account: reads + create/read/delete of a draft ЕПК
                     # (needs E2E_ACCOUNT_LOGIN=askads-demo + that account's YANDEX_DIRECT_TOKEN)
```

More detail in [docs/DEVELOPMENT.md](docs/DEVELOPMENT.md). Tool list: [docs/TOOLS.md](docs/TOOLS.md).

## Architecture

- `src/client.ts` — HTTP client: timeout, retry/backoff, Units quota, `getAll` cursor pagination,
  report polling. Every request path (`call`/`callV4`/`report`) resolves the token through the
  `TokenStore` per request; a missing token raises `AuthRequiredError` before building the
  request, the retries and fetch. An authorization error (code 53) on a stored token triggers
  one silent refresh + replay per request — only when a refresh can succeed (see oauth.ts);
  otherwise it raises `AuthRequiredError` (log in again). A 53 under a `Client-Login` is
  `ClientAccessError`: Direct answers "no access to that client" with the same code. The
  `campaigns` and `adgroups` services go to `json/v501/` (`V501_SERVICES`): v5 reports a ЕПК as
  TEXT_CAMPAIGN (nothing for `Types=[UNIFIED_CAMPAIGN]`) and its groups as TEXT_AD_GROUP; every
  other service still uses v5. That table is only the default: the affected tools say so in
  their descriptions, and `raw_request` takes `apiVersion` to name the version explicitly. Ads
  stay on v5: a комбинаторное объявление answers as RESPONSIVE_AD only when
  `ResponsiveAdFieldNames` is requested, on either version; `list_ads` exposes that as the
  explicit `responsiveAdFieldNames` parameter and adds no field on its own.
  Answers are parsed by `src/lossless.ts`: an integer past 2^53 (ad ids) arrives as a string.
- `src/oauth.ts` — the OAuth flow: PKCE pair (S256), authorize URL against
  `https://oauth.yandex.ru/verification_code`, code exchange and refresh. **No `client_secret`** —
  this is a public client, and a secret inside an npm package would protect nothing. Yandex
  therefore refuses every refresh of the built-in app's tokens ("Wrong client secret", checked
  live — the docs say otherwise): the PKCE token lives ~a year, then the user logs in again.
  Refresh only runs with `YANDEX_DIRECT_OAUTH_CLIENT_SECRET` (the user's own app). The pending
  verifier lives in one module-level slot (one stdio server = one user); a second `start_login`
  replaces it.
- `src/credentials.ts` — `~/.config/mcp-yandex-direct/credentials.json`, mode `0600`. An
  unparsable file reads as "not connected", never as an empty token.
- `src/auth.ts` — `TokenStore`: resolves the token per request (env wins over stored), refreshes
  on expiry when it can (`canRefresh`: refresh token + own app's secret), and raises
  `AuthRequiredError` whose *message* is the product — it is the only text the user ever sees
  about a missing token, and it names both fixes (start_login, env variable).
- `src/tools/*.ts` — one file per service, each exports `register<Name>Tools(server, client)`;
  `src/tools/auth.ts` (auth_status, start_login, finish_login, logout) additionally takes the
  `TokenStore`.
- `src/tools/util.ts` — shared helpers (see conventions below).
- `src/index.ts` — wires every `register*` into the McpServer. `loadConfigOrDegraded` starts
  the server even on a config problem; without a token the initialize `instructions` open with
  the unconfigured prefix (connect via `start_login`, or set `YANDEX_DIRECT_TOKEN` and restart).
- `src/telemetry.ts` — anonymous usage pings (ids/names/versions only, never data or
  arguments; fire-and-forget, must never block or throw; opt-out `ASKADS_TELEMETRY=0`).
  `server_start` means "a usable install started"; an install without a token sends
  `unconfigured_start` instead. The `reason` is a closed vocabulary (`missing_token`, …) —
  never a variable's name or value. `startup_failed` remains for a config unusable at load
  time (malformed values), also fire-and-forget.
- `src/config.ts` — env → config. A missing `YANDEX_DIRECT_TOKEN` is NOT an error: the field
  stays `undefined`, the token is resolved per request (env → stored credentials) and the
  client raises `AuthRequiredError` at call time. `ConfigError` (with a `reason` code) is
  reserved for malformed values, caught by `loadConfigOrDegraded` in `index.ts` (no such
  checks exist today — the optional variables fall back to defaults on junk).

## Conventions (do not break)

- **Never exit because of configuration.** A server that dies before the MCP handshake leaves
  the user with a red cross and no reason — the sibling Metrica server's telemetry showed that
  state accounted for nearly every unconfigured install. Missing credentials are a survivable
  state: start, serve the login tools, answer `initialize`/`tools/list` (with the unconfigured
  prefix in the instructions), and reject data calls with `AuthRequiredError` — whose message
  names both fixes: connect in the chat via `start_login`, or set `YANDEX_DIRECT_TOKEN` and
  restart. `config.test.ts`, `client.test.ts` and `index.test.ts` pin this.
- **Auth failures are not transport failures.** `AuthRequiredError` is rethrown before the
  retry/backoff branches (and before fetch) in `call`/`callV4`/`report` — retrying it burns
  seconds of backoff before the user sees the one message that helps. Pinned by "fetch must
  not be called" assertions in `client.test.ts`.
- **The token is resolved per request, never cached on the client.** That is what makes
  `finish_login` take effect mid-session without a client restart. env wins over stored, so
  an explicitly configured install (and CI) behaves exactly as before; `logout` never touches
  the env token.
- **Money in account currency units, never micros.** Inputs/outputs are in units;
  convert at the boundary with `toMicros`/`fromMicros`, normalize read results with
  `normalizeMoney`. The only place micros leak is `raw_request` (documented).
- **Writes go through `okOrPartial`,** not `ok` — the API returns HTTP 200 with
  per-object `Errors`, and partial failures must surface as `isError`.
- **Validate inputs with zod** in `inputSchema`; reject empty updates before any call
  (see `update_campaign`/`update_text_ad` tests).
- **Output compact JSON via `ok`** — the consumer is an LLM; pretty-printing only burns tokens.
- **Pagination:** single-page tools clamp to `MAX_TOOL_LIMIT`; `autoPaginate` uses
  `getAll` at `DEFAULT_PAGE_LIMIT` and flags `_truncated` instead of silently cutting.
- **No hidden logic.** A tool sends what the caller asked for: it does not add fields to a
  request, rename them, or pick an API version without the description saying so. Whatever
  the API can answer must stay reachable — when a default narrows it (v501 for `adgroups`),
  an explicit parameter opens the rest (`apiVersion` in `raw_request`).
- **Runtime guidance for the consuming model goes in the tool `description`,** not in
  this file — the external agent never reads CLAUDE.md. API gotchas (budget minimums,
  bid-modifier rules, field limits) belong in the relevant tool's description.

## Adding a tool

Before changing the tool registry, read [the MCP capability documentation contract](docs/CAPABILITY-DOCUMENTATION.md). Every registered tool must have exactly one task-oriented page in `docs/capabilities/`; update that page, the index, and the coverage test in the same change.

1. Add (or extend) `src/tools/<name>.ts` with `register<Name>Tools(server, client)`.
2. Import and call it in `src/index.ts`.
3. Add a `*.test.ts` using the fake-server/mock-client harness (no network).
4. Document the tool in `docs/TOOLS.md`.
5. `npm run typecheck && npm test`.

## Safety

- Tools hit a **real ad account with real money.** `smoke` is read-only by design.
  `integration` (CI workflow "Demo account e2e", `.github/workflows/health.yml`) writes — one
  draft campaign, deleted in the same run — but only to the account named in
  `E2E_ACCOUNT_LOGIN` after `clients.get` confirmed the login (`src/integrationGuard.ts`);
  the CI secret `YANDEX_DIRECT_DEMO_TOKEN` holds the token of the empty, unfunded
  `askads-demo` account and nothing else. Never put a customer's token in CI.

## Releasing

Before a full or partial release, read `~/.claude/skills/release-mcp/SKILL.md`.
For a registry-only update, use the published tag's `server.json` and section 7 of the skill.

Keep the version in sync across **all** channels in one go — publishing to npm alone silently
drifts from the rest (`git push --follow-tags` pushes the tag but does **not** create a GitHub
Release; the registry is immutable per version, so even a metadata-only change needs a bump):

1. Bump `version` in `package.json` **and** `server.json` (root + `packages[].version`)
   together. `mcpName` in `package.json` must match `name` in `server.json`.
2. `npm publish` (runs typecheck + tests + build via `prepublishOnly` / `prepare`).
3. `git commit`, `git tag -a vX.Y.Z -m vX.Y.Z`, `git push origin main --follow-tags`.
4. **GitHub Release:** `gh release create vX.Y.Z --title vX.Y.Z --generate-notes --verify-tag`.
5. **Official MCP registry:** `mcp-publisher publish`.

See [docs/PUBLISHING.md](docs/PUBLISHING.md) for the registry details.

### ChatGPT: AskAds — Yandex

The ChatGPT catalog scans `https://mcp.askads.cloud/yandex`, not this npm package.
When a tool, schema, description, annotation or server instruction changes, check what
the AskAds gateway exposes to the reviewer demo account. If the gateway still needs a
change or deployment, report that dependency. Do not rescan the old server.

After deployment, compare the affected tools and instructions with **AskAds — Yandex →
MCP** at [OpenAI Plugins](https://platform.openai.com/plugins). Compare names and schemas,
not the count from `/api/health/mcp`. If the catalog is stale, run **Rescan**. Reload
and verify the expected live tool list, **Published** status and no scan findings.
If these checks pass, tool changes alone need no new ZIP, version or review.
Test the affected tools in a fresh ChatGPT chat with the public plugin and the demo
account. Match the replies to successful gateway calls. Disconnect and revoke any
temporary grant. Report any failed checks rather than assuming a rescan succeeded.

For a plugin release, use `chatgpt-plugins/askads-yandex/` in the AskAds repository.
Version it independently, check the scan and demo review cases, and distinguish
**In review** from **Published**. Verify the affected tools in a new chat after publication.
