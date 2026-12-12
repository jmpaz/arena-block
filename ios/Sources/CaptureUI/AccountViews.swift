#if os(iOS)
import AuthenticationServices
import CaptureCore
import ImageIO
import SwiftUI
import UIKit

struct WindowReader: UIViewRepresentable {
    var found: (UIWindow) -> Void
    func makeUIView(context: Context) -> UIView { WindowProbe(found: found) }
    func updateUIView(_ view: UIView, context: Context) { }
    final class WindowProbe: UIView {
        let found: (UIWindow) -> Void
        init(found: @escaping (UIWindow) -> Void) { self.found = found; super.init(frame: .zero) }
        required init?(coder: NSCoder) { fatalError("init(coder:) is unavailable") }
        override func didMoveToWindow() { super.didMoveToWindow(); if let window { found(window) } }
    }
}

struct ConnectView: View {
    @Bindable var session: CaptureSession
    @State private var token = ""
    @State private var tokenEntry = false
    @State private var window: UIWindow?
    @State private var oauth: OAuthConnection?
    @State private var connecting = false
    private var oauthAvailable: Bool { !session.clientID.isEmpty && !session.clientID.contains("$(") }
    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 24) {
                Spacer(minLength: 40)
                Text("Capture").font(.largeTitle).fontWeight(.medium)
                Text("Save links and posts to Are.na.")
                    .font(.title3).foregroundStyle(.secondary)
                if oauthAvailable {
                Button(connecting ? "Connecting…" : "Connect Are.na") {
                    guard let window else { session.problem = "The account window is not ready. Try again."; return }
                    guard !session.clientID.isEmpty, !session.clientID.contains("$(") else { session.problem = "Use a personal access token to connect."; return }
                    connecting = true
                    Task {
                        defer { connecting = false; oauth = nil }
                        do {
                            let connection = OAuthConnection(window: window); oauth = connection
                            let token = try await connection.connect(clientID: session.clientID, callbackScheme: session.callbackScheme)
                            await session.connect(token: token)
                        } catch let error as ASWebAuthenticationSessionError where error.code == .canceledLogin { }
                        catch { session.problem = error.localizedDescription }
                    }
                }.buttonStyle(.borderedProminent).controlSize(.large).disabled(connecting || session.busy)
                }
                DisclosureGroup("Use a personal access token", isExpanded: $tokenEntry) {
                    VStack(alignment: .leading, spacing: 16) {
                        Link("Create a token on Are.na", destination: URL(string: "https://www.are.na/developers/personal-access-tokens")!)
                        Text("Write access required.").font(.callout).foregroundStyle(.secondary)
                        SecureField("Access token", text: $token).textInputAutocapitalization(.never).autocorrectionDisabled()
                            .textFieldStyle(.roundedBorder)
                        Button("Connect with token") { Task { await session.connect(token: token); if session.account != nil { token = "" } } }
                            .disabled(token.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || session.busy)
                    }.padding(.top, 16)
                }
            }.padding(24).frame(maxWidth: 540)
        }
        .background(WindowReader { window = $0 }.frame(width: 0, height: 0))
        .onAppear { if !oauthAvailable { tokenEntry = true } }
    }
}

