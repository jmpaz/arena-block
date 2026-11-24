# Capture storage

The iOS app keeps drafts, source records and save receipts in a SQLite database shared with the Share extension. Prepared media and files waiting to upload take up further space. The storage report measures both.

## Storage report

The report lives under **Export storage report** in Settings. **Create report** collects it, and **Save report to Files** exports it as JSON. The app-local `storage-report` URL opens the same screen.

The app reads file metadata and record references within limits on time, size and count, measuring large media files from their metadata. It hashes paths and record IDs so reports stay comparable, and leaves authored text and credentials out of the export; the report flags scans that stopped early and files that changed during collection.

While the report screen is open, the app holds off on new automatic checks in the foreground until **Open Capture** is chosen; the hold lasts through collection, cancellation, export to Files and app switching. Saves already in progress may keep running, and iOS and the Share extension may keep transferring files. Background transfers fall outside the report, so it can't establish which files are safe to delete.

## Temporary media

While preparing media, the app downloads working files into `temporary-media-v1`, with a file lock on each folder in use by the app, the Share extension or an open media preview. When preparation fails, gets canceled or its preview closes, the app deletes that operation's files; before queueing a save, it moves the finished upload into `renders`.

When a session starts, and before each new preparation, the app deletes inactive working folders older than an hour, then the oldest remaining ones while they add up to more than 10 MB. Locked folders, unrecognized entries and older render folders stay. A render in progress can use more space, up to its own download and output limits.

Before preparing media, the app checks free space on the device and sets aside 1 MiB for metadata, alongside the usual per-source and upload size limits. When a preparation fails for lack of space, history and existing saves stay as they were.

## Cache cleanup

Capture checks its cache when you open the app and at most once an hour while returning to it. It removes generated render files and previews that are at least a day old and have no reference in retained records. In **Settings → Storage**, **Clear Cache** also removes eligible files older than one hour and reports the amount removed. Files still being prepared get time to be recorded. Inactive temporary workspaces can be cleared immediately.

Cleanup recognizes the filenames Capture generates and scans the shared database one record at a time. It checks that the database has stayed unchanged before deleting any files. Settings shows the latest cleanup result. A reference from a draft, a deleted draft you can restore, or a delivery keeps its files. The originating delivery also protects all files it could still be writing. Imported originals, active transfers, diagnostic files and unrecognized files stay in place. If Capture cannot read a complete set of references, it leaves the older generated files alone.

## Development inspection

Builds with an inspection mode open it when `CAPTURE_STORAGE_AUDIT_ONLY=1` is set. `CAPTURE_STORAGE_AUDIT_BUILD` turns it on at compile time. The mode skips normal session startup, reads the store without writing to it and saves JSON reports named by UUID under `Documents/CaptureStorageAudit`.

An older binary ignores the environment variable and runs normal recovery, so the build matters before using either setting. Debug simulator fixtures set `CAPTURE_STORAGE_AUDIT_FIXTURE=1` and use synthetic data, and their results cover the fixtures alone. Physical devices need separate checks.
