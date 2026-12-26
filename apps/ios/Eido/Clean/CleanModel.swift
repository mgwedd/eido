import Foundation
import Observation

/// "Clean a text": hides private details before the owner shares a text with an outside AI, and
/// puts them back into its answer.
///
/// The Mac finds, numbers and restores. This holds what the owner typed and what the Mac answered,
/// in memory only and for one session, and joins strings. Nothing can be copied from a text the Mac
/// has not checked exactly as it stands on the screen.
@MainActor
@Observable
final class CleanModel {
    static let maximumLength = 40_000
    static let mostItems = 9999
    /// The longest clean text that goes along with an answer.
    static let mostShared = 400_000
    static let mostWords = 100
    static let dialEnd: Double = 600

    /// What is known about the names in the text.
    enum Names: Equatable { case looking, all, someMissed }

    enum Copied: Equatable {
        /// On the clipboard, and the way back is saved for so many days. Nil: not saved.
        case yes(days: Int?)
        /// On the clipboard, and nothing in it stands for anything a way back could bring.
        case plain
        case failed(String)
    }

    // MARK: What the owner set

    var text = "" {
        didSet { if text != oldValue { textChanged() } }
    }
    /// 0 to 600: how much is hidden. It moves freely and snaps to a hundred when it is let go.
    var dial: Double = 500 {
        didSet { if dial != oldValue { copied = nil } }
    }
    /// How long the way back is kept, 1, 7 or 30 days. Nil: not saved.
    var days: Int? = 7 {
        didSet { if days != oldValue { copied = nil } }
    }
    /// The text field is open, not the text with its stand-ins.
    var isEditing = true
    /// What the other AI wrote.
    var answer = "" {
        didSet { if answer != oldValue { answerChanged() } }
    }

    // MARK: What the Mac said

    private(set) var found: CleanFound?
    /// The text `found` is about.
    private(set) var source = CleanSource("")
    private(set) var chunks: [Range<Int>] = []
    private(set) var names: Names = .looking
    private(set) var problem: LoadProblem?
    /// The text whose check is complete. Only that one can be copied.
    private(set) var checkedText: String?
    private(set) var isChecking = false
    private(set) var isCopying = false
    private(set) var copied: Copied?
    /// Why the last word the owner wanted hidden is not. It goes when the next one is typed.
    var wordProblem: String?

    private(set) var restored: CleanRestored?
    private(set) var isRestoring = false
    private(set) var restoreProblem: LoadProblem?
    private(set) var isAnswerCopied = false

    let saved: Loader<[CleanShare]>
    /// What went wrong with the last delete.
    private(set) var deleteProblem: String?

    // MARK: Kept for this text

    /// The owner's taps: hidden or shown whatever the dial says, by `CleanDetail.key`.
    private var taps: [String: Bool] = [:]
    /// Words the owner added.
    private(set) var words: [String] = []
    /// Words whose check has not come back, so whether they are hidden is not known yet.
    private var unchecked: [String] = []
    private var letters: String?
    /// The letters this text was saved under, or may have been. The Mac may keep a way back for each.
    private var mayBeSaved: Set<String> = []
    /// Every number given out under `letters`, also for details that have left the text since, so
    /// that no number ever stands for two things.
    private var numbered: [Int: CleanItem] = [:]
    /// The names in `lookedUp`, kept as a hint while an edited text is read again.
    private var known: [CleanName] = []
    private var lookedUp: String?
    /// The clean text the owner last copied.
    private var shared: String?
    private var picked: String?
    /// Other saved texts whose details may come back in this answer too.
    private var also: [String] = []
    private var isClosed = false
    private var checking: Task<Void, Never>?
    private var restoring: Task<Void, Never>?
    /// Bumped by every check and whenever the text goes, so a late answer never speaks for a newer
    /// text or an older list of words.
    private var round = 0

    private let client: CleanClient
    private let pasteboard: any Pasteboard
    private let pause: Duration
    private let onRefused: @MainActor () async -> Bool
    private let changed: @MainActor () -> Void

