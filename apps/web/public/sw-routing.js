/* eslint-disable no-unused-vars -- both functions are used by sw.js and the tests */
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
  // The bucket list reaches the phone the same way (#1055).
  "inference",
  "backup",
  "permissions",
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
  // Google's sign-in redirect carries the authorization code (#662).
  "connect",
]

var NETWORK_ONLY_PATHS = ["/healthz", "/sw.js", "/sw-routing.js"]
var APPROVAL_QUEUE_URL = "/queue"
var PUSH_TITLE = "Eido approval queue"
var SIGN_IN_URL = "/unlock"
var RECOVERY_TITLE = "Eido recovery started"
var ACTIVITY_URL = "/activity"
var EXECUTION_TITLE = "Eido"
// Copy for an approved write that did not run (#952), one line per outcome.
var EXECUTION_BODIES = {
  refused: "Not sent: the gate refused it. Tap to review.",
  failed: "Failed: nothing was sent. Tap to review.",
  unknown: "Not sure it went through. Check before trying again.",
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

/** Only complete, same-origin, cacheable responses are stored. */
function isCacheableResponse(response) {
  if (response.status !== 200 || response.type !== "basic") return false
  return !/no-store/i.test(response.cacheControl || "")
}

/**
 * Return only generic notification content from a versioned push payload: the
 * pending-count shape {v:1,pending}, the recovery alert {v:1,recovery:"started"} or the
 * execution alert {v:1,execution:"refused"|"failed"|"unknown"}. Any other shape returns
 * null. The recovery alert has a fixed title, no body, and opens the sign-in page. The
 * execution alert has fixed copy per outcome and opens the activity page.
 */
function notificationForPush(payload) {
  var message
  try {
    message = JSON.parse(payload)
  } catch (_error) {
    return null
  }

  if (!message || typeof message !== "object" || Array.isArray(message)) {
    return null
  }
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
    }
  }

  if (keys.indexOf("recovery") !== -1) {
    if (message.recovery !== "started") return null
    return { title: RECOVERY_TITLE, body: undefined, url: SIGN_IN_URL }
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
      message.pending +
      (message.pending === 1
        ? " approval is waiting for your review."
        : " approvals are waiting for your review."),
    url: APPROVAL_QUEUE_URL,
  }
}
