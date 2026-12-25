export const en = {
  // Common actions
  'common.cancel': 'Cancel',
  'common.close': 'Close',
  'common.save': 'Save',
  'common.delete': 'Delete',
  'common.dismiss': 'Dismiss',
  'common.retry': 'Retry',
  'common.back': 'Back',
  'common.system': 'System',
  'common.light': 'Light',
  'common.dark': 'Dark',
  'common.eink': 'E-ink',
  'common.opensInNewTab': '(opens in a new tab)',
  'confirm.errorFailed': 'The action could not be completed. Try again.',

  // App shell, startup & release banner
  'app.openingAriaLabel': 'Opening Turnleaf',
  'app.setupToolbarAriaLabel': 'Setup appearance and language',
  'app.openingLibrary': 'Opening your library...',
  'app.startupErrorTitle': 'Unable to open Turnleaf',
  'app.updateAvailable': 'Update available',
  'app.updateFoundAtStartup': 'A newer GitHub release was found at startup.',
  'app.updateFoundManual': 'A newer GitHub release is available.',
  'app.downloadApk': 'Download APK',
  'app.releaseNotes': 'Release notes',
  'app.releasePublishedOn': 'Published {date}',
  'app.releaseApkSize': 'APK {size} MB',
  'app.enterAuthKey': 'Enter auth key',
  'app.resetLocalData': 'Reset local data',
  'app.resetLocalDataConfirmTitle': 'Reset local data?',
  'app.resetting': 'Resetting...',
  'app.resetLocalDataConfirm':
    'Reset local data? This clears saved reading progress, bookmarks, highlights, notes, settings, and server configuration. Valid downloaded EPUB files stay on this device and reconnect after library sync.',
  'app.error.credentialReadFailed':
    'Turnleaf could not read the saved Kavita key. Retry or enter the key again.',
  'app.error.databaseOpenFailed':
    'Turnleaf could not open its local data. Retry first; resetting is a last resort and clears saved reading progress and settings.',
  'app.error.databaseResetFailed':
    'Local data could not be reset. Your downloaded EPUB files were left in place; try again or reinstall the app.',
  'app.error.viewLoadFailed': 'Turnleaf could not load this screen. Retry or reload the app.',

  // Onboarding & reconnect
  'onboarding.defaultLibraryName': 'Books',
  'onboarding.titleReconnect': 'Reconnect to Kavita',
  'onboarding.titleWelcomeLine1': 'Your books,',
  'onboarding.titleWelcomeLine2': 'quietly at hand.',
  'onboarding.subtitleReconnectNewAddress':
    'Enter a new auth key for the server address below to reopen your saved library.',
  'onboarding.subtitleReconnectSaved':
    'Enter a new auth key for {baseUrl} to reopen your saved library.',
  'onboarding.subtitleWelcome':
    'Connect directly to Kavita. Download EPUB books and keep your place across devices.',
  'onboarding.serverAddressLabel': 'Kavita server address',
  'onboarding.newServerAddressLabel': 'New Kavita server address',
  'onboarding.allowHttp':
    'Allow plain HTTP. Anyone on this network may be able to observe your reading traffic and auth key.',
  'onboarding.useSavedAddress': 'Use saved address',
  'onboarding.changeServerAddress': 'Change server address',
  'onboarding.changeAddressNote':
    'Use this only when the new address reaches the same Kavita server and libraries.',
  'onboarding.authKeyLabel': 'Auth key',
  'onboarding.showKey': 'Show key',
  'onboarding.hideKey': 'Hide key',
  'onboarding.authKeyHelp':
    'Create this in Kavita for a dedicated non-administrator account to limit server risk if a key leaks. You can switch between book and light novel libraries inside the library view.',
  'onboarding.libraryNameLabel': 'Library name',
  'onboarding.optional': 'Optional',
  'onboarding.testingConnection': 'Testing connection…',
  'onboarding.connectButton': 'Connect to Kavita',
  'onboarding.reconnectButton': 'Reconnect to Kavita',
  'onboarding.gettingStartedTitle': 'Getting started',
  'onboarding.step1Lead': '1. Connect.',
  'onboarding.step1Body': 'Turnleaf checks the address and key before saving them.',
  'onboarding.step2Lead': '2. Download.',
  'onboarding.step2Body': "Use a book's download action to keep an EPUB available offline.",
  'onboarding.step3Lead': '3. Resume.',
  'onboarding.step3Body':
    'Your reading position is saved locally and can sync when Kavita is reachable.',
  'onboarding.error.acceptHttp': 'Confirm that you accept an unencrypted HTTP connection.',
  'onboarding.error.missingAuthKey': 'Enter a Kavita auth key.',
  'onboarding.error.noBookLibraries':
    'This account has no book or light novel libraries. Other media types are not supported.',
  'onboarding.error.apiNotFound404':
    'Kavita API was not found at this address (404). Check the server address or reverse-proxy subpath, or paste your Kavita OPDS URL.',
  'onboarding.error.reconnectSaveFailed':
    'The new address tested successfully, but local setup could not be saved. The saved connection and auth key were left in place; retry reconnect.',
  'onboarding.error.reconnectCleanupFailed':
    'The new address tested successfully, but local setup could not be saved and the new auth key could not be cleaned up. The saved connection was left in place; retry reconnect.',
  'onboarding.error.setupSaveFailed':
    'The connection worked, but local setup could not be saved. No auth key was retained; try again.',
  'onboarding.error.setupCleanupFailed':
    'The connection worked, but local setup could not be saved and the auth key could not be cleaned up. Retry setup or remove the server from settings.',
  'onboarding.error.setupFailed': 'Turnleaf could not complete setup.',
  'onboarding.error.emptyServerUrl': 'Enter your Kavita server address.',
  'onboarding.error.invalidServerUrl': 'Enter a valid HTTP or HTTPS Kavita server URL.',
  'onboarding.error.serverUrlCredentialsOrQuery':
    'Remove credentials and query parameters from the server address.',
  'onboarding.error.credentialSaveFailed':
    'Turnleaf could not save the Kavita auth key in secure storage.',
  'kavita.error.authRejected': 'Kavita rejected this auth key.',
  'kavita.error.network': 'Kavita could not be reached. Check the address and network.',
  'kavita.error.serverStatus': 'Kavita returned HTTP {status}.',
  'kavita.error.server': 'Kavita returned a server error.',
  'kavita.error.invalidResponse': 'Kavita returned an unexpected response.',
  'kavita.error.redirectHttpsToHttp':
    'Kavita redirected from HTTPS to insecure HTTP. Check the server’s proxy configuration.',
  'kavita.error.redirectHttpToHttps':
    'Kavita redirected from HTTP to HTTPS. Update the saved address to its final HTTPS address.',
  'kavita.error.redirectDifferentServer':
    'Kavita redirected to a different server. Update the saved address to its final address.',
  'kavita.error.redirectOpaque':
    'Kavita redirected, but the browser could not safely verify the destination. Update the saved address to Kavita’s final address.',
  'kavita.error.redirectUnsupportedStatus':
    'Kavita returned a redirect type Turnleaf cannot follow. Update the saved address to the final API address.',
  'kavita.error.redirectMissingLocation': 'Kavita redirected without a destination address.',
  'kavita.error.redirectInvalidLocation': 'Kavita returned an invalid redirect address.',
  'kavita.error.redirectPostMethodChanged':
    'Kavita redirected a POST request with a status that changes its method. Update the saved address to the final API address.',
  'kavita.error.redirectTooMany':
    'Kavita redirected too many times. Check the saved server address.',
  'kavita.error.redirectLoop': 'Kavita redirected in a loop. Check the saved server address.',

  // Diagnostics panel
  'diagnostics.title': 'Diagnostics',
  'diagnostics.compactTitle': 'Diagnostics ({count})',
  'diagnostics.compactNote': 'Excludes server address, auth key, and book titles.',
  'diagnostics.description':
    'Copy or download recent startup, connection, and book download details. The log includes API routes, HTTP statuses, and failure categories, and stays in app-private storage until you clear it. Review it before sharing.',
  'diagnostics.copy': 'Copy diagnostics',
  'diagnostics.download': 'Download log',
  'diagnostics.view': 'View diagnostics',
  'diagnostics.hide': 'Hide diagnostics',
  'diagnostics.clear': 'Clear diagnostics',
  'diagnostics.manualCopyHint':
    'If copy or download is unavailable, select all text below, then copy it manually.',
  'diagnostics.logAriaLabel': 'Turnleaf diagnostics log',
  'diagnostics.selectAll': 'Select all text',
  'diagnostics.copied': 'Diagnostics copied. Review them before sharing.',
  'diagnostics.copyUnavailable':
    'Copy is unavailable here. Open the log below to select and copy it, or download it.',
  'diagnostics.savedToDocuments': 'Saved as {filename}. Review it before sharing.',
  'diagnostics.downloadReviewHint':
    'Review the log before sharing. If the file did not download, select and copy it below.',
  'diagnostics.downloadUnavailable':
    'Download is unavailable here. Select all text below to copy the log manually.',
  'diagnostics.exportFailed': 'Could not save the diagnostics log. Try downloading it again.',
  'diagnostics.cleared': 'Diagnostics cleared.',

  // Library header, search, filters & views
  'library.skipToSearch': 'Skip to library search',
  'library.skipToBooks': 'Skip to library books',
  'library.openingReader': 'Opening reader…',
  'library.readerLoadError': 'Turnleaf could not load the reader. Reload the app to try again.',
  'library.backToLibrary': 'Back to library',
  'library.refreshing': 'Refreshing library',
  'library.booksCount': '{visible} of {total} books',
  'library.booksCountSentence': '{visible} of {total} books.',
  'library.openSettingsAriaLabel': 'Open settings',
  'library.settingsTitle': 'Settings',
  'library.refreshLibraryAriaLabel': 'Refresh library',
  'library.refreshTitle': 'Refresh',
  'library.continueReadingNextVolume': 'Continue reading · Next volume',
  'library.continueReadingNextPart': 'Continue reading · Next part',
  'library.continueReadingNextInList': 'Continue reading · Next in list',
  'library.downloadToResumeSuffix': '· Download to resume',
  'library.unavailableOfflineSuffix': '· Unavailable offline',
  'library.continueReading': 'Continue reading',
  'library.unknownAuthor': 'Unknown author',
  'library.complete': 'complete',
  'library.completeRemovedFromServer': 'complete, removed from server',
  'library.searchLabel': 'Search your library',
  'library.searchPlaceholder': 'Search books or authors',
  'library.clearSearch': 'Clear search',
  'library.filtersAriaLabel': 'Library filters',
  'library.downloadedShort': 'Downloaded',
  'library.downloadedOnly': 'Downloaded Only',
  'library.readingStatus': 'Reading status',
  'library.chipReadingStatus': 'Status: {status}',
  'library.readingStatusNotCompleted': 'Not completed',
  'library.readingStatusAll': 'All',
  'library.readingStatusUnread': 'Unread',
  'library.readingStatusInProgress': 'In progress',
  'library.readingStatusCompleted': 'Completed',
  'library.showFilters': 'Show library filters',
  'library.hideFilters': 'Hide library filters',
  'library.moreFiltersTooltip': 'More filters and sorting',
  'library.clearFiltersAriaLabel': 'Clear library filters',
  'library.clearFiltersTooltip': 'Clear filters',
  'library.moreFiltersTitle': 'More filters',
  'library.filtersActive': 'Filters active',
  'library.sortOrder': 'Sort order',
  'library.sortTitle': 'Title',
  'library.sortAuthor': 'Author',
  'library.sortRecent': 'Recently read',
  'library.sortAdded': 'Recently added',
  'library.sortSize': 'File size',
  'library.sortRating': 'Rating',
  'library.ratingBadge': 'Rated {rating} out of 5',
  'library.sortSequence': 'Reading list order',
  'library.shelvesAriaLabel': 'Library shelves',
  'library.shelfAll': 'All books',
  'library.shelfWantToRead': 'Want to Read',
  'library.shelfHighlights': 'Highlights',
  'library.highlightsSearchPlaceholder': 'Search highlights and notes',
  'library.highlightsFiltersAriaLabel': 'Highlight filters',
  'library.highlightsBookFilterAriaLabel': 'Filter highlights by book',
  'library.highlightsWithNotes': 'With notes',
  'library.highlightsCount': '{visible} of {total} highlights',
  'library.loadingHighlights': 'Loading highlights…',
  'library.highlightsLoadFailed': 'Could not load saved highlights.',
  'library.retryLoadHighlights': 'Try again',
  'library.noHighlightsYet': 'No saved highlights yet.',
  'library.noHighlightsMatch': 'No highlights match your search or filters.',
  'library.clearHighlightFilters': 'Clear highlight filters',
  'library.openInBook': 'Open in book',
  'library.openHighlightInBookAriaLabel': 'Open highlight in {title}',
  'library.highlightOfflineUnavailable': 'Unavailable offline · Book not downloaded',
  'library.highlightRemovedUnavailable': 'Unavailable on Kavita · Book not downloaded',
  'library.shelfReadingListLabel': 'List: {title}',
  'library.shelfCollectionLabel': 'Collection: {title}',
  'library.fallbackLibraryName': 'Library {id}',
  'library.moreShelvesAriaLabel': 'More library shelves',
  'library.moreShelvesPlaceholder': 'More shelves ({count})',
  'library.author': 'Author',
  'library.allAuthors': 'All authors',
  'library.series': 'Series',
  'library.allSeries': 'All series',
  'library.genre': 'Genre',
  'library.allGenres': 'All genres',
  'library.tag': 'Tag',
  'library.allTags': 'All tags',
  'library.clearAuthorChipAriaLabel': 'Author: {author}, clear filter',
  'library.clearSeriesChipAriaLabel': 'Series: {series}, clear filter',
  'library.clearGenreChipAriaLabel': 'Genre: {genre}, clear filter',
  'library.clearTagChipAriaLabel': 'Tag: {tag}, clear filter',
  'library.clearFilterValue': 'Clear {label} filter',
  'library.filterSelectedAnnouncement': '{label}: {value}',
  'library.filterMatchesShown': '{shown} options available.',
  'library.filterMatchesTruncated': 'Showing {shown} of {total} options. Type to narrow.',
  'library.filterNoMatches': 'No matching options.',
  'library.activeFiltersAriaLabel': 'Active filters',
  'library.activeFiltersCountNone': 'No active filters.',
  'library.activeFiltersCountOne': '{count} active filter.',
  'library.activeFiltersCountOther': '{count} active filters.',
  'library.chipShelf': 'Shelf: {shelf}',
  'library.removeShelfFilter': 'Remove shelf filter: {shelf}',
  'library.chipSort': 'Sort: {sort}',
  'library.removeSortFilter': 'Remove sort order: {sort}',
  'library.chipAuthor': 'Author: {author}',
  'library.chipSeries': 'Series: {series}',
  'library.chipGenre': 'Genre: {genre}',
  'library.chipTag': 'Tag: {tag}',
  'library.viewAriaLabel': 'Library view',
  'library.viewGrid': 'Grid',
  'library.viewList': 'List',
  'library.booksSectionAriaLabel': 'Books',
  'library.removedFromServer': 'Removed from server',
  'library.updateAvailable': 'Update available',
  'library.unavailableSavedOffline': 'Unavailable on Kavita · Saved offline',
  'library.unavailableNotesSaved': 'Unavailable on Kavita · Notes saved',
  'library.readingProgressFor': 'Reading progress for {title}',
  'library.percentComplete': '{percent}% complete',
  'library.moreActions': 'More actions',

  // Library states & banners
  'library.openingSavedLibrary': 'Opening your saved library...',
  'library.noEpubBooks': 'No EPUB books found.',
  'library.refreshingButton': 'Refreshing…',
  'library.refreshLibraryButton': 'Refresh library',
  'library.noBooksMatch': 'No books match your search.',
  'library.noBooksInShelf': 'No books in {shelf}.',
  'library.noBooksMatchFilters': 'No books match active filters: {filters}.',
  'library.showAllBooks': 'Show all books',
  'library.clearActiveFilters': 'Clear filters',
  'library.clearSearchAndFilters': 'Clear search and filters',
  'library.openingDownloadedBook': 'Opening downloaded book…',
  'library.openOffline': 'Open offline',
  'library.downloadProgressFallback': 'Download progress for book',
  'library.cleaningUp': 'Cleaning up…',
  'library.manageStorage': 'Manage storage',
  'library.retryCleanup': 'Retry cleanup',
  'library.retryDownload': 'Retry download',
  'library.syncFailedOne': '{count} reading progress update failed and remains queued.',
  'library.syncFailedOther': '{count} reading progress updates failed and remain queued.',
  'library.syncPendingOne': '{count} reading progress update waiting to sync.',
  'library.syncPendingOther': '{count} reading progress updates waiting to sync.',
  'library.lastError': 'Last error: {error}',
  'library.syncErrorHint': 'Check your Kavita connection or open Settings to copy diagnostics.',
  'library.retrying': 'Retrying...',
  'library.retrySync': 'Retry sync',
  'library.conflictPausedOne': 'Reading conflict paused sync for {title}.',
  'library.conflictPausedOther': '{count} books have reading conflicts pausing sync.',
  'library.conflictPositions':
    'This device is at {localPercent}% and Kavita is at {remotePercent}%. Choose where to continue.',
  'library.conflictChooseWhere': 'Choose where to continue.',
  'library.reviewConflict': 'Review conflict',
  'library.conflictBadge': 'Conflict',
  'library.conflictChooseBook': 'Choose a book to review its reading position.',
  'library.reviewConflictShort': 'Review',
  'library.reviewConflictForBook': 'Review conflict for {title}',
  'library.conflictBadgeAriaLabel': 'Conflict: review {title}',
  'library.msg.conflictReviewOffline':
    'Could not load Kavita progress while offline. Connect to Kavita and try again.',
  'library.msg.conflictReviewFailed':
    'Could not load Kavita progress right now. Check your connection and try again.',
  'library.msg.syncConflictPaused':
    'Reading conflict paused sync. Review conflict to choose where to continue.',

  // Library status & error messages
  'library.msg.offlineShowingSaved': 'No network connection. Showing your saved library.',
  'library.msg.offlineConnectToLoad':
    'No network connection. Connect to Kavita to load your library.',
  'library.msg.showingSaved': 'Showing your saved library.',
  'library.msg.noSavedBooksYet': 'No saved books are available yet.',
  'library.msg.syncOffline': 'Offline. Reading progress will retry when Kavita is available.',
  'library.msg.progressSynced': 'Reading progress synced.',
  'library.msg.syncAuthRejected':
    'Kavita rejected the saved auth key. Update it in Settings to sync reading progress.',
  'library.msg.syncWaiting':
    'Some reading progress is waiting to sync. Retry when Kavita is available.',
  'library.msg.bookReadyOffline': '{title} is ready offline.',
  'library.msg.refreshedCanRetry': 'Library state refreshed. You can retry the download.',
  'library.msg.incompleteDetails':
    'Kavita returned some incomplete details. Available books were updated and previously saved entries were kept. Open Settings to copy diagnostics if books are missing.',
  'library.msg.refreshAuthRejected':
    'Kavita rejected the saved auth key. Update it in Settings. {savedBooks}',
  'library.msg.refreshInvalidUrl':
    'The saved Kavita server URL is invalid. Update it in Settings. {savedBooks}',
  'library.msg.refreshNetworkFailed':
    'Kavita could not be reached. Check the address and network. {savedBooks}',
  'library.msg.refreshHttpStatus': 'Kavita returned HTTP {status} while refreshing. {savedBooks}',
  'library.msg.refreshInvalidResponse':
    'Kavita returned an unexpected catalog response. Open Settings to copy diagnostics. {savedBooks}',
  'library.msg.refreshFailed': 'The Kavita library could not be refreshed. {savedBooks}',
  'library.msg.downloadBusy':
    'A book is already downloading or being cleaned up. Try again when it finishes.',
  'library.msg.downloadOffline': 'No network connection. Connect to Kavita to download this book.',
  'library.msg.downloadCancelled': 'Download cancelled for {title}.',
  'library.msg.downloadingBook': 'Downloading {title}...',
  'library.msg.downloadAuthRejected':
    'Kavita rejected authentication for this download. Check your API key.',
  'library.msg.downloadDenied':
    'Kavita denied the download. Check your account’s download permissions.',
  'library.msg.downloadInvalidUrl': 'The Kavita download URL is invalid.',
  'library.msg.downloadHttpStatus': 'Kavita returned HTTP {status} during the download.',
  'library.msg.downloadConnectionFailed':
    'Turnleaf could not connect to Kavita to download this book.',
  'library.msg.downloadInvalidResponse':
    'Kavita returned an unexpected response during the download.',
  'library.msg.downloadValidationFailed': 'The downloaded file is not a valid EPUB archive.',
  'library.msg.downloadTransferFailed': 'The file transfer failed.',
  'library.msg.downloadSaveFailed': 'Turnleaf could not save the book on this device.',
  'library.msg.downloadStorageFull':
    'Not enough storage space on this device to save this book. Free up space and try again.',
  'library.msg.downloadCleanupFailed':
    'Turnleaf could not save the book or remove its local file. Retry cleanup.',
  'library.msg.downloadStatusUnconfirmed':
    'The download finished, but its saved status could not be checked. Refresh before retrying.',
  'library.msg.openSettingsForDiagnostics': 'Open Settings to copy diagnostics.',
  'library.msg.removingLeftover': 'Removing the leftover local file…',
  'library.msg.leftoverRemoved': 'The leftover local file was removed. You can retry the download.',
  'library.msg.leftoverRemoveFailed':
    'Turnleaf still could not remove the local file. Try cleanup again later.',
  'library.msg.removeBusy':
    'Wait for the current download or cleanup to finish before removing a book.',
  'library.msg.storageError': 'storage error',
  'library.msg.removeStatusFailed':
    "{title}'s file was removed, but Turnleaf could not update its saved status. Try removing it again.",
  'library.msg.removeFailed': 'Could not remove {title}: {detail}',
  'library.msg.openReadFailed':
    'Turnleaf could not read the downloaded book. The file was kept. Try opening it again.',
  'library.msg.openProgressFailed':
    'Turnleaf could not load the saved reading position. Try opening the book again.',
  'library.msg.downloadedFileMissingOffline':
    'The downloaded file is missing. Connect to Kavita to download it again.',
  'library.msg.downloadedFileMissing': 'The downloaded file is missing. Download it again.',
  'library.msg.savedPositionChangedReopen':
    'The saved reading position changed. Open the book again.',
  'library.msg.saveRemotePositionFailed':
    'Turnleaf could not save the Kavita reading position. Open the book again.',
  'library.msg.bookUnavailableFromKavita': 'This book is not available from Kavita right now.',
  'library.msg.removedNotesRetained':
    '{title} is no longer available on Kavita, so its EPUB cannot be downloaded. Local bookmarks and notes remain saved on this device.',
  'library.msg.couldNotDownloadBook': 'Turnleaf could not download this book.',
  'library.msg.kavitaUnavailableSavedHere':
    'Kavita is unavailable. Your reading position is saved here.',
  'library.msg.progressWaitingToUpload':
    'Reading progress is saved here and still waiting to upload.',
  'library.msg.newerPositionSavedHere': 'A newer position is saved here. Sync again to upload it.',
  'library.msg.savedPositionChangedResync':
    'The saved reading position changed. Sync again to retry.',
  'library.msg.markedAsRead': '{title} marked as read.',
  'library.msg.addedToWantToRead': 'Added {title} to Want to Read.',
  'library.msg.removedFromWantToRead': 'Removed {title} from Want to Read.',
  'library.msg.removedAllOne': 'Removed {count} downloaded book. Kavita was not changed.',
  'library.msg.removedAllOther': 'Removed {count} downloaded books. Kavita was not changed.',
  'library.msg.removedPartialOne':
    '{succeeded} download removed; {failed} could not be removed ({names}). Try again.',
  'library.msg.removedPartialOther':
    '{succeeded} downloads removed; {failed} could not be removed ({names}). Try again.',
  'library.msg.removeAllCleanupFailed':
    'Could not clear all local book files: {detail}. Try again.',
  'library.msg.coverCacheCleared': 'Cover cache cleared.',
  'library.msg.apiKeyUpdated': 'API key updated.',
  'library.msg.serverAddressUpdated': 'Server address updated.',
  'library.msg.previousAuthKeyRemoved': 'Previous auth key removed from this device.',
  'library.msg.serverRemoved': 'Server removed. Add it again to browse the library.',

  // Book actions modal
  'bookActions.eyebrow': 'Book actions',
  'bookActions.closeAriaLabel': 'Close book actions',
  'bookActions.removedWarning':
    'Removed from server. Removing this download deletes your saved copy, and it cannot be downloaded again from Kavita.',
  'bookActions.removedNotesWarning':
    'Removed from server. Local bookmarks, notes, and reading history remain saved on this device, and it cannot be downloaded again from Kavita.',
  'bookActions.outdatedWarning':
    'Kavita has an updated EPUB for this book. Your current offline copy stays readable until you update.',
  'bookActions.conflictSummaryTitle': 'Reading conflict paused sync',
  'bookActions.openBook': 'Open book',
  'bookActions.downloadAndOpen': 'Download and open',
  'bookActions.updateDownload': 'Update download',
  'bookActions.downloadForOffline': 'Download for offline',
  'bookActions.addToWantToRead': 'Add to Want to Read',
  'bookActions.removeFromWantToRead': 'Remove from Want to Read',
  'bookActions.addSeriesToWantToRead': 'Add series to Want to Read',
  'bookActions.removeSeriesFromWantToRead': 'Remove series from Want to Read',
  'bookActions.addingToWantToRead': 'Adding…',
  'bookActions.removingFromWantToRead': 'Removing…',
  'bookActions.wantToReadOffline': 'Offline — connect to update Want to Read.',
  'bookActions.wantToReadFailed': 'Could not update Want to Read.',
  'bookActions.savedOnThisDevice': 'Progress for multi-EPUB chapters is saved on this device.',
  'bookActions.syncFurthestRead': 'Sync furthest read',
  'bookActions.filterBySeries': 'Filter by series: {series}',
  'bookActions.filterByAuthor': 'Filter by author: {author}',
  'bookActions.genresLabel': 'Genres',
  'bookActions.tagsLabel': 'Tags',
  'bookActions.filterByGenre': 'Filter by genre: {genre}',
  'bookActions.filterByTag': 'Filter by tag: {tag}',
  'bookActions.markAsRead': 'Mark as read',
  'bookActions.removeDownload': 'Remove download',
  'bookActions.showMoreSynopsis': 'Show full synopsis',
  'bookActions.showLessSynopsis': 'Show less synopsis',
  'bookActions.yourRating': 'Your rating',
  'bookActions.ratingOutOfFive': '{rating} / 5',
  'bookActions.readingListLabel': 'In reading list: {title}',
  'bookActions.readingListPosition': '{position} of {total}',
  'bookActions.readingListCurrentBook': '(this book, {position} of {total})',
  'bookActions.readingListOpenBook': '{title}, {position} of {total}',
  'bookActions.readingListOpenCompletedBook': '{title}, {position} of {total}, completed',
  'bookActions.showReadingList': 'Show this list in library',

  // Library destructive action confirmations
  'library.confirm.markDoneTitle': 'Mark “{title}” as read?',
  'library.confirm.markDoneReplaceProgressHideOn':
    'This replaces your saved reading position ({percent}% complete) with 100% completion and syncs 100% to Kavita. Your current reading status filter hides completed books, so this book will be hidden from the current library view.',
  'library.confirm.markDoneReplaceProgressHideOff':
    'This replaces your saved reading position ({percent}% complete) with 100% completion and syncs 100% to Kavita. This book will remain visible in your library.',
  'library.confirm.markDoneOverwriteProgressHideOn':
    'This overwrites any saved reading position with 100% completion and syncs 100% to Kavita. Your current reading status filter hides completed books, so this book will be hidden from the current library view.',
  'library.confirm.markDoneOverwriteProgressHideOff':
    'This overwrites any saved reading position with 100% completion and syncs 100% to Kavita. This book will remain visible in your library.',
  'library.confirm.markDoneLocalReplaceProgressHideOn':
    'This replaces your saved reading position ({percent}% complete) with 100% completion on this device only. Progress for multi-EPUB chapters is not synced to Kavita. Your current reading status filter hides completed books, so this book will be hidden from the current library view.',
  'library.confirm.markDoneLocalReplaceProgressHideOff':
    'This replaces your saved reading position ({percent}% complete) with 100% completion on this device only. Progress for multi-EPUB chapters is not synced to Kavita. This book will remain visible in your library.',
  'library.confirm.markDoneLocalOverwriteProgressHideOn':
    'This overwrites any saved reading position with 100% completion on this device only. Progress for multi-EPUB chapters is not synced to Kavita. Your current reading status filter hides completed books, so this book will be hidden from the current library view.',
  'library.confirm.markDoneLocalOverwriteProgressHideOff':
    'This overwrites any saved reading position with 100% completion on this device only. Progress for multi-EPUB chapters is not synced to Kavita. This book will remain visible in your library.',
  'library.confirm.removePermanentTitle': 'Remove “{title}” permanently?',
  'library.confirm.removePermanentBody':
    'Kavita no longer serves this book, so Turnleaf cannot re-download this EPUB. Removing the sole local copy permanently removes this book from your library.',
  'library.confirm.removePermanentAction': 'Remove permanently',
  'library.confirm.removeFailedRetry': 'Could not remove {title}: {detail}. Try again.',
  'library.confirm.removeAllTitleOne': 'Remove {count} downloaded book?',
  'library.confirm.removeAllTitleOther': 'Remove {count} downloaded books?',
  'library.confirm.removeAllBodyOne':
    'This deletes {count} local EPUB file from this device. Your reading progress stays saved and Kavita is not changed.',
  'library.confirm.removeAllBodyOther':
    'This deletes {count} local EPUB files from this device. Your reading progress stays saved and Kavita is not changed.',
  'library.confirm.removeAllMissingOneOfOne':
    'This deletes {count} local EPUB file from this device. {missing} book is no longer available on Kavita and will be permanently removed from your library.',
  'library.confirm.removeAllMissingOneOfOther':
    'This deletes {count} local EPUB files from this device. {missing} book is no longer available on Kavita and will be permanently removed from your library.',
  'library.confirm.removeAllMissingOtherOfOther':
    'This deletes {count} local EPUB files from this device. {missing} books are no longer available on Kavita and will be permanently removed from your library.',
  'library.confirm.removeAllChanged':
    'Downloaded books changed while this confirmation was open. Review the updated warning and confirm again.',
  'library.confirm.removeAllAction': 'Remove downloads',

  // Sync conflict modal
  'conflict.title': 'Choose where to continue',
  'conflict.descriptionPrefix': 'This device and Kavita have different reading positions for ',
  'conflict.descriptionSuffix': '.',
  'conflict.thisDevice': 'This device',
  'conflict.kavita': 'Kavita',
  'conflict.percentWithChapter': '{percent}% ({chapter})',
  'conflict.percentSectionOf': '{percent}% (Section {section} of {total})',
  'conflict.percentSection': '{percent}% (Section {section})',
  'conflict.percentOnly': '{percent}%',
  'conflict.section': 'Section {section}',
  'conflict.continueLocal': 'Continue from this device',
  'conflict.continueKavita': 'Continue from Kavita',
  'conflict.keepLocal': "Keep this device's position",
  'conflict.useKavita': "Use Kavita's position",
  'conflict.savingChoice': 'Saving choice…',
  'conflict.localChanged':
    'The local reading position changed. Close and reopen this book to choose again.',
  'conflict.confirmFailed':
    'Turnleaf could not confirm that choice. Reopen the book to check its saved position.',

  // Settings modal
  'settings.title': 'Settings',
  'settings.closeAriaLabel': 'Close settings',
  'settings.appearanceTitle': 'Application appearance',
  'settings.appearanceDescription':
    'Choose the colors and theme that make reading comfortable. Changes apply immediately.',
  'settings.themePalette': 'Theme palette',
  'settings.useThemeAriaLabel': 'Use {theme} theme',
  'settings.themeLoadError': 'The theme could not load. Try again.',
  'settings.languageTitle': 'Language',
  'settings.languageDescription':
    'Choose the interface language. Missing translations fall back to English.',
  'settings.languageSystemDefault': 'System default',
  'settings.syncSectionTitle': 'Sync',
  'settings.syncDescription':
    'Turnleaf always saves your latest position on this device. Auto-sync furthest read also lets a newer local position replace an older Kavita position when progress is uploaded.',
  'settings.autoSyncFurthest': 'Auto-sync furthest read',
  'settings.reopenLastBook': 'Reopen the last book on launch',
  'settings.readingControlsTitle': 'Reading controls',
  'settings.readingControlsDescription': 'Use device volume buttons to turn pages while reading.',
  'settings.showRatingBadges': 'Show ratings on covers',
  'settings.connectionTitle': 'Connection',
  'settings.connectionDescription':
    'Update the server address or replace the key used to access this library.',
  'settings.serverLabel': 'Server',
  'settings.addressLabel': 'Address',
  'settings.changeServerAddress': 'Change server address',
  'settings.changeAddressHelp':
    'Use this only when the new address reaches the same Kavita server and libraries. Leave Replace API key blank to keep your current key, or paste a Kavita OPDS URL.',
  'settings.saveAddress': 'Save address',
  'settings.plainHttpWarning':
    'Plain HTTP is enabled. Anyone on this network may be able to observe your reading traffic and Kavita auth key. HTTPS is strongly recommended.',
  'settings.replaceApiKey': 'Replace API key',
  'settings.replaceApiKeyPlaceholder': 'Enter a new Kavita key',
  'settings.testing': 'Testing...',
  'settings.newKeyHelp':
    'Use a dedicated non-administrator Kavita account to limit server risk if a key leaks. The new key is tested before it is saved.',
  'settings.error.enterNewKey': 'Enter a new Kavita auth key.',
  'settings.error.updateApiKeyOffline':
    'No network connection. Connect to Kavita to update the API key.',
  'settings.error.noBookLibraries':
    'This account has no book or light novel libraries. Only EPUB books are supported.',
  'settings.error.credentialSaveFailed':
    'The new key worked, but Turnleaf could not save it in secure storage.',
  'settings.error.updateAddressFailed': 'Turnleaf could not update the server address.',
  'settings.error.updateApiKeyFailed': 'Turnleaf could not update the API key.',
  'settings.warning.staleCredentialCleanup':
    'Server address updated, but the previous auth key could not be removed from this device. Retry cleanup to remove it.',
  'settings.warning.staleCredentialPersistFailed':
    'Server address updated, but the previous auth key could not be removed or recorded for later cleanup. Retry cleanup before closing Turnleaf.',
  'settings.warning.staleCredentialRetryFailed':
    'Turnleaf still could not remove the previous auth key from this device. Retry cleanup again later.',
  'settings.warning.staleCredentialRetryPersistFailed':
    'Turnleaf still could not remove the previous auth key or save local cleanup status. Retry cleanup before closing Turnleaf.',
  'settings.warning.staleCredentialStatusPersistFailed':
    'Previous auth key was removed, but local cleanup status could not be saved. Retry cleanup to clear this warning.',
  'settings.deleteServer': 'Delete server',
  'settings.storageTitle': 'Storage and maintenance',
  'settings.storageDescription':
    'Downloads and reading progress stay on this device. Clearing covers is safe; removing downloads deletes local EPUB files but does not change Kavita.',
  'settings.clearCoverCache': 'Clear cover cache',
  'settings.removeAllDownloads': 'Remove all downloaded books',
  'settings.downloadedStorage': 'Downloaded storage',
  'settings.coverCacheStorage': 'Cover cache',
  'settings.totalStorage': 'Total local storage',
  'settings.megabytes': '{value} MB',
  'settings.kilobytes': '{value} KB',
  'settings.updatesTitle': 'App updates',
  'settings.updatesDescription':
    'Installed version: {version}. Check GitHub Releases for a newer signed Android APK.',
  'settings.checkForUpdates': 'Check for updates',
  'settings.checkingForUpdates': 'Checking for updates…',
  'settings.noUpdatesFound': 'No newer release was found for Turnleaf {version}.',
  'settings.updatesOffline': 'Connect to the internet to check for updates.',
  'settings.openGithubReleases': 'Open GitHub Releases',
  'settings.updatesErrorRateLimited':
    'GitHub rate limit reached. Try again later or open GitHub Releases.',
  'settings.updatesErrorTimeout':
    'Checking GitHub Releases timed out. Check your connection or open GitHub Releases.',
  'settings.updatesErrorHttpStatus':
    'GitHub Releases returned HTTP {status}. Try again later or open GitHub Releases.',
  'settings.updatesErrorHttp':
    'GitHub Releases returned an unexpected response. Try again later or open GitHub Releases.',
  'settings.updatesErrorNetwork':
    'Could not reach GitHub Releases. Check your internet connection or open GitHub Releases.',
  'settings.deleteServerConfirmTitle': 'Delete this server?',
  'settings.deleteServerConfirmBody':
    'This removes the server connection, downloaded books, cached covers, bookmarks, highlights, notes, and local progress from this device.',
  'settings.deleting': 'Deleting...',
  'settings.deleteNow': 'Delete now',
  'settings.error.deleteServerPartial':
    'The auth key was removed, but the local server configuration could not be cleared. Retry Delete server to finish cleanup.',
  'settings.error.deleteServerCredentialFailed':
    'Could not remove the saved Kavita auth key from secure storage. The connection was left in place; retry Delete server.',
  'settings.error.deleteServerDetail':
    'Could not remove the server safely: {detail} The connection was left in place; retry Delete server.',
  'settings.error.deleteServerGeneric':
    'Could not remove the server safely. The connection was left in place; retry Delete server.',

  'settings.notesBackupTitle': 'Backup & restore',
  'settings.notesBackupDescription':
    'Export bookmarks, highlights, reading positions, and your reader and app preferences in one JSON file.',

  // Reader shell, toolbar & navigation
  'reader.openingBook': 'Opening book...',
  'reader.sectionFallback': 'Section {index}',
  'reader.documentTitlePage': 'page {page}',
  'reader.selectedTextAriaLabel': 'Selected text',
  'reader.highlight': 'Highlight',
  'reader.addNote': 'Add note',
  'reader.copyText': 'Copy text',
  'reader.define': 'Define',
  'reader.liveLocation': '{section}, page {page} of {total}, {progress} complete.',
  'reader.keyboardHelp':
    'Use Left, Up, Page Up, or Shift+Space for the previous page. Use Right, Down, Page Down, or Space for the next page. Press Escape to close an open reader panel or clear selected text.',
  'reader.keyboardHelpRtl':
    'Use Right, Up, Page Up, or Shift+Space for the previous page. Use Left, Down, Page Down, or Space for the next page. Press Escape to close an open reader panel or clear selected text.',
  'reader.pageNavigationAriaLabel': 'Page navigation',
  'reader.previousPage': 'Previous page',
  'reader.nextPage': 'Next page',
  'reader.showControls': 'Show reading controls',
  'reader.hideControls': 'Hide reading controls',
  'reader.excursionControlsAriaLabel': 'Reading excursion controls',
  'reader.excursionReturn': 'Return',
  'reader.excursionReturnCount': 'Return ({count})',
  'reader.excursionReturnAriaLabel': 'Return to previous reading location',
  'reader.excursionReturnCountAriaLabel': 'Return ({count}) to previous reading location',
  'reader.excursionReturnTo': 'Back to {progress}',
  'reader.excursionReturnToCount': 'Back to {progress} ({count})',
  'reader.excursionReturnToAriaLabel': 'Return to previous reading location at {progress}',
  'reader.excursionReturnToCountAriaLabel':
    'Return ({count}) to previous reading location at {progress}',
  'reader.excursionStay': 'Stay',
  'reader.excursionStayAriaLabel': 'Stay at this page and save reading position',
  'reader.footnote.ariaLabel': 'Footnote {label}',
  'reader.footnote.ariaLabelDefault': 'Footnote',
  'reader.footnote.jumpToNote': 'Jump to note',
  'reader.footnote.close': 'Close',
  'reader.pageOfProgress': 'Page {page} of {total} · {progress}',
  'reader.timeLeft.chapter': '{time} left in chapter',
  'reader.timeLeft.book': '{time} left in book',
  'reader.timeLeft.minutes': '{minutes} min',
  'reader.timeLeft.hoursMinutes': '{hours} h {minutes} min',
  'reader.timeLeft.lessThanMinute': 'Less than a minute',
  'reader.timeLeft.calculating': 'Calculating time left…',
  'reader.timeLeft.cycleAriaLabel':
    '{current}. Tap to switch between page, time left in chapter, and time left in book.',
  'reader.scrubBookProgressAriaLabel': 'Scrub book reading progress',
  'reader.bookProgressAriaLabel': 'Book reading progress',
  'reader.toolbar.backAriaLabel': 'Back to library',
  'reader.toolbar.contents': 'Contents',
  'reader.toolbar.textAriaLabel': 'Text, reading appearance',
  'reader.toolbar.textTitle': 'Reading appearance',
  'reader.toolbar.text': 'Text',
  'reader.toolbar.marksActiveAriaLabel': 'Marks, page bookmarked, bookmarks and history',
  'reader.toolbar.marksAriaLabel': 'Marks, bookmarks and history',
  'reader.toolbar.marksTitle': 'Open bookmarks and history',
  'reader.toolbar.marks': 'Marks',
  'reader.toolbar.notesAriaLabel': 'Notes: highlights and annotations',
  'reader.toolbar.notesTitle': 'Open highlights and notes',
  'reader.toolbar.notes': 'Notes',
  'reader.toolbar.searchTitle': 'Search this book',
  'reader.toolbar.search': 'Search',
  'reader.toolbar.syncTitle': 'Sync latest reading position',
  'reader.toolbar.syncLocalOnlyTitle': 'Progress for multi-EPUB chapters is saved on this device',
  'reader.toolbar.sync': 'Sync',
  'reader.showReadingDetails': 'Show reading details',
  'reader.hideReadingDetails': 'Hide reading details',
  'reader.showReadingDetailsAriaLabel': 'Show reading details, {progress} complete',
  'reader.hideReadingDetailsAriaLabel': 'Hide reading details, {progress} complete',

  // Reader appearance panel
  'reader.appearance.title': 'Reading appearance',
  'reader.appearance.closeAriaLabel': 'Close reading appearance',
  'reader.appearance.colorModeAriaLabel': 'Reading color mode',
  'reader.appearance.modeSepia': 'Sepia',
  'reader.appearance.screenDimming': 'Screen dimming',
  'reader.appearance.percent': '{value}%',
  'reader.appearance.resetDimming': 'Reset',
  'reader.appearance.resetDimmingAriaLabel': 'Reset screen dimming',
  'reader.appearance.screenDimmingHint': 'Dims the page overlay on all devices',
  'reader.appearance.font': 'Font',
  'reader.appearance.fontBook': 'Book serif',
  'reader.appearance.fontSans': 'Modern sans',
  'reader.appearance.fontAccessible': 'Accessible',
  'reader.appearance.fontDyslexic': 'OpenDyslexic',
  'reader.appearance.fontPublisher': 'Publisher default',
  'reader.appearance.textSize': 'Text size',
  'reader.appearance.pixels': '{value} pixels',
  'reader.appearance.lineHeight': 'Line height',
  'reader.appearance.pageMargins': 'Page margins',
  'reader.appearance.bottomMargin': 'Bottom margin',
  'reader.appearance.paragraphSpacing': 'Paragraph spacing',
  'reader.appearance.letterSpacing': 'Letter spacing',
  'reader.appearance.wordSpacing': 'Word spacing',
  'reader.appearance.textIndent': 'Paragraph indent',
  'reader.appearance.em': '{value} em',
  'reader.appearance.alignment': 'Alignment',
  'reader.appearance.alignmentNatural': 'Natural',
  'reader.appearance.alignmentJustified': 'Justified',
  'reader.appearance.readingMode': 'Reading mode',
  'reader.appearance.readingModePaginated': 'Pages',
  'reader.appearance.readingModeScrolled': 'Continuous scroll',
  'reader.appearance.columns': 'Columns',
  'reader.appearance.columnsAuto': 'Automatic',
  'reader.appearance.columnsSingle': 'Single column',
  'reader.appearance.columnsTwo': 'Two columns',
  'reader.appearance.tapZones': 'Tap zones',
  'reader.appearance.tapZonesRightHanded': 'Right-handed',
  'reader.appearance.tapZonesLeftHanded': 'Left-handed',
  'reader.appearance.tapZonesTopBottom': 'Top and bottom',
  'reader.appearance.tapZonesLeftRight': 'Left and right',
  'reader.appearance.tapZonesDisabled': 'Swipe only',
  'reader.tapZones.menu': 'Menu',
  'reader.tapZones.swipeHint': 'Swipe to turn pages',
  'reader.tapZones.nextRight':
    'Tap zones preview: left for Previous, upper center for Menu, right and bottom center for Next',
  'reader.tapZones.nextLeft':
    'Tap zones preview: left and bottom center for Next, upper center for Menu, right for Previous',
  'reader.tapZones.topBottom':
    'Tap zones preview: top for Previous, middle for Menu, bottom for Next',
  'reader.tapZones.leftRight':
    'Tap zones preview: left for Previous, middle for Menu, right for Next',
  'reader.tapZones.leftRightMirrored':
    'Tap zones preview: left for Next, middle for Menu, right for Previous',
  'reader.tapZones.disabled': 'Tap zones preview: tap anywhere for Menu, swipe to turn pages',
  'reader.appearance.publisherStyles': 'Respect publisher formatting',
  'reader.appearance.hyphenation': 'Hyphenation',
  'reader.appearance.progressBar': 'Progress bar',
  'reader.appearance.pageAnimation': 'Animate page turns',
  'reader.appearance.readingShortcuts': 'Show reading shortcuts',
  'reader.appearance.showClock': 'Show clock in reading details',
  'reader.appearance.footerStyle': 'Reading details style',
  'reader.appearance.footerStyleBar': 'Bar',
  'reader.appearance.footerStyleSubtle': 'Subtle text',
  'reader.appearance.footerVisibility': 'Show reading details',
  'reader.appearance.footerVisibilityTapped': 'When tapped',
  'reader.appearance.footerVisibilityAlways': 'Always',
  'reader.appearance.searchClose': 'When closing search',
  'reader.appearance.searchCloseAsk': 'Show Return / Stay',
  'reader.appearance.searchCloseReturn': 'Return to previous location',
  'reader.appearance.searchCloseStay': 'Stay on result',
  'reader.footer.chapterAriaLabel': '{chapter}. Tap to show the time.',
  'reader.footer.clockAriaLabel': 'Time {time}. Tap to show the chapter.',
  'reader.appearance.keepAwake': 'Keep screen on while reading',
  'reader.appearance.orientation': 'Screen orientation while reading',
  'reader.appearance.orientationAuto': 'Automatic',
  'reader.appearance.orientationPortrait': 'Portrait',
  'reader.appearance.orientationLandscape': 'Landscape',
  'reader.appearance.volumeButtons': 'Turn pages with volume buttons',
  'reader.appearance.invertHardwareButtons': 'Invert hardware page buttons',
  'dictionary.title': 'Dictionary',
  'dictionary.loading': 'Looking up…',
  'dictionary.consentBody':
    'Online lookup sends the selected word to {host}. Allow online lookups, or download a dictionary in Text settings to look words up offline.',
  'dictionary.allowOnline': 'Allow online lookups',
  'dictionary.notFound': 'No definition found.',
  'dictionary.notFoundOffline':
    'No definition found in the downloaded dictionary. Turn on online lookups in Text settings to search online too.',
  'dictionary.errorOffline':
    'Connect to the internet to look this up, or download a dictionary in Text settings.',
  'dictionary.errorFailed': 'The dictionary could not be reached. Try again later.',
  'dictionary.sourceOnline': 'Online: {attribution} ({license})',
  'dictionary.sourceOffline': 'Offline: {attribution} ({license})',
  'dictionary.settings.title': 'Dictionary',
  'dictionary.settings.onlineLookup': 'Look up words online',
  'dictionary.settings.onlineNote':
    'Off until you allow it. Only the word you look up is sent to {host}, a third-party service.',
  'dictionary.settings.attribution': 'Data: {attribution}. Licence: {license}.',
  'dictionary.settings.offlineHeading': 'Offline dictionary',
  'dictionary.settings.notInstalled':
    'No dictionary downloaded. Lookups use the online dictionary.',
  'dictionary.settings.installed': '{name}, {count} entries. Used instead of online lookups.',
  'dictionary.settings.manifestUrl': 'Dictionary download address (manifest URL)',
  'dictionary.settings.download': 'Download dictionary',
  'dictionary.settings.importFile': 'Import dictionary file',
  'dictionary.settings.remove': 'Remove dictionary',
  'dictionary.settings.downloading': 'Downloading… {size}',
  'dictionary.settings.importing': 'Importing… {count} entries',
  'dictionary.settings.installedMessage': 'Dictionary ready: {count} entries.',
  'dictionary.settings.removedMessage': 'Dictionary removed.',
  'dictionary.settings.unavailable': 'Offline dictionaries are not available on this device.',
  'dictionary.settings.errorManifest':
    'That address does not point to a Turnleaf dictionary manifest.',
  'dictionary.settings.errorFile': 'That file is not a Turnleaf dictionary.',
  'dictionary.settings.errorChecksum': 'The download was damaged. Try again.',
  'dictionary.settings.errorTooLarge': 'That dictionary is too large.',
  'dictionary.settings.errorNetwork':
    'The dictionary could not be downloaded. Check the address and connection.',
  'dictionary.settings.errorUnsupported':
    'This device cannot unpack compressed dictionaries. Import an uncompressed .jsonl file instead.',

  // Reader contents (TOC) panel
  'reader.toc.title': 'Contents',
  'reader.toc.closeAriaLabel': 'Close table of contents',
  'reader.toc.empty': 'This EPUB does not include a table of contents.',

  // Reader jump panel
  'reader.jump.title': 'Go to page or percentage',
  'reader.jump.closeAriaLabel': 'Close go to page or percentage',
  'reader.jump.openWithLocationAriaLabel':
    'Go to page or percentage, page {page} of {total}, {percent}% complete',
  'reader.jump.locationSummary': '{section} · Page {page} of {total} · {percent}%',
  'reader.jump.bookProgressLabel': 'Book progress:',
  'reader.jump.bookProgressAriaLabel': 'Book progress percentage',
  'reader.jump.chapterPageLabel': 'Chapter page (1–{max})',
  'reader.jump.goToPage': 'Go to page',
  'reader.jump.bookPercentLabel': 'Book percentage (0–100%)',
  'reader.jump.goToPercent': 'Go to %',
  'reader.jump.error.positionUnavailable': 'That book position could not be opened.',
  'reader.jump.error.pageRange': 'Enter a page between 1 and {max}.',
  'reader.jump.error.pageUnavailable': 'That page could not be opened.',
  'reader.jump.error.percentRange': 'Enter a percentage between 0 and 100.',

  // Reader search panel
  'reader.search.title': 'Search this book',
  'reader.search.closeAriaLabel': 'Close book search',
  'reader.search.placeholder': 'Find a word or phrase',
  'reader.search.searching': 'Searching…',
  'reader.search.submit': 'Search',
  'reader.search.noMatches': 'No matches found.',
  'reader.search.matchesOne': '{count} match shown.',
  'reader.search.matchesOther': '{count} matches shown.',
  'reader.search.resultsAriaLabel': 'Search results',
  'reader.search.stillOpening': 'The reader is still opening.',
  'reader.search.failed': 'Search could not be completed.',
  'reader.search.resultUnavailable':
    'This search result is no longer available in the current EPUB.',
  'reader.search.continueResults': 'Continue results',
  'reader.search.scanningProgress': 'Searching chapter {current} of {total}…',
  'reader.search.scanningProgressWithMatches':
    'Searching chapter {current} of {total} ({count} found)…',
  'reader.search.limitWarning':
    'Showing up to {max} matches at a time. Continue to load more results, or refine your search.',
  'reader.search.matchBarAriaLabel': 'Search match navigation',
  'reader.search.previousMatch': 'Previous',
  'reader.search.previousMatchAriaLabel': 'Previous search match',
  'reader.search.nextMatch': 'Next',
  'reader.search.nextMatchAriaLabel': 'Next search match',
  'reader.search.closeMatchBar': 'Close',
  'reader.search.backToResults': 'Results',
  'reader.search.backToResultsAriaLabel': 'Back to search results',
  'reader.search.noMoreResults': 'No more results in this direction.',
  'reader.search.closeMatchBarAriaLabel': 'Close search match bar',
  'reader.search.matchPositionInSection': '{section} · {index} of {total}',
  'reader.search.returnLocationUnavailable':
    'The page before this search is no longer available in the current EPUB.',

  // Reader bookmarks & history panel
  'reader.bookmarks.title': 'Bookmarks and history',
  'reader.bookmarks.closeAriaLabel': 'Close bookmarks and history',
  'reader.bookmarks.description':
    'Saved on this device with EPUB locations. They are not sent to Kavita.',
  'reader.bookmarks.addCurrent': 'Bookmark this page',
  'reader.bookmarks.removeCurrent': 'Remove bookmark at this page',
  'reader.bookmarks.listTitle': 'Bookmarks',
  'reader.bookmarks.empty': 'No bookmarks yet.',
  'reader.bookmarks.nameAriaLabel': 'Bookmark name',
  'reader.bookmarks.renameAriaLabel': 'Rename {label}',
  'reader.bookmarks.deleteAriaLabel': 'Delete {label}',
  'reader.bookmarks.deleteConfirmTitle': 'Delete bookmark?',
  'reader.bookmarks.deleteConfirmBody':
    'Delete bookmark “{label}” from this device? This cannot be undone.',
  'reader.bookmarks.deleteConfirmAction': 'Delete bookmark',
  'reader.externalLink.title': 'Open link in browser?',
  'reader.externalLink.body': 'This link leaves the book and opens {host} in your web browser.',
  'reader.externalLink.confirm': 'Open link',
  'reader.bookmarks.deleted': 'Bookmark “{label}” deleted.',
  'reader.bookmarks.limitReached':
    'You can save up to {max} bookmarks per book. Delete a bookmark to add another.',
  'reader.bookmarks.recentTitle': 'Recent locations',
  'reader.bookmarks.recentEmpty': 'Recent page turns will appear here.',
  'reader.bookmarks.currentPage': 'current page',
  'reader.bookmarks.markdownHeading': 'Bookmarks for {title}',
  'reader.bookmarks.searchLabel': 'Search bookmarks',
  'reader.bookmarks.searchPlaceholder': 'Search bookmarks, snippets, or chapters',
  'reader.bookmarks.noMatches': 'No bookmarks match your filters.',

  // Reader highlights & notes panel
  'reader.annotations.title': 'Highlights and notes',
  'reader.annotations.closeAriaLabel': 'Close highlights and notes',
  'reader.annotations.description':
    'Saved on this device. Choose a passage on this page or select text in the book to add a highlight and an optional note.',
  'reader.annotations.noteOptional': 'Note (optional)',
  'reader.annotations.note': 'Note',
  'reader.annotations.saveHighlight': 'Save highlight',
  'reader.annotations.passageOnPage': 'Passage on this page',
  'reader.annotations.passageOption': 'Passage {index}: {preview}',
  'reader.annotations.savedTitle': 'Saved highlights',
  'reader.annotations.searchLabel': 'Search highlights and notes',
  'reader.annotations.searchPlaceholder': 'Search passages, notes, or chapters',
  'reader.annotations.sortLabel': 'Sort order',
  'reader.annotations.sortReadingOrder': 'Reading order',
  'reader.annotations.sortNewest': 'Newest first',
  'reader.annotations.chapterFilterLabel': 'Chapter',
  'reader.annotations.allChapters': 'All chapters',
  'reader.annotations.noteFilterLabel': 'Filter',
  'reader.annotations.filterAll': 'All highlights',
  'reader.annotations.filterWithNotes': 'With notes',
  'reader.annotations.filterWithoutNotes': 'Highlights only',
  'reader.annotations.filteredCount': '{visible} of {total} shown',
  'reader.annotations.noMatches': 'No highlights match your filters.',
  'reader.annotations.clearFilters': 'Clear filters',
  'reader.annotations.exportMarkdown': 'Export Markdown',
  'reader.annotations.exportFilteredMarkdown': 'Export filtered Markdown ({count})',
  'reader.annotations.copyMarkdown': 'Copy Markdown',
  'reader.annotations.copyFilteredMarkdown': 'Copy filtered Markdown ({count})',
  'reader.annotations.includeBookmarks': 'Include bookmarks ({count})',
  'reader.annotations.exportedMarkdown': 'Exported Markdown',
  'reader.annotations.empty': 'No highlights yet.',
  'reader.annotations.editNote': 'Edit note',
  'reader.annotations.editNoteAriaLabel': 'Edit note for {excerpt}',
  'reader.annotations.deleteHighlightAriaLabel': 'Delete highlight {excerpt}',
  'reader.annotations.deleteHighlightTitle': 'Delete highlight?',
  'reader.annotations.deleteHighlightAndNoteTitle': 'Delete highlight and note?',
  'reader.annotations.deleteHighlightBody':
    'This permanently deletes your saved highlight from this device.',
  'reader.annotations.deleteHighlightAndNoteBody':
    'This permanently deletes your saved highlight and note from this device.',
  'reader.annotations.deleteHighlightConfirm': 'Delete highlight',
  'reader.annotations.previewExcerpt': '“{excerpt}”',
  'reader.annotations.previewNote': 'Note: {note}',
  'reader.annotations.highlightDeleted': 'Highlight deleted.',
  'reader.annotations.highlightAndNoteDeleted': 'Highlight and note deleted.',
  'reader.annotations.highlightSaved': 'Highlight saved.',
  'reader.annotations.highlightSavedTruncated': 'Highlight saved (shortened to {max} characters).',
  'reader.annotations.highlightAndNoteSaved': 'Highlight and note saved.',
  'reader.annotations.highlightAndNoteSavedTruncated':
    'Highlight and note saved (shortened to {max} characters).',
  'reader.annotations.limitReached':
    'You can save up to {max} highlights per book. Delete a highlight to add another.',
  'reader.annotations.selectionCopied': 'Selected text copied.',
  'reader.annotations.selectionCopyFailed': 'Turnleaf could not copy the selection.',
  'reader.annotations.markdownCopied': 'Markdown copied.',
  'reader.annotations.savedMarkdown': 'Saved Markdown as {filename}.',
  'reader.annotations.savedToDocuments': 'Saved to Documents as {filename}.',
  'reader.annotations.copyFallback': 'Copy the Markdown from the field below.',
  'reader.annotations.markdownHeading': 'Notes for {title}',
  'reader.annotations.markdownAuthor': 'Author: {author}',
  'reader.annotations.markdownSeries': 'Series: {series}',

  // Reader sync & errors
  'reader.sync.confirmTitle': 'Move to Kavita’s latest position?',
  'reader.sync.confirmDescription':
    'Kavita has a different reading position saved. Move this reader there?',
  'reader.sync.stayHere': 'Stay here',
  'reader.sync.goToLatest': 'Go to latest position',
  'reader.sync.synced': 'Reading progress synced.',
  'reader.sync.failed': 'Reading progress could not sync.',
  'reader.sync.latestOpenFailed': 'Kavita’s latest reading position could not be opened.',
  'reader.error.unableToOpen': 'Unable to open book',
  'reader.error.readerProblem': 'Reader problem',
  'reader.error.epubOpenFailed':
    'This EPUB could not be opened. The download may be incomplete or corrupted.',
  'reader.error.epubOpenTimedOut': 'Opening this EPUB timed out.',
  'reader.error.epubStartupDisplayFailed':
    'This EPUB could not finish displaying its starting page.',
  'reader.error.epubXmlParseFailed':
    'This chapter could not be displayed because its XHTML markup is invalid.',
  'reader.error.epubSecurityVerificationFailed':
    'This chapter could not be displayed because it failed safety verification.',
  'reader.error.epubRetryFailed': 'The EPUB could not be opened after retrying the download.',
  'reader.error.retryingDownload': 'Retrying download…',
  'reader.error.retryDownload': 'Retry download',
  'reader.error.savedLocationUnavailable':
    'This saved location is no longer available in the current EPUB.',
  'reader.error.previousLocationUnavailable':
    'The previous reading location is no longer available in the current EPUB.',
  'reader.error.pageDisplayFailed': 'This page could not be displayed. Try reopening the book.',

  // Reader illustration viewer
  'reader.imageViewer.title': 'Illustration viewer',
  'reader.imageViewer.closeAriaLabel': 'Close illustration viewer',
  'reader.imageViewer.zoomOut': 'Zoom out',
  'reader.imageViewer.zoomIn': 'Zoom in',
  'reader.imageViewer.fit': 'Fit',
  'reader.imageViewer.fitAriaLabel': 'Fit illustration to screen',
  'reader.imageViewer.actualSize': '100%',
  'reader.imageViewer.actualSizeAriaLabel': 'Show illustration at 100% actual size',
  'reader.imageViewer.paper': 'Paper',
  'reader.imageViewer.paperAriaLabel': 'Paper background for transparent illustrations',
  'reader.imageViewer.zoomLevel': '{percent}%',
  'reader.imageViewer.panLeft': 'Pan left',
  'reader.imageViewer.panUp': 'Pan up',
  'reader.imageViewer.panDown': 'Pan down',
  'reader.imageViewer.panRight': 'Pan right',
  'reader.imageViewer.canvasAriaLabel': 'Interactive illustration canvas',
  'reader.imageViewer.captionAriaLabel': 'Illustration caption',
  'reader.imageViewer.keyboardHelp':
    'Use plus and minus when the illustration canvas has focus or the toolbar buttons to zoom, arrow keys, the pan buttons, or drag to pan when zoomed in, and Escape to close.',
  'reader.imageViewer.illustrationAlt': 'Book illustration',

  // Book accessibility labels
  'bookLabels.byAuthor': 'by {author}',
  'bookLabels.removedFromServer': 'removed from server',
  'bookLabels.updateAvailable': 'update available',
  'bookLabels.cancelDownloadFor': 'Cancel download for {title}',
  'bookLabels.downloadProgressFor': 'Download progress for {title}',
  'bookLabels.downloadInProgress': 'Download in progress',
  'bookLabels.percentDownloaded': '{percent}% downloaded',
  'bookLabels.openBook': 'Open {title}',
  'bookLabels.downloadedForOffline': 'downloaded for offline reading',
  'bookLabels.percentComplete': '{percent}% complete',
  'bookLabels.bookActionsFor': 'Book actions for {title}',

  // Reading notes backup and restore
  'notesBackup.exportJsonBackup': 'Export JSON backup',
  'notesBackup.exportMarkdown': 'Export Markdown',
  'notesBackup.exportBackupFirst': 'Export backup first',
  'notesBackup.exportingBackup': 'Exporting…',
  'notesBackup.markdownHeading': 'Reading notes',
  'notesBackup.copyJsonBackup': 'Copy JSON backup',
  'notesBackup.restoreJsonBackup': 'Restore JSON backup',
  'notesBackup.pasteJsonBackup': 'Paste JSON backup',
  'notesBackup.hidePasteRestore': 'Hide JSON paste restore',
  'notesBackup.scopeHeading': 'Include in backup & restore',
  'notesBackup.scopeNotesLabel': 'Reading notes & progress',
  'notesBackup.scopeNotesHint': 'Bookmarks, highlights, annotations, and positions',
  'notesBackup.scopePreferencesLabel': 'Reader & app preferences',
  'notesBackup.scopePreferencesHint': 'Typography & hardware settings, theme, locale, library view',
  'notesBackup.pasteJsonLabel': 'Paste Turnleaf reading notes JSON',
  'notesBackup.pasteJsonHint':
    'Paste a version 2–5 Turnleaf backup JSON object exported from this Kavita server (includes serverFingerprint and books).',
  'notesBackup.restorePastedJson': 'Restore pasted JSON',
  'notesBackup.exportedReadingNotes': 'Exported reading notes',
  'notesBackup.selectAll': 'Select all',
  'notesBackup.copied': 'Reading notes JSON copied to clipboard.',
  'notesBackup.markdownCopied': 'Reading notes Markdown copied to clipboard.',
  'notesBackup.downloaded': 'Downloaded reading notes JSON backup.',
  'notesBackup.downloadedMarkdown': 'Downloaded reading notes Markdown.',
  'notesBackup.savedJson': 'Saved reading notes JSON backup as {filename}.',
  'notesBackup.savedMarkdown': 'Saved reading notes Markdown as {filename}.',
  'notesBackup.copyFallback':
    'Clipboard is unavailable. Select and copy the text from the field below.',
  'notesBackup.emptyLibrary': 'No saved bookmarks or highlights to export yet.',
  'notesBackup.emptyBackup': 'The backup file did not contain any bookmarks or highlights.',
  'notesBackup.restoredOne': 'Restored bookmarks and notes for {count} book.',
  'notesBackup.restoredOther': 'Restored bookmarks and notes for {count} books.',
  'notesBackup.restoredWithSkippedOne':
    'Restored bookmarks and notes for {count} book ({skipped} unsynced skipped).',
  'notesBackup.restoredWithSkippedOther':
    'Restored bookmarks and notes for {count} books ({skipped} unsynced skipped).',
  'notesBackup.restoredPreferencesOnly': 'Restored reader settings and app preferences.',
  'notesBackup.restoredBooksAndPreferencesOne':
    'Restored {count} book, reader settings, and app preferences.',
  'notesBackup.restoredBooksAndPreferencesOther':
    'Restored {count} books, reader settings, and app preferences.',
  'notesBackup.restoredBooksAndPreferencesWithSkippedOne':
    'Restored {count} book, reader settings, and app preferences ({skipped} unsynced skipped).',
  'notesBackup.restoredBooksAndPreferencesWithSkippedOther':
    'Restored {count} books, reader settings, and app preferences ({skipped} unsynced skipped).',
  'notesBackup.summaryPreferencesIncluded': 'Reader settings and app preferences restored.',
  'notesBackup.summaryPreferencesOnlyHeading': 'Restored reader & app preferences',
  'notesBackup.summaryHeadingBooksOnlyOne': 'Restored {count} book',
  'notesBackup.summaryHeadingBooksOnlyOther': 'Restored {count} books',
  'notesBackup.summaryHeadingWithPositionsOneBookOnePos':
    'Restored {books} book and {positions} reading position',
  'notesBackup.summaryHeadingWithPositionsOneBookOtherPos':
    'Restored {books} book and {positions} reading positions',
  'notesBackup.summaryHeadingWithPositionsOtherBookOnePos':
    'Restored {books} books and {positions} reading position',
  'notesBackup.summaryHeadingWithPositionsOtherBookOtherPos':
    'Restored {books} books and {positions} reading positions',
  'notesBackup.summarySkippedOne': '{count} entry skipped',
  'notesBackup.summarySkippedOther': '{count} entries skipped',
  'notesBackup.summaryNoteCountOne': '{count} note',
  'notesBackup.summaryNoteCountOther': '{count} notes',
  'notesBackup.summaryMoreBooks': '+{count} more',
  'notesBackup.confirmMismatchTitle': 'Restore backup from another server or account?',
  'notesBackup.confirmMismatchBody':
    'This backup was exported from a different Kavita account or server address. Matching books in your current library can still be restored.',
  'notesBackup.confirmMismatchAction': 'Restore matching books',
  'notesBackup.readFailed': 'Turnleaf could not read saved bookmarks and notes.',
  'notesBackup.restoreFailed': 'Turnleaf could not restore the reading notes backup.',
  'notesBackup.fileReadFailed': 'Could not read the selected backup file.',
  'notesBackup.exportFailed': 'Could not save the exported file. Try exporting again.',
  'notesBackup.error.tooLarge': 'The backup file is too large to import safely.',
  'notesBackup.error.invalidJson': 'The backup file is not valid JSON.',
  'notesBackup.error.notObject': 'The backup file does not contain a Turnleaf notes backup object.',
  'notesBackup.error.unsupportedFormat':
    'Unsupported backup format. Select a Turnleaf reading notes JSON backup.',
  'notesBackup.error.missingBooks': 'The backup file is missing its books list.',
  'notesBackup.error.tooManyBooks': 'The backup file contains too many books.',
  'notesBackup.error.invalidBookEntry': 'The backup file contains an invalid book entry.',
  'notesBackup.error.invalidBookId': 'The backup file contains an invalid book identifier.',
  'notesBackup.error.bookmarksNotArray': 'Bookmarks for "{bookId}" must be a JSON array.',
  'notesBackup.error.annotationsNotArray': 'Annotations for "{bookId}" must be a JSON array.',
  'notesBackup.error.tooManyBookmarks': 'The backup contains too many bookmarks for "{bookId}".',
  'notesBackup.error.tooManyAnnotations':
    'The backup contains too many annotations for "{bookId}".',
  'notesBackup.error.invalidServerFingerprint':
    'The backup file is missing a valid server identity.',
  'notesBackup.error.serverIdentityUnavailable':
    'Turnleaf could not verify the saved server identity. Reconnect and try again.',
  'notesBackup.error.serverMismatch':
    'This backup belongs to a different Kavita server or account. No notes were changed.',
  'notesBackup.error.noMatchingBooks':
    'This backup does not contain notes for the connected server.',
  'notesBackup.error.noSyncedMatchingBooks':
    'Skipped {skipped} unsynced books from the backup. Sync your library and try again.',

  // Server continuity confirmation dialogs
  'continuity.differentAccount.title': 'Reset local library for this account?',
  'continuity.differentAccount.body':
    'These credentials belong to a different Kavita account. Resetting clears your saved books, downloads, bookmarks, highlights, notes, and unsynced reading progress from this device.',
  'continuity.incompatibleLibraries.title': 'Reset local library for this server?',
  'continuity.incompatibleLibraries.body':
    'This server’s book libraries do not match your saved library. Resetting clears your saved books, downloads, bookmarks, highlights, notes, and unsynced reading progress from this device.',
  'continuity.unverified.title': 'Keep your saved library or reset local data?',
  'continuity.unverified.body':
    'Turnleaf could not verify automatically that this connection uses the same Kavita account. Keep your saved library if this is the same account, or reset local data if you are switching accounts.',
  'continuity.crossOriginVerified.body':
    'Verified Kavita account {username} when changing server origin from {previousOrigin} to {nextOrigin}. Keep your saved library if both addresses point to the same Kavita server, or reset local data if this is a separate server.',
  'continuity.confirmReset.title': 'Confirm local data reset?',
  'continuity.confirmReset.body':
    'Resetting permanently deletes local books, downloads, bookmarks, highlights, notes, and unsynced progress from this device before loading the new library. This cannot be undone.',
  'continuity.gateDismissed.banner':
    'Online books, cover loading, and progress sync remain paused until you review this server connection. Downloaded books stay available.',
  'continuity.gateDismissed.reviewAction': 'Review connection',
  'continuity.keepAction': 'Keep saved library',
  'continuity.keepingAction': 'Keeping library…',
  'continuity.resetAction': 'Reset local data',
  'continuity.resettingAction': 'Resetting…',
  'continuity.detail.server': 'Server',
  'continuity.detail.account': 'Kavita account',
  'continuity.detail.accountUnverified': 'Unverified',
  'continuity.detail.libraries': 'Libraries',
  'continuity.detail.localData': 'On this device',
  'continuity.detail.booksOne': '{count} saved book',
  'continuity.detail.booksOther': '{count} saved books',
  'continuity.detail.downloadsOne': '{count} download',
  'continuity.detail.downloadsOther': '{count} downloads',
  'continuity.detail.pendingSyncOne': '{count} pending sync',
  'continuity.detail.pendingSyncOther': '{count} pending syncs',
} as const satisfies Record<string, string>;

export type MessageKey = keyof typeof en;
export type Messages = Record<MessageKey, string>;
export type PartialMessages = Partial<Messages>;
