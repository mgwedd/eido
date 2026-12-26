import Foundation
import Observation

/// What comes on screen by itself takes no press until it stood there for a moment. "Next" and "Read 3
/// and approve" stand where the next Approve will be, so a second quick tap would approve what nobody has read.
@MainActor
@Observable
final class ApprovalPause {
    nonisolated static let usual = Duration.seconds(1)

    private(set) var isOver = false
    private let length: Duration
    @ObservationIgnored private var wait: Task<Void, Never>?

    init(_ length: Duration) { self.length = length }

    /// Starts over. It ends by itself.
    func start() {
        wait?.cancel()
        isOver = length <= .zero
        guard !isOver else { return }
        wait = Task { [weak self, length] in
            try? await Task.sleep(for: length)
            guard !Task.isCancelled else { return }
            self?.isOver = true
        }
    }
}
