import { describe, expect, it } from "vitest"

import { parseHeadroomSetting } from "./headroom-setting"

describe("parseHeadroomSetting", () => {
  it("defaults to headroom proxy's own address", () => {
    expect(parseHeadroomSetting({})).toEqual({
      kind: "tcp",
      host: "127.0.0.1",
      port: 8787,
    })
  })

  it("reads a loopback URL with a port", () => {
    expect(
      parseHeadroomSetting({ EIDO_HEADROOM_URL: "http://127.0.0.1:9100" })
    ).toEqual({ kind: "tcp", host: "127.0.0.1", port: 9100 })
  })

  it("takes the default port from a loopback URL without one", () => {
    expect(
      parseHeadroomSetting({ EIDO_HEADROOM_URL: "http://127.0.0.1" })
    ).toEqual({ kind: "tcp", host: "127.0.0.1", port: 8787 })
  })

  it("reads an IPv6 loopback URL", () => {
    expect(
      parseHeadroomSetting({ EIDO_HEADROOM_URL: "http://[::1]:9100/" })
    ).toEqual({ kind: "tcp", host: "::1", port: 9100 })
  })

  it("reads an absolute Unix socket path", () => {
    expect(
      parseHeadroomSetting({ EIDO_HEADROOM_SOCKET: "/var/run/headroom.sock" })
    ).toEqual({ kind: "unix", socketPath: "/var/run/headroom.sock" })
  })

  it("reads a Windows absolute socket path", () => {
    expect(
      parseHeadroomSetting({ EIDO_HEADROOM_SOCKET: "C:\\run\\headroom.sock" })
    ).toEqual({ kind: "unix", socketPath: "C:\\run\\headroom.sock" })
  })

  it.each([
    ["a host that is not loopback", "http://192.0.2.10:8787"],
    ["a name that resolves elsewhere", "http://headroom.example.invalid:8787"],
    ["https", "https://127.0.0.1:8787"],
    ["a path", "http://127.0.0.1:8787/v1"],
    ["a query", "http://127.0.0.1:8787/?a=b"],
    ["a fragment", "http://127.0.0.1:8787/#a"],
    ["credentials", "http://user:password@127.0.0.1:8787"],
    ["text that is not a URL", "not a url"],
  ])("refuses %s, so the key never leaves the host", (_name, url) => {
    expect(() => parseHeadroomSetting({ EIDO_HEADROOM_URL: url })).toThrow(
      /loopback only/
    )
  })

  it("refuses a relative socket path", () => {
    expect(() =>
      parseHeadroomSetting({ EIDO_HEADROOM_SOCKET: "headroom.sock" })
    ).toThrow(/absolute path/)
  })

  it("refuses both a URL and a socket", () => {
    expect(() =>
      parseHeadroomSetting({
        EIDO_HEADROOM_URL: "http://127.0.0.1:8787",
        EIDO_HEADROOM_SOCKET: "/var/run/headroom.sock",
      })
    ).toThrow(/alternatives/)
  })

  it("treats an empty variable as unset", () => {
    expect(
      parseHeadroomSetting({ EIDO_HEADROOM_URL: "", EIDO_HEADROOM_SOCKET: "" })
    ).toEqual({ kind: "tcp", host: "127.0.0.1", port: 8787 })
  })
})
