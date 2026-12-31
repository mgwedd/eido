import Foundation

/// Whether every word in the message box was typed there (`CoreApiAskRequest.typed`). Core saves a
/// memory only from words that were. iOS does not say how text arrived, so anything that puts more
/// than one character in at once counts as not typed: a paste, dictation, a drop, a suggestion or a
/// correction from the keyboard, and text the app itself put there. It stays so until the box is
/// empty again.
struct TypedWords: Equatable, Sendable {
    private(set) var isTyped = true

    mutating func changed(from old: String, to new: String) {
        if new.isEmpty {
            isTyped = true
            return
        }
        if !Self.isKeystroke(from: old, to: new) { isTyped = false }
    }

    /// The app put this in the box.
    mutating func putByApp() { isTyped = false }

    /// One character typed over anything, or a deletion, or the full stop a double space makes.
    static func isKeystroke(from old: String, to new: String) -> Bool {
        let before = Array(old)
        let after = Array(new)
        var head = 0
        while head < before.count, head < after.count, before[head] == after[head] { head += 1 }
        var tail = 0
        while tail < before.count - head, tail < after.count - head,
              before[before.count - 1 - tail] == after[after.count - 1 - tail] { tail += 1 }
        let inserted = after[head..<(after.count - tail)]
        if inserted.count <= 1 { return true }
        return String(inserted) == ". " && String(before[head..<(before.count - tail)]) == " "
    }
}
