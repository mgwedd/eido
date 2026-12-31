import SwiftUI

/// The frame of every editor on the owner's card: a title, Cancel and Save, and what went wrong.
private struct EditorFrame<Fields: View>: View {
    let title: String
    let model: YouModel
    /// True when it was saved, and the editor closes.
    let save: () async -> Bool
    @ViewBuilder let fields: Fields
    @Environment(\.dismiss) private var dismiss

    var body: some View {
        NavigationStack {
            Form {
                fields
                if let failure = model.failure { Section { ProblemNote(text: failure) } }
            }
            .navigationTitle(title)
            .navigationBarTitleDisplayMode(.inline)
            .solidBar(Color(uiColor: .systemGroupedBackground))
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("Cancel") { dismiss() } }
                ToolbarItem(placement: .confirmationAction) {
                    if model.isSaving {
                        ProgressView().accessibilityLabel("Saving")
                    } else {
                        Button("Save") { Task { if await save() { dismiss() } } }
                    }
                }
            }
        }
        .tint(Palette.ink)
        // Closing it halfway would hide whether the change was saved.
        .interactiveDismissDisabled(model.isSaving)
    }
}

/// Why one field was not accepted, right under it.
private struct FieldProblem: View {
    let model: YouModel
    let field: YouText.Field

    var body: some View {
        if let problem = model.problems[field] {
            Text(verbatim: problem).font(.subheadline).foregroundStyle(Palette.stopped)
        }
    }
}

struct YouEditor: View {
    let model: YouModel
    @State private var name: String
    @State private var zone: String
    @State private var signOff: String
    private let zones: [String]
    private let isNew: Bool

    init(model: YouModel, profile: OwnerProfile?) {
        self.model = model
        let zone = profile?.timezone ?? TimeZone.current.identifier
        isNew = profile == nil
        zones = YouText.zones(with: zone)
        _name = State(initialValue: profile?.displayName ?? "")
        _zone = State(initialValue: zone)
        _signOff = State(initialValue: profile?.signature ?? "")
    }

    var body: some View {
        EditorFrame(title: isNew ? "Set up your profile" : "You", model: model) {
            await model.save(name: name, zone: zone, signOff: signOff)
        } fields: {
            Section("Name") {
                TextField("Name", text: $name).textContentType(.name)
                FieldProblem(model: model, field: .name)
            }
            Section("Time zone") {
                Picker("Time zone", selection: $zone) {
                    ForEach(zones, id: \.self) { Text(verbatim: $0.replacingOccurrences(of: "_", with: " ")).tag($0) }
                }
                .pickerStyle(.navigationLink)
                FieldProblem(model: model, field: .zone)
            }
            Section {
                TextField("Sign-off", text: $signOff, axis: .vertical).lineLimit(3...10)
                FieldProblem(model: model, field: .signOff)
            } header: {
                Text("Sign-off")
            } footer: {
                Text("Added to the end of every draft eido writes for you.")
            }
        }
    }
}

struct AddressEditor: View {
    let model: YouModel
    let profile: OwnerProfile
    let index: Int?
    @State private var address: String
    @State private var isAsking = false
    @Environment(\.dismiss) private var dismiss

    init(model: YouModel, profile: OwnerProfile, index: Int?) {
        self.model = model
        self.profile = profile
        self.index = index
        let stored = index.flatMap { profile.addresses.indices.contains($0) ? profile.addresses[$0].address : nil }
        _address = State(initialValue: stored ?? "")
    }

    private var stored: String? {
        index.flatMap { profile.addresses.indices.contains($0) ? profile.addresses[$0].address : nil }
    }

