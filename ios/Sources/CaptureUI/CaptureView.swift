#if os(iOS)
import AVKit
import CaptureCore
import ImageIO
import PDFKit
import SwiftUI
import UIKit
import UniformTypeIdentifiers

public struct CaptureRootView: View {
    private struct SoundtrackChoice: Identifiable {
        let id: String
        let label: String
    }
    private struct PreviewInvalidationKey: Equatable {
        var draftID: UUID?
        var phase: CapturePhase?
        var busy: Bool
        var policy: JSONValue?
        var plan: JSONValue?
        var inCaptureTab: Bool
    }

    private struct ContinuationOffer {
        let operationID: UUID
        let channelIDs: Set<Int>
        let channels: [Channel]
    }

    @Bindable var session: CaptureSession
    let isExtension: Bool
    let completion: (() -> Void)?
    let storageReport: (() -> Void)?
    @Environment(\.scenePhase) private var scenePhase
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var tab = CaptureTab.capture
    @State private var pdfPreviewURL: URL?
    @State private var importingPDF = false
    @State private var pdfImportDraftID: UUID?
    @State private var channels = false
    @State private var retryConfirmation = false
    @State private var continuationOffer: ContinuationOffer?
    @State private var continuationRequest: ContinuationOffer?
    @State private var continuationConfirmation = false
    @State private var offeredClipboard = -1
    @State private var historyPath: [UUID] = []
    @State private var savedNotice: CaptureDraft?
    @State private var compositionPreview: NativeMediaPreview?
    private var compositionPreviewURL: URL? { compositionPreview?.fileURL }
    @State private var compositionPreviewProblem: String?
    @State private var compositionPreviewIsLoading = false
    @State private var compositionPreviewTask: Task<Void, Never>?
    @State private var compositionPreviewTicket = UUID()
    @State private var expandedSourceIndex: Int?
    @State private var showOptions = false
    @State private var shareAutoDismissTask: Task<Void, Never>?
    @State private var pasteProblem: String?
    @State private var pickerDetent: PresentationDetent = .large
    @FocusState private var focusedField: CaptureField?

    public init(session: CaptureSession, isExtension: Bool = false, completion: (() -> Void)? = nil, storageReport: (() -> Void)? = nil) {
        self.session = session
        #if DEBUG && targetEnvironment(simulator)
        self.isExtension = isExtension || ProcessInfo.processInfo.environment["CAPTURE_UI_PRESENTATION"] == "share"
        if ProcessInfo.processInfo.environment["CAPTURE_UI_INITIAL_TAB"] == "history" {
            _tab = State(initialValue: .history)
        }
        if ProcessInfo.processInfo.environment["CAPTURE_UI_OPEN_PICKER"] == "1" {
            _channels = State(initialValue: true)
        }
        #else
        self.isExtension = isExtension
        #endif
        self.completion = completion
        self.storageReport = storageReport
    }

    public var body: some View {
        Group {
            if session.account == nil {
                NavigationStack {
                    if isExtension {
                        ContentUnavailableView("Connect Are.na first", systemImage: "link", description: Text("Open Capture to connect Are.na."))
                            .toolbar { ToolbarItem(placement: .cancellationAction) { Button("Close") { completion?() } } }
                    } else { ConnectView(session: session) }
                }
            } else if isExtension {
                NavigationStack {
                    if session.receivingShareInput {
                        ProgressView("Reading link").frame(maxWidth: .infinity, maxHeight: .infinity)
                            .accessibilityIdentifier("capture.share.loading")
                            .navigationTitle("Capture").navigationBarTitleDisplayMode(.inline)
                            .toolbar { ToolbarItem(placement: .cancellationAction) { Button("Close") { completion?() } } }
                    } else { composer }
                }
            } else {
                TabView(selection: $tab) {
                    NavigationStack { composer }
                        .tabItem {
                            Label {
                                Text("Capture")
                            } icon: {
                                Image("CaptureTab", bundle: .module).renderingMode(.template)
                                    .accessibilityHidden(true)
                            }
                        }.tag(CaptureTab.capture)
                    NavigationStack(path: $historyPath) {
                        DraftsView(session: session, resume: { draft in
                            session.resumeFromHistory(draft)
                            tab = .capture
                        }, addPlacements: { draft in
                            session.addPlacements(to: draft)
                            if session.isAddingPlacements { tab = .capture }
                        })
                    }.tabItem { Label("History", systemImage: "clock") }
                        .badge(session.activeCaptureCount).tag(CaptureTab.history)
                    NavigationStack { SettingsView(session: session, exportStorageReport: storageReport) }
                        .tabItem { Label("Settings", systemImage: "gearshape") }.tag(CaptureTab.settings)
                }
            }
        }
        .tint(.primary)
        .preferredColorScheme(fixtureColorScheme)
        .fileImporter(isPresented: $importingPDF, allowedContentTypes: [.pdf]) { result in
            do {
                let file = try result.get()
                guard let id = pdfImportDraftID else { return }
                try session.importPDFFile(file, for: id)
            } catch let error as CocoaError where error.code == .userCancelled { }
            catch { session.problem = error.localizedDescription }
            pdfImportDraftID = nil
        }
        .sheet(isPresented: Binding(get: { pdfPreviewURL != nil }, set: { if !$0 { pdfPreviewURL = nil } })) {
            if let url = pdfPreviewURL {
                NavigationStack {
                    CapturePDFDocumentView(url: url)
                        .ignoresSafeArea(edges: .bottom)
                        .navigationTitle("PDF").navigationBarTitleDisplayMode(.inline)
                        .toolbar {
                            ToolbarItem(placement: .confirmationAction) {
                                Button("Done") { pdfPreviewURL = nil }.accessibilityIdentifier("capture.pdf.close")
                            }
                        }
                }
            }
        }
        .alert("Capture", isPresented: Binding(get: { session.problem != nil }, set: { if !$0 { session.problem = nil } })) {
            Button("OK") { session.problem = nil }
        } message: { Text(session.problem ?? "") }
        .onChange(of: session.draft?.phase) { _, _ in acknowledgeSave(); refreshContinuationOffer() }
        .onChange(of: session.draft?.id) { _, _ in refreshContinuationOffer() }
        .onChange(of: session.deliveryRevision) { _, _ in
            refreshContinuationOffer()
            if let savedNotice, session.historyDraft(savedNotice.id)?.isCanceled == true { self.savedNotice = nil }
        }
        .onChange(of: session.busy) { _, busy in if !busy { acknowledgeSave() } }
        .onChange(of: previewInvalidationKey) { _, _ in resetCompositionPreview() }
        .onChange(of: session.draft?.input) { _, input in
            if input?.isEmpty == false && session.draft?.phase != .saved { savedNotice = nil }
        }
        .onChange(of: session.account?.id) { _, _ in savedNotice = nil; historyPath = [] }
        .onChange(of: session.foregroundWorkTicket) { _, ticket in
            guard let ticket, session.allowsForegroundWork(ticket) else { return }
            refreshContinuationOffer()
            acknowledgeSave()
            offerClipboard()
        }
        .onChange(of: scenePhase) { _, phase in
            #if DEBUG
            session.logLockState("scenePhase.\(phase)")
            #endif
            if phase == .active {
                guard let ticket = session.foregroundWorkTicket else { return }
                if !isExtension {
                    do { try session.prepareForegroundDelivery() } catch { session.problem = error.localizedDescription }
                }
                session.refreshSharedIntake()
                if !session.busy {
                    do { try session.reloadAccount() } catch { session.problem = error.localizedDescription }
                }
                Task { await session.resumeForegroundDelivery(ifAdmitted: ticket) }
                offerClipboard()
            } else {
                session.persistOrReport()
                if phase == .background { session.releaseStoreForSuspension() }
            }
        }
        .task { await resumeForegroundOnAppearance() }
        .onDisappear { resetCompositionPreview() }
    }

    @MainActor private func resumeForegroundOnAppearance() async {
        #if DEBUG
        session.logLockState("sceneTask")
        #endif
        guard let ticket = session.foregroundWorkTicket else { return }
        if scenePhase == .active && !isExtension {
            do { try session.prepareForegroundDelivery() } catch { session.problem = error.localizedDescription }
        }
        await session.resumeForegroundDelivery(ifAdmitted: ticket)
        guard session.allowsForegroundWork(ticket) else { return }
        refreshContinuationOffer()
        if session.draft?.phase == .editing && session.draft?.input.isEmpty == false { session.resolve() }
        acknowledgeSave()
        offerClipboard()
    }

