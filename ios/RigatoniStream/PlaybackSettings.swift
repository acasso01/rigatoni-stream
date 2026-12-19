import SwiftUI
import VLCKit

struct PlaybackSettingsView: View {
    let engine: VLCMediaPlayer
    let retry: () -> Void
    @Environment(\.dismiss) private var dismiss

    var body: some View {
        NavigationStack {
            List {
                if !engine.audioTracks.isEmpty {
                    Section("Audio") {
                        ForEach(Array(engine.audioTracks.enumerated()), id: \.offset) { _, track in
                            Button { track.isSelectedExclusively = true } label: {
                                HStack { Text(track.trackName); Spacer(); if track.isSelected { Image(systemName: "checkmark") } }
                            }
                        }
                    }
                }
                if !engine.textTracks.isEmpty {
                    Section("Subtitles") {
                        Button("Off") { engine.deselectAllTextTracks() }
                        ForEach(Array(engine.textTracks.enumerated()), id: \.offset) { _, track in
                            Button { engine.selectTextTracks([track]) } label: {
                                HStack { Text(track.trackName); Spacer(); if track.isSelected { Image(systemName: "checkmark") } }
                            }
                        }
                    }
                }
                Section {
                    Button("Retry VLC playback") { retry(); dismiss() }
                } footer: {
                    Text("Video quality follows the source stream. Available tracks depend on the stream.")
                }
            }
            .navigationTitle("Playback settings")
            .toolbar { Button("Done") { dismiss() } }
        }
    }
}
