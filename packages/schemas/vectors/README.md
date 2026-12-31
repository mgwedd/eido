# Shared test vectors

`jcs-vectors.json` holds RFC 8785 (JCS) canonical JSON vectors that every implementation must reproduce byte for byte: the gate (Node), the PWA (#94) and, later, Swift. The format is stable; change it only with a `version` bump.

```json
{
  "version": 1,
  "valid": [
    {
      "id": "...",
      "inputJson": "<JSON text>",
      "canonical": "<JCS string>",
      "sha256": "<64 lowercase hex>"
    }
  ],
  "invalid": [{ "id": "...", "inputJson": "<JSON text>", "reason": "..." }]
}
```

- `inputJson` is JSON text, parsed by the implementation under test (a number such as `1e30` cannot survive a JS object literal).
- `canonical` is the expected JCS output; `sha256` is lowercase hex SHA-256 over its UTF-8 bytes.
- Every `invalid` input must make canonicalization fail (all current ones hold lone surrogates, which are not valid I-JSON).
- The file is ASCII-only (non-ASCII is `\u`-escaped), so editors cannot alter it.
- The `sha256` values were generated with Python `hashlib`, from canonical strings written independently of the gate code.

Read it from a package with `@eido/schemas/vectors/jcs-vectors.json` (exported in `package.json`), or by relative path.

## Access rules

`access-rules-vectors.json` holds what the access rules (ADR 0023) come to: the published dial, what each party gets in many places, what changing the rules opens and closes, line by line, and what the newest defaults offer. The iPhone app has `decide`, `accessChanges` and their words in Swift, to draw the rules and to say what a change opens before Face ID signs it, and this file holds it to the shared code. It enforces nothing with them.

Unlike the other files it is written by the code it describes: `vitest -u` on `apps/web/lib/access/vectors.test.ts` writes it, one case to a line, and that test fails while it is out of date. After a change to it, `apps/ios/Eido/Access` has to follow. The rules in it are made up. Prettier leaves it alone.

## Approval challenge

`approval-challenge-vectors.json` holds the challenge the device signs to approve one intent (#15 verifier, #32 `buildChallenge`). The layout is the one decided in #85 (was #145): prepare returns the payload hash, intent id and nonce but not the challenge, so the device builds it itself.

- `message` is the RFC 8785 canonical JSON array `[payloadHash, intentId, nonce]`: `payloadHash` as 64 lowercase hex characters, `intentId` as the gate issued it, `nonce` as the 43-character unpadded base64url string from prepare.
- `challengeHex` is SHA-256 over the UTF-8 bytes of `message`; `challenge` is the same 32 bytes as unpadded base64url, which is what `clientDataJSON.challenge` must carry.
- The values were generated with Python `json` and `hashlib`, independently of the gate code.

Read it with `@eido/schemas/vectors/approval-challenge-vectors.json`.

## Control challenge

`control-challenge-vectors.json` holds the challenge the device signs for a signed control change (ADR 0005): a policy, a connector pin, an enrolment code or an app update (ADR 0029).

- `payload` is the RFC 8785 canonical JSON text the device was shown; `payloadHash` is its lowercase hex SHA-256.
- `message` is the canonical JSON array `["eido.control.v1", purpose, target, approvalId, payloadHash, nonce]`.
- `challengeHex` and `challenge` are SHA-256 over the UTF-8 bytes of `message`, as in the approval vectors.
- The values were generated with Python `json` and `hashlib`, independently of the gate code.

Read it with `@eido/schemas/vectors/control-challenge-vectors.json`.