struct SettingsView: View {
    @Bindable var session: CaptureSession
    var exportStorageReport: (() -> Void)? = nil
    @Environment(\.dismiss) private var dismiss
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize
    @State private var defaultSetup = false
    @State private var defaultPickerDetent: PresentationDetent = .large
    @State private var disconnect = false
    @State private var problem: String?
    @State private var cacheMessage: String?
    @State private var soundCloudServiceAddress = ""
    @State private var soundCloudServiceToken = ""
    @State private var window: UIWindow?
    @State private var oauth: OAuthConnection?
    @State private var reconnecting = false
    private var oauthAvailable: Bool { !session.clientID.isEmpty && !session.clientID.contains("$(") }
    var body: some View {
        Form {
            if let account = session.account {
                Section("Account") {
                    LabeledContent("Name", value: account.name)
                    LabeledContent("Plan", value: account.tier.capitalized)
                    if oauthAvailable {
                        Button(reconnecting ? "Reconnecting…" : "Reconnect Are.na") {
                            guard let window else { problem = "The account window is not ready. Try again."; return }
                            reconnecting = true
                            Task {
                                defer { reconnecting = false; oauth = nil }
                                do {
                                    let connection = OAuthConnection(window: window); oauth = connection
                                    let token = try await connection.connect(clientID: session.clientID, callbackScheme: session.callbackScheme)
                                    await session.connect(token: token)
                                } catch let error as ASWebAuthenticationSessionError where error.code == .canceledLogin { }
                                catch { problem = error.localizedDescription }
                            }
                        }.disabled(reconnecting || session.busy)
                    }
                    Button("Disconnect Are.na", role: .destructive) { disconnect = true }
                }
                Section {
                    Button { defaultSetup = true } label: {
                        VStack(alignment: .leading, spacing: 4) {
                            Text("Channel").font(.footnote).foregroundStyle(.secondary)
                            HStack(spacing: 8) {
                                if let channel = session.defaultChannel { ChannelIdentity(channel: channel, stacked: true) }
                                else { Text("Choose a channel") }
                                Image(systemName: "chevron.right")
                                    .font(.footnote.weight(.semibold)).foregroundStyle(.tertiary)
                            }
                        }
                        .frame(maxWidth: .infinity, minHeight: 54, alignment: .leading)
                        .contentShape(Rectangle())
                    }.buttonStyle(.plain)
                    if session.defaultChannel != nil {
                        Toggle("Include on every save", isOn: Binding(get: { session.defaultPolicy.mode == .always }, set: {
                            do { try session.setDefaultMode($0 ? .always : .fallback) } catch { problem = error.localizedDescription }
                        }))
                        Toggle("Save capture details", isOn: Binding(get: { session.defaultPolicy.provenance }, set: {
                            do { try session.setDefaultProvenance($0) } catch { problem = error.localizedDescription }
                        }))
                        Button("Remove default", role: .destructive) {
                            do { try session.clearDefault() } catch { problem = error.localizedDescription }
                        }
                    }
                } header: { Text("Default channel") }
                Section {
                    LabeledContent("Unedited drafts", value: "24 hours")
                    NavigationLink("Deleted captures") { DeletedDraftsView(session: session) }
                } header: { Text("Draft retention") } footer: {
                    Text("Unedited drafts move to Deleted captures. Edited drafts stay until you delete them.")
                }
                Section {
                    Picker("Default to a frame for videos over", selection: Binding(
                        get: { session.autoFrameThresholdSeconds }, set: session.setAutoFrameThreshold)) {
                        Text("1 min").tag(60)
                        Text("2 min").tag(120)
                        Text("5 min").tag(300)
                        Text("10 min").tag(600)
                        Text("25 min").tag(1500)
                    }
                    .accessibilityIdentifier("settings.auto-frame-threshold")
                } header: { Text("Video defaults") } footer: { Text("This sets the starting choice. You can choose Video or Frame for each video.") }
                Section {
                    TextField("HTTPS service address", text: $soundCloudServiceAddress)
                        .textInputAutocapitalization(.never).autocorrectionDisabled().keyboardType(.URL)
                        .accessibilityIdentifier("settings.soundcloud-service-address")
                    SecureField("Service access token", text: $soundCloudServiceToken)
                        .textInputAutocapitalization(.never).autocorrectionDisabled()
                        .accessibilityIdentifier("settings.soundcloud-service-token")
                    Button("Save media service") {
                        do {
                            try session.setSoundCloudMediaService(address: soundCloudServiceAddress, token: soundCloudServiceToken)
                            soundCloudServiceToken = ""
                        } catch { problem = error.localizedDescription }
                    }.accessibilityIdentifier("settings.soundcloud-service-save")
                } header: { Text("SoundCloud audio") } footer: {
                    Text("Capture uses this service to download an MP3, then uploads it to Are.na. The service token is stored securely and shared with the Share extension. Clear the address to disconnect.")
                }
                Section {
                    Toggle("Paste on open", isOn: Binding(get: { session.automaticPaste }, set: {
                        session.automaticPaste = $0
                        session.defaults.set($0, forKey: "automaticPaste.\(account.id)")
                        session.defaults.synchronize()
                    }))
                } header: { Text("Clipboard") }
            }
            Section {
                Button(session.cleaningCache ? "Cleaning cache…" : "Clear Cache") {
                    cacheMessage = nil
                    Task {
                        do {
                            let result = try await session.cleanCache()
                            let amount = ByteCountFormatter.string(fromByteCount: result.removedBytes, countStyle: .file)
                            if result.failedRemovals > 0 {
                                cacheMessage = "Cleared \(amount). Some files couldn’t be removed. Try again later."
                            } else {
                                cacheMessage = result.removedBytes > 0 ? "Cleared \(amount)." : "No unused cache files to clear."
                            }
                        } catch is CancellationError { }
                        catch { problem = error.localizedDescription }
                    }
                }
                .disabled(session.cleaningCache)
                .accessibilityIdentifier("settings.clear-cache")
                if let message = cacheMessage ?? session.automaticCacheMessage {
                    Text(message).font(.footnote).foregroundStyle(.secondary)
                }
                if let exportStorageReport { Button("Export storage report", action: exportStorageReport) }
            } header: { Text("Storage") } footer: {
                Text("Capture clears old unused downloads and previews automatically. Clearing the cache keeps drafts and saves.")
            }
        }
        .contentMargins(.top, 24, for: .scrollContent)
        .navigationTitle("Settings")
        .navigationBarTitleDisplayMode(dynamicTypeSize.isAccessibilitySize ? .inline : .large)
        .onAppear { soundCloudServiceAddress = session.soundCloudMediaServiceAddress }
        .alert("Settings", isPresented: Binding(get: { problem != nil }, set: { if !$0 { problem = nil } })) {
            Button("OK") { problem = nil }
        } message: { Text(problem ?? "") }
        .sheet(isPresented: $defaultSetup) { NavigationStack { ChannelPicker(session: session, choosingDefault: true) }.presentationDetents([.medium, .large], selection: $defaultPickerDetent).presentationBackground(Color(uiColor: .systemBackground)).presentationDragIndicator(.visible) }
        .confirmationDialog("Disconnect Are.na?", isPresented: $disconnect, titleVisibility: .visible) {
            Button("Disconnect", role: .destructive) { session.disconnect(); dismiss() }
        }
        .background(WindowReader { window = $0 }.frame(width: 0, height: 0))
    }
}

