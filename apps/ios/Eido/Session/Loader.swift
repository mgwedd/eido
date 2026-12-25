import Foundation
import Observation
import SwiftUI

/// Why a read did not give an answer.
enum LoadProblem: Equatable, Sendable {
    /// No answer from the Mac: offline, off the tailnet, or a timeout.
    case offline
    /// The server turned the read away. When the session ended, the app is already at the unlock screen.
    case refused
    case failed

    init(_ error: any Error) {
        switch error {
        case APIError.unreachable: self = .offline
        case APIError.http(let status, _) where status == 401 || status == 403: self = .refused
        default: self = .failed
        }
    }

    var message: String {
        switch self {
        case .offline: "Can't reach your Mac."
        case .refused: "eido turned this down."
        case .failed: "This could not be loaded."
        }
    }
}

/// One thing read from the Mac, kept in memory only. A failed read keeps the last answer, so the
/// screen can say how old it is instead of going blank.
@MainActor
@Observable
final class Loader<Value> {
    private(set) var value: Value?
    private(set) var readAt: Date?
    private(set) var problem: LoadProblem?
    private(set) var isLoading = false
    /// The answer is taking long enough to say so.
    private(set) var isSlow = false

    private let fetch: @MainActor () async throws -> Value
    private let onRefused: @MainActor () async -> Bool
    private let slowAfter: Duration
    /// Bumped by every read, so an answer that a newer read overtook is dropped.
    private var generation = 0

    init(
        slowAfter: Duration = .seconds(3), onRefused: @escaping @MainActor () async -> Bool,
        fetch: @escaping @MainActor () async throws -> Value
    ) {
        self.slowAfter = slowAfter
        self.onRefused = onRefused
        self.fetch = fetch
    }

    func refresh() async {
        generation += 1
        let current = generation
        isLoading = true
        isSlow = false
        let slow = Task { [weak self, slowAfter] in
            try? await Task.sleep(for: slowAfter)
            guard !Task.isCancelled, let self, current == self.generation, self.isLoading else { return }
            self.isSlow = true
        }
        defer { slow.cancel() }
        do {
            let fresh = try await fetch()
            guard current == generation else { return }
            value = fresh
            readAt = Date()
            problem = nil
        } catch is CancellationError {
            guard current == generation else { return }
        } catch {
            guard current == generation else { return }
            let found = LoadProblem(error)
            problem = found
            if found == .refused { _ = await onRefused() }
            guard current == generation else { return }
        }
        isLoading = false
        isSlow = false
    }

    /// Puts a value the server just sent in answer to a change, without another read.
    func set(_ fresh: Value) {
        generation += 1
        value = fresh
        readAt = Date()
        problem = nil
        isLoading = false
        isSlow = false
    }
}

/// What a card has to know of a read to say that it failed, and to make it again.
@MainActor
protocol Rereading: AnyObject, Sendable {
    var problem: LoadProblem? { get }
    var readAt: Date? { get }
    var isLoading: Bool { get }
    func refresh() async
}

extension Loader: Rereading {}

/// What a card says when its reads failed: one thing for all of them, how old what it still shows
/// is, and what to look at first.
struct LoadTrouble: Equatable, Sendable {
    let text: String
    let help: String?

    init(text: String, isOffline: Bool) {
        self.text = text
        help = isOffline ? "Check that your Mac is awake and Tailscale is connected." : nil
    }

    /// Nil when nothing failed. The read a card is about comes first.
    init?(_ reads: [(problem: LoadProblem?, readAt: Date?)]) {
        let failed = reads.filter { $0.problem != nil }
        guard let first = failed.first?.problem else { return nil }
        let isOffline = failed.contains { $0.problem == .offline }
        let isPart = !isOffline && reads.first?.problem == nil
        let why = isOffline ? LoadProblem.offline.message : isPart ? "Some of this could not be loaded." : first.message
        let age = failed.compactMap { $0.readAt }.min().map {
            Self.age($0.formatted(date: .omitted, time: .shortened), isPart: isPart)
        }
        self.init(text: [why, age].compactMap { $0 }.joined(separator: " "), isOffline: isOffline)
    }

    /// From when what is still shown is.
    static func age(_ time: String, isPart: Bool) -> String { "\(isPart ? "That part" : "This") is from \(time)." }
}

/// The trouble of a card, with one button that reads everything on it again.
struct TroubleNote: View {
    let trouble: LoadTrouble
    let isReading: Bool
    let again: () -> Void

