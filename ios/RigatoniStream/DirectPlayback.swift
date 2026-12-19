import SwiftUI
import AVFoundation
import AVKit

enum PlaybackRouting {
    static func usesApple(extension ext: String, preference: String) -> Bool {
        preference == "apple" || (preference == "auto" && ["m3u8", "mp4", "m4v", "mov"].contains(ext.lowercased()))
    }
    static func usesApple(extension ext: String, preference: String, kind: LibraryKind) -> Bool {
        // Some Xtream HLS endpoints behave differently in AVPlayer and can
        // fail on redirects/auth even when VLC can play the same direct URL.
        // Keep automatic Live TV playback on VLC; users can still force Apple.
        if kind == .live && preference == "auto" { return false }
        return usesApple(extension: ext, preference: preference)
    }
}

@MainActor final class ApplePlayback: ObservableObject {
    let player = AVPlayer()
    @Published var failed = false
    @Published var notice = ""
    private var observation: NSKeyValueObservation?
    private var clock: Any?
    private var failureObserver: NSObjectProtocol?
    private var watchdog: Timer?
    private var url: URL?
    private var live = false
    private var retries = 0
    private var stalledSince: Date?
    private var resume = 0.0
    private(set) var seconds = 0.0
    var record: ((Double, Double) -> Void)?
    func open(_ url: URL, live: Bool, start: Double) {
        stop(); self.url = url; self.live = live; resume = start; seconds = start; retries = 0
        #if os(iOS)
        try? AVAudioSession.sharedInstance().setCategory(.playback, mode: .moviePlayback)
        try? AVAudioSession.sharedInstance().setActive(true)
        #endif
        load()
        clock = player.addPeriodicTimeObserver(forInterval: CMTime(seconds: 5, preferredTimescale: 600), queue: .main) { [weak self] time in
            Task { @MainActor in
                guard let self else { return }
                let current = time.seconds; let duration = self.player.currentItem?.duration.seconds ?? 0
                if current.isFinite { self.seconds = current; if !self.live { self.record?(current, duration) } }
            }
        }
        watchdog = Timer.scheduledTimer(withTimeInterval: 2, repeats: true) { [weak self] _ in
            Task { @MainActor in self?.checkStall() }
        }
    }
    private func load() {
        guard let url else { return }
        failed = false; notice = ""; stalledSince = Date()
        observation = nil
        if let failureObserver { NotificationCenter.default.removeObserver(failureObserver) }
        // AVURLAssetHTTPHeaderFieldsKey is not in the current SDK. The user-agent
        // key is a String so HLS and MP4 requests use the same player agent.
        let asset = AVURLAsset(url: url, options: ["AVURLAssetHTTPUserAgentKey": ProviderHTTP.userAgent])
        let item = AVPlayerItem(asset: asset)
        observation = item.observe(\.status, options: [.new]) { [weak self] item, _ in
            Task { @MainActor in
                guard let self, self.player.currentItem === item else { return }
                if item.status == .failed { self.fail() }
                else if item.status == .readyToPlay {
                    if !self.live, self.resume > 0 {
                        self.player.seek(to: CMTime(seconds: self.resume, preferredTimescale: 600))
                        self.resume = 0
                    }
                    self.player.play()
                }
            }
        }
        failureObserver = NotificationCenter.default.addObserver(forName: .AVPlayerItemFailedToPlayToEndTime, object: item, queue: .main) { [weak self] _ in
            Task { @MainActor in
                guard let self, self.player.currentItem === item else { return }; self.fail()
            }
        }
        player.replaceCurrentItem(with: item); player.play()
    }
    private func fail() {
        guard !failed else { return }
        if live, retries < 2 { retries += 1; load(); return }
        let host = url.map(ProviderHTTP.endpoint) ?? "the provider"
        failed = true; notice = "The Apple player could not play this stream from \(host). Try VLC compatibility playback."
        player.pause()
    }
    private func checkStall() {
        guard !failed else { return }
        if player.timeControlStatus == .waitingToPlayAtSpecifiedRate {
            if stalledSince == nil { stalledSince = Date() }
            if Date().timeIntervalSince(stalledSince ?? Date()) > 25 { fail() }
        } else { stalledSince = nil }
    }
    func stop() {
        player.pause()
        if let clock { player.removeTimeObserver(clock) }; clock = nil
        observation = nil; watchdog?.invalidate(); watchdog = nil
        if let failureObserver { NotificationCenter.default.removeObserver(failureObserver) }; failureObserver = nil
        player.replaceCurrentItem(with: nil)
    }
}

