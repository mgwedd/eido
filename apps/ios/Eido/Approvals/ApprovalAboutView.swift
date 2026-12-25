import SwiftUI

/// What a proposal names only by id, as eido has it now. It says that it is not part of what is
/// approved, and stands apart from what is.
struct ApprovalFactsView: View {
    let facts: ApprovalFacts
    let read: (ApprovalReading) -> Void

    var body: some View {
        if !facts.isEmpty {
            VStack(alignment: .leading, spacing: 16) {
                Text("As eido has it now, not part of what you approve")
                    .font(.footnote)
                    .foregroundStyle(Palette.muted)
                ForEach(facts.parts) { part in
                    if let title = part.title {
                        Text(verbatim: title)
                            .foregroundStyle(Palette.ink)
                            .accessibilityAddTraits(.isHeader)
                    }
                    ApprovalFieldList(fields: part.fields, names: ApprovalNames(), read: read)
                }
                ForEach(facts.emails) { email in row(email) }
            }
            .multilineTextAlignment(.leading)
            .padding(16)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(Palette.well, in: RoundedRectangle(cornerRadius: 12))
        }
    }

    private func row(_ email: ApprovalFacts.Email) -> some View {
        VStack(alignment: .leading, spacing: 2) {
            Text(verbatim: email.subject).foregroundStyle(Palette.ink)
            Text(verbatim: email.sender).font(.subheadline).foregroundStyle(Palette.secondary)
            if let date = email.date { Text(verbatim: date).font(.subheadline).foregroundStyle(Palette.muted) }
        }
        .accessibilityElement(children: .combine)
    }
}

/// The gate's own sentences, right above the buttons: warnings first, then the rest, then why
/// Approve stays off or what has no name.
struct ApprovalNotesView: View {
    let facts: ApprovalFacts

    var body: some View {
        ForEach(facts.warnings, id: \.self) { text in line(text, isProblem: true) }
        ForEach(facts.notes, id: \.self) { text in line(text, isProblem: false) }
        if let held = facts.held {
            line("\(held) Approve stays off.", isProblem: true)
        } else if let missing = facts.missing {
            line(missing, isProblem: true)
        }
    }

    private func line(_ text: String, isProblem: Bool) -> some View {
        HStack(alignment: .firstTextBaseline, spacing: 10) {
            StateDot(state: isProblem ? .stopped : .waiting)
            Text(verbatim: text)
                .foregroundStyle(isProblem ? Palette.stopped : Palette.ink)
                .multilineTextAlignment(.leading)
                .fixedSize(horizontal: false, vertical: true)
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .accessibilityElement(children: .combine)
    }
}
