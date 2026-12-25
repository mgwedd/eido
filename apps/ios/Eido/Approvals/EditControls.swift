import SwiftUI

/// One field of the edit form: its name, its control, and what is wrong with it.
struct EditFieldView: View {
    let model: EditModel
    let field: EditField

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            if field.kind == .flag {
                Toggle(isOn: flag) { Text(field.label).foregroundStyle(Palette.ink) }
                    .tint(Palette.line)
                    .frame(minHeight: 44)
            } else {
                EditLabel(title: model.label(field), isChanged: model.isChanged(field))
                control
                UnseenNote(text: typed)
            }
            if let problem = model.problem(field) { ProblemNote(text: problem) }
        }
    }

    /// The words typed here, as they would be sent.
    private var typed: String {
        switch field.kind {
        case .text, .fileName, .block: model.value(field).text
        case .checklist: (model.rows[field.key] ?? []).map(\.text).joined(separator: "\n")
        default: ""
        }
    }

    @ViewBuilder
    private var control: some View {
        switch field.kind {
        case .text, .fileName: EditLine(model: model, field: field)
        case .block: EditBlock(model: model, field: field)
        case .addresses, .checklist: EditRowsView(model: model, field: field)
        case .tags: EditTagsView(model: model, field: field)
        case .time, .day: EditDateView(model: model, field: field)
        case .when: EditWhenView(model: model, field: field)
        case .choice(let source): EditChoiceView(model: model, field: field, source: source)
        case .domain:
            EditMenu(title: field.label, options: Self.domainOptions, selection: model.text(field))
        case .flag: EmptyView()
        }
    }

    private static let domainOptions = [
        EditChoices.Option(value: "business", label: "Business"), EditChoices.Option(value: "personal", label: "Personal"),
    ]

    private var flag: Binding<Bool> {
        Binding(get: { model.value(field).flag }, set: { model.set(field, to: .flag($0)) })
    }
}

/// Under a box that the owner types in, which can't show them: the lines that hold characters nobody
/// can see, with each written out.
struct UnseenNote: View {
    let text: String

    var body: some View {
        if let lines = ApprovalText.unseenLines(text) {
            let excerpt = ApprovalText.excerpt(lines)
            VStack(alignment: .leading, spacing: 4) {
                Text("Holds characters you can't see, marked here:").foregroundStyle(Palette.stopped)
                Text(verbatim: excerpt?.start ?? lines).foregroundStyle(Palette.ink)
                if let excerpt { Text("\(excerpt.left) more characters").foregroundStyle(Palette.muted) }
            }
            .font(.subheadline)
            .frame(maxWidth: .infinity, alignment: .leading)
            .accessibilityElement(children: .combine)
        }
    }
}

extension EditModel {
    /// A field's text, for a control that reads and writes it as it is.
    func text(_ field: EditField) -> Binding<String> {
        Binding(get: { self.value(field).text }, set: { self.set(field, to: .text($0)) })
    }
}

/// A field's name, and whether it was changed.
struct EditLabel: View {
    let title: String
    let isChanged: Bool

    var body: some View {
        HStack(alignment: .firstTextBaseline, spacing: 8) {
            Text(verbatim: ApprovalText.line(title)).font(.subheadline).foregroundStyle(Palette.muted)
            if isChanged { Text("Changed").font(.footnote.weight(.semibold)).foregroundStyle(Palette.secondary) }
        }
        .accessibilityElement(children: .combine)
    }
}

extension View {
    /// The box an edit control sits in.
    func editBox() -> some View {
        padding(.horizontal, 14)
            .padding(.vertical, 11)
            .frame(maxWidth: .infinity, minHeight: 44, alignment: .leading)
            .background(Palette.control, in: RoundedRectangle(cornerRadius: 12))
            .overlay { RoundedRectangle(cornerRadius: 12).strokeBorder(Palette.controlBorder) }
    }
}

/// One line of text, such as a subject. It wraps when it is long.
private struct EditLine: View {
    let model: EditModel
    let field: EditField

