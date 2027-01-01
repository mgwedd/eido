import Observation
import SwiftUI

/// Someone hidden from a reader outside the Mac, and what stands for them there (`GateStandIn`).
struct StandIn: Decodable, Equatable, Identifiable, Sendable {
    let party: String
    let standIn: String
    let name: String?
    let address: String?

    var id: String { "\(party) \(standIn)" }
    var title: String { ApprovalText.line(name ?? address ?? standIn) }
}

/// `GateStandIns`.
struct StandIns: Decodable, Equatable, Sendable {
    /// False while the Mac's keychain is locked: nobody can be listed then.
    let readable: Bool
    let people: [StandIn]
    let more: Bool
}

extension AccessBook {
    /// The people and companies whose real name always shows, by name.
    var shownNames: [AccessGroup] {
        groups.filter(\.showName).sorted { $0.name.localizedCaseInsensitiveCompare($1.name) == .orderedAscending }
    }

    /// Starts the id of a group made to show one name, so that hiding it again leaves nothing behind.
    private static let madeForName = "shown-"

    /// These rules with the person at `address` always shown. Nil when that is so already, or the
    /// address is none. Only a person's own address is taken here: a company is added on the Mac.
    func showingName(_ name: String, at address: String) -> AccessBook? {
        guard case .address(let entry)? = AccessEntry(address) else { return nil }
        let name = String(name.trimmingCharacters(in: .whitespacesAndNewlines).prefix(80))
        guard !name.isEmpty else { return nil }
        var next = self
        let holds = { (group: AccessGroup) in group.match.contains { AccessEntry($0) == .address(entry) } }
        if let index = groups.firstIndex(where: { $0.kind == .person && holds($0) }) {
            guard !groups[index].showName else { return nil }
            next.groups[index].showName = true
            return next
        }
        let slug = name.folding(options: .diacriticInsensitive, locale: nil).lowercased()
            .split { !($0.isASCII && ($0.isLetter || $0.isNumber)) }.joined(separator: "-")
        let base = String("\(Self.madeForName)\(slug.isEmpty ? "person" : slug)".prefix(34))
        let taken = Set(groups.map(\.id))
        var id = base
        var number = 2
        while taken.contains(id) {
            id = "\(base)-\(number)"
            number += 1
        }
        next.groups.append(AccessGroup(
            id: id, kind: .person, name: name, match: [entry], about: "", areas: [], showName: true))
        return next
    }

    /// The rules without this name. A group made only for it goes; any other stays as it was.
    func hidingName(_ group: AccessGroup) -> AccessBook {
        var next = self
        let isNamed = lines.contains { line in
            if case .group(_, let ids)? = AccessThing(line.thing) { return ids.contains(group.id) }
            return false
        }
        if group.id.hasPrefix(Self.madeForName), group.match.count == 1, group.areas.isEmpty, !isNamed {
            next.groups.removeAll { $0.id == group.id }
        } else if let index = next.groups.firstIndex(where: { $0.id == group.id }) {
            next.groups[index].showName = false
        }
        return next
    }
}

/// Who is hidden from the readers outside the Mac, and whose real name always shows. A change of the
/// latter is a change of the access rules, so it goes the way every other one does.
@MainActor
@Observable
final class NamesModel {
    /// What is looked for, where the read picks it up.
    @MainActor private final class Search { var text = "" }

    let access: AccessModel
    let standIns: Loader<StandIns>
    private let search: Search
    private(set) var failure: String?
    private(set) var isResetting = false
    private let session: Session

    private nonisolated static let path = "/api/gate/stand-ins"

    init(session: Session) {
        self.session = session
        access = AccessModel(session: session)
        let gate = session.gate
        let search = Search()
        self.search = search
        standIns = session.loader {
            try await gate.api.post("\(Self.path)/find", body: search.text.isEmpty ? [:] : ["find": search.text])
        }
    }

    func find(_ text: String) async {
        search.text = String(text.trimmingCharacters(in: .whitespacesAndNewlines).prefix(200))
        await standIns.refresh()
    }

    /// Every stand-in given out so far stops working. It gives nobody anything, so a press is enough.
    func startOver() async {
        guard !isResetting else { return }
        isResetting = true
        failure = nil
        defer { isResetting = false }
        do {
            let fresh: StandIns = try await session.gate.api.post("\(Self.path)/reset", body: [String: String]())
            search.text = ""
            standIns.set(fresh)
        } catch {
            failure = "No clear answer from your Mac, so this may not have happened. Try again."
            await session.check(after: ControlProblem(error))
        }
    }
}

/// Hidden names: whose real name always shows, and the stand-ins the others have.
struct NamesCard: View {
    let session: Session
    let size: ThingSize
    @State private var model: NamesModel
    @State private var typed = ""
    @State private var isPlanShown = false
    @State private var isSure = false

    init(session: Session, size: ThingSize) {
        self.session = session
        self.size = size
        _model = State(initialValue: NamesModel(session: session))
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 22) {
            shown
            standIns
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .reads(model.access.loader, in: session)
        .reads(model.standIns, in: session)
        .onChange(of: model.access.sheet?.hash) { model.access.settle() }
        .sheet(isPresented: $isPlanShown, onDismiss: { if model.access.plan != nil { model.access.discard() } }) {
            AccessPlanView(model: model.access, isDemo: session.isDemo)
        }
    }

