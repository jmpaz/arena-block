import Foundation

public enum CaptureVideoDefaults { public static let frameThresholdSeconds = 1500 }

public enum CaptureSoundCloudPlaylistMode: String, Codable, CaseIterable, Hashable, Sendable {
    case auto, mix, list
    public var title: String {
        switch self {
        case .auto: "Cover"
        case .mix: "Audio mix"
        case .list: "Tracklist"
        }
    }
}

public enum CaptureMosaicLayout: String, Codable, CaseIterable, Hashable, Sendable {
    case balanced, sourceOrder = "source-order", compact
    public var title: String {
        switch self {
        case .balanced: "Balanced"
        case .sourceOrder: "Source order"
        case .compact: "Compact"
        }
    }
}

public enum CaptureQuoteDepth: Hashable, Codable, Sendable {
    case levels(Int)
    case full

    public init(from decoder: Decoder) throws {
        let value = try decoder.singleValueContainer()
        if let depth = try? value.decode(Int.self), (0...8).contains(depth) { self = .levels(depth) }
        else if (try? value.decode(String.self)) == "full" { self = .full }
        else { throw DecodingError.dataCorruptedError(in: value, debugDescription: "Expected quote depth 0...8 or full.") }
    }

    public func encode(to encoder: Encoder) throws {
        var value = encoder.singleValueContainer()
        switch self {
        case .levels(let depth): try value.encode(depth)
        case .full: try value.encode("full")
        }
    }

    public var title: String {
        switch self {
        case .levels(0): "Root only"
        case .levels(1): "1 level"
        case .levels(let depth): "Up to \(depth) levels"
        case .full: "All available"
        }
    }

    public var jsonValue: JSONValue {
        switch self {
        case .levels(let depth): .number(Double(depth))
        case .full: .string("full")
        }
    }
}

public enum CaptureParentStyle: String, Codable, Hashable, Sendable {
    case flat, quote
    public var title: String { self == .flat ? "Flat forum" : "Nested quotes" }
}

public enum CaptureQuoteAuthorLink: String, Codable, Hashable, Sendable {
    case source, plain

    public var title: String {
        switch self {
        case .source: "Link to quoted post"
        case .plain: "Name only"
        }
    }
}

public extension CapturePreview {
    var mediaRefs: [String] {
        var seen = Set<String>()
        return media.compactMap { $0["ref"]?.string }.filter { seen.insert($0).inserted }
    }

    func orderedMediaRefs(_ refs: [String]) -> [String] {
        let chosen = Set(refs)
        return mediaRefs.filter { chosen.contains($0) }
    }

    var hasParentContext: Bool {
        plan?["sources"]?.array.contains { ["hackernews", "lobsters"].contains($0["provider"]?.string ?? "") } ?? false
    }

    var needsParentContextAcquisition: Bool {
        plan?["sources"]?.array.contains { ["hackernews", "lobsters"].contains($0["provider"]?.string ?? "") && $0["parentContext"] == nil } ?? false
    }

    var parentContextNote: String? {
        guard hasParentContext else { return nil }
        let contexts = plan?["sources"]?.array.compactMap { $0["parentContext"] } ?? []
        let incomplete = contexts.contains { !["submission", "depth_limit"].contains($0["stopped"]?.string ?? "") }
        let deleted = contexts.contains { $0["parents"]?.array.contains { $0["status"]?.string != "available" } == true }
        return "Oldest included parent first; selected comment last. Submission stays as story metadata. Up to eight ancestors." + (incomplete ? " Some parent context is unavailable; gaps are labeled." : "") + (deleted ? " Deleted or unavailable comments are labeled." : "")
    }

    var hasQuotes: Bool {
        plan?["sources"]?.array.contains { source in
            source["quote"]?.object.isEmpty == false
                || source["embeddedRecord"]?.object.isEmpty == false
                || (source["quoteCoverage"]?["actualDepth"]?.int ?? 0) > 0
                || source["quoteCoverage"]?["mayExpand"] == .bool(true)
        } ?? false
    }

    var availableQuoteDepth: Int {
        func depth(_ source: JSONValue) -> Int {
            guard let quote = source["quote"], !quote.object.isEmpty else { return 0 }
            return 1 + depth(quote)
        }
        return min(8, plan?["sources"]?.array.map { source in
            max(source["quoteCoverage"]?["actualDepth"]?.int ?? 0, depth(source))
        }.max() ?? 0)
    }

    var canExpandQuotes: Bool {
        plan?["sources"]?.array.contains { $0["quoteCoverage"]?["mayExpand"] == .bool(true) } ?? false
    }
}

