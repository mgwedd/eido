import type { DatabaseSync } from "node:sqlite"
import type { Policy } from "../policy"
import type { ConnectorProbes } from "../connector-connect"
import type { Vault } from "../vault/vault"
import type { GoogleConnect } from "../google-connect"
import type { FileHelper } from "../files/file-helper"
import type { WebSessionKeyPair } from "../sessions"
import type { SupervisorClient } from "../supervisor-client"
import type { WebAuthnConfig } from "../webauthn"
import type { ProbeSend } from "../push-notify"
import type { AboutSources } from "./about"
import type { NotRunOutcome } from "./execution-outcome"
import type { MessagesReader } from "../messages/reader-client"
import type { SendingCheck } from "../messages/sending-check"
import type { AssistantSurface, Fact } from "@eido/schemas"
import type { CleanStore } from "../clean/store"
import type { PassReaders } from "../pass/reader"
import type { PassCommandStates } from "../pass/routes"
import type { Seen } from "../health/seen"
import type { DriveReader } from "../proton-drive/reader"
import type { ConversationCheck } from "../conversation"
import type { MailSorts } from "../mail-sort/run"
import type { StandIns } from "../stand-ins/store"

export type PhoneState = {
  db: DatabaseSync
  policy: Policy
  webAuthn: WebAuthnConfig
  webSessionKeyPair?: WebSessionKeyPair
  nudge?: { threshold: number; windowMs: number }
  push?: {
    publicKey: () => Promise<string>
    notifyPending: () => void
    /** Alerts every verified subscription that a passkey recovery started (issue 682). */
    notifyRecovery: () => Promise<void>
    /** Alerts every verified subscription that an approved write did not run (#952). */
    notifyExecution: (outcome: NotRunOutcome) => Promise<void>
    /** Sends every verified subscription one measurement probe (#40). */
    probe: () => Promise<ProbeSend[]>
  }
  /** True when the gate sends the native app's push through APNs (#1176); tokens register only then. */
  apns?: boolean
  backupStampPath?: string
  /** The owner's re-reviewed manifest for a drifted connector (#97); undefined when none is placed. */
  reviewedManifest?: (connector: string) => unknown
  /** The gate-side native helper that identifies a requested file root (#574); never the phone's. */
  fileHelper?: FileHelper
  /** The stack supervisor's socket client (#659); undefined when the gate runs outside the stack. */
  supervisor?: SupervisorClient
  /** The gate vault the web app's signed secret routes seal into (#661); undefined without one. */
  vault?: Vault
  /** The Bridge pin the gate runs with and its certificate file (#661); undefined without Bridge. */
  bridge?: {
    certificateSha256: string
    certificatePath: string
    /** The address Proton mail is sent from: the Bridge username. */
    address?: string
  }
  /** Where an approval reads what an id in its payload names (GateApprovalAbout). */
  about?: AboutSources
  /** Each connector's health probe, run after a new secret is sealed (#661). */
  probes?: ConnectorProbes
  /** How the gate claims a SimpleFIN access URL (#661); the global fetch by default. */
  fetch?: typeof fetch
  /** Google sign-in through the gate (#662); undefined without a vault and a redirect URI. */
  google?: GoogleConnect
  /** The Messages reader client (#1147); undefined off macOS or without the reader's env. */
  messages?: MessagesReader
  /** Checks that the gate may control Messages; undefined where it does not run the scripts. */
  messagesSendingCheck?: SendingCheck
  /** Whether the conversation a waiting reply answers moved on since it was proposed (#1476). */
  conversation?: ConversationCheck
  /** The assistant connector's Mac-local ceiling (ADR 0019); empty when the link is not set up. */
  assistantSurfaces?: readonly AssistantSurface[]
  /** The password managers' readers (ADR 0021); undefined without a vault. */
  pass?: PassReaders
  /** Whether each password manager's pinned command can run. */
  passCommands?: PassCommandStates
  /** Reads the owner's signed Proton Drive folders (ADR 0022). */
  drive?: DriveReader
  /** What the gate has met since it started, for the doctor (ADR 0029). */
  seen?: Seen
  /** The gate's facts and core's, for the guided setup and the doctor. */
  facts?: () => Promise<readonly Fact[]>
  /** Who the stand-ins of hidden people stand for (ADR 0025); undefined without a gate vault. */
  standIns?: StandIns
  /** The text cleaner's saved way back; undefined without a gate vault to seal it. */
  clean?: CleanStore
  /** Runs, stops and undoes the batches that clear an inbox; absent, their routes answer 503. */
  mailSorts?: MailSorts
}
