import SwiftUI

/// The owner's name, sign-off, time zone and addresses, their businesses, and which account
/// belongs to which.
struct YouCard: View {
    let session: Session
    @State private var model: YouModel
    @State private var editing: Editor?

    /// What is open for editing, one at a time.
    enum Editor: Identifiable, Equatable {
        case you
        /// The address at this place in the list. Nil adds one.
        case address(Int?)
        /// Nil adds a business.
        case business(Business?)

        var id: String {
            switch self {
            case .you: "you"
            case .address(let index): "address \(index ?? -1)"
            case .business(let business): "business \(business?.id ?? "")"
            }
        }
    }

    init(session: Session) {
        self.session = session
        _model = State(initialValue: YouModel(session: session))
    }

    var body: some View {
        Loaded(loader: model.loader) { page in
            VStack(alignment: .leading, spacing: 20) {
                you(page)
                if let profile = page.profile { addresses(profile) }
                businesses(page)
                if editing == nil, let failure = model.failure { ProblemNote(text: failure) }
            }
        }
        .reads(model.loader, in: session)
        .sheet(item: $editing) { editor in
            if let page = model.loader.value { sheet(editor, page) }
        }
    }

    @ViewBuilder
    private func sheet(_ editor: Editor, _ page: OwnerPage) -> some View {
        switch editor {
        case .you: YouEditor(model: model, profile: page.profile)
        case .address(let index):
            if let profile = page.profile { AddressEditor(model: model, profile: profile, index: index) }
        case .business(let business): BusinessEditor(model: model, page: page, business: business)
        }
    }

    private func edit(_ editor: Editor) {
        model.clear()
        editing = editor
    }

    // MARK: You

    private func you(_ page: OwnerPage) -> some View {
        VStack(alignment: .leading, spacing: 10) {
            if let profile = page.profile {
                ThingRows {
                    SettingRow(title: "Name", value: profile.displayName)
                    SettingRow(title: "Sign-off", value: profile.signature.isEmpty ? "None" : profile.signature,
                               tip: "Added to the end of every draft eido writes for you.")
                    SettingRow(title: "Time zone", value: profile.timezone.replacingOccurrences(of: "_", with: " "))
                }
            } else {
                Text("Add your name and time zone.").foregroundStyle(Palette.ink)
            }
            Button(page.profile == nil ? "Set up" : "Edit") { edit(.you) }
                .buttonStyle(.outline)
                .accessibilityLabel(page.profile == nil ? "Set up your profile" : "Edit your name, sign-off and time zone")
            ThingRows {
                if let accounts = page.sendsFrom, !accounts.isEmpty {
                    ForEach(accounts) { account in
                        sender(account.title, detail: account.detail, opens: account.waits)
                    }
                } else {
                    let isUnknown = page.sendsFrom == nil
                    sender(
                        isUnknown ? "Could not check what sends your email" : "No account sends your email", opens: true)
                }
            }
        }
    }

    /// One line on what sends email. It opens the connections where something is left to do there.
    private func sender(_ title: String, detail: String? = nil, opens: Bool) -> some View {
        ThingRow(
            title: title, detail: detail, opens: opens,
            action: opens ? { session.chat.show(ThingRef(.connections)) } : nil
        ) {
            Image(systemName: "paperplane").foregroundStyle(Palette.muted).accessibilityHidden(true)
        }
    }

    // MARK: Addresses

    private func addresses(_ profile: OwnerProfile) -> some View {
        VStack(alignment: .leading, spacing: 6) {
            SettingHeader(title: "Your email addresses", tip: "eido reads and drafts for these addresses.")
            ThingRows {
                ForEach(Array(profile.addresses.enumerated()), id: \.element.address) { index, entry in
                    ThingRow(title: entry.address, opens: true, action: { edit(.address(index)) }) {
                        Image(systemName: "envelope").foregroundStyle(Palette.muted).accessibilityHidden(true)
                    }
                }
            }
            // Core keeps at most ten.
            if profile.addresses.count < 10 {
                Button("Add an address") { edit(.address(nil)) }.buttonStyle(.outline)
            }
        }
    }