    init(
        client: CleanClient, pasteboard: any Pasteboard, pause: Duration = .milliseconds(600),
        onRefused: @escaping @MainActor () async -> Bool, changed: @escaping @MainActor () -> Void
    ) {
        self.client = client
        self.pasteboard = pasteboard
        self.pause = pause
        self.onRefused = onRefused
        self.changed = changed
        saved = Loader(onRefused: onRefused, fetch: { try await client.saved() })
    }

    // MARK: What shows

    var isBlank: Bool { text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty }
    /// The Mac counts Unicode scalars.
    var isTooLong: Bool { text.unicodeScalars.count > Self.maximumLength }
    /// `found` is about the text on the screen.
    var isCurrent: Bool { found != nil && source.text == text }
    var canCopy: Bool { checkedText == text && found != nil && !isCopying && !isBlank }
    var hasTaps: Bool { !taps.isEmpty || !words.isEmpty }

    func isHidden(_ detail: CleanDetail) -> Bool {
        if detail.isSecret { return true }
        return taps[detail.key] ?? (dial >= Double(detail.at))
    }

    var pieces: [CleanPiece] {
        CleanText.pieces(length: source.count, details: found?.details ?? [], isHidden: { isHidden($0) })
    }

    // MARK: Finding

    private func textChanged() {
        copied = nil
        checkedText = nil
        guard !isBlank, !isTooLong else {
            checking?.cancel()
            round += 1
            isChecking = false
            problem = nil
            if isBlank { forget() }
            return
        }
        check(after: pause)
    }

    /// Puts another text in place of this one, with letters and choices of its own.
    func replace(with fresh: String) {
        forget()
        // The same words again would change nothing, so the check is started by hand.
        if text != fresh {
            text = fresh
        } else if !isBlank, !isTooLong {
            check()
        }
    }

    /// A pasted text is cleaned at once, unless it is too long to be.
    func paste(_ fresh: String) {
        replace(with: fresh)
        isEditing = isTooLong
    }

    /// Leaves nothing of this text. The way back stays saved for as long as the owner chose.
    private func forget() {
        found = nil
        source = CleanSource("")
        chunks = []
        names = .looking
        taps = [:]
        words = []
        unchecked = []
        wordProblem = nil
        letters = nil
        mayBeSaved = []
        numbered = [:]
        known = []
        lookedUp = nil
        shared = nil
    }

    /// Looks for names again too, after they could not be read or not for all of the text.
    func checkAgain() {
        lookedUp = nil
        check()
    }

    private func check(after pause: Duration = .zero) {
        checking?.cancel()
        round += 1
        checkedText = nil
        copied = nil
        problem = nil
        isChecking = true
        let text = text
        checking = Task {
            if pause > .zero { try? await Task.sleep(for: pause) }
            guard !Task.isCancelled else { return }
            do {
                try await run(text)
                checkedText = text
                judgeWords()
            } catch {
                guard !Task.isCancelled else { return }
                await failed(error) { self.problem = $0 }
            }
            guard !Task.isCancelled else { return }
            isChecking = false
        }
    }

    /// The fast patterns first, so the text shows at once, then again with the names the model saw.
    private func run(_ text: String) async throws {
        if lookedUp != text {
            names = .looking
            try await find(text)
            try await lookUp(text)
        }
        try await find(text)
    }

    private func find(_ text: String) async throws {
        if numbered.count > Self.mostItems { forgetNumbers() }
        let asked = round
        let found = try await client.find(CleanFindRequest(
            text: text, names: known.isEmpty ? nil : known, words: words.isEmpty ? nil : words, letters: letters,
            numbered: numbered.isEmpty ? nil : numbered.values.sorted { $0.n < $1.n }))
        guard asked == round, !Task.isCancelled else { throw CancellationError() }
        let source = CleanSource(text)
        guard source.fits(found.details) else { throw APIError.invalidResponse }
        if found.letters != letters { forgetNumbers() }
        letters = found.letters
        for item in found.details.compactMap(CleanItem.init) { numbered[item.n] = item }
        self.source = source
        self.found = found
        chunks = CleanText.chunks(of: source, details: found.details)
    }

