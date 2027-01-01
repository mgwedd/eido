// Deliberately breaks relay-is-imported-by-nothing: an app imports the relay by name.
// CI asserts that dependency-cruiser fails on this file.
import { RELAY } from "@eido/relay"

export const used = RELAY
