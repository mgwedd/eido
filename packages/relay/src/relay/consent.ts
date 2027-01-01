/**
 * The owner consent page. It is the only interactive surface on the relay:
 * a single form that asks for the owner passphrase before an authorization
 * code is issued to an OAuth client.
 *
 * Everything interpolated into the page is HTML-escaped (the client name
 * comes from dynamic client registration, so anyone can choose it). The page
 * sends a strict Content-Security-Policy with no script at all, cannot be
 * framed, is never cached and leaks no referrer.
 */

import type { Response } from "express"

import { DEFAULT_CONSENT_PURPOSE, DEFAULT_SERVICE_NAME } from "./config.js"

export function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;")
}

export interface ConsentView {
  pendingId: string
  clientName: string
  redirectUri: string
  message?: string
  /** What the relay fronts; default "MCP server". */
  serviceName?: string
  /** What the client may do; default "use the tools it offers". */
  purpose?: string
  /**
   * A gateway's upstreams the client asked for. The owner ticks which ones
   * this grant covers; one with its own passphrase gets a field for it.
   */
  choices?: ConsentChoice[]
}

export interface ConsentChoice {
  name: string
  label: string
  purpose: string
  checked: boolean
  needsPassphrase: boolean
}

function renderChoices(choices: readonly ConsentChoice[]): string {
  const items = choices.map((c) => {
    const id = `scope-${escapeHtml(c.name)}`
    const extra = c.needsPassphrase
      ? `<br><label class="small" for="pass-${escapeHtml(c.name)}">${escapeHtml(c.label)} passphrase (needed if ticked)</label><br>` +
        `<input id="pass-${escapeHtml(c.name)}" name="passphrase_${escapeHtml(c.name)}" type="password">`
      : ""
    return (
      `<li><input type="checkbox" id="${id}" name="scope" value="${escapeHtml(c.name)}"${c.checked ? " checked" : ""}> ` +
      `<label for="${id}"><strong>${escapeHtml(c.label)}</strong>: ${escapeHtml(c.purpose)}</label>${extra}</li>`
    )
  })
  return `<fieldset><legend>What this grant covers</legend><ul class="choices">${items.join("")}</ul></fieldset>`
}

/**
 * Headers for the consent page and for the POST that answers it.
 * `form-action` must list the redirect origins too: browsers apply it to the
 * redirect that follows the form submission.
 */
export function setConsentHeaders(
  res: Response,
  redirectUris: readonly string[]
): void {
  const origins = [...new Set(redirectUris.map((u) => new URL(u).origin))]
  res.setHeader(
    "Content-Security-Policy",
    [
      "default-src 'none'",
      "style-src 'unsafe-inline'",
      `form-action 'self' ${origins.join(" ")}`,
      "frame-ancestors 'none'",
      "base-uri 'none'",
    ].join("; ")
  )
  res.setHeader("X-Frame-Options", "DENY")
  res.setHeader("Cache-Control", "no-store")
  res.setHeader("Pragma", "no-cache")
  res.setHeader("Referrer-Policy", "same-origin")
  res.setHeader("X-Content-Type-Options", "nosniff")
}

export function renderConsentPage(view: ConsentView): string {
  const name = escapeHtml(view.clientName.slice(0, 100) || "An unnamed app")
  const host = escapeHtml(new URL(view.redirectUri).host)
  const message = view.message
    ? `<p class="msg">${escapeHtml(view.message)}</p>`
    : ""
  const service = escapeHtml(view.serviceName ?? DEFAULT_SERVICE_NAME)
  const purpose = escapeHtml(view.purpose ?? DEFAULT_CONSENT_PURPOSE)
  const intro = view.choices
    ? `<p><strong>${name}</strong> wants to use the servers you tick below through this relay.</p>`
    : `<p><strong>${name}</strong> wants to ${purpose} through this relay.</p>`
  const choices = view.choices ? renderChoices(view.choices) : ""
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="referrer" content="same-origin">
<title>Allow access to ${service}</title>
<style>
body{font-family:system-ui,sans-serif;max-width:28rem;margin:3rem auto;padding:0 1rem;line-height:1.5}
input[type=password]{width:100%;padding:.5rem;font-size:1rem;box-sizing:border-box}
button{padding:.5rem 1rem;font-size:1rem;margin-right:.5rem}
.msg{color:#b00020}
.small{color:#555;font-size:.9rem}
fieldset{border:1px solid #ccc;margin:0 0 1rem}
.choices{list-style:none;padding:0;margin:0}
.choices li{margin:.5rem 0}
</style>
</head>
<body>
<h1>Allow access to ${service}?</h1>
${intro}
<p class="small">If you allow it, a sign-in code goes to <strong>${host}</strong>. Only continue if you started this from Claude just now.</p>
${message}
<form method="post" action="/consent" autocomplete="off">
<input type="hidden" name="pending" value="${escapeHtml(view.pendingId)}">
${choices}
<p><label for="passphrase">Relay passphrase</label><br>
<input id="passphrase" name="passphrase" type="password" required autofocus></p>
<p><button type="submit" name="decision" value="allow">Allow</button>
<button type="submit" name="decision" value="deny" formnovalidate>Deny</button></p>
</form>
</body>
</html>`
}
