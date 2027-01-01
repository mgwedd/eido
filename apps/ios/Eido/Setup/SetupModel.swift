import Foundation
import Observation

/// The guided setup: what the Mac says is left, and the step this person is at. What was done or left
/// for later is written down on the Mac, so the card can be closed at any step.
@MainActor
@Observable
final class SetupModel {
    let loader: Loader<SetupPage>
    let restart = RestartWait()
    /// Nil until the Mac answered once.
    private(set) var walk: SetupWalk?
    private(set) var isRecording = false
    private(set) var problem: String?
    /// Counts the owner's own moves, so the card starts reading again for the step they came to.
    private(set) var moves = 0

    private let session: Session
    private let wanted: String?
    private let memory: DayNoticeMemory
    /// The step My day asks about as well.
    private static let onTheDay = "access/defaults"

    init(session: Session, feature: String?, memory: DayNoticeMemory? = nil) {
        self.session = session
        self.memory = memory ?? DayNoticeMemory(for: session)
        wanted = feature
        let api = session.gate.api
        loader = session.loader { try await SetupPage.read(api) }
    }

    /// The page with its steps, once there is one.
    private var page: SetupPage? {
        guard let page = loader.value, !page.isMacAway else { return nil }
        return page
    }

    /// The step on screen, or nil for the list.
    var step: StepAt? { walk?.key.flatMap { page?.step($0) } }

    /// Why the setting of `step` has to be saved again, when eido put the old one back.
    func putBack(for step: SetupStep) -> SetupProblem? { page?.putBack(for: step) }

    func read() async {
        await loader.refresh()
        guard loader.problem == nil, let page else { return }
        walk = walk?.taking(page) ?? SetupWalk(page, feature: wanted)
    }

    /// Reads again while the Mac is away, and while it is the Mac that notices the step is done.
    func wait(after tries: Int) -> Duration? {
        if loader.problem == .refused { return nil }
        if loader.problem == nil, page != nil, step?.step.waitsForMac != true { return nil }
        return Pace.gentle(tries)
    }

    // MARK: Moving

    /// Opens what needs this person, or one feature.
    func open(_ feature: String? = nil) { move { page, _ in SetupWalk(page, feature: feature) } }
    /// Opens what eido needs and was left for later.
    func openLater() { move { page, _ in SetupWalk(page, within: .later) } }
    func next() { move { page, walk in walk.going(.next, in: page) } }
    func back() { move { page, walk in walk.goingBack(in: page) } }

    private func move(_ to: (SetupPage, SetupWalk) -> SetupWalk) {
        guard let page, let walk else { return }
        problem = nil
        moves += 1
        self.walk = to(page, walk)
    }

    /// Writes down on the Mac that a step was done or left for later, then goes on.
    func record(_ at: StepAt, _ state: GateActs.StepRecord) async {
        guard !isRecording else { return }
        isRecording = true
        problem = nil
        let answer = await GateActs(session).record(at, state)
        isRecording = false
        guard answer == .taken else {
            problem = answer.problem
            if answer == .unclear { session.changed() }
            return
        }
        // What was put off here is put off there.
        if at.key == Self.onTheDay, state == .skipped { memory.putOffDefaults = AccessDial.latest }
        // Its check may have passed meanwhile, and the next step be on screen already.
        if step?.key == at.key { move { page, walk in walk.going(state == .done ? .done : .later, in: page) } }
        session.changed()
    }

    /// The Mac took a setting or a repair.
    func taken() {
        restart.begin()
        session.changed()
    }

    // MARK: In words

    var title: String? {
        guard let page, loader.problem == nil || restart.note != nil else { return nil }
        return Self.title(left: page.forPerson.count, later: page.leftForLater.count, settled: page.settled == true)
    }

    /// To an owner of long standing it is what waits for them, not a setup to finish.
    nonisolated static func title(left: Int, later: Int = 0, settled: Bool = false) -> String {
        if settled { return left == 0 ? "What eido can do" : left == 1 ? "1 thing to look at" : "\(left) things to look at" }
        switch left {
        case 0 where later > 0: return later == 1 ? "1 step left for later" : "\(later) steps left for later"
        case 0: return "All set"
        case 1: return "1 step left"
        default: return "\(left) steps left"
        }
    }
}
