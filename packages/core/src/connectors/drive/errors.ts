export type DriveErrorCode =
  | "invalid_pdf"
  | "invalid_response"
  | "read_failed"
  | "unsupported_type"
  | "bad_request"
  | "not_found"
  | "too_large"
  | "not_downloadable"
  | "cursor_expired"
  | "gate_unavailable"
  /** Google asked for fewer requests, or the gate is waiting after a failure. */
  | "backing_off"
  /** The gate's daily request budget for Drive (ADR 0014) is spent. */
  | "daily_limit"

export class DriveError extends Error {
  readonly code: DriveErrorCode
  // A plain field, not a parameter property: Node runs this file with type stripping only.
  constructor(code: DriveErrorCode) {
    super(code)
    this.name = "DriveError"
    this.code = code
  }
}
