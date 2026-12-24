# 0014: Gmail and Drive stay on the REST API, with a request budget

Status: accepted (#1142).
Related: ADR 0001, 0012

## Context

Google's Workspace AI Tools Addendum says that an external AI agent must reach Workspace data through Google's Workspace MCP servers, and Google gives 2027-02-01 as the date it enforces this. Eido reads Gmail and Drive, and sends mail, through the Gmail and Drive REST APIs. The question is whether Eido must move to MCP, and what it does until then.

The facts that decide it:

- **The account is personal.** The owner uses a personal gmail.com account, not a Workspace domain. The addendum's internal-use exception is for an organisation's own Workspace use. It does not fit a personal account, and Eido does not claim it.
- **Google's text is silent on personal-account projects.** Nothing in what Google has published says whether the MCP requirement reaches a Google Cloud project that only ever touches one personal account. Eido does not read that silence as permission and does not read it as a ban. It is a risk, recorded here.
- **The traffic is not an agent calling tools.** Every Google request comes from deterministic connector code: core's Gmail and Drive sync, read through the gate's egress proxy, and the gate executor's Gmail sends, which run only after a passkey-signed approval (ADR 0001). A model never composes a Google request, and none chooses one.
- **MCP cannot do what Eido needs today.** Moving would lose features, not just change a transport:
  - There is no mailbox history or watch, so Gmail cannot sync incrementally. Core would have to rescan.
  - Raw message access is for simple messages only. Messages with attachments would lose the original headers (including `Authentication-Results`, which the sender checks use) and the raw-message hash that binds a reply or forward to the message the owner approved.
  - There are no attachment bytes, so attachments cannot be fetched, hashed or parsed.
  - Drive has no change tokens, so Drive cannot sync incrementally either, and some files are filtered out of what it returns.
- **Google's quota changes follow the same dates.** Standard-tier quotas (5,000 requests a day per project and product, failed calls included) start with the new tiers on 2026-11-24, and billing and quota enforcement follow on 2027-04-01. The 5,000 figure is documented for MCP. REST has its own per-minute quotas and answers 429, or a 403 with a rate-limit reason, when they are exceeded, and Google asks for truncated exponential back-off.

## Decision

- **Gmail and Drive stay on REST.** No MCP transport, shim or second path is built. This stands until the revisit trigger below.
- **The risk is recorded, not claimed away.** The internal-use exception is not asserted anywhere in code, docs or the connector manifests.
- **One daily budget per Google product, in the gate.** A Google REST connector (a manifest whose egress hosts are on `googleapis.com`) gets a daily request limit of 5,000, the Standard-tier figure, which `EIDO_GOOGLE_DAILY_REQUESTS` changes. A limit set in the connector's signed manifest wins. The count is the existing per-connector counter in the control database, so a restart does not reset it. It counts every request the gate makes for that connector, reads through the egress proxy and Gmail writes through the gate's transport, and it counts failed calls and retries, as Google does, except a read that never opened a connection, which Google cannot have counted. When the budget is spent the gate refuses the request with `daily_limit` and the connector shows as degraded with "Daily limit" until the next day. There is no retry loop on an exhausted budget.
- **The day is the gate host's local day.** The counter resets at local midnight, and Google's quota day is Pacific time. The two can differ by hours. REST is not subject to the 5,000 cap today, so the limit is a guard that errs toward stopping early, not a copy of Google's accounting. Aligning to Pacific midnight is not done.
- **Back-off honours Google.** A 429, a 5xx, or a 403 whose error names a rate limit (`rateLimitExceeded`, `userRateLimitExceeded`, `dailyLimitExceeded`, `sharingRateLimitExceeded`) is a failed read. The gate's connector breaker backs the connector off exponentially with the manifest's settings, and a `Retry-After` header (seconds or an HTTP date, capped at one hour) is the floor of that wait. Core already honours the persisted next-attempt time, so reads wait without a core change. Another 403, such as a missing scope, is not a rate limit and does not back off.
- **Writes retry only on a rate limit, and a little.** A Gmail send that is rate limited is retried at most three times, after the longer of `Retry-After` and an exponential wait, and only when that wait is 30 seconds or less. A 5xx is not retried, because a send that reached Gmail would run twice. Each retry counts against the budget.
- **Where it shows.** Used and limit appear in the connector health the gate already serves (`requestsToday`, `requestLimit`) and nowhere else.
- **Revisit trigger.** Reopen this decision if Google applies the MCP requirement to personal-account projects, or if REST quota falls below Eido's need after 2027-02-01. A move would then need its own ADR that answers the feature losses above.

## Amendment: a quiet Drive

Drive ran out of its budget because core downloaded every file to index it, and asked for changes every minute. With about 19,000 files (#1407) a first read took the whole budget for days, a change to a file's name or sharing downloaded it again, and one failed read threw away its page. Google's pages now also say plainly that the 5,000 a day is for its MCP servers; Drive's REST quota is per minute, with no daily request limit. The budget stays as Eido's own guard, and core now stays well inside it:

- **Asking what changed is apart from downloading.** A listing or a changes page names up to 1,000 files for one request, and only files with text are listed. Core keeps each file's checksum (for a Google Doc, its modified time) and downloads a file only when that differs from what it holds. A renamed file is stored again with the text already held.
- **Once a day.** Core asks Drive what changed every 24 hours; `EIDO_DRIVE_CHECK_HOURS` changes that. It also asks when the owner puts a question to Ask and the last check is over 15 minutes old. The question waits up to 3 seconds for it. A check that Drive refused is not repeated for 15 minutes.
- **Downloads are spread out.** Newest edits first, at most 20 a minute, and they stop at 80% of the day's budget, so checks always have requests left. A first read of a large Drive takes several days, once; the connector stays healthy meanwhile.
- **One file fails alone.** Each file is stored on its own. One that cannot be read is indexed by name and tried again after 1 hour, 6 hours, 36 hours and 9 days, then left until it changes. A rate limit or the gate's back-off ends the run and is not held against the file.
- **An old page token starts the listing over.** Drive's page tokens last a few hours, less than a first read used to take.

The gate, the 5,000 default and the pinned manifest do not change. The manifest's `intervalSeconds: 60` is how often core looks for Drive work, which with nothing due sends nothing. Until a file's turn comes in a first read, it is not in the index.

Rejected: raising the limit. It would hide the repeated downloads, not end them. Also rejected: searching Drive when a question is asked instead of keeping an index, which would send the owner's questions to Google.

## Consequences

- If Google applies the requirement to personal accounts, Gmail and Drive could be refused after 2027-02-01. The owner accepts that risk. Mail and Drive sync would stop and approved sends would fail with an upstream error; nothing else in the gate is affected.
- Gmail and Drive health now carry a request count and limit. A 429 or a rate-limit 403 now counts as a connector failure everywhere the egress proxy runs, including SimpleFIN, where a 429 was treated as a success before.
- The budget counts requests, not Google's quota units. Gmail methods cost different numbers of units, so the count can understate Google's own total. It is a request cap, not a billing meter.
- Changing the limit is a gate environment setting and needs no manifest re-pin. A manifest that sets its own `requestsPerDay` still takes precedence.
- Nothing here changes the gate allowlist, dependencies or the boundary rules.