/// Stable identity for a chosen asset while thread expansion changes its
/// positional `1.1`-style reference. A missing match stops preparation rather
/// than applying the choice to a different post's media.
public struct CaptureMediaAnchor: Codable, Hashable, Sendable {
    public let source: String
    public let url: String
    public let kind: String
    public let occurrence: Int
}

public struct CaptureMediaChoiceAnchors: Codable, Sendable {
    public let selected: [CaptureMediaAnchor]?
    public let frames: [CaptureMediaAnchor]?
    public let motion: [CaptureMediaAnchor]?
    public let soundtrack: CaptureMediaAnchor?

    private static func indexes(in sources: JSONValue) throws ->
        (byRef: [String: CaptureMediaAnchor], byAnchor: [CaptureMediaAnchor: String]) {
        var byRef: [String: CaptureMediaAnchor] = [:]
        var byAnchor: [CaptureMediaAnchor: String] = [:]
        var occurrences: [String: Int] = [:]
        for node in CaptureMediaTree.sources(in: sources) {
            let source = node.source
            let media = node.media
            guard media.isEmpty || source["canonicalUrl"]?.string != nil else {
                throw CaptureError.message("Couldn't identify the source for the selected media. No block was created.")
            }
            let sourceURL = source["canonicalUrl"]?.string ?? ""
            var identity = URL(string: sourceURL).map(CaptureInput.canonicalSourceIdentity) ?? sourceURL
            if node.quoteDepth > 0 {
                let rootURL = sources.array[node.rootIndex]["canonicalUrl"]?.string ?? ""
                let rootIdentity = URL(string: rootURL).map(CaptureInput.canonicalSourceIdentity) ?? rootURL
                identity = "\(rootIdentity)\u{1F}quoted:\(identity)"
            }
            for asset in media {
                guard let ref = asset["ref"]?.string, let url = asset["url"]?.string,
                      let kind = asset["kind"]?.string else {
                    throw CaptureError.message("The source details for selected media are incomplete. No block was created.")
                }
                let key = "\(identity)\u{1F}\(url)\u{1F}\(kind)"
                let occurrence = occurrences[key, default: 0]
                occurrences[key] = occurrence + 1
                let anchor = CaptureMediaAnchor(source: identity, url: url, kind: kind, occurrence: occurrence)
                guard byRef.updateValue(anchor, forKey: ref) == nil,
                      byAnchor.updateValue(ref, forKey: anchor) == nil else {
                    throw CaptureError.message("Couldn't identify the selected media. No block was created.")
                }
            }
        }
        return (byRef, byAnchor)
    }

    public static func capture(preview: CapturePreview, selected: [String]?, frames: [String]?, motion: [String]? = nil, audio: String? = nil) throws -> Self {
        guard let sources = preview.plan?["sources"] else {
            throw CaptureError.message("Load the source before changing media or post options.")
        }
        let index = try indexes(in: sources).byRef
        func anchors(_ refs: [String]?) throws -> [CaptureMediaAnchor]? {
            try refs?.map { ref in
                guard let anchor = index[ref] else {
                    throw CaptureError.message("Selected media is missing from the source. Review it before saving.")
                }
                return anchor
            }
        }
        let audioRef = audio.flatMap { ["auto", "mix"].contains($0) ? nil : $0 }
        return try .init(selected: anchors(selected), frames: anchors(frames), motion: anchors(motion), soundtrack: anchors(audioRef.map { [$0] })?.first)
    }

    public func applying(to policy: JSONValue, sources: JSONValue) throws -> JSONValue {
        let index = try Self.indexes(in: sources).byAnchor
        func refs(_ anchors: [CaptureMediaAnchor]) throws -> [String] {
            try anchors.map { anchor in
                guard let ref = index[anchor] else {
                    throw CaptureError.message("Selected media changed after you changed the source options. Review your selection before saving. No block was created.")
                }
                return ref
            }
        }
        var object = policy.object
        if let selected { object["selectedMedia"] = .array(try refs(selected).map(JSONValue.string)) }
        if let frames { object["videoFrames"] = .array(try refs(frames).map(JSONValue.string)) }
        if let motion { object["videoMotion"] = .array(try refs(motion).map(JSONValue.string)) }
        if let soundtrack { object["audio"] = .string(try refs([soundtrack])[0]) }
        return .object(object)
    }
}

