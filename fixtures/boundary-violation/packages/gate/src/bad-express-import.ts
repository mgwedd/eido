// Deliberately breaks gate-has-no-relay-server-libs: the gate imports express.
// CI asserts that dependency-cruiser fails on this file.
import { Router } from "express"

export const used = Router
