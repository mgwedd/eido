import SwiftUI

/// A field that searches as the owner types.
struct LibrarySearchField: View {
    let prompt: String
    @Binding var text: String
    /// What VoiceOver calls the field, where the prompt is too short to say it.
    var label: String?
    @Environment(\.dynamicTypeSize) private var typeSize

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            if typeSize.isAccessibilitySize { FieldPrompt(text: prompt) }
            field
        }
    }

    private var field: some View {
        HStack(spacing: 8) {
            Image(systemName: "magnifyingglass").foregroundStyle(Palette.muted).accessibilityHidden(true)
            TextField(prompt, text: $text)
                .foregroundStyle(Palette.ink)
                .autocorrectionDisabled()
                .textInputAutocapitalization(.never)
                .submitLabel(.search)
                .frame(minHeight: 44)
                .accessibilityLabel(label ?? prompt)
            if !text.isEmpty {
                Button { text = "" } label: {
                    Image(systemName: "xmark.circle.fill")
                        .foregroundStyle(Palette.muted)
                        .frame(minWidth: 44, minHeight: 44)
                        .contentShape(Rectangle())
                }
                .buttonStyle(.press)
                .accessibilityLabel("Clear the search")
            }
        }
        .padding(.leading, 14)
        .background(Palette.control, in: RoundedRectangle(cornerRadius: 12))
        .overlay { RoundedRectangle(cornerRadius: 12).strokeBorder(Palette.controlBorder) }
    }
}

/// What a one-line field is for, over it where large text cuts its prompt off.
struct FieldPrompt: View {
    let text: String

    var body: some View {
        Text(verbatim: text).font(.subheadline).foregroundStyle(Palette.muted).accessibilityHidden(true)
    }
}

/// The wait for something that has no `Loader`, which says so after three seconds as those do.
struct WaitNote: View {
    @State private var isSlow = false

    var body: some View {
        LoadingNote(isSlow: isSlow)
            .task {
                try? await Task.sleep(for: .seconds(3))
                if !Task.isCancelled { isSlow = true }
            }
    }
}

extension PagedList {
    /// How many rows a card in the chat shows. All of them are at full size.
    static var cardRows: Int { 5 }

    func rows(at size: ThingSize) -> [Item] { size == .full ? items : Array(items.prefix(Self.cardRows)) }
}

/// The foot of a list read a page at a time: the next page, the wait for it, or why it did not come.
/// In the chat it is the way to the whole list instead.
struct MoreRows<Item: Identifiable & Sendable>: View where Item.ID: Sendable {
    let list: PagedList<Item>
    let size: ThingSize
    /// Opens the whole list at full size.
    let showAll: () -> Void

    var body: some View {
        if size == .card {
            if list.hasMore || list.items.count > PagedList<Item>.cardRows {
                Button("Show all", action: showAll).buttonStyle(.outline)
            }
        } else if list.isLoadingMore {
            WaitNote()
        } else if let problem = list.moreProblem {
            ProblemNote(text: problem.message, action: ("Retry", { Task { await list.loadMore() } }))
        } else if list.hasMore {
            Button("Show more") { Task { await list.loadMore() } }.buttonStyle(.outline)
        }
    }
}

/// A plain sentence where a list would be.
struct EmptyNote: View {
    let text: String
    /// Nothing is left to do, which is good news: a short line that ends in eido's filled mark. Not for
    /// something that is missing, was not found or is not there yet.
    var isDone = false

    var body: some View {
        HStack(spacing: 10) {
            if isDone {
                HStack(spacing: 0) {
                    FlowLine(state: .done, axis: .horizontal).frame(width: 20)
                    StateDot(state: .done)
                }
            }
            Text(verbatim: text).foregroundStyle(isDone ? Palette.secondary : Palette.muted)
        }
        .frame(maxWidth: .infinity, minHeight: 44, alignment: .leading)
    }
}

/// A small heading over a part of a card.
struct PartTitle: View {
    let text: String

    var body: some View {
        Text(verbatim: text)
            .font(.subheadline.weight(.semibold))
            .foregroundStyle(Palette.secondary)
            .accessibilityAddTraits(.isHeader)
    }
}
