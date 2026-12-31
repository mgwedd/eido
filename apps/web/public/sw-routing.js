/* eslint-disable no-unused-vars -- these functions are used by sw.js and the tests */
/*
 * Request routing rules for the service worker. A classic script: sw.js loads it
 * with importScripts, and the unit test evaluates this file as text, so keep it
 * free of imports, exports and browser globals.
 *
 * classifyRequest returns one of:
 *   "static"       build assets and icons: cache first
 *   "navigation"   page loads: network first, cached shell when offline
 *   "api-read"     read-only API GETs: network first, cached copy when offline
 *   "network-only" everything else: never read from or written to the cache
 */

var SENSITIVE_SEGMENTS = [
  "nonce",
  "nonces",
  "approval",
  "approvals",
  "audit",
  "executions",
  "connector-settings",
  "file-roots",
  // Which AI models outside eido may be asked, and whether each has a key (ADR 0012).
  "inference",
  // Messages conversation metadata reaches the phone the same way (#1147).
  "messages",
  // Approving a step with a tap (ADR 0023).
  "tap",
  "backup",
  "permissions",
  // Who gets what, and the names, addresses and topics in it (ADR 0023).
  "access",
  // Whose replies a remote assistant hears, and in which conversation (ADR 0026).
  "listening",
  "control",
  // Who is hidden behind each stand-in (ADR 0025).
  "stand-ins",
  // The password manager settings and item titles (ADR 0021).
  "pass",
  // The Proton Drive folders and file names (ADR 0022).
  "proton-drive",
  // What runs, what is offered and the signed update (ADR 0029).
  "update",
  // The routines, with the owner's own words in them (ADR 0028).
  "routines",
  // The text cleaner: private details, and the way back to them.
  "clean",
  // Who the mail of a batch that clears an inbox is from.
  "sort",
  // Which items hold a password someone wrote down (ADR 0023).
  "password-notice",
  // What eido remembers about the owner: a kept copy would outlive a deleted one (ADR 0027).
  "memories",
  "push",
  "approve",
  "sign",
  "signing",
  "signature",
  "passkey",
  "passkeys",
  "webauthn",
  "auth",
  "enrol",
  "enroll",
  "unlock",
  "admin",
  // What the Mac, the gate and core say of themselves (ADR 0029).
  "setup",
  // Google's sign-in redirect carries the authorization code (#662).
  "connect",
]

var NETWORK_ONLY_PATHS = ["/healthz", "/sw.js", "/sw-routing.js"]
// Each alert opens one card of the chat, or the sign-in page. The kinds are named in lib/things.ts.
var APPROVAL_QUEUE_URL = "/?open=waiting"
var PUSH_TITLE = "Waiting for you"
var SIGN_IN_URL = "/unlock"
var RECOVERY_TITLE = "eido recovery started"
var ACTIVITY_URL = "/?open=done"
var EXECUTION_TITLE = "eido"
var CONNECTORS_URL = "/?open=connections"
var CONNECTOR_TITLE = "eido"
var CONNECTOR_BODY = "A connection stopped. Tap to fix it."
var ROUTINES_URL = "/?open=routines"
var ROUTINE_TITLE = "eido"
// The addresses a tapped alert may open, with those of a run. Any other opens what waits.
var ALERT_URLS = [
  APPROVAL_QUEUE_URL,
  ACTIVITY_URL,
  CONNECTORS_URL,
  ROUTINES_URL,
  SIGN_IN_URL,
]
// Many changes made without asking (ADR 0023): who made them, by the party's id, and where. The
// alert opens that run in what eido did, where Undo and Stop are.
var CHANGES_TITLE = "eido"
var CHANGES_PARTIES = { eido: "eido", claude: "Claude" }
var CHANGES_AREAS = {
  email: "emails",
  texts: "texts",
  money: "transactions",
  docs: "documents",
  calendar: "events",
  todos: "to-dos",
}
var RUN_ID = /^[A-Za-z0-9-]{1,64}$/
var RUN_URL = /^\/\?open=done&run=[A-Za-z0-9-]{1,64}$/
// One tag per type of push, so a new alert takes the place of the last one of its type. The app
// closes the queue's by its tag (lib/queue/app-badge.ts names the same one).
var QUEUE_TAG = "eido-queue"
var RECOVERY_TAG = "eido-recovery"
var EXECUTION_TAG = "eido-execution"
var CONNECTOR_TAG = "eido-connector"
var CHANGES_TAG = "eido-changes"
var PROBE_TAG = "eido-probe"
// The measurement probe (#40) is a push like any other: iOS may revoke a subscription whose
// pushes show nothing, so it shows this fixed line and logs a receipt.
var PROBE_TITLE = "eido alert check"
var PROBE_ID = /^[A-Za-z0-9-]{1,64}$/
var RECEIPTS_URL = "/api/gate/push/receipts"
// The service worker cannot import tracedFetch; these mirror TRACE_HEADER and newTraceId in
// @eido/schemas (issue 1194), and sw-routing.test.ts checks them against it.
var TRACE_HEADER = "x-eido-trace"

