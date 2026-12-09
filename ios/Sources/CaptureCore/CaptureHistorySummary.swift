import Foundation

/// List presentation and lifecycle metadata. Source records, composition plans,
/// block bodies and receipts stay in the original draft and are loaded on demand.
public struct CaptureHistorySummary: Decodable, Identifiable, Sendable {
    public let id: UUID
    public let accountID: Int
    public let input: String
    public let selection: DestinationSelection
    public let phase: CapturePhase
    public let blockID: Int?
    public let deliveryState: CaptureDeliveryState?
    public let updatedAt: Date
    public let title: String
    public let imageURL: URL?
    public let thumbnailURL: URL?
    public let excerpt: String?
    public let sourceLabel: String?
    public let mediaCount: Int
    public let isVideo: Bool
    public let isPDF: Bool
    public let hasProblem: Bool
    public let hasUserEdits: Bool

    public var isCanceled: Bool { deliveryState?.canceledAt != nil }
    public var isUnsubmittedDraft: Bool { !isCanceled && [.editing, .preparing, .ready, .failed].contains(phase) }
    public var isActiveCapture: Bool { captureIsActive(phase: phase, deliveryState: deliveryState) }
    public var isDraftCapture: Bool { !isCanceled && (isUnsubmittedDraft || deliveryState?.preparationFailureStage != nil) }

    func automaticDraftExpired(at date: Date) -> Bool {
        isUnsubmittedDraft && !hasUserEdits && blockID == nil && deliveryState == nil
            && date.timeIntervalSince(updatedAt) >= 24 * 60 * 60
    }

    public init(draft: CaptureDraft) {
        id = draft.id; accountID = draft.accountID; input = draft.input
        selection = draft.selection; phase = draft.phase; blockID = draft.blockID
        deliveryState = draft.deliveryState; updatedAt = draft.updatedAt
        title = draft.savedBlock?["title"]?.string ?? draft.titleOverride ?? draft.previewSnapshot?.title
            ?? URL(string: draft.input)?.host ?? draft.input
        let image = draft.savedBlock?["image"]
        let raw = image?["large"]?["url"]?.string ?? image?["original"]?["url"]?.string
            ?? image?["large"]?["src"]?.string ?? image?["medium"]?["src"]?.string ?? image?["src"]?.string
        imageURL = raw.flatMap(URL.init(string:))
        isPDF = draft.pdfInput != nil || draft.previewSnapshot?.plan?["block"]?["contentType"]?.string == "application/pdf"
        let selectedMediaCount = draft.previewSnapshot?.plan?["block"]?["selectedMedia"]?.array.count ?? 0
        mediaCount = selectedMediaCount > 0 ? selectedMediaCount : (imageURL != nil ? 1 : 0)
        isVideo = draft.previewSnapshot?.plan?["block"]?["kind"]?.string == "video"
            || draft.renderPath?.lowercased().hasSuffix(".mp4") == true
        let previewThumb = Self.firstPreviewThumbnail(from: draft.previewSnapshot)
        let localThumb = Self.localImageURL(draft.previewSnapshot?.previewPath) ?? Self.localImageURL(draft.renderPath)
        thumbnailURL = imageURL ?? previewThumb ?? localThumb
        let rawExcerpt = draft.savedBlock?["content"]?["plain"]?.string
            ?? draft.savedBlock?["content"]?["markdown"]?.string
            ?? draft.savedBlock?["content"]?.string
            ?? draft.previewSnapshot?.plan?["block"]?["markdown"]?.string
            ?? draft.descriptionOverride
        excerpt = Self.cleanExcerpt(rawExcerpt, avoidingTitle: title)
        sourceLabel = Self.resolveSourceLabel(input: draft.input, isPDF: isPDF)
        hasProblem = draft.problem != nil; hasUserEdits = draft.hasUserEdits
    }