    private var fixtureColorScheme: ColorScheme? {
        #if DEBUG && targetEnvironment(simulator)
        if ProcessInfo.processInfo.environment["CAPTURE_UI_FIXTURE"] != nil {
            return ProcessInfo.processInfo.environment["CAPTURE_UI_STYLE"] == "dark" ? .dark : .light
        }
        #endif
        return nil
    }

    private var previewInvalidationKey: PreviewInvalidationKey {
        PreviewInvalidationKey(draftID: session.draft?.id, phase: session.draft?.phase,
                               busy: session.busy, policy: session.draft?.compositionPolicy,
                               plan: session.preview?.plan, inCaptureTab: tab == .capture)
    }

    private var locked: Bool {
        session.busy || session.draft?.blockID != nil || [.queued, .creating, .checking, .uncertain, .saved].contains(session.draft?.phase ?? .editing)
    }

    private var pending: Bool {
        [.queued, .creating, .checking].contains(session.draft?.phase ?? .editing)
    }

    private var destinationsLocked: Bool {
        session.busy || [.queued, .creating, .checking, .uncertain, .saved].contains(session.draft?.phase ?? .editing)
    }

    private var continuableSubmission: ContinuationOffer? {
        guard let offer = continuationOffer, session.draft?.id == offer.operationID,
              session.draft?.isCanceled != true else { return nil }
        return offer
    }

    private var sourceControlLayout: AnyLayout {
        dynamicTypeSize.isAccessibilitySize
            ? AnyLayout(VStackLayout(alignment: .leading, spacing: 12))
            : AnyLayout(HStackLayout(alignment: .center, spacing: 12))
    }

    private var threadBinding: Binding<Bool> {
        Binding(get: { session.canExpandAtprotoThread ? session.expandsAtprotoThread : session.importsLinearThread },
                set: { session.canExpandAtprotoThread ? session.setAtprotoThreadExpansion($0) : session.setLinearThreadImport($0) })
    }

    private var hasSecondaryOptions: Bool {
        guard session.draft?.isPlacementOnly != true else { return false }
        let hasQuotes = session.preview?.hasQuotes == true
        let hasParents = session.preview?.hasParentContext == true
        let hasAudio = soundtrackChoices.count > 1
        let hasSourceOverride = session.preview?.kind == "url" && session.draft?.pdfInput == nil
        return hasQuotes || hasParents || hasAudio || hasSourceOverride || canOfferCompositionPreview
    }

    private var optionsSummary: String? {
        var parts: [String] = []
        if let depth = session.draft?.quoteDepth { parts.append(depth.title) }
        if let depth = session.draft?.parentDepth, depth != .levels(0) { parts.append("Parents: \(depth.title)") }
        if effectiveSoundtrackChoice != "auto" { parts.append("Audio: \(effectiveSoundtrackChoice.capitalized)") }
        if session.draft?.sourceURLOverride?.isEmpty == false { parts.append("Custom link") }
        return parts.isEmpty ? nil : parts.joined(separator: " · ")
    }