/** A new random trace id: 16 hex characters, never derived from what the request carries. */
function newTraceId() {
  return Array.from(crypto.getRandomValues(new Uint8Array(8)), function (b) {
    return b.toString(16).padStart(2, "0")
  }).join("")
}
// The most receipts one upload carries; the gate's schema allows the same.
var MAX_RECEIPTS_PER_UPLOAD = 200
// Copy for an approved write that did not run (#952), one line per outcome.
var EXECUTION_BODIES = {
  refused: "A change was stopped before anything was sent. Tap to see why.",
  failed: "A change did not go through. Tap to see why.",
  unknown: "Not sure a change went through. Tap to say whether it did.",
}

// What a routine's alert says (ADR 0028): never which one. One that needs the owner keeps a tag of
// its own, so a later one that only has something to show does not take its place.
var ROUTINE_ALERTS = {
  result: {
    body: "A routine has something to show you.",
    tag: "eido-routine-result",
  },
  not_run: {
    body: "A routine could not do a step. Tap to see why.",
    tag: "eido-routine-not-run",
  },
}

var STATIC_PATH =
  /^\/(_next\/static\/|manifest\.webmanifest$|favicon\.ico$|icon\/|apple-icon)/

function classifyRequest(request) {
  if (request.method !== "GET") return "network-only"

  var url = new URL(request.url)
  if (url.origin !== request.origin) return "network-only"

  var path = url.pathname
  if (NETWORK_ONLY_PATHS.indexOf(path) !== -1) return "network-only"

  var segments = path.toLowerCase().split("/")
  for (var i = 0; i < segments.length; i++) {
    if (SENSITIVE_SEGMENTS.indexOf(segments[i]) !== -1) return "network-only"
  }

  if (STATIC_PATH.test(path)) return "static"
  if (request.mode === "navigate") return "navigation"
  if (path.indexOf("/api/") === 0) {
    return request.hasAuthorization ? "network-only" : "api-read"
  }
  return "network-only"
}

/**
 * The key a page load is kept under. The chat is one page whatever its address asks it to open, so
 * it is kept once, under "/", and no address with what the owner looked at is stored.
 */
function pageCacheKey(url) {
  var parsed = new URL(url)
  return parsed.pathname === "/" ? "/" : url
}

/** The address a tapped alert opens. */
function alertTarget(url) {
  var known =
    typeof url === "string" &&
    (ALERT_URLS.indexOf(url) !== -1 || RUN_URL.test(url))
  return known ? url : APPROVAL_QUEUE_URL
}

/** Only complete, same-origin, cacheable responses are stored. */
function isCacheableResponse(response) {
  if (response.status !== 200 || response.type !== "basic") return false
  return !/no-store/i.test(response.cacheControl || "")
}

/** What Tailscale answers for a Mac that is reached while eido's own web server is not running. */
function isAway(status) {
  return status === 502 || status === 503 || status === 504
}

/**
 * Return only generic notification content from a versioned push payload: the
 * pending-count shape {v:1,pending}, the recovery alert {v:1,recovery:"started"}, the
 * execution alert {v:1,execution:"refused"|"failed"|"unknown"}, the stopped connector alert
 * {v:1,connector:"stopped"}, a routine's alert {v:1,routine:"result"|"not_run"}, or many changes
 * {v:1,changes,party,area?,run}. Any other shape returns null. The recovery alert has a fixed title,
 * no body, and opens the sign-in page. The execution alert has fixed copy per outcome and opens what
 * eido did. The connector alert has fixed copy and opens the connections. A routine's has fixed copy
 * for each of its two and opens the routines. The one about many changes opens that run. Only the
 * pending count sets `badge`, the number for the app's icon.
 */
