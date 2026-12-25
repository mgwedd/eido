/* global ACTIVITY_RUN_URL, ACTIVITY_URL, APPROVAL_QUEUE_URL, CONNECTORS_URL, RECEIPTS_URL, SIGN_IN_URL, TRACE_HEADER, classifyRequest, isCacheableResponse, newTraceId, notificationForPush, recordProbeReceipt, uploadProbeReceipts */
/* Eido service worker. Routing and push rules live in sw-routing.js. */
importScripts("/sw-routing.js")

var CACHE = "eido-shell-v1"

// The push receipt log (#40): one entry per probe push, kept until the gate has taken it.
var RECEIPT_DB = "eido-push-receipts"
var RECEIPT_STORE = "receipts"

function receiptDb() {
  return new Promise(function (resolve, reject) {
    var open = indexedDB.open(RECEIPT_DB, 1)
    open.onupgradeneeded = function () {
      open.result.createObjectStore(RECEIPT_STORE, { keyPath: "probe" })
    }
    open.onsuccess = function () {
      resolve(open.result)
    }
    open.onerror = function () {
      reject(open.error)
    }
  })
}

function receiptTx(mode, work) {
  return receiptDb().then(function (db) {
    return new Promise(function (resolve, reject) {
      var tx = db.transaction(RECEIPT_STORE, mode)
      var result = work(tx.objectStore(RECEIPT_STORE))
      tx.oncomplete = function () {
        db.close()
        resolve(result.result)
      }
      tx.onerror = function () {
        db.close()
        reject(tx.error)
      }
    })
  })
}

var receiptLog = {
  put: function (entry) {
    return receiptTx("readwrite", function (store) {
      return store.put(entry)
    })
  },
  all: function () {
    return receiptTx("readonly", function (store) {
      return store.getAll()
    })
  },
  remove: function (ids) {
    return receiptTx("readwrite", function (store) {
      ids.forEach(function (id) {
        store.delete(id)
      })
      return { result: undefined }
    })
  },
}

function postReceipts(body) {
  return fetch(RECEIPTS_URL, {
    method: "POST",
    cache: "no-store",
    credentials: "same-origin",
    headers: {
      "content-type": "application/json",
      [TRACE_HEADER]: newTraceId(),
    },
    body: JSON.stringify(body),
  }).then(function (response) {
    return response.ok
  })
}

/** Sends what the log holds. A failure leaves it for the next try: a push, a page load or a start. */
function uploadReceipts() {
  return uploadProbeReceipts(receiptLog, postReceipts, Date.now).catch(
    function () {
      return 0
    }
  )
}

self.addEventListener("install", function () {
  self.skipWaiting()
})

self.addEventListener("activate", function (event) {
  event.waitUntil(
    caches
      .keys()
      .then(function (names) {
        return Promise.all(
          names
            .filter(function (name) {
              return name !== CACHE
            })
            .map(function (name) {
              return caches.delete(name)
            })
        )
      })
      .then(function () {
        return self.clients.claim()
      })
      .then(uploadReceipts)
  )
})

function store(request, response) {
  var cacheable = isCacheableResponse({
    status: response.status,
    type: response.type,
    cacheControl: response.headers.get("Cache-Control"),
  })
  if (!cacheable) return Promise.resolve()
  var copy = response.clone()
  return caches.open(CACHE).then(function (cache) {
    return cache.put(request, copy)
  })
}

function networkFirst(event, fallbackUrl) {
  var request = event.request
  return fetch(request)
    .then(function (response) {
      event.waitUntil(store(request, response))
      return response
    })
    .catch(function () {
      return caches.match(request).then(function (cached) {
        if (cached) return cached
        if (fallbackUrl) return caches.match(fallbackUrl)
        return Response.error()
      })
    })
}

function cacheFirst(event) {
  var request = event.request
  return caches.match(request).then(function (cached) {
    if (cached) return cached
    return fetch(request).then(function (response) {
      event.waitUntil(store(request, response))
      return response
    })
  })
}

self.addEventListener("fetch", function (event) {
  var request = event.request
  var kind = classifyRequest({
    method: request.method,
    url: request.url,
    origin: self.location.origin,
    mode: request.mode,
    hasAuthorization: request.headers.has("Authorization"),
  })

  if (kind === "static") event.respondWith(cacheFirst(event))
  else if (kind === "navigation") {
    event.respondWith(networkFirst(event, "/"))
    event.waitUntil(uploadReceipts())
  } else if (kind === "api-read") event.respondWith(networkFirst(event, null))
})

/** Puts the count of waiting approvals on the app's icon, where the browser can; 0 clears it. */
function setBadge(count) {
  var navigator = self.navigator
  if (
    count === undefined ||
    !navigator ||
    typeof navigator.setAppBadge !== "function"
  ) {
    return Promise.resolve()
  }
  return navigator.setAppBadge(count).catch(function () {})
}

self.addEventListener("push", function (event) {
  if (!event.data) return
  var payload = event.data.text()
  var notification = notificationForPush(payload)
  if (!notification) return
  // The receipt is logged before the notification is shown, and uploaded after it.
  event.waitUntil(
    recordProbeReceipt(receiptLog, payload, Date.now)
      .catch(function () {
        return false
      })
      .then(function () {
        return self.registration.showNotification(notification.title, {
          body: notification.body,
          // A new alert replaces the last one of its type, and still makes itself heard.
          tag: notification.tag,
          renotify: true,
          data: { url: notification.url },
        })
      })
      .then(function () {
        return setBadge(notification.badge)
      })
      .then(uploadReceipts)
  )
})

// A window already open on the page a notification names is only brought forward, so it is told to
// read again: what it shows predates the notification. hooks/use-refresh-on-return.ts listens.
var REFRESH_MESSAGE = "eido:refresh"

self.addEventListener("notificationclick", function (event) {
  event.notification.close()
  var data = event.notification.data
  var path = APPROVAL_QUEUE_URL
  if (
    data &&
    (data.url === SIGN_IN_URL ||
      data.url === ACTIVITY_URL ||
      ACTIVITY_RUN_URL.test(data.url) ||
      data.url === CONNECTORS_URL)
  ) {
    path = data.url
  }
  var page = new URL(path, self.location.origin)
  var target = page.href
  event.waitUntil(
    self.clients
      .matchAll({ type: "window", includeUncontrolled: true })
      .then(function (clients) {
        for (var i = 0; i < clients.length; i++) {
          var client = clients[i]
          var url = new URL(client.url)
          if (
            url.origin === self.location.origin &&
            url.pathname === page.pathname
          ) {
            // The page is open, perhaps on something else than the run the alert is about.
            if (page.search !== "" && url.search !== page.search)
              return client.navigate(target).then(function (moved) {
                return (moved || client).focus()
              })
            client.postMessage(REFRESH_MESSAGE)
            return client.focus()
          }
        }
        return self.clients.openWindow(target)
      })
  )
})
