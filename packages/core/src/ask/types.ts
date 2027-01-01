import type { DatabaseSync } from "node:sqlite"
import type {
  AskCitation as SchemaAskCitation,
  AskCoverage as SchemaAskCoverage,
  AskFound,
  AskReader,
  CoreApiAskResponse,
  CoreApiRoutineDraft,
} from "@eido/schemas"
import type { Period, SearchHit } from "../index/search"
import type { InferenceQueue } from "../inference/queue"
import type { DigestService } from "../digest/service"
import type { Turn } from "../conversation/types"
import type { SettingsToolkit, TurnPosture } from "../mcp"
import type { EntryView } from "../context/assemble"
import type { ModelClient } from "../inference/types"
import type { ProposalOutcome } from "../api/proposal-route"
import type { PromptMemories } from "../memory/prompt"
import type { Remember } from "../memory/types"

/** Who is asking (ADR 0010). The assistant role is offered read tools only and gets no proposal. */
export type AskRole = "owner" | "assistant"

/** Settings mode's toolkit and caller (ADR 0015). */
export interface AskSettingsDeps {
  /** A toolkit for this turn, whose server reads the turn's posture from `posture`. */
  toolkit: (posture: () => TurnPosture) => SettingsToolkit
  role: AskRole
}

/** What the model's first step asks code to run. Code runs it; the model never counts. */
export interface SearchPlan {
  terms: string[]
  /** From this day on, in the owner's own days: an ISO 8601 date or date-time (`planPeriod`). */
  after?: string
  /** Up to but not including this day, the same way. */
  before?: string
  wants: "count" | "find" | "summarize"
}

export type AskCitation = SchemaAskCitation
export type AskCoverage = SchemaAskCoverage
export type AskResult = CoreApiAskResponse

/** What a chat reply is written with. */
export interface ChatMemories extends PromptMemories {
  /**
   * This turn kept or changed a memory, or its words were kept already, so the reply may say so.
   * Unset, a reply that claims it is replaced.
   */
  kept?: true
}

/**
 * What the owner told eido about how they like things, for one turn of theirs (ADR 0027). `ask`
 * drops it for the assistant role and for anything run for a reader outside the Mac.
 */
export interface AskMemory extends ChatMemories {
  /**
   * Saves what this message says (`createRemember`). Unset, nothing is ever saved: nobody saw the
   * message being typed.
   */
  remember?: Remember
  /**
   * Set by `voiceTurn` alone. The owner speaks: a read-only turn of theirs runs as the assistant
   * role and still reads them, and none saves one.
   */
  spoken?: true
  /**
   * Set by a routine's question alone. It is the owner's own sentence, so it reads them, though
   * what it may draw on is handed to it, and it saves and forgets none: only what the owner types
   * in the chat counts.
   */
  routine?: true
  /** The owner's message without what it only asks to be kept (`Captured`). */
  rest?: string
}

/** The kind of conversation a chat route carries. */
export type ChatTopic =
  "greeting" | "thanks" | "capabilities" | "followup" | "general"

/**
 * Answers a turn the router sent to chat, inside the same foreground job. It never searches the
 * index, and its result is returned with `route: "chat"`.
 */
export type AskChatHandler = (
  question: string,
  topic: ChatTopic,
  client: ModelClient,
  /** Given on an owner's turn: what the reply is written with (`ChatDeps.memory`). */
  memory?: ChatMemories
) => Promise<AskResult>

/**
 * Proposes intents for the owner's request text (`createProposer`, with no picks), until `signal`
 * aborts. `memory` is what a draft may be shaped by (`ProposeDeps.memory`), and `queue` the turn's
 * own, which keeps the proposer's calls on this Mac when the turn must stay there.
 */
export type AskProposer = (
  text: string,
  signal: AbortSignal | undefined,
  memory: PromptMemories | undefined,
  queue: InferenceQueue
) => Promise<ProposalOutcome>

/** What the router sees of the conversation so far; both parts are optional context. */
export interface RouteHistory {
  /** Prior raw turns of this conversation, oldest first, without the current message. */
  turns: readonly Turn[]
  /** The conversation's stored digest, when it has one. */
  digest?: string
}

/** Turn routing (#1286): one local `ask.route` call picks search, read, propose or chat. */
export interface AskRoutingDeps {
  /** Answers a chat route. Unset, a chat route is answered by search, as before routing. */
  chat?: AskChatHandler
  /**
   * Proposes intents for a propose route (#1295): the owner's question goes to the gate's approval
   * queue and nothing runs. Called only for an owner turn (`settings.role`), after the routing job,
   * since the proposer runs jobs of its own on the queue. Unset, a propose route runs the search.
   */
  propose?: AskProposer
  /**
   * The routine that the owner's sentence comes to (ADR 0028), for the card in the chat; nothing is
   * saved. Asked only for an owner's sentence that may ask for one (`asksForRoutine`), before the
   * routing. Unset, or when the sentence says none, the turn is routed as any other.
   */
  routine?: (text: string, signal?: AbortSignal) => Promise<CoreApiRoutineDraft>
  /**
   * The conversation so far, for the router only (#1293): recent raw turns and the stored digest.
   * It goes into the local `ask.route` call and nowhere else. Read when the prompt is built, since
   * the owner may have a turn left out meanwhile.
   */
  history?: () => RouteHistory
}