function notificationForPush(payload) {
  var message
  try {
    message = JSON.parse(payload)
  } catch (_error) {
    return null
  }

  if (probeFromMessage(message)) {
    return {
      title: PROBE_TITLE,
      body: undefined,
      url: APPROVAL_QUEUE_URL,
      tag: PROBE_TAG,
    }
  }

  if (!message || typeof message !== "object" || Array.isArray(message)) {
    return null
  }
  if ("changes" in message) return notificationForChanges(message)
  var keys = Object.keys(message)
  if (keys.length !== 2 || keys.indexOf("v") === -1 || message.v !== 1) {
    return null
  }

  if (keys.indexOf("execution") !== -1) {
    if (
      typeof message.execution !== "string" ||
      !Object.prototype.hasOwnProperty.call(EXECUTION_BODIES, message.execution)
    ) {
      return null
    }
    return {
      title: EXECUTION_TITLE,
      body: EXECUTION_BODIES[message.execution],
      url: ACTIVITY_URL,
      tag: EXECUTION_TAG,
    }
  }

  if (keys.indexOf("recovery") !== -1) {
    if (message.recovery !== "started") return null
    return {
      title: RECOVERY_TITLE,
      body: undefined,
      url: SIGN_IN_URL,
      tag: RECOVERY_TAG,
    }
  }

  if (keys.indexOf("connector") !== -1) {
    if (message.connector !== "stopped") return null
    return {
      title: CONNECTOR_TITLE,
      body: CONNECTOR_BODY,
      url: CONNECTORS_URL,
      tag: CONNECTOR_TAG,
    }
  }

  if (keys.indexOf("routine") !== -1) {
    if (
      typeof message.routine !== "string" ||
      !Object.prototype.hasOwnProperty.call(ROUTINE_ALERTS, message.routine)
    ) {
      return null
    }
    return {
      title: ROUTINE_TITLE,
      body: ROUTINE_ALERTS[message.routine].body,
      url: ROUTINES_URL,
      tag: ROUTINE_ALERTS[message.routine].tag,
    }
  }

  if (
    keys.indexOf("pending") === -1 ||
    !Number.isSafeInteger(message.pending) ||
    message.pending < 0
  ) {
    return null
  }

  return {
    title: PUSH_TITLE,
    body:
      message.pending + (message.pending === 1 ? " approval" : " approvals"),
    url: APPROVAL_QUEUE_URL,
    tag: QUEUE_TAG,
    badge: message.pending,
  }
}

/** The alert about many changes in one run; null for any shape but the gate's own. */
function notificationForChanges(message) {
  var own = Object.prototype.hasOwnProperty
  var known = ["v", "changes", "party", "area", "run"]
  var keys = Object.keys(message)
  if (
    message.v !== 1 ||
    keys.some(function (key) {
      return known.indexOf(key) === -1
    }) ||
    !Number.isSafeInteger(message.changes) ||
    message.changes < 1 ||
    typeof message.run !== "string" ||
    !RUN_ID.test(message.run) ||
    !own.call(CHANGES_PARTIES, message.party) ||
    ("area" in message && !own.call(CHANGES_AREAS, message.area))
  ) {
    return null
  }
  var did =
    "area" in message
      ? " changed " + message.changes + " " + CHANGES_AREAS[message.area]
      : " made " + message.changes + " changes"
  return {
    title: CHANGES_TITLE,
    body: CHANGES_PARTIES[message.party] + did + " in the last 10 minutes.",
    url: ACTIVITY_URL + "&run=" + message.run,
    tag: CHANGES_TAG,
  }
}

/**
 * The id of a measurement probe, from its parsed push message {v:1,probe:<id>,sentAt:<ms>}, or
 * null for any other shape. The id is the gate's fresh UUID; nothing else in the message is used.
 */
function probeFromMessage(message) {
  if (!message || typeof message !== "object" || Array.isArray(message)) {
    return null
  }
  var keys = Object.keys(message)
  if (
    keys.length !== 3 ||
    message.v !== 1 ||
    typeof message.probe !== "string" ||
    !PROBE_ID.test(message.probe) ||
    !Number.isSafeInteger(message.sentAt) ||
    message.sentAt < 0
  ) {
    return null
  }
  return message.probe
}

/**
 * Logs the arrival of a probe push in `store` ({ put(entry), all(), remove(ids) }, each
 * returning a promise) with the device's clock `now()`. Resolves to whether it was a probe.
 */
function recordProbeReceipt(store, payload, now) {
  var message
  try {
    message = JSON.parse(payload)
  } catch (_error) {
    return Promise.resolve(false)
  }
  var probe = probeFromMessage(message)
  if (probe === null) return Promise.resolve(false)
  return store.put({ probe: probe, receivedAt: now() }).then(function () {
    return true
  })
}

/**
 * Uploads the logged receipts, up to one batch, with the device's clock at upload so the gate
 * can move each time onto its own. `post(body)` resolves to whether the gate accepted it.
 * Receipts leave the log only once the gate accepted them, so a failed upload is retried
 * by the next one. Resolves to how many receipts were uploaded.
 */
function uploadProbeReceipts(store, post, now) {
  return store.all().then(function (entries) {
    if (entries.length === 0) return 0
    var batch = entries.slice(0, MAX_RECEIPTS_PER_UPLOAD)
    var body = {
      deviceNow: now(),
      receipts: batch.map(function (entry) {
        return { probe: entry.probe, receivedAt: entry.receivedAt }
      }),
    }
    return post(body).then(function (accepted) {
      if (!accepted) return 0
      return store
        .remove(
          batch.map(function (entry) {
            return entry.probe
          })
        )
        .then(function () {
          return batch.length
        })
    })
  })
}
