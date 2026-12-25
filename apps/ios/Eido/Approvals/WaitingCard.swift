import SwiftUI

/// What waits for the owner: all of it as rows, or one approval.
struct WaitingCard: View {
    let session: Session
    let intent: String?
    let size: ThingSize

    var body: some View {
        switch (intent, size) {
        case (let intent?, .full):
            ApprovalScreen(session: session, intent: intent)
        case (nil, .full):
            ScrollView { WaitingRows(session: session, only: nil).padding(20) }
        case (_, .card):
            WaitingRows(session: session, only: intent, most: 8)
        }
    }
}

/// The waiting list, or the one row of it that the card was opened for.
struct WaitingRows: View {
    let session: Session
    let only: String?
    /// The most rows shown here. The rest are one tap away.
    var most = Int.max
    @State private var todos: [String: ApprovalTodo] = [:]
    @State private var isSlow = false
    @State private var isBatchShown = false

    private var waiting: WaitingList { session.waiting }

    private var items: [WaitingItem] {
        WaitingQueue.ordered(waiting.items).filter { only == nil || $0.id == only }
    }

    private var todoIds: [String] { items.compactMap(\.thingsTodoId) }

    var body: some View {
        VStack(alignment: .leading, spacing: 14) {
            if !items.isEmpty { rows }
            if let problem = waiting.problem {
                ProblemNote(text: message(problem), action: ("Try again", { Task { await waiting.refresh() } }))
            } else if !waiting.hasLoaded {
                LoadingNote(isSlow: isSlow)
            } else if items.isEmpty {
                Text(only == nil ? "Nothing waits for you." : "This is no longer waiting.")
                    .foregroundStyle(Palette.secondary)
                if let only {
                    Button("What happened") { session.chat.show(ThingRef(.done, ["intent": only])) }.buttonStyle(.outline)
                }
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .thingTitle(only == nil ? WaitingQueue.title(count: waiting.count) : nil)
        .task { await waiting.refresh() }
        .task(id: waiting.hasLoaded) {
            guard !waiting.hasLoaded else { return }
            try? await Task.sleep(for: .seconds(3))
            if !Task.isCancelled { isSlow = true }
        }
        .task(id: todoIds) {
            if let found = try? await ApprovalReads.todos(todoIds, core: session.core) { todos = found }
        }
        .fullScreenCover(isPresented: $isBatchShown) { BatchScreen(session: session) }
    }

    private func message(_ problem: LoadProblem) -> String {
        waiting.hasLoaded ? "\(problem.message) This may be out of date." : problem.message
    }

    @ViewBuilder
    private var rows: some View {
        ThingRows {
            ForEach(items.prefix(most)) { item in row(item) }
        }
        if items.count > most {
            Button("\(waiting.count - most) more") { session.chat.show(ThingRef(.waiting)) }
                .buttonStyle(.quiet)
                .accessibilityLabel("Show \(waiting.count - most) more that wait for you")
        }
        if only == nil, items.count <= most, let cut = WaitingQueue.cut(listed: items.count, of: waiting.count) {
            Text(cut).font(.subheadline).foregroundStyle(Palette.muted)
        }
        if let only {
            Button("Review") { review(only) }.buttonStyle(.primaryWide)
        } else if BatchRules.eligible(items).count >= BatchRules.least {
            Button("Approve several") { isBatchShown = true }.buttonStyle(.outline)
        }
    }

    private func row(_ item: WaitingItem) -> some View {
        let todo = item.thingsTodoId.flatMap { todos[$0] }
        let isFlagged = item.injection != nil
        let detail = WaitingQueue.detail(item, todo: todo, now: Date())
        return ThingRow(
            title: WaitingQueue.name(item, todo: todo),
            detail: isFlagged ? "\(detail) \u{00B7} Contains flagged text" : detail,
            detailColor: isFlagged ? Palette.stopped : Palette.muted, opens: true,
            spokenState: FlowState.waiting.spoken, badge: WaitingQueue.badge(item), action: { review(item.id) },
            leading: { StateDot(state: .waiting) })
    }

    private func review(_ id: String) { session.chat.show(ThingRef(.waiting, ["intent": id])) }
}
