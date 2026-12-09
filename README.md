# timon-mcp

Timon plugin (`behavior`, API 15) that exposes a stateless Streamable HTTP MCP server. An MCP client mandates the pilot. The MCP mandates, the pilot orchestrates: the plugin forwards the mandate and reports the reply. It does not change agents, MCP servers, skills, secrets, or administration.

`POST /mcp` requires a bearer token. Without the URL settings, the OAuth routes answer that the plugin is not configured.

Licensed under the GNU Affero General Public License v3.0 only. See `LICENSE`.

## Install

Node.js >=22.13 <23 || >=23.4. From this directory, or from a packed archive:

```bash
timon plugin add .
```

`timon plugin add` accepts a folder, a `.tgz`, or a `.zip`.

The package is not signed. Timon loads an unsigned plugin only on a licensed installation with developer mode open. In `timon.config.json`:

```json
{
  "developer": {
    "unsignedPlugins": true
  }
}
```

Without that flag the package can be installed and is not loaded. Developer mode does not bypass the licence.

Until the plugin is signed, `missions:spawn` stays refused until the id is approved. Tasks created from the background identity go through the same policy and the same quota. In `timon.config.json`:

```json
{
  "pluginPolicy": {
    "spawn": {
      "approved": ["timon-mcp"],
      "max": 5,
      "windowMs": 3600000
    }
  }
}
```

`max` and `windowMs` are the operator's quota (here, 5 starts per hour, as in the Timon documentation example). A signed plugin is approved by its signature and stays subject to the quota.

## Endpoint

`POST /api/plugins/timon-mcp/mcp`

JSON-RPC 2.0, one request per call, response `application/json`. No SSE stream. The server does not issue `Mcp-Session-Id`. A client may send one. When the value is safe, follow-up events are scoped to `session:` plus the authenticated caller (`oauth:<subject>` or `token:static`) plus that id, so two callers that send the same session id do not share a box. A value of 32 or more hex characters, a `whsec_` prefix, a bot-token shape, or a value equal to the bearer is not used as a session: the subscriber is then the OAuth subject (`oauth:<sha256>`), or `token:static` for the static bearer. The token itself is never stored. The spoken revisions are `2025-06-18` and `2025-03-26`. An unknown `params.protocolVersion` at initialization receives the latest. On `initialize`, `MCP-Protocol-Version` is not checked. After `initialize`, including on notifications, a present and unknown `MCP-Protocol-Version` answers `400`. An absent header is accepted.

`GET /mcp` and `DELETE /mcp` answer `405` when the handler is reached, and they stay that way. On the daemon those methods are not public paths: an anonymous client receives `401` before the handler. A long-lived stream would also fight the 60-request rate limit and the 120-second idle close. This server is stateless. Protocol revision 2025-06-18 makes `GET` optional, and revision 2026-07-28 removes the GET stream. claude.ai, ChatGPT, and Grok do not apply a server notification to a closed chat. Those clients connect to the standalone host (`host/`, the full tool list and OAuth), not to the plugin loaded inside the daemon. On Timon Free that plugin refuses `ask_main`.

The manifest declares seven public paths (`http:public`), at most ten. The daemon limits each one: 60 requests a minute per address, a 64 KiB body, and a cross-site `POST` is refused. An `Origin` from another host is refused (`403`) after authentication. When `Host` carries a port, the `Origin` port (written or implicit) must be the same. When `Host` carries none, an `Origin` of the same host with no port is accepted over http and over https: behind TLS the daemon often sees `Host: example.com` and `Origin: https://example.com`. A non-browser client, with no `Origin`, is accepted. A JSON-RPC batch (an array) is refused.

`GET /health` answers `{ "ok": true, "id": "timon-mcp" }`. This route is not public: it follows the daemon session.

## Authentication

The plugin is both the protected resource and the authorization server (MCP authorization, revision 2025-06-18). Paths have no dot: a segment of `routes.publicPaths` cannot contain one. The `/.well-known/…` URLs are rewrites of the reverse proxy, below. The plugin does not serve them.

| Method | Path | Role |
| --- | --- | --- |
| `GET` | `/oauth/protected-resource` | Protected-resource metadata (RFC 9728). `resource` is the public address of the MCP endpoint. `authorization_servers` contains the issuer. |
| `GET` | `/oauth/authorization-server` | Authorization-server metadata (RFC 8414). PKCE `S256` only, grants `authorization_code` and `refresh_token`, client authentication `none`, `registration_endpoint` advertised. `scopes_supported` is `mcp` and `offline_access`. |
| `POST` | `/oauth/register` | Dynamic client registration (RFC 7591). Public clients only. No `client_secret`. |
| `GET` | `/oauth/authorize` | Consent page, self-contained HTML, server-side CSRF token. |
| `POST` | `/oauth/authorize` | Decision. An approval issues a single-use code, at most 60 seconds. |
| `POST` | `/oauth/token` | Code exchange (PKCE S256) or refresh-token rotation (RFC 6749, form body or JSON). |
| `POST` | `/mcp` | MCP endpoint. `Authorization: Bearer`. |

OAuth 2.1 here is dynamic client registration plus PKCE S256. `code_challenge_method=plain` is refused.

While `public_url`, `issuer`, or `resource` is missing or is not an absolute `http`/`https` URL, with no userinfo, query, or fragment, these routes answer `503` with `error: not_configured`. The authorization page is then HTML that issues no code. No host is hard-coded.

`resource` (RFC 8707) is required at authorization and at the exchange. It must be exactly the configured address. A token issued for another address is refused at the MCP endpoint.

Without an `Authorization` header, `POST /mcp` answers `401`:

```http
WWW-Authenticate: Bearer resource_metadata="https://mcp.example/.well-known/oauth-protected-resource"
```

A token that is present but unusable, unknown, expired, or for another audience adds `, error="invalid_token"`. The JSON body stays `{ "error": "unauthorized", "message": "…" }`. The token is not in it. A token in the query string is ignored. The `Bearer` scheme is case-insensitive. Past 512 characters, the presented value is refused.

The access token is opaque and lasts 15 minutes. The refresh token lasts 30 days, rotates on every use, and can be revoked. Registration advertises the scopes a client may request: `mcp offline_access`. The authorization request stores the scope it sent, on the consent row and then on the authorization code. An omitted scope grants `mcp` only. A token other than `mcp` or `offline_access`, or a list that does not include `mcp`, is `invalid_scope`. The token response `scope` is exactly the granted set, written `mcp` or `mcp offline_access`. A refresh token is present only when that set includes `offline_access`.

Claude and ChatGPT both send `offline_access` against this server, so the refresh token does not disappear for them. Claude requests it when authorization-server metadata lists it in `scopes_supported` (Claude Help Center, custom connectors, checked 2026-12-07). Claude Code requests it even when the server does not advertise it. ChatGPT requests the OIDC scopes that metadata advertises, and a connector whose discovery document omits `offline_access` does not ask for it. This server lists it, on the authorization server and on the protected resource. A client that sends only `mcp` receives `mcp` and no refresh token.

On the token request, an omitted `scope` keeps the scope stored on the code. A `scope` that adds a value the code does not hold is `invalid_scope`. The authorization code is removed on first presentation, including that refusal and a wrong PKCE verifier. Presenting a refresh token that has already rotated revokes its whole family, including the token that replaced it and the access tokens of that family that are still in flight. Until that reuse, the previous access token stays valid until it expires. A refresh request that asks for a scope the grant does not hold is `invalid_scope` and does not rotate the token.

`redirect_uri` must be `https`, or `http` limited to `localhost` and `127.0.0.1` (local CLIs). `http://localhost.evil.com` is refused. The URI is bound to the registered client, by exact comparison of the registered string. Dynamic clients are capped at 128. When that cap is reached, the same transaction removes clients created more than 24 hours ago that hold no live row: no unrevoked token still before `expires_at`, no code, no consent request. The count is taken again afterwards. Registration answers `403` only when the cap still holds.

The same removal can be run by hand on the plugin database. `cutoff` is the current time minus 24 hours, `now_ms` is the current time, both in Unix milliseconds:

```sql
DELETE FROM oauth_clients
WHERE created_at < :cutoff
  AND client_id NOT IN (
    SELECT client_id FROM oauth_tokens
    WHERE revoked_at IS NULL AND expires_at > :now_ms
  )
  AND client_id NOT IN (SELECT client_id FROM oauth_codes)
  AND client_id NOT IN (SELECT client_id FROM oauth_requests);
```

Codes, tokens, and the CSRF secret are stored only as SHA-256 digests. The subject is the digest of the address, not the address. Expired rows are purged. None of this is written to the logs. The plugin logs only fixed phrases (`oauth: client registered`, `oauth: code issued`, `oauth: tokens issued`, `oauth: refresh rotated`, `oauth: authorization refused`). An unexpected failure is logged as `oauth: request failed (<name>)`, where `<name>` is `error.name` (for example `TypeError`). The error message is not logged.

## Settings

Permission `settings`. Values are read on every request. Empty at the start, except the documentary right.

| Key | Role |
| --- | --- |
| `public_url` | Public origin of the plugin, without a trailing slash. Used for the `resource_metadata` challenge. Fictitious example: `https://mcp.example`. |
| `issuer` | OAuth issuer, without a trailing slash. The plugin is the authorization server. Often the same origin. |
| `resource` | Canonical address of the MCP endpoint, the value of the `resource` parameter. Fictitious example: `https://mcp.example/mcp`. |
| `identity_header` | Header read only on `/oauth/authorize`. While the value is not saved, or is saved blank, the plugin uses the name it ships with, `x-forwarded-email`. A non-empty value replaces it. |
| `expected_right` | Name of the right expected on the surface. Default `timon`. Documentary: no right header is read. It appears on the refusal page. |
| `email_allowlist` | Allowed addresses, separated by commas, spaces, or semicolons. Empty: refuse everyone. |

## Vault secret

One secret, read only: `TIMON_MCP_BEARER_TOKEN`. It is the static token for CLIs on the host. Create it in the vault, then:

```bash
timon secret grant TIMON_MCP_BEARER_TOKEN --scope agent:plugin:timon-mcp
```

Without a grant, `ctx.secrets.get` returns empty: the static token is disabled, and the plugin does not crash. The value is read again on every call. The comparison is of SHA-256 digests, in constant time. The name is the constant shared with the manifest, never a literal in the call.

This token is not bound to an audience. It does not replace OAuth for clients that discover the server from the `401` challenge.

## Identity

Put `/oauth/authorize` behind an authentication proxy (a session cookie, a magic link, or any equivalent). The proxy serves its own login page, then sends the browser back to the requested path, including `/oauth/authorize`. It applies the right before it proxies: only addresses of accounts that hold the right on the surface get through.