    /// Puts a change of the rules up to be seen whole and saved.
    private func propose(_ book: AccessBook) {
        model.access.edit(book)
        if model.access.plan != nil { isPlanShown = true }
    }

    private var shown: some View {
        VStack(alignment: .leading, spacing: 4) {
            PartTitle(text: "Always shown")
            if let note = model.access.note { AccessNoteView(note: note, model: model.access) }
            Loaded(loader: model.access.loader) { read in
                if let sheet = read.sheet {
                    if !sheet.isVerified {
                        ProblemNote(text: "eido couldn\u{2019}t check your rules, so nothing leaves your Mac. Sign them again first.")
                    } else if sheet.book.shownNames.isEmpty {
                        Text("Nobody yet.").foregroundStyle(Palette.muted)
                    } else {
                        names(sheet.book)
                    }
                } else {
                    MarkedLine(mark: .off, text: "This app and eido on your Mac are not the same age. Update the older one.", isHeadline: false)
                }
            }
        }
    }

    private func names(_ book: AccessBook) -> some View {
        ThingRows {
            ForEach(book.shownNames, id: \.id) { group in
                RowOrStack(spacing: 12, stackSpacing: 6, spreads: true) {
                    VStack(alignment: .leading, spacing: 2) {
                        AddressText(ApprovalText.line(group.name), keepsParts: true).foregroundStyle(Palette.ink)
                        AccessEntries(entries: AccessHolding.entries(group))
                    }
                    if size == .full {
                        Button("Hide again") { propose(book.hidingName(group)) }
                            .buttonStyle(.outline)
                            .accessibilityLabel("Hide again: \(ApprovalText.line(group.name))")
                    }
                }
                .padding(.vertical, 10)
            }
        }
    }

    private var standIns: some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack(spacing: 0) {
                PartTitle(text: "Stand-ins")
                Tip(about: "About stand-ins",
                    text: "Where a rule hides people, Claude gets a stand-in, always the same one for one address. In what you approve, eido puts the real person back.")
            }
            if size == .full {
                TextField("Stand-in, name or address", text: $typed)
                    .textInputAutocapitalization(.never)
                    .autocorrectionDisabled()
                    .submitLabel(.search)
                    .onSubmit { Task { await model.find(typed) } }
                    .frame(minHeight: 44)
                    .accessibilityLabel("Find a stand-in, a name or an address")
            }
            Loaded(loader: model.standIns) { found in
                if !found.readable {
                    ProblemNote(text: "The keychain on your Mac is locked, so nobody can be looked up. Unlock your Mac, then try again.")
                } else if found.people.isEmpty {
                    Text("Nobody yet.").foregroundStyle(Palette.muted)
                } else {
                    people(found)
                }
            }
            if let failure = model.failure { ProblemNote(text: failure) }
            if size == .full { startOver }
        }
    }

    private func people(_ found: StandIns) -> some View {
        let shown = size == .full ? found.people : Array(found.people.prefix(3))
        return VStack(alignment: .leading, spacing: 4) {
            ThingRows {
                ForEach(shown) { person in row(person) }
            }
            if found.more || shown.count < found.people.count {
                Text(size == .full ? "There are more. Search to find someone." : "There are more.").modifier(Aside())
            }
        }
    }

    private func row(_ person: StandIn) -> some View {
        RowOrStack(spacing: 12, stackSpacing: 6, spreads: true) {
            VStack(alignment: .leading, spacing: 2) {
                AddressText(person.title, keepsParts: true).foregroundStyle(Palette.ink)
                Text(verbatim: "\(person.standIn) for \(AccessParty.name(person.party))")
                    .font(.subheadline)
                    .foregroundStyle(Palette.muted)
            }
            .accessibilityElement(children: .combine)
            if size == .full, let next = showing(person) {
                Button("Always show") { propose(next) }
                    .buttonStyle(.outline)
                    .accessibilityLabel("Always show \(person.title)")
            }
        }
        .padding(.vertical, 10)
    }

    /// Nil where there is nothing to add: no address or name, or the name shows already.
    private func showing(_ person: StandIn) -> AccessBook? {
        guard let sheet = model.access.sheet, sheet.isVerified, let name = person.name, let address = person.address
        else { return nil }
        return sheet.book.showingName(name, at: address)
    }

    @ViewBuilder
    private var startOver: some View {
        if isSure {
            VStack(alignment: .leading, spacing: 8) {
                Text("Everyone gets a new stand-in, and the ones given out so far are refused.").foregroundStyle(Palette.ink)
                RowOrStack(spacing: 8, stackSpacing: 8) {
                    Button("Start over") {
                        isSure = false
                        typed = ""
                        Task { await model.startOver() }
                    }
                    .buttonStyle(.outline)
                    Button("Cancel") { isSure = false }.buttonStyle(.quiet)
                }
            }
        } else {
            Button("Start over\u{2026}") { isSure = true }.buttonStyle(.quiet).disabled(model.isResetting)
        }
    }
}
