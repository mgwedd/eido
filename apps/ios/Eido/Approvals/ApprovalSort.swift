import SwiftUI

/// Whose mail an `email.sort` clears, as the gate reads it from the list that is signed
/// (`GET /api/gate/mail/sort/:id`). It is not part of the payload, which names that list by its hash.
/// Addresses are text from outside.
struct ApprovalSort: Decodable, Equatable, Sendable {
    struct Sender: Decodable, Equatable, Sendable {
        let address: String
        let count: Int
    }

    struct Group: Decodable, Equatable, Sendable {
        let name: String
        let count: Int
        let change: JSONValue
        /// Those with the most messages first.
        var senders: [Sender]
        let senderCount: Int
        /// How many were starred when the list was made.
        let starred: Int
    }

    let intentId: String
    let connector: String
    var groups: [Group]

    /// Whether this is about the proposal on screen, group by group, and says who the mail of each
    /// group is from. A group's senders are asked for by its place, so the order counts. Senders of
    /// any other list would name the wrong mail.
    func describes(_ approval: CheckedApproval) -> Bool {
        guard intentId == approval.intentId, connector == approval.payload["connector"]?.string,
              let signed = approval.args["groups"]?.items, signed.count == groups.count else { return false }
        return zip(groups, signed).allSatisfy { group, signed in
            !group.senders.isEmpty && group.name == signed["name"]?.string
                && Double(group.count) == signed["count"]?.number && group.change == signed["change"]
        }
    }

    static func line(_ sender: Sender) -> String {
        let address = sender.address.isEmpty ? "No sender" : ApprovalText.line(sender.address)
        return "\(address) \u{00B7} \(sender.count == 1 ? "1 email" : "\(sender.count.formatted()) emails")"
    }

    static func starredLine(_ count: Int) -> String? {
        switch count {
        case 0: nil
        case 1: "1 of these is starred. Clearing takes it too."
        default: "\(count.formatted()) of these are starred. Clearing takes them too."
        }
    }
}

/// One page of the senders of a group.
struct ApprovalSenderPage: Decodable, Equatable, Sendable {
    let senders: [ApprovalSort.Sender]
}

extension ApprovalReads {
    static func sort(_ intentId: String, gate: APIClient) async throws -> ApprovalSort {
        try await gate.get("/api/gate/mail/sort/\(CoreClient.encode(intentId))")
    }

    static func senders(_ intentId: String, group: Int, offset: Int, gate: APIClient) async throws -> ApprovalSenderPage {
        try await gate.get("/api/gate/mail/sort/\(CoreClient.encode(intentId))/senders?group=\(group)&offset=\(offset)")
    }
}

/// Who the mail of each group is from, under the payload. While it can't be read, Approve stays off.
struct ApprovalSortView: View {
    let loader: Loader<ApprovalSort>
    let more: (Int) -> Void

    var body: some View {
        VStack(alignment: .leading, spacing: 16) {
            if let sort = loader.value {
                Text("Who it is from, as the list you sign has it")
                    .font(.footnote)
                    .foregroundStyle(Palette.muted)
                ForEach(Array(sort.groups.enumerated()), id: \.offset) { index, group in
                    row(index, group)
                }
            } else if loader.problem != nil {
                ProblemNote(
                    text: "eido can't read who this mail is from, so it can't be approved now.",
                    action: ("Retry", { Task { await loader.refresh() } }))
            } else {
                LoadingNote(isSlow: loader.isSlow)
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .multilineTextAlignment(.leading)
        .task { if loader.value == nil { await loader.refresh() } }
    }

    private func row(_ index: Int, _ group: ApprovalSort.Group) -> some View {
        VStack(alignment: .leading, spacing: 4) {
            Text(verbatim: ApprovalText.line(group.name))
                .foregroundStyle(Palette.ink)
                .accessibilityAddTraits(.isHeader)
            ForEach(Array(group.senders.enumerated()), id: \.offset) { _, sender in
                AddressText(ApprovalSort.line(sender)).font(.subheadline).foregroundStyle(Palette.secondary)
            }
            if group.senders.count < group.senderCount {
                Button("Show more of \(group.senderCount.formatted()) senders") { more(index) }
                    .buttonStyle(.quiet)
                    .padding(.leading, -10)
            }
            if let starred = ApprovalSort.starredLine(group.starred) {
                Text(verbatim: starred).font(.subheadline).foregroundStyle(Palette.waiting)
            }
        }
    }
}