It forwards one header upstream. The default name is `x-forwarded-email`, the convention used by authentication proxies such as oauth2-proxy. Set `identity_header` when the proxy uses another name.

There is no header for a right, a level, or an internal or external marker. The plugin assumes none. `expected_right` is only a label.

`IdentityResolver` (`lib/auth/identity.js`) returns `{ subject, email }` or `null`. The header name comes from the setting when that value is non-empty, otherwise from the shipped default `x-forwarded-email`, including when the saved value is blank. It refuses a missing or empty header, and an address that is not on the allowlist. An empty allowlist refuses everyone. The refusal is an HTML page, with no redirect and no code. The address is not shown.

The header is read only on `GET` and `POST /oauth/authorize`. On `/mcp` and on the other routes it is ignored: it does not stand in for a token.

The subject stored with the code and the tokens is the SHA-256 digest of the normalized address (trimmed, lower case). The logs do not contain the address in clear text.

### Threat model

A client on the outside cannot forge the header. The edge strips it on the public paths, then the authentication proxy sets it after checking the session. The strip line targets `x-forwarded-email`, or the name saved in `identity_header` when that setting is non-empty.

Any local process that can reach the daemon can set this header itself. That is an accepted limit on the host: the daemon is not exposed directly.

The allowlist is defense in depth. The proxy has already filtered the right. An empty list grants nothing, even if a header arrives.

### What the reverse proxy must pass through

A reverse proxy often strips `Authorization` and `Cookie` on public paths.

That fits `/oauth/token`, `/oauth/register`, and the metadata documents. Consent does not use a cookie: the CSRF token is in the form and its digest is in the database. `/mcp` needs `Authorization` to reach the plugin, so that path must be public with the header forwarded. That change is on the proxy, not in this repository.

## Reverse proxy

Any TLS reverse proxy rewrites the public URLs onto the plugin prefix. `/.well-known/*` is not a plugin route: the proxy rewrites it. Fictitious host, nothing is installed by this repository:

```nginx
proxy_set_header Host $host;
proxy_set_header X-Real-IP $remote_addr;
rewrite ^/.well-known/oauth-protected-resource$ /api/plugins/timon-mcp/oauth/protected-resource last;
rewrite ^/.well-known/oauth-authorization-server$ /api/plugins/timon-mcp/oauth/authorization-server last;
rewrite ^/oauth/(.*)$ /api/plugins/timon-mcp/oauth/$1 last;
rewrite ^/mcp$ /api/plugins/timon-mcp/mcp last;
```

The daemon compares `Origin` with `Host`. `proxy_set_header Host $host;` forwards the public host the client saw. Without that line the daemon would see the upstream address and refuse an `Origin` of the same site. `proxy_set_header X-Real-IP $remote_addr;` replaces any client-supplied value with the address the proxy actually saw. `/mcp` must forward `Authorization` through to the daemon. Public paths clear the identity header at the edge, before the authentication proxy sets it, as above. `proxy_pass` to the daemon is an operator setting, not a value of the plugin.

## Clients

OAuth clients start from the `401` and from `resource_metadata`, register a public client, then run the authorization-code flow with PKCE S256. The operator fills in the three URLs and the allowlist, and places the authentication proxy in front of `/oauth/authorize`. No token value belongs in the repository.

The server speaks protocol revisions `2025-06-18` and `2025-03-26`. A client that offers a later revision, including `2025-11-25`, receives `2025-06-18` in the `initialize` result. `2025-11-25` is not claimed: this server does not return tool-input failures as tool execution errors, and it does not validate tool schemas as JSON Schema 2020-12.

Each tool carries `annotations`. A read sets `readOnlyHint: true`. ChatGPT treats a tool without that hint as a write and asks before it runs. `openWorldHint` is true on every tool. `search` and `fetch` are not tools of this server. OpenAI's help article on custom MCP servers (checked 2026-12-07) says they are no longer required.

### One public URL for the full tool list

Clients use one public URL, the `resource` setting. Fictitious host: `https://mcp.example/mcp`. The plugin does not hard-code a host. The daemon plugin and the standalone host both answer OAuth from that setting.

The reverse proxy must send `/mcp`, `/.well-known/oauth-*`, and `/oauth/*` to the standalone host. Until it does, `/mcp` is the daemon plugin and lists 15 tools. `/pilote/mcp` already reaches the standalone host, which lists all 73 tools, but its `401` points at the same `resource_metadata` document, whose `resource` is `/mcp`. Claude requires that field to equal the URL the user enters. An OAuth client pointed at `/pilote/mcp` therefore does not stay on the full list.

The sheet URL for every client below is that public URL. Claude, ChatGPT, and Grok connect to it only: the standalone host, the full list, and OAuth. The plugin loaded in the daemon is not a client target. This repository does not edit the proxy.

Consent must use the same store as the process that serves `/mcp`. Tokens already issued by the daemon are not in the host database: each OAuth client registers and consents again. The standalone host already serves OAuth on the loopback, because it calls `apply()`. With `public_url`, `issuer`, and `resource` set, its protected-resource and authorization-server documents answer 200. The public well-known URLs answer from whichever process the proxy sends those paths to.

### claude.ai

| | |
| --- | --- |
| URL | `https://mcp.example/mcp` |
| Transport | Streamable HTTP, one JSON-RPC message per POST, response `application/json` |
| Authentication | OAuth 2.1. Discovery from the `401` `resource_metadata`, dynamic client registration, PKCE `S256` only. Choose automatic registration, not a client-id metadata document: this server does not advertise `client_id_metadata_document_supported`. |
| Redirect | `https://claude.ai/api/mcp/auth_callback` |

Claude's connector page (checked 2026-12-07) requires the protected-resource `resource` to equal the URL you paste, a `401` whose `WWW-Authenticate` carries `resource_metadata`, and `code_challenge_method=S256`. Those three already hold for `/mcp` once the proxy sends that path to the standalone host. The consent page is behind the authentication proxy: the account needs the right `timon`, then the person approves the form.

Steps, in claude.ai. This repository cannot click them:

1. Open Settings, then Connectors (on a Team or Enterprise plan: Organization settings, Connectors).
2. Add a custom connector. If Claude asks for a type, choose Web.
3. Paste `https://mcp.example/mcp`. Do this after the proxy sends `/mcp` and the OAuth routes to the standalone host. Before that, the same URL lists 15 tools.
4. Sign-in method: OAuth. OAuth client: automatic registration (dynamic client registration). Leave the client secret empty.
5. Claude opens the authentication proxy, then the consent page. Approve. The address must be on `email_allowlist`.
6. Back in the connector, confirm the tool list. A read has `readOnlyHint: true`. A write does not.

A static bearer is the other Claude option (no sign-in, request header `Authorization`). Use it only for a client that cannot complete OAuth. The value is the vault secret, not a string to put in this file.

### ChatGPT

| | |
| --- | --- |
| URL | `https://mcp.example/mcp` |
| Transport | Streamable HTTP. ChatGPT also accepts SSE. This server answers `application/json` and accepts `Accept: application/json, text/event-stream`. |
| Authentication | OAuth, same discovery, dynamic registration, and PKCE `S256` as Claude. `offline_access` is advertised, ChatGPT requests it, and the refresh token is issued when that authorization asked for it. The session then survives the 15-minute access token. |
| Where | chatgpt.com on the web, Plugins. Not the phone app. |

OpenAI's help article "Connecting custom MCP servers in ChatGPT" (checked 2026-12-07) says developer mode is no longer required, and `search` and `fetch` are no longer required. Full write tools are on Business, Enterprise, and Edu. Pro can connect with read and fetch permissions. Deep research uses read tools only.

Steps. This repository cannot click them:

1. Open Plugins. Select the plus button, then Add custom MCP server.
2. Name it. Under Connection, paste `https://mcp.example/mcp` after the proxy sends that path to the standalone host.
3. Authentication: OAuth. Acknowledge the risk warning. Create as a plugin.
4. Complete the authentication proxy login and the consent page when ChatGPT asks.
5. Install the plugin. In a new chat, type `@` and select it.
6. A tool without `readOnlyHint` asks for confirmation before it runs.

### Grok

The xAI remote-MCP tool (docs.grok.com, checked 2026-12-07) takes `server_url`, `server_label`, and an optional `authorization` token that the API places in the `Authorization` header. Streaming HTTP and SSE are the transports. The API does not run the OAuth dance: the caller passes a token. Grok on the web and the Grok CLI do run OAuth (dynamic registration and PKCE) or a static header. Paste the public URL after the proxy sends that path to the standalone host. Before that, the same path lists the 14 plugin tools, which is not the Grok target.

| | |
| --- | --- |
| URL | `https://mcp.example/mcp` |
| API authentication | `authorization` set to the static bearer. This server accepts `Authorization: Bearer <token>` and ignores a token in the query string. |
| CLI authentication | OAuth. A static header is the fallback, and OAuth is the one to use. |

API shape, on `POST https://api.x.ai/v1/responses`. `server_url` below is the fictitious host: paste the sheet URL. The API key is the caller's xAI key, not a value of this repository. No key was present in this environment, so this call was not made:

```json
{
  "model": "grok-4.7",
  "input": [{ "role": "user", "content": "List the Timon projects." }],
  "tools": [{
    "type": "mcp",
    "server_url": "https://mcp.example/mcp",
    "server_label": "timon",
    "server_description": "Mandate the Timon pilot and operate the dev activity. Does not change agents, MCP servers, skills, or secrets.",
    "authorization": "<TIMON_MCP_BEARER_TOKEN>"
  }]
}
```

If the API writes that value into the header without a scheme, the server answers 401. Send the header yourself when the client allows `headers` / `extra_headers`: `Authorization: Bearer <TIMON_MCP_BEARER_TOKEN>`.

Grok CLI. The URL below is the fictitious host: paste the public URL. Omit `--header` to use the CLI's OAuth flow. OAuth is the authentication to use.

`grok mcp add --help` takes `--header` and stores that text. Checked against Grok 1.0.70: a double-quoted `${TIMON_MCP_BEARER_TOKEN}` expands in the shell before Grok sees the argument, so the bearer is written into the config and is visible in the process arguments. Single quotes leave the reference. Grok stores it verbatim and expands `${TIMON_MCP_BEARER_TOKEN}` from the environment when it loads the config. It does not read that name from a file. The shell history keeps the reference, not the bearer:

```bash
grok mcp add --transport http timon https://mcp.example/mcp \
  --header 'Authorization: Bearer ${TIMON_MCP_BEARER_TOKEN}'
```