    private var composer: some View {
      ScrollViewReader { scrollProxy in
        Form {
            #if DEBUG && targetEnvironment(simulator)
            if ProcessInfo.processInfo.environment["CAPTURE_UI_FIXTURE"] == "background" {
                Section("Background transport fixture") { FixtureBackgroundView(directory: session.container) }
            }
            #endif
            if !session.incomingLinks.isEmpty {
                Section("Shared links") {
                    ForEach(session.incomingLinks, id: \.self) { link in
                        Button(session.incomingLabel(link)) { session.useIncoming(link) }.lineLimit(2)
                            .disabled(session.busy)
                    }
                }
            }
            if session.draft?.isCanceled == true {
                if let result = session.draft { Section { deliveryStatus(result) } }
                if let block = session.savedBlock { Section { BlockContentView(block: block, showTitle: false) } }
            } else if session.draft?.phase == .saved {
                if let result = session.draft { Section { deliveryStatus(result) } }
                Section {
                    if let block = session.savedBlock { BlockContentView(block: block, showTitle: false) }
                    else { Text("Saved to Are.na.").foregroundStyle(.secondary) }
                }
            } else {
                if let current = session.draft, pending || current.phase == .uncertain {
                    Section { deliveryStatus(current) }
                }
                if session.draft?.blockID == nil && !pending && session.draft?.phase != .uncertain {
                  Section {
                    ForEach(session.sourceRows.indices, id: \.self) { index in
                        sourcePostRow(at: index)
                        .listRowInsets(EdgeInsets(top: session.sourceRows.count == 1 ? 8 : 6,
                                                  leading: 16, bottom: 6, trailing: 16))
                        .swipeActions {
                            Button("Remove", role: .destructive) { session.removeSource(at: index); expandedSourceIndex = nil }
                                .disabled(locked)
                        }
                    }
                    sourceExtras
                    if session.draft?.originalLinkOnly == true {
                        Text("Original link only. Source content and media aren’t included.")
                            .font(.callout).foregroundStyle(.secondary)
                            .fixedSize(horizontal: false, vertical: true)
                            .accessibilityIdentifier("capture.original-link.notice")
                    }
                    if !destinationsLocked { destinationRow }
                    if [.preparing, .failed].contains(session.draft?.phase ?? .editing) { sourceReadingRow }
                  }
                }
                if !destinationsLocked && session.draft?.blockID != nil {
                    Section { destinationRow }
                }
                if !pending && session.draft?.phase != .uncertain &&
                    (session.preview != nil || session.draft?.titleOverride != nil || session.draft?.descriptionOverride != nil ||
                     (locked && session.draft?.isPlacementOnly == true)) {
                    Section {
                      if session.draft?.isPlacementOnly == true, let block = session.savedBlock {
                        BlockContentView(block: block)
                      } else {
                        VStack(alignment: .leading, spacing: 14) {
                            TextField("Title", text: Binding(get: { session.editorTitle }, set: session.setTitle), axis: .vertical)
                                .font(.title3.weight(.semibold)).lineLimit(1...5)
                                .accessibilityLabel("Block title").accessibilityIdentifier("capture.title")
                                .focused($focusedField, equals: .title).disabled(locked)
                                .listRowSeparator(.hidden)
                            if let preview = session.preview, let path = preview.pdfPath {
                                Button {
                                    pdfPreviewURL = URL(fileURLWithPath: path)
                                } label: {
                                    Label("Preview PDF\(preview.pdfPageCount.map { " · \($0) pages" } ?? "")", systemImage: "doc.richtext")
                                }
                                .accessibilityIdentifier("capture.pdf-preview")
                                .buttonStyle(.borderless)
                            }
                            if let original = session.draft?.pdfInput?.originalURL, let url = URL(string: original) {
                                Link("Open original link", destination: url).accessibilityIdentifier("capture.pdf-original-link")
                            } else if let preview = session.preview {
                                if preview.plan?["block"]?["contentType"] == .string("application/pdf"),
                                   session.draft?.sourceURLOverride?.isEmpty == false,
                                   let pdf = URL(string: session.draft?.pdfInput?.originalURL ?? preview.url) {
                                    Link("Open PDF", destination: pdf).accessibilityIdentifier("capture.pdf-link")
                                }
                            }
                            let isSoundCloud = session.preview?.plan?["sources"]?.array.first?["provider"]?.string == "soundcloud"
                            if let plan = session.preview?.plan, isSoundCloud {
                                SoundCloudSourceView(plan: plan, session: session, locked: locked).listRowSeparator(.hidden)
                            }
                            if !isSoundCloud && session.preview?.media.isEmpty == false && singleImageChoice == nil {
                                CaptureMediaSelection(session: session, locked: locked)
                                    .listRowSeparator(.hidden)
                            }
                            CaptureMosaicLayoutSelection(session: session).disabled(locked)
                                .listRowSeparator(.hidden)
                        }
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .listRowSeparator(.hidden)

                        if let url = displayedMediaURL {
                            ZStack(alignment: .topTrailing) {
                                CaptureMediaView(url: url, isVideo: url == session.renderURL && session.renderIsVideo)
                                    .opacity(singleImageChoice.map { session.includedMediaRefs.contains($0.ref) } == false ? 0.42 : 1)
                                    .accessibilityIdentifier(compositionPreviewURL == url ? "capture.composition-preview.image" : "capture.block-media")
                                if let choice = singleImageChoice, session.sourceRows.count == 1 {
                                    renderedImageChoice(choice.ref)
                                        .padding(12)
                                }
                            }
                            .listRowInsets(EdgeInsets())
                            .listRowSeparator(.hidden)
                        }

                        if session.preview?.plan?["block"]?["kind"]?.string == "text",
                           let content = session.preview?.plan?["block"]?["markdown"]?.string, !content.isEmpty {
                            CaptureTextView(text: content)
                        }

                        descriptionEditor

                        if hasSecondaryOptions {
                            DisclosureGroup(isExpanded: $showOptions) {
                                if session.preview?.kind == "url", session.draft?.pdfInput == nil {
                                    TextField("Source URL override", text: Binding(get: { session.draft?.sourceURLOverride ?? "" }, set: session.setSourceURL))
                                        .keyboardType(.URL).textInputAutocapitalization(.never).autocorrectionDisabled()
                                        .accessibilityLabel("Source URL override")
                                        .accessibilityIdentifier("capture.source-override")
                                        .focused($focusedField, equals: .sourceOverride)
                                        .disabled(locked)
                                }
                                if soundtrackChoices.count > 1 {
                                    Picker("Audio", selection: Binding(get: { effectiveSoundtrackChoice }, set: session.setAudio)) {
                                        Text("Auto").tag("auto")
                                        Text("Mix").tag("mix")
                                        ForEach(soundtrackChoices) { choice in Text(choice.label).tag(choice.id) }
                                    }
                                    .accessibilityIdentifier("capture.audio-choice")
                                    .disabled(locked)
                                }
                                if canOfferCompositionPreview {
                                    compositionPreviewControls
                                }
                                if let preview = session.preview, preview.hasParentContext {
                                    Picker("Parent depth", selection: Binding(get: { session.draft?.parentDepth ?? .levels(0) }, set: session.setParentDepth)) {
                                        Text("Selected comment only").tag(CaptureQuoteDepth.levels(0))
                                        ForEach(1...8, id: \.self) { depth in
                                            Text(CaptureQuoteDepth.levels(depth).title).tag(CaptureQuoteDepth.levels(depth))
                                        }
                                        Text("All available (up to 8)").tag(CaptureQuoteDepth.full)
                                    }.pickerStyle(.menu).disabled(locked)
                                        .accessibilityIdentifier("capture.parent-depth")
                                    Picker("Parent presentation", selection: Binding(get: { session.draft?.parentStyle ?? .flat }, set: session.setParentStyle)) {
                                        Text(CaptureParentStyle.flat.title).tag(CaptureParentStyle.flat)
                                        Text(CaptureParentStyle.quote.title).tag(CaptureParentStyle.quote)
                                    }.pickerStyle(.menu).disabled(locked)
                                        .accessibilityIdentifier("capture.parent-style")
                                    if let note = preview.parentContextNote {
                                        Text(note).font(.footnote).foregroundStyle(.secondary)
                                    }
                                }
                                if let preview = session.preview, preview.hasQuotes {
                                    Picker("Quotes", selection: Binding(get: { session.draft?.quoteDepth ?? .levels(2) }, set: session.setQuoteDepth)) {
                                        ForEach(0...max(2, preview.availableQuoteDepth), id: \.self) { depth in
                                            Text(CaptureQuoteDepth.levels(depth).title).tag(CaptureQuoteDepth.levels(depth))
                                        }
                                        Text(CaptureQuoteDepth.full.title).tag(CaptureQuoteDepth.full)
                                    }.pickerStyle(.menu).disabled(locked)
                                        .accessibilityIdentifier("capture.quote-depth")
                                    Picker("Quoted author", selection: Binding(get: { session.draft?.quoteAuthorLink }, set: session.setQuoteAuthorLink)) {
                                        Text("Keep current style").tag(CaptureQuoteAuthorLink?.none)
                                        Text(CaptureQuoteAuthorLink.source.title).tag(CaptureQuoteAuthorLink?.some(.source))
                                        Text(CaptureQuoteAuthorLink.plain.title).tag(CaptureQuoteAuthorLink?.some(.plain))
                                    }.pickerStyle(.menu).disabled(locked)
                                        .accessibilityIdentifier("capture.quote-author-link")
                                }
                            } label: {
                                HStack {
                                    Text("Options").font(.subheadline)
                                    Spacer()
                                    if let summary = optionsSummary {
                                        Text(summary).font(.caption).foregroundStyle(.secondary).lineLimit(1)
                                    }
                                }
                            }
                            .accessibilityIdentifier("capture.options")
                        }

                        if let note = session.preview?.threadCoverageNote {
                            Text(note).font(.footnote).foregroundStyle(.secondary)
                                .accessibilityIdentifier("capture.thread-coverage")
                        }
                        if let raw = session.preview?.plan?["block"]?["canonicalSource"]?.string ?? session.preview?.url,
                           (session.preview?.plan?["sources"]?.array.count ?? 1) <= 1,
                           let source = URL(string: raw), ["http", "https"].contains(source.scheme?.lowercased() ?? "") {
                            Link(destination: source) {
                                Label("Source · \(source.host ?? "Link")", systemImage: "arrow.up.right")
                                    .font(.subheadline.weight(.medium)).foregroundStyle(.secondary)
                                    .fixedSize(horizontal: false, vertical: true)
                            }
                            .tint(.primary)
                            .accessibilityLabel("Open source, \(source.absoluteString)")
                            .accessibilityIdentifier("capture.resolved-link")
                        }
                      }
                    }
                    .id("capture.block-preview")
                }
                if session.busy && !pending && session.draft?.phase != .preparing {
                    Section {
                        ProgressView(session.progress.isEmpty ? "Preparing…" : session.progress)
                            .font(.callout)
                    }
                }
                if let problem = session.draft?.problem,
                   (session.canEditSubmission && session.draft?.deliveryState?.preparationFailureStage == nil) || session.draft?.phase == .uncertain {
                    Section {
                        if !pending && session.draft?.phase != .uncertain { Label(problem, systemImage: "exclamationmark.circle").font(.callout) }
                        if session.canEditSubmission { Button("Edit capture") { session.editSubmission() } }
                        if session.draft?.phase == .uncertain {
                            Text("The save may have reached Are.na. Check these channels before trying again.").font(.callout)
                            ForEach(session.draft?.selection.channels ?? []) { channel in Link(channel.label, destination: channel.url) }
                            Button("Resolve now") { Task { _ = await session.resolveStuckCaptures() } }
                            Button("Save again…") { retryConfirmation = true }
                        }
                    }
                }
            }
        }
        .listSectionSpacing(16)
        .animation(reduceMotion ? nil : .easeInOut(duration: 0.2), value: session.draft?.phase)
        .contentMargins(.top, isExtension ? 8 : 16, for: .scrollContent)
        .navigationTitle("Capture")
        .navigationBarTitleDisplayMode(isExtension || dynamicTypeSize.isAccessibilitySize ? .inline : .large)
        .scrollDismissesKeyboard(.interactively)
        .toolbar {
            ToolbarItemGroup(placement: .keyboard) {
                Spacer()
                Button("Done") { focusedField = nil }.accessibilityIdentifier("capture.keyboard.done")
            }
            ToolbarItem(placement: .cancellationAction) {
                if session.isAddingPlacements {
                    Button("Cancel") { session.cancelPlacements() }.disabled(session.busy)
                        .accessibilityIdentifier("capture.cancel-placements")
                } else if session.isResumingHistory {
                    Button("Cancel") { session.cancelHistoryResume() }.disabled(session.busy)
                        .accessibilityIdentifier("capture.cancel-history")
                } else if isExtension { Button("Close") { shareAutoDismissTask?.cancel(); completion?() } }
            }
            ToolbarItem(placement: .topBarLeading) {
                if !isExtension && session.draft?.hasDraftContent == true {
                    Button {
                        focusedField = nil; channels = false; savedNotice = nil; showOptions = false
                        session.newCapture()
                    } label: { Image(systemName: "plus") }
                        .disabled(session.busy)
                        .accessibilityLabel("New capture")
                        .accessibilityHint("Keep this capture and start with an empty link")
                        .accessibilityIdentifier("capture.new")
                }
            }
            ToolbarItemGroup(placement: .confirmationAction) {
                if session.draft?.isCanceled == true || session.draft?.phase == .saved {
                    if isExtension { Button("Done") { shareAutoDismissTask?.cancel(); completion?() } }
                } else if continuableSubmission != nil {
                    Button("Continue") {
                        continuationRequest = continuableSubmission
                        continuationConfirmation = true
                    }
                        .accessibilityLabel("Continue save")
                        .accessibilityIdentifier("capture.toolbar.continue")
                    if isExtension { Button("Done") { shareAutoDismissTask?.cancel(); completion?() } }
                } else if pending {
                    if !isExtension, let current = session.draft, session.canCheck(current.id), current.deliveryState?.preparationFailureStage == nil {
                        if current.deliveryState?.stopRequested == true {
                            Button("Stopping…") { }.disabled(true)
                        } else {
                            Button("Stop") { session.stopSave(current.id) }
                                .accessibilityLabel("Stop save")
                                .accessibilityIdentifier("capture.toolbar.stop")
                        }
                    }
                    if isExtension { Button("Done") { shareAutoDismissTask?.cancel(); completion?() } }
                } else {
                    Button(session.isAddingPlacements ? "Apply" : "Save") {
                        focusedField = nil
                        Task {
                            let submitted = await session.save()
                            if submitted, isExtension {
                                UIImpactFeedbackGenerator(style: .soft).impactOccurred(intensity: 0.35)
                                scheduleShareAutoDismiss()
                            }
                        }
                    }
                        .fontWeight(.semibold)
                        .foregroundStyle(destinationsLocked || !session.canSubmitCapture ? Color.primary.opacity(0.3) : Color.primary)
                        .disabled(destinationsLocked || !session.canSubmitCapture)
                }
            }
        }
        .sheet(isPresented: $channels) {
            NavigationStack {
                ChannelPicker(session: session, onClose: { channels = false }, onSaved: {
                    if isExtension { scheduleShareAutoDismiss() }
                })
            }
                .presentationDetents(availablePickerDetents, selection: $pickerDetent)
                .presentationBackground(Color(uiColor: .systemBackground))
                .presentationDragIndicator(.visible)
        }
        .safeAreaInset(edge: .bottom) {
            if !isExtension, let savedNotice {
                Button {
                    historyPath = [savedNotice.id]; tab = .history; self.savedNotice = nil
                } label: {
                    Label("Saved", systemImage: "checkmark.circle.fill").font(.subheadline.weight(.medium))
                        .padding(.horizontal, 20).padding(.vertical, 12)
                }
                .buttonStyle(.bordered)
                .accessibilityLabel("Saved to Are.na")
                .accessibilityHint("Show the saved capture in History")
                .accessibilityIdentifier("capture.saved-notice")
                .padding(.bottom, 8)
            }
        }
        .task(id: savedNotice?.id) {
            guard savedNotice != nil, !UIAccessibility.isVoiceOverRunning,
                  !UIAccessibility.isSwitchControlRunning else { return }
            try? await Task.sleep(for: .seconds(4))
            guard !Task.isCancelled, !UIAccessibility.isVoiceOverRunning,
                  !UIAccessibility.isSwitchControlRunning else { return }
            savedNotice = nil
        }
        .confirmationDialog("Save again?", isPresented: $retryConfirmation, titleVisibility: .visible) {
            Button("I checked; save again") { session.retryAfterInspection() }
        } message: { Text("Check your channels in Are.na first. Saving again may create a duplicate block.") }
        .confirmationDialog("Continue this save?", isPresented: $continuationConfirmation, titleVisibility: .visible) {
            if let offer = continuationRequest {
                Button("Continue save") {
                    Task { await session.continueSave(offer.operationID, reaffirmingChannelIDs: offer.channelIDs) }
                }
            }
        } message: {
            if let offer = continuationRequest {
                Text((offer.channelIDs.isEmpty ? "Continue preparing and checking this capture for:\n" : "Check the block and continue saving to these remaining channels:\n")
                     + offer.channels.map(\.label).joined(separator: "\n")
                     + (offer.channelIDs.isEmpty ? "" : "\nAn earlier request may already have reached these channels."))
            }
        }
      }
    }

