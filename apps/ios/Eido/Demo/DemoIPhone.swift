import Foundation

/// What the demo has beside its session: a Mac that can go out of reach, and the copy of it on this
/// iPhone. The copy is a real one, sealed with keys that live in memory, in a folder that goes with it.
@MainActor
final class DemoIPhone {
    let server: DemoServer
    let signer = DemoSigner()
    let pocket: Pocket
    private let key = DemoPocketKey()
    private let folder: URL

    init() {
        folder = FileManager.default.temporaryDirectory
            .appending(path: "eido-demo-\(UUID().uuidString)", directoryHint: .isDirectory)
        server = DemoServer(phone: DemoPhone(signer: signer, key: key))
        pocket = Pocket(
            store: PocketStore(folder: folder, ticket: DemoSecret()), key: key, draftKey: DemoPocketKey(), signer: signer,
            transport: server, isDemo: true, origin: { DemoServer.origin })
    }

    /// The copy is in use from the start, as if it had been turned on some time ago.
    func start(_ session: Session) async {
        await pocket.meet(session)
        key.setQuiet(true)
        try? await pocket.accept()
        key.setQuiet(false)
    }

    /// Everything of the demo's copy goes with the demo.
    func leave() {
        pocket.close()
        try? FileManager.default.removeItem(at: folder)
    }
}
