# 0010: Core checks the caller's role from a signed assertion

Status: accepted (#613). Amended 2026-12-25: every request needs a sign-in that still stands (see "Amendment: a sign-in on every request").

## Context

Auth0 roles (`docs/auth0-setup.md`, #370) are enforced by `apps/web/proxy.ts` and `requirePermission` (#371), and both run inside Next. The browser sends every action straight to `/api/core/*`, which `tailscale serve` routes past Next (ADR 0004). Core has no sign-in, so once an assistant has a page (#382), anyone on the tailnet with an assistant sign-in could call a core mutation the role lacks. Gate writes stay safe: they need the owner's passkey signature.

## Options

1. **Route core-backed actions through Next route handlers** that call `requirePermission`, and make core refuse anything not from the web server. ADR 0004 rejected this: an extra hop, every route mirrored, and a second session layer. It also needs core to tell "from Next" from "from the browser", which takes a shared secret in core's environment.
2. **Core verifies the caller's role itself** from an assertion the web app signs. Chosen.

Rejected for option 2: trusting `Tailscale-User-Login`. It names a tailnet identity, not the Auth0 role, and ADR 0004 keeps it informational.

## Decision

- The web app, which holds the Auth0 session, signs a role assertion with an Ed25519 private key only it holds: `base64url(payload).base64url(signature)`, payload `{ sub, role, permissions, exp }`. `permissions` is what `ROLE_PERMISSIONS` gives the role, so the role-to-permission map stays in one place (`apps/web/lib/auth/permissions.ts`).
- The browser carries it as the cookie `eido_core_role` (`Path=/api/core; HttpOnly; Secure; SameSite=Strict`), short-lived and renewed by the web app while the Auth0 session lives.
- Core holds only the public key (`EIDO_CORE_ROLE_PUBLIC_KEY`, base64 SPKI, on the data plane's environment allowlist). It can check an assertion, never make one, so core still holds no secret.
- When the key is set, every state-changing request (anything but GET, HEAD, OPTIONS) needs a valid, unexpired assertion that lists a permission the route accepts (`packages/core/src/api/caller-role.ts`, the `ROUTE_PERMISSIONS` table). No or invalid assertion: 401. Missing permission: 403. A state-changing route with no row is refused for everyone, so a new route is closed until it is added to the table.
- When the key is unset (single-owner mode, no Auth0), the gate's session is the only way in. There is no assistant in that mode.
- The native app has no Auth0 session and signs nothing (#1330). It signs in to the gate with its Secure Enclave key, and the gate sets `eido_web_session` (#678), an Ed25519 token that names the owner. Core accepts that token as an owner assertion when no valid `eido_core_role` cookie is present: it reads the gate's public key once over the data-plane socket (`GET /web-session/key`, read-only, returns the public key and nothing else) and checks the token against it. A valid role cookie decides alone, so an assistant's cookie is never upgraded by a session. The owner holds every permission in the table. An unreachable gate means no key, and the request is refused (503). Nothing is configured by hand and core holds no secret. The gate is asked whether the session still runs (see the amendment).
- A read with no row needs a sign-in and no permission: either role may make it. A read can have a row too, and then needs the permission as a state-changing request does. The first is `GET /things/todos`, which names the to-dos that waiting approvals are about. Only the owner decides approvals, so only the owner may read it. `GET /password-notice`, which names items with a password in them, is the second. So may only the owner read their memories (ADR 0027) and the chats they were said in.

| Route                                                                                          | Permission (any of)            |
| ---------------------------------------------------------------------------------------------- | ------------------------------ |
| `PATCH /profile`, `PUT /default-entity`, `/entities*`, `PUT\|DELETE /entity-assignments`       | `profile:update`               |
| `POST /connectors/simplefin/sync`, `PUT /connectors/simplefin/assignments`                     | `connector:update`             |
| `POST /ask`, `/ask/stop`, `/ask/leanings/reset`, `/voice/turn`, `/proposals`, `/conversations` | `ask:query`                    |
| `POST /replies/draft`, `/mail/archive`                                                         | `draft:create`                 |
| `POST /intents`, `/collections*` (every write)                                                 | `document:update`, `ask:query` |
| `POST /obligations/:id/(done\|resolve\|reopen)`, `PUT /mail/senders`                           | `obligation:resolve`           |
| `PUT /documents/:sha/type`, `POST /extractions/:id/confirm`, `/extractions/confirm-card`       | `document:update`              |
| `POST /uploads`, `/uploads/:sha/remove`                                                        | `document:upload`              |
| `GET /things/todos`, `GET\|POST /password-notice`, `POST /access/try`                          | `approval:decide`              |
| `/memories`, `/memories/:id`, `GET /conversations`, `GET /conversations/:id`                   | `approval:decide`              |

## Amendment: a sign-in on every request

Removing a device, or signing out, ends what it can do in core as it does in the gate. Being on the tailnet lets nobody in.

- **Every request needs a caller**, reads included: a valid role assertion, or a gate session that still runs. The one exception is `GET /healthz`, for the Mac's own checks. It says that core runs and reaches the gate, and nothing else. There is no mode without the check, in development either: with no role key and no gate session, core answers 401 to everyone.
- **Core asks the gate.** After it has checked the session's signature, core sends the token to `POST /web-session/live` on the data-plane socket, which answers whether the session still runs: not signed out, not at its end, its key not revoked. The gate's word stands for 3 seconds (`SESSION_CHECK_MS`), and requests that arrive together share one question.
- **No word, no entry.** While the gate cannot be asked, nobody gets in. The Keychain can hold the gate up for ten seconds, so a new request asks again for a little longer than that, or for about a second when the gate is not running. Then core answers 503 `gate_unavailable`. That is not a 401, so nobody is sent to sign in again for a gate that is restarting.
- **A gate older than core** has no such question to ask. Core tells that apart from silence: it logs `gate_outdated`, and `GET /healthz` and every refusal say that eido is half updated and to run `pnpm stack:update`. The stack's start fails on that health check, so the doctor shows it, and the login agent's next try replaces the whole stack. Nobody gets in meanwhile.
- **An answer is held to it as well.** Core asks once more before it sends an answer, and before each event of a streamed one. While the gate does not answer, the output is held for up to 15 seconds (`GATE_WAIT_MS`) and then refused. A stream whose session ended closes at once with an `error` event of code `unauthenticated`. What a request had already proposed by then stays in the queue or in Activity.
- **The web app** asks the gate too (`GET /auth/web-session` on the phone listener) before it serves a page, and goes to `/unlock` when the session has ended. While the gate does not answer it still serves the page's shell, which holds nothing of the owner's and says that the gate cannot be reached.
- **With Auth0**, a download link goes by `/documents/{sha256}/original`, which renews the role assertion as every page request does and sends the browser on to core. When there is no assertion to renew, a page that core refuses goes to `/unlock`.
- An Auth0 role assertion is not a device's. It ends with the Auth0 session, within the assertion's ten minutes.

## Consequences

- A forged, edited, expired or missing assertion cannot change anything in core, even by calling `/api/core/*` directly. Tests in `packages/core/src/api/caller-role.test.ts` show the refusal over HTTP.
- Set `EIDO_CORE_ROLE_PUBLIC_KEY` only together with the web app's private key. Without the pair an Auth0 sign-in means nothing to core, and only someone who unlocked with a passkey gets in.
- An assertion is bearer for its lifetime: a revoked assistant keeps core access until `exp`. Keep `exp` to minutes.
