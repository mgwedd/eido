import SwiftUI
import UIKit

/// The talk button in the composer: Talk when the loop is idle, Stop at every other point.
struct VoiceButton: View {
    let voice: VoiceLoop

    var body: some View {
        Button {
            Task { await voice.toggle() }
        } label: {
            Image(systemName: voice.isActive ? "waveform" : "mic")
                .font(.body.weight(.medium))
                .foregroundStyle(voice.isActive ? Palette.background : Palette.ink)
                .frame(width: 36, height: 36)
                .background(voice.isActive ? Palette.ink : .clear, in: Circle())
                .frame(width: 44, height: 46)
                .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityLabel(voice.isActive ? "Stop talking" : "Talk")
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
                }
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            .padding(.horizontal)
            .padding(.top, 8)
        } else if voice.isActive {
            HStack {
                if voice.state == .thinking { ProgressView() }
                Text(Self.label(voice.state, hearsOverSpeech: voice.hearsOverSpeech))
                    .lineLimit(3)
                Spacer()
                Button("Stop", action: voice.stop)
            }
            .accessibilityElement(children: .combine)
            .padding(.horizontal)
            .padding(.top, 8)
        }
    }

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
        case .microphoneDenied: "Eido needs the microphone to hear you. Allow it in Settings."
        case .speechDenied: "Eido needs speech recognition to understand you. Allow it in Settings."
        case .speechRestricted: "Speech recognition is turned off on this iPhone."
        case .onDeviceUnavailable: "On-device speech recognition is not available for your language. Eido never sends your voice off the iPhone."
        case .recognitionFailed: "Speech recognition stopped. Tap Talk to start again."
        case .interrupted: "Another app or a call took the microphone. Tap Talk to start again."
        case .questionTooLong: "That question was too long. Tap Talk and ask it shorter."
        }
    }
}