public extension CaptureDraft {
    var compositionPolicy: JSONValue {
        var policy: [String: JSONValue] = ["media": .string(media.rawValue)]
        if media == .selected { policy["selectedMedia"] = .array((selectedMedia ?? []).map(JSONValue.string)) }
        if let videoFrames, !videoFrames.isEmpty { policy["videoFrames"] = .array(videoFrames.map(JSONValue.string)) }
        if let videoMotion, !videoMotion.isEmpty { policy["videoMotion"] = .array(videoMotion.map(JSONValue.string)) }
        if let audio { policy["audio"] = .string(audio) }
        if let mosaicLayout { policy["mosaicLayout"] = .string(mosaicLayout.rawValue) }
        if let videoFrameThresholdSeconds { policy["videoFrameThresholdSeconds"] = .number(Double(videoFrameThresholdSeconds)) }
        if let quoteDepth { policy["quoteDepth"] = quoteDepth.jsonValue }
        if let parentDepth { policy["parentDepth"] = parentDepth.jsonValue }
        if let parentStyle { policy["parentStyle"] = .string(parentStyle.rawValue) }
        if let quoteAuthorLink { policy["quoteAuthorLink"] = .string(quoteAuthorLink.rawValue) }
        if let threadExpansion { policy["threadExpansion"] = .string(threadExpansion.rawValue) }
        if let soundcloudPlaylist { policy["soundcloudPlaylist"] = .string(soundcloudPlaylist.rawValue) }
        return .object(policy)
    }

    func includedMedia(in preview: CapturePreview) -> [String] {
        switch media {
        case .auto: preview.orderedMediaRefs(preview.selectedMedia)
        case .all: preview.mediaRefs
        case .none: []
        case .selected: preview.orderedMediaRefs(selectedMedia ?? [])
        }
    }

    mutating func selectMedia(_ refs: [String], in preview: CapturePreview) {
        let visible = Set(preview.mediaRefs)
        let allRefs = CaptureMediaTree.sources(in: preview.plan?["sources"] ?? .array([]))
            .flatMap(\.media).compactMap { $0["ref"]?.string }
        var hidden = media == .selected ? (selectedMedia ?? []).filter { !visible.contains($0) } : []
        if let audio, !["auto", "mix"].contains(audio), !visible.contains(audio), allRefs.contains(audio) { hidden.append(audio) }
        let chosen = Set(refs + hidden)
        media = .selected
        selectedMedia = allRefs.filter { chosen.contains($0) }
        if let audio, !["auto", "mix"].contains(audio), !chosen.contains(audio) { self.audio = nil }
    }

    mutating func toggleMedia(_ ref: String, in preview: CapturePreview) {
        guard preview.mediaRefs.contains(ref) else { return }
        let kind = preview.media.first { $0["ref"]?.string == ref }?["kind"]?.string
        var selected = Set(includedMedia(in: preview))
        if kind == "audio", !selected.contains(ref) {
            media = .selected; selectedMedia = [ref]; videoFrames = nil; videoMotion = nil; audio = nil
            return
        }
        if kind != "audio", !selected.contains(ref) {
            let audioRefs = Set(CaptureMediaTree.sources(in: preview.plan?["sources"] ?? .array([]))
                .flatMap(\.media).filter { $0["kind"]?.string == "audio" }.compactMap { $0["ref"]?.string })
            selected.subtract(audioRefs)
            selectedMedia?.removeAll { audioRefs.contains($0) }
        }
        if !selected.insert(ref).inserted { selected.remove(ref) }
        videoFrames?.removeAll { $0 == ref }
        videoMotion?.removeAll { $0 == ref }
        selectMedia(Array(selected), in: preview)
    }
}

/// Preserve the resolved source roles whenever native code recomposes a plan.
/// Expansion can insert primary posts ahead of explicit media-only extras, so
/// their positions cannot be taken from the original entered URL indexes.
public enum CaptureSourcePolicy {
    public static func composing(_ policy: JSONValue, sources: JSONValue) throws -> JSONValue {
        let posts = sources.array
        let annotated = posts.contains { $0["selection"] != nil }
        guard annotated else { return policy }
        guard posts.allSatisfy({ ["primary", "extra"].contains($0["selection"]?["role"]?.string ?? "") }) else {
            throw CaptureError.message("Couldn't prepare every selected post. No block was created. Try again.")
        }
        var object = policy.object
        object["mediaOnlyPosts"] = .array(posts.enumerated().compactMap { index, post in
            post["selection"]?["role"]?.string == "extra" ? .number(Double(index + 1)) : nil
        })
        return .object(object)
    }
}