    var body: some View {
        TextField(
            field.isOptional ? field.blank : "",
            text: Binding(get: { model.value(field).text }, set: { model.setLine(field, $0) }), axis: .vertical
        )
        .foregroundStyle(Palette.ink)
        .textInputAutocapitalization(field.isFileName ? .never : .sentences)
        .autocorrectionDisabled(field.isFileName)
        .editBox()
        .accessibilityLabel(field.label)
    }
}

/// Long text, in an editor that grows with it.
private struct EditBlock: View {
    let model: EditModel
    let field: EditField

    var body: some View {
        let text = model.value(field).text
        // The same text, unseen, gives the editor its height: an editor has none of its own.
        Text(verbatim: "\(text)\n ")
            .padding(.vertical, 8)
            .padding(.horizontal, 5)
            .frame(maxWidth: .infinity, minHeight: 88, alignment: .topLeading)
            .opacity(0)
            .accessibilityHidden(true)
            .overlay {
                TextEditor(text: model.text(field))
                    .scrollDisabled(true)
                    .scrollContentBackground(.hidden)
                    .foregroundStyle(Palette.ink)
                    .accessibilityLabel(field.label)
            }
            .overlay(alignment: .topLeading) {
                if text.isEmpty, field.isOptional {
                    Text(field.blank)
                        .foregroundStyle(Palette.muted)
                        .padding(.vertical, 8)
                        .padding(.horizontal, 5)
                        .allowsHitTesting(false)
                        .accessibilityHidden(true)
                }
            }
            .padding(.horizontal, -5)
            .editBox()
    }
}

/// Addresses or checklist items, one to a row.
private struct EditRowsView: View {
    let model: EditModel
    let field: EditField
    @FocusState private var focus: Int?

    private var isAddresses: Bool { field.kind == .addresses }

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            ForEach(model.rows[field.key] ?? []) { row in
                HStack(spacing: 4) {
                    input(row)
                    Button("Remove \(row.text.isEmpty ? "empty row" : ApprovalText.line(row.text))", systemImage: "xmark") {
                        model.removeRow(field, row.id)
                    }
                    .labelStyle(.iconOnly)
                    .buttonStyle(.quiet)
                }
            }
            Button(isAddresses ? "Add address" : "Add item", systemImage: "plus") { focus = model.addRow(field) }
                .buttonStyle(.quiet)
        }
    }

    private func input(_ row: EditModel.Row) -> some View {
        TextField(isAddresses ? "name@example.com" : "", text: text(of: row.id), axis: .vertical)
            .focused($focus, equals: row.id)
            .foregroundStyle(Palette.ink)
            .keyboardType(isAddresses ? .emailAddress : .default)
            .textContentType(isAddresses ? .emailAddress : nil)
            .textInputAutocapitalization(isAddresses ? .never : .sentences)
            .autocorrectionDisabled(isAddresses)
            .editBox()
            .accessibilityLabel(isAddresses ? "\(field.label), address" : "\(field.label), item")
    }

    private func text(of id: Int) -> Binding<String> {
        Binding(
            get: { model.row(field, id) },
            set: { typed in
                if let next = model.setRow(field, id, typed) { focus = next }
            })
    }
}

/// The tags, each removable, with a field to add more.
private struct EditTagsView: View {
    @Bindable var model: EditModel
    let field: EditField

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            ForEach(model.value(field).list, id: \.self) { tag in
                HStack(spacing: 4) {
                    Text(verbatim: ApprovalText.line(tag)).foregroundStyle(Palette.ink).editBox()
                    Button("Remove \(ApprovalText.line(tag))", systemImage: "xmark") { model.removeTag(field, tag) }
                        .labelStyle(.iconOnly)
                        .buttonStyle(.quiet)
                }
            }
            HStack(spacing: 4) {
                TextField("New tag", text: $model.tagDraft)
                    .submitLabel(.done)
                    .onSubmit { model.addTags() }
                    .editBox()
                    .accessibilityLabel("New tag")
                Button("Add") { model.addTags() }
                    .buttonStyle(.quiet)
                    .disabled(model.newTags.isEmpty)
                    .accessibilityLabel("Add tag")
            }
        }
    }
}