    var body: some View {
        EditorFrame(title: index == nil ? "Add an address" : "Email address", model: model) {
            await model.save(address: address, at: index, in: profile)
        } fields: {
            Section {
                TextField("Email address", text: $address)
                    .keyboardType(.emailAddress)
                    .textContentType(.emailAddress)
                    .textInputAutocapitalization(.never)
                    .autocorrectionDisabled()
                FieldProblem(model: model, field: .address)
            }
            if let stored {
                Section {
                    Button("Remove this address", role: .destructive) { isAsking = true }
                        .disabled(model.isSaving)
                }
                .confirmationDialog(
                    "Remove this address?", isPresented: $isAsking, titleVisibility: .visible
                ) {
                    Button("Remove", role: .destructive) {
                        Task { if await model.remove(address: stored, from: profile) { dismiss() } }
                    }
                } message: {
                    Text("eido no longer counts it as yours.")
                }
            }
        }
    }
}

struct BusinessEditor: View {
    let model: YouModel
    let page: OwnerPage
    let business: Business?
    @State private var draft: YouModel.BusinessDraft
    @State private var isAsking = false
    @Environment(\.dismiss) private var dismiss

    init(model: YouModel, page: OwnerPage, business: Business?) {
        self.model = model
        self.page = page
        self.business = business
        var draft = YouModel.BusinessDraft()
        if let business {
            draft.id = business.id
            draft.name = business.name
            draft.tag = business.tag
            draft.accounts = Set(page.accounts.filter { $0.businessId == business.id }.map(\.id))
        }
        _draft = State(initialValue: draft)
    }

    var body: some View {
        EditorFrame(title: business == nil ? "Add a business" : "Business", model: model) {
            await model.save(draft, on: page) { id in draft.id = id }
        } fields: {
            about
            accounts
            if let business { removal(business) }
        }
    }

    @ViewBuilder
    private var about: some View {
        Section("Name") {
            TextField("Name", text: $draft.name)
            FieldProblem(model: model, field: .businessName)
        }
        Section {
            TextField("Tag", text: $draft.tag)
            FieldProblem(model: model, field: .tag)
        } header: {
            Text("Tag")
        } footer: {
            Text("The tag starts the title of every invitation for it.")
        }
        // The kind of a business can't change once it exists.
        if draft.id == nil {
            Section {
                Picker("Kind", selection: $draft.kind) {
                    ForEach(Business.Kind.allCases, id: \.self) { Text($0.title).tag($0) }
                }
            }
        }
    }

    private var accounts: some View {
        Section("Accounts") {
            if !page.accountsAreKnown {
                Text("The connected accounts could not be read.").foregroundStyle(Palette.muted)
            } else if page.accounts.isEmpty {
                Text("No connected accounts.").foregroundStyle(Palette.muted)
            }
            ForEach(page.accounts) { account in
                Toggle(isOn: belongs(account)) {
                    VStack(alignment: .leading, spacing: 2) {
                        Text(verbatim: account.accountRef)
                        Text(verbatim: owner(account) ?? account.label).font(.subheadline).foregroundStyle(Palette.muted)
                    }
                }
                // Darker than the form's own tint, which hides the white knob in the dark look.
                .tint(Palette.line)
                // An account belongs to one business: it is taken off there first.
                .disabled(owner(account) != nil)
            }
        }
    }

    private func belongs(_ account: OwnedAccount) -> Binding<Bool> {
        Binding(
            get: { draft.accounts.contains(account.id) },
            set: { isOn in
                if isOn { draft.accounts.insert(account.id) } else { draft.accounts.remove(account.id) }
            })
    }

    /// "Belongs to Harbor Books" when another business has it.
    private func owner(_ account: OwnedAccount) -> String? {
        guard let id = account.businessId, id != draft.id else { return nil }
        return "Belongs to \(page.businesses.first { $0.id == id }?.name ?? "another business")"
    }

    private func removal(_ business: Business) -> some View {
        Section {
            Button("Remove this business", role: .destructive) { isAsking = true }.disabled(model.isSaving)
        }
        .confirmationDialog("Remove this business?", isPresented: $isAsking, titleVisibility: .visible) {
            Button("Remove", role: .destructive) {
                Task { if await model.remove(business) { dismiss() } }
            }
        } message: {
            Text("This can't be undone. eido only removes one that nothing uses.")
        }
    }
}
