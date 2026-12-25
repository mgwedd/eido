import Foundation
import Observation

/// Transactions and bank accounts, read only.
@MainActor
@Observable
final class MoneyModel {
    struct Bank: Equatable, Sendable {
        let isConnected: Bool
        let accounts: [BankAccount]
    }

    /// Every account that has transactions, as the last page named them.
    @MainActor
    @Observable
    fileprivate final class Choices {
        var accounts: [BankTransaction.Named] = []
    }

    /// Only this account's transactions. Nil: every account's.
    var account: String? {
        didSet {
            guard account != oldValue else { return }
            list = Self.list(of: core, account: account, choices: known, onRefused: onRefused)
        }
    }
    private(set) var list: PagedList<BankTransaction>
    let bank: Loader<Bank>

    private let known: Choices
    private let core: CoreClient
    private let onRefused: @MainActor () async -> Bool

    init(core: CoreClient, account: String? = nil, onRefused: @escaping @MainActor () async -> Bool) {
        let choices = Choices()
        self.core = core
        self.onRefused = onRefused
        known = choices
        list = Self.list(of: core, account: account, choices: choices, onRefused: onRefused)
        bank = Loader(onRefused: onRefused) {
            let accounts = try await core.bankAccounts()
            return Bank(isConnected: accounts != nil, accounts: accounts ?? [])
        }
        self.account = account
    }

    /// The accounts to choose from. With one there is nothing to choose.
    var choices: [BankTransaction.Named] { known.accounts.count > 1 ? known.accounts : [] }

    /// What an empty list means: no bank yet, nothing in this account, or nothing yet.
    var emptyText: String {
        if account != nil { return "No transactions in this account." }
        return needsBank ? "No bank is connected." : "No transactions yet."
    }

    /// True once it is known that no bank is connected.
    var needsBank: Bool { account == nil && bank.value?.isConnected == false }

    private static func list(
        of core: CoreClient, account: String?, choices: Choices, onRefused: @escaping @MainActor () async -> Bool
    ) -> PagedList<BankTransaction> {
        PagedList(onRefused: onRefused) { offset, limit in
            let answer = try await core.transactions(account: account, offset: offset, limit: limit)
            choices.accounts = answer.accounts
            return answer.page
        }
    }
}

/// The words of the money card.
enum MoneyText {
    /// An account or a transaction as the bank names it. Whoever was paid can choose the words.
    static func name(_ text: String) -> String { ApprovalText.line(text) }

    /// "Dec 5, Checking", then whose it is when the list holds more than one person's or company's,
    /// and the bill it paid.
    static func detail(
        of row: BankTransaction, namesEntity: Bool, now: Date = Date(), locale: Locale = .current
    ) -> String {
        let day = LibraryDate.posted(row.postedAt, now: now, locale: locale)
        return [day, row.account.name, namesEntity ? row.entity.name : nil, row.linkedObligation?.action]
            .compactMap { $0 }.filter { !$0.isEmpty }.map(ApprovalText.line).joined(separator: ", ")
    }

    static func namesEntity(in rows: [BankTransaction]) -> Bool { Set(rows.map(\.entity.id)).count > 1 }

    static func balance(of account: BankAccount, locale: Locale = .current) -> String {
        guard let cents = account.balanceCents else { return "Not known" }
        let amount = LibraryMoney.plain(minor: cents, currency: account.currency, locale: locale)
        return cents < 0 ? "\u{2212}\(amount)" : amount
    }

    static func detail(
        of account: BankAccount, now: Date = Date(), locale: Locale = .current, timeZone: TimeZone = .current
    ) -> String {
        if account.entityId == nil { return "Choose whose it is. Until then its transactions are not kept." }
        if account.backfillPending { return "Older transactions are still being read" }
        return LibraryDate.day(account.balanceAt, now: now, locale: locale, timeZone: timeZone)
            .map { "Balance on \($0)" } ?? ""
    }
}