/// A date, with a time unless the event lasts all day.
private struct EditDateView: View {
    let model: EditModel
    let field: EditField

    private var hasTime: Bool { field.kind == .time && !(model.isAllDay && field.bound != nil) }

    var body: some View {
        if model.value(field).text.isEmpty {
            Button(hasTime ? "Add a time" : "Add a day", systemImage: "plus") { model.startDate(field) }
                .buttonStyle(.quiet)
        } else {
            RowOrStack(spacing: 4, stackSpacing: 4) { picker; remove }
        }
    }

    private var picker: some View { EditDatePicker(model: model, field: field, hasTime: hasTime) }

    @ViewBuilder
    private var remove: some View {
        if field.isOptional {
            Button("Remove") { model.set(field, to: .text("")) }
                .buttonStyle(.quiet)
                .accessibilityLabel("Remove \(field.label.lowercased())")
        }
    }
}

private struct EditDatePicker: View {
    let model: EditModel
    let field: EditField
    let hasTime: Bool

    var body: some View {
        DatePicker(
            model.label(field),
            selection: Binding(get: { model.date(field) }, set: { model.setDate(field, $0) }),
            displayedComponents: hasTime ? [.date, .hourAndMinute] : [.date]
        )
        .labelsHidden()
        .frame(minHeight: 44)
    }
}

/// When a to-do comes up in Things.
private struct EditWhenView: View {
    let model: EditModel
    let field: EditField

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            EditMenu(
                title: field.label, options: model.whenOptions(field),
                selection: Binding(get: { model.when(field) }, set: { model.setWhen(field, $0) }))
            if model.when(field) == EditModel.someDay { EditDatePicker(model: model, field: field, hasTime: false) }
        }
    }
}

/// A calendar, list, folder or account, picked from what the Mac lists. Until that is read, and
/// when it can't be, the picker stays on the current one and the other fields work.
private struct EditChoiceView: View {
    let model: EditModel
    let field: EditField
    let source: EditField.Source

    var body: some View {
        let loader = model.choices[field.key]
        VStack(alignment: .leading, spacing: 8) {
            EditMenu(title: field.label, options: EditChoices.shown(for: field, loader?.value), selection: model.text(field))
                .disabled(loader?.value == nil)
            if let loader {
                if loader.problem != nil {
                    ProblemNote(
                        text: "The \(EditChoices.noun(source)) could not be loaded. This one is kept.",
                        action: ("Try again", { Task { await loader.refresh() } }))
                } else if loader.value == nil {
                    LoadingNote(isSlow: loader.isSlow)
                }
                if loader.value?.isPartial == true {
                    Text("Some folders are not listed.").font(.footnote).foregroundStyle(Palette.muted)
                }
            }
        }
        .task { await loader?.refresh() }
    }
}

/// A pull-down whose current choice wraps when it is long, as a mail address can be.
struct EditMenu: View {
    let title: String
    let options: [EditChoices.Option]
    @Binding var selection: String

    private var current: String { ApprovalText.line(options.first { $0.value == selection }?.label ?? selection) }

    var body: some View {
        Menu {
            Picker(title, selection: $selection) {
                ForEach(options) { option in Text(verbatim: ApprovalText.line(option.label)).tag(option.value) }
            }
            .pickerStyle(.inline)
        } label: {
            HStack(spacing: 8) {
                Text(verbatim: current).foregroundStyle(Palette.ink).multilineTextAlignment(.leading)
                Spacer(minLength: 0)
                Image(systemName: "chevron.up.chevron.down").font(.footnote).foregroundStyle(Palette.muted)
            }
            .editBox()
        }
        .buttonStyle(.plain)
        .accessibilityLabel(title)
        .accessibilityValue(current)
    }
}
