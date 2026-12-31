import Foundation

/// A step with the feature it belongs to. `key` is how the Mac names it.
struct StepAt: Equatable, Sendable {
    let feature: SetupFeature
    let step: SetupStep

    var key: String { "\(feature.id)/\(step.id)" }
}

extension SetupFeature {
    fileprivate var stepsAt: [StepAt] { steps.map { StepAt(feature: self, step: $0) } }

    var doneCount: Int { steps.filter { $0.state == .done }.count }
    var hasOpenSteps: Bool { steps.contains { $0.state != .done } }

    /// The steps still open, in the order they are done in. One left for later comes back last.
    var openSteps: [StepAt] {
        let ranked = stepsAt.filter { $0.step.state != .done }.map { (rank: Self.rank($0.step), at: $0) }
        return (0...3).flatMap { rank in ranked.filter { $0.rank == rank }.map(\.at) }
    }

    private static func rank(_ step: SetupStep) -> Int {
        switch step.state {
        case .changed: 0
        case .todo: step.optional ? 2 : 1
        case .skipped, .done: 3
        }
    }
}

extension SetupPage {
    func step(_ key: String) -> StepAt? {
        features.flatMap(\.stepsAt).first { $0.key == key }
    }

    /// What this person has to look at: what an update changed, then what eido needs, then the order of
    /// the features.
    var forPerson: [StepAt] {
        let ranked = forYou.compactMap { step($0) }.map { at in
            (rank: at.step.state == .changed ? 0 : at.feature.needed ? 1 : 2, at: at)
        }
        return (0...2).flatMap { rank in ranked.filter { $0.rank == rank }.map(\.at) }
    }

    /// What eido needs and was left for later. Nothing asks for it again, so the setup is not done.
    var leftForLater: [StepAt] { skipped(onlyNeeded: true) }

    func skipped(onlyNeeded: Bool) -> [StepAt] {
        features.flatMap(\.stepsAt).filter { at in
            at.step.state == .skipped && (!onlyNeeded || (at.feature.needed && !at.step.optional))
        }
    }
}

/// Where the person is in the setup: one step on screen, or the list. What was done or left for later
/// is written down on the Mac, so nothing here has to outlive the card.
struct SetupWalk: Equatable, Sendable {
    enum Going: Equatable, Sendable { case done, later, next }

    /// What is being worked through: what the Mac says needs this person, what they left for later, or
    /// one feature.
    enum Within: Equatable, Sendable {
        case you, later
        case feature(String)
    }

    let within: Within
    /// The step on screen. Nil: the list.
    private(set) var key: String?
    /// Brought back with Back, so it stays on screen though it may be done.
    private(set) var isBack = false
    /// Left or ticked in this visit. The Mac may not have written it down yet.
    private(set) var passed: Set<String> = []
    /// The steps shown before this one, the latest last.
    private(set) var trail: [String] = []
    /// What just happened, for VoiceOver.
    private(set) var said = ""

    /// Opens one feature at its next step or, with none named, what needs this person.
    init(_ page: SetupPage, feature: String? = nil) {
        let known = page.features.first { $0.id == feature }
        self.init(page, within: known.map { Within.feature($0.id) } ?? .you)
    }

    init(_ page: SetupPage, within: Within) {
        self.within = within
        key = next(in: page)
    }

    /// Goes on from the step on screen.
    func going(_ how: Going, in page: SetupPage) -> SetupWalk {
        guard let key else { return self }
        var walk = self
        walk.passed.insert(key)
        walk.trail.append(key)
        walk.isBack = false
        walk.key = walk.next(in: page)
        let first = switch how {
        case .done: "Done. "
        case .later: "Left for later. "
        case .next: ""
        }
        let title = walk.key.flatMap { page.step($0) }?.step.title
        walk.said = first + (title.map { "Next: \($0)." } ?? "Nothing left here.")
        return walk
    }

    /// The step shown before, or the list when there was none.
    func goingBack(in page: SetupPage) -> SetupWalk {
        var walk = self
        walk.key = walk.trail.popLast()
        walk.isBack = walk.key != nil
        if let key = walk.key { walk.passed.remove(key) }
        walk.said = walk.key.flatMap { page.step($0) }.map { "\($0.step.title)." } ?? "All features."
        return walk
    }

    /// Takes in a new answer of the Mac. The step on screen stays while it is open, so nobody is
    /// pulled away from what they are typing. Once its check passes the next one comes by itself.
    func taking(_ page: SetupPage) -> SetupWalk {
        guard let key, !isBack else { return self }
        guard let shown = page.step(key) else { return SetupWalk(page, within: within) }
        return shown.step.state == .done ? going(.done, in: page) : self
    }

    private func next(in page: SetupPage) -> String? {
        let left = switch within {
        case .you: page.forPerson
        case .later: page.leftForLater
        case .feature(let id): page.features.first { $0.id == id }?.openSteps ?? page.forPerson
        }
        return left.first { !passed.contains($0.key) }?.key
    }
}
