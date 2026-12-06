# 0011: The web app's sign-in secrets are not gate secrets

Status: accepted (#370).
Related: ADR 0001, 0003, 0004, 0010

## Context

`apps/web` signs people in with Auth0 (`docs/auth0-setup.md`) and gives them a role from two email lists. That needs seven variables: `APP_BASE_URL`, `AUTH0_DOMAIN`, `AUTH0_CLIENT_ID`, `AUTH0_CLIENT_SECRET`, `AUTH0_SECRET`, `EIDO_OWNER_EMAIL` and `EIDO_ASSISTANT_EMAILS`. Two of them are secrets. The invariant "tokens are read only by the gate" (ADR 0001) is about connector credentials: Gmail, calendar, Things, bank tokens and the signing keys behind approvals. A reviewer who reads it broadly could take these web variables for a breach of it, or take them for a reason to move sign-in into the gate.

## Decision

- The seven variables belong to `apps/web` only. They live in `apps/web/.env.local` (gitignored, mode 600) and are read by `lib/auth0.ts`, `lib/auth/roles.ts` and `instrumentation.ts`.
- They are web sign-in secrets, not connector credentials. They authenticate a person to the web app. They cannot read a mailbox, sign an approval or run an external write.
- Core and the gate never receive them. Core's environment allowlist (ADR 0003) does not change, and the launch agent passes on only `PATH` and `EIDO_STACK_DIR` (`infra/stack/agent.test.ts`). The stack doctor only checks that the web file has the values (`infra/stack/doctor.ts`).
- Stolen sign-in secrets let someone sign in as a person on the tailnet. They do not let them approve or execute: every approval needs the gate's passkey session and the owner's passkey signature, and the gate rejects the web app's sign-in cookie (`packages/gate/src/internal/phone-routes.test.ts`, "401s ... with only the web app's sign-in cookie"). The gate never reads a web role.
- The one role-related value core does read is the public key of the role assertion (ADR 0010). It can verify, never issue, so it is not a secret.
- No Auth0 Management API (M2M) credential exists in Eido. The owner invites people with the Auth0 CLI (`docs/auth0-setup.md`).
- Real addresses live only in `.env.local`. The repo, tests and `.env.example` use `example.test` addresses.

## Consequences

- Rotating `AUTH0_CLIENT_SECRET` or `AUTH0_SECRET` touches the web app only.
- A change that passes any of these variables to core or the gate, or reads them outside `apps/web`, reverses this ADR and needs a new one.
- The "owner-only" or "assistant" label on a web session is never evidence the gate accepts. Gate-side checks stay independent of the web role.
