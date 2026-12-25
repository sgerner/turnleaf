import type { PartialMessages } from './en';

export const de: PartialMessages = {
  'settings.notesBackupTitle': 'Sicherung für Lesenotizen & Fortschritt',
  'settings.notesBackupDescription':
    'Speichere Lesezeichen, Markierungen, Notizen und lokale Lesepositionen als JSON-Sicherung oder exportiere Notizen als Markdown.',
  'notesBackup.exportJsonBackup': 'JSON-Sicherung exportieren',
  'notesBackup.exportMarkdown': 'Markdown exportieren',
  'notesBackup.exportBackupFirst': 'Zuerst Sicherung exportieren',
  'notesBackup.exportingBackup': 'Wird exportiert…',
  'notesBackup.markdownHeading': 'Lesenotizen',
  'notesBackup.copyJsonBackup': 'JSON-Sicherung kopieren',
  'notesBackup.restoreJsonBackup': 'JSON-Sicherung wiederherstellen',
  'notesBackup.pasteJsonBackup': 'JSON-Sicherung einfügen',
  'notesBackup.hidePasteRestore': 'JSON-Wiederherstellung ausblenden',
  'notesBackup.pasteJsonLabel': 'Turnleaf-Lesenotizen-JSON einfügen',
  'notesBackup.pasteJsonHint':
    'Füge ein von diesem Kavita-Server exportiertes Turnleaf-Sicherungs-JSON der Version 2 oder 3 ein (mit serverFingerprint und books).',
  'notesBackup.restorePastedJson': 'Eingefügtes JSON wiederherstellen',
  'notesBackup.exportedReadingNotes': 'Exportierte Lesenotizen',
  'notesBackup.selectAll': 'Alles auswählen',
  'notesBackup.copied': 'Lesenotizen-JSON in die Zwischenablage kopiert.',
  'notesBackup.markdownCopied': 'Lesenotizen-Markdown in die Zwischenablage kopiert.',
  'notesBackup.downloaded': 'JSON-Sicherung der Lesenotizen heruntergeladen.',
  'notesBackup.downloadedMarkdown': 'Markdown der Lesenotizen heruntergeladen.',
  'notesBackup.savedJson': 'JSON-Sicherung der Lesenotizen als {filename} gespeichert.',
  'notesBackup.savedMarkdown': 'Lesenotizen-Markdown als {filename} gespeichert.',
  'notesBackup.copyFallback':
    'Die Zwischenablage ist nicht verfügbar. Wähle den Text im Feld unten aus und kopiere ihn.',
  'notesBackup.emptyLibrary':
    'Es gibt noch keine gespeicherten Lesezeichen oder Markierungen zum Exportieren.',
  'notesBackup.emptyBackup': 'Die Sicherungsdatei enthält keine Lesezeichen oder Markierungen.',
  'notesBackup.restoredOne': 'Lesezeichen und Notizen für {count} Buch wiederhergestellt.',
  'notesBackup.restoredOther': 'Lesezeichen und Notizen für {count} Bücher wiederhergestellt.',
  'notesBackup.restoredWithSkippedOne':
    'Lesezeichen und Notizen für {count} Buch wiederhergestellt ({skipped} nicht synchronisiert übersprungen).',
  'notesBackup.restoredWithSkippedOther':
    'Lesezeichen und Notizen für {count} Bücher wiederhergestellt ({skipped} nicht synchronisiert übersprungen).',
  'notesBackup.summaryHeadingBooksOnlyOne': '{count} Buch wiederhergestellt',
  'notesBackup.summaryHeadingBooksOnlyOther': '{count} Bücher wiederhergestellt',
  'notesBackup.summaryHeadingWithPositionsOneBookOnePos':
    '{books} Buch und {positions} Leseposition wiederhergestellt',
  'notesBackup.summaryHeadingWithPositionsOneBookOtherPos':
    '{books} Buch und {positions} Lesepositionen wiederhergestellt',
  'notesBackup.summaryHeadingWithPositionsOtherBookOnePos':
    '{books} Bücher und {positions} Leseposition wiederhergestellt',
  'notesBackup.summaryHeadingWithPositionsOtherBookOtherPos':
    '{books} Bücher und {positions} Lesepositionen wiederhergestellt',
  'notesBackup.summarySkippedOne': '{count} Eintrag übersprungen',
  'notesBackup.summarySkippedOther': '{count} Einträge übersprungen',
  'notesBackup.summaryNoteCountOne': '{count} Notiz',
  'notesBackup.summaryNoteCountOther': '{count} Notizen',
  'notesBackup.summaryMoreBooks': '+{count} weitere',
  'notesBackup.confirmMismatchTitle':
    'Sicherung von einem anderen Server oder Konto wiederherstellen?',
  'notesBackup.confirmMismatchBody':
    'Diese Sicherung wurde von einem anderen Kavita-Konto oder einer anderen Serveradresse exportiert. Passende Bücher in deiner aktuellen Bibliothek können trotzdem wiederhergestellt werden.',
  'notesBackup.confirmMismatchAction': 'Passende Bücher wiederherstellen',
  'notesBackup.readFailed': 'Turnleaf konnte gespeicherte Lesezeichen und Notizen nicht lesen.',
  'notesBackup.restoreFailed': 'Turnleaf konnte die Lesenotizen-Sicherung nicht wiederherstellen.',
  'notesBackup.fileReadFailed': 'Die ausgewählte Sicherungsdatei konnte nicht gelesen werden.',
  'notesBackup.exportFailed':
    'Die exportierte Datei konnte nicht gespeichert werden. Bitte erneut exportieren.',
  'notesBackup.error.tooLarge': 'Die Sicherungsdatei ist zu groß, um sie sicher zu importieren.',
  'notesBackup.error.invalidJson': 'Die Sicherungsdatei ist kein gültiges JSON.',
  'notesBackup.error.notObject': 'Die Datei enthält kein Turnleaf-Lesenotizen-Sicherungsobjekt.',
  'notesBackup.error.unsupportedFormat':
    'Nicht unterstütztes Format. Wähle eine Turnleaf-JSON-Sicherung der Lesenotizen aus.',
  'notesBackup.error.missingBooks': 'In der Sicherungsdatei fehlt die Bücherliste.',
  'notesBackup.error.tooManyBooks': 'Die Sicherungsdatei enthält zu viele Bücher.',
  'notesBackup.error.invalidBookEntry': 'Die Sicherungsdatei enthält einen ungültigen Bucheintrag.',
  'notesBackup.error.invalidBookId': 'Die Sicherungsdatei enthält eine ungültige Buchkennung.',
  'notesBackup.error.bookmarksNotArray': 'Lesezeichen für "{bookId}" müssen ein JSON-Array sein.',
  'notesBackup.error.annotationsNotArray':
    'Markierungen für "{bookId}" müssen ein JSON-Array sein.',
  'notesBackup.error.tooManyBookmarks':
    'Die Sicherung enthält zu viele Lesezeichen für "{bookId}".',
  'notesBackup.error.tooManyAnnotations':
    'Die Sicherung enthält zu viele Markierungen für "{bookId}".',
  'notesBackup.error.invalidServerFingerprint':
    'In der Sicherungsdatei fehlt eine gültige Serveridentität.',
  'notesBackup.error.serverIdentityUnavailable':
    'Turnleaf konnte die gespeicherte Serveridentität nicht prüfen. Verbinde dich erneut und versuche es noch einmal.',
  'notesBackup.error.serverMismatch':
    'Diese Sicherung gehört zu einem anderen Kavita-Server oder Konto. Es wurden keine Notizen geändert.',
  'notesBackup.error.noMatchingBooks':
    'Diese Sicherung enthält keine Notizen für den verbundenen Server.',
  'notesBackup.error.noSyncedMatchingBooks':
    '{skipped} nicht synchronisierte Bücher aus der Sicherung wurden übersprungen. Synchronisiere deine Bibliothek und versuche es erneut.',

  // Common actions
  'common.cancel': 'Abbrechen',
  'common.close': 'Schließen',
  'common.save': 'Speichern',
  'common.delete': 'Löschen',
  'common.dismiss': 'Schließen',
  'common.retry': 'Erneut versuchen',
  'common.back': 'Zurück',
  'common.system': 'System',
  'common.light': 'Hell',
  'common.dark': 'Dunkel',
  'common.eink': 'E-Ink',
  'common.opensInNewTab': '(öffnet in einem neuen Tab)',
  'confirm.errorFailed': 'Die Aktion konnte nicht abgeschlossen werden. Versuche es erneut.',

  // App shell, startup & release banner
  'app.openingAriaLabel': 'Turnleaf wird geöffnet',
  'app.setupToolbarAriaLabel': 'Erscheinungsbild und Sprache einrichten',
  'app.openingLibrary': 'Bibliothek wird geöffnet…',
  'app.startupErrorTitle': 'Turnleaf kann nicht geöffnet werden',
  'app.updateAvailable': 'Update verfügbar',
  'app.updateFoundAtStartup': 'Beim Start wurde eine neuere GitHub-Version gefunden.',
  'app.updateFoundManual': 'Eine neuere GitHub-Version ist verfügbar.',
  'app.downloadApk': 'APK herunterladen',
  'app.releaseNotes': 'Versionshinweise',
  'app.releasePublishedOn': 'Veröffentlicht am {date}',
  'app.releaseApkSize': 'APK ({size} MB)',
  'app.enterAuthKey': 'Auth-Schlüssel eingeben',
  'app.resetLocalData': 'Lokale Daten zurücksetzen',
  'app.resetLocalDataConfirmTitle': 'Lokale Daten zurücksetzen?',
  'app.resetting': 'Wird zurückgesetzt…',
  'app.resetLocalDataConfirm':
    'Lokale Daten zurücksetzen? Dadurch werden gespeicherter Lesefortschritt, Lesezeichen, Markierungen, Notizen, Einstellungen und Serverkonfiguration gelöscht. Gültige heruntergeladene EPUB-Dateien bleiben auf diesem Gerät und werden nach der Bibliothekssynchronisierung wieder verbunden.',
  'app.error.credentialReadFailed':
    'Turnleaf konnte den gespeicherten Kavita-Schlüssel nicht lesen. Versuche es erneut oder gib den Schlüssel neu ein.',
  'app.error.databaseOpenFailed':
    'Turnleaf konnte lokale Daten nicht öffnen. Versuche es zuerst erneut; Zurücksetzen ist der letzte Ausweg und löscht Lesefortschritt und Einstellungen.',
  'app.error.databaseResetFailed':
    'Lokale Daten konnten nicht zurückgesetzt werden. Deine heruntergeladenen EPUB-Dateien wurden belassen; versuche es erneut oder installiere die App neu.',
  'app.error.viewLoadFailed':
    'Turnleaf konnte diesen Bildschirm nicht laden. Versuche es erneut oder lade die App neu.',

  // Onboarding & reconnect
  'onboarding.defaultLibraryName': 'Bücher',
  'onboarding.titleReconnect': 'Erneut mit Kavita verbinden',
  'onboarding.titleWelcomeLine1': 'Deine Bücher,',
  'onboarding.titleWelcomeLine2': 'immer griffbereit.',
  'onboarding.subtitleReconnectNewAddress':
    'Gib einen neuen Auth-Schlüssel für die untenstehende Serveradresse ein, um deine gespeicherte Bibliothek wieder zu öffnen.',
  'onboarding.subtitleReconnectSaved':
    'Gib einen neuen Auth-Schlüssel für {baseUrl} ein, um deine gespeicherte Bibliothek wieder zu öffnen.',
  'onboarding.subtitleWelcome':
    'Direkt mit Kavita verbinden. EPUB-Bücher herunterladen und Leseposition geräteübergreifend synchronisieren.',
  'onboarding.serverAddressLabel': 'Kavita-Serveradresse',
  'onboarding.newServerAddressLabel': 'Neue Kavita-Serveradresse',
  'onboarding.allowHttp':
    'Unverschlüsseltes HTTP erlauben. Andere in diesem Netzwerk könnten deinen Leseverkehr und Auth-Schlüssel mitlesen.',
  'onboarding.useSavedAddress': 'Gespeicherte Adresse verwenden',
  'onboarding.changeServerAddress': 'Serveradresse ändern',
  'onboarding.changeAddressNote':
    'Nur verwenden, wenn die neue Adresse denselben Kavita-Server und dieselben Bibliotheken erreicht.',
  'onboarding.authKeyLabel': 'Auth-Schlüssel',
  'onboarding.showKey': 'Schlüssel anzeigen',
  'onboarding.hideKey': 'Schlüssel ausblenden',
  'onboarding.authKeyHelp':
    'Erstelle diesen Schlüssel in Kavita für ein eigenes Nicht-Admin-Konto, um das Serverrisiko bei einem Schlüsselverlust zu begrenzen. Zwischen deinen Buch- und Light-Novel-Bibliotheken kannst du direkt in der Bibliotheksansicht wechseln.',
  'onboarding.libraryNameLabel': 'Bibliotheksname',
  'onboarding.optional': 'Optional',
  'onboarding.testingConnection': 'Verbindung wird getestet…',
  'onboarding.connectButton': 'Mit Kavita verbinden',
  'onboarding.reconnectButton': 'Erneut mit Kavita verbinden',
  'onboarding.gettingStartedTitle': 'Erste Schritte',
  'onboarding.step1Lead': '1. Verbinden.',
  'onboarding.step1Body': 'Turnleaf prüft Adresse und Schlüssel vor dem Speichern.',
  'onboarding.step2Lead': '2. Herunterladen.',
  'onboarding.step2Body': 'Lade ein Buch herunter, um das EPUB offline verfügbar zu halten.',
  'onboarding.step3Lead': '3. Weiterlesen.',
  'onboarding.step3Body':
    'Deine Leseposition wird lokal gespeichert und synchronisiert, sobald Kavita erreichbar ist.',
  'onboarding.error.acceptHttp':
    'Bestätige, dass du eine unverschlüsselte HTTP-Verbindung akzeptierst.',
  'onboarding.error.missingAuthKey': 'Gib einen Kavita-Auth-Schlüssel ein.',
  'onboarding.error.noBookLibraries':
    'Dieses Konto hat keine Buch- oder Light-Novel-Bibliotheken. Andere Medientypen werden nicht unterstützt.',
  'onboarding.error.apiNotFound404':
    'Unter dieser Adresse wurde keine Kavita-API gefunden (404). Prüfe die Serveradresse oder den Reverse-Proxy-Unterpfad oder füge deine Kavita-OPDS-URL ein.',
  'onboarding.error.reconnectSaveFailed':
    'Die neue Adresse wurde erfolgreich getestet, aber die lokale Einrichtung konnte nicht gespeichert werden. Verbindung und Schlüssel blieben erhalten; versuche es erneut.',
  'onboarding.error.reconnectCleanupFailed':
    'Die neue Adresse wurde erfolgreich getestet, aber die lokale Einrichtung konnte nicht gespeichert und der neue Schlüssel nicht bereinigt werden. Die gespeicherte Verbindung blieb erhalten; versuche es erneut.',
  'onboarding.error.setupSaveFailed':
    'Die Verbindung hat funktioniert, aber die lokale Einrichtung konnte nicht gespeichert werden. Kein Schlüssel wurde gespeichert; versuche es erneut.',
  'onboarding.error.setupCleanupFailed':
    'Die Verbindung hat funktioniert, aber die lokale Einrichtung konnte nicht gespeichert und der Schlüssel nicht bereinigt werden. Versuche es erneut oder entferne den Server in den Einstellungen.',
  'onboarding.error.setupFailed': 'Turnleaf konnte die Einrichtung nicht abschließen.',
  'onboarding.error.emptyServerUrl': 'Gib deine Kavita-Serveradresse ein.',
  'onboarding.error.invalidServerUrl': 'Gib eine gültige HTTP- oder HTTPS-Kavita-Server-URL ein.',
  'onboarding.error.serverUrlCredentialsOrQuery':
    'Entferne Zugangsdaten und Abfrageparameter aus der Serveradresse.',
  'onboarding.error.credentialSaveFailed':
    'Turnleaf konnte den Kavita-Auth-Schlüssel nicht im sicheren Speicher ablegen.',
  'kavita.error.authRejected': 'Kavita hat diesen Auth-Schlüssel abgelehnt.',
  'kavita.error.network':
    'Der Kavita-Server ist nicht erreichbar. Prüfe die Adresse und deine Netzwerkverbindung.',
  'kavita.error.serverStatus': 'Kavita hat HTTP {status} zurückgegeben.',
  'kavita.error.server': 'Kavita hat einen Serverfehler zurückgegeben.',
  'kavita.error.invalidResponse': 'Kavita hat eine unerwartete Antwort zurückgegeben.',
  'kavita.error.redirectHttpsToHttp':
    'Kavita hat von HTTPS auf unsicheres HTTP weitergeleitet. Prüfe die Proxy-Konfiguration des Servers.',
  'kavita.error.redirectHttpToHttps':
    'Kavita hat von HTTP auf HTTPS weitergeleitet. Aktualisiere die gespeicherte Adresse auf die endgültige HTTPS-Adresse.',
  'kavita.error.redirectDifferentServer':
    'Kavita hat auf einen anderen Server weitergeleitet. Aktualisiere die gespeicherte Adresse auf die endgültige Adresse.',
  'kavita.error.redirectOpaque':
    'Kavita hat weitergeleitet, aber der Browser konnte das Ziel nicht sicher prüfen. Aktualisiere die gespeicherte Adresse auf die endgültige Adresse von Kavita.',
  'kavita.error.redirectUnsupportedStatus':
    'Kavita hat einen Weiterleitungstyp zurückgegeben, dem Turnleaf nicht folgen kann. Aktualisiere die gespeicherte Adresse auf die endgültige API-Adresse.',
  'kavita.error.redirectMissingLocation': 'Kavita hat ohne Zieladresse weitergeleitet.',
  'kavita.error.redirectInvalidLocation':
    'Kavita hat eine ungültige Weiterleitungsadresse zurückgegeben.',
  'kavita.error.redirectPostMethodChanged':
    'Kavita hat eine POST-Anfrage mit einem Status weitergeleitet, der die Methode ändert. Aktualisiere die gespeicherte Adresse auf die endgültige API-Adresse.',
  'kavita.error.redirectTooMany':
    'Kavita hat zu oft weitergeleitet. Prüfe die gespeicherte Serveradresse.',
  'kavita.error.redirectLoop':
    'Kavita hat in einer Schleife weitergeleitet. Prüfe die gespeicherte Serveradresse.',

  // Diagnostics panel
  'diagnostics.title': 'Diagnose',
  'diagnostics.compactTitle': 'Diagnose ({count})',
  'diagnostics.compactNote':
    'Enthält keine Serveradresse, keinen Auth-Schlüssel und keine Buchtitel.',
  'diagnostics.description':
    'Kopiere oder lade aktuelle Start-, Verbindungs- und Download-Details herunter. Das Protokoll enthält API-Routen, HTTP-Statuscodes und Fehlerkategorien und bleibt im privaten App-Speicher, bis du es löschst. Vor dem Teilen prüfen.',
  'diagnostics.copy': 'Diagnose kopieren',
  'diagnostics.download': 'Protokoll herunterladen',
  'diagnostics.view': 'Diagnose anzeigen',
  'diagnostics.hide': 'Diagnose ausblenden',
  'diagnostics.clear': 'Diagnose löschen',
  'diagnostics.manualCopyHint':
    'Falls Kopieren oder Herunterladen nicht verfügbar ist, markiere den gesamten Text unten und kopiere ihn manuell.',
  'diagnostics.logAriaLabel': 'Turnleaf-Diagnoseprotokoll',
  'diagnostics.selectAll': 'Gesamten Text auswählen',
  'diagnostics.copied': 'Diagnose kopiert. Vor dem Teilen prüfen.',
  'diagnostics.copyUnavailable':
    'Kopieren ist hier nicht verfügbar. Öffne das Protokoll unten zum Markieren und Kopieren oder lade es herunter.',
  'diagnostics.savedToDocuments': 'Als {filename} gespeichert. Vor dem Teilen prüfen.',
  'diagnostics.downloadReviewHint':
    'Prüfe das Protokoll vor dem Teilen. Falls die Datei nicht heruntergeladen wurde, wähle sie unten aus und kopiere sie.',
  'diagnostics.downloadUnavailable':
    'Herunterladen ist hier nicht verfügbar. Wähle unten den gesamten Text aus, um das Protokoll manuell zu kopieren.',
  'diagnostics.exportFailed':
    'Das Diagnoseprotokoll konnte nicht gespeichert werden. Bitte erneut herunterladen.',
  'diagnostics.cleared': 'Diagnose gelöscht.',

  // Library header, search, filters & views
  'library.skipToSearch': 'Zur Bibliothekssuche springen',
  'library.skipToBooks': 'Zu den Büchern der Bibliothek springen',
  'library.openingReader': 'Reader wird geöffnet…',
  'library.readerLoadError':
    'Turnleaf konnte den Reader nicht laden. Lade die App neu, um es erneut zu versuchen.',
  'library.backToLibrary': 'Zurück zur Bibliothek',
  'library.refreshing': 'Bibliothek wird aktualisiert',
  'library.booksCount': '{visible} von {total} Büchern',
  'library.booksCountSentence': '{visible} von {total} Büchern.',
  'library.openSettingsAriaLabel': 'Einstellungen öffnen',
  'library.settingsTitle': 'Einstellungen',
  'library.refreshLibraryAriaLabel': 'Bibliothek aktualisieren',
  'library.refreshTitle': 'Aktualisieren',
  'library.continueReadingNextVolume': 'Weiterlesen · Nächster Band',
  'library.continueReadingNextPart': 'Weiterlesen · Nächster Teil',
  'library.continueReadingNextInList': 'Weiterlesen · Nächstes in der Liste',
  'library.downloadToResumeSuffix': '· Zum Weiterlesen herunterladen',
  'library.unavailableOfflineSuffix': '· Offline nicht verfügbar',
  'library.continueReading': 'Weiterlesen',
  'library.unknownAuthor': 'Unbekannter Autor',
  'library.complete': 'abgeschlossen',
  'library.completeRemovedFromServer': 'abgeschlossen, vom Server entfernt',
  'library.searchLabel': 'Bibliothek durchsuchen',
  'library.searchPlaceholder': 'Bücher oder Autoren suchen',
  'library.clearSearch': 'Suche löschen',
  'library.filtersAriaLabel': 'Bibliotheksfilter',
  'library.downloadedShort': 'Heruntergeladen',
  'library.downloadedOnly': 'Nur heruntergeladene',
  'library.readingStatus': 'Lesestatus',
  'library.chipReadingStatus': 'Status: {status}',
  'library.readingStatusNotCompleted': 'Nicht abgeschlossen',
  'library.readingStatusAll': 'Alle',
  'library.readingStatusUnread': 'Ungelesen',
  'library.readingStatusInProgress': 'In Bearbeitung',
  'library.readingStatusCompleted': 'Abgeschlossen',
  'library.showFilters': 'Bibliotheksfilter anzeigen',
  'library.hideFilters': 'Bibliotheksfilter ausblenden',
  'library.moreFiltersTooltip': 'Weitere Filter und Sortierung',
  'library.clearFiltersAriaLabel': 'Bibliotheksfilter zurücksetzen',
  'library.clearFiltersTooltip': 'Filter zurücksetzen',
  'library.moreFiltersTitle': 'Weitere Filter',
  'library.filtersActive': 'Filter aktiv',
  'library.sortOrder': 'Sortierung',
  'library.sortTitle': 'Titel',
  'library.sortAuthor': 'Autor',
  'library.sortRecent': 'Zuletzt gelesen',
  'library.sortAdded': 'Zuletzt hinzugefügt',
  'library.sortSize': 'Dateigröße',
  'library.sortRating': 'Bewertung',
  'library.ratingBadge': 'Bewertet mit {rating} von 5',
  'library.sortSequence': 'Leselisten-Reihenfolge',
  'library.shelvesAriaLabel': 'Bibliotheksregale',
  'library.shelfAll': 'Alle Bücher',
  'library.shelfWantToRead': 'Möchte ich lesen',
  'library.shelfHighlights': 'Markierungen',
  'library.highlightsSearchPlaceholder': 'Markierungen und Notizen durchsuchen',
  'library.highlightsFiltersAriaLabel': 'Filter für Markierungen',
  'library.highlightsBookFilterAriaLabel': 'Markierungen nach Buch filtern',
  'library.highlightsWithNotes': 'Mit Notizen',
  'library.highlightsCount': '{visible} von {total} Markierungen',
  'library.loadingHighlights': 'Markierungen werden geladen…',
  'library.highlightsLoadFailed': 'Gespeicherte Markierungen konnten nicht geladen werden.',
  'library.retryLoadHighlights': 'Erneut versuchen',
  'library.noHighlightsYet': 'Noch keine gespeicherten Markierungen.',
  'library.noHighlightsMatch': 'Keine Markierungen entsprechen Ihrer Suche oder den Filtern.',
  'library.clearHighlightFilters': 'Markierungsfilter zurücksetzen',
  'library.openInBook': 'Im Buch öffnen',
  'library.openHighlightInBookAriaLabel': 'Markierung in {title} öffnen',
  'library.highlightOfflineUnavailable': 'Offline nicht verfügbar · Buch nicht heruntergeladen',
  'library.highlightRemovedUnavailable': 'Auf Kavita nicht verfügbar · Buch nicht heruntergeladen',
  'library.shelfReadingListLabel': 'Liste: {title}',
  'library.shelfCollectionLabel': 'Sammlung: {title}',
  'library.fallbackLibraryName': 'Bibliothek {id}',
  'library.moreShelvesAriaLabel': 'Weitere Bibliotheksregale',
  'library.moreShelvesPlaceholder': 'Weitere Regale ({count})',
  'library.author': 'Autor',
  'library.allAuthors': 'Alle Autoren',
  'library.series': 'Reihe',
  'library.allSeries': 'Alle Reihen',
  'library.genre': 'Genre',
  'library.allGenres': 'Alle Genres',
  'library.tag': 'Schlagwort',
  'library.allTags': 'Alle Schlagwörter',
  'library.clearAuthorChipAriaLabel': 'Autor: {author}, Filter zurücksetzen',
  'library.clearSeriesChipAriaLabel': 'Reihe: {series}, Filter zurücksetzen',
  'library.clearGenreChipAriaLabel': 'Genre: {genre}, Filter zurücksetzen',
  'library.clearTagChipAriaLabel': 'Schlagwort: {tag}, Filter zurücksetzen',
  'library.clearFilterValue': 'Filter {label} zurücksetzen',
  'library.filterSelectedAnnouncement': '{label}: {value}',
  'library.filterMatchesShown': '{shown} Optionen verfügbar.',
  'library.filterMatchesTruncated':
    '{shown} von {total} Optionen angezeigt. Zum Eingrenzen tippen.',
  'library.filterNoMatches': 'Keine passenden Optionen.',
  'library.activeFiltersAriaLabel': 'Aktive Filter',
  'library.activeFiltersCountNone': 'Keine aktiven Filter.',
  'library.activeFiltersCountOne': '{count} aktiver Filter.',
  'library.activeFiltersCountOther': '{count} aktive Filter.',
  'library.chipShelf': 'Regal: {shelf}',
  'library.removeShelfFilter': 'Regalfilter entfernen: {shelf}',
  'library.chipSort': 'Sortierung: {sort}',
  'library.removeSortFilter': 'Sortierung entfernen: {sort}',
  'library.chipAuthor': 'Autor: {author}',
  'library.chipSeries': 'Reihe: {series}',
  'library.chipGenre': 'Genre: {genre}',
  'library.chipTag': 'Schlagwort: {tag}',
  'library.viewAriaLabel': 'Bibliotheksansicht',
  'library.viewGrid': 'Raster',
  'library.viewList': 'Liste',
  'library.booksSectionAriaLabel': 'Bücher',
  'library.removedFromServer': 'Vom Server entfernt',
  'library.updateAvailable': 'Update verfügbar',
  'library.unavailableSavedOffline': 'Nicht bei Kavita verfügbar · Offline gespeichert',
  'library.unavailableNotesSaved': 'Nicht bei Kavita verfügbar · Notizen gespeichert',
  'library.readingProgressFor': 'Lesefortschritt für {title}',
  'library.percentComplete': '{percent}% abgeschlossen',
  'library.moreActions': 'Weitere Aktionen',

  // Library states & banners
  'library.openingSavedLibrary': 'Gespeicherte Bibliothek wird geöffnet…',
  'library.noEpubBooks': 'Keine EPUB-Bücher gefunden.',
  'library.refreshingButton': 'Wird aktualisiert…',
  'library.refreshLibraryButton': 'Bibliothek aktualisieren',
  'library.noBooksMatch': 'Keine Bücher entsprechen deiner Suche.',
  'library.noBooksInShelf': 'Keine Bücher in {shelf}.',
  'library.noBooksMatchFilters': 'Keine Bücher entsprechen den aktiven Filtern: {filters}.',
  'library.showAllBooks': 'Alle Bücher anzeigen',
  'library.clearActiveFilters': 'Filter zurücksetzen',
  'library.clearSearchAndFilters': 'Suche und Filter zurücksetzen',
  'library.openingDownloadedBook': 'Heruntergeladenes Buch wird geöffnet…',
  'library.openOffline': 'Offline öffnen',
  'library.downloadProgressFallback': 'Download-Fortschritt für Buch',
  'library.cleaningUp': 'Wird bereinigt…',
  'library.manageStorage': 'Speicher verwalten',
  'library.retryCleanup': 'Bereinigung wiederholen',
  'library.retryDownload': 'Download wiederholen',
  'library.syncFailedOne':
    '{count} Lesefortschritt-Aktualisierung fehlgeschlagen und bleibt in der Warteschlange.',
  'library.syncFailedOther':
    '{count} Lesefortschritt-Aktualisierungen fehlgeschlagen und bleiben in der Warteschlange.',
  'library.syncPendingOne': '{count} Lesefortschritt-Aktualisierung wartet auf Synchronisierung.',
  'library.syncPendingOther':
    '{count} Lesefortschritt-Aktualisierungen warten auf Synchronisierung.',
  'library.lastError': 'Letzter Fehler: {error}',
  'library.syncErrorHint':
    'Prüfe deine Kavita-Verbindung oder öffne die Einstellungen, um die Diagnose zu kopieren.',
  'library.retrying': 'Wird wiederholt…',
  'library.retrySync': 'Synchronisierung wiederholen',
  'library.conflictPausedOne': 'Lesekonflikt hat die Synchronisierung für {title} pausiert.',
  'library.conflictPausedOther':
    '{count} Bücher haben Lesekonflikte, die die Synchronisierung pausieren.',
  'library.conflictPositions':
    'Dieses Gerät ist bei {localPercent} % und Kavita bei {remotePercent} %. Wähle aus, wo du weiterlesen möchtest.',
  'library.conflictChooseWhere': 'Wähle aus, wo du weiterlesen möchtest.',
  'library.reviewConflict': 'Konflikt prüfen',
  'library.conflictBadge': 'Konflikt',
  'library.conflictChooseBook': 'Wählen Sie ein Buch aus, um seine Leseposition zu prüfen.',
  'library.reviewConflictShort': 'Prüfen',
  'library.reviewConflictForBook': 'Konflikt für {title} prüfen',
  'library.conflictBadgeAriaLabel': 'Konflikt: {title} prüfen',
  'library.msg.conflictReviewOffline':
    'Der Kavita-Fortschritt konnte offline nicht geladen werden. Stellen Sie eine Verbindung zu Kavita her und versuchen Sie es erneut.',
  'library.msg.conflictReviewFailed':
    'Der Kavita-Fortschritt konnte derzeit nicht geladen werden. Prüfen Sie Ihre Verbindung und versuchen Sie es erneut.',
  'library.msg.syncConflictPaused':
    'Lesekonflikt hat die Synchronisierung pausiert. Prüfe den Konflikt, um auszuwählen, wo du weiterlesen möchtest.',

  // Library status & error messages
  'library.msg.offlineShowingSaved':
    'Keine Netzwerkverbindung. Gespeicherte Bibliothek wird angezeigt.',
  'library.msg.offlineConnectToLoad':
    'Keine Netzwerkverbindung. Verbinde dich mit Kavita, um deine Bibliothek zu laden.',
  'library.msg.showingSaved': 'Gespeicherte Bibliothek wird angezeigt.',
  'library.msg.noSavedBooksYet': 'Noch keine gespeicherten Bücher verfügbar.',
  'library.msg.syncOffline':
    'Offline. Der Lesefortschritt wird erneut synchronisiert, sobald Kavita erreichbar ist.',
  'library.msg.progressSynced': 'Lesefortschritt synchronisiert.',
  'library.msg.syncAuthRejected':
    'Kavita hat den gespeicherten Auth-Schlüssel abgelehnt. Aktualisiere ihn in den Einstellungen, um den Fortschritt zu synchronisieren.',
  'library.msg.syncWaiting':
    'Ein Teil des Lesefortschritts wartet auf Synchronisierung. Versuche es erneut, wenn Kavita erreichbar ist.',
  'library.msg.bookReadyOffline': '{title} ist offline bereit.',
  'library.msg.refreshedCanRetry':
    'Bibliotheksstatus aktualisiert. Du kannst den Download erneut versuchen.',
  'library.msg.incompleteDetails':
    'Kavita hat unvollständige Details zurückgegeben. Verfügbare Bücher wurden aktualisiert und gespeicherte Einträge behalten. Öffne die Einstellungen, um die Diagnose zu kopieren, falls Bücher fehlen.',
  'library.msg.refreshAuthRejected':
    'Kavita hat den gespeicherten Auth-Schlüssel abgelehnt. Aktualisiere ihn in den Einstellungen. {savedBooks}',
  'library.msg.refreshInvalidUrl':
    'Die gespeicherte Kavita-Server-URL ist ungültig. Aktualisiere sie in den Einstellungen. {savedBooks}',
  'library.msg.refreshNetworkFailed': 'Der Kavita-Server ist nicht erreichbar. {savedBooks}',
  'library.msg.refreshHttpStatus':
    'Kavita hat beim Aktualisieren HTTP {status} zurückgegeben. {savedBooks}',
  'library.msg.refreshInvalidResponse':
    'Kavita hat eine unerwartete Katalogantwort zurückgegeben. Öffne die Einstellungen, um die Diagnose zu kopieren. {savedBooks}',
  'library.msg.refreshFailed':
    'Die Kavita-Bibliothek konnte nicht aktualisiert werden. {savedBooks}',
  'library.msg.downloadBusy':
    'Ein Buch wird bereits heruntergeladen oder bereinigt. Versuche es danach erneut.',
  'library.msg.downloadOffline':
    'Keine Netzwerkverbindung. Verbinde dich mit Kavita, um dieses Buch herunterzuladen.',
  'library.msg.downloadCancelled': 'Download für {title} abgebrochen.',
  'library.msg.downloadingBook': '{title} wird heruntergeladen…',
  'library.msg.downloadAuthRejected':
    'Kavita hat die Authentifizierung für diesen Download abgelehnt. Prüfe deinen API-Schlüssel.',
  'library.msg.downloadDenied':
    'Kavita hat den Download verweigert. Prüfe die Download-Berechtigungen deines Kontos.',
  'library.msg.downloadInvalidUrl': 'Die Kavita-Download-URL ist ungültig.',
  'library.msg.downloadHttpStatus': 'Kavita hat während des Downloads HTTP {status} zurückgegeben.',
  'library.msg.downloadConnectionFailed':
    'Turnleaf konnte keine Verbindung zu Kavita herstellen, um dieses Buch herunterzuladen.',
  'library.msg.downloadInvalidResponse':
    'Kavita hat während des Downloads eine unerwartete Antwort zurückgegeben.',
  'library.msg.downloadValidationFailed':
    'Die heruntergeladene Datei ist kein gültiges EPUB-Archiv.',
  'library.msg.downloadTransferFailed': 'Die Dateiübertragung ist fehlgeschlagen.',
  'library.msg.downloadSaveFailed': 'Turnleaf konnte das Buch nicht auf diesem Gerät speichern.',
  'library.msg.downloadStorageFull':
    'Auf diesem Gerät ist nicht genügend Speicherplatz vorhanden, um dieses Buch zu speichern. Gib Speicherplatz frei und versuche es erneut.',
  'library.msg.downloadCleanupFailed':
    'Turnleaf konnte das Buch weder speichern noch die lokale Datei entfernen. Bereinigung wiederholen.',
  'library.msg.downloadStatusUnconfirmed':
    'Der Download wurde abgeschlossen, aber der Speicherstatus konnte nicht geprüft werden. Vor dem Wiederholen aktualisieren.',
  'library.msg.openSettingsForDiagnostics': 'Öffne die Einstellungen, um die Diagnose zu kopieren.',
  'library.msg.removingLeftover': 'Übrig gebliebene lokale Datei wird entfernt…',
  'library.msg.leftoverRemoved':
    'Die lokale Restdatei wurde entfernt. Du kannst den Download erneut versuchen.',
  'library.msg.leftoverRemoveFailed':
    'Turnleaf konnte die lokale Datei weiterhin nicht entfernen. Versuche die Bereinigung später erneut.',
  'library.msg.removeBusy':
    'Warte, bis der aktuelle Download oder die Bereinigung abgeschlossen ist, bevor du ein Buch entfernst.',
  'library.msg.storageError': 'Speicherfehler',
  'library.msg.removeStatusFailed':
    'Die Datei von {title} wurde entfernt, aber Turnleaf konnte den Speicherstatus nicht aktualisieren. Versuche es erneut.',
  'library.msg.removeFailed': '{title} konnte nicht entfernt werden: {detail}',
  'library.msg.openReadFailed':
    'Turnleaf konnte das heruntergeladene Buch nicht lesen. Die Datei wurde behalten. Versuche es erneut zu öffnen.',
  'library.msg.openProgressFailed':
    'Turnleaf konnte die gespeicherte Leseposition nicht laden. Versuche das Buch erneut zu öffnen.',
  'library.msg.downloadedFileMissingOffline':
    'Die heruntergeladene Datei fehlt. Verbinde dich mit Kavita, um sie erneut herunterzuladen.',
  'library.msg.downloadedFileMissing':
    'Die heruntergeladene Datei fehlt. Lade sie erneut herunter.',
  'library.msg.savedPositionChangedReopen':
    'Die gespeicherte Leseposition hat sich geändert. Öffne das Buch erneut.',
  'library.msg.saveRemotePositionFailed':
    'Turnleaf konnte die Kavita-Leseposition nicht speichern. Öffne das Buch erneut.',
  'library.msg.bookUnavailableFromKavita': 'Dieses Buch ist derzeit nicht bei Kavita verfügbar.',
  'library.msg.removedNotesRetained':
    '{title} ist nicht mehr bei Kavita verfügbar, daher kann die EPUB-Datei nicht heruntergeladen werden. Lokale Lesezeichen und Notizen bleiben auf diesem Gerät gespeichert.',
  'library.msg.couldNotDownloadBook': 'Turnleaf konnte dieses Buch nicht herunterladen.',
  'library.msg.kavitaUnavailableSavedHere':
    'Kavita ist nicht erreichbar. Deine Leseposition wurde hier gespeichert.',
  'library.msg.progressWaitingToUpload':
    'Der Lesefortschritt ist hier gespeichert und wartet noch auf den Upload.',
  'library.msg.newerPositionSavedHere':
    'Hier ist eine neuere Position gespeichert. Synchronisiere erneut, um sie hochzuladen.',
  'library.msg.savedPositionChangedResync':
    'Die gespeicherte Leseposition hat sich geändert. Synchronisiere erneut.',
  'library.msg.markedAsRead': '{title} als gelesen markiert.',
  'library.msg.addedToWantToRead': '„{title}“ zu Möchte ich lesen hinzugefügt.',
  'library.msg.removedFromWantToRead': '„{title}“ aus Möchte ich lesen entfernt.',
  'library.msg.removedAllOne':
    '{count} heruntergeladenes Buch entfernt. Kavita wurde nicht verändert.',
  'library.msg.removedAllOther':
    '{count} heruntergeladene Bücher entfernt. Kavita wurde nicht verändert.',
  'library.msg.removedPartialOne':
    '{succeeded} Download entfernt; {failed} konnten nicht entfernt werden ({names}). Erneut versuchen.',
  'library.msg.removedPartialOther':
    '{succeeded} Downloads entfernt; {failed} konnten nicht entfernt werden ({names}). Erneut versuchen.',
  'library.msg.removeAllCleanupFailed':
    'Nicht alle lokalen Buchdateien konnten gelöscht werden: {detail}. Erneut versuchen.',
  'library.msg.coverCacheCleared': 'Cover-Cache geleert.',
  'library.msg.apiKeyUpdated': 'API-Schlüssel aktualisiert.',
  'library.msg.serverAddressUpdated': 'Serveradresse aktualisiert.',
  'library.msg.previousAuthKeyRemoved':
    'Vorheriger Auth-Schlüssel wurde von diesem Gerät entfernt.',
  'library.msg.serverRemoved':
    'Server entfernt. Füge ihn erneut hinzu, um die Bibliothek zu durchsuchen.',

  // Book actions modal
  'bookActions.eyebrow': 'Buchaktionen',
  'bookActions.closeAriaLabel': 'Buchaktionen schließen',
  'bookActions.removedWarning':
    'Vom Server entfernt. Das Entfernen dieses Downloads löscht deine lokale Kopie, und das Buch kann nicht erneut von Kavita heruntergeladen werden.',
  'bookActions.removedNotesWarning':
    'Vom Server entfernt. Lokale Lesezeichen, Notizen und der Leseverlauf bleiben auf diesem Gerät gespeichert, und das Buch kann nicht erneut von Kavita heruntergeladen werden.',
  'bookActions.outdatedWarning':
    'Kavita hat ein aktualisiertes EPUB für dieses Buch. Deine aktuelle Offline-Kopie bleibt lesbar, bis du aktualisierst.',
  'bookActions.conflictSummaryTitle': 'Lesekonflikt hat die Synchronisierung pausiert',
  'bookActions.openBook': 'Buch öffnen',
  'bookActions.downloadAndOpen': 'Herunterladen und öffnen',
  'bookActions.updateDownload': 'Download aktualisieren',
  'bookActions.downloadForOffline': 'Für Offline-Lesen herunterladen',
  'bookActions.addToWantToRead': 'Zu Möchte ich lesen hinzufügen',
  'bookActions.removeFromWantToRead': 'Aus Möchte ich lesen entfernen',
  'bookActions.addSeriesToWantToRead': 'Reihe zu Möchte ich lesen hinzufügen',
  'bookActions.removeSeriesFromWantToRead': 'Reihe aus Möchte ich lesen entfernen',
  'bookActions.addingToWantToRead': 'Wird zu Möchte ich lesen hinzugefügt…',
  'bookActions.removingFromWantToRead': 'Wird aus Möchte ich lesen entfernt…',
  'bookActions.wantToReadOffline':
    'Du bist offline. Verbinde dich, um Möchte ich lesen zu aktualisieren.',
  'bookActions.wantToReadFailed':
    'Möchte ich lesen konnte nicht aktualisiert werden. Erneut versuchen.',
  'bookActions.savedOnThisDevice':
    'Der Fortschritt für Kapitel mit mehreren EPUB-Dateien wird auf diesem Gerät gespeichert.',
  'bookActions.syncFurthestRead': 'Weitesten Lesestand synchronisieren',
  'bookActions.filterBySeries': 'Nach Reihe filtern: {series}',
  'bookActions.filterByAuthor': 'Nach Autor filtern: {author}',
  'bookActions.genresLabel': 'Genres',
  'bookActions.tagsLabel': 'Schlagwörter',
  'bookActions.filterByGenre': 'Nach Genre filtern: {genre}',
  'bookActions.filterByTag': 'Nach Schlagwort filtern: {tag}',
  'bookActions.markAsRead': 'Als gelesen markieren',
  'bookActions.removeDownload': 'Download entfernen',
  'bookActions.showMoreSynopsis': 'Vollständige Beschreibung anzeigen',
  'bookActions.showLessSynopsis': 'Beschreibung einklappen',
  'bookActions.yourRating': 'Deine Bewertung',
  'bookActions.ratingOutOfFive': '{rating} / 5',
  'bookActions.readingListLabel': 'In Leseliste: {title}',
  'bookActions.readingListPosition': '{position} von {total}',
  'bookActions.readingListCurrentBook': '(dieses Buch, {position} von {total})',
  'bookActions.readingListOpenBook': '{title}, {position} von {total}',
  'bookActions.readingListOpenCompletedBook': '{title}, {position} von {total}, abgeschlossen',
  'bookActions.showReadingList': 'Diese Liste in der Bibliothek anzeigen',

  // Library destructive action confirmations
  'library.confirm.markDoneTitle': '„{title}“ als gelesen markieren?',
  'library.confirm.markDoneReplaceProgressHideOn':
    'Dadurch wird deine gespeicherte Leseposition ({percent}% abgeschlossen) durch 100% ersetzt und mit Kavita synchronisiert. Dein aktueller Lesestatus-Filter blendet abgeschlossene Bücher aus, daher wird dieses Buch in der aktuellen Bibliotheksansicht ausgeblendet.',
  'library.confirm.markDoneReplaceProgressHideOff':
    'Dadurch wird deine gespeicherte Leseposition ({percent}% abgeschlossen) durch 100% ersetzt und mit Kavita synchronisiert. Dieses Buch bleibt in deiner Bibliothek sichtbar.',
  'library.confirm.markDoneOverwriteProgressHideOn':
    'Dadurch wird jede gespeicherte Leseposition mit 100% überschrieben und mit Kavita synchronisiert. Dein aktueller Lesestatus-Filter blendet abgeschlossene Bücher aus, daher wird dieses Buch in der aktuellen Bibliotheksansicht ausgeblendet.',
  'library.confirm.markDoneOverwriteProgressHideOff':
    'Dadurch wird jede gespeicherte Leseposition mit 100% überschrieben und mit Kavita synchronisiert. Dieses Buch bleibt in deiner Bibliothek sichtbar.',
  'library.confirm.markDoneLocalReplaceProgressHideOn':
    'Dadurch wird deine gespeicherte Leseposition ({percent}% abgeschlossen) nur auf diesem Gerät durch 100% ersetzt. Der Fortschritt für Kapitel mit mehreren EPUB-Dateien wird nicht mit Kavita synchronisiert. Dein aktueller Lesestatus-Filter blendet abgeschlossene Bücher aus, daher wird dieses Buch in der aktuellen Bibliotheksansicht ausgeblendet.',
  'library.confirm.markDoneLocalReplaceProgressHideOff':
    'Dadurch wird deine gespeicherte Leseposition ({percent}% abgeschlossen) nur auf diesem Gerät durch 100% ersetzt. Der Fortschritt für Kapitel mit mehreren EPUB-Dateien wird nicht mit Kavita synchronisiert. Dieses Buch bleibt in deiner Bibliothek sichtbar.',
  'library.confirm.markDoneLocalOverwriteProgressHideOn':
    'Dadurch wird jede gespeicherte Leseposition nur auf diesem Gerät mit 100% überschrieben. Der Fortschritt für Kapitel mit mehreren EPUB-Dateien wird nicht mit Kavita synchronisiert. Dein aktueller Lesestatus-Filter blendet abgeschlossene Bücher aus, daher wird dieses Buch in der aktuellen Bibliotheksansicht ausgeblendet.',
  'library.confirm.markDoneLocalOverwriteProgressHideOff':
    'Dadurch wird jede gespeicherte Leseposition nur auf diesem Gerät mit 100% überschrieben. Der Fortschritt für Kapitel mit mehreren EPUB-Dateien wird nicht mit Kavita synchronisiert. Dieses Buch bleibt in deiner Bibliothek sichtbar.',
  'library.confirm.removePermanentTitle': '„{title}“ dauerhaft entfernen?',
  'library.confirm.removePermanentBody':
    'Kavita stellt dieses Buch nicht mehr bereit, sodass Turnleaf dieses EPUB nicht erneut herunterladen kann. Das Entfernen der einzigen lokalen Kopie entfernt dieses Buch dauerhaft aus deiner Bibliothek.',
  'library.confirm.removePermanentAction': 'Dauerhaft entfernen',
  'library.confirm.removeFailedRetry':
    '{title} konnte nicht entfernt werden: {detail}. Versuche es erneut.',
  'library.confirm.removeAllTitleOne': '{count} heruntergeladenes Buch entfernen?',
  'library.confirm.removeAllTitleOther': '{count} heruntergeladene Bücher entfernen?',
  'library.confirm.removeAllBodyOne':
    'Dadurch wird {count} lokale EPUB-Datei von diesem Gerät gelöscht. Dein Lesefortschritt bleibt gespeichert und Kavita wird nicht verändert.',
  'library.confirm.removeAllBodyOther':
    'Dadurch werden {count} lokale EPUB-Dateien von diesem Gerät gelöscht. Dein Lesefortschritt bleibt gespeichert und Kavita wird nicht verändert.',
  'library.confirm.removeAllMissingOneOfOne':
    'Dadurch wird {count} lokale EPUB-Datei von diesem Gerät gelöscht. {missing} Buch ist bei Kavita nicht mehr verfügbar und wird dauerhaft aus deiner Bibliothek entfernt.',
  'library.confirm.removeAllMissingOneOfOther':
    'Dadurch werden {count} lokale EPUB-Dateien von diesem Gerät gelöscht. {missing} Buch ist bei Kavita nicht mehr verfügbar und wird dauerhaft aus deiner Bibliothek entfernt.',
  'library.confirm.removeAllMissingOtherOfOther':
    'Dadurch werden {count} lokale EPUB-Dateien von diesem Gerät gelöscht. {missing} Bücher sind bei Kavita nicht mehr verfügbar und werden dauerhaft aus deiner Bibliothek entfernt.',
  'library.confirm.removeAllChanged':
    'Die heruntergeladenen Bücher haben sich geändert, während diese Bestätigung geöffnet war. Prüfe den aktualisierten Hinweis und bestätige erneut.',
  'library.confirm.removeAllAction': 'Downloads entfernen',

  // Sync conflict modal
  'conflict.title': 'Weiterleseposition wählen',
  'conflict.descriptionPrefix':
    'Dieses Gerät und Kavita haben unterschiedliche Lesepositionen für ',
  'conflict.descriptionSuffix': '.',
  'conflict.thisDevice': 'Dieses Gerät',
  'conflict.kavita': 'Kavita',
  'conflict.percentWithChapter': '{percent}% ({chapter})',
  'conflict.percentSectionOf': '{percent}% (Abschnitt {section} von {total})',
  'conflict.percentSection': '{percent}% (Abschnitt {section})',
  'conflict.percentOnly': '{percent}%',
  'conflict.section': 'Abschnitt {section}',
  'conflict.continueLocal': 'Von diesem Gerät fortsetzen',
  'conflict.continueKavita': 'Von Kavita fortsetzen',
  'conflict.keepLocal': 'Position dieses Geräts behalten',
  'conflict.useKavita': 'Position von Kavita verwenden',
  'conflict.savingChoice': 'Auswahl wird gespeichert…',
  'conflict.localChanged':
    'Die lokale Leseposition hat sich geändert. Schließe und öffne das Buch erneut, um neu zu wählen.',
  'conflict.confirmFailed':
    'Turnleaf konnte diese Auswahl nicht bestätigen. Öffne das Buch erneut, um die gespeicherte Position zu prüfen.',

  // Settings modal
  'settings.title': 'Einstellungen',
  'settings.closeAriaLabel': 'Einstellungen schließen',
  'settings.appearanceTitle': 'App-Erscheinungsbild',
  'settings.appearanceDescription':
    'Wähle Farben und Thema für angenehmes Lesen. Änderungen gelten sofort.',
  'settings.themePalette': 'Farbpalette',
  'settings.useThemeAriaLabel': 'Thema {theme} verwenden',
  'settings.themeLoadError': 'Das Thema konnte nicht geladen werden. Erneut versuchen.',
  'settings.languageTitle': 'Sprache',
  'settings.languageDescription':
    'Wähle die Oberflächensprache. Fehlende Übersetzungen fallen auf Englisch zurück.',
  'settings.languageSystemDefault': 'Systemstandard',
  'settings.syncSectionTitle': 'Synchronisierung',
  'settings.syncDescription':
    'Turnleaf speichert immer deine letzte Position auf diesem Gerät. Bei automatischer Synchronisierung des weitesten Lesestands darf eine neuere lokale Position beim Hochladen auch eine ältere Kavita-Position ersetzen.',
  'settings.autoSyncFurthest': 'Weitesten Lesestand automatisch synchronisieren',
  'settings.reopenLastBook': 'Letztes Buch beim Start wieder öffnen',
  'settings.readingControlsTitle': 'Lesesteuerung',
  'settings.readingControlsDescription':
    'Lautstärketasten des Geräts zum Umblättern beim Lesen verwenden.',
  'settings.showRatingBadges': 'Bewertungen auf Covern anzeigen',
  'settings.connectionTitle': 'Verbindung',
  'settings.connectionDescription':
    'Aktualisiere die Serveradresse oder ersetze den Schlüssel für diese Bibliothek.',
  'settings.serverLabel': 'Server',
  'settings.addressLabel': 'Adresse',
  'settings.changeServerAddress': 'Serveradresse ändern',
  'settings.changeAddressHelp':
    'Nur verwenden, wenn die neue Adresse denselben Kavita-Server und dieselben Bibliotheken erreicht. Lass „API-Schlüssel ersetzen“ leer, um deinen aktuellen Schlüssel zu behalten, oder füge eine Kavita-OPDS-URL ein.',
  'settings.saveAddress': 'Adresse speichern',
  'settings.plainHttpWarning':
    'Unverschlüsseltes HTTP ist aktiv. Andere in diesem Netzwerk könnten deinen Leseverkehr und deinen Kavita-Auth-Schlüssel mitlesen. HTTPS wird dringend empfohlen.',
  'settings.replaceApiKey': 'API-Schlüssel ersetzen',
  'settings.replaceApiKeyPlaceholder': 'Neuen Kavita-Schlüssel eingeben',
  'settings.testing': 'Wird getestet…',
  'settings.newKeyHelp':
    'Verwende ein eigenes Nicht-Admin-Konto in Kavita, um das Serverrisiko bei einem Schlüsselverlust zu begrenzen. Der neue Schlüssel wird vor dem Speichern getestet.',
  'settings.error.enterNewKey': 'Gib einen neuen Kavita-Auth-Schlüssel ein.',
  'settings.error.updateApiKeyOffline':
    'Keine Netzwerkverbindung. Verbinde dich mit Kavita, um den API-Schlüssel zu aktualisieren.',
  'settings.error.noBookLibraries':
    'Dieses Konto hat keine Buch- oder Light-Novel-Bibliotheken. Es werden nur EPUB-Bücher unterstützt.',
  'settings.error.credentialSaveFailed':
    'Der neue Schlüssel hat funktioniert, konnte aber nicht im sicheren Speicher abgelegt werden.',
  'settings.error.updateAddressFailed': 'Turnleaf konnte die Serveradresse nicht aktualisieren.',
  'settings.error.updateApiKeyFailed': 'Turnleaf konnte den API-Schlüssel nicht aktualisieren.',
  'settings.warning.staleCredentialCleanup':
    'Die Serveradresse wurde aktualisiert, aber der vorherige Auth-Schlüssel konnte nicht von diesem Gerät entfernt werden. Wiederhole die Bereinigung, um ihn zu entfernen.',
  'settings.warning.staleCredentialPersistFailed':
    'Die Serveradresse wurde aktualisiert, aber der vorherige Auth-Schlüssel konnte weder entfernt noch für eine spätere Bereinigung vorgemerkt werden. Wiederhole die Bereinigung vor dem Schließen von Turnleaf.',
  'settings.warning.staleCredentialRetryFailed':
    'Turnleaf konnte den vorherigen Auth-Schlüssel weiterhin nicht von diesem Gerät entfernen. Versuche die Bereinigung später erneut.',
  'settings.warning.staleCredentialRetryPersistFailed':
    'Turnleaf konnte weiterhin weder den vorherigen Auth-Schlüssel entfernen noch den lokalen Bereinigungsstatus speichern. Wiederhole die Bereinigung vor dem Schließen von Turnleaf.',
  'settings.warning.staleCredentialStatusPersistFailed':
    'Der vorherige Auth-Schlüssel wurde entfernt, aber der lokale Bereinigungsstatus konnte nicht gespeichert werden. Wiederhole die Bereinigung, um diese Warnung auszublenden.',
  'settings.deleteServer': 'Server löschen',
  'settings.storageTitle': 'Speicher und Wartung',
  'settings.storageDescription':
    'Downloads und Lesefortschritt bleiben auf diesem Gerät. Cover zu löschen ist sicher; das Entfernen von Downloads löscht lokale EPUB-Dateien, ändert aber nichts an Kavita.',
  'settings.clearCoverCache': 'Cover-Cache leeren',
  'settings.removeAllDownloads': 'Alle heruntergeladenen Bücher entfernen',
  'settings.downloadedStorage': 'Download-Speicher',
  'settings.coverCacheStorage': 'Cover-Cache',
  'settings.totalStorage': 'Lokaler Gesamtspeicher',
  'settings.megabytes': '{value} MB',
  'settings.kilobytes': '{value} KB',
  'settings.updatesTitle': 'App-Updates',
  'settings.updatesDescription':
    'Installierte Version: {version}. Auf GitHub Releases nach einer neueren signierten Android-APK suchen.',
  'settings.checkForUpdates': 'Nach Updates suchen',
  'settings.checkingForUpdates': 'Suche nach Updates…',
  'settings.noUpdatesFound': 'Keine neuere Version für Turnleaf {version} gefunden.',
  'settings.updatesOffline': 'Verbinde dich mit dem Internet, um nach Updates zu suchen.',
  'settings.openGithubReleases': 'GitHub Releases öffnen',
  'settings.updatesErrorRateLimited':
    'GitHub-Anfragelimit erreicht. Versuche es später erneut oder öffne GitHub Releases.',
  'settings.updatesErrorTimeout':
    'Zeitüberschreitung beim Prüfen von GitHub Releases. Prüfe deine Verbindung oder öffne GitHub Releases.',
  'settings.updatesErrorHttpStatus':
    'GitHub Releases hat HTTP {status} zurückgegeben. Versuche es später erneut oder öffne GitHub Releases.',
  'settings.updatesErrorHttp':
    'GitHub Releases hat eine unerwartete Antwort geliefert. Versuche es später erneut oder öffne GitHub Releases.',
  'settings.updatesErrorNetwork':
    'GitHub Releases konnte nicht erreicht werden. Prüfe deine Internetverbindung oder öffne GitHub Releases.',
  'settings.deleteServerConfirmTitle': 'Diesen Server löschen?',
  'settings.deleteServerConfirmBody':
    'Dadurch werden Serververbindung, heruntergeladene Bücher, zwischengespeicherte Cover, Lesezeichen, Markierungen, Notizen und lokaler Fortschritt von diesem Gerät entfernt.',
  'settings.deleting': 'Wird gelöscht…',
  'settings.deleteNow': 'Jetzt löschen',
  'settings.error.deleteServerPartial':
    'Der Auth-Schlüssel wurde entfernt, aber die lokale Serverkonfiguration konnte nicht gelöscht werden. Versuche Server löschen erneut.',
  'settings.error.deleteServerCredentialFailed':
    'Der gespeicherte Kavita-Auth-Schlüssel konnte nicht aus dem sicheren Speicher entfernt werden. Die Verbindung blieb bestehen; versuche Server löschen erneut.',
  'settings.error.deleteServerDetail':
    'Server konnte nicht sicher entfernt werden: {detail} Die Verbindung blieb bestehen; versuche Server löschen erneut.',
  'settings.error.deleteServerGeneric':
    'Server konnte nicht sicher entfernt werden. Die Verbindung blieb bestehen; versuche Server löschen erneut.',

  // Reader shell, toolbar & navigation
  'reader.openingBook': 'Buch wird geöffnet…',
  'reader.sectionFallback': 'Abschnitt {index}',
  'reader.documentTitlePage': 'Seite {page}',
  'reader.selectedTextAriaLabel': 'Ausgewählter Text',
  'reader.highlight': 'Markieren',
  'reader.addNote': 'Notiz hinzufügen',
  'reader.copyText': 'Text kopieren',
  'reader.define': 'Nachschlagen',
  'reader.liveLocation': '{section}, Seite {page} von {total}, {progress} abgeschlossen.',
  'reader.keyboardHelp':
    'Links, Oben, Bild auf oder Umschalt+Leertaste für die vorherige Seite. Rechts, Unten, Bild ab oder Leertaste für die nächste Seite. Escape schließt ein offenes Panel oder hebt die Textauswahl auf.',
  'reader.keyboardHelpRtl':
    'Rechts, Oben, Bild auf oder Umschalt+Leertaste für die vorherige Seite. Links, Unten, Bild ab oder Leertaste für die nächste Seite. Escape schließt ein offenes Panel oder hebt die Textauswahl auf.',
  'reader.pageNavigationAriaLabel': 'Seitennavigation',
  'reader.previousPage': 'Vorherige Seite',
  'reader.nextPage': 'Nächste Seite',
  'reader.showControls': 'Lesesteuerung anzeigen',
  'reader.hideControls': 'Lesesteuerung ausblenden',
  'reader.excursionControlsAriaLabel': 'Steuerung für Lesesprünge',
  'reader.excursionReturn': 'Zurück',
  'reader.excursionReturnCount': 'Zurück ({count})',
  'reader.excursionReturnAriaLabel': 'Zur vorherigen Leseposition zurückkehren',
  'reader.excursionReturnCountAriaLabel': 'Zurück ({count}) zur vorherigen Leseposition',
  'reader.excursionReturnTo': 'Zurück zu {progress}',
  'reader.excursionReturnToCount': 'Zurück zu {progress} ({count})',
  'reader.excursionReturnToAriaLabel': 'Zur vorherigen Leseposition bei {progress} zurückkehren',
  'reader.excursionReturnToCountAriaLabel':
    'Zurück ({count}) zur vorherigen Leseposition bei {progress}',
  'reader.excursionStay': 'Bleiben',
  'reader.excursionStayAriaLabel': 'Auf dieser Seite bleiben und Leseposition speichern',
  'reader.footnote.ariaLabel': 'Fußnote {label}',
  'reader.footnote.ariaLabelDefault': 'Fußnote',
  'reader.footnote.jumpToNote': 'Zur Fußnote springen',
  'reader.footnote.close': 'Schließen',
  'reader.pageOfProgress': 'Seite {page} von {total} · {progress}',
  'reader.timeLeft.chapter': 'Noch {time} im Kapitel',
  'reader.timeLeft.book': 'Noch {time} im Buch',
  'reader.timeLeft.minutes': '{minutes} Min.',
  'reader.timeLeft.hoursMinutes': '{hours} Std. {minutes} Min.',
  'reader.timeLeft.lessThanMinute': 'Weniger als eine Minute',
  'reader.timeLeft.calculating': 'Restzeit wird berechnet…',
  'reader.timeLeft.cycleAriaLabel':
    '{current}. Tippen, um zwischen Seite, Restzeit im Kapitel und Restzeit im Buch zu wechseln.',
  'reader.scrubBookProgressAriaLabel': 'Buch-Lesefortschritt verschieben',
  'reader.bookProgressAriaLabel': 'Buch-Lesefortschritt',
  'reader.toolbar.backAriaLabel': 'Zurück zur Bibliothek',
  'reader.toolbar.contents': 'Inhalt',
  'reader.toolbar.textAriaLabel': 'Text, Leseansicht',
  'reader.toolbar.textTitle': 'Leseansicht',
  'reader.toolbar.text': 'Text',
  'reader.toolbar.marksActiveAriaLabel': 'Lesezeichen aktiv, Lesezeichen und Verlauf',
  'reader.toolbar.marksAriaLabel': 'Lesezeichen und Verlauf',
  'reader.toolbar.marksTitle': 'Lesezeichen und Verlauf öffnen',
  'reader.toolbar.marks': 'Zeichen',
  'reader.toolbar.notesAriaLabel': 'Notizen: Markierungen und Kommentare',
  'reader.toolbar.notesTitle': 'Markierungen und Notizen öffnen',
  'reader.toolbar.notes': 'Notizen',
  'reader.toolbar.searchTitle': 'In diesem Buch suchen',
  'reader.toolbar.search': 'Suche',
  'reader.toolbar.syncTitle': 'Neueste Leseposition synchronisieren',
  'reader.toolbar.syncLocalOnlyTitle':
    'Der Fortschritt für Kapitel mit mehreren EPUB-Dateien wird auf diesem Gerät gespeichert',
  'reader.toolbar.sync': 'Sync',
  'reader.showReadingDetails': 'Lesedetails anzeigen',
  'reader.hideReadingDetails': 'Lesedetails ausblenden',
  'reader.showReadingDetailsAriaLabel': 'Lesedetails anzeigen, {progress} abgeschlossen',
  'reader.hideReadingDetailsAriaLabel': 'Lesedetails ausblenden, {progress} abgeschlossen',

  // Reader appearance panel
  'reader.appearance.title': 'Leseansicht',
  'reader.appearance.closeAriaLabel': 'Leseansicht schließen',
  'reader.appearance.colorModeAriaLabel': 'Lesefarbmodus',
  'reader.appearance.modeSepia': 'Sepia',
  'reader.appearance.screenDimming': 'Bildschirmabdunklung',
  'reader.appearance.percent': '{value} %',
  'reader.appearance.resetDimming': 'Zurücksetzen',
  'reader.appearance.resetDimmingAriaLabel': 'Zurücksetzen der Bildschirmabdunklung',
  'reader.appearance.screenDimmingHint': 'Dunkelt die Seitenüberlagerung auf allen Geräten ab',
  'reader.appearance.font': 'Schriftart',
  'reader.appearance.fontBook': 'Buch-Serifen',
  'reader.appearance.fontSans': 'Moderne Sans',
  'reader.appearance.fontAccessible': 'Barrierefrei',
  'reader.appearance.fontDyslexic': 'OpenDyslexic',
  'reader.appearance.fontPublisher': 'Verlagsstandard',
  'reader.appearance.textSize': 'Textgröße',
  'reader.appearance.pixels': '{value} Pixel',
  'reader.appearance.lineHeight': 'Zeilenhöhe',
  'reader.appearance.pageMargins': 'Seitenränder',
  'reader.appearance.bottomMargin': 'Unterer Rand',
  'reader.appearance.paragraphSpacing': 'Absatzabstand',
  'reader.appearance.letterSpacing': 'Zeichenabstand',
  'reader.appearance.wordSpacing': 'Wortabstand',
  'reader.appearance.textIndent': 'Absatzeinzug',
  'reader.appearance.em': '{value} em',
  'reader.appearance.alignment': 'Ausrichtung',
  'reader.appearance.alignmentNatural': 'Natürlich',
  'reader.appearance.alignmentJustified': 'Blocksatz',
  'reader.appearance.readingMode': 'Lesemodus',
  'reader.appearance.readingModePaginated': 'Seiten',
  'reader.appearance.readingModeScrolled': 'Endlos-Scrollen',
  'reader.appearance.columns': 'Spalten',
  'reader.appearance.columnsAuto': 'Automatisch',
  'reader.appearance.columnsSingle': 'Eine Spalte',
  'reader.appearance.columnsTwo': 'Zwei Spalten',
  'reader.appearance.tapZones': 'Tippzonen',
  'reader.appearance.tapZonesRightHanded': 'Rechtshändig',
  'reader.appearance.tapZonesLeftHanded': 'Linkshändig',
  'reader.appearance.tapZonesTopBottom': 'Oben und unten',
  'reader.appearance.tapZonesLeftRight': 'Links und rechts',
  'reader.appearance.tapZonesDisabled': 'Nur Wischen',
  'reader.tapZones.menu': 'Menü',
  'reader.tapZones.swipeHint': 'Zum Umblättern wischen',
  'reader.tapZones.nextRight':
    'Vorschau der Tippzonen: links für Zurück, oben mittig für Menü, rechts und unten mittig für Weiter',
  'reader.tapZones.nextLeft':
    'Vorschau der Tippzonen: links und unten mittig für Weiter, oben mittig für Menü, rechts für Zurück',
  'reader.tapZones.topBottom':
    'Vorschau der Tippzonen: oben für Zurück, Mitte für Menü, unten für Weiter',
  'reader.tapZones.leftRight':
    'Vorschau der Tippzonen: links für Zurück, Mitte für Menü, rechts für Weiter',
  'reader.tapZones.leftRightMirrored':
    'Vorschau der Tippzonen: links für Weiter, Mitte für Menü, rechts für Zurück',
  'reader.tapZones.disabled':
    'Vorschau der Tippzonen: überall tippen für Menü, zum Umblättern wischen',
  'reader.appearance.publisherStyles': 'Verlagsformatierung beachten',
  'reader.appearance.hyphenation': 'Silbentrennung',
  'reader.appearance.progressBar': 'Fortschrittsbalken',
  'reader.appearance.pageAnimation': 'Seitenwechsel animieren',
  'reader.appearance.readingShortcuts': 'Lese-Kurzbefehle anzeigen',
  'reader.appearance.showClock': 'Uhrzeit in den Lesedetails anzeigen',
  'reader.appearance.footerStyle': 'Stil der Lesedetails',
  'reader.appearance.footerStyleBar': 'Leiste',
  'reader.appearance.footerStyleSubtle': 'Dezenter Text',
  'reader.appearance.footerVisibility': 'Lesedetails anzeigen',
  'reader.appearance.footerVisibilityTapped': 'Beim Tippen',
  'reader.appearance.footerVisibilityAlways': 'Immer',
  'reader.appearance.searchClose': 'Beim Schließen der Suche',
  'reader.appearance.searchCloseAsk': '„Zurück“ / „Bleiben“ anzeigen',
  'reader.appearance.searchCloseReturn': 'Zur vorherigen Stelle zurück',
  'reader.appearance.searchCloseStay': 'Beim Treffer bleiben',
  'reader.footer.chapterAriaLabel': '{chapter}. Tippen, um die Uhrzeit anzuzeigen.',
  'reader.footer.clockAriaLabel': 'Uhrzeit {time}. Tippen, um das Kapitel anzuzeigen.',
  'reader.appearance.keepAwake': 'Bildschirm beim Lesen aktiv lassen',
  'reader.appearance.orientation': 'Bildschirmausrichtung beim Lesen',
  'reader.appearance.orientationAuto': 'Automatisch',
  'reader.appearance.orientationPortrait': 'Hochformat',
  'reader.appearance.orientationLandscape': 'Querformat',
  'reader.appearance.volumeButtons': 'Mit Lautstärketasten blättern',
  'reader.appearance.invertHardwareButtons': 'Hardware-Blättertasten umkehren',
  'dictionary.title': 'Wörterbuch',
  'dictionary.loading': 'Wird nachgeschlagen…',
  'dictionary.consentBody':
    'Die Online-Suche sendet das ausgewählte Wort an {host}. Erlaube Online-Suchen oder lade in den Texteinstellungen ein Wörterbuch für die Offline-Suche herunter.',
  'dictionary.allowOnline': 'Online-Suche erlauben',
  'dictionary.notFound': 'Keine Definition gefunden.',
  'dictionary.notFoundOffline':
    'Im heruntergeladenen Wörterbuch wurde keine Definition gefunden. Aktiviere die Online-Suche in den Texteinstellungen, um auch online zu suchen.',
  'dictionary.errorOffline':
    'Stelle eine Internetverbindung her oder lade in den Texteinstellungen ein Wörterbuch herunter.',
  'dictionary.errorFailed': 'Das Wörterbuch ist nicht erreichbar. Versuche es später erneut.',
  'dictionary.sourceOnline': 'Online: {attribution} ({license})',
  'dictionary.sourceOffline': 'Offline: {attribution} ({license})',
  'dictionary.settings.title': 'Wörterbuch',
  'dictionary.settings.onlineLookup': 'Wörter online nachschlagen',
  'dictionary.settings.onlineNote':
    'Aus, bis du es erlaubst. Nur das nachgeschlagene Wort wird an {host} gesendet, einen Drittanbieterdienst.',
  'dictionary.settings.attribution': 'Daten: {attribution}. Lizenz: {license}.',
  'dictionary.settings.offlineHeading': 'Offline-Wörterbuch',
  'dictionary.settings.notInstalled':
    'Kein Wörterbuch heruntergeladen. Nachschlagen nutzt das Online-Wörterbuch.',
  'dictionary.settings.installed':
    '{name}, {count} Einträge. Wird statt der Online-Suche verwendet.',
  'dictionary.settings.manifestUrl': 'Download-Adresse des Wörterbuchs (Manifest-URL)',
  'dictionary.settings.download': 'Wörterbuch herunterladen',
  'dictionary.settings.importFile': 'Wörterbuchdatei importieren',
  'dictionary.settings.remove': 'Wörterbuch entfernen',
  'dictionary.settings.downloading': 'Wird heruntergeladen… {size}',
  'dictionary.settings.importing': 'Wird importiert… {count} Einträge',
  'dictionary.settings.installedMessage': 'Wörterbuch bereit: {count} Einträge.',
  'dictionary.settings.removedMessage': 'Wörterbuch entfernt.',
  'dictionary.settings.unavailable': 'Offline-Wörterbücher sind auf diesem Gerät nicht verfügbar.',
  'dictionary.settings.errorManifest':
    'Diese Adresse verweist nicht auf ein Turnleaf-Wörterbuchmanifest.',
  'dictionary.settings.errorFile': 'Diese Datei ist kein Turnleaf-Wörterbuch.',
  'dictionary.settings.errorChecksum': 'Der Download ist beschädigt. Versuche es erneut.',
  'dictionary.settings.errorTooLarge': 'Dieses Wörterbuch ist zu groß.',
  'dictionary.settings.errorNetwork':
    'Das Wörterbuch konnte nicht heruntergeladen werden. Prüfe Adresse und Verbindung.',
  'dictionary.settings.errorUnsupported':
    'Dieses Gerät kann komprimierte Wörterbücher nicht entpacken. Importiere stattdessen eine unkomprimierte .jsonl-Datei.',

  // Reader contents (TOC) panel
  'reader.toc.title': 'Inhalt',
  'reader.toc.closeAriaLabel': 'Inhaltsverzeichnis schließen',
  'reader.toc.empty': 'Dieses EPUB enthält kein Inhaltsverzeichnis.',

  // Reader jump panel
  'reader.jump.title': 'Zu Seite oder Prozent springen',
  'reader.jump.closeAriaLabel': 'Zu Seite oder Prozent springen schließen',
  'reader.jump.openWithLocationAriaLabel':
    'Zu Seite oder Prozent springen, Seite {page} von {total}, {percent}% abgeschlossen',
  'reader.jump.locationSummary': '{section} · Seite {page} von {total} · {percent}%',
  'reader.jump.bookProgressLabel': 'Buchfortschritt:',
  'reader.jump.bookProgressAriaLabel': 'Buchfortschritt in Prozent',
  'reader.jump.chapterPageLabel': 'Kapitelseite (1–{max})',
  'reader.jump.goToPage': 'Zu Seite',
  'reader.jump.bookPercentLabel': 'Buchprozent (0–100%)',
  'reader.jump.goToPercent': 'Zu %',
  'reader.jump.error.positionUnavailable': 'Diese Buchposition konnte nicht geöffnet werden.',
  'reader.jump.error.pageRange': 'Gib eine Seite zwischen 1 und {max} ein.',
  'reader.jump.error.pageUnavailable': 'Diese Seite konnte nicht geöffnet werden.',
  'reader.jump.error.percentRange': 'Gib einen Prozentwert zwischen 0 und 100 ein.',

  // Reader search panel
  'reader.search.title': 'In diesem Buch suchen',
  'reader.search.closeAriaLabel': 'Buchsuche schließen',
  'reader.search.placeholder': 'Wort oder Phrase finden',
  'reader.search.searching': 'Suche läuft…',
  'reader.search.submit': 'Suchen',
  'reader.search.noMatches': 'Keine Treffer gefunden.',
  'reader.search.matchesOne': '{count} Treffer angezeigt.',
  'reader.search.matchesOther': '{count} Treffer angezeigt.',
  'reader.search.resultsAriaLabel': 'Suchergebnisse',
  'reader.search.stillOpening': 'Der Reader wird noch geöffnet.',
  'reader.search.failed': 'Die Suche konnte nicht abgeschlossen werden.',
  'reader.search.resultUnavailable':
    'Dieses Suchergebnis ist im aktuellen EPUB nicht mehr verfügbar.',
  'reader.search.continueResults': 'Weitere Ergebnisse',
  'reader.search.scanningProgress': 'Kapitel {current} von {total} wird durchsucht…',
  'reader.search.scanningProgressWithMatches':
    'Kapitel {current} von {total} wird durchsucht ({count} gefunden)…',
  'reader.search.limitWarning':
    'Es werden bis zu {max} Treffer pro Durchgang angezeigt. Laden Sie weitere oder verfeinern Sie die Suche.',
  'reader.search.matchBarAriaLabel': 'Navigation durch Suchtreffer',
  'reader.search.previousMatch': 'Zurück',
  'reader.search.previousMatchAriaLabel': 'Vorheriger Suchtreffer',
  'reader.search.nextMatch': 'Weiter',
  'reader.search.nextMatchAriaLabel': 'Nächster Suchtreffer',
  'reader.search.closeMatchBar': 'Schließen',
  'reader.search.backToResults': 'Ergebnisse',
  'reader.search.backToResultsAriaLabel': 'Zurück zu den Suchergebnissen',
  'reader.search.noMoreResults': 'Keine weiteren Ergebnisse in dieser Richtung.',
  'reader.search.closeMatchBarAriaLabel': 'Suchtrefferleiste schließen',
  'reader.search.matchPositionInSection': '{section} · {index} von {total}',
  'reader.search.returnLocationUnavailable':
    'Die Seite vor dieser Suche ist im aktuellen EPUB nicht mehr verfügbar.',

  // Reader bookmarks & history panel
  'reader.bookmarks.title': 'Lesezeichen und Verlauf',
  'reader.bookmarks.closeAriaLabel': 'Lesezeichen und Verlauf schließen',
  'reader.bookmarks.description':
    'Auf diesem Gerät mit EPUB-Positionen gespeichert. Sie werden nicht an Kavita gesendet.',
  'reader.bookmarks.addCurrent': 'Diese Seite als Lesezeichen speichern',
  'reader.bookmarks.removeCurrent': 'Lesezeichen von dieser Seite entfernen',
  'reader.bookmarks.listTitle': 'Lesezeichen',
  'reader.bookmarks.empty': 'Noch keine Lesezeichen.',
  'reader.bookmarks.nameAriaLabel': 'Lesezeichenname',
  'reader.bookmarks.renameAriaLabel': '{label} umbenennen',
  'reader.bookmarks.deleteAriaLabel': '{label} löschen',
  'reader.bookmarks.deleteConfirmTitle': 'Lesezeichen löschen?',
  'reader.bookmarks.deleteConfirmBody':
    'Lesezeichen „{label}“ von diesem Gerät löschen? Dies kann nicht rückgängig gemacht werden.',
  'reader.bookmarks.deleteConfirmAction': 'Lesezeichen löschen',
  'reader.externalLink.title': 'Link im Browser öffnen?',
  'reader.externalLink.body':
    'Dieser Link verlässt das Buch und öffnet {host} in Ihrem Webbrowser.',
  'reader.externalLink.confirm': 'Link öffnen',
  'reader.bookmarks.deleted': 'Lesezeichen „{label}“ gelöscht.',
  'reader.bookmarks.limitReached':
    'Du kannst bis zu {max} Lesezeichen pro Buch speichern. Lösche eines, um ein weiteres hinzuzufügen.',
  'reader.bookmarks.recentTitle': 'Letzte Positionen',
  'reader.bookmarks.recentEmpty': 'Kürzlich gelesene Seiten erscheinen hier.',
  'reader.bookmarks.currentPage': 'aktuelle Seite',
  'reader.bookmarks.markdownHeading': 'Lesezeichen zu {title}',
  'reader.bookmarks.searchLabel': 'Lesezeichen durchsuchen',
  'reader.bookmarks.searchPlaceholder': 'Lesezeichen, Auszüge oder Kapitel durchsuchen',
  'reader.bookmarks.noMatches': 'Keine Lesezeichen entsprechen deinen Filtern.',

  // Reader highlights & notes panel
  'reader.annotations.title': 'Markierungen und Notizen',
  'reader.annotations.closeAriaLabel': 'Markierungen und Notizen schließen',
  'reader.annotations.description':
    'Auf diesem Gerät gespeichert. Wähle eine Passage auf dieser Seite oder markiere Text im Buch, um eine Markierung und optionale Notiz hinzuzufügen.',
  'reader.annotations.noteOptional': 'Notiz (optional)',
  'reader.annotations.note': 'Notiz',
  'reader.annotations.saveHighlight': 'Markierung speichern',
  'reader.annotations.passageOnPage': 'Passage auf dieser Seite',
  'reader.annotations.passageOption': 'Passage {index}: {preview}',
  'reader.annotations.savedTitle': 'Gespeicherte Markierungen',
  'reader.annotations.searchLabel': 'Markierungen und Notizen durchsuchen',
  'reader.annotations.searchPlaceholder': 'Passagen, Notizen oder Kapitel suchen',
  'reader.annotations.sortLabel': 'Sortierung',
  'reader.annotations.sortReadingOrder': 'Lesereihenfolge',
  'reader.annotations.sortNewest': 'Neueste zuerst',
  'reader.annotations.chapterFilterLabel': 'Kapitel',
  'reader.annotations.allChapters': 'Alle Kapitel',
  'reader.annotations.noteFilterLabel': 'Filter',
  'reader.annotations.filterAll': 'Alle Markierungen',
  'reader.annotations.filterWithNotes': 'Mit Notizen',
  'reader.annotations.filterWithoutNotes': 'Nur Markierungen',
  'reader.annotations.filteredCount': '{visible} von {total} angezeigt',
  'reader.annotations.noMatches': 'Keine Markierungen entsprechen deinen Filtern.',
  'reader.annotations.clearFilters': 'Filter zurücksetzen',
  'reader.annotations.exportMarkdown': 'Markdown exportieren',
  'reader.annotations.exportFilteredMarkdown': 'Gefiltertes Markdown exportieren ({count})',
  'reader.annotations.copyMarkdown': 'Markdown kopieren',
  'reader.annotations.copyFilteredMarkdown': 'Gefiltertes Markdown kopieren ({count})',
  'reader.annotations.includeBookmarks': 'Lesezeichen einschließen ({count})',
  'reader.annotations.exportedMarkdown': 'Exportiertes Markdown',
  'reader.annotations.empty': 'Noch keine Markierungen.',
  'reader.annotations.editNote': 'Notiz bearbeiten',
  'reader.annotations.editNoteAriaLabel': 'Notiz für {excerpt} bearbeiten',
  'reader.annotations.deleteHighlightAriaLabel': 'Markierung {excerpt} löschen',
  'reader.annotations.deleteHighlightTitle': 'Markierung löschen?',
  'reader.annotations.deleteHighlightAndNoteTitle': 'Markierung und Notiz löschen?',
  'reader.annotations.deleteHighlightBody':
    'Dadurch wird deine gespeicherte Markierung dauerhaft von diesem Gerät gelöscht.',
  'reader.annotations.deleteHighlightAndNoteBody':
    'Dadurch werden deine gespeicherte Markierung und Notiz dauerhaft von diesem Gerät gelöscht.',
  'reader.annotations.deleteHighlightConfirm': 'Markierung löschen',
  'reader.annotations.previewExcerpt': '„{excerpt}“',
  'reader.annotations.previewNote': 'Notiz: {note}',
  'reader.annotations.highlightDeleted': 'Markierung gelöscht.',
  'reader.annotations.highlightAndNoteDeleted': 'Markierung und Notiz gelöscht.',
  'reader.annotations.highlightSaved': 'Markierung gespeichert.',
  'reader.annotations.highlightSavedTruncated':
    'Markierung gespeichert (auf {max} Zeichen gekürzt).',
  'reader.annotations.highlightAndNoteSaved': 'Markierung und Notiz gespeichert.',
  'reader.annotations.highlightAndNoteSavedTruncated':
    'Markierung und Notiz gespeichert (auf {max} Zeichen gekürzt).',
  'reader.annotations.limitReached':
    'Du kannst bis zu {max} Markierungen pro Buch speichern. Lösche eine, um eine weitere hinzuzufügen.',
  'reader.annotations.selectionCopied': 'Ausgewählter Text kopiert.',
  'reader.annotations.selectionCopyFailed': 'Turnleaf konnte die Auswahl nicht kopieren.',
  'reader.annotations.markdownCopied': 'Markdown kopiert.',
  'reader.annotations.savedMarkdown': 'Markdown als {filename} gespeichert.',
  'reader.annotations.savedToDocuments': 'In Dokumente als {filename} gespeichert.',
  'reader.annotations.copyFallback': 'Kopiere das Markdown aus dem Feld unten.',
  'reader.annotations.markdownHeading': 'Notizen zu {title}',
  'reader.annotations.markdownAuthor': 'Autor: {author}',
  'reader.annotations.markdownSeries': 'Reihe: {series}',

  // Reader sync & errors
  'reader.sync.confirmTitle': 'Zur neuesten Kavita-Position wechseln?',
  'reader.sync.confirmDescription':
    'Kavita hat eine andere Leseposition gespeichert. Reader dorthin bewegen?',
  'reader.sync.stayHere': 'Hier bleiben',
  'reader.sync.goToLatest': 'Zur neuesten Position',
  'reader.sync.synced': 'Lesefortschritt synchronisiert.',
  'reader.sync.failed': 'Lesefortschritt konnte nicht synchronisiert werden.',
  'reader.sync.latestOpenFailed': 'Die neueste Kavita-Leseposition konnte nicht geöffnet werden.',
  'reader.error.unableToOpen': 'Buch kann nicht geöffnet werden',
  'reader.error.readerProblem': 'Reader-Problem',
  'reader.error.epubOpenFailed':
    'Dieses EPUB konnte nicht geöffnet werden. Der Download ist möglicherweise unvollständig oder beschädigt.',
  'reader.error.epubOpenTimedOut': 'Zeitüberschreitung beim Öffnen dieses EPUBs.',
  'reader.error.epubStartupDisplayFailed':
    'Dieses EPUB konnte die Anzeige der Startseite nicht abschließen.',
  'reader.error.epubXmlParseFailed':
    'Dieses Kapitel konnte nicht angezeigt werden, da sein XHTML-Markup ungültig ist.',
  'reader.error.epubSecurityVerificationFailed':
    'Dieses Kapitel konnte nicht angezeigt werden, da die Sicherheitsprüfung fehlgeschlagen ist.',
  'reader.error.epubRetryFailed':
    'Das EPUB konnte auch nach erneutem Herunterladen nicht geöffnet werden.',
  'reader.error.retryingDownload': 'Download wird wiederholt…',
  'reader.error.retryDownload': 'Download wiederholen',
  'reader.error.savedLocationUnavailable':
    'Diese gespeicherte Position ist im aktuellen EPUB nicht mehr verfügbar.',
  'reader.error.previousLocationUnavailable':
    'Die vorherige Leseposition ist im aktuellen EPUB nicht mehr verfügbar.',
  'reader.error.pageDisplayFailed':
    'Diese Seite konnte nicht angezeigt werden. Versuche das Buch erneut zu öffnen.',

  // Reader illustration viewer
  'reader.imageViewer.title': 'Abbildungsansicht',
  'reader.imageViewer.closeAriaLabel': 'Abbildungsansicht schließen',
  'reader.imageViewer.zoomOut': 'Verkleinern',
  'reader.imageViewer.zoomIn': 'Vergrößern',
  'reader.imageViewer.fit': 'Einpassen',
  'reader.imageViewer.fitAriaLabel': 'Abbildung an Bildschirm anpassen',
  'reader.imageViewer.actualSize': '100%',
  'reader.imageViewer.actualSizeAriaLabel': 'Abbildung in 100 % Originalgröße anzeigen',
  'reader.imageViewer.paper': 'Papier',
  'reader.imageViewer.paperAriaLabel': 'Papier-Hintergrund für transparente Abbildungen',
  'reader.imageViewer.zoomLevel': '{percent}%',
  'reader.imageViewer.panLeft': 'Nach links verschieben',
  'reader.imageViewer.panUp': 'Nach oben verschieben',
  'reader.imageViewer.panDown': 'Nach unten verschieben',
  'reader.imageViewer.panRight': 'Nach rechts verschieben',
  'reader.imageViewer.canvasAriaLabel': 'Interaktive Abbildungsfläche',
  'reader.imageViewer.captionAriaLabel': 'Abbildungsbeschreibung',
  'reader.imageViewer.keyboardHelp':
    'Verwende Plus und Minus, wenn die Abbildungsfläche fokussiert ist, oder die Schaltflächen zum Zoomen, Pfeiltasten, die Verschiebeschaltflächen oder Ziehen zum Verschieben und Escape zum Schließen.',
  'reader.imageViewer.illustrationAlt': 'Buchabbildung',

  // Book accessibility labels
  'bookLabels.byAuthor': 'von {author}',
  'bookLabels.removedFromServer': 'vom Server entfernt',
  'bookLabels.updateAvailable': 'Update verfügbar',
  'bookLabels.cancelDownloadFor': 'Download für {title} abbrechen',
  'bookLabels.downloadProgressFor': 'Download-Fortschritt für {title}',
  'bookLabels.downloadInProgress': 'Download läuft',
  'bookLabels.percentDownloaded': '{percent}% heruntergeladen',
  'bookLabels.openBook': '{title} öffnen',
  'bookLabels.downloadedForOffline': 'für Offline-Lesen heruntergeladen',
  'bookLabels.percentComplete': '{percent}% abgeschlossen',
  'bookLabels.bookActionsFor': 'Buchaktionen für {title}',

  // Server continuity confirmation dialogs
  'continuity.differentAccount.title': 'Lokale Bibliothek für dieses Konto zurücksetzen?',
  'continuity.differentAccount.body':
    'Diese Zugangsdaten gehören zu einem anderen Kavita-Konto. Durch das Zurücksetzen werden gespeicherte Bücher, Downloads, Lesezeichen, Markierungen, Notizen und nicht synchronisierter Lesefortschritt auf diesem Gerät gelöscht.',
  'continuity.incompatibleLibraries.title': 'Lokale Bibliothek für diesen Server zurücksetzen?',
  'continuity.incompatibleLibraries.body':
    'Die Buchbibliotheken dieses Servers stimmen nicht mit deiner gespeicherten Bibliothek überein. Durch das Zurücksetzen werden gespeicherte Bücher, Downloads, Lesezeichen, Markierungen, Notizen und nicht synchronisierter Lesefortschritt auf diesem Gerät gelöscht.',
  'continuity.unverified.title': 'Gespeicherte Bibliothek behalten oder lokale Daten zurücksetzen?',
  'continuity.unverified.body':
    'Turnleaf konnte nicht automatisch prüfen, ob diese Verbindung dasselbe Kavita-Konto verwendet. Behalte deine gespeicherte Bibliothek, wenn es dasselbe Konto ist, oder setze die lokalen Daten zurück, wenn du das Konto wechselst.',
  'continuity.crossOriginVerified.body':
    'Kavita-Konto {username} beim Wechsel des Server-Ursprungs von {previousOrigin} zu {nextOrigin} bestätigt. Behalte deine gespeicherte Bibliothek, wenn beide Adressen auf denselben Kavita-Server verweisen, oder setze die lokalen Daten zurück, wenn es ein separater Server ist.',
  'continuity.confirmReset.title': 'Zurücksetzen lokaler Daten bestätigen?',
  'continuity.confirmReset.body':
    'Durch das Zurücksetzen werden lokale Bücher, Downloads, Lesezeichen, Markierungen, Notizen und nicht synchronisierter Lesefortschritt dauerhaft von diesem Gerät gelöscht, bevor die neue Bibliothek geladen wird. Dies kann nicht rückgängig gemacht werden.',
  'continuity.gateDismissed.banner':
    'Online-Bücher, das Laden von Covern und die Fortschrittssynchronisierung bleiben pausiert, bis du diese Serververbindung überprüfst. Heruntergeladene Bücher bleiben verfügbar.',
  'continuity.gateDismissed.reviewAction': 'Verbindung überprüfen',
  'continuity.keepAction': 'Gespeicherte Bibliothek behalten',
  'continuity.keepingAction': 'Bibliothek wird behalten…',
  'continuity.resetAction': 'Lokale Daten zurücksetzen',
  'continuity.resettingAction': 'Wird zurückgesetzt…',
  'continuity.detail.server': 'Zielserver',
  'continuity.detail.account': 'Kavita-Konto',
  'continuity.detail.accountUnverified': 'Nicht verifiziert',
  'continuity.detail.libraries': 'Bibliotheken',
  'continuity.detail.localData': 'Auf diesem Gerät',
  'continuity.detail.booksOne': '{count} gespeichertes Buch',
  'continuity.detail.booksOther': '{count} gespeicherte Bücher',
  'continuity.detail.downloadsOne': '{count} heruntergeladene Datei',
  'continuity.detail.downloadsOther': '{count} heruntergeladene Dateien',
  'continuity.detail.pendingSyncOne': '{count} ausstehende Synchronisierung',
  'continuity.detail.pendingSyncOther': '{count} ausstehende Synchronisierungen',
  'notesBackup.scopeHeading': 'In Backup & Wiederherstellung einschließen',
  'notesBackup.scopeNotesLabel': 'Lesenotizen & Fortschritt',
  'notesBackup.scopeNotesHint': 'Lesezeichen, Markierungen, Notizen und Positionen',
  'notesBackup.scopePreferencesLabel': 'Reader- & App-Einstellungen',
  'notesBackup.scopePreferencesHint':
    'Typografie & Hardware-Einstellungen, Design, Sprache, Bibliotheksansicht',
  'notesBackup.restoredPreferencesOnly': 'Reader- und App-Einstellungen wiederhergestellt.',
  'notesBackup.restoredBooksAndPreferencesOne':
    '{count} Buch, Reader- und App-Einstellungen wiederhergestellt.',
  'notesBackup.restoredBooksAndPreferencesOther':
    '{count} Bücher, Reader- und App-Einstellungen wiederhergestellt.',
  'notesBackup.restoredBooksAndPreferencesWithSkippedOne':
    '{count} Buch, Reader- und App-Einstellungen wiederhergestellt ({skipped} nicht synchronisiert übersprungen).',
  'notesBackup.restoredBooksAndPreferencesWithSkippedOther':
    '{count} Bücher, Reader- und App-Einstellungen wiederhergestellt ({skipped} nicht synchronisiert übersprungen).',
  'notesBackup.summaryPreferencesIncluded': 'Reader- und App-Einstellungen wiederhergestellt.',
  'notesBackup.summaryPreferencesOnlyHeading': 'Reader- & App-Einstellungen wiederhergestellt',
};