    private func scheduleShareAutoDismiss() {
        shareAutoDismissTask?.cancel()
        shareAutoDismissTask = Task { @MainActor in
            // Hold briefly (<= 1s) so confirmation is visible before returning to host app.
            try? await Task.sleep(for: .milliseconds(850))
            guard !Task.isCancelled else { return }
            completion?()
        }
    }

    @ViewBuilder
    private func deliveryStatus(_ value: CaptureDraft) -> some View {
        VStack(alignment: .leading, spacing: 16) {
            CaptureStatusView(draft: value)
            if hasInlineStatusActions(value) {
                Divider()
                VStack(alignment: .leading, spacing: 0) { resultLinks(value) }
                    .font(.callout).buttonStyle(.borderless)
            }
            if !isExtension, !value.isCanceled, value.canAddPlacements {
                Divider()
                Button { session.addPlacements(to: value) } label: {
                    Text("Add to channels")
                        .frame(maxWidth: .infinity, minHeight: 44, alignment: .leading)
                        .contentShape(Rectangle())
                }
                    .buttonStyle(.borderless)
                    .foregroundStyle(.primary)
                    .disabled(session.busy).accessibilityIdentifier("capture.add-placements")
            }
        }
    }

    @ViewBuilder
    private func resultLinks(_ value: CaptureDraft) -> some View {
        if !value.isCanceled, value.deliveryState?.preparationFailureStage != nil {
            if let source = try? CaptureInput.selectedPosts(value.input, roles: value.sourceRoles).primary.first {
                Link(destination: source) {
                    Text("Open source").frame(maxWidth: .infinity, minHeight: 44, alignment: .leading).contentShape(Rectangle())
                }
                    .buttonStyle(.plain)
                    .accessibilityIdentifier("capture.failed-source.open")
            }
            if !CaptureSourceAccess.denied(value.problem) {
                Button { Task { await session.checkAgain(value.id) } } label: {
                    Text("Try again").frame(maxWidth: .infinity, minHeight: 44, alignment: .leading).contentShape(Rectangle())
                }
                    .buttonStyle(.plain).disabled(session.busy)
                    .accessibilityIdentifier("capture.preparation.retry")
            }
            if session.canEditSubmission {
                Button { session.editSubmission() } label: {
                    Text("Edit capture").frame(maxWidth: .infinity, minHeight: 44, alignment: .leading).contentShape(Rectangle())
                }
                    .buttonStyle(.plain).disabled(session.busy)
                    .accessibilityIdentifier("capture.preparation.edit")
            }
            if session.canUseOriginalLink { originalLinkChoice }
        } else if !value.isCanceled, value.phase != .saved, session.canCheck(value.id) {
            if value.deliveryState?.stopRequested == true {
                if value.deliveryState?.stage == .attention {
                    if value.blockID != nil || value.phase == .uncertain {
                        Button("Check stop status") { Task { await session.checkAgain(value.id) } }
                            .frame(maxWidth: .infinity, minHeight: 44, alignment: .leading)
                            .contentShape(Rectangle())
                            .buttonStyle(.borderedProminent)
                            .tint(Color.primary).foregroundStyle(Color(uiColor: .systemBackground))
                            .disabled(session.busy).accessibilityIdentifier("capture.check.\(value.id)")
                    }
                }
            } else {
                if value.problem != nil {
                    Button("Check save status") { Task { await session.checkAgain(value.id) } }
                        .frame(maxWidth: .infinity, minHeight: 44, alignment: .leading)
                        .contentShape(Rectangle())
                        .buttonStyle(.borderedProminent)
                        .tint(Color.primary).foregroundStyle(Color(uiColor: .systemBackground))
                        .disabled(session.busy).accessibilityIdentifier("capture.check.\(value.id)")
                }
            }
        }
        if let id = value.blockID {
            Link("Open block in Are.na", destination: blockURL(id))
                .foregroundStyle(.primary)
                .frame(maxWidth: .infinity, minHeight: 44, alignment: .leading)
                .contentShape(Rectangle())
                .accessibilityIdentifier("capture.open.\(value.id)")
        }
    }

    private func hasInlineStatusActions(_ value: CaptureDraft) -> Bool {
        if value.blockID != nil { return true }
        guard !value.isCanceled, value.phase != .saved, session.canCheck(value.id) else { return false }
        if value.deliveryState?.stopRequested == true {
            return value.phase == .uncertain
        }
        return value.problem != nil
    }

    private var destinationRow: some View {
        destinationButton
            .listRowInsets(EdgeInsets(top: 12, leading: 16, bottom: 12, trailing: 16))
    }

