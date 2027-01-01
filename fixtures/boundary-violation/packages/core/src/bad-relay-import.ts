// Deliberately breaks relay-is-imported-by-nothing: core imports the relay.
// CI asserts that dependency-cruiser fails on this file.
import { RELAY } from "../../relay/src/index"

export const used = RELAY
