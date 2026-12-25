import SwiftUI

struct UnlockView: View {
    let model: AppModel
    @Environment(AwayModel.self) private var away: AwayModel?

    var body: some View {
        FootedPage(anchor: .center) {
            VStack(spacing: 16) {
                RingMark().padding(.bottom, 8)
                if let notice = model.lockNotice, let message = Self.message(notice) {
                    Text(message).foregroundStyle(Self.isProblem(notice) ? Palette.stopped : Palette.secondary)
                }
                if let copy {
                    Text(verbatim: "There is a copy on this iPhone. \(PocketWords.age(copy.made)).")
                        .foregroundStyle(Palette.ink)
                } else if let shut { Text(verbatim: shut).foregroundStyle(Palette.secondary) }
                if copy != nil, let trouble = away?.trouble { Text(verbatim: trouble).foregroundStyle(Palette.secondary) }
                // Which Mac could not be reached.
                if model.lockNotice == .offline, let origin = model.origin {
                    Text(verbatim: origin.string).font(.footnote).foregroundStyle(Palette.muted)
                }
                if model.isKeyRefused { Text(Self.keyRefused).foregroundStyle(Palette.ink) }
            }
            .multilineTextAlignment(.center)
        } foot: {
            if let copy {
                SetupButton(title: "Open the copy with \(Biometry.here.name)", isWorking: copy.isOpening, model: model) {
                    Task { await away?.open(.macIsAway) }
                }
                .disabled(copy.isOpening)
                SetupButton(title: "Try your Mac again", isWorking: model.isBusy, isMain: false, symbol: nil, model: model) {
                    Task { await model.unlock() }
                }
            } else {
                SetupButton(title: "Unlock with \(Biometry.here.name)", isWorking: model.isBusy, model: model) {
                    Task { await model.unlock() }
                }
            }
            if model.isKeyRefused {
                Button("Set up this iPhone again", action: model.setUpAgain)
                    .buttonStyle(.outlineWide)
                    .disabled(model.isBusy)
            }
        }
        .onChange(of: model.lockNotice) { _, notice in
            if let said = Self.message(notice) { AccessibilityNotification.Announcement(said).post() }
        }
    }

    /// The Mac does not answer, so the copy is what one Face ID opens.
    private var copy: (made: Date, isOpening: Bool)? {
        guard Self.isUnreachable(model.lockNotice), let away, away.canStandIn, let made = away.pocket.builtAt else { return nil }
        return (made, away.pocket.isBusy)
    }

    /// Why the copy that is here does not open while the Mac is away.
    private var shut: String? {
        guard Self.isUnreachable(model.lockNotice), let pocket = away?.pocket, pocket.standing == .on || pocket.standing == .lost
        else { return nil }
        return pocket.door.flatMap { PocketWords.trouble($0) }
    }

    static func isUnreachable(_ notice: LockNotice?) -> Bool { notice == .offline || notice == .waiting }

    static let keyRefused =
        "Your Mac did not accept this iPhone's key. Update eido on your Mac first if you just updated this app. If that does not help, set this iPhone up again with a new code from your Mac. The new key replaces this one."

    static func message(_ notice: LockNotice?) -> String? {
        switch notice {
        case nil: nil
        case .waiting: "Waiting for your Mac to answer"
        case .sessionEnded: "Your session ended. Unlock to continue."
        case .cancelled: "\(Biometry.here.name) was cancelled. eido is still locked."
        case .biometryFailed: "\(Biometry.here.name) did not match. eido is still locked."
        case .offline: "Can't reach eido. Check that Tailscale is connected."
        case .failed: "Couldn't unlock. Try again."
        }
    }

    /// A session that ran out and a Face ID the owner turned away are nothing gone wrong.
    static func isProblem(_ notice: LockNotice) -> Bool {
        switch notice {
        case .waiting, .sessionEnded, .cancelled: false
        case .biometryFailed, .offline, .failed: true
        }
    }
}
