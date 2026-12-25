import Foundation
import Observation

/// Everything one open session holds: the clients, the chat, the voice loop and what waits. It is
/// made when Face ID unlocks the app and dropped when the session ends, and everything read from
/// the Mac leaves memory with it.
@MainActor
@Observable
final class Session {
    let origin: ServerOrigin
    let gate: GateClient
    let core: CoreClient
    let signer: OwnerSigner
    let ask: AskModel
    let voice: VoiceLoop
    let waiting: WaitingList
    let chat: ChatModel
    let outside: OutsideModel
    /// The text being cleaned: the card in the chat and the same card at full size show one text.
    var clean: CleanModel {
        if let cleaning { return cleaning }
        let made = makeClean()
        cleaning = made
        return made
    }
    @ObservationIgnored private var cleaning: CleanModel?
    /// The update that is being followed: it goes on while its card is closed.
    @ObservationIgnored private(set) lazy var update = makeUpdate()
    /// The demo on made-up data. Nothing in it reaches a Mac.
    let isDemo: Bool
    /// Bumped when something changed, so every card on screen reads again.
    private(set) var revision = 0
    /// The app was in the background, and the gate has not said yet that the session still runs. Until
    /// it does the session stays covered and its cards read nothing.
    private(set) var awaitsGate = false

    /// The owner approved or turned down something in this session.
    private(set) var hasDecided = false
    /// Back in the chat after a decision, when it is plain what an alert would have been for.
    var isBackFromDeciding: Bool { hasDecided && chat.full == nil }

    /// Asks the gate whether the session still holds, after a request was turned away. True when it
    /// has ended and the app is back at the unlock screen.
    let refused: @MainActor () async -> Bool

    init(
        origin: ServerOrigin, transport: any HTTPTransport, signer: any DeviceSigner, isDemo: Bool,
        recognizer: any SpeechRecognizing, synthesizer: any SpeechSynthesizing,
        outsideSaid: [String: Bool] = [:], keepOutside: @escaping @MainActor ([String: Bool]) -> Void = { _ in },
        refused: @escaping @MainActor () async -> Bool
    ) {
        let api = APIClient(origin: origin, transport: transport)
        self.origin = origin
        self.isDemo = isDemo
        self.refused = refused
        gate = GateClient(api: api)
        core = CoreClient(api: api)
        self.signer = OwnerSigner(signer: signer, origin: origin)
        let outside = OutsideModel(
            loader: Loader(onRefused: refused) { try await api.get("/api/gate/access/outside") },
            said: outsideSaid, keep: keepOutside)
        self.outside = outside
        ask = AskModel(core: core, agreed: { outside.agreed }, onRefused: refused)
        voice = VoiceLoop(recognizer: recognizer, synthesizer: synthesizer, ask: ask)
        waiting = WaitingList(gate: gate, sessionRefused: { _ = await refused() })
        chat = ChatModel(ask: ask, outside: outside)
        ask.onProposed = { [weak self] in self?.changed() }
    }

    var approver: Approver { Approver(gate: gate, signer: signer) }

    /// The session is over: what still runs lets go of what it holds and copies nothing.
    func close() {
        ask.drop()
        cleaning?.close()
    }

    private func makeClean() -> CleanModel {
        CleanModel(
            client: CleanClient(api: core.api), pasteboard: SystemPasteboard(), onRefused: refused,
            changed: { [weak self] in self?.changed() })
    }

    private func makeUpdate() -> UpdateModel {
        UpdateModel(api: gate.api, signer: signer, refused: refused, changed: { [weak self] in self?.changed() })
    }

    /// The app left the screen.
    func hold() {
        if !isDemo { awaitsGate = true }
    }

    /// The gate said that the session still runs.
    func confirmed() { awaitsGate = false }

    /// The owner approved or turned down what waited.
    func decided() { hasDecided = true }

    /// Something was decided, undone or changed: what waits and every card on screen read again. While
    /// the gate's word is awaited they don't: they all read once it is there.
    func changed() {
        guard !awaitsGate else { return }
        revision += 1
        Task { await waiting.refresh() }
    }

    /// A loader that checks the session when the server turns a read away.
    func loader<Value>(_ fetch: @escaping @MainActor () async throws -> Value) -> Loader<Value> {
        Loader(onRefused: refused, fetch: fetch)
    }
}
