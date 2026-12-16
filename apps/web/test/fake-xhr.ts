// A scriptable XMLHttpRequest for upload tests. Imported by tests only.
import { vi } from "vitest"

type Body = unknown

/** One request the code under test opened; the test drives it by hand. */
class FakeXhr {
  static instances: FakeXhr[] = []

  method = ""
  url = ""
  headers = new Map<string, string>()
  responseType = ""
  status = 0
  responseText = ""
  sent: unknown = null
  aborted = false
  upload: {
    onprogress: ((event: ProgressEvent) => void) | null
    onload: (() => void) | null
  } = { onprogress: null, onload: null }
  onload: (() => void) | null = null
  onerror: (() => void) | null = null
  ontimeout: (() => void) | null = null
  onabort: (() => void) | null = null

  constructor() {
    FakeXhr.instances.push(this)
  }

  open(method: string, url: string) {
    this.method = method
    this.url = url
  }

  setRequestHeader(name: string, value: string) {
    this.headers.set(name.toLowerCase(), value)
  }

  send(body: unknown) {
    this.sent = body
  }

  abort() {
    this.aborted = true
    this.onabort?.()
  }

  /** Reports `loaded` of `total` bytes sent. */
  progress(loaded: number, total: number) {
    this.upload.onprogress?.({
      lengthComputable: true,
      loaded,
      total,
    } as ProgressEvent)
  }

  /** The body is fully sent; core is now working on it. */
  sentAll() {
    this.upload.onload?.()
  }

  respond(status: number, body: Body) {
    this.status = status
    this.responseText = typeof body === "string" ? body : JSON.stringify(body)
    this.onload?.()
  }

  fail() {
    this.onerror?.()
  }

  static install() {
    FakeXhr.instances = []
    vi.stubGlobal("XMLHttpRequest", FakeXhr)
  }

  static last(): FakeXhr {
    const found = FakeXhr.instances.at(-1)
    if (found === undefined) throw new Error("no request was opened")
    return found
  }
}

export { FakeXhr }