    /// Asks the Mac for the names in the text. When it can't say, that is told and the patterns
    /// stand; only an ended session stops the check.
    private func lookUp(_ text: String) async throws {
        do {
            let answer = try await client.names(in: text)
            try Task.checkCancellation()
            known = answer.names
            names = answer.complete ? .all : .someMissed
        } catch {
            if Task.isCancelled || error is CancellationError || LoadProblem(error) == .refused { throw error }
            known = []
            names = .someMissed
        }
        lookedUp = text
    }

    private func forgetNumbers() {
        letters = nil
        numbered = [:]
    }

    private func failed(_ error: any Error, _ say: (LoadProblem) -> Void) async {
        let found = LoadProblem(error)
        say(found)
        if found == .refused { _ = await onRefused() }
    }

    // MARK: The dial and the taps

    /// The dial was let go: it moves to the nearest stop.
    func settle() { dial = (dial / 100).rounded() * 100 }

    func setStop(_ stop: Int) { dial = Double(min(max(stop, 0), 6)) * 100 }

    /// Hides a detail that shows, or shows one that is hidden, everywhere. Passwords stay hidden.
    func toggle(_ detail: CleanDetail) {
        guard !detail.isSecret else { return }
        let hides = !isHidden(detail)
        // A tap that agrees with the dial is no choice of its own.
        taps[detail.key] = hides == (dial >= Double(detail.at)) ? nil : hides
        copied = nil
    }

    func tapped(_ address: URL) {
        switch CleanText.tap(address) {
        case .detail(let n):
            if let detail = found?.details.first(where: { !$0.isSecret && $0.n == n }) { toggle(detail) }
        case .word(let from, let to):
            if isCurrent { hideWord(from: from, to: to) }
        case nil:
            break
        }
    }

    /// Hides a word everywhere. One right after the word hidden before joins it, so that tapping
    /// both parts of a name makes one detail of them.
    private func hideWord(from: Int, to: Int) {
        for detail in found?.details ?? [] where detail.kind == .own {
            guard let before = detail.spans.first(where: { $0.to + 1 == from && source.slice($0.to, from) == " " })
            else { continue }
            let first = source.slice(before.from, before.to)
            words.removeAll { $0.caseInsensitiveCompare(first) == .orderedSame }
            add(source.slice(before.from, to))
            return
        }
        add(source.slice(from, to))
    }

    /// Hides words the owner typed. False when they can't be, and `wordProblem` says why.
    func hide(_ typed: String) -> Bool {
        let word = typed.trimmingCharacters(in: .whitespacesAndNewlines)
        guard isCurrent, !word.isEmpty else { return false }
        guard word.unicodeScalars.count <= 200 else {
            wordProblem = "That is too long, so it was not hidden. Hide it in parts."
            return false
        }
        guard !source.places(of: word).isEmpty else {
            wordProblem = "That isn't in your text."
            return false
        }
        return add(word)
    }

    /// False when there are too many words already.
    @discardableResult
    private func add(_ word: String) -> Bool {
        wordProblem = nil
        // Added before and shown again since: hiding it needs no new check.
        let same = found?.details.first { $0.kind == .own && $0.value.caseInsensitiveCompare(word) == .orderedSame }
        if let same, !isHidden(same) { toggle(same) }
        guard !words.contains(where: { $0.caseInsensitiveCompare(word) == .orderedSame }) else { return true }
        guard words.count < Self.mostWords else {
            wordProblem = "“\(word)” was not hidden. You can add \(Self.mostWords) words at most."
            return false
        }
        words.append(word)
        unchecked.append(word)
        check()
        return true
    }

    /// The text was checked with the words the owner added. One that the Mac did not hide is taken
    /// back, and the owner is told, because it still stands in the text.
    private func judgeWords() {
        let open = unchecked.filter { !isCovered($0) }
        unchecked = []
        guard !open.isEmpty else { return }
        words.removeAll { open.contains($0) }
        let names = open.map { "“\($0)”" }.joined(separator: ", ")
        wordProblem = "Not hidden: \(names). Your Mac did not find it as a word of its own."
    }