A header that is not a `${VAR}` reference is stored in clear in `~/.grok/config.toml` (`--scope user`) or `./.grok/config.toml` (`--scope project`). To keep the bearer out of that file, set `bearer_token_env_var` on the server entry to the name of an environment variable. The settings reference (checked 2026-12-07) documents that key: Grok injects `Authorization: Bearer` from the variable. That key is not a flag of `grok mcp add` (Grok 1.0.70). The installed CLI stores it on the server entry. The `${VAR}` form in the header above is the other documented path, expanded when Grok loads the config. The same `Authorization` header is the shape a local CLI (Claude Code, Codex, Cursor) puts in its MCP config. A fictitious host in that file stays `https://mcp.example/mcp`.

## Tools

The list is closed. Another name returns an `isError` result, `unknown tool`, with no facade call. Every schema has `additionalProperties: false`. Inside the daemon the tool descriptions name only the tools the daemon publishes. On the standalone host the same tools also name the host tool to use instead, so a model can tell `ask_main` from `launch_mission`, `list_missions` from `list_all_missions`, `create_task` from `add_task`, and `answer_question` from `resolve_approval`. `annotations.readOnlyHint` is true on a read and false on a write. `openWorldHint` is true on every tool.

| Tool | Role |
| --- | --- |
| `ask_main` | Mandate to the pilot. Without `project`, the agent is `_main`. With `project` (`^[a-z0-9][a-z0-9-]{0,39}$`), the agent is `<project>.main`. No other agent name. Without `mission_id`, `missions.spawn({ agent, mission })`. With `mission_id`, `missions.send`. Reply `{ mission_id, agent, status }`. Message limited to 20,000 characters. |
| `get_reply` | Mission state and the assistant text of the last turn, at most 20,000 characters. |
| `wait` | Same shape as `get_reply`, plus `done`. Server-side wait, 25 s by default, 50 s at most. |
| `list_missions` | Missions of the plugin: `id`, `agent_name`, `status`, `title`, `started_at`, `ended_at`. The prompt is not returned. |
| `list_tasks` | Tasks visible to the plugin, through `ctx.kanban`. The description is not returned. |
| `create_task` | A `chore` task of the project, assigned to `<project>.main`. No backend, model, pipeline, or permission. Optional `alert` (see Follow-up). |
| `fonctionnement` | How Timon works, before delegating or reporting. No argument, read only, no facade call. Reply `{ complete, summary, doctrine }`: `summary` is the doctrine summary sent in `initialize`; `doctrine` is the full text of the operator's doctrine file, or null with `complete: false` and a `note` when this process cannot read it. The file is `TIMON_MCP_DOCTRINE_FILE`, else `.agents/doctrine/timon-workspaces-projets.md` under the home directory of the process, at most 200,000 bytes. Its path is never returned. |
| `get_updates` | This caller's unread follow-up events. Marks them delivered. `since_cursor` skips events at or below that cursor, marks them delivered, and stores that cursor. |
| `list_watches` | Work this caller is following. `alert` is null when the follow-up is passive. |
| `watch` | Follow a `task_id` or a `mission_id` this caller did not launch. Optional `alert`. |
| `unwatch` | Stop following one task, mission, project, or workspace. Pass exactly one. |
| `set_alert` | Push an alert for one task, mission, project, or workspace. `on` is required. |
| `clear_alert` | Remove the push. The passive follow-up stays. |
| `list_alerts` | This caller's pushed alerts. Passive follow-ups are not included. |
| `watch_until` | Wait until an unread event arrives, or until `timeout_s` (25 by default, 50 at most). |

`spawn` sends no override (`model`, `backend`, `extraSkills`, `extraMcp`, `allow`).

Every `initialize` carries the same `instructions`: the line on mandates, then the doctrine summary (workspace → projet → lot → session, one Kanban per workspace, permanent or ephemeral projects, delegation through `_main` or `<project>.main` and never through a coder, reviewer, merger, or ops role, the three report views Réalisé, Action en cours, Plan). The daemon plugin, the standalone host on every route it serves, and the Claude Code channel send it, so a client receives the rules without reading anything else. The delegation tools (`ask_main` and `create_task` in both modes; `launch_mission`, `add_task`, `send_agent`, and `fork_mission` on the standalone host) end their description with that rule in one sentence and point at `fonctionnement`.

`get_reply` and `wait` return the assistant text of the last turn, cut at 20,000 characters. Thinking blocks and the prompt are not copied. The text is taken from `last_message` or `messages` when the mission already carries them, from chat `events` on that row when a caller included them, from the buffer `apply()` fills, or from one chat tail when the host provides `assistantText`. Inside the daemon, `ctx.missions.get` is the mission row and has no chat and no turn flags. `apply()` subscribes outside any request to `event` (a transcript row: `type` and `payload`), to `turn_complete`, and to `mission_complete`. That needs `events:subscribe`, `missions:read` (already declared), and `missions:transcript`. The buffer keeps only missions this process launched or relaunched, and only the bounded assistant text, at most 20,000 characters. It lives in memory for that process: it is not written to disk. The prompt is not stored. `mission_complete` removes that mission when the process ends or is killed, and a later transcript event does not refill it. A successful `ask_main` send puts that mission back with an empty turn. A refused send leaves the buffer unchanged. A null owner is not delivered: the daemon drops those events before the handler. Nothing from the buffer is logged. `search`, `summarize`, and `traces` are not called.

`wait` also listens for `turn_complete` so it can return without waiting for the next poll. If that call throws, it polls. `done` becomes `true` when the buffer saw `turn_complete` and the turn is not active, when the row's `turn_complete` is set and the turn is not active, when `liveness` is `turn_done` and the turn is not active, or when the status is terminal (`completed`, `failed`, `terminated`, `cancelled`). A turn that is still active stays `done: false` until the timeout. When the turn is over but the assistant text is not visible yet, and the status is not terminal, `wait` keeps polling until the text appears or the timeout. A terminal status returns at once. The standalone host copies `turn_complete`, `turn_active` and `liveness` from `view=status` and reads the tail. Its `events.on` does not forward the bus. The daemon row does not have those fields: `done` and `message` come from the buffer.

An exception that is not a tool error is still a JSON-RPC `internal error`. The journal line is `mcp: tool failed (<name>)`, with the error name only. The standalone host writes the same line for its own tools. A chat tail that cannot be read logs `mcp: transcript read failed (<name>)` and leaves `message` null. Neither line contains the prompt or the reply.

A policy refusal (`PluginPolicyError`, or `reason: 'spawn_policy'`) is a tool result with `isError`, and the text `waiting for the operator's approval`. It is not an HTTP 500, and the plugin does not retry the call.

## Follow-up

A launch stores a watch for the caller: `ask_main`, `create_task`, `add_task`, `launch_mission`, `fork_mission`, `run_pipeline` (one watch per step task), `run_workflow`, `promote_project_todo`, and `decide` when that tool exists. `watch` follows a task or a mission the caller did not launch. `set_alert` can also follow a whole project or workspace, including work that was not launched through MCP. One subscriber never receives another's events. A session id is stored only together with the authenticated caller (`session:oauth:…` or `session:token:static`), so two callers that send the same `Mcp-Session-Id` do not share a box. The rows live in sqlite (`mcp_watches`, `mcp_watch_events`, `mcp_watch_emit`, `mcp_watch_seen`). An emit row is written in the same transaction as the inbox row, before any send, so a restart does not send twice. Each passage into a terminal state gets an `occurrence` on that row and in the dedup key. A second block is a new event. The same passage after a restart is not. Unread events are capped at 200 per subscriber. Rows older than 7 days are deleted. The emit ledger is kept. A direct task watch is removed once `DONE` or `FAILED` has been recorded, and its seen rows go with it. A blocked task, a finished mission, and a finished workflow run stay while the status is unchanged, so a second block or a resumed mission can still be reported. After seven days with no change, measured by `mcp_watch_seen.updated_at`, that direct watch and its seen rows are removed.

Passive follow-up is always on. The next tool result starts with `Entre-temps : …` when something is unread, then the usual text. `result.updates` carries `{ cursor, events }`. Each event has `spoken` (a sentence, with no id and no SHA), `data` (kind, id, title, status, project, summary, and `pr_url` when a pull request was found), and `actions` (a tool name and its arguments). `get_updates` reads the same batch and marks it delivered. `since_cursor` skips events at or below that cursor: they stay delivered, and the stored cursor advances, so the next tool result does not replay them. `watch_until` waits until an event is unread or `timeout_s` elapses. The default is 25 seconds and the maximum is 50, inside the 120-second idle close. claude.ai, ChatGPT, and Grok do not inject a server notification into an open chat. The model calls `watch_until` when the user asks to be told during the turn.

`alert` on a launch, on `watch`, or through `set_alert` is the push. Absent means passive only. `true` means `done`, `blocked`, `failed`, and `question` on Telegram. It does not include `pr_ready`. An object sets `on` (`done`, `blocked`, `failed`, `question`, `pr_ready`) and `channel` (`telegram` or `webhook`, Telegram when omitted). `email` and `ntfy` are reserved and refused with `channel is not available yet`. `clear_alert` removes the push and leaves the passive watch. An invalid `alert` is refused before the launch, so the task or the mission is not created. A channel that has no configuration is refused the same way, with `channel is not configured`: no task, no mission, and no watch row. The first pass of a project or workspace watch records the tasks and missions already there, including a pull request that is already open, and does not emit. Only a change observed after that pass emits. A pull request that appears later emits `pr_ready` once. A board that does not fit in one pass is recorded over later passes before the watch starts emitting.

Telegram is the default push. Set `TIMON_MCP_TELEGRAM_BOT_TOKEN` and `TIMON_MCP_TELEGRAM_CHAT_ID` together. The operator creates the bot in BotFather. This package does not. One value without the other refuses to start, and the message does not include the token. The chat id is a number or `@channel`. The message text is the spoken sentence, cut at 500 characters. A refused or unreachable call is tried again, three times in all, with the same waits as the webhook. The token is not written to the journal. A restart does not send that attempt again. The webhook is the optional channel. It reuses `TIMON_MCP_PENDING_WEBHOOK_URL` and `TIMON_MCP_PENDING_WEBHOOK_SECRET`, with the same Standard Webhooks headers. `webhook-id` ends with the occurrence, so a second block is `task_blocked_<id>_2`. The body is `{ "event", "watch": { kind, id, title, status, project, summary } }`. It has no description, no prompt, and no pull-request URL. `TIMON_MCP_WATCH_WEBHOOK_EVENTS` selects the names. Unset sends the seven conversation events and not `workflow_completed` or `workflow_failed`. A passive watch sends nothing.

