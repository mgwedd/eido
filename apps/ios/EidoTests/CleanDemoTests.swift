import Foundation
import Testing

@testable import Eido

@MainActor
private final class CleanDemoPasteboard: Pasteboard {
    private(set) var last = ""
    func put(_ text: String, isPrivate: Bool) { last = text }
}

/// The demo's cleaner, through the same model the card uses.
@MainActor
struct CleanDemoTests {
    @Test("the example is cleaned, saved, and its answer comes back with the details in it")
    func example() async throws {
        let pasteboard = CleanDemoPasteboard()
        let model = CleanModel(
            client: CleanClient(api: APIClient(origin: DemoServer.origin, transport: DemoServer())),
            pasteboard: pasteboard, pause: .milliseconds(1), onRefused: { false }, changed: {})
        model.paste(DemoClean.example)
        #expect(await waitUntil { model.canCopy })
        #expect(model.names == .all)
        model.setStop(6)
        await model.copy()
        #expect(model.copied == .yes(days: 7))
        for secret in ["Ada Moreau", "Harbor Marina", "$412.80", "4471 2290", "555-0142", "8841", "knee surgery", "Friday"] {
            #expect(!pasteboard.last.contains(secret))
        }
        let detail = try #require(model.found?.details.first { $0.value == "Ada Moreau" })
        let letters = try #require(model.found?.letters)
        // The answer is to the text on the screen; what an earlier saved one hid waits for a press.
        model.answer = "Tell [Person KRT1] that [Person \(letters)\(detail.n)] agreed."
        #expect(await waitUntil { model.restored != nil })
        #expect(model.restored.map { CleanModel.text(of: $0) } == "Tell [Person KRT1] that Ada Moreau agreed.")
        #expect(model.restored?.others.map(\.letters) == ["KRT"])
        model.putBack("KRT")
        #expect(await waitUntil { model.restored != nil })
        #expect(model.restored.map { CleanModel.text(of: $0) } == "Tell Kai Mercer that Ada Moreau agreed.")
        model.paste("")
        model.answer = "Thank [Person \(letters)\(detail.n)] for me."
        #expect(await waitUntil { model.restored != nil })
        #expect(model.restored.map { CleanModel.text(of: $0) } == "Thank Ada Moreau for me.")
        await model.saved.refresh()
        #expect(model.saved.value?.count == 2)
        await model.delete(letters)
        #expect(model.saved.value?.map(\.letters) == ["KRT"])
        // Deleting what is gone already changes nothing and is no error.
        await model.delete(letters)
        #expect(model.saved.value?.map(\.letters) == ["KRT"])
        #expect(model.deleteProblem == nil)
    }
}