    private enum CodingKeys: String, CodingKey {
        case id, accountID, input, selection, phase, blockID, deliveryState, updatedAt
        case titleOverride, descriptionOverride, previewSnapshot, savedBlock, problem, pdfInput, renderPath
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        id = try c.decode(UUID.self, forKey: .id)
        accountID = try c.decode(Int.self, forKey: .accountID)
        input = try c.decode(String.self, forKey: .input)
        selection = try c.decode(DestinationSelection.self, forKey: .selection)
        phase = try c.decode(CapturePhase.self, forKey: .phase)
        blockID = try c.decodeIfPresent(Int.self, forKey: .blockID)
        deliveryState = try c.decodeIfPresent(CaptureDeliveryState.self, forKey: .deliveryState)
        updatedAt = try c.decode(Date.self, forKey: .updatedAt)
        let override = try c.decodeIfPresent(String.self, forKey: .titleOverride)
        let descriptionOverride = try c.decodeIfPresent(String.self, forKey: .descriptionOverride)
        let hasPDF = c.contains(.pdfInput) ? !(try c.decodeNil(forKey: .pdfInput)) : false
        let renderPath = try c.decodeIfPresent(String.self, forKey: .renderPath)
        hasUserEdits = override != nil || descriptionOverride != nil || hasPDF
        hasProblem = try c.decodeIfPresent(String.self, forKey: .problem) != nil
        let block = try? c.decode(BlockHeading.self, forKey: .savedBlock)
        let preview = try c.decodeIfPresent(PreviewHeading.self, forKey: .previewSnapshot)
        let resolvedTitle = block?.title ?? override ?? preview?.title ?? URL(string: input)?.host ?? input
        title = resolvedTitle
        imageURL = block?.image?.url
        isPDF = hasPDF || preview?.plan?.block?.contentType == "application/pdf"
        let selectedMediaCount = preview?.plan?.block?.selectedMediaCount ?? 0
        mediaCount = selectedMediaCount > 0 ? selectedMediaCount : (imageURL != nil ? 1 : 0)
        isVideo = preview?.plan?.block?.kind == "video" || renderPath?.lowercased().hasSuffix(".mp4") == true
        let localThumb = Self.localImageURL(preview?.previewPath) ?? Self.localImageURL(renderPath)
        thumbnailURL = imageURL ?? preview?.firstThumbnailURL ?? localThumb
        let rawExcerpt = block?.contentText ?? preview?.plan?.block?.markdown ?? descriptionOverride
        excerpt = Self.cleanExcerpt(rawExcerpt, avoidingTitle: resolvedTitle)
        sourceLabel = Self.resolveSourceLabel(input: input, isPDF: isPDF)
    }

    private static func localImageURL(_ path: String?) -> URL? {
        guard let path, !path.isEmpty else { return nil }
        let lower = path.lowercased()
        guard lower.hasSuffix(".jpg") || lower.hasSuffix(".jpeg") || lower.hasSuffix(".png") || lower.hasSuffix(".webp") else { return nil }
        return URL(fileURLWithPath: path)
    }

    private static func firstPreviewThumbnail(from preview: CapturePreview?) -> URL? {
        guard let sources = preview?.plan?["sources"]?.array else { return nil }
        for source in sources {
            for item in source["media"]?.array ?? [] {
                if let thumb = item["thumbnailUrl"]?.string.flatMap(URL.init(string:)) { return thumb }
                if let poster = item["posterUrl"]?.string.flatMap(URL.init(string:)) { return poster }
                if item["kind"]?.string == "image", let url = item["url"]?.string.flatMap(URL.init(string:)) { return url }
            }
        }
        return nil
    }

    private static func resolveSourceLabel(input: String, isPDF: Bool) -> String? {
        if isPDF { return "PDF" }
        let firstLine = input.components(separatedBy: .newlines).first?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        guard let host = URL(string: firstLine)?.host?.lowercased(), !host.isEmpty else { return nil }
        let clean = host.hasPrefix("www.") ? String(host.dropFirst(4)) : host
        switch clean {
        case "twitter.com", "mobile.twitter.com", "x.com", "fxtwitter.com", "vxtwitter.com": return "x.com"
        case "bsky.app": return "Bluesky"
        case "tiktok.com", "vm.tiktok.com", "vt.tiktok.com": return "TikTok"
        case "threads.net", "threads.com": return "Threads"
        case "instagram.com": return "Instagram"
        case "soundcloud.com", "on.soundcloud.com": return "SoundCloud"
        case "reddit.com", "old.reddit.com", "redd.it": return "Reddit"
        case "news.ycombinator.com": return "HN"
        case "delve.town": return "Delve"
        default:
            if clean.hasSuffix(".substack.com") || clean == "substack.com" { return "Substack" }
            return clean
        }
    }