private enum HistoryFilter: String, CaseIterable, Identifiable {
    case all = "All"
    case saved = "Saved"
    case drafts = "Drafts"
    var id: String { rawValue }
}

struct DraftsView: View {
    @Bindable var session: CaptureSession
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize
    var resume: (CaptureDraft) -> Void
    var addPlacements: (CaptureDraft) -> Void
    @State private var removedIDs: [UUID] = []
    @State private var clearConfirmation = false
    @State private var captures: [CaptureHistorySummary] = []
    @State private var activeCaptures: [CaptureHistorySummary] = []
    @State private var activeLimit = 100
    @State private var hasMoreActive = false
    @State private var limit = 100
    @State private var hasMore = false
    @State private var problem: String?
    @State private var query = ""
    @State private var filter: HistoryFilter = .all
    @State private var resolvingActive = false

    private func matches(_ draft: CaptureHistorySummary) -> Bool {
        query.isEmpty
            || draft.title.localizedStandardContains(query)
            || draft.input.localizedStandardContains(query)
            || (draft.excerpt?.localizedStandardContains(query) == true)
            || (draft.sourceLabel?.localizedStandardContains(query) == true)
            || draft.selection.channels.contains { $0.label.localizedStandardContains(query) }
    }

    var body: some View {
        // Evaluate each search predicate once per row for this render.
        let visible = query.isEmpty ? captures : captures.filter(matches)
        let visibleActive = query.isEmpty ? activeCaptures : activeCaptures.filter(matches)
        let visibleSaved = filter == .drafts ? [] : visible.filter { !$0.isDraftCapture && !$0.isCanceled }
        let visibleDrafts = filter == .saved ? [] : visible.filter { $0.isDraftCapture }
        let visibleCanceled = filter == .all ? visible.filter { $0.isCanceled } : []
        let filteredEmpty = switch filter {
        case .all: visible.isEmpty && visibleActive.isEmpty
        case .saved: visibleSaved.isEmpty
        case .drafts: visibleDrafts.isEmpty && visibleActive.isEmpty
        }

        List {
            if let problem {
                ContentUnavailableView("History couldn’t load", systemImage: "exclamationmark.triangle", description: Text(problem))
                Button("Try again") { reload() }
            } else if captures.isEmpty && activeCaptures.isEmpty {
                ContentUnavailableView("No captures yet", systemImage: "clock")
            } else {
                Section {
                    Picker("Filter", selection: $filter) {
                        ForEach(HistoryFilter.allCases) { option in
                            Text(option.rawValue).tag(option)
                        }
                    }
                    .pickerStyle(.segmented)
                    .accessibilityIdentifier("history.filter")
                }
                .listRowInsets(EdgeInsets())
                .listRowBackground(Color.clear)

                if filteredEmpty {
                    if !query.isEmpty {
                        ContentUnavailableView.search(text: query)
                    } else {
                        ContentUnavailableView(
                            filter == .saved ? "No saved captures" : "No drafts",
                            systemImage: filter == .saved ? "checkmark.circle" : "doc"
                        )
                    }
                } else {
                    if filter != .saved && (!visibleActive.isEmpty || hasMoreActive) {
                        Section {
                            captureRows(visibleActive)
                            if hasMoreActive { Button("Load more active captures") { activeLimit += 100; reload() } }
                        } header: {
                            HStack {
                                Text("Active captures")
                                Spacer()
                                if !visibleActive.isEmpty {
                                    if resolvingActive {
                                        ProgressView().controlSize(.small)
                                    } else {
                                        Button("Resolve") { resolveActive() }
                                            .font(.footnote.weight(.medium))
                                            .textCase(nil)
                                            .accessibilityIdentifier("history.resolve-active")
                                    }
                                }
                            }
                        } footer: {
                            Text("Pull down or tap Resolve to check interrupted saves. Swipe to cancel.")
                        }
                    }
                    if filter != .drafts && !visibleSaved.isEmpty {
                        Section("Saved") { captureRows(visibleSaved) }
                    }
                    if filter != .saved && !visibleDrafts.isEmpty {
                        Section("Drafts") { captureRows(visibleDrafts) }
                    }
                    if filter == .all && !visibleCanceled.isEmpty {
                        Section("Canceled") { captureRows(visibleCanceled) }
                    }
                }
            }
            if hasMore {
                Button(query.isEmpty ? "Load older captures" : "Search older captures") { limit += 100; reload() }
            }
        }
        .contentMargins(.top, 12, for: .scrollContent)
        .navigationTitle("History")
        .navigationBarTitleDisplayMode(dynamicTypeSize.isAccessibilitySize ? .inline : .large)
        .searchable(text: $query, prompt: "Search captures")
        .navigationDestination(for: UUID.self) { id in
            if let draft = session.historyDraft(id) {
                CaptureDetailView(session: session, draft: draft, resume: resume, addPlacements: addPlacements,
                    removeDraft: { delete([$0.id]) })
            } else { ContentUnavailableView("Capture unavailable", systemImage: "clock") }
        }
        .toolbar {
            ToolbarItem(placement: .topBarTrailing) {
                Menu {
                    Button("Clear drafts", role: .destructive) { clearConfirmation = true }
                        .disabled(!captures.contains(where: { $0.isUnsubmittedDraft && session.canDeleteDraft($0) }))
                    NavigationLink("Deleted captures") { DeletedDraftsView(session: session) }
                } label: { Image(systemName: "ellipsis.circle") }
                    .accessibilityLabel("History actions")
            }
        }
        .confirmationDialog("Clear drafts?", isPresented: $clearConfirmation, titleVisibility: .visible) {
            Button("Clear drafts", role: .destructive) {
                do { removedIDs = try session.clearDrafts(); reload() }
                catch { problem = error.localizedDescription }
            }
        }
        .safeAreaInset(edge: .bottom) {
            if !removedIDs.isEmpty {
                HStack {
                    Text(removedIDs.count == 1 ? "Capture deleted" : "Drafts cleared")
                    Spacer()
                    Button("Undo") {
                        do { try session.restoreDeletedDrafts(removedIDs); removedIDs = []; reload() }
                        catch { problem = error.localizedDescription }
                    }.accessibilityIdentifier("history.undo-delete")
                }.font(.callout).padding().background(.regularMaterial)
            }
        }
        .refreshable {
            if !activeCaptures.isEmpty { _ = await session.resolveStuckCaptures() }
            reload()
        }
        .task { reload() }
        .onChange(of: session.draft?.phase) { reload() }
        .onChange(of: session.deliveryRevision) { reload() }
        .onChange(of: session.account?.id) { reload() }
    }

