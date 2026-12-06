// Violation: product code imports a test-support file.
import { fakeBridge } from "./fake.test-support"

export const leaked = fakeBridge
