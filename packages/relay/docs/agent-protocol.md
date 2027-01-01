# Agent protocol

An agent is the MCP server behind a relay, or one of several behind a gateway (an _upstream_). It makes every connection itself: it never listens. Any program that does the four things below works as an agent; `src/relay-transport.ts` is a TypeScript client that does them, as an MCP SDK `Transport`.

## 1. A token

Create a random token of at least 256 bits (one per agent: a gateway refuses two upstreams with the same hash), keep it where only the agent can read it (the Things agent uses the macOS Keychain), and give the relay's owner its SHA-256 as 64 lowercase hex characters. The relay keeps only that hash and compares in constant time. Never send the token anywhere but the `Authorization` header below, and never log it.

To rotate it, make a new token and give the relay the new hash (`install.sh --instance <name> --agent-token-hash <new>`); the installer restarts the relay, and the old token stops working then.

## 2. Poll for messages

```
GET <agent-url>/agent/poll?wait=25
Authorization: Bearer <token>
```

`<agent-url>` is the relay's agent listener: `http://127.0.0.1:<agent port>` when the relay runs on the same Mac, or `http://<tailnet address>:8788` on a Linux host. Use plain http only to loopback or a tailnet address, where WireGuard already encrypts; use https anywhere else. Put no credentials, query or fragment in the configured URL.

The relay holds the request for up to `wait` seconds (at most 30) and answers:

| Status | Meaning                                                                                                                                                                                              |
| ------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `200`  | A JSON array of JSON-RPC messages (at most 50), in order. Handle each as an MCP message from the client.                                                                                             |
| `204`  | Nothing arrived in time. Poll again at once.                                                                                                                                                         |
| `401`  | The token was refused. Tell the owner, loudly; retrying soon will not help. Stop, or retry only minutes apart (the reference client waits 5 minutes), in case the owner fixes the hash on the relay. |

Poll again as soon as each answer arrives. Give each request your own timeout a little over `wait` (the reference client allows 10 seconds more), so a connection that died in a sleep does not hang the agent.

The relay counts the agent as connected for 10 seconds after a poll ends. Any call that no poll has taken yet waits for one, whether or not the agent still counts as connected: up to 15 seconds after a recent drop, and 2 seconds once the agent has been away for about a minute of the relay's waking time (D-023). A poll starts that wait again for what is still queued. Then the call fails, saying that nothing was done, and, for an agent that is not connected, how long it has been away and what to run. On a network error or a 5xx, back off with jitter and try again. Keep the cap near 5 seconds (the reference client goes from 1 second, doubling, to 5), so an agent is back within the longer wait after a relay restart or a wake.

A held call is handed to the first poll, which after a relay restart can be before a gateway's `initialize` (below).

## 3. Deliver answers

```
POST <agent-url>/agent/deliver
Authorization: Bearer <token>
Content-Type: application/json

<one JSON-RPC message, or an array of them>
```

The relay answers `204`. Bodies may be up to 4 MB. If an answer would be larger, send a small JSON-RPC error with the same `id` instead (the reference client uses code `-32003`), so the caller is not left waiting. Retry a failed delivery, and log one you give up on.

Answer each request with the `id` it came with: the relay gave it its own id on the way in and maps your answer back to the caller's. The ids differ after every relay restart, so a late answer to an earlier request is ignored. A request that gets no answer within 60 seconds is answered for you, saying that the action may still have happened; one that arrives while 100 are already waiting is turned away as busy.

When a client cancels a request you have been given, you get `notifications/cancelled` with `params.requestId` set to the relay's id for it. A cancelled request you have not been given is never sent.

For `tools/call`, these failures (not connected, no answer, busy, answer too large) reach the client as a tool result with `isError: true` and the reason as text. For other methods they are JSON-RPC errors: `-32000` not connected, `-32001` no answer, `-32002` busy, `-32003` too large.

A relay with one agent passes back only responses: it drops notifications and requests from the agent (progress, sampling, elicitation), because its `/mcp` is stateless and has no stream to send them on. A gateway reads one notification, `notifications/tools/list_changed`, and drops the rest and every request.

## 4. Behind a gateway

A gateway talks to the agent itself rather than passing a client's messages through:

- When the agent starts polling (and again after it has been away for more than 10 seconds), the gateway sends `initialize`, then `notifications/initialized`, then `tools/list`, following `nextCursor` for up to 10 pages and 500 tools. Advertise `capabilities.tools`; `instructions` in the answer reach the client as "Tools named `<name>__*`: ...", after the gateway's own note on what a Bad Gateway means. A session that opened before the agent connected, or before it changed them, gets them at the end of its next answer from `relay__status` or one of the agent's tools (D-025), so keep them short and the same from one start to the next.
- It sends `tools/list` again whenever a client lists tools, and waits up to 5 seconds. It keeps the last answer in memory for when the agent is slow or away, so tools stay listed through an agent restart or a sleeping Mac and only calls fail. After a relay restart the list has only `relay__status` until agents connect.
- It forwards `tools/call` with the name as the agent gave it (the client's `<name>__` prefix taken off). A call to a tool that is not on the agent's last list makes it send `tools/list` first; if the tool is not there either, the client is told that the agent does not offer it now, and the agent never sees the call. It never sends anything else.
- It answers `relay__status` itself: which agents the client's token covers are connected, when each was last heard from, how many tools each offers, and any of their instructions the session has not had. An agent cannot be named `relay`.
- To add or remove tools while running, send `notifications/tools/list_changed` to `/agent/deliver` (advertise `tools.listChanged: true`). The gateway lists again and tells its clients. Without the notification, changes still show the next time a client lists tools.
- Tool names must fit `[A-Za-z0-9_-]` with the prefix in 64 characters, or the gateway leaves the tool out.

## 5. Treat it as one MCP session

Every client's messages arrive on this one link, interleaved, and `/mcp` is stateless, so the agent sees one long-lived MCP session. Answer `initialize` each time it comes, keep no per-client state between requests, and apply the same policy to every call that the agent applies over stdio: the relay authenticates the client to the owner, but it does not filter tools.

The relay never logs or stores message bodies. Agents shouldn't either.
