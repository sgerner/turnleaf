# Offline and Sync

## Storage

- SQLite database: Capacitor Community SQLite app-private database named `turnleaf`.
- EPUB files: `Directory.Data/books/<book-id>.epub`.
- Incomplete files: the same path with `.partial`; deleted on failure.
- Credentials: Android Keystore-backed encrypted SharedPreferences or iOS Keychain, under the `turnleaf_` prefix.
- Covers: server-scoped app-private cache under `Directory.Data/covers`; browser previews use revocable object URLs.
- Unconfirmed progress uploads: app-private journal at `Directory.Data/sync/unconfirmed-uploads.json` (or `turnleaf_unconfirmed_sync_v1` in browser preview `localStorage`), deleted once SQLite confirms the queued revision.

## Download rule

A native file transfer writes directly to `.partial`, the app verifies a nonempty native file, renames it, then permits SQLite to mark it available. Startup/open must call `verifyDownloadedEpub`; a missing file becomes unavailable rather than producing a false offline promise.

## Progress rule

Every meaningful relocation is saved locally first using EPUB CFI, percentage, spine location, XPath, and timestamp. The queue has one row per book; a newer payload replaces the older payload without resetting retry history.

Initial explicit jumps (TOC, scrubber, page/percentage form, bookmarks, and notes) and internal EPUB link landings push the prior location onto `returnStack` and withhold `reading_state` / `sync_queue` writes until follow-up reading commits them. Explicit jumps auto-commit and clear `returnStack` on the first forward/backward page turn or when `flushPendingReaderState` runs on reader exit, app backgrounding (`appStateChange` / `visibilitychange`), or manual sync; internal link excursions stay gated for up to two page turns within the same spine section before auto-committing on a third turn or spine crossing (and also commit on **Stay here** or accepting an in-book search match). Because hard process termination (`am force-stop`) on an un-turned landing page skips `appStateChange` and `flushPendingReaderState`, reopening reverts to the last committed `reading_state.cfi` and reconciles any persisted `returnStack` against that restored spine `href` and CFI prefix across font reflows.

Flush triggers are connectivity restoration, app backgrounding, chapter change, and one rescheduled idle deadline. There is no interval, poll, WebSocket, or background service.

When flushing a queued item, Turnleaf first persists a durable pre-POST `intent` entry (`{ status: 'intent', revision, updatedAt, payload, intentRecordedAt }`, staged atomically via `.tmp` + rename on native) before dispatching `POST /api/Reader/progress`, then upgrades that entry to a durable `accepted` receipt (`{ status: 'accepted', revision, updatedAt, payload, serverUpdatedAt }`) before running SQLite confirmation. Journal directory/write failures are never swallowed: if the pre-POST intent fails to persist, no `POST` is sent; if the post-POST receipt fails to persist or the app exits before a receipt is durable, local confirmation is withheld and the next flush reconciles the surviving `intent` via `GET /api/Reader/get-progress`, upgrading to a durable receipt only when Kavita's remote progress matches the queued payload's `chapterId`, `pageNum`, and `bookScrollId` (keeping receipt confirmation strictly separate from conflict resolution). Once a durable `accepted` receipt exists, retries after `SQLITE_BUSY` or app restarts confirm locally without repeating the upload, while any newer local revision invalidates stale journal entries and uploads normally. Late settlement of non-cancellable native `POST`s is also guarded by a storage/server generation so local storage resets or server removals never recreate journal or SQLite records after teardown. Caller `AbortSignal`s cancel only the awaiting caller unless no callers remain, and replacement flushes wait for any in-flight native HTTP upload to settle before sending a newer payload.

Reconciliation compares local and server locations with the last shared state. If both changed, reading pauses for an explicit choice. The optional **Auto-sync furthest read** setting (and the explicit reader action) may choose the furthest compatible location by Kavita XPath or percentage; with that setting off, a non-conflicting server position is preferred.

## Metadata refresh rule

Startup, connectivity restoration, and auth-key updates flush pending reading progress first, reconcile a complete Kavita metadata snapshot, and then retry any remapped sync items.

Only a fully fetched, successfully mapped Kavita metadata snapshot reconciles the local book rows. When a complete snapshot replaces chapter or series IDs unambiguously (1-to-1 by chapter lineage key or normalized title/series/author), Turnleaf atomically transfers saved reading state, queued progress payloads, bookmarks, annotations, location history, and offline download paths to the replacement book record. Ambiguous multi-book changes and partial snapshots (`preserveMissing`) are left unmerged.

An unmapped missing remote book is removed only when it holds no local download, reading state, queued sync item, bookmarks, or annotations; otherwise it is kept in the library and marked unavailable remotely. Downloaded books track their downloaded byte and page baselines (`downloaded_bytes`, `downloaded_pages`) against `remote_file_size` and remote `pages` so in-place or remapped EPUB upgrades are flagged for one-tap update without truncating offline spine progress. Empty, partial, failed, or cancelled fetches leave the previous local library unchanged.

Kavita's `bookScrollId` is currently a content XPath. Turnleaf keeps CFI locally and sends a compatible XPath only after device/server validation confirms conversion for that EPUB.
