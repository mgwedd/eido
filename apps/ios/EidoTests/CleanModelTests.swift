import Foundation
import Testing

@testable import Eido

/// Answers the clean routes for one made-up text and keeps what it was sent.
private final class CleanFakeMac: @unchecked Sendable {
    /// Every kind of detail once, with a password: 71 UTF-16 units.
    static let text = "Ada owes $5 on acct 4471 by Friday, call 555-0142. Ill now. Code is x9k"
    /// n, kind, type, value, from, to, and where on the dial it goes.
    static let details: [(Int, String, String, String, Int, Int, Int)] = [
        (1, "people", "Person", "Ada", 0, 3, 500), (2, "amounts", "Amount", "$5", 9, 11, 400),
        (3, "numbers", "Account", "4471", 20, 24, 100), (4, "when", "Date", "Friday", 28, 34, 600),
        (5, "contact", "Phone", "555-0142", 41, 49, 300), (6, "sensitive", "Private sentence", "Ill now.", 51, 59, 200),
        (0, "secret", "Detail", "", 68, 71, 0),
    ]

    private let lock = NSLock()
    private var sent: [(path: String, body: [String: Any])] = []
    private var statuses: [String: [Int]] = [:]
    private var codes: [String: String] = [:]
    private var gates: [String: AsyncGate] = [:]
    private var letterRuns = ["WXV", "KRT", "ZHC"]
    var namesBody = #"{"names":[{"type":"Person","value":"Ada"}],"complete":true}"#
    var detailsBody: String?
    var restoreBody = #"{"pieces":[],"found":[],"gone":[],"unused":[],"others":[],"pick":false}"#

    lazy var transport = FakeTransport { [self] request in
        let reply = answer(request)
        lock.withLock { gates.removeValue(forKey: request.url?.path ?? "") }?.wait()
        return reply
    }

    /// Answers `path` with these statuses first, then with 200. `code` is what the gate calls it.
    func fail(_ path: String, with failures: [Int], code: String = "internal") {
        lock.withLock {
            statuses[path] = failures
            codes[path] = code
        }
    }

    /// Holds back the next answer at `path`.
    func hold(_ path: String, until gate: AsyncGate) { lock.withLock { gates[path] = gate } }
    func isHolding(_ path: String) -> Bool { lock.withLock { gates[path] == nil } }

    func bodies(_ path: String) -> [[String: Any]] { lock.withLock { sent.filter { $0.path == path }.map(\.body) } }

    private static func json(_ items: [(Int, String, String, String, Int, Int, Int)]) -> String {
        "[" + items.map {
            #"{"n":\#($0.0),"kind":"\#($0.1)","type":"\#($0.2)","value":"\#($0.3)","spans":[{"from":\#($0.4),"to":\#($0.5)}],"at":\#($0.6)}"#
        }.joined(separator: ",") + "]"
    }