    static func cleanExcerpt(_ raw: String?, avoidingTitle title: String) -> String? {
        guard let raw else { return nil }
        var text = raw.replacingOccurrences(of: "\r\n", with: "\n")
        text = text.replacingOccurrences(of: #"\*\[[^\]]+\]\*"#, with: "", options: .regularExpression)
        text = text.replacingOccurrences(of: #"\[([^\]]+)\]\([^)]+\)"#, with: "$1", options: .regularExpression)
        text = text.replacingOccurrences(of: #"(?m)^>\s*"#, with: "", options: .regularExpression)
        text = text.replacingOccurrences(of: #"(?m)^---+$"#, with: " ", options: .regularExpression)
        text = text.replacingOccurrences(of: #"[`*_]+"#, with: "", options: .regularExpression)
        let collapsed = text.split(whereSeparator: \.isWhitespace).joined(separator: " ")
        guard !collapsed.isEmpty, collapsed.caseInsensitiveCompare(title) != .orderedSame else { return nil }
        if collapsed.count <= 180 { return collapsed }
        return String(collapsed.prefix(180)).trimmingCharacters(in: .whitespacesAndNewlines) + "…"
    }

    private struct BlockHeading: Decodable {
        let title: String?
        let image: ImageHeading?
        let contentText: String?
        enum CodingKeys: String, CodingKey { case title, image, content }
        init(from decoder: Decoder) throws {
            let c = try decoder.container(keyedBy: CodingKeys.self)
            title = try? c.decode(String.self, forKey: .title)
            image = try? c.decode(ImageHeading.self, forKey: .image)
            if let plain = try? c.decode(String.self, forKey: .content) {
                contentText = plain
            } else if let nested = try? c.decode(ContentObject.self, forKey: .content) {
                contentText = nested.plain ?? nested.markdown
            } else {
                contentText = nil
            }
        }
        private struct ContentObject: Decodable {
            var plain: String?
            var markdown: String?
        }
    }

    private struct ImageHeading: Decodable {
        struct Variant: Decodable {
            var url: String?
            var src: String?
            enum CodingKeys: String, CodingKey { case url, src }
            init(from decoder: Decoder) throws {
                let c = try decoder.container(keyedBy: CodingKeys.self)
                url = try? c.decode(String.self, forKey: .url)
                src = try? c.decode(String.self, forKey: .src)
            }
        }
        var large: Variant?
        var original: Variant?
        var medium: Variant?
        var src: String?
        enum CodingKeys: String, CodingKey { case large, original, medium, src }
        init(from decoder: Decoder) throws {
            let c = try decoder.container(keyedBy: CodingKeys.self)
            large = try? c.decode(Variant.self, forKey: .large)
            original = try? c.decode(Variant.self, forKey: .original)
            medium = try? c.decode(Variant.self, forKey: .medium)
            src = try? c.decode(String.self, forKey: .src)
        }
        var url: URL? {
            (large?.url ?? original?.url ?? large?.src ?? medium?.src ?? src).flatMap(URL.init(string:))
        }
    }

    private struct PreviewHeading: Decodable {
        struct PlanHeading: Decodable {
            struct Block: Decodable {
                var title: String?
                var markdown: String?
                var kind: String?
                var contentType: String?
                var selectedMediaCount: Int
                enum CodingKeys: String, CodingKey { case title, markdown, kind, contentType, selectedMedia }
                init(from decoder: Decoder) throws {
                    let c = try decoder.container(keyedBy: CodingKeys.self)
                    title = try? c.decode(String.self, forKey: .title)
                    markdown = try? c.decode(String.self, forKey: .markdown)
                    kind = try? c.decode(String.self, forKey: .kind)
                    contentType = try? c.decode(String.self, forKey: .contentType)
                    selectedMediaCount = (try? c.decode([String].self, forKey: .selectedMedia))?.count ?? 0
                }
            }
            struct Source: Decodable {
                struct MediaItem: Decodable {
                    var kind: String?
                    var url: String?
                    var thumbnailUrl: String?
                    var posterUrl: String?
                }
                var media: [MediaItem]?
            }
            var block: Block?
            var sources: [Source]?
        }
        var url: String
        var metadataTitle: String?
        var previewPath: String?
        var plan: PlanHeading?
        enum CodingKeys: String, CodingKey { case url, metadataTitle, previewPath, plan }
        init(from decoder: Decoder) throws {
            let c = try decoder.container(keyedBy: CodingKeys.self)
            url = try c.decode(String.self, forKey: .url)
            metadataTitle = try c.decodeIfPresent(String.self, forKey: .metadataTitle)
            previewPath = try c.decodeIfPresent(String.self, forKey: .previewPath)
            plan = try? c.decode(PlanHeading.self, forKey: .plan)
        }
        var title: String { plan?.block?.title ?? metadataTitle ?? URL(string: url)?.host ?? url }
        var firstThumbnailURL: URL? {
            for source in plan?.sources ?? [] {
                for item in source.media ?? [] {
                    if let thumb = item.thumbnailUrl.flatMap(URL.init(string:)) { return thumb }
                    if let poster = item.posterUrl.flatMap(URL.init(string:)) { return poster }
                    if item.kind == "image", let url = item.url.flatMap(URL.init(string:)) { return url }
                }
            }
            return nil
        }
    }
}

func captureIsActive(phase: CapturePhase, deliveryState: CaptureDeliveryState?) -> Bool {
    if deliveryState?.canceledAt != nil { return false }
    if deliveryState?.preparationFailureStage != nil { return false }
    return [.queued, .creating, .checking, .uncertain].contains(phase)
        || (deliveryState != nil && deliveryState?.stage != .done)
}