    private func resolveActive() {
        guard !resolvingActive else { return }
        resolvingActive = true
        Task {
            _ = await session.resolveStuckCaptures()
            reload()
            resolvingActive = false
        }
    }

    private func captureRows(_ values: [CaptureHistorySummary]) -> some View {
        ForEach(values) { draft in
            NavigationLink(value: draft.id) { HistoryRow(summary: draft) }
                .accessibilityIdentifier("history.capture.\(draft.id)")
                .accessibilityValue(draft.isActiveCapture ? "Active capture, \(HistoryRow.status(draft))" : HistoryRow.status(draft))
                .swipeActions {
                    if session.canCancelCapture(draft) {
                        Button("Cancel", role: .destructive) { if session.cancelCapture(draft.id) { reload() } }
                            .accessibilityIdentifier("history.cancel.\(draft.id)")
                    } else if session.canDeleteDraft(draft) {
                        Button("Delete", role: .destructive) { _ = delete([draft.id]) }
                    }
                }
        }
    }

    private func delete(_ ids: [UUID]) -> Bool {
        do {
            removedIDs = try session.deleteDrafts(ids)
            reload()
            return !removedIDs.isEmpty
        } catch { problem = error.localizedDescription; return false }
    }

    private func reload() {
        do {
            let active = try session.historySummaries(activeOnly: true, limit: activeLimit + 1)
            hasMoreActive = active.count > activeLimit
            activeCaptures = Array(active.prefix(activeLimit))
            let loaded = try session.historySummaries(activeOnly: false, limit: limit + 1)
            hasMore = loaded.count > limit
            captures = Array(loaded.prefix(limit)); problem = nil
        }
        catch { problem = error.localizedDescription }
    }
}