struct AppleVideoSurface: UIViewControllerRepresentable {
    let player: AVPlayer
    func makeUIViewController(context: Context) -> AVPlayerViewController {
        let controller = AVPlayerViewController()
        controller.player = player
        #if os(tvOS)
        // Keep tvOS focus in the SwiftUI control overlay so provider fallback
        // is reachable with the Siri Remote. iOS keeps the native controls.
        controller.showsPlaybackControls = false
        #else
        controller.showsPlaybackControls = false
        #endif
        #if os(iOS)
        controller.allowsPictureInPicturePlayback = true
        controller.canStartPictureInPictureAutomaticallyFromInline = true
        #endif
        return controller
    }
    func updateUIViewController(_ controller: AVPlayerViewController, context: Context) { controller.player = player }
}

struct DirectPlayerView: View {
    @EnvironmentObject private var model: AppModel
    @Environment(\.dismiss) private var dismiss
    let item: CatalogItem
    let provider: Provider
    var channels: [CatalogItem] = []
    var startSeconds: Double = 0
    var progressID: String? = nil
    @AppStorage("ant-playback-engine") private var preference = "auto"
    @StateObject private var apple = ApplePlayback()
    @State private var fallback = false
    @State private var selected: CatalogItem?
    @State private var fallbackSeconds = 0.0
    @State private var controlsVisible = true
    @State private var settingsOpen = false
    @State private var hideTask: Task<Void, Never>?
    @State private var position = 0.0
    @State private var duration = 0.0
    @State private var seeking = false
#if os(tvOS)
    @FocusState private var playbackControlFocus: String?
#endif
    private var current: CatalogItem { selected ?? item }
    private var useApple: Bool { !fallback && PlaybackRouting.usesApple(extension: current.fileExtension, preference: preference, kind: current.kind) }
    var body: some View {
        Group {
            if useApple {
                ZStack {
                    Color.black.ignoresSafeArea()
                    AppleVideoSurface(player: apple.player).ignoresSafeArea()
                        .allowsHitTesting(false)
                    Color.clear.contentShape(Rectangle())
                        .onTapGesture { showControls() }
                        #if os(tvOS)
                        .focusable()
                        .onMoveCommand { _ in showControls() }
                        #endif
                    if controlsVisible {
                        VStack {
                            HStack {
                                Button { apple.stop(); dismiss() } label: { Image(systemName: "chevron.left") }
                                Text(current.name).lineLimit(1).frame(maxWidth: .infinity, alignment: .leading)
                                Button { showControls(); settingsOpen = true } label: { Image(systemName: "slider.horizontal.3") }
                                    .accessibilityLabel("Playback settings")
                            }
                            .padding(24).background(LinearGradient(colors: [.black.opacity(0.65), .clear], startPoint: .top, endPoint: .bottom))
                            Spacer()
                            HStack(spacing: 40) {
                                if current.kind == .live {
                                    Button { change(-1); showControls() } label: { Image(systemName: "backward.end.fill") }.disabled(adjacent(-1) == nil)
                                } else {
                                    Button { skipApple(-10) } label: { Image(systemName: "gobackward.10") }
                                }
                                Button { toggleApplePlayback(); showControls() } label: {
                                    Image(systemName: apple.player.timeControlStatus == .playing ? "pause.fill" : "play.fill").font(.system(size: 44))
                                }.accessibilityLabel("Play or pause")
                                if current.kind == .live {
                                    Button { change(1); showControls() } label: { Image(systemName: "forward.end.fill") }.disabled(adjacent(1) == nil)
                                } else {
                                    Button { skipApple(10) } label: { Image(systemName: "goforward.10") }
                                }
                            }.font(.system(size: 30)).buttonStyle(.plain)
                            Spacer()
                            VStack(alignment: .leading) {
                                if current.kind == .live {
                                    PlaybackProgramView(item: current, provider: model.provider(for: current), scope: model.epgScope(for: current))
                                } else if duration > 0 {
                                    #if os(iOS)
                                    Slider(value: $position, in: 0...1, onEditingChanged: { editing in
                                        seeking = editing
                                        if !editing { apple.player.seek(to: CMTime(seconds: position * duration, preferredTimescale: 600)); showControls() }
                                    })
                                    #else
                                    HStack {
                                        Button { skipApple(-10) } label: { Image(systemName: "gobackward.10") }
                                        ProgressView(value: position)
                                        Button { skipApple(10) } label: { Image(systemName: "goforward.10") }
                                    }
                                    #endif
                                    Text("\(time(position * duration)) / \(time(duration))").monospacedDigit()
                                }
                                if !apple.notice.isEmpty { Text(apple.notice) }
                            }.frame(maxWidth: .infinity, alignment: .leading).padding(24)
                                .background(LinearGradient(colors: [.clear, .black.opacity(0.65)], startPoint: .top, endPoint: .bottom))
                        }.foregroundStyle(.white).buttonStyle(.plain)
                    }
                }
                .sheet(isPresented: $settingsOpen, onDismiss: { showControls() }) {
                    NavigationStack {
                        List {
                            Button("Use VLC compatibility player") { settingsOpen = false; switchToVLC() }
                            if current.kind != .live {
                                AppleTrackSettings(player: apple.player)
                            }
                        }.navigationTitle("Playback settings").toolbar { Button("Done") { settingsOpen = false } }
                    }
                }
                #if os(tvOS)
                .onPlayPauseCommand { toggleApplePlayback(); showControls() }
                #endif
                .onDisappear { hideTask?.cancel(); apple.stop() }
                .task(id: current.scopedID) {
                    do {
                        let url = try model.provider(for: current).streamURL(item: current)
                        apple.record = { seconds, duration in model.saveProgress(id: progressID ?? current.id, seconds: seconds, duration: duration) }
                        apple.open(url, live: current.kind == .live, start: selected == nil ? startSeconds : 0)
                        #if os(iOS)
                        MobileRecords.watched(current, episode: progressID != nil, model: model)
                        #else
                        TVLastWatched.record(kind: progressID != nil ? "series" : current.kind == .live ? "live" : "movie", item: current, progressID: progressID, model: model)
                        #endif
                    } catch { apple.notice = "This stream URL could not be opened." }
                }
                .task {
                    while !Task.isCancelled {
                        let total = apple.player.currentItem?.duration.seconds ?? 0
                        if total.isFinite, total > 0 { duration = total }
                        let now = apple.player.currentTime().seconds
                        if !seeking, now.isFinite, duration > 0 { position = min(1, max(0, now / duration)) }
                        if apple.player.timeControlStatus != .playing { controlsVisible = true; hideTask?.cancel() }
                        else if controlsVisible, hideTask == nil { showControls() }
                        do { try await Task.sleep(for: .milliseconds(500)) } catch { return }
                    }
                }
                .onChange(of: apple.failed) { _, failed in if failed && preference == "auto" { switchToVLC() } }
                .onDisappear { apple.stop() }
            } else {
                #if os(iOS)
                PlayerView(item: current, provider: model.provider(for: current), channels: channels, startSeconds: fallback ? fallbackSeconds : startSeconds, progressID: progressID)
                #else
                TVPlayerView(item: current, provider: model.provider(for: current), channels: channels, startSeconds: fallback ? fallbackSeconds : startSeconds,
                             lastWatchedKind: progressID == nil ? nil : "series", progressID: progressID)
                #endif
            }
        }
    }
    private func showControls() {
        controlsVisible = true; hideTask?.cancel()
        guard apple.player.timeControlStatus == .playing, !settingsOpen, !seeking else { return }
        hideTask = Task { @MainActor in
            do { try await Task.sleep(for: .seconds(3)) } catch { return }
            guard apple.player.timeControlStatus == .playing, !settingsOpen, !seeking else { return }
            withAnimation { controlsVisible = false }
        }
    }
    private func time(_ seconds: Double) -> String {
        let n = max(0, Int(seconds.isFinite ? seconds : 0)); return String(format: "%d:%02d", n / 60, n % 60)
    }
    private func skipApple(_ seconds: Double) {
        let now = apple.player.currentTime().seconds
        guard now.isFinite else { return }
        apple.player.seek(to: CMTime(seconds: max(0, min(duration > 0 ? duration : .greatestFiniteMagnitude, now + seconds)), preferredTimescale: 600))
        showControls()
    }
    private func toggleApplePlayback() {
        if apple.player.timeControlStatus == .playing { apple.player.pause() }
        else { apple.player.play() }
        showControls()
    }
    private func switchToVLC() { fallbackSeconds = max(startSeconds, apple.seconds); apple.stop(); fallback = true }
    private func adjacent(_ offset: Int) -> CatalogItem? {
        guard let index = channels.firstIndex(where: { $0.scopedID == current.scopedID }), channels.indices.contains(index + offset) else { return nil }
        return channels[index + offset]
    }
    private func change(_ offset: Int) { if let next = adjacent(offset) { selected = next } }
}
