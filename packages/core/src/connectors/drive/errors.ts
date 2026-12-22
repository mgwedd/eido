export type DriveErrorCode =
  | "invalid_pdf"
  | "invalid_response"
  | "read_failed"
  | "unsupported_type"
  | "not_found"
  | "too_large"
  | "not_downloadable"
  | "cursor_expired"
  | "gate_unavailable"

export class DriveError extends Error {
  readonly code: DriveErrorCode
  // A plain field, not a parameter property: Node runs this file with type stripping only.
  constructor(code: DriveErrorCode) {
    super(code)
    this.name = "DriveError"
    this.code = code
  }
}