struct HistoryRow: View {
    let summary: CaptureHistorySummary
    init(summary: CaptureHistorySummary) { self.summary = summary }
    init(draft: CaptureDraft) { summary = CaptureHistorySummary(draft: draft) }
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize
    static func title(_ draft: CaptureDraft) -> String {
        CaptureHistorySummary(draft: draft).title
    }
    static func status(_ draft: CaptureDraft) -> String {
        status(CaptureHistorySummary(draft: draft))
    }
    static func status(_ draft: CaptureHistorySummary) -> String {
        if draft.isCanceled { return "Canceled" }
        // A retained Stop fence does not override a subsequently confirmed receipt.
        if draft.phase == .saved, draft.deliveryState?.stage == .done { return "Saved" }
        if draft.deliveryState?.operationID == draft.id, draft.deliveryState?.stopRequested == true {
            if draft.deliveryState?.stage != .attention { return draft.deliveryState?.title ?? "Checking save" }
            if let reason = draft.deliveryState?.interruption?.reason, reason != .userPause { return "Save interrupted" }
            return draft.phase == .uncertain ? "Save unconfirmed" : "Save paused"
        }
        if draft.deliveryState?.stage == .attention { return draft.phase == .uncertain ? "Save unconfirmed" : "Save interrupted" }
        if let retry = draft.deliveryState?.notBefore, retry > Date() { return "Waiting to retry" }
        if draft.hasProblem && [.queued, .creating, .checking].contains(draft.phase) { return "Save interrupted" }
        if let state = draft.deliveryState, [.queued, .creating, .checking].contains(draft.phase) { return state.title }
        return switch draft.phase {
        case .saved: "Saved"
        case .queued: "Waiting to save"
        case .creating, .checking: "Saving"
        case .uncertain: "Check save status"
        case .failed: "Needs attention"
        default: "Draft"
        }
    }