The standalone host polls. `TIMON_MCP_WATCH_INTERVAL_MS` defaults to the pending interval (5000, from 1000 to 60000). A pass with no watch does not call the daemon. The task board is read once per pass, then filtered to the watched projects in memory. Every matching task row is kept: the board is already in memory, and there is no per-project cap. At most 50 projects are in scope. Missions are read once per watched project, with the project filter, at most 100 rows. The daemon applies that filter before the limit. A task already seen as `DONE` or `FAILED` is left out of that pass only while it is still in that state, and only when every active project or workspace watch covering its project has recorded that final state itself. A read refused because the body is too large logs `watch board too_large` and does not mark those watches as recorded. A task or mission watched by id is read on its own. Those ids are the 100 newest direct watches. A direct task watch is dropped after `DONE` or `FAILED`, so the next pass does not read it. A direct watch whose target has stayed terminal and unchanged for seven days is dropped with its seen rows. Question and approval events are read from the pending cards on that host only. The spoken line is `une question attend une réponse` or `une approbation attend une décision`. The question text is not copied. A workflow run is read by id (`GET /api/workflows/runs/:runId`, `spans_limit=1`). The definition, the nodes, and the spans are dropped. A body past 8 MiB, or any other failed read, is tried again on the next pass. After three failures the inbox says `suivi indisponible` once for that outage, and a later read still records the run. The plugin inside the daemon does not poll. It follows `task_done`, `task_blocked`, `task_updated`, and `mission_complete` for a watch on that exact id. A launch records that watch before it reads the new mission. A read that already shows a finished mission is written to the inbox. It does not see pending cards, and a project or workspace watch is evaluated by the standalone poll.

Claude Code can receive a push only from a local stdio server, as a research-preview channel. `bin/timon-mcp-channel.js` is that process. It answers `ping`, speaks `notifications/claude/channel`, and reads `get_updates` from the standalone host. `TIMON_MCP_CHANNEL_URL` defaults to the host MCP path on `TIMON_MCP_PORT`. It needs `claude --dangerously-load-development-channels server:<name>` and an interactive confirmation in a Claude Code session. That confirmation is not part of this package's test run. Set `TIMON_MCP_CHANNEL_SESSION` only when the chat client sent that same `Mcp-Session-Id`. A different session does not see the other subscriber.

## Call identity

A public route has an anonymous caller. In that context, `missions.send` is forbidden and `missions.list` / `get` read every mission. Each tool therefore runs outside the request, under the background task identity `plugin:timon-mcp`, through the pump started in `apply()` (`lib/mcp/job-runner.js`). The plugin then sees only the missions it started and the tasks it created.

On a Free install that identity is not the superadmin, so `ctx.missions.spawn` throws `LicenseCapabilityError` (`free_account_restricted`) before the mission exists. A local Free daemon refuses the plugin, and `ask_main` is not available there. The handler does not retry. A retry inside the request would stamp a null owner. That owner passes the licence check, but the daemon does not deliver its events, the pump cannot see the mission, and `ctx.missions.send` from the anonymous request throws `forbidden` (`an authenticated caller is required`). There is no follow-up by `mission_id` for a mission that was never created. The tool result is `isError`, with the text `The daemon refused this mission for the plugin account.` The journal line is `mcp: free account refused (LicenseCapabilityError)`. The prompt is not logged.

## Permissions

`http:public`, `missions:spawn`, `missions:read`, `missions:control`, `missions:transcript`, `events:subscribe`, `kanban:read`, `kanban:write`, `settings`, `secrets:read`, `storage:sql`.

`missions:control` is for `send` on the six plugin tools. Those tools expose neither `kill`, nor `fork`, nor `stopScope`. The standalone host exposes `kill_mission` and `fork_mission` by calling the daemon over HTTP. It does not declare another plugin permission. `missions:transcript` and `events:subscribe` are for the daemon buffer (`event`, `turn_complete`, and `mission_complete`). `secrets:read` is only for the static token. `storage:sql` is for OAuth clients, codes, and tokens. The standalone host uses the same database for `host_pending_cards` and `host_decisions`. No configuration right (`agents:*`, `mcp-servers:*`, `skills:*`, `secrets:manage`, `secrets:list`, `secrets:broker`, `admin`, `agents:privileged-config`).

## Standalone mode

This mode runs the same plugin without loading it into the daemon. It is provisional. While a release refuses an unsigned plugin, a small host can serve the routes itself. When a later release loads the plugin, point the reverse proxy back at the daemon. One `proxy_pass` line switches to the host, and the same line pointed at the daemon restores the plugin. The paths stay `/api/plugins/timon-mcp/…`.

The host listens on the loopback interface only. `TIMON_MCP_PORT` chooses the port. When it is unset, the port is 3098. It needs Node.js >=22.13 <23 || >=23.4, because `node:sqlite` is a stable built-in on that range, and has no npm dependency. The process checks the version before it loads that module: an older Node exits with a message on stderr and a non-zero status. The daemon 0.1.7 ships Node 22.23.4, so installing the plugin into the daemon is unchanged. The host builds the plugin context and calls `apply()`.

The host calls the local daemon over HTTP. `TIMON_DAEMON_URL` must stay on the loopback. The daemon token is read from a file on every call (`TIMON_DAEMON_TOKEN_FILE`, default `~/.timon/daemon-token`) and is never written to a log. The static bearer is the environment variable `TIMON_MCP_BEARER_TOKEN`. Settings are a JSON file (`TIMON_MCP_SETTINGS`) using the same keys as the manifest. State is a sqlite file (`TIMON_MCP_DB`, default `~/.timon-mcp/state.db`) and uses the plugin migrations.

Fifty-two daemon calls are possible. Five of them serve the plugin tools: create a mission, read one mission the host created, send a message to that mission, create a chore task, and read one task. Six more serve the mission tools below: list every mission, read one message, steer a turn, interrupt a mission, stop one mission, and stop an agent or a project. Three more serve the kanban tools: list every task, change one task (`PUT /api/tasks/:id`), and delete one task (`DELETE /api/tasks/:id`). That delete sends no body and no `chain` query. Four more serve the project and agent tools: list projects (`GET /api/projects`), list agents (`GET /api/agents`), read one agent (`GET /api/agents/:name`), and send a direct message (`POST /api/messages`). None of those four accepts a query. Eleven more serve pipelines, workflows, and routines: `GET /api/pipelines`, `GET /api/pipelines/:id`, `GET /api/pipelines/runs/:runId`, `POST /api/pipelines/:id/run`, `GET /api/workflows`, `GET /api/workflows/:id`, `GET /api/workflows/:id/runs`, `GET /api/workflows/runs/:runId`, `POST /api/workflows/:id/run`, `GET /api/routines`, and `GET /api/routines/:id`. The one-run read always sends `spans_limit=1` and accepts no other query. None of the other ten accepts a query. One more is the read-only `GET /api/permissions`. It takes no query, including no `mission_id`. Two more serve a decision. `POST /api/permissions/:id/resolve` sends only the bodies under Answering a waiting card. The id is a lowercase UUID and the path takes no query. `GET /api/auth/me` is read only to copy `user.id` into the journal. The rest of that payload, including any address, is not logged, not stored, and not returned. No other route under `/api/auth` or `/api/permissions` is called. Eighteen more serve the pilot tools. Missions: `GET /api/missions/search` (query `q`, `limit`, `agent`, `project`, `since`, `until`), `POST /api/missions/:id/fork` (body `agent` and optional `message`), and `POST /api/missions/:id/summarize` (no body, or `{ "force": true }`). `DELETE /api/missions/:id` is the same route `stop_mission` already calls. The trace is `GET /api/trace/:id` with query `span_limit` and `payload` (`0` or `1`). Ideas: `GET /api/project-todo` (query `status`, `project`, `urgency`, `progress`), `POST /api/project-todo`, and `POST /api/project-todo/:id/promote`. Memory: `GET /api/memory/search` (query `q`), `GET /api/memory/rules` (query `scope`, `project`, `agent`), `POST /api/memory/rules`, and `DELETE /api/memory/rules/:id`. One notification is `POST /api/notifications`. Triggers: `GET /api/triggers` (query `source`), `POST /api/triggers`, and `POST /api/triggers/:id/test`. `test_trigger` with `execute` true reads that list with no query before the test. `proposals` and `hooks` are not trigger ids. Routines: `POST /api/routines` and `PUT /api/routines/:id`. Workspaces: `GET /api/workspaces`. Two more read one mission for the three views: `GET /api/missions/:id/spans` (query `kind` of `tool` or `turn`, and `limit` of 1 to 100) and `GET /api/missions/:id/spans/:spanId`. `before` is not sent on those two. `GET /api/projects` also names workspaces, and `list_projects` does not return them. File memory, audit, backfill, synthesis, webhook triggers, trigger secrets, and workspace writes are not called. The host pattern for those ids is `:auto`, so a workflow slug may contain a dot. `runs`, `node-types`, `import`, and `hooks` are not workflow ids. `GET /api/workflows/runs` without a run id stays refused. The watch reads one run at `GET /api/workflows/runs/:runId`. Any other method, path, query key, or body field is refused before the network. A query string stuck on the path is refused, including an allowlisted key. Query keys are accepted only as each list's allowlist. The mission list accepts `project`, `agent`, `status` (`running`, `completed`, `failed`, `terminated`), and `limit`. The task list accepts `status` only (`PENDING`, `IN_PROGRESS`, `DONE`, `BLOCKED`). Release 0.1.8 has no `limit`, `project`, `agent`, `type`, or pagination on `GET /api/tasks`. `full` would return the uncut texts and is refused. `done_limit` only windows DONE rows and still returns every other status, so it is not a bound and is not sent. `project`, `agent`, and `type` are applied by the host on the rows that came back. This one response may be read up to 8 MiB. Past that, `list_all_tasks` returns `too_large` and names `status` and `get_task`. It does not report the daemon as unreachable. Each pipeline, workflow, and routine read uses the same 8 MiB ceiling, including a single get: a workflow row carries its draft. Past that, the tool returns `too_large` and names the route template. It does not report the daemon as unreachable. Every other daemon response stays capped at 1 MiB. `GET /api/permissions` uses that cap. Past it, `list_pending` returns `too_large` and does not report the daemon as unreachable. The host sends no query on that route, so it cannot shrink the body. `%2f` and `..` are refused, and so are the daemon's own words `latest`, `search`, and `delegate` used as a mission id. `active`, `spawn`, `ephemeral`, and `main` are not agent names on a path: they are their own daemon routes and are refused. A read accepts a display name (`[A-Za-z0-9._-]{1,255}`, including an ephemeral `_eph-…`). 255 is one directory, the daemon's hard bound on a stored name. That name may be a list filter, the agent of `stop_scope`, or `GET /api/agents/:name`. `.`, `..`, and those four route words are still refused before the call. A launch, a task assignment, and a direct message stay `_main` or `<project>.<role>`. 97 is the longest name release 0.1.8 fabricates (`<slug>.<role>`, a project slug of 1..64 and a role id of 2..32). That length is a read, not a launch. The host still records the missions and tasks it created. The plugin tools `list_missions`, `get_reply`, `ask_main`, `list_tasks`, and `create_task` read and write only those recorded ids. A list of recorded ids reads at most the 50 newest. The same call stops after 60 seconds, checked before each of those reads, and fails with a timeout instead of returning the rows already gathered. One read already started can still finish inside its own 20 second cap, so the list stays inside the idle limit below. An id the daemon answers with 404 is dropped from that record. `list_all_tasks` is one daemon read of `GET /api/tasks`, not that per-id walk.

