import type { GateDecisionResult, GatePrepareApproval } from "@eido/schemas"
import {
  signApproval,
  strengthOf,
  tapApproval,
  type ApprovalResult,
} from "@/lib/approval/sign"

/** Approves a prepared step the way its strength asks for. */
export const confirmStep = (
  prepared: GatePrepareApproval
): Promise<ApprovalResult<GateDecisionResult>> =>
  strengthOf(prepared) === "tap"
    ? tapApproval(prepared)
    : signApproval(prepared)