    private func sourcePasteButton(at index: Int) -> some View {
        SourcePasteControl { value in
            guard let links = CaptureInput.pasteableSourceText(value) else {
                pasteProblem = "No supported link on the clipboard"
                UINotificationFeedbackGenerator().notificationOccurred(.error)
                UIAccessibility.post(notification: .announcement, argument: pasteProblem)
                return
            }
            pasteProblem = nil
            if index == 0 && session.sourceRows.count == 1 { session.setInput(links) }
            else { session.replaceSource(at: index, with: links) }
            UIImpactFeedbackGenerator(style: .soft).impactOccurred(intensity: 0.28)
        }
        .fixedSize()
        .accessibilityLabel("Paste link")
        .accessibilityIdentifier("capture.paste")
    }

    @ViewBuilder
    private func sourcePostRow(at index: Int) -> some View {
        if session.sourceRows.count > 1 {
            let excerpt = sourceContext(at: index)?["text"]?.string?.trimmingCharacters(in: .whitespacesAndNewlines)
            VStack(alignment: .leading, spacing: 10) {
                Button {
                    withAnimation(reduceMotion ? nil : .easeOut(duration: 0.14)) {
                        expandedSourceIndex = expandedSourceIndex == index ? nil : index
                    }
                } label: {
                    HStack(spacing: 10) {
                        VStack(alignment: .leading, spacing: 4) {
                            sourcePostIdentity(index: index, handle: sourceContext(at: index)?["author"]?["handle"]?.string)
                                .font(.subheadline.weight(.medium))
                            Text(excerpt?.isEmpty == false ? excerpt! : session.sourceRows[index].isEmpty ? "Enter a link" : session.sourceRows[index])
                                .font(.footnote).foregroundStyle(.secondary).lineLimit(2)
                        }.frame(maxWidth: .infinity, alignment: .leading)
                        Image(systemName: expandedSourceIndex == index ? "chevron.up" : "chevron.down")
                            .font(.footnote).foregroundStyle(.tertiary)
                    }
                    .frame(minHeight: 44).contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .accessibilityLabel("Post \(index + 1), \(expandedSourceIndex == index ? "hide details" : "edit link and media")")
                .accessibilityValue(expandedSourceIndex == index ? "Expanded" : "Collapsed")
                .accessibilityIdentifier("capture.source.details.\(index + 1)")
                if expandedSourceIndex == index {
                    sourcePostDetails(at: index)
                        .transition(.opacity)
                }
            }
        } else { sourcePostDetails(at: index) }
    }

    private func sourcePostDetails(at index: Int) -> some View {
        let rowText = session.sourceRows.indices.contains(index) ? session.sourceRows[index] : ""
        let isEmptyRow = rowText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
        return VStack(alignment: .leading, spacing: 10) {
            sourceControlLayout {
                TextField(session.draft?.pdfInput != nil ? "Source link" : "Enter a link", text: Binding(
                    get: {
                        let rows = session.sourceRows
                        guard rows.indices.contains(index) else { return "" }
                        return session.draft?.pdfInput != nil ? session.draft?.sourceURLOverride ?? rows[index] : rows[index]
                    },
                    set: { session.replaceSource(at: index, with: $0) }), axis: .vertical)
                    .font(.subheadline).foregroundStyle(.primary)
                    .frame(maxWidth: .infinity, minHeight: 40, alignment: .leading)
                    .lineLimit(dynamicTypeSize.isAccessibilitySize ? 1...3 : 1...2)
                    .keyboardType(.URL).textInputAutocapitalization(.never).autocorrectionDisabled()
                    .accessibilityLabel("Source post \(index + 1) link")
                    .accessibilityIdentifier("capture.source.\(index + 1)")
                    .focused($focusedField, equals: .source(index))
                if isEmptyRow {
                    sourcePasteButton(at: index)
                } else if session.sourceRows.count == 1 && !locked {
                    Button {
                        showOptions = false
                        session.setInput("")
                    } label: {
                        Image(systemName: "xmark.circle.fill")
                            .font(.body)
                            .foregroundStyle(.tertiary)
                            .frame(width: 32, height: 32)
                    }
                    .buttonStyle(.plain)
                    .accessibilityLabel("Clear link")
                }
            }
            if index == 0, let pasteProblem {
                Text(pasteProblem).font(.footnote).foregroundStyle(.secondary)
                    .accessibilityIdentifier("capture.paste-problem")
            }
            if session.sourceRows.count > 1 {
                sourceControlLayout {
                    sourceTextToggle(at: index)
                    if !dynamicTypeSize.isAccessibilitySize { Spacer(minLength: 8) }
                    Button("Remove post", role: .destructive) {
                        session.removeSource(at: index)
                        expandedSourceIndex = nil
                    }
                    .font(.footnote)
                    .disabled(locked)
                    .accessibilityIdentifier("capture.source.remove.\(index + 1)")
                }
            }

            if session.sourceRows.count > 1,
               let excerpt = sourceContext(at: index)?["text"]?.string?.trimmingCharacters(in: .whitespacesAndNewlines),
               !excerpt.isEmpty {
                Text(excerpt).font(.footnote).foregroundStyle(.secondary)
                    .lineLimit(2)
                    .accessibilityIdentifier("capture.source.excerpt.\(index + 1)")
            }
            if session.sourceRows.count > 1,
               let sources = session.preview?.plan?["sources"]?.array,
               sources.indices.contains(index),
               session.preview?.sourceReviews.indices.contains(index) == true,
               session.preview?.sourceReviews[index].availableMediaCount ?? 0 > 0 {
                Text("Media")
                    .font(.footnote).foregroundStyle(.secondary)
                CaptureMediaSelection(session: session, locked: locked, sourceIndex: index)
            }
        }
        .disabled(locked)
    }

    private func beginPDFImport() {
        focusedField = nil
        pdfImportDraftID = session.draft?.id
        importingPDF = true
    }

    @ViewBuilder
    private var sourceExtras: some View {
        let firstEmpty = session.sourceRows.count == 1 && session.sourceRows.first?.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty != false
        Group {
          if let pdf = session.draft?.pdfInput {
            VStack(alignment: .leading, spacing: 8) {
                Label(pdf.filename, systemImage: "doc.richtext").lineLimit(2)
                    .accessibilityIdentifier("capture.pdf-filename")
                if pdf.originalURL == nil && session.draft?.input.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty == true {
                    Text("Add the source link to save this PDF.").font(.footnote).foregroundStyle(.secondary)
                }
                HStack(spacing: 20) {
                    Button("Replace PDF") { beginPDFImport() }.disabled(locked)
                    Button("Remove PDF", role: .destructive) { session.removePDFFile() }.disabled(locked)
                }
            }
            .padding(.vertical, 4)
          } else if firstEmpty {
            Button { beginPDFImport() } label: {
                Label("Import PDF", systemImage: "doc.badge.plus")
                    .labelStyle(.titleAndIcon)
                    .frame(maxWidth: .infinity, minHeight: 36, alignment: .leading)
                    .contentShape(Rectangle())
            }
            .disabled(locked)
            .accessibilityIdentifier("capture.pdf-import")
          } else {
            sourceControlLayout {
                Button {
                    session.addSource()
                    expandedSourceIndex = session.sourceRows.count - 1
                    focusedField = .source(session.sourceRows.count - 1)
                } label: {
                    Label("Add post", systemImage: "plus")
                        .labelStyle(.titleAndIcon)
                        .fixedSize(horizontal: true, vertical: true)
                }
                .frame(minHeight: 40)
                .contentShape(Rectangle())
                .disabled(locked || session.sourceRows.count >= 20 || session.sourceRows.last?.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty != false)
                .accessibilityIdentifier("capture.source.add")
                if session.canExpandForumMagnumComment {
                    if !dynamicTypeSize.isAccessibilitySize { Spacer(minLength: 8) }
                    Picker("Comment context", selection: Binding(
                        get: { session.forumMagnumExpansion },
                        set: { session.setForumMagnumExpansion($0) })) {
                        Text("Selected only").tag(CaptureThreadExpansion.off)
                        Text("With parents").tag(CaptureThreadExpansion.auto)
                        Text("Nearby replies").tag(CaptureThreadExpansion.on)
                    }
                    .accessibilityIdentifier("capture.comment-context")
                    .accessibilityHint("Parents are limited to six. Nearby replies include up to eight direct replies and same-author continuations.")
                    .disabled(locked)
                } else if session.canImportLinearThread || session.canExpandAtprotoThread {
                    if !dynamicTypeSize.isAccessibilitySize { Spacer(minLength: 8) }
                    Toggle("Import thread", isOn: threadBinding)
                        .fixedSize(horizontal: !dynamicTypeSize.isAccessibilitySize, vertical: true)
                        .frame(maxWidth: dynamicTypeSize.isAccessibilitySize ? .infinity : nil, alignment: .leading)
                        .accessibilityIdentifier("capture.thread-import")
                        .disabled(locked)
                }
            }
          }
        }
        .buttonStyle(.borderless)
        .font(.subheadline)
        .foregroundStyle(.primary)
        .textCase(nil)
        .alignmentGuide(.listRowSeparatorLeading) { $0[.leading] }
        .listRowInsets(EdgeInsets(top: 4, leading: 16, bottom: 4, trailing: 16))
    }

    private var singleImageChoice: (ref: String, url: URL)? {
        guard let media = session.preview?.media, media.count == 1,
              media[0]["kind"]?.string == "image", let ref = media[0]["ref"]?.string,
              let url = session.renderURL ?? media[0]["url"]?.string.flatMap(URL.init(string:)) else { return nil }
        return (ref, url)
    }

    private var displayedMediaURL: URL? {
        if let choice = singleImageChoice { return choice.url }
        if let compositionPreviewURL { return compositionPreviewURL }
        if let path = session.preview?.previewPath { return URL(fileURLWithPath: path) }
        return session.preview?.media.isEmpty != false ? session.renderURL : nil
    }

    private var canOfferCompositionPreview: Bool {
        session.draft?.phase == .ready && !session.busy && session.preview?.kind == "social" &&
            singleImageChoice == nil && session.preview?.plan?["block"]?["kind"]?.string != "audio" && !session.includedMediaRefs.isEmpty
    }

    private var soundtrackChoices: [SoundtrackChoice] {
        guard let plan = session.preview?.plan else { return [] }
        let ordered = CaptureMediaTree.media(in: plan).compactMap { $0["ref"]?.string }
        return CaptureMediaTree.videoSoundtrackSources(in: plan).flatMap { node in
            node.media.compactMap { asset -> SoundtrackChoice? in
                guard let ref = asset["ref"]?.string, let position = ordered.firstIndex(of: ref) else { return nil }
                let handle = node.source["author"]?["handle"]?.string
                let owner = node.ownershipLabel ?? handle.map { "@" + $0.trimmingCharacters(in: CharacterSet(charactersIn:"@")) }
                return SoundtrackChoice(id:ref,label:["Video \(position + 1)",owner].compactMap { $0 }.joined(separator:" · "))
            }
        }
    }

    private var effectiveSoundtrackChoice: String {
        let value = session.draft?.audio ?? "auto"
        return ["auto","mix"].contains(value) || soundtrackChoices.contains(where: { $0.id == value }) ? value : "auto"
    }

    private var previewVideoLimitation: String? {
        guard let plan = session.preview?.plan else { return nil }
        let selected = Set(session.includedMediaRefs)
        let frames = Set((plan["block"]?["frameMedia"]?.array ?? []).compactMap { $0["ref"]?.string })
        let hasFullVideo = CaptureMediaTree.media(in: plan).contains { asset in
            guard let ref = asset["ref"]?.string else { return false }
            return selected.contains(ref) && asset["kind"]?.string == "video" && !frames.contains(ref)
        }
        return hasFullVideo ? "Video preview unavailable" : nil
    }

    @ViewBuilder private var compositionPreviewControls: some View {
        if let limitation = previewVideoLimitation {
            Text(limitation).font(.footnote).foregroundStyle(.secondary)
        } else if compositionPreviewIsLoading {
            HStack(spacing: 10) {
                ProgressView()
                Text("Preparing media")
                Spacer(minLength: 8)
                Button("Cancel preview") { resetCompositionPreview() }
                    .frame(minHeight: 44)
                    .accessibilityIdentifier("capture.composition-preview.cancel")
            }.font(.subheadline)
        } else if compositionPreviewURL != nil {
            HStack {
                Label("Media preview", systemImage: "checkmark.circle")
                Spacer(minLength: 8)
                Button("Hide preview") { resetCompositionPreview() }
                    .frame(minHeight: 44)
                    .accessibilityIdentifier("capture.composition-preview.hide")
            }.font(.subheadline)
        } else {
            Button("Preview media", systemImage: "eye") { startCompositionPreview() }
                .font(.subheadline)
                .frame(minHeight: 44, alignment: .leading)
                .accessibilityIdentifier("capture.composition-preview.start")
        }
        if let compositionPreviewProblem {
            Text("Preview unavailable: \(compositionPreviewProblem)")
                .font(.footnote).foregroundStyle(.secondary)
                .accessibilityIdentifier("capture.composition-preview.problem")
        }
    }

    @MainActor private func resetCompositionPreview() {
        compositionPreviewTask?.cancel(); compositionPreviewTask = nil
        compositionPreviewTicket = UUID()
        compositionPreview?.discard()
        compositionPreview = nil
        compositionPreviewProblem = nil
        compositionPreviewIsLoading = false
    }

    @MainActor private func startCompositionPreview() {
        guard canOfferCompositionPreview, previewVideoLimitation == nil,
              let draft = session.draft, let plan = session.preview?.plan else { return }
        resetCompositionPreview()
        let ticket = compositionPreviewTicket
        compositionPreviewIsLoading = true
        compositionPreviewTask = Task {
            do {
                let prepared = try await session.previewComposition(plan: plan, draftID: draft.id)
                try Task.checkCancellation()
                guard compositionPreviewTicket == ticket, session.draft?.id == draft.id,
                      session.draft?.phase == .ready, session.preview?.plan == plan else {
                    prepared.discard()
                    return
                }
                compositionPreview = prepared
                compositionPreviewIsLoading = false
                compositionPreviewTask = nil
            } catch is CancellationError {
                if compositionPreviewTicket == ticket { compositionPreviewIsLoading = false; compositionPreviewTask = nil }
            } catch {
                if compositionPreviewTicket == ticket {
                    compositionPreviewProblem = error.localizedDescription
                    compositionPreviewIsLoading = false
                    compositionPreviewTask = nil
                }
            }
        }
    }

    private func renderedImageChoice(_ ref: String) -> some View {
        let included = session.includedMediaRefs.contains(ref)
        return Button { session.toggleMedia(ref) } label: {
            Image(systemName: included ? "checkmark.circle.fill" : "circle")
                .font(.body)
                .frame(width: 32, height: 32)
                .background(.regularMaterial, in: Circle())
                .frame(width: 44, height: 44)
        }
        .buttonStyle(.plain)
        .disabled(locked)
        .accessibilityLabel(included ? "Exclude image" : "Include image")
        .accessibilityValue(included ? "Included" : "Excluded")
        .accessibilityIdentifier("capture.media.asset.\(ref)")
    }

    private var descriptionEditor: some View {
        TextField("Description", text: Binding(get: { session.editorDescription }, set: session.setDescription), axis: .vertical)
            .font(.subheadline).lineLimit(1...14)
            .accessibilityLabel("Block description")
            .accessibilityIdentifier("capture.description")
            .focused($focusedField, equals: .description)
            .disabled(locked)
    }

    @ViewBuilder
    private var destinationButton: some View {
        Button {
            #if DEBUG && targetEnvironment(simulator)
            pickerDetent = ProcessInfo.processInfo.environment["CAPTURE_UI_HALF_PICKER"] == "1" ? .medium : .large
            #else
            pickerDetent = .large
            #endif
            channels = true
        } label: { compactDestinationRow.contentShape(Rectangle()) }
            .buttonStyle(.plain)
    }

    private var availablePickerDetents: Set<PresentationDetent> {
        #if DEBUG && targetEnvironment(simulator)
        if ProcessInfo.processInfo.environment["CAPTURE_UI_HALF_PICKER"] == "1" { return [.medium] }
        #endif
        return dynamicTypeSize.isAccessibilitySize ? [.large] : [.medium, .large]
    }

    private var sourceReadingRow: some View {
        let reading = session.draft?.phase == .preparing
        return VStack(alignment: .leading, spacing: 12) {
            HStack(spacing: 12) {
                ZStack {
                    Image(systemName: "exclamationmark.circle").opacity(reading ? 0 : 1)
                    ProgressView().controlSize(.small).opacity(reading ? 1 : 0)
                }.frame(width: 22, height: 22).accessibilityHidden(true)
                VStack(alignment: .leading, spacing: 4) {
                    Text(reading ? "Reading link" : "Couldn’t read this link").font(.subheadline.weight(.medium))
                    Text(session.draft?.problem.map(CaptureSourceAccess.message) ?? "")
                        .font(.footnote).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
                        .opacity(reading && session.draft?.problem != nil ? 0 : 1)
                        .accessibilityHidden(reading && session.draft?.problem != nil)
                        .overlay(alignment: .topLeading) {
                            if reading && session.draft?.problem != nil {
                                Text("Trying again…").font(.footnote).foregroundStyle(.secondary)
                            }
                        }
                }.frame(maxWidth: .infinity, alignment: .leading)
            }
            if !reading, session.draft?.pdfInput == nil, CaptureSourceAccess.pdfNeedsHost(session.draft?.problem),
               let source = try? CaptureInput.singleURL(session.draft?.input ?? "") {
                Link("Open in Safari", destination: source).accessibilityIdentifier("capture.pdf-browser")
                Text("If this is a PDF that needs confirmation, download it in Safari, then share the PDF to Capture or choose Import PDF.")
                    .font(.footnote).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
            }
            if !reading, CaptureSourceAccess.originalLinkAvailable(session.draft?.problem),
               let source = try? CaptureInput.selectedPosts(session.draft?.input ?? "", roles: session.draft?.sourceRoles).primary.first {
                Link(destination: source) {
                    Text("Open source").frame(maxWidth: .infinity, minHeight: 44, alignment: .leading).contentShape(Rectangle())
                }
                    .buttonStyle(.plain)
                    .accessibilityIdentifier("capture.failed-source.open")
                if session.canUseOriginalLink { originalLinkChoice }
            }
            if reading || !CaptureSourceAccess.originalLinkAvailable(session.draft?.problem)
                || CaptureSourceAccess.tiktokMediaUnavailable(session.draft?.problem) {
                Button(reading ? "Stop" : "Try again") {
                    if reading { session.cancelSourceRead() } else { session.resolve() }
                }
                .frame(minHeight: 44).accessibilityIdentifier("capture.source-action")
            }
        }
        .padding(.vertical, 4)
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("capture.source-status")
        .animation(reduceMotion ? nil : .easeInOut(duration: 0.2), value: reading)
    }

    private var originalLinkChoice: some View {
        VStack(alignment: .leading, spacing: 4) {
            Button { session.useOriginalLink() } label: {
                Text("Use original link").frame(maxWidth: .infinity, minHeight: 44, alignment: .leading).contentShape(Rectangle())
            }
            .buttonStyle(.plain).accessibilityIdentifier("capture.original-link.choose")
            Text("Source content and media won't be included.")
                .font(.footnote).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
        }
    }

    private func sourcePostIdentity(index: Int, handle: String?) -> some View {
        Text(handle.map { $0.hasPrefix("@") ? $0 : "@" + $0 } ??
             URL(string: session.sourceRows[index])?.host ?? "New post")
            .lineLimit(1)
    }

    private func sourceTextToggle(at index: Int) -> some View {
        let includesText = session.sourceRole(at: index) == .primary
        let lastTextPost = includesText && session.sourceRows.indices.filter { session.sourceRole(at: $0) == .primary }.count <= 1
        return Toggle("Include text", isOn: Binding(
            get: { session.sourceRole(at: index) == .primary },
            set: { session.setSourceRole(at: index, to: $0 ? .primary : .extra) }))
            .font(.footnote)
            .fixedSize(horizontal: !dynamicTypeSize.isAccessibilitySize, vertical: true)
            .frame(minHeight: 44)
            .disabled(locked || lastTextPost)
            .accessibilityLabel("Include text from post \(index + 1)")
            .accessibilityHint(lastTextPost ? "Include text from at least one post" : "")
            .accessibilityIdentifier("capture.source.role.\(index + 1)")
    }

    private var compactDestinationRow: some View {
        let selected = session.actualDestinations
        return VStack(alignment: .leading, spacing: 7) {
            Text("Add to").font(.footnote).foregroundStyle(.primary)
            HStack(alignment: .center, spacing: 10) {
                destinationSummary(selected)
                    .frame(maxWidth: .infinity, alignment: .leading)
                Image(systemName: "chevron.right").font(.footnote.weight(.semibold)).foregroundStyle(.tertiary)
            }
        }
        .frame(maxWidth: .infinity, minHeight: 54, alignment: .leading)
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(selected.isEmpty ? "Add to, choose channels" : "Add to \(selected.count) channels: " + selected.map(\.label).joined(separator: ", "))
        .accessibilityHint("Choose destinations and manage your default channel")
        .accessibilityIdentifier("capture.destinations")
    }

    @ViewBuilder
    private func destinationSummary(_ selected: [Channel]) -> some View {
        if selected.isEmpty {
            Text("Choose channels").font(.body)
        } else {
            VStack(alignment: .leading, spacing: 5) {
                ForEach(Array(selected.prefix(3))) { channel in
                    destinationSummaryChannel(channel)
                }
                if selected.count > 3 {
                    HStack(spacing: 5) {
                        ForEach(Array(selected.dropFirst(3).prefix(5))) { channel in
                            Circle().fill(ChannelAppearance.tint(channel))
                                .frame(width: 7, height: 7)
                                .accessibilityHidden(true)
                        }
                        Text("+\(selected.count - 3) more")
                            .font(.caption).foregroundStyle(.secondary)
                    }
                    .frame(minHeight: 18)
                }
            }
        }
    }

    private func destinationSummaryChannel(_ channel: Channel) -> some View {
        let isDefault = channel.id == session.defaultChannel?.id
        return HStack(spacing: 7) {
            Capsule().fill(ChannelAppearance.tint(channel)).frame(width: 3, height: 18)
                .accessibilityHidden(true)
            Text(channel.title)
                .font(.subheadline.weight(.medium))
                .foregroundStyle(ChannelAppearance.tint(channel))
                .lineLimit(1)
                .frame(maxWidth: .infinity, alignment: .leading)
            if isDefault {
                Image(systemName: "pin.fill").font(.caption2).foregroundStyle(.secondary)
                    .accessibilityHidden(true)
            }
            Text(channel.owner.name).font(.caption).foregroundStyle(.secondary)
                .lineLimit(1).frame(maxWidth: 84, alignment: .trailing)
        }
        .frame(minHeight: 24)
    }

    private func sourceContext(at index: Int) -> JSONValue? {
        guard session.sourceRows.indices.contains(index),
              let entered = try? CaptureInput.singleURL(session.sourceRows[index]) else { return nil }
        let identity = CaptureInput.canonicalSourceIdentity(entered)
        return session.preview?.plan?["sources"]?.array.first { source in
            guard let raw = source["canonicalUrl"]?.string, let url = URL(string: raw) else { return false }
            return CaptureInput.canonicalSourceIdentity(url) == identity
        }
    }

    private func acknowledgeSave() {
        guard session.foregroundWorkTicket != nil, !isExtension, !session.busy, !session.isAddingPlacements,
              let result = session.draft, !result.isCanceled, result.phase == .saved, result.blockID != nil else { return }
        let savedID = result.id
        Task { @MainActor in
            // Hold briefly on the saved block so confirmation registers before resetting.
            try? await Task.sleep(for: .milliseconds(1400))
            guard !Task.isCancelled, !isExtension, !session.busy, !session.isAddingPlacements,
                  session.draft?.id == savedID, session.draft?.phase == .saved else { return }
            if session.newCapture() {
                savedNotice = result
                if UIAccessibility.isVoiceOverRunning {
                    UIAccessibility.post(notification: .announcement, argument: "Saved to Are.na")
                }
            }
        }
    }

    private func refreshContinuationOffer() {
        guard let current = session.draft, !current.isCanceled, current.deliveryState?.stage == .attention,
              let targets = session.continuationTargets(current.id) else { continuationOffer = nil; return }
        continuationOffer = ContinuationOffer(operationID: current.id, channelIDs: targets,
            channels: current.selection.channels.filter { targets.isEmpty || targets.contains($0.id) })
    }

    private func offerClipboard() {
        guard session.foregroundWorkTicket != nil, !isExtension, session.automaticPaste, session.account != nil,
              session.incomingLinks.isEmpty, session.draft?.input.isEmpty == true,
              offeredClipboard != UIPasteboard.general.changeCount else { return }
        offeredClipboard = UIPasteboard.general.changeCount
        if let string = UIPasteboard.general.string,
           let links = CaptureInput.pasteableSourceText(string) { session.setInput(links) }
    }
}

private enum CaptureField: Hashable { case source(Int), title, description, sourceOverride }

private enum CaptureTab: Hashable { case capture, history, settings }

private struct CapturePDFDocumentView: UIViewRepresentable {
    let url: URL
    func makeUIView(context: Context) -> PDFView {
        let view = PDFView()
        view.autoScales = true; view.displayMode = .singlePageContinuous; view.displayDirection = .vertical
        view.backgroundColor = .secondarySystemBackground
        view.document = PDFDocument(url: url)
        return view
    }
    func updateUIView(_ view: PDFView, context: Context) {
        if view.document?.documentURL != url { view.document = PDFDocument(url: url) }
    }
}

func blockURL(_ id: Int) -> URL { URL(string: "https://www.are.na/block/\(id)")! }

struct CaptureMediaView: View {
    let url: URL
    var isVideo = false
    var isAudio = false
    @State private var player: AVPlayer?
    @State private var audioPlaying = false
    @State private var localImage: UIImage?
    @State private var localLoadFinished = false
    private var video: Bool { isVideo || ["mp4", "mov", "m4v", "webm"].contains(url.pathExtension.lowercased()) }
    private var audio: Bool { isAudio || ["mp3", "m4a", "wav", "flac", "ogg", "opus", "aac"].contains(url.pathExtension.lowercased()) }
    var body: some View {
        VStack(spacing: 0) {
            if audio {
                Button(audioPlaying ? "Pause audio" : "Play audio", systemImage: audioPlaying ? "pause.circle.fill" : "play.circle.fill") {
                    if player == nil { player = AVPlayer(url: url) }
                    if audioPlaying { player?.pause() } else { player?.play() }
                    audioPlaying.toggle()
                }
                .buttonStyle(.bordered).controlSize(.large).frame(maxWidth: .infinity, minHeight: 140)
                .accessibilityIdentifier("capture.audio-preview.play")
                .onDisappear { player?.pause(); player = nil; audioPlaying = false }
                .onReceive(NotificationCenter.default.publisher(for: AVPlayerItem.didPlayToEndTimeNotification)) { notification in
                    guard let item = notification.object as? AVPlayerItem, item === player?.currentItem else { return }
                    audioPlaying = false; player?.seek(to: .zero)
                }
            } else if video {
                VideoPlayer(player: player).frame(minHeight: 230)
                    .onAppear { player = AVPlayer(url: url) }
                    .onDisappear { player?.pause(); player = nil }
            } else if url.isFileURL {
                if let localImage { Image(uiImage: localImage).renderingMode(.original).resizable().scaledToFit() }
                else if localLoadFinished { Label("Image could not load", systemImage: "photo").frame(maxWidth: .infinity, minHeight: 140) }
                else { ProgressView().frame(maxWidth: .infinity, minHeight: 140) }
            } else {
                AsyncImage(url: url) { phase in
                    switch phase {
                    case .success(let image): image.resizable().scaledToFit()
                    case .failure: Label("Image could not load", systemImage: "photo.badge.exclamationmark").frame(maxWidth: .infinity, minHeight: 140)
                    default: ProgressView().frame(maxWidth: .infinity, minHeight: 140)
                    }
                }
            }
        }.frame(maxWidth: .infinity).accessibilityLabel(audio ? (audioPlaying ? "Pause audio" : "Play audio") : video ? "Block video preview" : "Block image preview")
            .task(id: url) {
                guard url.isFileURL, !video, !audio else { return }
                localImage = nil; localLoadFinished = false
                let sourceURL = url
                let image = await Task.detached(priority: .userInitiated) {
                    guard let source = CGImageSourceCreateWithURL(sourceURL as CFURL, nil),
                          let image = CGImageSourceCreateThumbnailAtIndex(source, 0, [kCGImageSourceCreateThumbnailFromImageAlways: true, kCGImageSourceThumbnailMaxPixelSize: 1600, kCGImageSourceCreateThumbnailWithTransform: true] as CFDictionary) else { return nil as UIImage? }
                    return UIImage(cgImage: image)
                }.value
                guard !Task.isCancelled else { return }
                localImage = image; localLoadFinished = true
            }
    }
}

struct CaptureTextView: View {
    let text: String
    var accessibilityPrefix = "capture.text"
    @State private var expanded = false
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    var body: some View {
        let blocks = CaptureMarkdownPreview.blocks(text)
        let visible = expanded ? blocks : Array(blocks.prefix(2))
        let canExpand = text.count > 250 || blocks.count > 2
        VStack(alignment: .leading, spacing: 10) {
            VStack(alignment: .leading, spacing: 12) {
                ForEach(Array(visible.enumerated()), id: \.offset) { _, block in
                    if block.isRule { Divider() }
                    else {
                        HStack(alignment: .top, spacing: 8) {
                            ForEach(0..<min(block.quoteDepth, 6), id: \.self) { _ in
                                Rectangle().fill(.secondary.opacity(0.35)).frame(width: 2)
                            }
                            HStack(alignment: .top, spacing: 8) {
                                if block.listDepth > 0 {
                                    Text(block.marker ?? "").foregroundStyle(.secondary)
                                        .frame(minWidth: 18, alignment: .leading)
                                }
                                Text(block.text)
                                    .font(block.isCode ? .system(.body, design: .monospaced) : .body)
                                    .lineLimit(expanded || !canExpand ? nil : (visible.count == 1 ? 6 : 3))
                                    .textSelection(.enabled)
                                    .frame(maxWidth: .infinity, alignment: .leading)
                            }.padding(.leading, CGFloat(max(0, block.listDepth - 1)) * 16)
                        }.fixedSize(horizontal: false, vertical: true)
                    }
                }
            }.accessibilityIdentifier("\(accessibilityPrefix).content")
            if canExpand {
                Button {
                    if reduceMotion { expanded.toggle() }
                    else { withAnimation(.easeInOut(duration: 0.22)) { expanded.toggle() } }
                } label: {
                    Text(expanded ? "show less" : "show more")
                        .font(.footnote.weight(.medium))
                        .foregroundStyle(.secondary)
                        .frame(minHeight: 44, alignment: .leading)
                        .padding(.horizontal, 8)
                        .contentShape(Rectangle())
                }
                .buttonStyle(CaptureExpansionButtonStyle())
                .accessibilityIdentifier("\(accessibilityPrefix).expansion")
            }
        }
    }
}

private struct CaptureExpansionButtonStyle: ButtonStyle {
    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .background(Color.primary.opacity(configuration.isPressed ? 0.08 : 0), in: RoundedRectangle(cornerRadius: 8))
            .opacity(configuration.isPressed ? 0.72 : 1)
            .animation(.easeOut(duration: 0.12), value: configuration.isPressed)
    }
}