A launch names an agent that already exists: `_main`, or `<project>.<role>`, where both parts match `^[a-z0-9][a-z0-9-]{0,39}$`, so the name is at most 81 characters. The host does not create the agent. Overrides (`model`, `backend`, `extraSkills`, `extraMcp`, `allow`, `permissionMode`) are refused before the network.

`spawn`, `send`, `steer`, stopping one mission (`stop_mission` and `kill_mission`), stopping an agent or a project, task creation, a direct message of kind `request`, running a pipeline, running a workflow, forking a mission, summarizing a mission, promoting an idea into a task, and testing a trigger with `execute` true share one sliding window. `TIMON_MCP_SPAWN_MAX` is how many of those calls are allowed (default 5). `TIMON_MCP_SPAWN_WINDOW_MS` is the window in milliseconds (default 3600000). Past the ceiling the tool result is `isError`, with the text `waiting for the operator's approval`, and the daemon is not called. An executed trigger test is the exception: it reads the trigger list before taking a slot, so past the ceiling that read still happens and the run does not. Listing missions, reading a mission, reading one message, and interrupting a turn do not take a slot. Listing tasks, reading a task, updating it, and moving it do not take a slot either. Listing projects, listing agents, reading one agent, and a direct message of kind `msg` do not take a slot. Listing and reading pipelines, workflows, routines, and workflow runs do not take a slot. Listing pending cards does not take a slot. Answering a question, resolving an approval, and reading the decision journal do not take a slot. Reading the vocal briefing and the next decision do not take a slot. Reading `realise`, `en_cours`, and `plan` does not take a slot. `decide` takes a slot only when the chosen action is one that already takes a slot. Deleting a task, parking an idea, listing ideas, searching memory, listing or writing a memory rule, posting a notification, listing workspaces, listing triggers, creating a trigger, a dry trigger test, creating a routine, and updating a routine do not take a slot. A created trigger and a created routine are stored switched off. `update_routine` cannot set `enabled` to true: a person switches a routine on in the Triggers page. Changing `agent_name`, `prompt`, `cron_expr`, `task_type`, or `project` is sent with `enabled` false, and the tool returns `needs_activation`. A rename, or `enabled` false alone, leaves the switch as sent. No routine update takes a slot. `test_trigger` with `execute` true runs the trigger even when it is switched off. That call takes one slot, however many `task` actions the trigger has (a created trigger has at most five). The host reads `GET /api/triggers` with no query before taking the slot and refuses the run, with no slot and without calling the test route, unless the source is `schedule` or `event` and every action is `todo`, `task`, or `notify`. A script, webhook, or workflow action, or a webhook source, is refused. `add_memory_rule` does not take a slot. Tier `core` is copied into every agent's prompt on that scope. Scope `global` with tier `core` reaches every agent. A run whose input is refused does not take a slot. A run the daemon answers with an error still does: the slot is taken before the call. The daemon token is a super-administrator, so this ceiling is the host's own quota.