    private var needsAttention: Bool {
        summary.isActiveCapture && (summary.hasProblem || summary.deliveryState?.stage == .attention || summary.phase == .uncertain)
    }

    var body: some View {
        let statusText = Self.status(summary)
        let showStatus = statusText != "Saved"
        HStack(alignment: .top, spacing: 12) {
            VStack(alignment: .leading, spacing: 4) {
                Text(summary.title)
                    .font(.subheadline.weight(.semibold))
                    .lineLimit(2)
                if let excerpt = summary.excerpt {
                    Text(excerpt)
                        .font(.footnote)
                        .foregroundStyle(.secondary)
                        .lineLimit(2)
                }
                if !summary.selection.channels.isEmpty {
                    HStack(spacing: 5) {
                        ForEach(Array(summary.selection.channels.prefix(3))) { channel in
                            Circle().fill(ChannelAppearance.tint(channel))
                                .frame(width: 6, height: 6)
                                .accessibilityHidden(true)
                        }
                        if let first = summary.selection.channels.first {
                            Text(first.title + (summary.selection.channels.count > 1 ? " +\(summary.selection.channels.count - 1)" : ""))
                                .font(.caption)
                                .foregroundStyle(.secondary)
                                .lineLimit(1)
                        }
                    }
                }
                Group {
                    if dynamicTypeSize.isAccessibilitySize {
                        VStack(alignment: .leading, spacing: 2) {
                            if showStatus {
                                Text(statusText).foregroundStyle(needsAttention ? .orange : .secondary)
                            }
                            if let source = summary.sourceLabel {
                                Text(source)
                            }
                            Text(summary.updatedAt, format: .dateTime.month(.abbreviated).day().hour().minute())
                                .fixedSize(horizontal: false, vertical: true)
                        }
                    } else {
                        HStack(spacing: 6) {
                            if showStatus {
                                Text(statusText)
                                    .fontWeight(needsAttention ? .medium : .regular)
                                    .foregroundStyle(needsAttention ? .orange : .secondary)
                                Text("·").foregroundStyle(.tertiary)
                            }
                            if let source = summary.sourceLabel {
                                Text(source).lineLimit(1)
                                Text("·").foregroundStyle(.tertiary)
                            }
                            Text(summary.updatedAt, format: .dateTime.month(.abbreviated).day().hour().minute())
                                .lineLimit(1)
                        }
                    }
                }
                .font(.caption)
                .foregroundStyle(.secondary)
            }
            .frame(maxWidth: .infinity, alignment: .leading)

            if !dynamicTypeSize.isAccessibilitySize && (summary.thumbnailURL != nil || summary.isPDF) {
                HistoryThumbnail(summary: summary)
            }
        }
        .padding(.vertical, 3)
    }
}

