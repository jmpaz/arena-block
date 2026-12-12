#if os(iOS)
import CaptureCore
import Foundation
import SwiftUI

/// Source context and inline format controls for SoundCloud tracks and playlists.
struct SoundCloudSourceView: View {
    let plan: JSONValue
    var session: CaptureSession? = nil
    var locked = false

    private var source: JSONValue? { plan["sources"]?.array.first }
    private var details: JSONValue? { source?["soundcloud"] }
    private var kind: String { details?["kind"]?.string ?? "" }
    private var blockKind: String { plan["block"]?["kind"]?.string ?? "" }
    private var isPrivateShare: Bool { details?["privateShare"] == .bool(true) }
    private var artwork: URL? { details?["artworkUrl"]?.string.flatMap(URL.init(string:)) }
    private var artists: String {
        if kind == "playlist" { return source?["author"]?["name"]?.string ?? source?["author"]?["handle"]?.string ?? "SoundCloud" }
        return details?["artists"]?.array.compactMap(\.string).joined(separator: ", ") ?? ""
    }
    private func formatDuration(_ raw: Double) -> String? {
        guard raw.isFinite, raw > 0 else { return nil }
        let seconds = Int(raw), minutes = seconds / 60
        return minutes >= 60 ? "\(minutes / 60):\(String(format: "%02d", minutes % 60)):\(String(format: "%02d", seconds % 60))"
            : "\(minutes):\(String(format: "%02d", seconds % 60))"
    }
    private var duration: String? {
        if kind == "playlist" {
            let tracks = details?["tracks"]?.array ?? []
            guard !tracks.isEmpty else { return nil }
            var total = 0.0
            for track in tracks {
                guard case .number(let raw)? = track["durationSeconds"], raw.isFinite, raw > 0 else { return nil }
                total += raw
            }
            return formatDuration(total)
        }
        guard case .number(let raw)? = details?["durationSeconds"] else { return nil }
        return formatDuration(raw)
    }
    private var trackCount: Int { details?["declaredTrackCount"]?.int ?? details?["tracks"]?.array.count ?? 0 }
    private var statusLabel: String {
        if kind == "playlist" {
            let count = "\(trackCount) track\(trackCount == 1 ? "" : "s")"
            let length = duration.map { " · \($0)" } ?? ""
            switch blockKind {
            case "audio": return "Audio mix · \(count)\(length)"
            case "image": return "Cover + \(count)\(length)"
            default: return "Tracklist · \(count)\(length)"
            }
        }
        if blockKind == "audio" {
            let original = source?["media"]?.array.first?["acquisition"]?.string == "soundcloud-original-download"
            return original ? "Audio attachment (original)" : "Audio attachment (MP3)"
        }
        return "Source link"
    }
    private var effectivePlaylistMode: CaptureSoundCloudPlaylistMode {
        if let chosen = session?.draft?.soundcloudPlaylist { return chosen }
        if blockKind == "audio" { return .mix }
        if blockKind == "text" && artwork != nil { return .list }
        return .auto
    }
    private var trackHasAudio: Bool {
        source?["media"]?.array.contains(where: { $0["kind"]?.string == "audio" }) == true
    }

    var body: some View {
        if source?["provider"]?.string == "soundcloud", kind == "track" || kind == "playlist" {
            VStack(alignment: .leading, spacing: 10) {
                HStack(alignment: .top, spacing: 12) {
                    Group {
                        if let artwork {
                            AsyncImage(url: artwork) { phase in
                                if let image = phase.image { image.resizable().scaledToFill() }
                                else { artworkPlaceholder }
                            }
                        } else { artworkPlaceholder }
                    }
                    .frame(width: 64, height: 64)
                    .clipShape(RoundedRectangle(cornerRadius: 6, style: .continuous))
                    .overlay {
                        RoundedRectangle(cornerRadius: 6, style: .continuous)
                            .strokeBorder(Color.primary.opacity(0.08), lineWidth: 0.5)
                    }
                    .accessibilityHidden(true)
                    VStack(alignment: .leading, spacing: 4) {
                        HStack(spacing: 6) {
                            Text(kind == "playlist" ? "SoundCloud playlist" : "SoundCloud track")
                                .font(.caption).foregroundStyle(.secondary)
                            if isPrivateShare {
                                Text("Private share")
                                    .font(.caption2.weight(.medium))
                                    .foregroundStyle(.secondary)
                                    .padding(.horizontal, 6).padding(.vertical, 2)
                                    .background(Color(uiColor: .secondarySystemFill), in: Capsule())
                            }
                        }
                        if !artists.isEmpty { Text(artists).font(.subheadline.weight(.medium)).lineLimit(2) }
                        HStack(spacing: 6) {
                            if kind == "track", let duration {
                                Text(duration).font(.caption.monospacedDigit()).foregroundStyle(.secondary)
                                Text("·").font(.caption).foregroundStyle(.tertiary)
                            }
                            Text(statusLabel)
                                .font(.caption).foregroundStyle(.secondary)
                        }
                    }
                    Spacer(minLength: 0)
                }
                .accessibilityElement(children: .combine)
                .accessibilityIdentifier("capture.soundcloud.source")

                if let session {
                    if kind == "playlist", trackCount > 0 {
                        Picker("Playlist capture", selection: Binding(
                            get: { effectivePlaylistMode },
                            set: { session.setSoundCloudPlaylistMode($0) })) {
                            Text("Audio mix").tag(CaptureSoundCloudPlaylistMode.mix)
                            Text("Cover").tag(CaptureSoundCloudPlaylistMode.auto)
                            Text("Tracklist").tag(CaptureSoundCloudPlaylistMode.list)
                        }
                        .pickerStyle(.segmented)
                        .disabled(locked)
                        .accessibilityIdentifier("capture.soundcloud.playlist-mode")
                    } else if kind == "track", trackHasAudio {
                        Picker("Track capture", selection: Binding(
                            get: { blockKind == "audio" ? MediaPolicy.auto : MediaPolicy.none },
                            set: { session.setMedia($0) })) {
                            Text("Audio").tag(MediaPolicy.auto)
                            Text("Link").tag(MediaPolicy.none)
                        }
                        .pickerStyle(.segmented)
                        .disabled(locked)
                        .accessibilityIdentifier("capture.soundcloud.track-mode")
                    }
                    if blockKind == "audio" && !session.hasSoundCloudMediaService {
                        Text("Configure the SoundCloud media service in Settings to upload audio.")
                            .font(.footnote).foregroundStyle(.secondary)
                            .fixedSize(horizontal: false, vertical: true)
                            .accessibilityIdentifier("capture.soundcloud.service-hint")
                    }
                }
            }
        }
    }

    private var artworkPlaceholder: some View {
        Rectangle().fill(Color(uiColor: .secondarySystemBackground))
            .overlay { Image(systemName: kind == "playlist" ? "music.note.list" : "waveform").foregroundStyle(.secondary) }
    }
}
#endif