    /// The Mac hides whole words, so a part of one, such as "Al" in "Also", may stay in the open.
    private func isCovered(_ word: String) -> Bool {
        let places = source.places(of: word)
        func isTouched(_ from: Int, _ to: Int) -> Bool { places.contains { $0.from < to && $0.to > from } }
        let own = (found?.details ?? []).filter { $0.kind == .own }
        if own.contains(where: { $0.spans.contains { isTouched($0.from, $0.to) } }) { return true }
        return !pieces.contains { $0.hidden == nil && isTouched($0.from, $0.to) }
    }

    func undoTaps() {
        taps = [:]
        copied = nil
        guard !words.isEmpty else { return }
        words = []
        unchecked = []
        wordProblem = nil
        check()
    }

    // MARK: Copying

    /// Saves the way back for exactly what is hidden, then copies the clean text. When that
    /// save fails nothing is copied, because the owner counts on the way back. An owner who wants none
    /// kept counts on that too, so one saved before is deleted first. Nothing is copied
    /// either when the text, the dial, a tap or the days changed meanwhile: what is on the clipboard,
    /// what is saved and what is on the screen are always the same.
    func copy() async {
        guard canCopy else { return }
        isCopying = true
        copied = nil
        defer { isCopying = false }
        let text = text
        let days = days
        do {
            if days == nil {
                guard await deleteSaved() else {
                    copied = .failed(Self.stillSaved)
                    return
                }
            }
            // Letters whose way back was deleted lead nowhere, so the text gets new ones.
            if letters == nil { try await find(text) }
            guard checkedText == text else {
                copied = .failed(Self.moved)
                return
            }
            var clean = joined()
            let keeps = days != nil && !clean.items.isEmpty
            if let days, keeps {
                do {
                    try await save(clean, days: days)
                } catch APIError.http(409, "clean_letters_taken") {
                    // Another text has these letters. New ones, then once more.
                    forgetNumbers()
                    try await find(text)
                    guard checkedText == text else {
                        copied = .failed(Self.moved)
                        return
                    }
                    clean = joined()
                    try await save(clean, days: days)
                }
            }
            guard !isClosed, checkedText == text, joined() == clean, self.days == days else {
                copied = .failed(Self.moved)
                return
            }
            pasteboard.put(clean.text, isPrivate: false)
            shared = clean.text
            copied = days != nil && !keeps ? .plain : .yes(days: days)
        } catch where checkedText != text {
            copied = .failed(Self.moved)
        } catch APIError.http(409, "clean_full") {
            copied = .failed("Your Mac keeps no more saved texts, so nothing was copied. Delete one below first.")
        } catch {
            await failed(error) { _ in
                copied = .failed(days == nil
                    ? "Your Mac could not check this text again, so nothing was copied."
                    : "The way back could not be saved, so nothing was copied.")
            }
        }
    }

    /// The app was locked: a copy that is still under way puts nothing on the clipboard.
    func close() { isClosed = true }

    /// Deletes every way back this text may have on the Mac. False when that can't be known to have
    /// worked.
    private func deleteSaved() async -> Bool {
        for old in mayBeSaved.sorted() {
            do {
                saved.set(try await client.delete(old))
            } catch {
                await failed(error) { _ in }
                return false
            }
            mayBeSaved.remove(old)
            if old == letters { forgetNumbers() }
            changed()
        }
        return true
    }

    static let stillSaved = "The way back your Mac keeps could not be deleted, so nothing was copied."
    static let moved = "The text or a setting changed meanwhile, so nothing was copied."

    private struct Clean: Equatable {
        let text: String
        let letters: String
        /// What the stand-ins in the text stand for. A password is never among them.
        let items: [CleanItem]
    }

    private func joined() -> Clean {
        let pieces = pieces
        let letters = found?.letters ?? ""
        return Clean(
            text: CleanText.joined(pieces, of: source, letters: letters), letters: letters,
            items: CleanText.standIns(in: pieces).compactMap(CleanItem.init))
    }