The mission tools, the kanban tools, the project and agent tools, the pipeline, workflow, and routine tools, the pilot tools, and the vocal briefing are mounted by the host on `POST /mcp`, in front of the plugin tools. The follow-up tools are on that plugin list, so the standalone host exposes them with the rest. Claude, ChatGPT, and Grok use this host. The plugin inside the daemon is not a client target. They need the same plugin bearer. They are absent when the plugin runs inside the daemon. The vocal briefing stays on the host because that plugin identity only sees the missions and tasks it created: it has no pending-card facade, no project workspace, and it does not call GitHub. A client of the daemon route does not see `activity_report`, `next_decision`, or `decide`. It does not see `realise`, `en_cours`, or `plan`. They do not add a manifest permission of their own. The host does not call `ctx.agents`, so `projects:read`, `agents:read`, and `messages:send` are not declared. It does not call `ctx.pipelines`, `ctx.workflows`, or `ctx.routines`, so `pipelines:read`, `pipelines:run`, `workflows:read`, `workflows:run`, and `routines:read` are not declared. It does not call `ctx.questions`, so `questions:read` and `questions:answer` are not declared. `apply()` listens for `turn_complete`, `event`, and `mission_complete` when the daemon provides them. The host's `events.on` does not forward the bus. `events:subscribe` and `missions:transcript` are declared for the plugin inside the daemon. It does not call `ctx.missions.kill`, `ctx.traces`, `ctx.kanban.todos`, `ctx.memory`, `ctx.notifications`, `ctx.triggers`, or `ctx.routines` create and update, so `kanban:delete`, `todos:read`, `todos:write`, `memory:read`, `memory:write`, `notifications:write`, `triggers:read`, `triggers:write`, `triggers:execute`, and `routines:write` are not declared. A run sends exactly `{ input }`. `input` is a JSON object of at most 64 KiB. `draft`, backend, model, permission, and overrides are refused, including as keys of `input`. `draft` would run the unpublished graph, so it is never sent. The projections drop prompts, drafts, run context, triggers, owners, and override fields. A pipeline keeps the `{{input.name}}` keys, so a run still knows what to pass. A workflow get keeps the node id and type only. The list and the detail are projections: the prompt, the transcript, the overrides, the owner, and the working directory are not returned. `GET /api/missions/:id` with no query is sent as `view=status`. The same route accepts `tail` of `3`, `8` or `24` and nothing else. `get_reply` and `wait` send one of those after the status read, copy the assistant text, and drop the events. The host tries `8` first, then `24` when that page has no assistant text, then `3` when `24` does not fit in 1 MiB. A `24` that did not fit is not requested again for that mission. `view=raw`, `before`, and any other tail are refused before the network. The message tool reads one event (`GET /api/missions/:id/messages/:eventId`) and returns at most 20,000 characters of its text. A task projection drops the same kind of field: overrides, attachments, and the worktree path. Description and comment are cut at 20,000 characters. A project row is `slug`, `name`, and `status`. An agent list row is `name`, `role`, `project`, and `orchestrator`. A detail adds `reports_to` and `ephemeral`. The system prompt, privileged config, MCP servers, secrets, skills, and absolute paths are not returned. `POST /api/messages` is the only write of this group. `from_mission` and `from_agent` are fixed by the host (`00000000-0000-4000-8000-0000000000aa` and `plugin:timon-mcp`). The caller cannot set them. The body is at most 20,000 characters. `kind` is `msg` or `request`. A work-return payload is refused before the network. No route writes an agent, a file, a skill, an MCP server, or a project.
| Tool | Role |
| --- | --- |
| `list_all_missions` | Every mission. Optional `project`, `agent` (a display name, including `_eph-…`), and `status` (`running`, `completed`, `failed`, `terminated`). No prompt. |
| `get_mission_state` | State of one mission. No prompt. |
| `get_mission_message` | One message of that mission, by `event_id`. The text is cut at 20,000 characters. |
| `send_mission` | Follow-up on any mission. Counts against the window. |
| `steer_mission` | Redirects the turn in progress. Counts against the window. |
| `interrupt_mission` | Interrupts the turn. Does not count against the window. |
| `stop_mission` | Stops one mission. Counts against the window. |
| `stop_scope` | Stops one `agent` (a display name, including `_eph-…`) or one `project`, not both. Counts against the window. |
| `launch_mission` | Starts `_main` or `<project>.<role>`. No override. Counts against the window. |
| `list_all_tasks` | Every task. Optional `project`, `agent` (a display name, including `_eph-…`), `status` (`PENDING`, `IN_PROGRESS`, `DONE`, `BLOCKED`), and `type`. Only `status` is sent. No description. A body past 8 MiB is `too_large`. |
| `get_task` | One task, including description, base, blocked reason, and done comment. |
| `add_task` | Creates `code`, `review`, `merge`, `research`, `doc`, or `chore` on an existing project and an existing agent (`_main` or `<project>.<role>`). Optional `base`, `deps`, and `priority`. No override. Counts against the window. |
| `update_task` | Title, description, priority, dependencies, or agent. At least one. |
| `move_task` | Status. `BLOCKED` requires `reason` (`blocked_reason`). Optional `comment` is `done_comment` on the same request, stored only when the status changes. |
| `list_projects` | Projects: `slug`, `name`, `status`. No absolute path. Optional `limit` (1..100) is applied by the host. No query is sent. |
| `list_agents` | Agents, including an ephemeral `_eph-…`: `name`, `role`, `project`, `orchestrator`. Optional `project` and `limit` are applied by the host. No query is sent. No prompt, config, MCP server, secret, or skill. |
| `get_agent` | One agent by a path-safe display name, including `_eph-…`. Adds `reports_to` and `ephemeral`. Same projection as the list. |
| `send_agent` | Direct message to an existing agent. `from_mission` and `from_agent` are fixed by the host. `kind` is `msg` (default, no wake, no quota) or `request` (wakes, counts against the window). No work-return payload. |
| `list_pipelines` | Pipelines: id, name, description, `{{input.name}}` keys, and steps (id, agent, type, deps_on, priority). No prompt, override, or owner. Optional `limit` (1..100, 50 when omitted) is applied by the host. No query is sent. A body past 8 MiB is `too_large`. |
| `get_pipeline` | One pipeline. Same projection as the list. |
| `run_pipeline` | Runs a pipeline. `input` is the only field sent. Counts against the window. The result is the run id and the step task ids. |
| `get_pipeline_run` | One pipeline run and its steps (task, agent, type, status). The run input and the step prompts are not returned. |
| `list_workflows` | Workflows: id, slug, name, description, project, enabled, published version, agent, and the last run's id and status. No draft, no owner. Optional `project` and `limit` are applied by the host. No query is sent. |
| `get_workflow` | One workflow by id or slug. Adds the node id and type. No node config, prompt, or script. |
| `list_workflow_runs` | Runs of one workflow: id, version, status, start, end, and error. No context, input, trigger, or owner. |
| `run_workflow` | Runs the published version. `input` is the only field sent. `draft` is refused. Counts against the window. |
| `list_routines` | Routines: id, name, agent, task type, cron, enabled, project, and the run times. No prompt, no owner. Does not enable or disable. Optional `project` and `limit` are applied by the host. |
| `get_routine` | One routine. Same projection as the list. |
| `list_pending` | Questions, kanban plans, and tool approvals still waiting. An approval adds `command`: a 160-character redacted preview of the non-empty input command, or, when that is absent, of a tool name that is one backtick segment covering the whole name (`tool_name` is then `shell`). No other input. The same `command` is on the webhook. Optional `mission_id` and `limit` (1..100, 50 when omitted) are applied by the host. No query is sent. A body past 1 MiB is `too_large`. Does not answer a card. |
| `answer_question` | Answers a waiting question or kanban plan. `answers` is keyed by the question text, or `plan` is the kanban answer, or `cancel: true` closes the form. One of the three. Optional `relay_channel` defaults to `hermes`. The status is the one the daemon accepted. Does not take a slot and does not emit the webhook. |
| `resolve_approval` | `allow` or `deny` on a tool approval. `deny` takes an optional `message` of at most 2000 characters. `scope`, `paste`, and a rewritten tool input are refused before the daemon is called. Does not take a slot and does not emit the webhook. |
| `list_decisions` | The decision journal, newest first. Optional `limit` is 1 to 100 and 50 when omitted. No address. Does not call the daemon and does not take a slot. |
| `activity_report` | Spoken briefing. `scope` is `global`, `workspace`, or `project`. `slug` is required unless `scope` is `global`. `since` is a duration (`24h`, `7d`, `90m`) or an ISO time; omitted means 24 hours. Returns `spoken`, `items`, `counts`, and `omissions`. Does not take a slot. Absent inside the daemon. |
| `next_decision` | The next waiting question, plan, or approval in that briefing. `spoken` says the question, the plan title, or the approval command. A form with several questions is filled in the application: only `annuler` and `passer`. Same optional `scope` and `slug`. Does not take a slot. Absent inside the daemon. |
| `decide` | Runs the chosen option of a briefing handle through the tool that option already names. Optional `comment`. Same journal as `answer_question` and `resolve_approval`. `passer` calls no tool, writes no journal row, and moves the card to the end of the queue. A launch or a stop still takes a spawn slot. Absent inside the daemon. |
| `realise` | Ex post, workspace then project. Default window: the last 7 days (`depuis` is `7d`, `24h`, `90m`, or `YYYY-MM-DD`). Done tasks, merged pull requests with date and short SHA, ends reached or abandoned, and the gap when it is known. `format` `json` adds the tree. Does not take a slot. Absent inside the daemon. |
| `en_cours` | Cascade workspace, project, lot, session. Lot: agent, pull request (brouillon or prête), CI, Codex verdict. Session: short id, turn, steps done out of the list, current step, last action, and how long ago. Anything waiting on the operator is marked and listed first. Finished items are left out. `format` `json` adds the tree. Does not take a slot. Absent inside the daemon. |
| `plan` | Unreached ends by the preference scale, then by kanban priority. Lots still to do, rare resources, the level a permanent project must hold, and fini quand for an ephemeral project (or fiche à écrire). What waits on the operator is marked and listed first. `format` `json` adds the tree. Does not take a slot. Absent inside the daemon. |
| `kill_mission` | Stops one mission. Same route as `stop_mission`. Takes a slot. |
| `fork_mission` | Forks a mission onto `_main` or `<project>.<role>`. Optional `message`. No backend, model, or reasoning effort. The summary is cut at 20,000 characters. Takes a slot. |
| `summarize_mission` | Summarizes one mission. `force` true recomputes it. The summary is cut at 20,000 characters. Takes a slot. |
| `search_missions` | Searches past missions. Optional `q`, `project`, `agent` (a display name), `since`, `until`, and `limit` (1..100, 30 when omitted). The mission prompt is not returned. At most 100 hits are returned. `total` counts the hits accepted before that cap. `truncated` is true when some were left out. `count` is the daemon count when it sent one, otherwise the raw hit length, not `total`. A body past 1 MiB is `too_large`. Does not take a slot. |
| `get_mission_trace` | One causal trace, by trace id or mission id. `span_limit` is 1..200 and 50 when omitted. `include_payload` defaults to false. When true, span `input`, `output`, and `error` are cut at 2,000 characters. Message text is cut at 20,000 characters. The prompt, the task description, and absolute paths are not returned. At most 50 missions, 100 tasks, and 50 messages are returned. `missions_total`, `tasks_total`, and `messages_total` count those accepted before that cap. `missions_truncated`, `tasks_truncated`, and `messages_truncated` are true when some were left out. Spans are cut at `span_limit`. `spans_truncated` is true when the daemon says so or the host left some out. `spans_total` is the daemon count, not the number returned. A body past 1 MiB is `too_large`. Does not take a slot. |
| `delete_task` | Deletes one task. `confirm` must repeat `task_id`, or the call is refused before the network. No chain. Does not take a slot. |
| `list_project_todos` | Project ideas. Optional `status` (`open`, `done`, `promoted`, `all`), `project`, `urgency`, and `progress`. Notes are cut. At most 200 ideas are returned. `total` counts the ideas accepted before that cap. `truncated` is true when some were left out. `open` is the daemon open count, not `total`. Does not take a slot. |
| `add_project_todo` | Parks an idea. It does not create a task and does not take a slot. `author` is not a parameter. |
| `promote_project_todo` | Turns an idea into a task for `_main` or `<project>.<role>`. Optional `type`, `base`, `priority`, and `project`. No pipeline, trace, backend, or model. Takes a slot. A second promote is a conflict. |
| `search_memory` | Searches durable memory. Hits keep `scope`, `id`, `kind`, and a short text. An absolute path is not returned. At most 100 hits are returned. `total` counts the hits accepted before that cap. `truncated` is true when some were left out. `count` is the daemon count when it sent one, otherwise the raw hit length, not `total`. Does not take a slot. |
| `list_memory_rules` | Memory rules. Optional `scope` (`agent`, `project`, `role`, `global`), `project`, and `agent`. At most 200 rules are returned. `total` counts the rules accepted before that cap. `truncated` is true when some were left out. Does not take a slot. |
| `add_memory_rule` | Adds one rule. `scope`, `kind`, and `text` are required. `source` is not a parameter. Tier `core` is copied into every agent's prompt on that scope. Scope `global` with tier `core` reaches every agent. Does not take a slot. |
| `remove_memory_rule` | Deletes one rule. The id is a positive integer. Does not take a slot. |
| `notify` | Posts a `report` or an `alert`. `title` is required. Optional `body`, `urgent`, `task_id`, and `mission_id`. `action_required` is not a type. Does not take a slot. |
| `list_triggers` | Schedule and event triggers. Optional `source`. Each row has `other_actions`: true when an action is not `todo`, `task`, or `notify` (that action is not returned). At most 5 runnable actions are returned on a row. `actions_total` counts the runnable actions accepted before that cap. `actions_truncated` is true when some were left out. Webhook triggers are not listed. Secrets are not returned. Does not take a slot. |
| `create_trigger` | Creates a schedule or event trigger, stored switched off. One to five actions: `todo`, `task`, or `notify`. Script, webhook, and workflow actions are refused. Does not take a slot. |
| `test_trigger` | Dry-runs a trigger. `execute` true runs it even when it is switched off, after a read that refuses a webhook source or any action other than `todo`, `task`, or `notify`. That run takes one slot however many `task` actions it has. A dry run does not take a slot. `proposals` and `hooks` are not trigger ids. |
| `create_routine` | Creates a routine, stored switched off. `name`, `agent_name`, `prompt`, and `cron_expr` are required. The prompt is not returned. `enabled` is not a parameter. Does not take a slot. |
| `update_routine` | Updates one routine. At least one field. `enabled` true is refused. A change to the agent, the prompt, the cron, the task type, or the project is stored switched off (`needs_activation`). A rename, or switching it off, does not. The prompt is not returned. Does not take a slot. |
| `list_workspaces` | Workspaces: `slug`, `name`, `color`, lead agent, and project slugs. No absolute path. At most 100 project slugs are returned on a workspace. `projects_total` counts the slugs accepted before that cap. `projects_truncated` is true when some were left out. `list_projects` does not return them. Does not create or edit a workspace. Does not take a slot. |

`PUT /api/tasks/:id` is the only task write besides creation. The body is a whitelist: `title`, `description`, `agent_name`, `priority`, `deps`, `status`, `blocked_reason`, `done_comment`. Release 0.1.8 stores `done_comment` only when that same request changes the status, so a comment is a field of `move_task` and not its own tool. A comment sent alone is not a call. Creation adds `type`, `project`, and optional `base`. Backend, model, permission, skills, MCP servers, tools, fallback, and any other field are refused before the network. `create_task` stays a chore for `<project>.main`.

In this mode `summary` is null. The mission route used here does not carry one.

Public paths keep the daemon limits: 60 requests a minute per address, a body of at most 64 KiB, and a cross-site POST is refused. The address is the socket peer. `X-Real-IP` is used only when `TIMON_MCP_TRUST_PROXY=1` and that peer is loopback, which is how the reverse proxy on this machine reaches the host. The proxy must set `proxy_set_header X-Real-IP $remote_addr;`. Any other value of the setting, or a peer that is not loopback, ignores the header. `X-Forwarded-For` is ignored. `GET /health` is not a public path.

Any response sent before that body has been read leaves through one exit: `Connection: close`, then at most 1 MiB of the unread body is discarded over at most 5 seconds, then the socket is destroyed. That covers a non-public path, an unknown prefix, a method this host does not serve, a cross-site POST, a body past 64 KiB, a rate limit, and any later status written while the body is still unread. The server also stops incomplete headers after 10 seconds and an unfinished request after 30 seconds. An idle socket is closed after 120 seconds. `wait` writes nothing for up to 50 seconds. That handler can also make three daemon reads: one before the countdown starts, one poll still in flight when the countdown ends, and one final read. Each read is capped at 20 seconds. Ten seconds of margin keep the last read from losing the socket. Incomplete requests are checked every second, so those deadlines fire on time.