    var body: some View {
        ProblemNote(text: trouble.text, detail: trouble.help, action: ("Try again", again)).disabled(isReading)
    }
}

/// Shows what a `Loader` holds: the answer, the wait, or why there is none and a way to try again.
struct Loaded<Value, Content: View>: View {
    let loader: Loader<Value>
    /// More reads of the same card. One note speaks for all of them.
    var others: [any Rereading] = []
    /// Said in place of a problem while the Mac is expected to be away for a moment.
    var awayNote: String?
    /// How many rows hold the place of a list while it is read for the first time.
    var rows = 0
    @ViewBuilder let content: (Value) -> Content

    var body: some View {
        let found = trouble
        VStack(alignment: .leading, spacing: 12) {
            // Over the answer, so nobody reads a long list before they learn that it is old.
            if let awayNote, loader.value != nil, found != nil {
                Text(verbatim: awayNote).modifier(Aside())
            } else if let found {
                TroubleNote(trouble: found, isReading: all.contains { $0.isLoading }, again: { again() })
            }
            if let value = loader.value {
                content(value)
            } else if found == nil {
                if rows > 0 {
                    LoadingRows(count: rows, isSlow: loader.isSlow)
                } else {
                    LoadingNote(isSlow: loader.isSlow)
                }
            }
        }
        .settles(on: [loader.value == nil, found == nil])
    }

    private var all: [any Rereading] { [loader as any Rereading] + others }
    private var trouble: LoadTrouble? { LoadTrouble(all.map { (problem: $0.problem, readAt: $0.readAt) }) }

    private func again() {
        for read in all { Task { await read.refresh() } }
    }
}

/// The wait for an answer. After a few seconds it says what it waits for.
struct LoadingNote: View {
    let isSlow: Bool

    static func words(isSlow: Bool) -> String { isSlow ? "Still waiting for your Mac" : "Loading" }

    var body: some View {
        HStack(spacing: 10) {
            ProgressView()
            if isSlow { SlowWords() }
        }
        .frame(maxWidth: .infinity, minHeight: 44, alignment: .leading)
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(Self.words(isSlow: isSlow))
    }
}

/// What a wait of a few seconds says.
struct SlowWords: View {
    var body: some View {
        Text(LoadingNote.words(isSlow: true)).font(.subheadline).foregroundStyle(Palette.muted)
    }
}

/// The shape of a list while it is read for the first time, so that a card does not jump when the
/// rows come.
struct LoadingRows: View {
    let count: Int
    let isSlow: Bool
    @ScaledMetric(relativeTo: .body) private var mark: CGFloat = 13

    private static let widths: [(title: CGFloat, detail: CGFloat)] = [(170, 110), (130, 150), (190, 90)]

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            ForEach(0..<count, id: \.self) { index in
                let width = Self.widths[index % Self.widths.count]
                HStack(spacing: 12) {
                    Circle().fill(Palette.well).frame(width: mark, height: mark)
                    VStack(alignment: .leading, spacing: 9) {
                        PlaceholderBar(width: width.title)
                        PlaceholderBar(width: width.detail)
                    }
                }
                .frame(minHeight: 52)
                .modifier(Breathing())
            }
            if isSlow { SlowWords().frame(minHeight: 44) }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(LoadingNote.words(isSlow: isSlow))
    }
}

/// Holds the place of one line of text, as wide as `width` where there is room.
struct PlaceholderBar: View {
    let width: CGFloat
    @ScaledMetric(relativeTo: .body) private var height: CGFloat = 10

    var body: some View { Capsule().fill(Palette.well).frame(maxWidth: width).frame(height: height) }
}

/// Fades a placeholder slowly down and up, and leaves it still where less motion was asked for.
struct Breathing: ViewModifier {
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    func body(content: Content) -> some View {
        if reduceMotion {
            content
        } else {
            content.phaseAnimator([1.0, 0.5]) { shape, opacity in
                shape.opacity(opacity)
            } animation: { _ in
                .easeInOut(duration: 1.2)
            }
        }
    }
}

extension View {
    /// Reads `loader` when the view appears and again each time something changed in the session.
    func reads<Value>(_ loader: Loader<Value>, in session: Session) -> some View {
        task(id: session.revision) { await loader.refresh() }
    }

    /// Pulling down reads again. The read is a task of its own, because one that belongs to the pull is
    /// cancelled when the screen is drawn anew under the finger.
    func pullsToRead(_ read: @escaping @MainActor () async -> Void) -> some View {
        refreshable { await Task { await read() }.value }
    }
}