    private func save(_ clean: Clean, days: Int) async throws {
        let shares: [CleanShare]
        do {
            shares = try await client.save(CleanSaveRequest(letters: clean.letters, days: days, items: clean.items))
        } catch {
            // A refusal saved nothing, and the letters may be another text's. Any other end may have.
            if APIError.isUnclear(error) { noteSaved(clean.letters) }
            throw error
        }
        noteSaved(clean.letters)
        saved.set(shares)
        changed()
    }

    /// Not for a text that left the screen meanwhile: what was saved of that one stays.
    private func noteSaved(_ letters: String) {
        if letters == self.letters { mayBeSaved.insert(letters) }
    }

    // MARK: The answer

    private func answerChanged() {
        restoring?.cancel()
        restored = nil
        restoreProblem = nil
        isAnswerCopied = false
        isRestoring = false
        picked = nil
        also = []
        guard !answer.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty, !isAnswerTooLong else { return }
        restore(after: pause)
    }

    var isAnswerTooLong: Bool { answer.unicodeScalars.count > Self.maximumLength }

    func restoreAgain() { restore() }

    /// The owner says which saved text the answer belongs to.
    func pick(_ letters: String) {
        picked = letters
        restore()
    }

    /// The owner lets the details of another saved text come back in this answer too.
    func putBack(_ letters: String) {
        also.append(letters)
        restore()
    }

    /// A near miss is the detail it seemed to mean: its stand-in goes into the answer, which is then
    /// restored again.
    func accept(_ index: Int) {
        guard let pieces = restored?.pieces, pieces.indices.contains(index),
              pieces[index].kind == .ask, let standIn = pieces[index].standIn
        else { return }
        let choice = picked
        let others = also
        answer = pieces.indices.map { $0 == index ? standIn : pieces[$0].raw }.joined()
        picked = choice
        also = others
        restore()
    }

    private func restore(after pause: Duration = .zero) {
        restoring?.cancel()
        restored = nil
        restoreProblem = nil
        isAnswerCopied = false
        isRestoring = true
        let answer = answer
        restoring = Task {
            if pause > .zero { try? await Task.sleep(for: pause) }
            guard !Task.isCancelled else { return }
            do {
                let result = try await client.restore(CleanRestoreRequest(
                    text: answer, picked: picked, also: also.isEmpty ? nil : also, open: openText))
                guard !Task.isCancelled else { return }
                restored = result
            } catch {
                guard !Task.isCancelled else { return }
                await failed(error) { self.restoreProblem = $0 }
            }
            guard !Task.isCancelled else { return }
            isRestoring = false
        }
    }

    /// The text on the screen, so an answer to it comes back even when it was not saved.
    private var openText: CleanRestoreRequest.Open? {
        guard let letters, !numbered.isEmpty else { return nil }
        let clean = shared ?? joined().text
        return CleanRestoreRequest.Open(
            letters: letters, items: Array(numbered.values.sorted { $0.n < $1.n }.prefix(Self.mostItems)),
            shared: String(String.UnicodeScalarView(clean.unicodeScalars.prefix(Self.mostShared))))
    }

    /// The answer with the details in it. A near miss nobody confirmed stays as it was pasted.
    static func text(of restored: CleanRestored) -> String {
        restored.pieces.map { $0.kind == .ask ? $0.raw : $0.text }.joined()
    }

    func copyAnswer() {
        guard let restored else { return }
        pasteboard.put(Self.text(of: restored), isPrivate: true)
        isAnswerCopied = true
    }

    // MARK: What is saved

    func delete(_ letters: String) async {
        deleteProblem = nil
        do {
            saved.set(try await client.delete(letters))
        } catch is CancellationError {
            return
        } catch {
            await failed(error) { found in
                deleteProblem = found == .offline
                    ? "No answer from your Mac, so it is not known whether it was deleted."
                    : "This could not be deleted."
            }
            return
        }
        mayBeSaved.remove(letters)
        // These letters lead nowhere now, so the text on the screen gets new ones.
        if letters == self.letters {
            forgetNumbers()
            shared = nil
            if !isBlank, !isTooLong { check() }
        }
        changed()
    }
}