Pending cards are read from `GET /api/permissions` and projected before they leave the host. A question (`ask_user` whose payload validates) keeps the whitelist of the question facade: `type` `question`, `id`, `mission_id`, `agent`, `created_at`, `expires_at`, `questions` (`question`, `header`, `options` of `label`, `description`, and `actor` when it is `agent` or `user`, `multi_select`, `placeholder`), and `plan` set to `null`. A kanban plan is `type` `series_plan`, with `questions` empty and `plan` holding `title` (the chantier) and `volets` (`title`, `description`, `group`). Anything else, including an `ask_user` payload that does not validate, is `type` `approval` with `tool_name` (or the literal `tool` when the name is not safe) and `command`. This is a webhook contract change: an approval's webhook now carries `command`, the same value as `list_pending`. `command` is the tool input's `command` when that value is a non-empty string. Otherwise, when `tool_name` is one backtick segment that covers the whole string, `command` is the text inside the backticks and `tool_name` is the literal `shell`. The backticks are not trimmed: a surrounding space, two segments, or a partial wrap stays `tool` and does not supply `command`. A non-empty `input.command` keeps priority and the tool name stays the safe name or `tool`. The preview is cut to 160 characters. A bearer token and a hex run of 32 or more characters are replaced by `[redacted]`. A dashed UUID is not such a run, because the dashes split it. `command` is `null` when neither source is present. The webhook projection of an approval is `type`, `id`, `mission_id`, `agent`, `created_at`, `expires_at`, `tool_name`, and `command`. It has no `entry`, no `input`, no `shell_command`, and no `script_previews`. Every other input field is omitted. `shell_command`, `script_previews`, `tool_use_id`, `scopes`, `choices`, and `onPaste` are never copied, on either path. A question or a kanban plan keeps its whitelist on both paths and does not carry `command`. `expires_at` is `created_at + timeout_ms` when `timeout_ms` is a positive safe integer, otherwise `null`. A card whose id is not a lowercase UUID, whose mission id is not one this host already accepts, whose agent is not a displayable daemon name (`[A-Za-z0-9._-]{1,255}`, one directory, including an ephemeral `_eph-…` id; `.` and `..` are dropped), or whose `created_at` is not a non-negative safe integer is not projected. The host logs `pending card dropped id=<id>` when that id is a string, and `pending card dropped` otherwise. The line carries the id alone and does not include the card. While that id is still in the daemon list, the host treats the raw id as seen and does not emit `resolved`. `resolved` is emitted only when the id is absent from a complete list. `list_pending` returns `{ cards }` from a fresh read. It does not use the sqlite table below.

The host polls that same route on a timer. `TIMON_MCP_PENDING_INTERVAL_MS` is the gap in milliseconds (default 5000, minimum 1000, maximum 60000). An empty value uses the default. Any other value refuses to start, with the text `TIMON_MCP_PENDING_INTERVAL_MS is invalid`. The first poll waits one interval. A tick that arrives while a pass is still reading is ignored. The pass enqueues webhook work and returns without waiting for a try, a retry, or a timeout. Card ids are stored in the host sqlite table `host_pending_cards`, so a restart does not send `pending` again for an id already recorded. Webhook occurrence counts are stored in `host_pending_webhook_seq` and stay when resolved rows are deleted. Resolved rows are kept up to 200 and the oldest are deleted past that. A card that was not stored, or that was stored as `resolved` and has come back, produces the event `pending`. A stored `pending` id that is absent from a complete list produces `resolved`, using the projection that was stored. An approval stored before `command` existed has no such key: the resolved webhook adds `command: null`, because the original command cannot be recovered. A stored question or kanban plan is sent unchanged and still has no `command`. A stored `pending` id that the list still contains, but that this host cannot project, stays `pending` and is not sent again. A projection that changed while the card is still pending is written back and is not sent again. A poll that fails, or a list of more than 200 cards, changes nothing: a missing tail must not look resolved. The log then says `pending poll failed`, `pending poll too_large`, or `pending list is over the cap`, and does not include the body. With no webhook URL the poll still records ids, and nothing is sent. A recorded id is not sent again as `pending` if a URL is set later. A `resolved` event can arrive for a card that was recorded before that URL was set, once the card leaves a complete list. A card that was never recorded does not produce `resolved`.

`TIMON_MCP_PENDING_WEBHOOK_URL` is that URL. Leave it unset or empty to send nothing. `https` is required. `http` is accepted only when the host is `127.0.0.1`, `localhost`, or `::1`. A userinfo, a query, a hash, a space, or a length past 2000 characters is refused before the process listens, with the text `pending webhook URL is invalid`. The message does not include the URL. Redirects are not followed: a 3xx is a failed attempt. `TIMON_MCP_PENDING_WEBHOOK_SECRET` is required when a URL is set. It is a string of 16 to 512 characters, read from the environment file, and it is never written to the repository, a test, a journal, or a log. A missing or unusable secret refuses to start with the text `pending webhook secret is missing`, and that text does not include the secret. The secret is not a settings key. A secret that starts with `whsec_` is a Standard Webhooks secret: the host base64-decodes the characters after the prefix and uses those bytes as the key of `webhook-signature`. Those characters must be canonical base64 (alphabet `A-Za-z0-9+/`, `=` padding, and encoding the decoded bytes returns the same text). Otherwise the host refuses to start, with the text `pending webhook secret is not valid base64`, and that text does not include the secret. A secret that does not start with `whsec_` uses its UTF-8 bytes as that key. `x-timon-signature` always uses the secret string as given, including a `whsec_` prefix when one is present. It does not use the decoded bytes.

Each event is one `POST` of `{"event":"pending"|"resolved","card":<projection>}`. The headers are `content-type: application/json`, `x-timon-timestamp` (Unix milliseconds, decimal), and `x-timon-signature` (`v1=` plus the hex HMAC-SHA256 of `${timestamp}.${rawBody}`, where `rawBody` is the exact bytes of the POST). The same POST also carries the Standard Webhooks headers. `webhook-id` is `<event>_<card id>_<n>`, for example `pending_` followed by the card UUID and `_1`. `n` is a decimal count of that event for that card, starting at 1. Every attempt of one occurrence sends the same id. The next time that event is recorded for the card, the count is one higher, so `pending`, then `resolved`, then `pending` again are three ids, and a later `resolved` is a fourth. The counts are `pending_seq` and `resolved_seq` in `host_pending_webhook_seq`. They are written in the same transaction as the card row, and only once that occurrence's delivery tries have finished. A restart before that write sends the same occurrence again with the same id. A restart after it does not send the occurrence again. The value is the event name, the card id with control characters removed, underscores, and the decimal count, so it can be an HTTP header. `x-timon-timestamp` and `x-timon-signature` are unchanged. `webhook-timestamp` is that same clock reading, written as Unix seconds. `webhook-signature` is `v1,` plus the base64 HMAC-SHA256 of `${webhook-id}.${webhook-timestamp}.${rawBody}`, using the key rule above. Each attempt takes a new timestamp and signs both headers again. The id does not change, and `x-timon-timestamp` stays the millisecond value: it is not rewritten from the seconds. The receiver should read the raw body, reject a timestamp more than five minutes from its clock, and compare with a constant-time check:

```js
import { createHmac, timingSafeEqual } from 'node:crypto';

const MAX_SKEW_MS = 5 * 60 * 1000;

function verifyPendingWebhook(secret, rawBody, timestampHeader, signatureHeader) {
  if (!/^[0-9]{1,16}$/.test(timestampHeader)) return false;
  const timestamp = Number(timestampHeader);
  if (!Number.isSafeInteger(timestamp) || Math.abs(Date.now() - timestamp) > MAX_SKEW_MS) return false;
  const expected = createHmac('sha256', secret).update(`${timestampHeader}.${rawBody}`).digest('hex');
  const got = signatureHeader.startsWith('v1=') ? signatureHeader.slice(3) : '';
  const a = Buffer.from(expected, 'hex');
  const b = Buffer.from(got, 'hex');
  return a.length === b.length && a.length > 0 && timingSafeEqual(a, b);
}
```

The Standard Webhooks check uses the same body and the key rule above. Hermes Agent checks these headers (`webhook-id`, `webhook-timestamp`, `webhook-signature`):

```js
import { createHmac, timingSafeEqual } from 'node:crypto';

const MAX_SKEW_S = 5 * 60;

function standardWebhookKey(secret) {
  if (secret.startsWith('whsec_')) return Buffer.from(secret.slice('whsec_'.length), 'base64');
  return Buffer.from(secret, 'utf8');
}

function verifyStandardWebhook(secret, rawBody, idHeader, timestampHeader, signatureHeader) {
  if (!/^[0-9]{1,16}$/.test(timestampHeader)) return false;
  const timestamp = Number(timestampHeader);
  if (!Number.isSafeInteger(timestamp) || Math.abs(Math.floor(Date.now() / 1000) - timestamp) > MAX_SKEW_S) return false;
  const expected = createHmac('sha256', standardWebhookKey(secret))
    .update(`${idHeader}.${timestampHeader}.${rawBody}`)
    .digest('base64');
  const got = signatureHeader.startsWith('v1,') ? signatureHeader.slice(3) : '';
  const a = Buffer.from(expected);
  const b = Buffer.from(got);
  return a.length === b.length && a.length > 0 && timingSafeEqual(a, b);
}
```

Hermes Agent subscribes the route with the same secret. The command takes the route name, not a URL (`hermes webhook subscribe --help`):

```
hermes webhook subscribe <name> --secret <the same secret>
```

`<name>` is the route name. Hermes receives the POST at `/webhooks/<name>`. Set `TIMON_MCP_PENDING_WEBHOOK_URL` to that URL. Pass `--secret`: without it, Hermes generates a different secret. This package does not create the subscription.

Deliveries run on a separate queue. At most 4 run at once, and at most 32 are outstanding, waiting and in flight together. A card that does not fit is left unrecorded; a later poll tries it again. The log then says `pending delivery queue is full`, with no card body. A delivery is tried three times. The waits before the second and third tries are 200 ms and 800 ms. Each try stops after 5 seconds. The card is recorded after those tries finish, including when they fail, so a later poll does not send that event again. A restart before the record still sends it, with the same `webhook-id`. After the third failure the host logs `pending webhook abandoned event=<event> id=<card id>` and does not log the body, the URL, the secret, the decoded key, or a signature. The caller that receives the webhook is configured by the operator. This package does not wire that caller.

An example user unit is `deploy/timon-mcp-standalone.service`. It loads `EnvironmentFile=-%h/.config/timon-mcp/standalone.env` and contains no secret. `deploy/timon-mcp-standalone.env.example` lists the variable names, including the webhook URL, the webhook secret, and the poll interval, with no values. The operator copies it, fills the secret outside the repository, replaces `ExecStart` with the checkout (the program, `host/` and `lib/` stay together), and installs the unit. This package does not install it.

### Answering a waiting card

`answer_question` answers a question or a kanban plan. `resolve_approval` allows or denies a tool approval. `list_decisions` reads the journal. None of the three is a plugin tool, none takes a spawn slot, and none is present when the plugin runs inside the daemon.