private struct HistoryThumbnail: View {
    let summary: CaptureHistorySummary
    @State private var localImage: UIImage?

    var body: some View {
        ZStack {
            if let url = summary.thumbnailURL {
                if url.isFileURL {
                    if let localImage {
                        Image(uiImage: localImage).resizable().scaledToFill()
                    } else {
                        Color(uiColor: .tertiarySystemFill)
                    }
                } else {
                    AsyncImage(url: url) { image in
                        image.resizable().scaledToFill()
                    } placeholder: {
                        Color(uiColor: .tertiarySystemFill)
                    }
                }
            } else if summary.isPDF {
                Color(uiColor: .tertiarySystemFill)
                Image(systemName: "doc.richtext")
                    .font(.title3)
                    .foregroundStyle(.secondary)
            }
        }
        .frame(width: 56, height: 56)
        .clipShape(RoundedRectangle(cornerRadius: 8))
        .overlay(alignment: .center) {
            if summary.isVideo {
                Image(systemName: "play.fill")
                    .font(.caption2)
                    .foregroundStyle(.white)
                    .padding(6)
                    .background(.black.opacity(0.55), in: Circle())
            }
        }
        .overlay(alignment: .bottomTrailing) {
            if summary.mediaCount > 1 {
                Text("\(summary.mediaCount)")
                    .font(.caption2.weight(.semibold).monospacedDigit())
                    .foregroundStyle(.white)
                    .padding(.horizontal, 5)
                    .padding(.vertical, 2)
                    .background(.black.opacity(0.62), in: Capsule())
                    .padding(4)
            }
        }
        .accessibilityHidden(true)
        .task(id: summary.thumbnailURL) {
            guard let url = summary.thumbnailURL, url.isFileURL else { localImage = nil; return }
            let loaded = await Task.detached(priority: .utility) { () -> UIImage? in
                guard let source = CGImageSourceCreateWithURL(url as CFURL, nil),
                      let cg = CGImageSourceCreateThumbnailAtIndex(source, 0, [
                        kCGImageSourceCreateThumbnailFromImageAlways: true,
                        kCGImageSourceThumbnailMaxPixelSize: 168,
                        kCGImageSourceCreateThumbnailWithTransform: true
                      ] as CFDictionary) else { return nil }
                return UIImage(cgImage: cg)
            }.value
            guard !Task.isCancelled else { return }
            localImage = loaded
        }
    }
}

struct CaptureDetailView: View {
    @Bindable var session: CaptureSession
    let draft: CaptureDraft
    let resume: (CaptureDraft) -> Void
    let addPlacements: (CaptureDraft) -> Void
    let removeDraft: (CaptureDraft) -> Bool
    @Environment(\.dismiss) private var dismiss
    @State private var block: JSONValue?
    @State private var latest: CaptureDraft?
    @State private var loading = false
    @State private var resolving = false
    private var current: CaptureDraft { latest ?? draft }
    @State private var problem: String?

