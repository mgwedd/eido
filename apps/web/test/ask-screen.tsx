import type { ComponentProps } from "react"
import { AskScreen } from "../components/ask-view"
import { MAIN_THREAD } from "../lib/ask-threads"
import { emptyLog, type ChatLog, type TurnState } from "../lib/chat-log"

/** A main chat with these questions in it, oldest first. */
export function logOf(...turns: TurnState[]): ChatLog {
  return {
    ...emptyLog(MAIN_THREAD.id),
    entries: turns.map((turn, index) => ({
      type: "turn",
      id: `turn-${String(index)}`,
      asked: { askId: `ask-${String(index)}`, askedAt: 0 },
      turn,
    })),
  }
}

type Props = ComponentProps<typeof AskScreen>

/** The conversation screen in one state, with handlers that do nothing. */
export function AskScreenAt({
  turns = [],
  actions,
  ...rest
}: {
  turns?: TurnState[]
  actions?: Partial<Props["actions"]>
} & Partial<Omit<Props, "actions">>) {
  return (
    <AskScreen
      log={logOf(...turns)}
      thread={MAIN_THREAD}
      transcript={{ status: "ready", turns: [] }}
      input=""
      actions={{
        proposals: {},
        settings: {},
        busy: false,
        onPropose: () => {},
        onSign: () => {},
        ...actions,
      }}
      onInput={() => {}}
      onSubmit={() => {}}
      onRetry={() => {}}
      onCheck={() => {}}
      onCancel={() => {}}
      onProposed={() => {}}
      onRetryTranscript={() => {}}
      onOpen={() => {}}
      onFull={() => {}}
      onCloseFull={() => {}}
      onTouch={() => {}}
      onUnsaved={() => {}}
      onGo={() => {}}
      onLeaveThread={() => {}}
      {...rest}
    />
  )
}
