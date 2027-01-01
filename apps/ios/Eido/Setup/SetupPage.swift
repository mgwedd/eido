import Foundation

/// What the Mac says about setting eido up and about what is wrong, in final words (`GateSetup`).
/// The app draws it and holds no list, step or advice of its own.
struct SetupPage: Decodable, Equatable, Sendable {
    /// Something eido put right by itself.
    struct Repaired: Decodable, Equatable, Sendable {
        let says: String
        let at: String
    }

    let mac: String
    let features: [SetupFeature]
    let problems: [SetupProblem]
    /// The steps that need this person, as `<feature>/<step>`.
    let forYou: [String]
    let repaired: [Repaired]
    /// Eido is set up, and what is left is what a later change asks of its owner.
    var settled: Bool? = nil

    /// The part that keeps eido running does not answer. What was done is written down there, so the
    /// steps can't be shown, and some checks are missing.
    var isMacAway: Bool { mac != "answering" }
}

struct SetupFeature: Decodable, Equatable, Identifiable, Sendable {
    /// `off` is a choice, never a problem.
    enum State: String, Decodable, Sendable {
        case on, part, off

        init(from decoder: any Decoder) throws {
            let text = try decoder.singleValueContainer().decode(String.self)
            self = State(rawValue: text) ?? .part
        }
    }

    let id: String
    let title: String
    let needed: Bool
    let tip: String
    let state: State
    let steps: [SetupStep]
}

struct SetupStep: Decodable, Equatable, Identifiable, Sendable {
    enum State: String, Decodable, Sendable {
        case done, changed, todo, skipped

        init(from decoder: any Decoder) throws {
            let text = try decoder.singleValueContainer().decode(String.self)
            self = State(rawValue: text) ?? .todo
        }
    }

    let id: String
    let version: Int
    let title: String
    let state: State
    let tip: String?
    /// How it is done, where the button does not say it all.
    var how: String? = nil
    /// What the step lets eido, Claude or a company read or do. Always on screen beside the button.
    let opens: [String]?
    /// Why a step that was done has to be looked at again.
    let changed: String?
    let optional: Bool
    let action: SetupAction
    /// Nothing can prove the step, so the person says when it is done.
    let ticks: Bool

    /// The Mac notices by itself when this is done.
    var waitsForMac: Bool { !ticks && state != .done }
}

struct SetupProblem: Decodable, Equatable, Identifiable, Sendable {
    enum Level: String, Decodable, Sendable {
        case stop, warn, note, off, ok

        /// A level this app does not know is never taken for well.
        init(from decoder: any Decoder) throws {
            let text = try decoder.singleValueContainer().decode(String.self)
            self = Level(rawValue: text) ?? .warn
        }
    }

    let check: String
    let code: String
    /// The feature it belongs to.
    let feature: String
    let title: String
    let level: Level
    /// What is so.
    let says: String
    /// What the person loses by it.
    let means: String?
    /// The one next step.
    let fix: SetupAction?

    var id: String { "\(check)/\(code)" }
}

/// What a person presses, or does on the Mac, for one step or one fix (`SetupActionView`).
enum SetupAction: Decodable, Equatable, Sendable {
    /// One value of a setting eido writes itself. With `value` it is fixed and nothing is asked.
    struct Field: Decodable, Equatable, Identifiable, Sendable {
        let key: String
        let ask: String?
        let hint: String?
        let value: String?

        var id: String { key }
        /// A secret is typed on the Mac only, whatever a newer eido asks for here.
        var isSecret: Bool {
            let secret: Set<Substring> = ["SECRET", "PASSWORD", "PASSPHRASE", "TOKEN", "KEY"]
            return value == nil && !secret.isDisjoint(with: key.split(separator: "_"))
        }
    }

    case open(label: String, thing: String, params: [String: String])
    case terminal(label: String, command: String)
    case mac(label: String, pane: String, place: String)
    case link(label: String, address: String)
    case setting(label: String, fields: [Field])
    case repair(label: String, name: String)
    /// A kind this app is too old for.
    case other(label: String)

    private enum Key: String, CodingKey { case kind, label, thing, params, command, pane, place = "where", url, settings, repair }
    private struct Param: Decodable {
        let name: String
        let value: String
    }

    init(from decoder: any Decoder) throws {
        let fields = try decoder.container(keyedBy: Key.self)
        let label = try fields.decode(String.self, forKey: .label)
        switch try fields.decode(String.self, forKey: .kind) {
        case "open":
            let params = try fields.decodeIfPresent([Param].self, forKey: .params) ?? []
            self = .open(
                label: label, thing: try fields.decode(String.self, forKey: .thing),
                params: Dictionary(params.map { ($0.name, $0.value) }, uniquingKeysWith: { first, _ in first }))
        case "terminal": self = .terminal(label: label, command: try fields.decode(String.self, forKey: .command))
        case "mac":
            self = .mac(
                label: label, pane: try fields.decode(String.self, forKey: .pane),
                place: try fields.decode(String.self, forKey: .place))
        case "link": self = .link(label: label, address: try fields.decode(String.self, forKey: .url))
        case "setting": self = .setting(label: label, fields: try fields.decode([Field].self, forKey: .settings))
        case "repair": self = .repair(label: label, name: try fields.decode(String.self, forKey: .repair))
        default: self = .other(label: label)
        }
    }
}

extension SetupPage {
    static let path = "/api/gate/setup"

    /// Looking at the whole Mac takes it a while.
    static func read(_ api: APIClient) async throws -> SetupPage { try await api.get(path, timeout: 60) }

    /// What blocks first, then what is missing or will stop soon.
    var wrong: [SetupProblem] { problems.filter { $0.level == .stop } + problems.filter { $0.level == .warn } }

    /// What is wrong, without what is only not set up yet: while the next step of a problem is a step of
    /// the same feature that waits in the setup, or that was left for later, nobody is told twice. What
    /// stops eido always counts.
    var broken: [SetupProblem] {
        let told = forPerson.filter { $0.step.state == .todo } + skipped(onlyNeeded: false)
        return wrong.filter { problem in
            problem.level == .stop || !told.contains { $0.feature.id == problem.feature && $0.step.action == problem.fix }
        }
    }

    /// Why a saved setting did not stick, for a step that would save it again.
    func putBack(for step: SetupStep) -> SetupProblem? {
        guard case .setting = step.action, step.state != .done else { return nil }
        return problems.first { $0.check == "mac.settings" && $0.code == "put-back" }
    }

    /// What is only worth knowing.
    var notes: [SetupProblem] { problems.filter { $0.level != .stop && $0.level != .warn } }
}
