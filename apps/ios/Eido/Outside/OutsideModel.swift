import Foundation
import Observation

/// Which AIs outside eido there are, and what the owner said about each. A question goes with the ones
/// they agreed to, and core asks no other. So one that turned up a moment ago, or that could not be
/// read, gets nothing before the owner was asked.
@MainActor
@Observable
final class OutsideModel {
    let loader: Loader<OutsideReaders>
    /// True for a yes, false for a no, by party. Kept on this iPhone.
    private(set) var said: [String: Bool]

    private let keep: @MainActor ([String: Bool]) -> Void
    /// Sends the question that waits for the owner's word.
    private var held: (@MainActor () -> Void)?

    init(loader: Loader<OutsideReaders>, said: [String: Bool], keep: @escaping @MainActor ([String: Bool]) -> Void) {
        self.loader = loader
        self.said = said
        self.keep = keep
    }

    /// The ones that core may ask about the next question.
    var agreed: [String] { said.filter(\.value).keys.sorted() }

    /// The one the owner is being asked about, while a question waits for it.
    var asking: OutsideReader? { held == nil ? nil : undecided }

    private var undecided: OutsideReader? {
        loader.value?.readers.first { $0.asked && said[$0.party] == nil }
    }

    /// Holds a question back when it could reach an AI the owner has said nothing about. False: it can go.
    func holds(_ send: @escaping @MainActor () -> Void) -> Bool {
        guard undecided != nil else { return false }
        held = send
        return true
    }

    /// The owner's word on one of them. After the last one the question that waited goes.
    func say(_ isYes: Bool, about party: String) {
        said[party] = isYes
        keep(said)
        guard let send = held, undecided == nil else { return }
        held = nil
        send()
    }

    /// The owner closed the screen without a word. The question stays in the box.
    func letGo() { held = nil }
}