/** One open document as the model may read it for a reader outside the Mac (ADR 0023). */
export type SourceView = EntryView

/**
 * What a question may draw on when it is not the whole index as it is: one from outside the Mac
 * (ADR 0023), or one of the owner's routines, which reads no password (ADR 0028).
 */
export interface AskAccess {
  /** The document sources open to this reader at all. */
  sources: readonly string[]
  /** The document the question is about: read first, whatever the search finds. */
  about?: string
  /**
   * The question has its items already: no model writes a search plan, and nothing it writes can
   * widen them.
   */
  plan?: SearchPlan
  /** A fact about the items, told to the model. It is the same whatever was left out. */
  note?: string
  /**
   * The best `enough` documents for a plan's words and period, going by what this reader is given
   * of each, its date too, and by nothing else. Says nothing of what was left out.
   */
  search: (
    query: Pick<SearchPlan, "terms"> & Period,
    enough: number
  ) => Promise<OpenHits>
}

export interface OpenHits {
  hits: readonly Pick<SearchHit, "sha256" | "score">[]
  /** How each may be read. */
  views: ReadonlyMap<string, SourceView>
  /** The words as they may be spelled in them. */
  spelled: ReadonlySet<string>
}

/** One item the Mac found for a question, by its tag and document. */
export interface OutsideSource {
  /** Without brackets: `M2`. */
  tag: string
  documentId: string
  /** The passages the Mac's own prompt holds of it. Left out, the prompt holds all of it. */
  passages?: readonly string[]
}

/** What an AI outside eido answered (ADR 0012). */
export interface OutsideAnswer {
  party: string
  model?: string
  /** As it came, with stand-ins such as PERSON_QKXWZT for the details that stayed on the Mac. */
  text: string
  /** It stopped at the most words an answer may have. */
  cutShort: boolean
  /** The tags of the items it was given. */
  tags: readonly string[]
  /**
   * How many of the Mac's sources those items hold: every word of, and a part of. A day of texts
   * is one item and several sources.
   */
  read: { inFull: number; partially: number }
  /** Puts the details back. */
  putBack: (text: string) => string
}

/** Why the one reader that may answer did not. */
export type OnlyFailure =
  /** It has no key or model, the gate refused, or its time was up before it was asked. */
  | "not_asked"
  /** Not everything the Mac found could be got ready for it. */
  | "not_all"
  | "no_answer"
  | "key_refused"
  /** Its answer names no source and does not say that nothing was found. */
  | "no_use"

/** The outside readers the owner's rules open something of one question's items to. */
export interface OutsideTurn {
  /**
   * One that answers in the Mac's place. `unavailable` names a reader that alone may answer and
   * did not; undefined leaves the question to the Mac. Absent when no reader goes ahead of it.
   */
  before?: () => Promise<
    | {
        answer: OutsideAnswer
        /** Nobody else may answer. */
        alone: boolean
      }
    | { unavailable: string; why: OnlyFailure }
    | undefined
  >
  /** One that answers after the Mac could not. */
  after: () => Promise<OutsideAnswer | undefined>
  /** The readers that were sent items so far, whatever became of their answers. */
  sent: readonly AskReader[]
}

/** One question of the owner's, with what the Mac found for it. */
export interface OutsideQuestion {
  /** The AIs outside eido that may be asked, by their party. Unset, the rules alone decide. */
  agreed?: readonly string[]
  question: string
  sources: readonly OutsideSource[]
  /** The words it was searched by. */
  terms: ReadonlySet<string>
  /**
   * The conversation has earlier turns, which no AI outside is told. The Mac knows what a question
   * such as "and the other one?" is about, so a reader that may only go first goes after it.
   */
  followUp: boolean
  now: Date
  /** The owner's IANA time zone: what a reader is told of a date or a time is on their clock. */
  timezone: string
  signal: AbortSignal | undefined
}

/** Asks an AI outside eido where the owner's rules say so (`createAskOutside`). */
export interface AskOutside {
  /** Undefined when the rules open none of these items to any of them. */
  open: (asked: OutsideQuestion) => Promise<OutsideTurn | undefined>
}

