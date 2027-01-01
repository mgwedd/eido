import SwiftUI

/// Bank accounts and what went in and out of them.
struct MoneyCard: View {
    let session: Session
    let size: ThingSize
    @State private var model: MoneyModel

    private struct ReadKey: Equatable {
        let revision: Int
        let account: String?
    }

    init(session: Session, account: String?, size: ThingSize) {
        self.session = session
        self.size = size
        _model = State(initialValue: MoneyModel(core: session.core, account: account, onRefused: session.refused))
    }

    var body: some View {
        let trouble = LoadTrouble([(list.problem, list.readAt), (model.bank.problem, model.bank.readAt)])
        VStack(alignment: .leading, spacing: 18) {
            // Over the balances, so nobody reads one before they learn that it is old.
            if let trouble {
                TroubleNote(
                    trouble: trouble, isReading: list.isLoading || model.bank.isLoading, again: { readAgain() })
            }
            accounts
            VStack(alignment: .leading, spacing: 8) {
                if !model.choices.isEmpty { choice }
                if list.value != nil {
                    rows
                } else if trouble == nil {
                    LoadingRows(count: 5, isSlow: list.isSlow)
                }
            }
        }
        .settles(on: [model.bank.value == nil, list.value == nil, trouble == nil])
        .reads(model.bank, in: session)
        .task(id: ReadKey(revision: session.revision, account: model.account)) { await model.list.refresh() }
    }

    private var list: Loader<ListPage<BankTransaction>> { model.list.loader }

    private func readAgain() {
        Task { await model.bank.refresh() }
        Task { await model.list.refresh() }
    }

    @ViewBuilder
    private var accounts: some View {
        if let bank = model.bank.value, !bank.accounts.isEmpty {
            ThingRows { ForEach(bank.accounts) { AccountRow(account: $0, connect: { connect() }) } }
        }
    }

    private var choice: some View {
        @Bindable var model = model
        return Picker("Account", selection: $model.account) {
            Text("All accounts").tag(String?.none)
            ForEach(model.choices) { account in
                Text(verbatim: MoneyText.name(account.name)).tag(String?.some(account.id))
            }
        }
        .pickerStyle(.menu)
        .tint(Palette.ink)
        .frame(minHeight: 44)
    }

    @ViewBuilder
    private var rows: some View {
        let transactions = model.list.items
        if transactions.isEmpty {
            EmptyNote(text: model.emptyText)
            if model.needsBank { Button("Connect a bank", action: connect).buttonStyle(.primary) }
        } else {
            let namesEntity = MoneyText.namesEntity(in: transactions)
            ThingRows {
                ForEach(model.list.rows(at: size)) { row in
                    TransactionRow(row: row, namesEntity: namesEntity, session: session)
                }
            }
            MoreRows(list: model.list, size: size) {
                session.chat.show(ThingRef(.money, model.account.map { ["account": $0] } ?? [:]))
            }
        }
    }

    private func connect() { session.chat.show(ThingRef(.connections, ["connector": "simplefin"])) }
}

/// Words on the left and an amount on the right, or under them at the largest text sizes.
private struct AmountLine: View {
    let title: String
    let detail: String
    var detailColor: Color = Palette.muted
    let amount: String
    let spokenAmount: String
    @Environment(\.dynamicTypeSize) private var typeSize

    var body: some View {
        let layout = typeSize.isAccessibilitySize
            ? AnyLayout(VStackLayout(alignment: .leading, spacing: 4))
            : AnyLayout(HStackLayout(alignment: .firstTextBaseline, spacing: 12))
        layout {
            VStack(alignment: .leading, spacing: 2) {
                Text(verbatim: title).foregroundStyle(Palette.ink)
                if !detail.isEmpty {
                    Text(verbatim: detail).font(.subheadline).foregroundStyle(detailColor)
                }
            }
            .multilineTextAlignment(.leading)
            .frame(maxWidth: .infinity, alignment: .leading)
            Text(verbatim: amount).monospacedDigit().foregroundStyle(Palette.ink)
        }
        .padding(.vertical, 8)
        .frame(minHeight: 52)
        .contentShape(Rectangle())
        .accessibilityElement(children: .ignore)
        .accessibilityLabel([title, spokenAmount, detail].filter { !$0.isEmpty }.joined(separator: ", "))
    }
}

private struct AccountRow: View {
    let account: BankAccount
    let connect: () -> Void

    var body: some View {
        if account.entityId == nil {
            Button(action: connect) { line }.buttonStyle(.press)
        } else {
            line
        }
    }

    private var line: some View {
        AmountLine(
            title: MoneyText.name(account.name), detail: MoneyText.detail(of: account),
            detailColor: account.entityId == nil ? Palette.waiting : Palette.muted,
            amount: MoneyText.balance(of: account), spokenAmount: "balance \(MoneyText.balance(of: account))")
    }
}

/// One transaction. One that paid a bill opens that bill.
private struct TransactionRow: View {
    let row: BankTransaction
    let namesEntity: Bool
    let session: Session

    var body: some View {
        if let bill = row.linkedObligation {
            Button { session.chat.show(ThingRef(.bills, ["obligation": "\(bill.id)"])) } label: { line }
                .buttonStyle(.press)
                .accessibilityHint("Opens the bill it paid")
        } else {
            line
        }
    }

    private var line: some View {
        AmountLine(
            title: MoneyText.name(row.description), detail: MoneyText.detail(of: row, namesEntity: namesEntity),
            amount: LibraryMoney.signed(minor: row.amountCents, currency: row.currency),
            spokenAmount: LibraryMoney.spoken(minor: row.amountCents, currency: row.currency))
    }
}