The card id is a lowercase UUID. `answer_question` takes `answers` (an object keyed by the question text; each choice is one of the offered options, and `choices` is accepted only on a multi-select question) or `plan` (`mode`, `roles`, and optional `groups` and `note`). An optional `note` on a question is trimmed and omitted when blank. `cancel: true` sends no answer. `resolve_approval` takes `behavior` `allow` or `deny`, and `deny` takes an optional `message` of at most 2000 characters. `scope`, `paste`, and `updatedInput` are not parameters. A call that names one of them, or any other field, is refused before the daemon is called. `relay_channel` is optional and defaults to `hermes`. It is the only accepted channel. `decided_by` is not a parameter.

Before it posts, the host reads `GET /api/permissions` and uses the card that is there now. A missing id is `card not found`. A question tool on an approval, or an approval tool on a question or a plan, is refused and nothing is posted. The body of `POST /api/permissions/:id/resolve` is then exactly one of:

- `{ "behavior": "allow" }`
- `{ "behavior": "deny" }` or `{ "behavior": "deny", "message": "..." }`
- `{ "behavior": "allow", "updatedInput": { "answers": {}, "note": "..." } }` (`note` only when it has text)
- `{ "behavior": "allow", "updatedInput": { "plan": {} } }`
- a cancel, which is `{ "behavior": "deny", "message": "<the form-cancelled text>" }`

`GET /api/auth/me` runs only after that body is valid, and only to read `user.id`. A null user is recorded as `daemon-token`. Any other shape is refused with `account id is unusable`, and the resolve route is not called. The rest of `/api/auth/me` (the address, the name, the preferences) is not logged, not stored, and not returned by a tool. The host does not serve `/api/auth/me`.

The tool result is `{ id, type, status }`. `status` is what the daemon accepted. `{ "ok": true }` means the body above was accepted: an approval is `allow` or `deny`, a question or a plan is `answered`, and a cancel is `cancelled`. A `behavior` echoed by the daemon replaces the one that was sent. Anything else, including a non-200 that is not 404, is `daemon refused the decision` and is not journalled. 404 is `card not found` and is not journalled.

A successful decision is one row in `host_decisions`: the card id, the type (`question`, `series_plan`, `approval`), the status (`allow`, `deny`, `answered`, `cancelled`), the time, `decided_by`, and `relayed_by`. `relayed_by` is `static:<channel>` for the static bearer, or `<subject>:<channel>` where `<subject>` is the SHA-256 of the OAuth address already stored for that token. The address itself is not written. `list_decisions` returns those columns, newest first. `limit` is 1 to 100 and 50 when omitted. It does not call the daemon.

Answering does not write `host_pending_cards` and does not post the webhook. The next poll sees the card gone and emits `resolved` once, the same way a card that disappears for any other reason does.

### Vocal briefing

`activity_report`, `next_decision`, and `decide` are a spoken view of the same host. They are not plugin tools. Inside the daemon the plugin identity cannot list every mission, every task, the waiting cards, the workspaces, or the GitHub repositories, so the three tools are not mounted there.

`realise`, `en_cours`, and `plan` are the three doctrine views on the same host. They are not plugin tools. `realise` is the ex post of the last 7 days unless `depuis` says otherwise. `en_cours` is the cascade workspace, project, lot, session, with anything waiting on the operator marked and listed first. `plan` lists unfinished ends. `format` `json` adds the tree beside the text. A finished task or mission disappears from `en_cours`. A task with no project is listed under `(sans projet)` when no filter is set. GitHub is read through `gh`, four repositories at a time, cached for five minutes, and stopped after about ten seconds. One failed source does not drop the view: the text names it and keeps the rest. The Codex verdict is the `codex-review-state:v1` block written by `chatgpt-codex-connector[bot]`. A checkout that is not a directory is treated as GitHub down, and `gh` is not called for it.

`activity_report` reads missions (`running`, `failed`, `completed`, `terminated`), tasks (`BLOCKED`, `PENDING`, `IN_PROGRESS`), `GET /api/projects`, and `GET /api/permissions`. Those routes are already on the closed list. No new daemon route is added. The project workspace is the `workspace` field of that project list. The working directory is used only to resolve `origin` and is not returned, not stored, and not logged. Open pull requests are read with `gh`, four repositories at a time, and cached for five minutes. The whole read stops after about ten seconds. Pulls that arrived are kept, and `spoken` says in one sentence that GitHub could not be reached. Color in that output is ignored, so a forced color is not an outage. A pull request with no review decision is ready to merge when it is not a draft, its merge state is `CLEAN`, and its checks are green; any other non-draft is waiting for a review. `APPROVED`, `REVIEW_REQUIRED`, and `CHANGES_REQUESTED` keep their meaning: approved and clean is ready, the other two are in review, and an approved pull that is not clean is left out. A draft is left out.

`spoken` is short French: priorities first, then a marker `point 1`, `point 2`, and so on, and it ends with how many decisions are waiting. It carries no identifier, SHA, URL, branch name, or issue number (`#40`, `Refs #33`, a leading `1.`). A name that starts with an underscore is spoken without that underscore (`_main` becomes `main`). A plain pair of words with a slash (`client/serveur`, `CI/CD`) stays, and the slash is read as a space. A branch token (`feat/x`, `fix/y-2`, `owner/repo-name`, `timon/task/…`) is dropped. A sentence cut short ends on `…` and does not gain another period. `items` keep the marker as `handle` (`point-1`) and a priority of `urgent`, `important`, or `info`. Each action is a tool call that is already filled (`answer_question`, `resolve_approval`, `move_task`, `stop_mission`, or `ask_main`). `passer` is not one of those calls. `counts` has a total and one row per project. Work waiting to be started has its own total, `pending`, beside `active`, on the overall total and on each project row. The opening sentence says that waiting work on its own: `un travail est en attente de démarrage`, or `N travaux sont en attente de démarrage`. The order is: waiting human decisions, failures and blocked tasks, pull requests that are ready to merge, pull requests in review, work in progress, work waiting to be started, finished work. The opening sentence counts reviews as well as ready pulls, so a review still past the first six points is heard.

The marker is stored in `host_report_handles` for 30 minutes, derived from the underlying object. The same object keeps the same marker across the three tools. A consumed row keeps the time it was consumed. Later briefings do not extend that time, so a treated point that is not a card can come back after 30 minutes when the object is still there. `next_decision` returns the next question, plan, or approval. `spoken` names the subject, not only the kind of card: `Décision 1 sur 4, projet …. <question>. Options : un, … ; deux, … ; passer, passer cette décision.` A plan speaks its title. An approval speaks `command` (the same preview `list_pending` returns) when that command can be read in full, and then offers `autoriser`. Absolute paths, tokens, hex runs, and branch tokens are removed before it is read. If any of that was removed, or the line was cut to fit, `spoken` says `Commande abrégée, la cible n'est pas lisible à la voix` and then what remains, and the only options are `refuser` and `passer`. The same two options are offered when `command` is missing: `spoken` names the tool (`Outil Bash, commande non lisible à la voix`), or says `commande non lisible à la voix` when the tool name cannot be read either. A form with more than one question is not filled by voice. `spoken` says how many questions it has and that it is filled in the application. The only options are `annuler` and `passer`. The result also has `handle`, `options` (`key`, `label_spoken`), and `remaining`. `decide` runs the chosen option through the existing tool, so the journal and the spawn window are the ones that tool already uses, then returns one sentence and the following decision, or `Plus aucune décision.` `decide` claims the marker before the action. The marker is released only when the failure happens before that action, and the same handle can be chosen again. When the action may already have started, the marker stays claimed and `spoken` says `L'action est peut-être partie.` Choosing that handle again does not run the action. When the action has returned and the next decision cannot be read, the marker stays claimed. `spoken` keeps the result and then says `La décision suivante n'a pas pu être lue.` `next` is `Plus aucune décision.` When `ask_main` returns `status_unread`, the mission was started and its status could not be read. `decide` keeps the marker, returns a success, includes `mission_id`, and `spoken` says `Le pilote est lancé, mais son statut n'a pas pu être lu.` That sentence does not include the id. `passer` calls no tool and writes nothing to the decision journal. It sets `deferred_at` and the card goes to the end of the queue for this session. The card stays in the briefing. `next_decision` and `decide` do not call GitHub. They reuse the pull list kept by the last `activity_report` in this process, for 30 minutes. `decide` resolves a handle on the period stored with that marker, the same `since` as the `activity_report` that issued it, including a period longer than 24 hours. When no period was stored, the last 24 hours are used. When `scope` and `slug` are omitted, `decide` uses the scope stored with that marker and reads the point from its underlying object, so a full briefing ceiling does not answer `unknown handle`. A point outside that period, or a pull request this process has not briefed, stays in `items` from the briefing that listed it: its `actions` are already filled, and `decide` answers `unknown handle`. A project or workspace briefing drops other scopes before it keeps at most 24 points, so higher-ranked work elsewhere does not hide this scope. When the task list for one status exceeds the body cap, that status is not treated as empty: `spoken` says `Les tâches bloquées n'ont pas pu être lues.` (and the same sentence for tasks that are waiting or in progress) and `omissions` lists `{ status, spoken }`. The other statuses and the rest of the briefing stay.

### Answering a card by hand

Check to run later against a daemon when a mission is started on purpose. Not part of `npm test`, and it does not use a live Hermes.

1. Start the standalone host against the local daemon, with the static bearer or an OAuth client.
2. Start a mission that asks a question or raises a tool approval.
3. Read `list_pending`, or receive the `pending` webhook.
4. For a question or a kanban plan, call `answer_question`. For a tool approval, call `resolve_approval` with `allow` or `deny`. Do not send `scope`, `paste`, or a rewritten tool input.
5. `list_pending` no longer returns that id. The next poll emits `resolved` once. The mission continues.
6. `list_decisions` shows the card id, the type, the status the daemon accepted, `decided_by` (the account id from the daemon, or `daemon-token`), and `relayed_by` (the OAuth subject digest, or `static`, plus the channel). The address is not in that row.

Wiring this to Hermes on Telegram is a later step and needs an explicit go-ahead. It is not done here.

## Tests

No npm dependency: the stateless subset of MCP Streamable HTTP is a small JSON-RPC core in `lib/mcp/`. `@timon-ai/sdk` is not published. The contract tests (`node:test`) follow the documented daemon contract and use the fake context in `test/helpers/fake-ctx.js`. The SQL double in the tests uses `node:sqlite`. The plugin itself calls only `ctx.sql`.

The standalone host is covered by the same command. Those tests speak to an in-process fake daemon and do not call an installed daemon.

```bash
npm test
```

Distribution check, from this directory:

```bash
timon plugin check .
```
