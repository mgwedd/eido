// Deliberately breaks relay-imports-no-workspace-package: the relay imports core.
// CI asserts that dependency-cruiser fails on this file.
import { publicApi } from "../../core/src/index"

export const used = publicApi