    // MARK: Businesses

    private func businesses(_ page: OwnerPage) -> some View {
        VStack(alignment: .leading, spacing: 6) {
            SettingHeader(
                title: "Businesses", tip: "Mail, papers and bills are filed under one of these: yourself, a property or a company.")
            ThingRows {
                ForEach(page.businesses) { business in
                    ThingRow(title: business.name, detail: detail(business, page), opens: true,
                             action: { edit(.business(business)) }) {
                        Image(systemName: symbol(business)).foregroundStyle(Palette.muted).accessibilityHidden(true)
                    }
                }
            }
            if !page.businesses.isEmpty { standard(page) }
            let loose = page.accounts.filter { $0.businessId == nil }
            if !loose.isEmpty {
                Text(verbatim: "In no business: \(loose.map(\.accountRef).joined(separator: ", "))").modifier(Aside())
            }
            if !page.accountsAreKnown { Text("The connected accounts could not be read.").modifier(Aside()) }
            Button("Add a business") { edit(.business(nil)) }.buttonStyle(.outline)
        }
    }

    private func detail(_ business: Business, _ page: OwnerPage) -> String {
        let accounts = page.accounts.filter { $0.businessId == business.id }.map(\.accountRef)
        return ([business.tag] + accounts).joined(separator: ", ")
    }

    private func symbol(_ business: Business) -> String {
        switch Business.Kind(rawValue: business.kind) {
        case .personal?: "person"
        case .property?: "house"
        case .company?: "building.2"
        case nil: "square.dashed"
        }
    }

    /// The business of accounts that have none.
    @ViewBuilder
    private func standard(_ page: OwnerPage) -> some View {
        if let standard = page.defaultBusiness {
            let choice = Binding<String?>(
                get: { standard.entityId }, set: { id in Task { await model.setDefault(id) } })
            Stacked {
                Text("For accounts with no business").foregroundStyle(Palette.ink)
            } control: {
                Picker("For accounts with no business", selection: choice) {
                    Text("None").tag(String?.none)
                    ForEach(page.businesses) { Text(verbatim: $0.name).tag(String?.some($0.id)) }
                }
                .labelsHidden()
                .disabled(model.isSaving)
            }
        }
    }
}

/// A name and its value, side by side when they fit and stacked when they don't.
struct SettingRow: View {
    let title: String
    let value: String
    var tip: String?

    var body: some View {
        HStack(alignment: .center, spacing: 4) {
            Stacked {
                Text(title).foregroundStyle(Palette.ink)
            } control: {
                Text(verbatim: value).foregroundStyle(Palette.muted)
            }
            .accessibilityElement(children: .combine)
            if let tip { Tip(about: "About \(title.lowercased())", text: tip) }
        }
    }
}

/// Words on the left and something on the right, or one under the other at large text sizes.
struct Stacked<Words: View, Control: View>: View {
    @ViewBuilder let words: Words
    @ViewBuilder let control: Control

    var body: some View {
        ViewThatFits(in: .horizontal) {
            HStack(spacing: 12) {
                words
                Spacer(minLength: 12)
                control
            }
            VStack(alignment: .leading, spacing: 4) {
                words
                control
            }
            .frame(maxWidth: .infinity, alignment: .leading)
        }
        .padding(.vertical, 8)
        .frame(minHeight: 52)
    }
}

/// A small heading inside a card, with its explanation behind a mark.
struct SettingHeader: View {
    let title: String
    var tip: String?

    var body: some View {
        HStack(spacing: 2) {
            Text(title).font(.headline).foregroundStyle(Palette.ink).accessibilityAddTraits(.isHeader)
            if let tip { Tip(about: "About \(title.lowercased())", text: tip) }
        }
    }
}
