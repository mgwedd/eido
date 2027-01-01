import Foundation
import Observation

/// The owner's card: what core knows of them, and the edits the card makes one at a time.
@MainActor
@Observable
final class YouModel {
    let loader: Loader<OwnerPage>
    private(set) var isSaving = false
    /// Why the last change was not saved, by field where it was one field's.
    private(set) var problems: [YouText.Field: String] = [:]
    private(set) var failure: String?

    private let session: Session
    private var api: APIClient { session.core.api }

    init(session: Session) {
        self.session = session
        let core = session.core
        loader = session.loader { try await OwnerPage.read(core) }
    }

    /// An editor opened: nothing of the one before it stays on screen.
    func clear() {
        problems = [:]
        failure = nil
    }

    // MARK: You

    /// Every one of these answers true when it was saved, and the editor closes.
    func save(name: String, zone: String, signOff: String) async -> Bool {
        struct Change: Encodable, Sendable { let displayName, timezone, signature: String }
        return await save(YouText.problems(name: name, signOff: signOff)) { model in
            let _: OwnerProfile = try await model.api.change(
                .patch, "/api/core/profile",
                body: Change(displayName: YouText.trimmed(name), timezone: zone, signature: signOff))
        }
    }

    /// `index` is the address that is replaced. Nil adds one.
    func save(address: String, at index: Int?, in profile: OwnerProfile) async -> Bool {
        var addresses = profile.addresses
        let others = addresses.enumerated().filter { $0.offset != index }.map(\.element.address)
        let label = index.flatMap { addresses.indices.contains($0) ? addresses[$0].label : nil } ?? ""
        let entry = OwnerProfile.Address(address: YouText.trimmed(address), label: label)
        if let index, addresses.indices.contains(index) { addresses[index] = entry } else { addresses.append(entry) }
        let changed = addresses
        return await save(YouText.problems(address: address, others: others)) { model in
            try await model.store(changed)
        }
    }

    func remove(address: String, from profile: OwnerProfile) async -> Bool {
        let rest = profile.addresses.filter { $0.address != address }
        return await save([:]) { model in try await model.store(rest) }
    }

    private func store(_ addresses: [OwnerProfile.Address]) async throws {
        struct Change: Encodable, Sendable { let addresses: [OwnerProfile.Address] }
        let _: OwnerProfile = try await api.change(.patch, "/api/core/profile", body: Change(addresses: addresses))
    }

    // MARK: Businesses

    /// What the editor of one business holds.
    struct BusinessDraft: Equatable {
        /// The one that is edited. Set once a new one was created, so trying again edits that one.
        var id: String?
        var kind = Business.Kind.personal
        var name = ""
        var tag = ""
        var accounts: Set<OwnedAccount.ID> = []
    }

    /// Creates or changes the business, then moves its accounts. `draft.id` is set as soon as the
    /// business exists.
    func save(_ draft: BusinessDraft, on page: OwnerPage, created: @escaping @MainActor (String) -> Void) async -> Bool {
        await save(YouText.problems(businessName: draft.name, tag: draft.tag)) { model in
            let id = try await model.store(draft, on: page)
            if draft.id == nil { created(id) }
            for account in page.accounts where account.businessId == id && !draft.accounts.contains(account.id) {
                try await model.takeOff(account)
            }
            for account in page.accounts where account.businessId != id && draft.accounts.contains(account.id) {
                let assignment = AccountAssignment(connector: account.connector, accountRef: account.accountRef, entityId: id)
                let _: AccountAssignment = try await model.api.change(
                    .put, "/api/core/entity-assignments", body: assignment)
            }
        }
    }

    private func store(_ draft: BusinessDraft, on page: OwnerPage) async throws -> String {
        struct New: Encodable, Sendable { let kind, name, tag: String }
        struct Change: Encodable, Sendable { let name, tag: String }
        let name = YouText.trimmed(draft.name), tag = YouText.trimmed(draft.tag)
        guard let id = draft.id else {
            let made: Business = try await api.change(
                .post, "/api/core/entities", body: New(kind: draft.kind.rawValue, name: name, tag: tag))
            return made.id
        }
        if let stored = page.businesses.first(where: { $0.id == id }), stored.name == name, stored.tag == tag { return id }
        let _: Business = try await api.change(
            .patch, "/api/core/entities/\(CoreClient.encode(id))", body: Change(name: name, tag: tag))
        return id
    }

    /// One that belongs to nothing already is as it should be.
    private func takeOff(_ account: OwnedAccount) async throws {
        let query = "connector=\(CoreClient.encode(account.connector))&accountRef=\(CoreClient.encode(account.accountRef))"
        do {
            try await api.remove("/api/core/entity-assignments?\(query)")
        } catch let refusal as SettingsRefusal where refusal.code == "not_found" {
            return
        }
    }

    func remove(_ business: Business) async -> Bool {
        await save([:]) { model in
            try await model.api.remove("/api/core/entities/\(CoreClient.encode(business.id))")
        }
    }

    /// The business that accounts with none belong to. Nil clears it.
    func setDefault(_ id: String?) async {
        _ = await save([:]) { model in
            let saved: DefaultBusiness = try await model.api.change(
                .put, "/api/core/default-entity", body: DefaultBusiness(entityId: id))
            guard saved.entityId == id else { throw APIError.invalidResponse }
        }
    }

    // MARK: Saving

    /// Runs one change when nothing is wrong with what was typed. Whatever came of it, the card
    /// reads again, so it shows what core holds.
    private func save(
        _ found: [YouText.Field: String], _ change: @MainActor (YouModel) async throws -> Void
    ) async -> Bool {
        guard !isSaving else { return false }
        clear()
        guard found.isEmpty else {
            problems = found
            return false
        }
        isSaving = true
        defer { isSaving = false }
        do {
            try await change(self)
            session.changed()
            return true
        } catch {
            if let refusal = error as? SettingsRefusal {
                problems = YouText.problems(from: refusal)
                if refusal.status == 401 { _ = await session.refused() }
            }
            if problems.isEmpty { failure = YouText.notSaved(error) }
            session.changed()
            return false
        }
    }
}
