import SwiftUI
import AVFoundation

struct AppleTrackSettings: View {
    let player: AVPlayer
    @State private var audio: AVMediaSelectionGroup?
    @State private var subtitles: AVMediaSelectionGroup?
    @State private var revision = 0
    var body: some View {
        Group {
            if let audio {
                Section("Audio") {
                    ForEach(Array(audio.options.enumerated()), id: \.offset) { _, option in
                        Button { player.currentItem?.select(option, in: audio); revision += 1 } label: {
                            Text(option.displayName)
                        }
                    }
                }
            }
            if let subtitles {
                Section("Subtitles") {
                    Button("Off") { player.currentItem?.select(nil, in: subtitles); revision += 1 }
                    ForEach(Array(subtitles.options.enumerated()), id: \.offset) { _, option in
                        Button(option.displayName) { player.currentItem?.select(option, in: subtitles); revision += 1 }
                    }
                }
            }
        }
        .task {
            guard let asset = player.currentItem?.asset else { return }
            audio = try? await asset.loadMediaSelectionGroup(for: .audible)
            subtitles = try? await asset.loadMediaSelectionGroup(for: .legible)
        }
    }
}