    private func answer(_ request: URLRequest) -> (status: Int, body: Data) {
        lock.withLock {
            let path = request.url?.path ?? ""
            let body = request.httpBody.flatMap { try? JSONSerialization.jsonObject(with: $0) as? [String: Any] } ?? [:]
            sent.append((path, body))
            if let status = statuses[path]?.first {
                statuses[path]?.removeFirst()
                if status != 200 {
                    return (status, Data(#"{"error":{"code":"\#(codes[path] ?? "")","message":"No."}}"#.utf8))
                }
            }
            switch path {
            case "/api/gate/clean/find":
                // New letters for a text that names none, as the gate gives them.
                let letters = body["letters"] as? String ?? letterRuns.removeFirst()
                let details = detailsBody ?? (body["text"] as? String == Self.text ? Self.json(Self.details) : "[]")
                return (200, Data(#"{"letters":"\#(letters)","details":\#(details)}"#.utf8))
            case "/api/core/clean/names": return (200, Data(namesBody.utf8))
            case "/api/gate/clean/restore": return (200, Data(restoreBody.utf8))
            case "/api/gate/clean/save", "/api/gate/clean/saved", "/api/gate/clean/delete":
                return (200, Data(#"{"shares":[]}"#.utf8))
            default: return (404, Data())
            }
        }
    }
}

@MainActor
private final class CleanFakePasteboard: Pasteboard {
    private(set) var puts: [(text: String, isPrivate: Bool)] = []
    func put(_ text: String, isPrivate: Bool) { puts.append((text, isPrivate)) }
}

@MainActor
struct CleanModelTests {
    private let mac = CleanFakeMac()
    private let pasteboard = CleanFakePasteboard()

    private func model(pause: Duration = .milliseconds(5)) throws -> CleanModel {
        let origin = try #require(ServerOrigin(parsing: "https://eido.example.invalid"))
        return CleanModel(
            client: CleanClient(api: APIClient(origin: origin, transport: mac.transport)), pasteboard: pasteboard,
            pause: pause, onRefused: { false }, changed: {})
    }

    private func checked(_ text: String = CleanFakeMac.text) async throws -> CleanModel {
        let model = try model()
        model.paste(text)
        #expect(await waitUntil { model.canCopy })
        return model
    }

    @Test("the clean text at every stop of the dial", arguments: [
        (0, "Ada owes $5 on acct 4471 by Friday, call 555-0142. Ill now. Code is [password removed]"),
        (1, "Ada owes $5 on acct [Account WXV3] by Friday, call 555-0142. Ill now. Code is [password removed]"),
        (2, "Ada owes $5 on acct [Account WXV3] by Friday, call 555-0142. [Private sentence WXV6] Code is [password removed]"),
        (3, "Ada owes $5 on acct [Account WXV3] by Friday, call [Phone WXV5]. [Private sentence WXV6] Code is [password removed]"),
        (4, "Ada owes [Amount WXV2] on acct [Account WXV3] by Friday, call [Phone WXV5]. [Private sentence WXV6] Code is [password removed]"),
        (5, "[Person WXV1] owes [Amount WXV2] on acct [Account WXV3] by Friday, call [Phone WXV5]. [Private sentence WXV6] Code is [password removed]"),
        (6, "[Person WXV1] owes [Amount WXV2] on acct [Account WXV3] by [Date WXV4], call [Phone WXV5]. [Private sentence WXV6] Code is [password removed]"),
    ])
    func everyStop(stop: Int, clean: String) async throws {
        let model = try await checked()
        // Through the other end first: sliding back must bring everything back.
        model.setStop(6 - stop)
        model.setStop(stop)
        await model.copy()
        #expect(pasteboard.puts.map(\.text) == [clean])
        #expect(pasteboard.puts.map(\.isPrivate) == [false])
    }

    @Test("letting go moves the dial to the nearest stop")
    func snaps() throws {
        let model = try model()
        model.dial = 249
        model.settle()
        #expect(model.dial == 200)
        model.dial = 351
        model.settle()
        #expect(model.dial == 400)
    }

    @Test("nothing can be copied until exactly the text on the screen is checked")
    func onlyWhatWasChecked() async throws {
        let model = try await checked()
        model.text += " and Kai"
        #expect(!model.canCopy)
        #expect(!model.isCurrent)
        await model.copy()
        #expect(pasteboard.puts.isEmpty)
        #expect(mac.bodies("/api/gate/clean/save").isEmpty)
        #expect(await waitUntil { model.canCopy })
        #expect(mac.bodies("/api/gate/clean/find").last?["text"] as? String == CleanFakeMac.text + " and Kai")
    }

    @Test("typing on within the pause checks only the last text")
    func debounce() async throws {
        let model = try model(pause: .milliseconds(80))
        model.text = "one"
        model.text = "one two"
        model.text = "one two three"
        #expect(await waitUntil { model.canCopy })
        #expect(Set(mac.bodies("/api/gate/clean/find").compactMap { $0["text"] as? String }) == ["one two three"])
    }

    @Test("the second find carries the names, the letters and the numbers, without the password")
    func secondFind() async throws {
        _ = try await checked()
        let finds = mac.bodies("/api/gate/clean/find")
        #expect(finds.count == 2)
        #expect(finds.first?["names"] == nil)
        #expect(finds.first?["letters"] == nil)
        let last = try #require(finds.last)
        #expect((last["names"] as? [[String: String]]) == [["type": "Person", "value": "Ada"]])
        #expect(last["letters"] as? String == "WXV")
        #expect((last["numbered"] as? [[String: Any]])?.compactMap { $0["n"] as? Int } == [1, 2, 3, 4, 5, 6])
    }

    @Test("a save holds what is hidden in the copied text and never a password")
    func saveBody() async throws {
        let model = try await checked()
        model.setStop(1)
        model.days = 30
        await model.copy()
        let save = try #require(mac.bodies("/api/gate/clean/save").first)
        #expect(save["letters"] as? String == "WXV")
        #expect(save["days"] as? Int == 30)
        let items = try #require(save["items"] as? [[String: Any]])
        #expect(items.count == 1)
        #expect(items.first?["n"] as? Int == 3)
        #expect(items.first?["value"] as? String == "4471")
        #expect(model.copied == .yes(days: 30))
    }

    @Test("with only a password hidden, or no wish to keep it, nothing is saved", arguments: [(0, Int?.some(7)), (6, nil)])
    func nothingToSave(stop: Int, days: Int?) async throws {
        let model = try await checked()
        model.setStop(stop)
        model.days = days
        await model.copy()
        #expect(mac.bodies("/api/gate/clean/save").isEmpty)
        #expect(pasteboard.puts.count == 1)
        let copied: CleanModel.Copied = days == nil ? .yes(days: nil) : .plain
        #expect(model.copied == copied)
    }

    @Test("nothing reaches the clipboard once the app is locked")
    func closed() async throws {
        let model = try await checked()
        model.close()
        await model.copy()
        #expect(pasteboard.puts.isEmpty)
    }

    @Test("a way back that was saved is deleted before the text is copied without one, and the letters are new")
    func deletesSaved() async throws {
        let model = try await checked()
        model.setStop(1)
        await model.copy()
        model.days = nil
        await model.copy()
        #expect(mac.bodies("/api/gate/clean/delete").compactMap { $0["letters"] as? String } == ["WXV"])
        #expect(pasteboard.puts.last?.text
            == "Ada owes $5 on acct [Account KRT3] by Friday, call 555-0142. Ill now. Code is [password removed]")
        #expect(model.copied == .yes(days: nil))
        // It is gone, so there is nothing more to delete.
        await model.copy()
        #expect(mac.bodies("/api/gate/clean/delete").count == 1)
        #expect(pasteboard.puts.count == 3)
    }

    @Test("when the saved way back can't be deleted, nothing is copied, and copying again tries once more")
    func deleteBeforeCopyFails() async throws {
        let model = try await checked()
        await model.copy()
        model.days = nil
        mac.fail("/api/gate/clean/delete", with: [500])
        await model.copy()
        #expect(pasteboard.puts.count == 1)
        #expect(model.copied == .failed("The way back your Mac keeps could not be deleted, so nothing was copied."))
        await model.copy()
        #expect(pasteboard.puts.count == 2)
        #expect(mac.bodies("/api/gate/clean/delete").count == 2)
    }

    @Test("a save with no answer may have been made and is deleted too, and one that was refused is another text's", arguments: [
        (500, "internal", ["WXV"]), (409, "clean_full", [String]()),
    ])
    func deletesUnclearSave(status: Int, code: String, deleted: [String]) async throws {
        let model = try await checked()
        mac.fail("/api/gate/clean/save", with: [status], code: code)
        await model.copy()
        model.days = nil
        await model.copy()
        #expect(mac.bodies("/api/gate/clean/delete").compactMap { $0["letters"] as? String } == deleted)
        #expect(pasteboard.puts.count == 1)
    }

    @Test("when the way back can't be saved, nothing is copied")
    func saveFails() async throws {
        let model = try await checked()
        mac.fail("/api/gate/clean/save", with: [500])
        await model.copy()
        #expect(pasteboard.puts.isEmpty)
        #expect(model.copied == .failed("The way back could not be saved, so nothing was copied."))
    }

    @Test("letters another text has are changed for new ones, and the taps stay")
    func lettersTaken() async throws {
        let model = try await checked()
        model.setStop(0)
        let ada = try #require(model.found?.details.first { $0.value == "Ada" })
        model.toggle(ada)
        mac.fail("/api/gate/clean/save", with: [409], code: "clean_letters_taken")
        await model.copy()
        #expect(mac.bodies("/api/gate/clean/save").compactMap { $0["letters"] as? String } == ["WXV", "KRT"])
        #expect(
            pasteboard.puts.map(\.text)
                == ["[Person KRT1] owes $5 on acct 4471 by Friday, call 555-0142. Ill now. Code is [password removed]"])
    }

    @Test("when the Mac holds no more saved texts, that is told and nothing is copied")
    func savedTextsFull() async throws {
        let model = try await checked()
        mac.fail("/api/gate/clean/save", with: [409], code: "clean_full")
        await model.copy()
        #expect(pasteboard.puts.isEmpty)
        #expect(mac.bodies("/api/gate/clean/save").count == 1)
        #expect(model.copied
            == .failed("Your Mac keeps no more saved texts, so nothing was copied. Delete one below first."))
    }

    @Test("what changed while the way back was being saved is not copied, and copying again takes it as it is now", arguments: [
        "the dial", "a tap", "the days",
    ])
    func movedWhileSaving(_ change: String) async throws {
        let model = try await checked()
        model.setStop(5)
        let gate = AsyncGate()
        mac.hold("/api/gate/clean/save", until: gate)
        let copying = Task { await model.copy() }
        #expect(await waitUntil { mac.isHolding("/api/gate/clean/save") })
        switch change {
        case "the dial": model.setStop(6)
        case "a tap": model.toggle(try #require(model.found?.details.first { $0.value == "Friday" }))
        default: model.days = 30
        }
        gate.open()
        await copying.value
        #expect(pasteboard.puts.isEmpty)
        #expect(model.copied == .failed("The text or a setting changed meanwhile, so nothing was copied."))
        await model.copy()
        #expect(pasteboard.puts.map { $0.text.contains("Friday") } == [change == "the days"])
        #expect(model.copied == .yes(days: change == "the days" ? 30 : 7))
    }

    @Test("names that could not all be read are said to be missing, and the text can still be copied")
    func namesMissed() async throws {
        mac.namesBody = #"{"names":[],"complete":false}"#
        #expect(try await checked().names == .someMissed)
        mac.fail("/api/core/clean/names", with: [500])
        #expect(try await checked().names == .someMissed)
    }

    @Test("a failed check keeps the text, copies nothing, and can be tried again")
    func checkFails() async throws {
        mac.fail("/api/gate/clean/find", with: [500])
        let model = try model()
        model.paste(CleanFakeMac.text)
        #expect(await waitUntil { model.problem == .failed })
        #expect(model.text == CleanFakeMac.text)
        #expect(!model.canCopy)
        #expect(!model.isChecking)
        model.checkAgain()
        #expect(await waitUntil { model.canCopy })
    }

    @Test("an answer whose places do not fit the text counts as a failed check")
    func wrongPlaces() async throws {
        mac.detailsBody = #"[{"n":1,"kind":"people","type":"Person","value":"Ada","spans":[{"from":0,"to":900}],"at":500}]"#
        let model = try model()
        model.paste("Ada")
        #expect(await waitUntil { model.problem == .failed })
        #expect(!model.canCopy)
    }

    @Test("a tap holds against the dial, a second one gives it back, and a password can't be shown")
    func taps() async throws {
        let model = try await checked()
        let ada = try #require(model.found?.details.first { $0.value == "Ada" })
        let password = try #require(model.found?.details.first { $0.isSecret })
        model.setStop(0)
        model.toggle(ada)
        #expect(model.isHidden(ada))
        #expect(model.hasTaps)
        model.toggle(ada)
        #expect(!model.isHidden(ada))
        #expect(!model.hasTaps)
        model.toggle(password)
        #expect(model.isHidden(password))
    }

    @Test("a tapped word is hidden by the Mac, and the one after it joins it")
    func ownWords() async throws {
        let model = try await checked()
        // "owes" is units 4 to 8.
        model.tapped(try #require(URL(string: "cleantap:word/4/8")))
        #expect(!model.canCopy)
        mac.detailsBody = #"[{"n":7,"kind":"own","type":"Detail","value":"owes","spans":[{"from":4,"to":8}],"at":0}]"#
        #expect(await waitUntil { model.canCopy })
        #expect(mac.bodies("/api/gate/clean/find").last?["words"] as? [String] == ["owes"])
        #expect(mac.bodies("/api/core/clean/names").count == 1)
        model.tapped(try #require(URL(string: "cleantap:word/9/11")))
        #expect(await waitUntil { model.canCopy })
        #expect(mac.bodies("/api/gate/clean/find").last?["words"] as? [String] == ["owes $5"])
    }

    @Test("words that are not in the text are not hidden")
    func missingWord() async throws {
        let model = try await checked()
        #expect(!model.hide("Harbor"))
        #expect(model.wordProblem == "That isn't in your text.")
        #expect(!model.hide("  "))
        #expect(model.words.isEmpty)
    }

    @Test("a word the Mac did not hide is told to the owner and not kept as hidden")
    func wordNotHidden() async throws {
        let model = try await checked()
        // "all" stands only inside "call".
        #expect(model.hide("all"))
        #expect(await waitUntil { model.canCopy })
        #expect(mac.bodies("/api/gate/clean/find").last?["words"] as? [String] == ["all"])
        #expect(model.wordProblem == "Not hidden: “all”. Your Mac did not find it as a word of its own.")
        #expect(model.words.isEmpty)
    }

    @Test("a word that is hidden already, as part of something else, is no problem")
    func wordHiddenAlready() async throws {
        let model = try await checked()
        #expect(model.hide("x9k"))
        #expect(await waitUntil { model.canCopy })
        #expect(model.wordProblem == nil)
    }

    @Test("past the last word there is room for, the owner is told that it is not hidden")
    func tooManyWords() async throws {
        let text = (1...101).map { "word\($0)x" }.joined(separator: " ")
        let model = try await checked(text)
        for number in 1...100 { #expect(model.hide("word\(number)x")) }
        #expect(!model.hide("word101x"))
        #expect(model.wordProblem == "“word101x” was not hidden. You can add 100 words at most.")
        #expect(model.words.count == 100)
    }

    @Test("another text starts with nothing of the last one")
    func anotherText() async throws {
        let model = try await checked()
        model.toggle(try #require(model.found?.details.first { $0.value == "Ada" }))
        model.paste("Fresh words")
        #expect(!model.hasTaps)
        #expect(model.found == nil)
        #expect(await waitUntil { model.canCopy })
        let first = try #require(mac.bodies("/api/gate/clean/find").first { $0["text"] as? String == "Fresh words" })
        #expect(first["letters"] == nil)
        #expect(first["numbered"] == nil)
        #expect(first["names"] == nil)
    }

    // MARK: The answer

    private static let nearMiss = #"""
    {"pieces":[{"kind":"text","raw":"Hi ","text":"Hi "},{"kind":"back","raw":"[Person WXV1]","text":"Ada"},
    {"kind":"ask","raw":"[Date WXV2]","text":"$5","standIn":"[Amount WXV2]"},
    {"kind":"left","raw":"[Person WXV9]","text":"[Person WXV9]","why":"unknown"}],
    "found":[{"letters":"WXV","back":1,"preview":["Ada"]}],"gone":[],"unused":["4471"],"others":[],"pick":false}
    """#

    @Test("the open text goes along, so its answer comes back unsaved, and without the password")
    func restoreRequest() async throws {
        let model = try await checked()
        model.setStop(5)
        model.answer = "Hi [Person WXV1]"
        #expect(await waitUntil { model.restored != nil })
        let request = try #require(mac.bodies("/api/gate/clean/restore").last)
        #expect(request["text"] as? String == "Hi [Person WXV1]")
        let open = try #require(request["open"] as? [String: Any])
        #expect(open["letters"] as? String == "WXV")
        #expect((open["items"] as? [[String: Any]])?.compactMap { $0["n"] as? Int } == [1, 2, 3, 4, 5, 6])
        #expect((open["shared"] as? String)?.hasPrefix("[Person WXV1] owes [Amount WXV2]") == true)
        #expect((open["shared"] as? String)?.contains("x9k") == false)
    }

    @Test("a near miss stays as it came until the owner says yes, then its stand-in goes in its place")
    func acceptsNearMiss() async throws {
        mac.restoreBody = Self.nearMiss
        let model = try model()
        model.answer = "Hi [Person WXV1][Date WXV2][Person WXV9]"
        #expect(await waitUntil { model.restored != nil })
        let restored = try #require(model.restored)
        #expect(CleanModel.text(of: restored) == "Hi Ada[Date WXV2][Person WXV9]")
        model.accept(2)
        #expect(model.answer == "Hi [Person WXV1][Amount WXV2][Person WXV9]")
        #expect(await waitUntil { model.restored != nil })
        #expect(mac.bodies("/api/gate/clean/restore").last?["text"] as? String == "Hi [Person WXV1][Amount WXV2][Person WXV9]")
    }

    @Test("an answer with real details in it goes to this iPhone's clipboard only")
    func copiesTheAnswer() async throws {
        mac.restoreBody = Self.nearMiss
        let model = try model()
        model.answer = "Hi [Person WXV1][Date WXV2][Person WXV9]"
        #expect(await waitUntil { model.restored != nil })
        model.copyAnswer()
        #expect(pasteboard.puts.map(\.isPrivate) == [true])
        #expect(pasteboard.puts.first?.text == "Hi Ada[Date WXV2][Person WXV9]")
    }

    @Test("the text the owner picks goes along with the answer")
    func picks() async throws {
        let model = try model()
        model.answer = "Hi [Person 1]"
        #expect(await waitUntil { model.restored != nil })
        #expect(mac.bodies("/api/gate/clean/restore").last?["picked"] == nil)
        model.pick("KRT")
        #expect(await waitUntil { model.restored != nil })
        #expect(mac.bodies("/api/gate/clean/restore").last?["picked"] as? String == "KRT")
    }

    @Test("another saved text's details come back only once the owner lets them in, for this answer alone")
    func putsBackAnother() async throws {
        mac.restoreBody = #"""
        {"pieces":[{"kind":"left","raw":"[Person KRT1]","text":"[Person KRT1]","why":"other"}],"found":[],"gone":[],
        "unused":[],"pick":false,"others":[{"letters":"KRT","savedAt":"2026-12-21T15:00:00.000Z",
        "expiresAt":"2026-12-28T15:00:00.000Z","count":3,"preview":["Kai Mercer"]}]}
        """#
        let model = try model()
        model.answer = "Hi [Person KRT1]"
        #expect(await waitUntil { model.restored != nil })
        #expect(mac.bodies("/api/gate/clean/restore").last?["also"] == nil)
        let restored = try #require(model.restored)
        #expect(restored.others.map(\.letters) == ["KRT"])
        model.putBack("KRT")
        #expect(await waitUntil { model.restored != nil })
        #expect(mac.bodies("/api/gate/clean/restore").last?["also"] as? [String] == ["KRT"])
        model.answer = "Bye [Person KRT1]"
        #expect(await waitUntil { model.restored != nil })
        #expect(mac.bodies("/api/gate/clean/restore").last?["also"] == nil)
    }

    @Test("a button names the other text by what is in it, and one the Mac can't read now has a name too")
    func otherTextNames() throws {
        let now = try #require(ISODate.parse("2026-12-24T12:00:00Z"))
        let other = CleanShare(
            letters: "KRT", savedAt: "2026-12-21T15:00:00.000Z", expiresAt: "2026-12-28T15:00:00.000Z", count: 3,
            preview: ["Kai Mercer"])
        #expect(CleanAnswerText.putBack(other, now: now, locale: Locale(identifier: "en_US"), timeZone: .gmt)
            == "Put back Kai Mercer and more too, shared Dec 21")
        // While the Mac's keychain is locked it sends no count and no preview.
        #expect(CleanText.name([], count: 0) == "A saved text")
    }

    @Test("an answer the Mac could not restore stays on the screen")
    func restoreFails() async throws {
        mac.fail("/api/gate/clean/restore", with: [500])
        let model = try model()
        model.answer = "Hi [Person WXV1]"
        #expect(await waitUntil { model.restoreProblem == .failed })
        #expect(model.answer == "Hi [Person WXV1]")
        #expect(model.restored == nil)
    }

    @Test("deleting the way back of the text on the screen gives it new letters")
    func deleteOwn() async throws {
        let model = try await checked()
        await model.delete("WXV")
        #expect(await waitUntil { model.canCopy })
        #expect(model.found?.letters == "KRT")
    }

    @Test("what an answer's notes say: what came back and what is gone; what was left stands apart, each once")
    func notes() throws {
        let restored = try JSONDecoder().decode(CleanRestored.self, from: Data(#"""
        {"pieces":[{"kind":"left","raw":"[Person ZHC9]","text":"[Person ZHC9]","why":"unknown"},
        {"kind":"left","raw":"[Person ZHC9]","text":"[Person ZHC9]","why":"unknown"},
        {"kind":"left","raw":"[Date MPD2]","text":"[Date MPD2]","why":"gone"},
        {"kind":"left","raw":"[Person WXV1]","text":"[Person WXV1]","why":"other"},
        {"kind":"left","raw":"$71","text":"$71","why":"figure"}],
        "found":[{"letters":"KRT","back":2,"savedAt":"2026-12-21T15:00:00.000Z","preview":["Kai Mercer","$60"]}],
        "gone":[{"letters":"MPD","savedAt":"2026-12-01T15:00:00.000Z","deletedAt":"2026-12-08T15:00:00.000Z"}],
        "unused":["Sunday"],"others":[],"pick":false}
        """#.utf8))
        let now = try #require(ISODate.parse("2026-12-24T12:00:00Z"))
        let notes = CleanAnswerText.notes(on: restored, now: now, locale: Locale(identifier: "en_US"), timeZone: .gmt)
        #expect(notes == [
            .init(state: .done, text: "Kai Mercer, $60, shared Dec 21. 2 put back."),
            .init(state: .stopped, text: "The text you shared Dec 1 was deleted Dec 8, so its details can't come back."),
            .init(state: .done, text: "Not mentioned: Sunday."),
        ])
        #expect(CleanAnswerText.left(in: restored) == [
            .init(state: .stopped, text: "“[Person ZHC9]” is not one of yours. The other AI may have made it up."),
            .init(state: .waiting, text: "“[Person WXV1]” belongs to another text you saved."),
            .init(state: .waiting, text: "“$71” was not in what you shared, so check it."),
        ])
    }

    @Test("a password in an answer from the Mac is never kept, whatever it holds")
    func decodesPassword() throws {
        let detail = try JSONDecoder().decode(CleanDetail.self, from: Data(#"""
        {"n":0,"kind":"some_new_kind","type":"Detail","value":"hunter2","spans":[{"from":0,"to":7}],"at":300}
        """#.utf8))
        #expect(detail.isSecret)
        #expect(detail.value.isEmpty)
        #expect(CleanItem(detail) == nil)
    }
}
