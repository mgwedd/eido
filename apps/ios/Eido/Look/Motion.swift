import SwiftUI

/// How things move: short, without a bounce, and not at all when the owner asked for less motion.
enum Motion {
    static func settle(_ isReduced: Bool) -> Animation? { isReduced ? nil : .snappy(duration: 0.28) }
}

extension AnyTransition {
    /// Comes up a little as it fades in, and only fades where less motion was asked for.
    static func arriving(_ isReduced: Bool) -> AnyTransition {
        isReduced ? .opacity : .asymmetric(insertion: .opacity.combined(with: .offset(y: 12)), removal: .opacity)
    }
}

extension View {
    /// Moves to its new place and look when `value` changes.
    func settles(on value: some Equatable) -> some View { modifier(Settling(value: value)) }
}

private struct Settling<Value: Equatable>: ViewModifier {
    let value: Value
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    func body(content: Content) -> some View { content.animation(Motion.settle(reduceMotion), value: value) }
}

extension FlowState {
    /// What the hand feels when something comes to this state. Waiting is quiet.
    var feedback: SensoryFeedback? {
        switch self {
        case .done: .success
        case .stopped: .error
        case .waiting: nil
        }
    }
}