    var body: some View {
        List {
            Section {
                if current.isCanceled || (current.deliveryState != nil && current.phase != .saved) {
                    CaptureStatusView(draft: current, showTitle: false)
                } else {
                    Label(HistoryRow.status(current), systemImage: current.phase == .saved ? "checkmark.circle" : "clock")
                    if let problem = current.problem, current.phase != .saved { Text(problem).font(.callout).foregroundStyle(.secondary) }
                }
                if let shown = block ?? current.savedBlock { BlockContentView(block: shown) }
                else {
                    Text(HistoryRow.title(current)).font(.headline)
                    if let description = current.descriptionOverride, !description.isEmpty { CaptureTextView(text: description, accessibilityPrefix: "history.description") }
                    if loading { ProgressView("Loading block…") }
                }
                if let problem { Text(problem).font(.callout).foregroundStyle(.secondary) }
            }
            if !current.isCanceled && (current.deliveryState == nil || current.phase == .saved) {
                Section("Channels") {
                    ForEach(current.selection.channels) { channel in Link(destination: channel.url) { ChannelIdentity(channel: channel) } }
                }
            }
            Section {
                if let id = current.blockID { Link("Open in Are.na", destination: blockURL(id)) }
                if let url = URL(string: current.input) { Link("Original source", destination: url) }
                Text(current.updatedAt, format: .dateTime.day().month().year().hour().minute()).foregroundStyle(.secondary)
            }
            if !current.isCanceled, current.canAddPlacements {
                Section {
                    Button("Add to channels") { addPlacements(current) }
                        .disabled(session.busy).accessibilityIdentifier("history.add-placements")
                }
            }
            if !current.isCanceled, current.phase != .saved {
                Section {
                    if current.isActiveCapture {
                        Button(resolving ? "Resolving…" : "Resolve save") {
                            guard !resolving else { return }
                            resolving = true
                            Task {
                                _ = await session.resolveStuckCaptures()
                                latest = session.historyDraft(current.id)
                                resolving = false
                            }
                        }
                        .disabled(resolving || session.busy)
                        .accessibilityIdentifier("history.resolve-save")
                    }
                    Button(current.deliveryState?.stopRequested == true ? "Review paused save" : (current.blockID != nil || current.phase == .uncertain ? "Review save" : "Resume capture")) { resume(current) }
                        .disabled(session.busy)
                }
            }
            if session.canCancelCapture(CaptureHistorySummary(draft: current)) {
                Section {
                    Button("Cancel save", role: .destructive) {
                        if session.cancelCapture(current.id) { latest = session.historyDraft(current.id) }
                    }.accessibilityIdentifier("history.cancel-save")
                }
            }
        }
        .navigationTitle("Capture").navigationBarTitleDisplayMode(.inline)
        .toolbar {
            if session.canDeleteDraft(current) {
                ToolbarItem(placement: .topBarTrailing) {
                    Button("Delete", role: .destructive) { if removeDraft(current) { dismiss() } }
                        .accessibilityIdentifier("history.delete-draft")
                }
            }
        }
        .task(id: draft.id) {
            latest = session.historyDraft(draft.id)
        }
        .onChange(of: session.deliveryRevision) { latest = session.historyDraft(draft.id) }
        .onChange(of: session.transferRevision) { latest = session.historyDraft(draft.id) }
        .task(id: current.blockID) {
            guard let id = current.blockID, let api = session.api else { return }
            loading = true
            defer { loading = false }
            do { block = try await api.block(id) }
            catch { problem = "Could not refresh this block. \(error.localizedDescription)" }
        }
    }
}

struct DeletedDraftsView: View {
    @Bindable var session: CaptureSession
    @State private var deleted: [DeletedCapture] = []
    @State private var problem: String?

    var body: some View {
        List {
            if let problem {
                ContentUnavailableView("Deleted captures couldn’t load", systemImage: "exclamationmark.triangle", description: Text(problem))
                Button("Try again") { reload() }
            } else if deleted.isEmpty { ContentUnavailableView("No deleted captures", systemImage: "trash") }
            else { ForEach(deleted) { capture in
                HStack {
                    HistoryRow(draft: capture.draft)
                    Spacer()
                    Button("Restore") {
                        do { try session.restoreDeletedDrafts([capture.id]); reload() }
                        catch { problem = error.localizedDescription }
                    }.buttonStyle(.borderless).accessibilityIdentifier("history.restore.\(capture.id)")
                }
            } }
        }.navigationTitle("Deleted captures")
            .task { reload() }.onChange(of: session.deliveryRevision) { reload() }
    }

    private func reload() {
        do { deleted = try session.deletedDrafts(); problem = nil }
        catch { problem = error.localizedDescription }
    }
}

#endif
