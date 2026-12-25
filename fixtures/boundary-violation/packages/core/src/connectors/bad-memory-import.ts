// Deliberately lets a connector reach what saves a memory (ADR 0026).
// CI asserts that dependency-cruiser fails on this file.
import { MEMORY_STORE_PLACEHOLDER } from "../memory/store"

export const reached = MEMORY_STORE_PLACEHOLDER
