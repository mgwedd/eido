import type { DatabaseSync } from "node:sqlite"
import type { GateAccessInForce } from "@eido/schemas"
import { workAccess } from "../assistant/work"
import { mailsSentUnasked } from "../mail-unasked"
import { choiceInForce } from "../messages/scope"
import { sensitiveWords } from "../sensitivity"
import type { SensitivityConfig } from "../sensitivity"
import { accessState } from "./layers"

/**
 * What core goes by when it leaves out early what the rules close (ADR 0023): the rules, the
 * owner's words and patterns for what is private, which choice of Messages conversations counts, and
 * the mails that went without the owner. `asOf` is a time before this read began.
 */
export function accessInForce(
  db: DatabaseSync,
  sensitivity: SensitivityConfig,
  asOf: string
): GateAccessInForce {
  const mails = mailsSentUnasked(db)
  const messages = choiceInForce(db)
  return workAccess(accessState(db).layers, sensitiveWords(sensitivity), {
    ...(mails === undefined ? {} : { unasked: { asOf, mails } }),
    ...(messages === undefined ? {} : { messages }),
  })
}
