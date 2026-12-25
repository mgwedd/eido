import AppIntents
import Foundation

/// The parts of core's `POST /api/core/voice/turn` response (`CoreApiVoiceTurnResponse`) Siri
/// speaks. Proposals are not decoded: a voice turn from Siri asks read-only, and nothing here can
/// act on one.
struct VoiceTurnAnswer: Decodable, Equatable, Sendable {
    enum Status: String, Decodable, Sendable { case answered, noMatch = "no_match", refused }

    let status: Status
    let spoken: String
}

/// Asks core one spoken question, read-only. Beside the gate's status this is the only request the
/// Siri intent makes: it has no write route and no approval step.
struct VoiceTurnClient: Sendable {
    let api: APIClient

    private struct Request: Encodable {
        let transcript: String
        let readOnly: Bool
    }

    /// Core reads the question with the local model, which can take a while.
    func ask(_ question: String) async throws -> VoiceTurnAnswer {
        try await api.post(
            "/api/core/voice/turn", body: Request(transcript: question, readOnly: true), timeout: 60)
    }
}

/// What Siri says for one question: the answer, or why there is none.
enum VoiceReply {
    static let notSetUp = "Open Eido on this iPhone to set it up first."
    static let signIn = "Open Eido to sign in, then ask again."
    static let unreachable = "I can't reach eido right now."
    static let failed = "eido couldn't answer that right now."
    static let empty = "What do you want to ask eido?"

    /// Core is asked nothing until the gate says that this iPhone's session is running. Without that
    /// word, also when the gate can't be reached, the owner has to open the app.
    static func spoken(
        for question: String, store: any SettingsStore, signer: any DeviceSigner, transport: any HTTPTransport,
        now: Date = Date()
    ) async -> String {
        let trimmed = question.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return empty }
        guard store.isEnrolled, let origin = store.origin else { return notSetUp }
        guard !store.isLockedByOwner, signer.hasKey() else { return signIn }
        let api = APIClient(origin: origin, transport: transport)
        guard let status = try? await GateClient(api: api).status(), status.sessionEnds(after: now) != nil,
              isOpen(store)
        else { return signIn }
        do {
            let answer = try await VoiceTurnClient(api: api).ask(String(trimmed.prefix(2000)))
            guard isOpen(store) else { return signIn }
            return CardLinks.spoken(answer.spoken)
        } catch APIError.http(status: 401, _), APIError.http(status: 403, _) {
            return signIn
        } catch APIError.unreachable {
            return unreachable
        } catch {
            return failed
        }
    }

    /// Asked again after each wait: the owner can lock the app or remove this iPhone meanwhile.
    private static func isOpen(_ store: any SettingsStore) -> Bool {
        store.isEnrolled && !store.isLockedByOwner
    }
}

/// "Ask Eido" in Siri and Shortcuts: speaks Eido's answer to one question. Read-only; a request
/// to change anything is answered in words and never acted on.
struct AskEidoIntent: AppIntent {
    static let title: LocalizedStringResource = "Ask Eido"
    static let description = IntentDescription("Ask eido a question and hear the answer.")
    static let openAppWhenRun = false
    /// The answer can quote mail, so the iPhone itself must be unlocked. An unlocked Apple Watch does
    /// not stand in for it.
    static let authenticationPolicy: IntentAuthenticationPolicy = .requiresLocalDeviceAuthentication

    @Parameter(title: "Question", requestValueDialog: "What do you want to ask eido?")
    var question: String

    func perform() async throws -> some IntentResult & ReturnsValue<String> & ProvidesDialog {
        let spoken = await VoiceReply.spoken(
            for: question, store: UserDefaultsSettings(), signer: SecureEnclaveSigner(),
            transport: URLSessionTransport())
        return .result(value: spoken, dialog: IntentDialog(stringLiteral: spoken))
    }
}

struct EidoShortcuts: AppShortcutsProvider {
    static var appShortcuts: [AppShortcut] {
        AppShortcut(
            intent: AskEidoIntent(),
            phrases: ["Ask \(.applicationName)", "Ask \(.applicationName) a question"],
            shortTitle: "Ask Eido",
            systemImageName: "bubble.left.and.text.bubble.right"
        )
        AppShortcut(
            intent: SearchCopyIntent(),
            phrases: ["Search my \(.applicationName) copy", "Search the copy in \(.applicationName)"],
            shortTitle: "Search my copy",
            systemImageName: "magnifyingglass"
        )
    }
}
