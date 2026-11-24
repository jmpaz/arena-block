import CaptureCore
import SwiftUI
import UniformTypeIdentifiers

private struct StorageReportDocument: FileDocument {
    static var readableContentTypes: [UTType] { [.json] }
    var data: Data
    init(_ data: Data) { self.data = data }
    init(configuration: ReadConfiguration) throws { data = configuration.file.regularFileContents ?? Data() }
    func fileWrapper(configuration: WriteConfiguration) throws -> FileWrapper { FileWrapper(regularFileWithContents: data) }
}

/// Collects storage metadata for an explicit export to Files.
struct CaptureStorageReportView: View {
    @ObservedObject var owner: CaptureApplicationDelegate
    @Environment(\.scenePhase) private var scenePhase
    @State private var worker: Task<CaptureStorageSummary.Report, Error>?
    @State private var generation = UUID()
    @State private var report: CaptureStorageSummary.Report?
    @State private var document: StorageReportDocument?
    @State private var exporting = false
    @State private var status: String?
    @State private var openCapture = false

    private var normalAlreadyActive: Bool { owner.launchGate.normalWorkAdmitted }

    private func sharedContainer(main: URL) -> URL? {
        #if DEBUG && targetEnvironment(simulator)
        if ProcessInfo.processInfo.environment["CAPTURE_UI_FIXTURE"] != nil,
           let name = ProcessInfo.processInfo.environment["CAPTURE_UI_STORE_ID"], let id = UUID(uuidString: name) {
            // An unsigned fixture has no App Group container. Collection may
            // create its empty synthetic root, but never initializes a store.
            let root = main.appendingPathComponent("Library/Application Support/CaptureUIFixtures")
                .appendingPathComponent(id.uuidString, isDirectory: true)
            try? FileManager.default.createDirectory(at: root, withIntermediateDirectories: true)
            return root
        }
        #endif
        guard let group = Bundle.main.object(forInfoDictionaryKey: "CaptureAppGroup") as? String else { return nil }
        return FileManager.default.containerURL(forSecurityApplicationGroupIdentifier: group)
    }

    var body: some View {
        NavigationStack {
            Form {
                Section {
                    Text("See what takes up space in Capture.")
                    if normalAlreadyActive {
                        Text("Automatic foreground checks are paused. Existing save processing may continue through the queue.")
                            .foregroundStyle(.orange)
                    } else {
                        Text("iOS and the Share extension may continue existing transfers.")
                    }
                }
                Section {
                    if worker == nil {
                        Button(report == nil ? "Create report" : "Create another report") { create() }
                            .disabled(!normalAlreadyActive && owner.storageReportInterference > 0)
                            .accessibilityIdentifier("storage-report.create")
                    } else {
                        ProgressView("Reading storage")
                        Button("Cancel report", role: .cancel) { cancel() }
                            .accessibilityIdentifier("storage-report.cancel")
                    }
                    if let status { Text(status).textSelection(.enabled) }
                    if let report {
                        storageRow("Measured storage", report.total)
                        if let count = report.checkedRecords {
                            LabeledContent("Journal records checked", value: count.formatted())
                        }
                        ForEach(CaptureStorageSummary.Category.allCases, id: \.self) { category in
                            storageRow(label(category), report.bucket(category))
                        }
                        Text("iOS background transfer activity is unknown.")
                            .font(.footnote).foregroundStyle(.secondary)
                        Button("Save report to Files") { prepareExport() }
                            .disabled(worker != nil)
                            .accessibilityIdentifier("storage-report.export")
                    }
                } footer: { Text("Allocated bytes come from the file system. They can differ from iOS Settings. Logical bytes measure file lengths.") }
                if owner.storageReportInterference > 0 {
                    Section {
                        if normalAlreadyActive {
                            Text("Existing saves are running. The report may change during collection.")
                        } else {
                            Text("A background save needs attention. Open Capture to continue it.")
                        }
                    }
                }
                Section {
                    Button("Open Capture") { openCapture = true }
                        .disabled(worker != nil)
                        .accessibilityIdentifier("storage-report.open")
                }
            }
            .navigationTitle("Storage report")
            .confirmationDialog("Open Capture?", isPresented: $openCapture, titleVisibility: .visible) {
                Button("Open Capture") { cancel(); owner.openCapture(resumeForeground: true) }
                    .accessibilityIdentifier("storage-report.confirm-open")
            } message: { Text("Opening Capture can resume existing saves.") }
            .fileExporter(isPresented: $exporting, document: document, contentType: .json,
                          defaultFilename: "Capture-storage-report") { result in
                switch result {
                case .success: status = "Report saved to Files."
                case .failure: status = "Could not save the report. Try exporting it again."
                }
            }
            .task {
                if !normalAlreadyActive && ProcessInfo.processInfo.environment["CAPTURE_STORAGE_SUMMARY_DIAGNOSTICS"] == "1" {
                    create()
                }
            }
            .onChange(of: scenePhase) { _, value in if value == .background { cancel() } }
            .onChange(of: owner.storageReportInterference) { _, _ in cancel(interrupted: true) }
            .onDisappear { cancel() }
        }
    }

