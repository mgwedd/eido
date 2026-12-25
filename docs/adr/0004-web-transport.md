# 0004: Web transport through `tailscale serve`

Status: accepted (#178). The serve measurements below were taken on the Mac on 2026-11-04. The second-device check is still open (#622).

## Context

The phone PWA and the Mac browser reach three things: the Next shell, core's API (#86, #153) and the gate's phone listener (#85, #99). They need one HTTPS origin the service worker can treat as same-origin (`apps/web/public/sw-routing.js`), without a second session layer and without CORS.

## Decision

`tailscale serve` is the only edge. It terminates HTTPS on the node's `*.ts.net` name and splits one origin by path, each route to a loopback target:

| Path        | Target                  | Backend                                          |
| ----------- | ----------------------- | ------------------------------------------------ |
| `/`         | `http://127.0.0.1:3000` | Next: shell, service worker, manifest            |
| `/api/core` | `http://127.0.0.1:8789` | core's API; checks the sign-in itself (ADR 0010) |
| `/api/gate` | `http://127.0.0.1:8791` | the gate's phone listener: passkey session       |

- **Eido has its own HTTPS port, 8443.** The origin is `https://<host>.ts.net:8443`. The issue text assumed port 443; that is superseded, because the host runs other tailnet apps that `tailscale serve` exposes on 443, and Eido must not collide with them.
- **No other route on Eido's port.** Never the gate's control socket (enrolment codes and the other owner-local commands, #78): it is a Unix socket, Mac-local only. The gate's admin routes are not on it: they are phone-listener routes under `/api/gate`, reachable through this origin behind the passkey tiers of ADR 0009. Routes on other ports belong to other apps and are left alone.
- **Funnel stays off** for Eido's port. Funnel on another port exposes that app, not Eido's backends, which listen on loopback only.
- **Applied and checked by `infra/tailscale`.** `pnpm --filter @eido/infra serve-routes apply` runs `tailscale serve --bg --https=8443 --set-path=<path> http://127.0.0.1:<port>` once per route (`--bg` makes serve resume after a reboot or `tailscale down`/`up`), then checks `tailscale serve status --json` and `tailscale funnel status --json`. `check` does the check alone. Both read only Eido's port: they fail on any route there other than the three, on a target other than the expected one, on a port that is not plain HTTPS, on a foreground serve session holding the port, and on funnel for the port. `apply` changes nothing while such a route or funnel is present. The port is one flag (`--port`, default 8443), as are the three target ports.

## A separate origin per port

An origin is scheme, host and port, so `https://<host>.ts.net:8443` is a different origin from whatever runs on 443 of the same host:

- The service worker, its scope and caches, `localStorage`, IndexedDB and the same-origin policy are Eido's alone.
- The WebAuthn origin includes the port: the gate's `EIDO_WEBAUTHN_ORIGIN` is `https://<host>.ts.net:8443`. The RP ID is the host name without a port, so passkeys for that RP ID are not separated by port.
- Cookies are scoped by host, not by port (RFC 6265). The gate's session cookie (`Path=/api/gate; HttpOnly; Secure; SameSite=Strict`, #99) would also be sent to a request for `/api/gate` on another port of the same host. Only the gate reads it; another app on the host would see it only for that path, and those apps are the owner's own.

## Trust model

- Core has no sign-in of its own and lets in only a caller whose sign-in still stands, reads included: the web app's role assertion or the gate's session (ADR 0010, amended 2026-12-25). It binds loopback only and answers only its configured Host headers (421 otherwise, #153).
- Auth0 roles (`docs/auth0-setup.md`) guard the pages Next serves only. `/api/core` is not behind Next, so core checks the role itself from a signed assertion (ADR 0010).
- Approvals, the audit log and settings need the gate's passkey session (WebAuthn, #15; 12-hour session, #99).
- `Tailscale-User-Login` is informational: no auth depends on it.

## What each backend binds to

Serve proxies only to `http://127.0.0.1` targets, so each backend binds loopback TCP. A Unix socket is not an option for the phone listener.

- Next: `127.0.0.1:3000`.
- Core: `EIDO_CORE_HOST=127.0.0.1`, `EIDO_CORE_PORT=8789` (core's default). 8787 belongs to another app on the host, which also serves it through `tailscale serve`, so it is not an Eido default (#372).
- Gate phone listener: `EIDO_GATE_PHONE_HOST=127.0.0.1`, `EIDO_GATE_PHONE_PORT=8791`. The listener has no default port; 8791 is the script's default.
- Core's `EIDO_CORE_BASE_PATH` and `EIDO_CORE_ALLOWED_HOSTS`, and the gate's `EIDO_GATE_PHONE_BASE_PATH` and `EIDO_GATE_PHONE_ALLOWED_HOSTS`, follow from the measurements below: serve strips the mount prefix, so both base paths are empty.

## Serve behaviour (measured)

The serve docs give the mount-path matching rule as Go `ServeMux` but do not say whether the prefix is stripped or which `Host` arrives. These were measured on 2026-11-04 on the Mac (macOS 26.6.2, `main` at 6a30141) with `pnpm --filter @eido/infra serve-routes measure`, with the routes applied on `:8443`. The command starts loopback echo servers on the three targets in place of the backends, requests each route through the origin, and prints a table with the node name replaced by `<host>`.

| Request                    | Reached | Path seen         | Host seen     | Tailscale-User-Login |
| -------------------------- | ------- | ----------------- | ------------- | -------------------- |
| `/eido-probe?q=1`          | web     | `/eido-probe?q=1` | `<host>:8443` | present              |
| `/api/core/profile?q=1`    | core    | `/profile?q=1`    | `<host>:8443` | present              |
| `/api/gate/passkey/status` | gate    | `/passkey/status` | `<host>:8443` | present              |

- Serve strips the mount prefix and keeps the query. Core sees `/profile` and the gate sees `/passkey/status`, so both run with empty base paths.
- Serve forwards the public `Host`, with the port, to every backend.
- Serve adds `Tailscale-User-Login` on every route.
- With the real backends, `POST /api/gate/enrolment-codes` through the origin returns 404, and plain HTTP on `:8443` returns 400.

Not yet measured: the same routes from a second device, because both iPhones were offline on the tailnet. That check is in #622.

## A name without the port (#1373)

Typing `eido` opens Eido. A second Tailscale device named `eido` on the Mac redirects 80 and 443 to `https://<host>.ts.net:8443` (`infra/tailscale/shortcut.ts`, `pnpm stack:shortcut`). It is a redirect, not a second origin, because the passkeys' RP ID is `<host>`: serving Eido under another name would mean enrolling every passkey and device key again, and registering new Auth0 and Google addresses.

- The device is Homebrew's tailscaled in userspace mode, which needs no root. In that mode a connection to a port it does not serve is forwarded to `127.0.0.1`, which would open core, the gate's listener and every other loopback service on the Mac to the tailnet. It runs under a sandbox profile that denies connections to localhost, and install proves this with a throwaway listener once the redirect answers, and stops the device for good if the listener is reached.
- Not a Tailscale Service: its host must have a tag-based identity, and the Mac is signed in as the owner.
- Not a renamed Mac: the port would remain, and the RP ID and the relay's address would change.

## Rejected

- **Next route handlers or server actions proxying core and the gate.** An extra hop, a second session layer, every route mirrored, and the WebAuthn assertion passes through code that does not need it.
- **The browser calling backends on separate origins.** Needs credentialed CORS, which core forbids, and breaks the service worker's same-origin rule.
- **A new fronting process.** Rebuilds what serve does, and either merges the two planes or holds sessions.
- **Sharing port 443 with other apps on the host.** Eido's `/` would collide with another app's `/`, and Eido's routes would share an origin (service worker scope, storage) with it.
