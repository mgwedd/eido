import SwiftUI

/// All that a change of the rules does, line by line, and the one button that does it. The button
/// stands under the last line, so nothing is signed that was not on screen.
struct AccessPlanView: View {
    let model: AccessModel
    let isDemo: Bool
    @Environment(\.dismiss) private var dismiss

    var body: some View {
        NavigationStack {
            ScrollView {
                VStack(alignment: .leading, spacing: 20) {
                    if let plan = model.plan { content(plan) }
                    if let note = model.note { AccessNoteView(note: note, model: model) }
                }
                .padding(20)
                .frame(maxWidth: .infinity, alignment: .leading)
            }
            .background(Palette.background)
            .demoMark(isDemo)
            .navigationTitle(model.plan.map(Self.title) ?? "Who gets what")
            .navigationBarTitleDisplayMode(.inline)
            .solidBar()
            .toolbar {
                ToolbarItem(placement: .topBarTrailing) {
                    Button("Close", systemImage: "xmark") { dismiss() }
                }
            }
        }
        .task(id: model.plan) { await model.ask() }
    }

    static func title(_ plan: AccessPlan) -> String {
        if !plan.opens.isEmpty { return "Allow this?" }
        return plan.needsFace ? "Sign these rules?" : "Close this?"
    }

    static func button(_ plan: AccessPlan) -> String {
        if plan.needsFace { return plan.opens.isEmpty ? "Sign" : "Allow" }
        return "Save"
    }

    @ViewBuilder
    private func content(_ plan: AccessPlan) -> some View {
        if let dial = plan.dial {
            VStack(alignment: .leading, spacing: 2) {
                Text("Main dial").font(.subheadline).foregroundStyle(Palette.muted)
                Text(verbatim: dial).font(.title3.weight(.semibold)).foregroundStyle(Palette.ink)
            }
            .accessibilityElement(children: .combine)
        }
        part("Opens", plan.opens, symbol: "plus.circle.fill")
        part("Closes", plan.closes, symbol: "minus.circle")
        AccessGroupChanges(changes: plan.groups)
        let after = Self.after(plan, drops: model.drops, switches: model.switches)
        if !after.isEmpty { BeforeYouPress(lines: after) }
        switch model.switches {
        case .asking:
            Text("Checking what this switches on\u{2026}").font(.subheadline).foregroundStyle(Palette.muted)
        case .failed:
            ProblemNote(
                text: "Couldn\u{2019}t check what this switches on.", action: ("Retry", { Task { await model.askSwitches() } }))
        case .known, .unnamed:
            EmptyView()
        }
        if plan.isUnclear {
            ProblemNote(text: "This opens something that this app can't show, so it isn't signed here. Change it in eido on your Mac.")
        } else {
            WorkButton(
                title: Self.button(plan), isWorking: model.isSaving, style: .primaryWide,
                symbol: plan.needsFace ? Biometry.here.symbol : nil
            ) {
                Task { if await model.save() { dismiss() } }
            }
            .disabled(model.isSaving || !model.switches.isKnown)
        }
    }

    /// What else goes, and what can't be taken back.
    static func after(_ plan: AccessPlan, drops: Int, switches: AccessSwitches) -> [String] {
        var lines: [String] = []
        // Someone or something new, with no rule that makes a difference, changes nothing yet.
        if plan.opens.isEmpty, plan.closes.isEmpty, plan.gone.isEmpty, plan.groups.allSatisfy({ $0.what == "New" }),
           !plan.endsCarried, switches == .nothing {
            lines.append("Nothing changes for anyone.")
        }
        if !plan.gone.isEmpty { lines.append(AccessWords.gone(plan.gone)) }
        if plan.endsCarried { lines.append("Changes to to-dos that still run from your earlier settings end.") }
        if drops > 0 { lines.append(AccessWords.drops(drops)) }
        if let words = switches.words { lines.append(words) }
        if let outside = plan.outside { lines.append(AccessWords.leavesMac(outside)) }
        return lines
    }

    @ViewBuilder
    private func part(_ title: String, _ rows: [AccessRow], symbol: String) -> some View {
        if !rows.isEmpty {
            VStack(alignment: .leading, spacing: 4) {
                PartTitle(text: title)
                ThingRows {
                    ForEach(Array(rows.enumerated()), id: \.offset) { _, row in
                        VStack(alignment: .leading, spacing: 0) {
                            ThingRow(title: row.name, detail: AccessWords.capital(row.text)) {
                                Image(systemName: symbol).foregroundStyle(Palette.ink).accessibilityHidden(true)
                            }
                            .accessibilityElement(children: .ignore)
                            .accessibilityLabel("\(row.name), \(AccessRows.aloud(row.text))")
                            // Behind a mark that is not shown, as wide as the one above at every text
                            // size, so it starts where the words above it do.
                            if !row.holdings.isEmpty {
                                HStack(alignment: .top, spacing: 12) {
                                    Image(systemName: symbol).hidden()
                                    AccessHoldingsView(holdings: row.holdings)
                                }
                                .padding(.bottom, 10)
                            }
                        }
                    }
                }
            }
        }
    }
}