export interface AskDeps {
  /** The index (`openIndex`). */
  db: DatabaseSync
  /**
   * The shared inference queue. An ask runs as one foreground job, which it gives back while an AI
   * outside eido is asked.
   */
  queue: InferenceQueue
  /**
   * The one input cap for each Ask model request, in estimated tokens. The answer request's
   * system prompt, conversation, facts, messages, question and `followUpReserveTokens` all fit
   * inside it; the plan request's system prompt, schema and question too.
   */
  budgetTokens: number
  /** Room inside `budgetTokens` kept free for a follow-up lookup. Default 256. */
  followUpReserveTokens?: number
  /** Characters per estimated token, as configured for the model client. */
  charsPerToken?: number
  /** How many search hits may extend the pack. Default 20. */
  searchLimit?: number
  /** The clock the plan's relative dates are resolved against. Default `new Date()`. */
  now?: () => Date
  /**
   * The owner's IANA time zone, read for this turn: every date and time a model sees or writes is on
   * their clock.
   */
  timezone: string
  /**
   * The stored digests. When set, a broad question whose best match is in a thread of several
   * messages reads the thread through `selectZoomContext`: ranked digest lines, then verified
   * raw passages. Unset, a broad question reads whole members as before.
   */
  digest?: Pick<DigestService, "getDigest">
  /**
   * Compacted turns from this Ask conversation, included to resolve follow-up questions. Read when
   * a prompt is built, since the owner may have a turn left out meanwhile.
   */
  conversation?: () => readonly Turn[]
  /** Maps a document source to its stable tag in this conversation. */
  allocateSourceTag?: (sourceRef: string) => Promise<string>
  /** Configured note root IDs that local notes search and coverage check (default `["notes"]`). */
  noteRoots?: readonly string[]
  /** Maximum age in milliseconds before a note root cursor is considered stale (default `15 * 60_000`). */
  maxNotesStaleMs?: number
  /** Approved root IDs (from gate configuration) to determine whether notes source is missing. */
  approvedNoteRoots?: readonly string[]
  /**
   * The settings toolkit for this turn and who is asking. When set, a question about settings
   * (`isSettingsQuestion`) runs in settings mode instead of searching the index.
   */
  settings?: AskSettingsDeps
  /**
   * What the owner told eido about how they like things. It is read by the answer, chat and
   * proposal steps, never by the plan or the route step.
   */
  memory?: AskMemory
  /**
   * Stops the turn: a queued job is dropped, a running model call is cut off, nothing more is
   * proposed, and `ask` rejects with the signal's reason. A turn whose proposal the gate had
   * accepted by then cannot be taken back, so it ends as any other, with what was proposed. A stop
   * is not a poor answer, so no AI outside eido is asked after it.
   */
  signal?: AbortSignal
  /**
   * Resolves once Things and Drive were looked at, or the wait for them is over. Only a turn that
   * reads them waits: a search, a to-do read and a proposal. The wait runs beside the routing or
   * plan call, whichever takes longer.
   */
  freshened?: () => Promise<void>
  /**
   * Hears what a search found, once, before the answer step. Never called for a remote
   * assistant's question (`fenceQuestion`), nor when nothing matched.
   */
  onFound?: (items: AskFound["items"]) => void
  /**
   * Hears the answer step's text as the local model writes it, for a streamed response. The text
   * is provisional: counts are filled in and citation tags are left out, and the returned
   * `AskResult` replaces it. Never called for a result built by code (no match, refused, settings
   * mode) or for an answer that an AI outside eido wrote.
   */
  onText?: (delta: string) => void
  /**
   * When set, a turn that no code check claims (notes lookup, settings) is routed by one local
   * `ask.route` call. A search route carries the plan, so it replaces the plan step; a read route
   * for to-dos or the calendar answers from those items, an owner's propose route goes to
   * `routing.propose`, and anything else runs the search as before. Unset, every such turn is a
   * search.
   */
  routing?: AskRoutingDeps
  /**
   * Set for a question the owner typed: where their rules say so, an AI outside eido answers it
   * from the items the Mac found. A remote assistant's question (`fenceQuestion`) and the
   * assistant role never use it.
   */
  outside?: AskOutside
  /**
   * The question came from a remote assistant through the gate (#1338), not from the owner: it
   * is fenced as material in the plan and answer prompts, and the notes lookup, settings mode and
   * routing do not run, so the turn is always a search over the index.
   */
  fenceQuestion?: boolean
  /**
   * Called with the text of the material the answer step reads (the messages and summaries) and
   * the documents it came from, before the model answers. The remote assistant's ask uses it to
   * withhold an answer that repeats that material word for word, and to tell the gate its sources.
   */
  onMaterial?: (text: string, documents: readonly string[]) => void
  /**
   * Set for a question from outside the Mac or from a routine: only documents this opens are
   * searched, read, counted or cited. The pack is then always focused, since the broad one pulls
   * in documents around a hit, and no digest is read, since a digest mixes a whole thread.
   */
  access?: AskAccess
  /** False for a try with `access`: no record of what was read is kept. */
  store?: boolean
  /**
   * The collection this conversation is bound to (#1303). Set, the search, its counts and the
   * citations cover only the collection's live members, and the direct notes lookup is skipped.
   */
  collectionId?: string
}
