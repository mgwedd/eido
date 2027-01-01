import SwiftUI
import UIKit

/// The talk button in the composer: Talk when the loop is idle, Stop at every other point.
struct VoiceButton: View {
    let voice: VoiceLoop

    var body: some View {
        Button {
            Task { await voice.toggle() }
        } label: {
            ComposerMark(symbol: voice.isActive ? "waveform" : "mic", isFilled: voice.isActive)
        }
        .buttonStyle(.press)
        .accessibilityLabel(voice.isActive ? "Stop talking" : "Talk")
        .accessibilityShowsLargeContentViewer {
            Label(voice.isActive ? "Stop talking" : "Talk", systemImage: voice.isActive ? "waveform" : "mic")
        }
    }
}

/// What the loop is doing, or why voice cannot run, above the composer.
struct VoiceStatus: View {
    let voice: VoiceLoop
    @Environment(\.openURL) private var openURL

    var body: some View {
        if let notice = voice.notice {
            VStack(alignment: .leading, spacing: 8) {
                Text(Self.message(notice)).foregroundStyle(Palette.stopped)
                if notice.canOpenSettings {
                    Button("Open Settings") {
                        if let url = URL(string: UIApplication.openSettingsURLString) { openURL(url) }
                    }
                    .buttonStyle(.outline)
                }
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            .padding(.horizontal, 16)
            .padding(.vertical, 4)
        } else if voice.isActive {
            HStack(spacing: 10) {
                if voice.state == .thinking { WorkingMark() }
                Text(Self.label(voice.state, hearsOverSpeech: voice.hearsOverSpeech))
                    .foregroundStyle(Palette.ink)
                    // Of a long question the newest words show. The chat has all of it once it is asked.
                    .lineLimit(isHearing ? 3 : nil)
                    .truncationMode(.head)
                Spacer(minLength: 0)
                // Its words end where the composer does.
                Button("Stop", action: voice.stop).buttonStyle(.quiet).padding(.trailing, -10)
            }
            .accessibilityElement(children: .combine)
            .padding(.horizontal, 16)
            .padding(.vertical, 4)
        }
    }

    private var isHearing: Bool { if case .listening = voice.state { true } else { false } }

    static func label(_ state: VoiceState, hearsOverSpeech: Bool) -> String {
        switch state {
        case .idle: ""
        case .listening(let heard): heard.isEmpty ? "Listening…" : heard
        case .thinking: "Thinking…"
        case .speaking: hearsOverSpeech ? "Speaking. Talk to interrupt." : "Speaking. Then it's your turn."
        }
    }

    static func message(_ notice: VoiceNotice) -> String {
        switch notice {
        case .microphoneDenied: "eido needs the microphone to hear you. Allow it in Settings."
        case .speechDenied: "eido needs speech recognition to understand you. Allow it in Settings."
        case .speechRestricted: "Speech recognition is turned off on this iPhone."
        case .onDeviceUnavailable: "On-device speech recognition is not available for your language. eido never sends your voice off the iPhone."
        case .recognitionFailed: "Speech recognition stopped. Tap Talk to start again."
        case .microphoneUnavailable: "The microphone isn't available right now. If a call or another app is using it, end that and tap Talk again."
        case .interrupted: "Another app or a call took the microphone. Tap Talk to start again."
        case .questionTooLong: "That question was too long. Tap Talk and ask it shorter."
        }
    }
}
