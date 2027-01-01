import SwiftUI

/// Where an answer, an email, a to-do or an event is written away from the Mac. Keeping it sends
/// nothing: it goes to the Mac when the two meet, and waits there for a yes like any other proposal.
struct AwayWritingView: View {
    @Bindable var writing: AwayWriting
    let away: AwayModel
    @State private var asksToDrop = false
    @FocusState private var isInText: Bool
    @Environment(\.dismiss) private var dismiss

    var body: some View {
        NavigationStack {
            ReadingPage(place: "form") {
                VStack(alignment: .leading, spacing: 20) { fields }
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .disabled(writing.isKeeping)
            } foot: {
                foot
            }
            .scrollDismissesKeyboard(.interactively)
            .background(Palette.background)
            .demoMark(away.isDemo)
            .navigationTitle(title)
            .navigationBarTitleDisplayMode(.inline)
            .solidBar()
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("Cancel") { if hasWork { asksToDrop = true } else { dismiss() } }
                }
            }
        }
        .tint(Palette.ink)
        .interactiveDismissDisabled(hasWork)
        .confirmationDialog("Drop what you wrote?", isPresented: $asksToDrop, titleVisibility: .visible) {
            Button("Drop it", role: .destructive) { dismiss() }
            Button("Keep writing", role: .cancel) {}
        }
        .onChange(of: writing.problem) { _, problem in
            if let problem { AccessibilityNotification.Announcement(problem).post() }
        }
        .task {
            // The one thing to do in an answer is to write it.
            if case .reply = writing.kind { isInText = true }
        }
    }

    private var hasWork: Bool { !writing.isEmpty || writing.isKeeping }

    private var title: String {
        switch writing.kind {
        case .reply: "Reply"
        case .email: writing.entry == nil ? "New email" : "Email"
        case .todo: writing.entry == nil ? "New to-do" : "To-do"
        case .event: writing.entry == nil ? "New event" : "Event"
        }
    }

    // MARK: - The fields

    @ViewBuilder
    private var fields: some View {
        switch writing.kind {
        case .reply(_, let about):
            if let about {
                VStack(alignment: .leading, spacing: 2) {
                    Text("In answer to").font(.subheadline).foregroundStyle(Palette.muted)
                    Text(verbatim: ApprovalText.line(about)).foregroundStyle(Palette.ink)
                }
                .accessibilityElement(children: .combine)
            }
            block("Your answer", $writing.text)
        case .email:
            line("To", $writing.to, isAddress: true)
            line("Cc", $writing.cc, isAddress: true)
            line("Subject", $writing.title)
            block("Text", $writing.text)
        case .todo:
            line("Title", $writing.title)
            whenField
            deadline
            block("Notes", $writing.text)
        case .event:
            line("Title", $writing.title)
            Toggle(isOn: $writing.isAllDay) { Text("All day").foregroundStyle(Palette.ink) }
                .tint(Palette.line)
                .frame(minHeight: 44)
            date("Starts", $writing.start, hasTime: !writing.isAllDay)
            date("Ends", $writing.end, hasTime: !writing.isAllDay)
            line("Where", $writing.place)
            block("Notes", $writing.text)
        }
    }

    private func label(_ title: String) -> some View {
        Text(verbatim: title).font(.subheadline).foregroundStyle(Palette.muted).accessibilityHidden(true)
    }

    private func line(_ title: String, _ text: Binding<String>, isAddress: Bool = false) -> some View {
        VStack(alignment: .leading, spacing: 8) {
            label(title)
            TextField(isAddress ? "name@example.com" : "", text: text, axis: .vertical)
                .foregroundStyle(Palette.ink)
                .keyboardType(isAddress ? .emailAddress : .default)
                .textContentType(isAddress ? .emailAddress : nil)
                .textInputAutocapitalization(isAddress ? .never : .sentences)
                .autocorrectionDisabled(isAddress)
                .editBox()
                .accessibilityLabel(title)
        }
    }

    private func block(_ title: String, _ text: Binding<String>) -> some View {
        VStack(alignment: .leading, spacing: 8) {
            label(title)
            TextField("", text: text, axis: .vertical)
                .lineLimit(5...)
                .foregroundStyle(Palette.ink)
                .focused($isInText)
                .editBox()
                .accessibilityLabel(title)
        }
    }

    private func date(_ title: String, _ date: Binding<Date>, hasTime: Bool) -> some View {
        Stacked {
            Text(verbatim: title).foregroundStyle(Palette.ink).accessibilityHidden(true)
        } control: {
            DatePicker(title, selection: date, displayedComponents: hasTime ? [.date, .hourAndMinute] : [.date])
                .labelsHidden()
                .frame(minHeight: 44)
        }
    }

    // MARK: - A to-do

    private enum When: String, CaseIterable {
        case inbox, today, evening, day, anytime, someday

        var title: String {
            switch self {
            case .inbox: "Inbox"
            case .today: "Today"
            case .evening: "This evening"
            case .day: "On a day"
            case .anytime: "Anytime"
            case .someday: "Someday"
            }
        }
    }

    private var when: Binding<String> {
        Binding(get: {
            switch writing.when {
            case nil: When.inbox.rawValue
            case .today: When.today.rawValue
            case .evening: When.evening.rawValue
            case .anytime: When.anytime.rawValue
            case .someday: When.someday.rawValue
            case .day: When.day.rawValue
            }
        }, set: { chosen in
            writing.when = switch When(rawValue: chosen) {
            case .today: .today
            case .evening: .evening
            case .anytime: .anytime
            case .someday: .someday
            case .day: .day(tomorrow)
            case .inbox, nil: nil
            }
        })
    }

    private var tomorrow: Date { Calendar.current.date(byAdding: .day, value: 1, to: Date()) ?? Date() }

    private var whenField: some View {
        VStack(alignment: .leading, spacing: 8) {
            label("When")
            EditMenu(
                title: "When", options: When.allCases.map { EditChoices.Option(value: $0.rawValue, label: $0.title) },
                selection: when)
            if case .day(let day) = writing.when {
                date("Day", Binding(get: { day }, set: { writing.when = .day($0) }), hasTime: false)
            }
        }
    }

    @ViewBuilder
    private var deadline: some View {
        if let day = writing.deadline {
            RowOrStack(spacing: 4, stackSpacing: 4) {
                date("Due", Binding(get: { day }, set: { writing.deadline = $0 }), hasTime: false)
                Button("Remove") { writing.deadline = nil }.buttonStyle(.quiet).accessibilityLabel("Remove the due date")
            }
        } else {
            Button("Add a due date", systemImage: "plus") { writing.deadline = tomorrow }
                .buttonStyle(.quiet)
                .padding(.leading, -10)
        }
    }

    // MARK: - The foot

    private var foot: some View {
        VStack(alignment: .leading, spacing: 8) {
            if let problem = writing.problem {
                ProblemNote(text: problem)
            } else if let missing = writing.missing {
                Text(verbatim: missing).font(.subheadline).foregroundStyle(Palette.waiting)
            }
            WorkButton(title: "Keep it for your Mac", isWorking: writing.isKeeping, style: .primaryWide) {
                Task { await keep() }
            }
            .tint(Palette.background)
            .disabled(!writing.isComplete || writing.isKeeping)
            HStack(spacing: 2) {
                Text("Nothing is sent from here.").font(.footnote).foregroundStyle(Palette.muted)
                Tip(about: "About what becomes of it",
                    text: "When this iPhone and your Mac meet, eido proposes it there, and it waits for your yes. \(PocketWords.staysHere)")
            }
        }
        .padding(.horizontal, 20)
        .padding(.vertical, 12)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(Palette.background)
        .overlay(alignment: .top) { Rectangle().fill(Palette.border).frame(height: 1).accessibilityHidden(true) }
    }

    private func keep() async {
        guard await writing.keep(in: away.pocket) else { return }
        AccessibilityNotification.Announcement("Kept on this iPhone").post()
        dismiss()
        if away.isMacThere { await away.send() }
    }
}