struct BlockContentView: View {
    let block: JSONValue
    var showTitle = true
    var body: some View {
        VStack(alignment: .leading, spacing: 16) {
            if let url = BlockDisplay.mediaURL(block) {
                CaptureMediaView(url: url, isVideo: block["attachment"]?["content_type"]?.string?.hasPrefix("video/") == true)
            }
            if showTitle, let title = block["title"]?.string, !title.isEmpty { Text(title).font(.headline).textSelection(.enabled) }
            if let content = BlockDisplay.text(block, "content"), !content.isEmpty { CaptureTextView(text: content, accessibilityPrefix: "block.content") }
            if let description = BlockDisplay.text(block, "description"), !description.isEmpty { CaptureTextView(text: description, accessibilityPrefix: "block.description") }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }
}

enum BlockDisplay {
    static func text(_ block: JSONValue, _ field: String) -> String? { block[field]?["markdown"]?.string ?? block[field]?.string }
    static func mediaURL(_ block: JSONValue) -> URL? {
        let attachment = block["attachment"]
        if attachment?["content_type"]?.string?.hasPrefix("video/") == true,
           let raw = attachment?["url"]?.string { return URL(string: raw) }
        return imageURL(block)
    }
    static func imageURL(_ block: JSONValue) -> URL? {
        let image = block["image"]
        let raw = image?["large"]?["url"]?.string ?? image?["original"]?["url"]?.string
            ?? image?["large"]?["src"]?.string ?? image?["medium"]?["src"]?.string ?? image?["src"]?.string
        return raw.flatMap(URL.init(string:))
    }
}

#endif