/// What became of the last press.
struct AccessNoteView: View {
    let note: AccessModel.Note
    let model: AccessModel

    var body: some View {
        if note.asksToLook {
            ProblemNote(text: note.text, action: ("Check", { Task { await model.lookAgain() } }))
        } else if note.isProblem {
            ProblemNote(text: note.text)
        } else {
            MarkedLine(mark: .so, text: note.text, isHeadline: false)
        }
    }
}

/// The newest defaults, where they would open more than the rules do. The owner leaves out what they
/// don't want, and nothing opens before Face ID.
struct AccessDefaults: View {
    let sheet: AccessSheet
    let model: AccessModel
    let showPlan: () -> Void
    let skip: () -> Void
    @State private var left: Set<AccessOffer.ID> = []

    var body: some View {
        let offers = sheet.offers
        VStack(alignment: .leading, spacing: 16) {
            Text(verbatim: "Let \(Self.names(sheet)) have this?")
                .font(.title3.weight(.semibold))
                .foregroundStyle(Palette.ink)
                .accessibilityAddTraits(.isHeader)
            part("Gets nothing today", offers.filter(\.isClosed))
            part("Open today, gets more", offers.filter { !$0.isClosed })
            if let hidden = Self.hidden(offers.filter { !left.contains($0.id) }) {
                Text(verbatim: hidden).font(.subheadline).foregroundStyle(Palette.ink)
            }
            if let note = model.note { AccessNoteView(note: note, model: model) }
            VStack(spacing: 10) {
                Button("See what this opens") {
                    model.edit(sheet.book.taking(Set(offers.map(\.id)).subtracting(left), isChosen: sheet.isChosen))
                    showPlan()
                }
                .buttonStyle(.primaryWide)
                .disabled(left.count == offers.count)
                WorkButton(title: "Keep as is", isWorking: model.isSaving, style: .outlineWide, action: keep)
                Button("See the rules", action: skip).buttonStyle(.quiet)
            }
            .disabled(model.isSaving)
        }
    }

    /// What stays hidden whichever of these are taken: "Hidden in all of these: account numbers."
    static func hidden(_ picked: [AccessOffer]) -> String? {
        guard let first = picked.first else { return nil }
        let kinds = picked.reduce(first.after.hide) { $0.intersection($1.after.hide) }
        return kinds.isEmpty ? nil : "Hidden in all of these: \(AccessWords.hidden(kinds))."
    }

    static func names(_ sheet: AccessSheet) -> String {
        AccessWords.list(AccessParty.all(in: sheet.book).filter { party in
            sheet.offers.contains { $0.party == party.id }
        }.map(\.name))
    }

    /// Taking nothing opens nothing, so it is only written down.
    private func keep() {
        model.edit(sheet.book.taking([], isChosen: sheet.isChosen))
        if model.plan?.needsFace == true { showPlan() } else { Task { await model.save() } }
    }

    @ViewBuilder
    private func part(_ title: String, _ offers: [AccessOffer]) -> some View {
        if !offers.isEmpty {
            VStack(alignment: .leading, spacing: 4) {
                PartTitle(text: title)
                ThingRows {
                    ForEach(offers) { offer in row(offer) }
                }
            }
        }
    }

    private func row(_ offer: AccessOffer) -> some View {
        let isTaken = !left.contains(offer.id)
        let row = offer.row
        return Button {
            if isTaken { left.insert(offer.id) } else { left.remove(offer.id) }
        } label: {
            HStack(alignment: .firstTextBaseline, spacing: 12) {
                Image(systemName: isTaken ? "checkmark.circle.fill" : "circle").foregroundStyle(Palette.ink)
                VStack(alignment: .leading, spacing: 2) {
                    Text(verbatim: row.name).foregroundStyle(Palette.ink)
                    Text(verbatim: AccessWords.capital(row.text)).font(.subheadline).foregroundStyle(Palette.muted)
                }
                .multilineTextAlignment(.leading)
                Spacer(minLength: 0)
            }
            .padding(.vertical, 8)
            .frame(minHeight: 52)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityElement(children: .ignore)
        .accessibilityLabel("\(row.name), \(AccessRows.aloud(row.text))")
        .accessibilityAddTraits(isTaken ? [.isButton, .isSelected] : .isButton)
    }
}