    private func storageRow(_ title: String, _ bucket: CaptureStorageSummary.Bucket) -> some View {
        let allocated = ByteCountFormatter.string(fromByteCount: bucket.allocatedBytes, countStyle: .file)
        let logical = ByteCountFormatter.string(fromByteCount: bucket.logicalBytes, countStyle: .file)
        return VStack(alignment: .leading, spacing: 4) {
            Text(title)
            Text("\(allocated) allocated · \(logical) logical")
                .font(.footnote).foregroundStyle(.secondary)
        }
        .accessibilityElement(children: .combine)
        .accessibilityIdentifier("storage-report.category." + title)
    }

    private func label(_ category: CaptureStorageSummary.Category) -> String {
        switch category {
        case .eligibleCache: "Clearable cache"
        case .leasedCache: "Cache in use"
        case .recentCache: "Recent cache"
        case .retainedMedia: "Saved media and originals"
        case .draftOrTransfer: "Drafts and pending transfers"
        case .database: "Database and journal"
        case .systemOther: "System and other files"
        case .unclassified: "Unclassified files"
        }
    }

    private func create() {
        guard worker == nil else { return }
        guard normalAlreadyActive || owner.storageReportInterference == 0 else {
            status = "A background save interrupted collection. Open Capture to continue the save."; return
        }
        let main = URL(fileURLWithPath: NSHomeDirectory(), isDirectory: true)
        guard let shared = sharedContainer(main: main) else {
            status = "Could not read shared storage. Try opening Capture again."; return
        }
        let token = UUID()
        generation = token; report = nil; document = nil; status = nil
        #if DEBUG && targetEnvironment(simulator)
        let fixtureDelay = ProcessInfo.processInfo.environment["CAPTURE_UI_FIXTURE"] == nil ? 0
            : min(5_000, max(0, Int(ProcessInfo.processInfo.environment["CAPTURE_UI_STORAGE_REPORT_DELAY_MS"] ?? "0") ?? 0))
        #endif
        let task = Task.detached(priority: .utility) {
            #if DEBUG && targetEnvironment(simulator)
            if fixtureDelay > 0 { try await Task.sleep(for: .milliseconds(fixtureDelay)) }
            #endif
            return try CaptureStorageSummary.collect(main: main, shared: shared)
        }
        worker = task
        Task { @MainActor in
            do {
                let value = try await task.value
                guard generation == token else { return }
                guard !task.isCancelled else { worker = nil; return }
                report = value
                switch value.journal {
                case .complete: status = nil
                case .changed: status = "The journal changed while reading it. Affected files are unclassified."
                case .unreadable: status = "Journal references are unknown. Affected files are unclassified."
                case .unknownPaths: status = "Some paths couldn’t be measured. Totals include measured files only."
                }
                if !normalAlreadyActive && ProcessInfo.processInfo.environment["CAPTURE_STORAGE_SUMMARY_DIAGNOSTICS"] == "1" {
                    if let json = try? JSONEncoder().encode(value) {
                        FileHandle.standardError.write(Data("CAPTURE STORAGE SUMMARY ".utf8) + json + Data([10]))
                    }
                }
            } catch {
                guard generation == token else { return }
                // cancel() already records the cancellation or interruption reason.
                if !task.isCancelled { status = "Collection stopped or reached a limit. Try creating another report." }
            }
            if generation == token { worker = nil }
        }
    }

    private func prepareExport() {
        guard let report, worker == nil else { return }
        do { document = StorageReportDocument(try JSONEncoder().encode(report)); exporting = true }
        catch { status = "Could not export the report." }
    }

    private func cancel(interrupted: Bool = false) {
        guard worker != nil || interrupted else { return }
        worker?.cancel()
        if interrupted { report = nil }
        status = interrupted ? "A background save interrupted collection." : "Report canceled."
    }
}
