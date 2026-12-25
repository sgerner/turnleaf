import type { PartialMessages } from './en';

export const fr: PartialMessages = {
  'settings.notesBackupTitle': 'Sauvegarde des notes et de la progression',
  'settings.notesBackupDescription':
    'Enregistrez les signets, surlignages, notes et positions de lecture locales dans une sauvegarde JSON, ou exportez les notes en Markdown.',
  'notesBackup.exportJsonBackup': 'Exporter la sauvegarde JSON',
  'notesBackup.exportMarkdown': 'Exporter en Markdown',
  'notesBackup.exportBackupFirst': 'Exporter la sauvegarde d’abord',
  'notesBackup.exportingBackup': 'Exportation…',
  'notesBackup.markdownHeading': 'Notes de lecture',
  'notesBackup.copyJsonBackup': 'Copier la sauvegarde JSON',
  'notesBackup.restoreJsonBackup': 'Restaurer la sauvegarde JSON',
  'notesBackup.pasteJsonBackup': 'Coller la sauvegarde JSON',
  'notesBackup.hidePasteRestore': 'Masquer la restauration du JSON collé',
  'notesBackup.pasteJsonLabel': 'Coller le JSON des notes de lecture Turnleaf',
  'notesBackup.pasteJsonHint':
    'Collez un objet JSON de sauvegarde Turnleaf version 2 ou 3 exporté depuis ce serveur Kavita (incluant serverFingerprint et books).',
  'notesBackup.restorePastedJson': 'Restaurer le JSON collé',
  'notesBackup.exportedReadingNotes': 'Notes de lecture exportées',
  'notesBackup.selectAll': 'Tout sélectionner',
  'notesBackup.copied': 'Le JSON des notes de lecture a été copié dans le presse-papiers.',
  'notesBackup.markdownCopied':
    'Le Markdown des notes de lecture a été copié dans le presse-papiers.',
  'notesBackup.downloaded': 'La sauvegarde JSON des notes de lecture a été téléchargée.',
  'notesBackup.downloadedMarkdown': 'Le Markdown des notes de lecture a été téléchargé.',
  'notesBackup.savedJson':
    'La sauvegarde JSON des notes de lecture a été enregistrée sous {filename}.',
  'notesBackup.savedMarkdown': 'Le Markdown des notes de lecture a été enregistré sous {filename}.',
  'notesBackup.copyFallback':
    'Le presse-papiers est indisponible. Sélectionnez et copiez le texte du champ ci-dessous.',
  'notesBackup.emptyLibrary': 'Aucun signet ni surlignage enregistré à exporter pour le moment.',
  'notesBackup.emptyBackup': 'Le fichier de sauvegarde ne contient aucun signet ni surlignage.',
  'notesBackup.restoredOne': 'Signets et notes restaurés pour {count} livre.',
  'notesBackup.restoredOther': 'Signets et notes restaurés pour {count} livres.',
  'notesBackup.restoredWithSkippedOne':
    'Signets et notes restaurés pour {count} livre ({skipped} non synchronisés ignorés).',
  'notesBackup.restoredWithSkippedOther':
    'Signets et notes restaurés pour {count} livres ({skipped} non synchronisés ignorés).',
  'notesBackup.summaryHeadingBooksOnlyOne': '{count} livre restauré',
  'notesBackup.summaryHeadingBooksOnlyOther': '{count} livres restaurés',
  'notesBackup.summaryHeadingWithPositionsOneBookOnePos':
    '{books} livre et {positions} position de lecture restaurés',
  'notesBackup.summaryHeadingWithPositionsOneBookOtherPos':
    '{books} livre et {positions} positions de lecture restaurés',
  'notesBackup.summaryHeadingWithPositionsOtherBookOnePos':
    '{books} livres et {positions} position de lecture restaurés',
  'notesBackup.summaryHeadingWithPositionsOtherBookOtherPos':
    '{books} livres et {positions} positions de lecture restaurés',
  'notesBackup.summarySkippedOne': '{count} entrée ignorée',
  'notesBackup.summarySkippedOther': '{count} entrées ignorées',
  'notesBackup.summaryNoteCountOne': '{count} note',
  'notesBackup.summaryNoteCountOther': '{count} notes',
  'notesBackup.summaryMoreBooks': '+{count} de plus',
  'notesBackup.confirmMismatchTitle': 'Restaurer une sauvegarde d’un autre serveur ou compte ?',
  'notesBackup.confirmMismatchBody':
    'Cette sauvegarde a été exportée depuis un autre compte ou une autre adresse de serveur Kavita. Les livres correspondants de votre bibliothèque actuelle peuvent tout de même être restaurés.',
  'notesBackup.confirmMismatchAction': 'Restaurer les livres correspondants',
  'notesBackup.readFailed': 'Turnleaf n’a pas pu lire les signets et notes enregistrés.',
  'notesBackup.restoreFailed': 'Turnleaf n’a pas pu restaurer la sauvegarde des notes de lecture.',
  'notesBackup.fileReadFailed': 'Impossible de lire le fichier de sauvegarde sélectionné.',
  'notesBackup.exportFailed': "Impossible d'enregistrer le fichier exporté. Réessayez d'exporter.",
  'notesBackup.error.tooLarge':
    'Le fichier de sauvegarde est trop volumineux pour être importé en toute sécurité.',
  'notesBackup.error.invalidJson': 'Le fichier de sauvegarde ne contient pas de JSON valide.',
  'notesBackup.error.notObject':
    'Le fichier ne contient pas d’objet de sauvegarde des notes de lecture Turnleaf.',
  'notesBackup.error.unsupportedFormat':
    'Format non pris en charge. Sélectionnez une sauvegarde JSON des notes de lecture Turnleaf.',
  'notesBackup.error.missingBooks': 'La liste des livres manque dans le fichier de sauvegarde.',
  'notesBackup.error.tooManyBooks': 'Le fichier de sauvegarde contient trop de livres.',
  'notesBackup.error.invalidBookEntry':
    'Le fichier de sauvegarde contient une entrée de livre invalide.',
  'notesBackup.error.invalidBookId':
    'Le fichier de sauvegarde contient un identifiant de livre invalide.',
  'notesBackup.error.bookmarksNotArray':
    'Les signets de « {bookId} » doivent être un tableau JSON.',
  'notesBackup.error.annotationsNotArray':
    'Les annotations de « {bookId} » doivent être un tableau JSON.',
  'notesBackup.error.tooManyBookmarks': 'La sauvegarde contient trop de signets pour « {bookId} ».',
  'notesBackup.error.tooManyAnnotations':
    'La sauvegarde contient trop d’annotations pour « {bookId} ».',
  'notesBackup.error.invalidServerFingerprint':
    'Le fichier de sauvegarde ne contient pas d’identité de serveur valide.',
  'notesBackup.error.serverIdentityUnavailable':
    'Turnleaf n’a pas pu vérifier l’identité du serveur enregistré. Reconnectez-vous et réessayez.',
  'notesBackup.error.serverMismatch':
    'Cette sauvegarde appartient à un autre serveur ou compte Kavita. Aucune note n’a été modifiée.',
  'notesBackup.error.noMatchingBooks':
    'Cette sauvegarde ne contient pas de notes pour le serveur connecté.',
  'notesBackup.error.noSyncedMatchingBooks':
    '{skipped} livres non synchronisés de la sauvegarde ont été ignorés. Synchronisez votre bibliothèque et réessayez.',

  // Common actions
  'common.cancel': 'Annuler',
  'common.close': 'Fermer',
  'common.save': 'Enregistrer',
  'common.delete': 'Supprimer',
  'common.dismiss': 'Ignorer',
  'common.retry': 'Réessayer',
  'common.back': 'Retour',
  'common.system': 'Système',
  'common.light': 'Clair',
  'common.dark': 'Sombre',
  'common.eink': 'Encre électronique',
  'common.opensInNewTab': '(s’ouvre dans un nouvel onglet)',
  'confirm.errorFailed': 'L’action n’a pas pu être effectuée. Réessayez.',

  // App shell, startup & release banner
  'app.openingAriaLabel': 'Ouverture de Turnleaf',
  'app.setupToolbarAriaLabel': 'Apparence et langue de configuration',
  'app.openingLibrary': 'Ouverture de votre bibliothèque…',
  'app.startupErrorTitle': 'Impossible d’ouvrir Turnleaf',
  'app.updateAvailable': 'Mise à jour disponible',
  'app.updateFoundAtStartup': 'Une nouvelle version GitHub a été détectée au démarrage.',
  'app.updateFoundManual': 'Une nouvelle version GitHub est disponible.',
  'app.downloadApk': 'Télécharger l’APK',
  'app.releaseNotes': 'Notes de version',
  'app.releasePublishedOn': 'Publié le {date}',
  'app.releaseApkSize': 'APK {size} Mo',
  'app.enterAuthKey': 'Saisir la clé d’authentification',
  'app.resetLocalData': 'Réinitialiser les données locales',
  'app.resetLocalDataConfirmTitle': 'Réinitialiser les données locales ?',
  'app.resetting': 'Réinitialisation…',
  'app.resetLocalDataConfirm':
    'Réinitialiser les données locales ? Cela efface la progression de lecture, les signets, les surlignages, les notes, les paramètres et la configuration du serveur enregistrés. Les fichiers EPUB téléchargés valides restent sur cet appareil et sont rétablis après la synchronisation de la bibliothèque.',
  'app.error.credentialReadFailed':
    'Turnleaf n’a pas pu lire la clé Kavita enregistrée. Réessayez ou saisissez à nouveau la clé.',
  'app.error.databaseOpenFailed':
    'Turnleaf n’a pas pu ouvrir ses données locales. Réessayez d’abord ; la réinitialisation est un dernier recours qui efface la progression et les paramètres enregistrés.',
  'app.error.databaseResetFailed':
    'Impossible de réinitialiser les données locales. Vos fichiers EPUB téléchargés ont été conservés ; réessayez ou réinstallez l’application.',
  'app.error.viewLoadFailed':
    'Turnleaf n’a pas pu charger cet écran. Réessayez ou rechargez l’application.',

  // Onboarding & reconnect
  'onboarding.defaultLibraryName': 'Livres',
  'onboarding.titleReconnect': 'Se reconnecter à Kavita',
  'onboarding.titleWelcomeLine1': 'Vos livres,',
  'onboarding.titleWelcomeLine2': 'toujours à portée de main.',
  'onboarding.subtitleReconnectNewAddress':
    'Saisissez une nouvelle clé d’authentification pour l’adresse du serveur ci-dessous afin de rouvrir votre bibliothèque enregistrée.',
  'onboarding.subtitleReconnectSaved':
    'Saisissez une nouvelle clé d’authentification pour {baseUrl} afin de rouvrir votre bibliothèque enregistrée.',
  'onboarding.subtitleWelcome':
    'Connectez-vous directement à Kavita. Téléchargez des livres EPUB et conservez votre page sur tous vos appareils.',
  'onboarding.serverAddressLabel': 'Adresse du serveur Kavita',
  'onboarding.newServerAddressLabel': 'Nouvelle adresse du serveur Kavita',
  'onboarding.allowHttp':
    'Autoriser le HTTP en clair. Toute personne sur ce réseau pourrait observer votre trafic de lecture et votre clé d’authentification.',
  'onboarding.useSavedAddress': 'Utiliser l’adresse enregistrée',
  'onboarding.changeServerAddress': 'Modifier l’adresse du serveur',
  'onboarding.changeAddressNote':
    'Utilisez cette option uniquement si la nouvelle adresse pointe vers le même serveur et les mêmes bibliothèques Kavita.',
  'onboarding.authKeyLabel': 'Clé d’authentification',
  'onboarding.showKey': 'Afficher la clé',
  'onboarding.hideKey': 'Masquer la clé',
  'onboarding.authKeyHelp':
    'Créez cette clé dans Kavita pour un compte non-administrateur dédié afin de limiter les risques en cas de fuite. Vous pouvez basculer entre vos bibliothèques de livres et de light novels dans la vue bibliothèque.',
  'onboarding.libraryNameLabel': 'Nom de la bibliothèque',
  'onboarding.optional': 'Facultatif',
  'onboarding.testingConnection': 'Test de la connexion…',
  'onboarding.connectButton': 'Se connecter à Kavita',
  'onboarding.reconnectButton': 'Se reconnecter à Kavita',
  'onboarding.gettingStartedTitle': 'Premiers pas',
  'onboarding.step1Lead': '1. Connexion.',
  'onboarding.step1Body': 'Turnleaf vérifie l’adresse et la clé avant de les enregistrer.',
  'onboarding.step2Lead': '2. Téléchargement.',
  'onboarding.step2Body': 'Téléchargez un livre pour garder l’EPUB disponible hors ligne.',
  'onboarding.step3Lead': '3. Reprise.',
  'onboarding.step3Body':
    'Votre position de lecture est enregistrée localement et peut se synchroniser lorsque Kavita est joignable.',
  'onboarding.error.acceptHttp': 'Confirmez que vous acceptez une connexion HTTP non chiffrée.',
  'onboarding.error.missingAuthKey': 'Saisissez une clé d’authentification Kavita.',
  'onboarding.error.noBookLibraries':
    'Ce compte ne possède aucune bibliothèque de livres ou de light novels. Les autres types de médias ne sont pas pris en charge.',
  'onboarding.error.apiNotFound404':
    'L’API Kavita est introuvable à cette adresse (404). Vérifiez l’adresse du serveur ou le sous-chemin du proxy inverse, ou collez votre URL OPDS Kavita.',
  'onboarding.error.reconnectSaveFailed':
    'La nouvelle adresse a fonctionné, mais la configuration locale n’a pas pu être enregistrée. La connexion et la clé enregistrées ont été conservées ; réessayez.',
  'onboarding.error.reconnectCleanupFailed':
    'La nouvelle adresse a fonctionné, mais la configuration locale n’a pas pu être enregistrée et la nouvelle clé n’a pas pu être nettoyée. La connexion enregistrée a été conservée ; réessayez.',
  'onboarding.error.setupSaveFailed':
    'La connexion a réussi, mais la configuration locale n’a pas pu être enregistrée. Aucune clé n’a été conservée ; réessayez.',
  'onboarding.error.setupCleanupFailed':
    'La connexion a réussi, mais la configuration locale n’a pas pu être enregistrée et la clé n’a pas pu être nettoyée. Réessayez ou supprimez le serveur dans les paramètres.',
  'onboarding.error.setupFailed': 'Turnleaf n’a pas pu terminer la configuration.',
  'onboarding.error.emptyServerUrl': 'Saisissez l’adresse de votre serveur Kavita.',
  'onboarding.error.invalidServerUrl': 'Saisissez une URL de serveur Kavita HTTP ou HTTPS valide.',
  'onboarding.error.serverUrlCredentialsOrQuery':
    'Supprimez les identifiants et les paramètres de requête de l’adresse du serveur.',
  'onboarding.error.credentialSaveFailed':
    'Turnleaf n’a pas pu enregistrer la clé Kavita dans le stockage sécurisé.',
  'kavita.error.authRejected': 'Kavita a rejeté cette clé d’authentification.',
  'kavita.error.network':
    'Impossible de joindre le serveur Kavita. Vérifiez l’adresse et votre connexion réseau.',
  'kavita.error.serverStatus': 'Kavita a renvoyé HTTP {status}.',
  'kavita.error.server': 'Kavita a renvoyé une erreur serveur.',
  'kavita.error.invalidResponse': 'Kavita a renvoyé une réponse inattendue.',
  'kavita.error.redirectHttpsToHttp':
    'Kavita a redirigé de HTTPS vers du HTTP non sécurisé. Vérifiez la configuration du proxy du serveur.',
  'kavita.error.redirectHttpToHttps':
    'Kavita a redirigé de HTTP vers HTTPS. Mettez à jour l’adresse enregistrée avec son adresse HTTPS finale.',
  'kavita.error.redirectDifferentServer':
    'Kavita a redirigé vers un autre serveur. Mettez à jour l’adresse enregistrée avec son adresse finale.',
  'kavita.error.redirectOpaque':
    'Kavita a redirigé, mais le navigateur n’a pas pu vérifier la destination en toute sécurité. Mettez à jour l’adresse enregistrée avec l’adresse finale de Kavita.',
  'kavita.error.redirectUnsupportedStatus':
    'Kavita a renvoyé un type de redirection que Turnleaf ne peut pas suivre. Mettez à jour l’adresse enregistrée avec l’adresse finale de l’API.',
  'kavita.error.redirectMissingLocation': 'Kavita a redirigé sans adresse de destination.',
  'kavita.error.redirectInvalidLocation': 'Kavita a renvoyé une adresse de redirection invalide.',
  'kavita.error.redirectPostMethodChanged':
    'Kavita a redirigé une requête POST avec un statut qui modifie sa méthode. Mettez à jour l’adresse enregistrée avec l’adresse finale de l’API.',
  'kavita.error.redirectTooMany':
    'Kavita a effectué trop de redirections. Vérifiez l’adresse du serveur enregistrée.',
  'kavita.error.redirectLoop':
    'Kavita a redirigé en boucle. Vérifiez l’adresse du serveur enregistrée.',

  // Diagnostics panel
  'diagnostics.title': 'Diagnostics',
  'diagnostics.compactTitle': 'Diagnostics ({count})',
  'diagnostics.compactNote': 'Exclut l’adresse du serveur, la clé et les titres des livres.',
  'diagnostics.description':
    'Copiez ou téléchargez les détails récents de démarrage, connexion et téléchargement. Le journal inclut les routes API, statuts HTTP et catégories d’erreurs, et reste dans le stockage privé jusqu’à sa suppression. Vérifiez-le avant de le partager.',
  'diagnostics.copy': 'Copier les diagnostics',
  'diagnostics.download': 'Télécharger le journal',
  'diagnostics.view': 'Afficher les diagnostics',
  'diagnostics.hide': 'Masquer les diagnostics',
  'diagnostics.clear': 'Effacer les diagnostics',
  'diagnostics.manualCopyHint':
    'Si la copie ou le téléchargement est indisponible, sélectionnez tout le texte ci-dessous puis copiez-le manuellement.',
  'diagnostics.logAriaLabel': 'Journal de diagnostics Turnleaf',
  'diagnostics.selectAll': 'Tout sélectionner',
  'diagnostics.copied': 'Diagnostics copiés. Vérifiez-les avant de les partager.',
  'diagnostics.copyUnavailable':
    'La copie n’est pas disponible ici. Ouvrez le journal ci-dessous pour le sélectionner et le copier, ou téléchargez-le.',
  'diagnostics.savedToDocuments': 'Enregistré sous {filename}. Vérifiez-le avant de le partager.',
  'diagnostics.downloadReviewHint':
    'Vérifiez le journal avant de le partager. Si le fichier ne s’est pas téléchargé, sélectionnez-le et copiez-le ci-dessous.',
  'diagnostics.downloadUnavailable':
    'Le téléchargement n’est pas disponible ici. Sélectionnez tout le texte ci-dessous pour copier le journal manuellement.',
  'diagnostics.exportFailed':
    "Impossible d'enregistrer le journal de diagnostic. Réessayez de le télécharger.",
  'diagnostics.cleared': 'Diagnostics effacés.',

  // Library header, search, filters & views
  'library.skipToSearch': 'Aller à la recherche de la bibliothèque',
  'library.skipToBooks': 'Aller aux livres de la bibliothèque',
  'library.openingReader': 'Ouverture du lecteur…',
  'library.readerLoadError':
    'Turnleaf n’a pas pu charger le lecteur. Rechargez l’application pour réessayer.',
  'library.backToLibrary': 'Retour à la bibliothèque',
  'library.refreshing': 'Actualisation de la bibliothèque',
  'library.booksCount': '{visible} sur {total} livres',
  'library.booksCountSentence': '{visible} sur {total} livres.',
  'library.openSettingsAriaLabel': 'Ouvrir les paramètres',
  'library.settingsTitle': 'Paramètres',
  'library.refreshLibraryAriaLabel': 'Actualiser la bibliothèque',
  'library.refreshTitle': 'Actualiser',
  'library.continueReadingNextVolume': 'Reprendre la lecture · Tome suivant',
  'library.continueReadingNextPart': 'Reprendre la lecture · Partie suivante',
  'library.continueReadingNextInList': 'Reprendre la lecture · Suivant dans la liste',
  'library.downloadToResumeSuffix': '· Télécharger pour reprendre',
  'library.unavailableOfflineSuffix': '· Indisponible hors ligne',
  'library.continueReading': 'Reprendre la lecture',
  'library.unknownAuthor': 'Auteur inconnu',
  'library.complete': 'terminé',
  'library.completeRemovedFromServer': 'terminé, retiré du serveur',
  'library.searchLabel': 'Rechercher dans votre bibliothèque',
  'library.searchPlaceholder': 'Rechercher des livres ou des auteurs',
  'library.clearSearch': 'Effacer la recherche',
  'library.filtersAriaLabel': 'Filtres de bibliothèque',
  'library.downloadedShort': 'Téléchargés',
  'library.downloadedOnly': 'Téléchargés uniquement',
  'library.readingStatus': 'Statut de lecture',
  'library.chipReadingStatus': 'Statut : {status}',
  'library.readingStatusNotCompleted': 'Non terminés',
  'library.readingStatusAll': 'Tous',
  'library.readingStatusUnread': 'Non lus',
  'library.readingStatusInProgress': 'En cours',
  'library.readingStatusCompleted': 'Terminés',
  'library.showFilters': 'Afficher les filtres de bibliothèque',
  'library.hideFilters': 'Masquer les filtres de bibliothèque',
  'library.moreFiltersTooltip': 'Plus de filtres et tri',
  'library.clearFiltersAriaLabel': 'Effacer les filtres de bibliothèque',
  'library.clearFiltersTooltip': 'Effacer les filtres',
  'library.moreFiltersTitle': 'Plus de filtres',
  'library.filtersActive': 'Filtres actifs',
  'library.sortOrder': 'Ordre de tri',
  'library.sortTitle': 'Titre',
  'library.sortAuthor': 'Auteur',
  'library.sortRecent': 'Lus récemment',
  'library.sortAdded': 'Ajoutés récemment',
  'library.sortSize': 'Taille du fichier',
  'library.sortRating': 'Note',
  'library.ratingBadge': 'Noté {rating} sur 5',
  'library.sortSequence': 'Ordre de la liste de lecture',
  'library.shelvesAriaLabel': 'Étagères de la bibliothèque',
  'library.shelfAll': 'Tous les livres',
  'library.shelfWantToRead': 'À lire',
  'library.shelfHighlights': 'Surlignages',
  'library.highlightsSearchPlaceholder': 'Rechercher dans les surlignages et notes',
  'library.highlightsFiltersAriaLabel': 'Filtres de surlignages',
  'library.highlightsBookFilterAriaLabel': 'Filtrer les surlignages par livre',
  'library.highlightsWithNotes': 'Avec notes',
  'library.highlightsCount': '{visible} sur {total} surlignages',
  'library.loadingHighlights': 'Chargement des surlignages…',
  'library.highlightsLoadFailed': 'Impossible de charger les surlignages enregistrés.',
  'library.retryLoadHighlights': 'Réessayer',
  'library.noHighlightsYet': 'Aucun surlignage enregistré pour le moment.',
  'library.noHighlightsMatch': 'Aucun surlignage ne correspond à votre recherche ou vos filtres.',
  'library.clearHighlightFilters': 'Effacer les filtres de surlignages',
  'library.openInBook': 'Ouvrir dans le livre',
  'library.openHighlightInBookAriaLabel': 'Ouvrir le surlignage dans {title}',
  'library.highlightOfflineUnavailable': 'Indisponible hors ligne · Livre non téléchargé',
  'library.highlightRemovedUnavailable': 'Indisponible sur Kavita · Livre non téléchargé',
  'library.shelfReadingListLabel': 'Liste : {title}',
  'library.shelfCollectionLabel': 'Collection : {title}',
  'library.fallbackLibraryName': 'Bibliothèque {id}',
  'library.moreShelvesAriaLabel': 'Autres étagères de la bibliothèque',
  'library.moreShelvesPlaceholder': 'Autres étagères ({count})',
  'library.author': 'Auteur',
  'library.allAuthors': 'Tous les auteurs',
  'library.series': 'Série',
  'library.allSeries': 'Toutes les séries',
  'library.genre': 'Genre',
  'library.allGenres': 'Tous les genres',
  'library.tag': 'Étiquette',
  'library.allTags': 'Toutes les étiquettes',
  'library.clearAuthorChipAriaLabel': 'Auteur : {author}, effacer le filtre',
  'library.clearSeriesChipAriaLabel': 'Série : {series}, effacer le filtre',
  'library.clearGenreChipAriaLabel': 'Genre : {genre}, effacer le filtre',
  'library.clearTagChipAriaLabel': 'Étiquette : {tag}, effacer le filtre',
  'library.clearFilterValue': 'Effacer le filtre {label}',
  'library.filterSelectedAnnouncement': '{label} : {value}',
  'library.filterMatchesShown': '{shown} options disponibles.',
  'library.filterMatchesTruncated':
    'Affichage de {shown} options sur {total}. Saisissez pour affiner.',
  'library.filterNoMatches': 'Aucune option correspondante.',
  'library.activeFiltersAriaLabel': 'Filtres actifs',
  'library.activeFiltersCountNone': 'Aucun filtre actif.',
  'library.activeFiltersCountOne': '{count} filtre actif.',
  'library.activeFiltersCountOther': '{count} filtres actifs.',
  'library.chipShelf': 'Étagère : {shelf}',
  'library.removeShelfFilter': 'Retirer le filtre d’étagère : {shelf}',
  'library.chipSort': 'Tri : {sort}',
  'library.removeSortFilter': 'Retirer l’ordre de tri : {sort}',
  'library.chipAuthor': 'Auteur : {author}',
  'library.chipSeries': 'Série : {series}',
  'library.chipGenre': 'Genre : {genre}',
  'library.chipTag': 'Étiquette : {tag}',
  'library.viewAriaLabel': 'Vue de la bibliothèque',
  'library.viewGrid': 'Grille',
  'library.viewList': 'Liste',
  'library.booksSectionAriaLabel': 'Livres',
  'library.removedFromServer': 'Retiré du serveur',
  'library.updateAvailable': 'Mise à jour disponible',
  'library.unavailableSavedOffline': 'Indisponible sur Kavita · Enregistré hors ligne',
  'library.unavailableNotesSaved': 'Indisponible sur Kavita · Notes enregistrées',
  'library.readingProgressFor': 'Progression de lecture de {title}',
  'library.percentComplete': '{percent}% terminé',
  'library.moreActions': 'Plus d’actions',

  // Library states & banners
  'library.openingSavedLibrary': 'Ouverture de votre bibliothèque enregistrée…',
  'library.noEpubBooks': 'Aucun livre EPUB trouvé.',
  'library.refreshingButton': 'Actualisation…',
  'library.refreshLibraryButton': 'Actualiser la bibliothèque',
  'library.noBooksMatch': 'Aucun livre ne correspond à votre recherche.',
  'library.noBooksInShelf': 'Aucun livre dans {shelf}.',
  'library.noBooksMatchFilters': 'Aucun livre ne correspond aux filtres actifs : {filters}.',
  'library.showAllBooks': 'Afficher tous les livres',
  'library.clearActiveFilters': 'Effacer les filtres',
  'library.clearSearchAndFilters': 'Effacer la recherche et les filtres',
  'library.openingDownloadedBook': 'Ouverture du livre téléchargé…',
  'library.openOffline': 'Ouvrir hors ligne',
  'library.downloadProgressFallback': 'Progression du téléchargement du livre',
  'library.cleaningUp': 'Nettoyage…',
  'library.manageStorage': 'Gérer le stockage',
  'library.retryCleanup': 'Réessayer le nettoyage',
  'library.retryDownload': 'Réessayer le téléchargement',
  'library.syncFailedOne': '{count} mise à jour de progression a échoué et reste en file.',
  'library.syncFailedOther': '{count} mises à jour de progression ont échoué et restent en file.',
  'library.syncPendingOne': '{count} mise à jour de progression en attente de synchronisation.',
  'library.syncPendingOther': '{count} mises à jour de progression en attente de synchronisation.',
  'library.lastError': 'Dernière erreur : {error}',
  'library.syncErrorHint':
    'Vérifiez votre connexion Kavita ou ouvrez Paramètres pour copier les diagnostics.',
  'library.retrying': 'Nouvelle tentative…',
  'library.retrySync': 'Réessayer la synchronisation',
  'library.conflictPausedOne':
    'Un conflit de lecture a mis en pause la synchronisation pour {title}.',
  'library.conflictPausedOther':
    '{count} livres ont des conflits de lecture qui mettent en pause la synchronisation.',
  'library.conflictPositions':
    'Cet appareil est à {localPercent} % et Kavita est à {remotePercent} %. Choisissez où continuer.',
  'library.conflictChooseWhere': 'Choisissez où continuer.',
  'library.reviewConflict': 'Examiner le conflit',
  'library.conflictBadge': 'Conflit',
  'library.conflictChooseBook': 'Choisissez un livre pour vérifier sa position de lecture.',
  'library.reviewConflictShort': 'Vérifier',
  'library.reviewConflictForBook': 'Vérifier le conflit pour {title}',
  'library.conflictBadgeAriaLabel': 'Conflit : vérifier {title}',
  'library.msg.conflictReviewOffline':
    'Impossible de charger la progression Kavita hors ligne. Connectez-vous à Kavita et réessayez.',
  'library.msg.conflictReviewFailed':
    'Impossible de charger la progression Kavita pour le moment. Vérifiez votre connexion et réessayez.',
  'library.msg.syncConflictPaused':
    'Un conflit de lecture a mis en pause la synchronisation. Examinez le conflit pour choisir où continuer.',

  // Library status & error messages
  'library.msg.offlineShowingSaved':
    'Aucune connexion réseau. Affichage de votre bibliothèque enregistrée.',
  'library.msg.offlineConnectToLoad':
    'Aucune connexion réseau. Connectez-vous à Kavita pour charger votre bibliothèque.',
  'library.msg.showingSaved': 'Affichage de votre bibliothèque enregistrée.',
  'library.msg.noSavedBooksYet': 'Aucun livre enregistré pour le moment.',
  'library.msg.syncOffline':
    'Hors ligne. La progression de lecture sera synchronisée dès que Kavita sera disponible.',
  'library.msg.progressSynced': 'Progression de lecture synchronisée.',
  'library.msg.syncAuthRejected':
    'Kavita a rejeté la clé enregistrée. Mettez-la à jour dans Paramètres pour synchroniser la progression.',
  'library.msg.syncWaiting':
    'Une partie de la progression attend la synchronisation. Réessayez lorsque Kavita sera disponible.',
  'library.msg.bookReadyOffline': '{title} est prêt hors ligne.',
  'library.msg.refreshedCanRetry':
    'État de la bibliothèque actualisé. Vous pouvez réessayer le téléchargement.',
  'library.msg.incompleteDetails':
    'Kavita a renvoyé des détails incomplets. Les livres disponibles ont été mis à jour et les entrées enregistrées conservées. Ouvrez Paramètres pour copier les diagnostics si des livres manquent.',
  'library.msg.refreshAuthRejected':
    'Kavita a rejeté la clé enregistrée. Mettez-la à jour dans Paramètres. {savedBooks}',
  'library.msg.refreshInvalidUrl':
    'L’URL enregistrée du serveur Kavita n’est pas valide. Mettez-la à jour dans Paramètres. {savedBooks}',
  'library.msg.refreshNetworkFailed': 'Impossible de joindre le serveur Kavita. {savedBooks}',
  'library.msg.refreshHttpStatus':
    'Kavita a renvoyé HTTP {status} lors de l’actualisation. {savedBooks}',
  'library.msg.refreshInvalidResponse':
    'Kavita a renvoyé une réponse de catalogue inattendue. Ouvrez Paramètres pour copier les diagnostics. {savedBooks}',
  'library.msg.refreshFailed': 'Impossible d’actualiser la bibliothèque Kavita. {savedBooks}',
  'library.msg.downloadBusy':
    'Un livre est déjà en cours de téléchargement ou de nettoyage. Réessayez une fois terminé.',
  'library.msg.downloadOffline':
    'Aucune connexion réseau. Connectez-vous à Kavita pour télécharger ce livre.',
  'library.msg.downloadCancelled': 'Téléchargement de {title} annulé.',
  'library.msg.downloadingBook': 'Téléchargement de {title}…',
  'library.msg.downloadAuthRejected':
    'Kavita a rejeté l’authentification pour ce téléchargement. Vérifiez votre clé API.',
  'library.msg.downloadDenied':
    'Kavita a refusé le téléchargement. Vérifiez les permissions de téléchargement de votre compte.',
  'library.msg.downloadInvalidUrl': 'L’URL de téléchargement Kavita n’est pas valide.',
  'library.msg.downloadHttpStatus': 'Kavita a renvoyé HTTP {status} pendant le téléchargement.',
  'library.msg.downloadConnectionFailed':
    'Turnleaf n’a pas pu se connecter à Kavita pour télécharger ce livre.',
  'library.msg.downloadInvalidResponse':
    'Kavita a renvoyé une réponse inattendue pendant le téléchargement.',
  'library.msg.downloadValidationFailed':
    'Le fichier téléchargé n’est pas une archive EPUB valide.',
  'library.msg.downloadTransferFailed': 'Le transfert du fichier a échoué.',
  'library.msg.downloadSaveFailed': 'Turnleaf n’a pas pu enregistrer le livre sur cet appareil.',
  'library.msg.downloadStorageFull':
    'Espace de stockage insuffisant sur cet appareil pour enregistrer ce livre. Libérez de l’espace et réessayez.',
  'library.msg.downloadCleanupFailed':
    'Turnleaf n’a pas pu enregistrer le livre ni supprimer son fichier local. Réessayez le nettoyage.',
  'library.msg.downloadStatusUnconfirmed':
    'Le téléchargement est terminé, mais son état enregistré n’a pas pu être vérifié. Actualisez avant de réessayer.',
  'library.msg.openSettingsForDiagnostics': 'Ouvrez Paramètres pour copier les diagnostics.',
  'library.msg.removingLeftover': 'Suppression du fichier local résiduel…',
  'library.msg.leftoverRemoved':
    'Le fichier local résiduel a été supprimé. Vous pouvez réessayer le téléchargement.',
  'library.msg.leftoverRemoveFailed':
    'Turnleaf n’a toujours pas pu supprimer le fichier local. Réessayez plus tard.',
  'library.msg.removeBusy':
    'Attendez la fin du téléchargement ou du nettoyage en cours avant de supprimer un livre.',
  'library.msg.storageError': 'erreur de stockage',
  'library.msg.removeStatusFailed':
    'Le fichier de {title} a été supprimé, mais Turnleaf n’a pas pu mettre à jour son état. Essayez de le supprimer à nouveau.',
  'library.msg.removeFailed': 'Impossible de supprimer {title} : {detail}',
  'library.msg.openReadFailed':
    'Turnleaf n’a pas pu lire le livre téléchargé. Le fichier a été conservé. Essayez de le rouvrir.',
  'library.msg.openProgressFailed':
    'Turnleaf n’a pas pu charger la position de lecture enregistrée. Essayez de rouvrir le livre.',
  'library.msg.downloadedFileMissingOffline':
    'Le fichier téléchargé est introuvable. Connectez-vous à Kavita pour le télécharger à nouveau.',
  'library.msg.downloadedFileMissing':
    'Le fichier téléchargé est introuvable. Téléchargez-le à nouveau.',
  'library.msg.savedPositionChangedReopen':
    'La position de lecture enregistrée a changé. Rouvrez le livre.',
  'library.msg.saveRemotePositionFailed':
    'Turnleaf n’a pas pu enregistrer la position de lecture Kavita. Rouvrez le livre.',
  'library.msg.bookUnavailableFromKavita':
    'Ce livre n’est pas disponible sur Kavita pour le moment.',
  'library.msg.removedNotesRetained':
    '{title} n’est plus disponible sur Kavita, son EPUB ne peut donc pas être téléchargé. Les marque-pages et notes locaux restent enregistrés sur cet appareil.',
  'library.msg.couldNotDownloadBook': 'Turnleaf n’a pas pu télécharger ce livre.',
  'library.msg.kavitaUnavailableSavedHere':
    'Kavita est indisponible. Votre position de lecture est enregistrée ici.',
  'library.msg.progressWaitingToUpload':
    'La progression de lecture est enregistrée ici et attend toujours d’être envoyée.',
  'library.msg.newerPositionSavedHere':
    'Une position plus récente est enregistrée ici. Synchronisez à nouveau pour l’envoyer.',
  'library.msg.savedPositionChangedResync':
    'La position de lecture enregistrée a changé. Synchronisez à nouveau pour réessayer.',
  'library.msg.markedAsRead': '{title} marqué comme lu.',
  'library.msg.addedToWantToRead': '« {title} » ajouté à À lire.',
  'library.msg.removedFromWantToRead': '« {title} » retiré de À lire.',
  'library.msg.removedAllOne': '{count} livre téléchargé supprimé. Kavita n’a pas été modifié.',
  'library.msg.removedAllOther':
    '{count} livres téléchargés supprimés. Kavita n’a pas été modifié.',
  'library.msg.removedPartialOne':
    '{succeeded} téléchargement supprimé ; {failed} n’ont pas pu être supprimés ({names}). Réessayez.',
  'library.msg.removedPartialOther':
    '{succeeded} téléchargements supprimés ; {failed} n’ont pas pu être supprimés ({names}). Réessayez.',
  'library.msg.removeAllCleanupFailed':
    'Impossible de supprimer tous les fichiers locaux de livres : {detail}. Réessayez.',
  'library.msg.coverCacheCleared': 'Cache des couvertures effacé.',
  'library.msg.apiKeyUpdated': 'Clé API mise à jour.',
  'library.msg.serverAddressUpdated': 'Adresse du serveur mise à jour.',
  'library.msg.previousAuthKeyRemoved':
    'L’ancienne clé d’authentification a été supprimée de cet appareil.',
  'library.msg.serverRemoved':
    'Serveur supprimé. Ajoutez-le à nouveau pour parcourir la bibliothèque.',

  // Book actions modal
  'bookActions.eyebrow': 'Actions du livre',
  'bookActions.closeAriaLabel': 'Fermer les actions du livre',
  'bookActions.removedWarning':
    'Retiré du serveur. Supprimer ce téléchargement efface votre copie locale, et il ne pourra plus être téléchargé depuis Kavita.',
  'bookActions.removedNotesWarning':
    'Retiré du serveur. Les marque-pages, notes et l’historique de lecture locaux restent enregistrés sur cet appareil, et il ne pourra plus être téléchargé depuis Kavita.',
  'bookActions.outdatedWarning':
    'Kavita dispose d’un EPUB mis à jour pour ce livre. Votre copie hors ligne actuelle reste lisible jusqu’à la mise à jour.',
  'bookActions.conflictSummaryTitle': 'Un conflit de lecture a mis la synchronisation en pause',
  'bookActions.openBook': 'Ouvrir le livre',
  'bookActions.downloadAndOpen': 'Télécharger et ouvrir',
  'bookActions.updateDownload': 'Mettre à jour le téléchargement',
  'bookActions.downloadForOffline': 'Télécharger pour lecture hors ligne',
  'bookActions.addToWantToRead': 'Ajouter à À lire',
  'bookActions.removeFromWantToRead': 'Retirer de À lire',
  'bookActions.addSeriesToWantToRead': 'Ajouter la série à À lire',
  'bookActions.removeSeriesFromWantToRead': 'Retirer la série de À lire',
  'bookActions.addingToWantToRead': 'Ajout à À lire…',
  'bookActions.removingFromWantToRead': 'Retrait de À lire…',
  'bookActions.wantToReadOffline': 'Hors ligne — connectez-vous pour modifier À lire.',
  'bookActions.wantToReadFailed': 'Impossible de mettre à jour À lire. Réessayez.',
  'bookActions.savedOnThisDevice':
    'La progression des chapitres multi-EPUB est enregistrée sur cet appareil.',
  'bookActions.syncFurthestRead': 'Synchroniser la lecture la plus avancée',
  'bookActions.filterBySeries': 'Filtrer par série : {series}',
  'bookActions.filterByAuthor': 'Filtrer par auteur : {author}',
  'bookActions.genresLabel': 'Genres',
  'bookActions.tagsLabel': 'Étiquettes',
  'bookActions.filterByGenre': 'Filtrer par genre : {genre}',
  'bookActions.filterByTag': 'Filtrer par étiquette : {tag}',
  'bookActions.markAsRead': 'Marquer comme lu',
  'bookActions.removeDownload': 'Supprimer le téléchargement',
  'bookActions.showMoreSynopsis': 'Afficher le résumé complet',
  'bookActions.showLessSynopsis': 'Réduire le résumé',
  'bookActions.yourRating': 'Votre note',
  'bookActions.ratingOutOfFive': '{rating} / 5',
  'bookActions.readingListLabel': 'Dans la liste de lecture : {title}',
  'bookActions.readingListPosition': '{position} sur {total}',
  'bookActions.readingListCurrentBook': '(ce livre, {position} sur {total})',
  'bookActions.readingListOpenBook': '{title}, {position} sur {total}',
  'bookActions.readingListOpenCompletedBook': '{title}, {position} sur {total}, terminé',
  'bookActions.showReadingList': 'Afficher cette liste dans la bibliothèque',

  // Library destructive action confirmations
  'library.confirm.markDoneTitle': 'Marquer « {title} » comme lu ?',
  'library.confirm.markDoneReplaceProgressHideOn':
    'Cela remplace votre position de lecture enregistrée ({percent}% terminé) par 100 % et synchronise 100 % avec Kavita. Votre filtre de statut de lecture actuel masque les livres terminés, ce livre sera donc masqué de la vue actuelle de la bibliothèque.',
  'library.confirm.markDoneReplaceProgressHideOff':
    'Cela remplace votre position de lecture enregistrée ({percent}% terminé) par 100 % et synchronise 100 % avec Kavita. Ce livre restera visible dans votre bibliothèque.',
  'library.confirm.markDoneOverwriteProgressHideOn':
    'Cela écrase toute position de lecture enregistrée par 100 % et synchronise 100 % avec Kavita. Votre filtre de statut de lecture actuel masque les livres terminés, ce livre sera donc masqué de la vue actuelle de la bibliothèque.',
  'library.confirm.markDoneOverwriteProgressHideOff':
    'Cela écrase toute position de lecture enregistrée par 100 % et synchronise 100 % avec Kavita. Ce livre restera visible dans votre bibliothèque.',
  'library.confirm.markDoneLocalReplaceProgressHideOn':
    'Cela remplace votre position de lecture enregistrée ({percent}% terminé) par 100 % sur cet appareil uniquement. La progression des chapitres multi-EPUB n’est pas synchronisée avec Kavita. Votre filtre de statut de lecture actuel masque les livres terminés, ce livre sera donc masqué de la vue actuelle de la bibliothèque.',
  'library.confirm.markDoneLocalReplaceProgressHideOff':
    'Cela remplace votre position de lecture enregistrée ({percent}% terminé) par 100 % sur cet appareil uniquement. La progression des chapitres multi-EPUB n’est pas synchronisée avec Kavita. Ce livre restera visible dans votre bibliothèque.',
  'library.confirm.markDoneLocalOverwriteProgressHideOn':
    'Cela écrase toute position de lecture enregistrée par 100 % sur cet appareil uniquement. La progression des chapitres multi-EPUB n’est pas synchronisée avec Kavita. Votre filtre de statut de lecture actuel masque les livres terminés, ce livre sera donc masqué de la vue actuelle de la bibliothèque.',
  'library.confirm.markDoneLocalOverwriteProgressHideOff':
    'Cela écrase toute position de lecture enregistrée par 100 % sur cet appareil uniquement. La progression des chapitres multi-EPUB n’est pas synchronisée avec Kavita. Ce livre restera visible dans votre bibliothèque.',
  'library.confirm.removePermanentTitle': 'Supprimer « {title} » définitivement ?',
  'library.confirm.removePermanentBody':
    'Kavita ne propose plus ce livre, Turnleaf ne peut donc pas retélécharger cet EPUB. La suppression de l’unique copie locale retire définitivement ce livre de votre bibliothèque.',
  'library.confirm.removePermanentAction': 'Supprimer définitivement',
  'library.confirm.removeFailedRetry': 'Impossible de supprimer {title} : {detail}. Réessayez.',
  'library.confirm.removeAllTitleOne': 'Supprimer {count} livre téléchargé ?',
  'library.confirm.removeAllTitleOther': 'Supprimer {count} livres téléchargés ?',
  'library.confirm.removeAllBodyOne':
    'Cela supprime {count} fichier EPUB local de cet appareil. Votre progression de lecture reste enregistrée et Kavita n’est pas modifié.',
  'library.confirm.removeAllBodyOther':
    'Cela supprime {count} fichiers EPUB locaux de cet appareil. Votre progression de lecture reste enregistrée et Kavita n’est pas modifié.',
  'library.confirm.removeAllMissingOneOfOne':
    'Cela supprime {count} fichier EPUB local de cet appareil. {missing} livre n’est plus disponible sur Kavita et sera définitivement retiré de votre bibliothèque.',
  'library.confirm.removeAllMissingOneOfOther':
    'Cela supprime {count} fichiers EPUB locaux de cet appareil. {missing} livre n’est plus disponible sur Kavita et sera définitivement retiré de votre bibliothèque.',
  'library.confirm.removeAllMissingOtherOfOther':
    'Cela supprime {count} fichiers EPUB locaux de cet appareil. {missing} livres ne sont plus disponibles sur Kavita et seront définitivement retirés de votre bibliothèque.',
  'library.confirm.removeAllChanged':
    'Les livres téléchargés ont changé pendant l’ouverture de cette confirmation. Vérifiez l’avertissement mis à jour et confirmez à nouveau.',
  'library.confirm.removeAllAction': 'Supprimer les téléchargements',

  // Sync conflict modal
  'conflict.title': 'Choisir où reprendre',
  'conflict.descriptionPrefix': 'Cet appareil et Kavita ont des positions différentes pour ',
  'conflict.descriptionSuffix': '.',
  'conflict.thisDevice': 'Cet appareil',
  'conflict.kavita': 'Kavita',
  'conflict.percentWithChapter': '{percent}% ({chapter})',
  'conflict.percentSectionOf': '{percent}% (Section {section} sur {total})',
  'conflict.percentSection': '{percent}% (Section {section})',
  'conflict.percentOnly': '{percent}%',
  'conflict.section': 'Section {section}',
  'conflict.continueLocal': 'Continuer depuis cet appareil',
  'conflict.continueKavita': 'Continuer depuis Kavita',
  'conflict.keepLocal': 'Conserver la position de cet appareil',
  'conflict.useKavita': 'Utiliser la position de Kavita',
  'conflict.savingChoice': 'Enregistrement du choix…',
  'conflict.localChanged':
    'La position locale a changé. Fermez et rouvrez ce livre pour choisir à nouveau.',
  'conflict.confirmFailed':
    'Turnleaf n’a pas pu confirmer ce choix. Rouvrez le livre pour vérifier sa position enregistrée.',

  // Settings modal
  'settings.title': 'Paramètres',
  'settings.closeAriaLabel': 'Fermer les paramètres',
  'settings.appearanceTitle': 'Apparence de l’application',
  'settings.appearanceDescription':
    'Choisissez les couleurs et le thème les plus confortables pour lire. Les changements s’appliquent immédiatement.',
  'settings.themePalette': 'Palette de thèmes',
  'settings.useThemeAriaLabel': 'Utiliser le thème {theme}',
  'settings.themeLoadError': 'Impossible de charger le thème. Réessayez.',
  'settings.languageTitle': 'Langue',
  'settings.languageDescription':
    'Choisissez la langue de l’interface. Les traductions manquantes reviennent à l’anglais.',
  'settings.languageSystemDefault': 'Langue du système',
  'settings.syncSectionTitle': 'Synchronisation',
  'settings.syncDescription':
    'Turnleaf enregistre toujours votre dernière position sur cet appareil. La synchronisation automatique de la lecture la plus avancée permet aussi à une position locale plus récente de remplacer une position Kavita plus ancienne lors de l’envoi.',
  'settings.autoSyncFurthest': 'Synchroniser automatiquement la lecture la plus avancée',
  'settings.reopenLastBook': 'Rouvrir le dernier livre au démarrage',
  'settings.readingControlsTitle': 'Commandes de lecture',
  'settings.readingControlsDescription':
    'Utiliser les boutons de volume de l’appareil pour tourner les pages pendant la lecture.',
  'settings.showRatingBadges': 'Afficher les notes sur les couvertures',
  'settings.connectionTitle': 'Connexion',
  'settings.connectionDescription':
    'Modifiez l’adresse du serveur ou remplacez la clé utilisée pour accéder à cette bibliothèque.',
  'settings.serverLabel': 'Serveur',
  'settings.addressLabel': 'Adresse',
  'settings.changeServerAddress': 'Modifier l’adresse du serveur',
  'settings.changeAddressHelp':
    'Utilisez cette option uniquement si la nouvelle adresse pointe vers le même serveur et les mêmes bibliothèques Kavita. Laissez « Remplacer la clé API » vide pour conserver votre clé actuelle, ou collez une URL OPDS Kavita.',
  'settings.saveAddress': 'Enregistrer l’adresse',
  'settings.plainHttpWarning':
    'Le HTTP en clair est activé. Toute personne sur ce réseau pourrait observer votre trafic de lecture et votre clé Kavita. HTTPS est vivement recommandé.',
  'settings.replaceApiKey': 'Remplacer la clé API',
  'settings.replaceApiKeyPlaceholder': 'Saisir une nouvelle clé Kavita',
  'settings.testing': 'Test…',
  'settings.newKeyHelp':
    'Utilisez un compte Kavita non-administrateur dédié pour limiter les risques en cas de fuite. La nouvelle clé est testée avant d’être enregistrée.',
  'settings.error.enterNewKey': 'Saisissez une nouvelle clé d’authentification Kavita.',
  'settings.error.updateApiKeyOffline':
    'Aucune connexion réseau. Connectez-vous à Kavita pour mettre à jour la clé API.',
  'settings.error.noBookLibraries':
    'Ce compte ne possède aucune bibliothèque de livres ou de light novels. Seuls les livres EPUB sont pris en charge.',
  'settings.error.credentialSaveFailed':
    'La nouvelle clé a fonctionné, mais Turnleaf n’a pas pu l’enregistrer dans le stockage sécurisé.',
  'settings.error.updateAddressFailed': 'Turnleaf n’a pas pu mettre à jour l’adresse du serveur.',
  'settings.error.updateApiKeyFailed': 'Turnleaf n’a pas pu mettre à jour la clé API.',
  'settings.warning.staleCredentialCleanup':
    'L’adresse du serveur a été mise à jour, mais l’ancienne clé d’authentification n’a pas pu être supprimée de cet appareil. Réessayez le nettoyage pour la supprimer.',
  'settings.warning.staleCredentialPersistFailed':
    'L’adresse du serveur a été mise à jour, mais l’ancienne clé d’authentification n’a pu être ni supprimée ni enregistrée pour un nettoyage ultérieur. Réessayez le nettoyage avant de fermer Turnleaf.',
  'settings.warning.staleCredentialRetryFailed':
    'Turnleaf n’a toujours pas pu supprimer l’ancienne clé d’authentification de cet appareil. Réessayez le nettoyage plus tard.',
  'settings.warning.staleCredentialRetryPersistFailed':
    'Turnleaf n’a toujours pas pu supprimer l’ancienne clé d’authentification ni enregistrer l’état local du nettoyage. Réessayez le nettoyage avant de fermer Turnleaf.',
  'settings.warning.staleCredentialStatusPersistFailed':
    'L’ancienne clé d’authentification a été supprimée, mais l’état local du nettoyage n’a pas pu être enregistré. Réessayez le nettoyage pour effacer cet avertissement.',
  'settings.deleteServer': 'Supprimer le serveur',
  'settings.storageTitle': 'Stockage et maintenance',
  'settings.storageDescription':
    'Les téléchargements et la progression restent sur cet appareil. Effacer les couvertures est sans risque ; supprimer les téléchargements efface les fichiers EPUB locaux sans modifier Kavita.',
  'settings.clearCoverCache': 'Effacer le cache des couvertures',
  'settings.removeAllDownloads': 'Supprimer tous les livres téléchargés',
  'settings.downloadedStorage': 'Stockage téléchargé',
  'settings.coverCacheStorage': 'Cache des couvertures',
  'settings.totalStorage': 'Stockage local total',
  'settings.megabytes': '{value} Mo',
  'settings.kilobytes': '{value} Ko',
  'settings.updatesTitle': 'Mises à jour de l’application',
  'settings.updatesDescription':
    'Version installée : {version}. Vérifiez sur GitHub Releases si un APK Android signé plus récent est disponible.',
  'settings.checkForUpdates': 'Rechercher des mises à jour',
  'settings.checkingForUpdates': 'Recherche de mises à jour…',
  'settings.noUpdatesFound': 'Aucune version plus récente n’a été trouvée pour Turnleaf {version}.',
  'settings.updatesOffline': 'Connectez-vous à Internet pour rechercher des mises à jour.',
  'settings.openGithubReleases': 'Ouvrir GitHub Releases',
  'settings.updatesErrorRateLimited':
    'Limite de requêtes GitHub atteinte. Réessayez plus tard ou ouvrez GitHub Releases.',
  'settings.updatesErrorTimeout':
    'Délai d’attente dépassé lors de la vérification de GitHub Releases. Vérifiez votre connexion ou ouvrez GitHub Releases.',
  'settings.updatesErrorHttpStatus':
    'GitHub Releases a renvoyé HTTP {status}. Réessayez plus tard ou ouvrez GitHub Releases.',
  'settings.updatesErrorHttp':
    'GitHub Releases a renvoyé une réponse inattendue. Réessayez plus tard ou ouvrez GitHub Releases.',
  'settings.updatesErrorNetwork':
    'Impossible de joindre GitHub Releases. Vérifiez votre connexion Internet ou ouvrez GitHub Releases.',
  'settings.deleteServerConfirmTitle': 'Supprimer ce serveur ?',
  'settings.deleteServerConfirmBody':
    'Cela supprime la connexion au serveur, les livres téléchargés, les couvertures en cache, les signets, les surlignages, les notes et la progression locale de cet appareil.',
  'settings.deleting': 'Suppression…',
  'settings.deleteNow': 'Supprimer maintenant',
  'settings.error.deleteServerPartial':
    'La clé d’authentification a été supprimée, mais la configuration locale du serveur n’a pas pu être effacée. Réessayez Supprimer le serveur.',
  'settings.error.deleteServerCredentialFailed':
    'Impossible de supprimer la clé Kavita du stockage sécurisé. La connexion a été conservée ; réessayez Supprimer le serveur.',
  'settings.error.deleteServerDetail':
    'Impossible de supprimer le serveur en toute sécurité : {detail} La connexion a été conservée ; réessayez Supprimer le serveur.',
  'settings.error.deleteServerGeneric':
    'Impossible de supprimer le serveur en toute sécurité. La connexion a été conservée ; réessayez Supprimer le serveur.',

  // Reader shell, toolbar & navigation
  'reader.openingBook': 'Ouverture du livre…',
  'reader.sectionFallback': 'Section {index}',
  'reader.documentTitlePage': 'page {page}',
  'reader.selectedTextAriaLabel': 'Texte sélectionné',
  'reader.highlight': 'Surligner',
  'reader.addNote': 'Ajouter une note',
  'reader.copyText': 'Copier le texte',
  'reader.define': 'Définir',
  'reader.liveLocation': '{section}, page {page} sur {total}, {progress} terminé.',
  'reader.keyboardHelp':
    'Utilisez Gauche, Haut, Page préc. ou Maj+Espace pour la page précédente. Utilisez Droite, Bas, Page suiv. ou Espace pour la page suivante. Appuyez sur Échap pour fermer un panneau ou effacer la sélection.',
  'reader.keyboardHelpRtl':
    'Utilisez Droite, Haut, Page préc. ou Maj+Espace pour la page précédente. Utilisez Gauche, Bas, Page suiv. ou Espace pour la page suivante. Appuyez sur Échap pour fermer un panneau ou effacer la sélection.',
  'reader.pageNavigationAriaLabel': 'Navigation de page',
  'reader.previousPage': 'Page précédente',
  'reader.nextPage': 'Page suivante',
  'reader.showControls': 'Afficher les contrôles de lecture',
  'reader.hideControls': 'Masquer les contrôles de lecture',
  'reader.excursionControlsAriaLabel': 'Contrôles de saut de lecture',
  'reader.excursionReturn': 'Revenir',
  'reader.excursionReturnCount': 'Revenir ({count})',
  'reader.excursionReturnAriaLabel': 'Revenir à l’emplacement de lecture précédent',
  'reader.excursionReturnCountAriaLabel': 'Revenir ({count}) à l’emplacement de lecture précédent',
  'reader.excursionReturnTo': 'Revenir à {progress}',
  'reader.excursionReturnToCount': 'Revenir à {progress} ({count})',
  'reader.excursionReturnToAriaLabel': 'Revenir à l’emplacement de lecture précédent à {progress}',
  'reader.excursionReturnToCountAriaLabel':
    'Revenir ({count}) à l’emplacement de lecture précédent à {progress}',
  'reader.excursionStay': 'Rester',
  'reader.excursionStayAriaLabel': 'Rester sur cette page et enregistrer la position de lecture',
  'reader.footnote.ariaLabel': 'Note de bas de page {label}',
  'reader.footnote.ariaLabelDefault': 'Note de bas de page',
  'reader.footnote.jumpToNote': 'Aller à la note',
  'reader.footnote.close': 'Fermer',
  'reader.pageOfProgress': 'Page {page} sur {total} · {progress}',
  'reader.timeLeft.chapter': '{time} restantes dans le chapitre',
  'reader.timeLeft.book': '{time} restantes dans le livre',
  'reader.timeLeft.minutes': '{minutes} min',
  'reader.timeLeft.hoursMinutes': '{hours} h {minutes} min',
  'reader.timeLeft.lessThanMinute': 'Moins d’une minute',
  'reader.timeLeft.calculating': 'Calcul du temps restant…',
  'reader.timeLeft.cycleAriaLabel':
    '{current}. Touchez pour alterner entre la page, le temps restant du chapitre et celui du livre.',
  'reader.scrubBookProgressAriaLabel': 'Parcourir la progression de lecture du livre',
  'reader.bookProgressAriaLabel': 'Progression de lecture du livre',
  'reader.toolbar.backAriaLabel': 'Retour à la bibliothèque',
  'reader.toolbar.contents': 'Sommaire',
  'reader.toolbar.textAriaLabel': 'Texte, apparence de lecture',
  'reader.toolbar.textTitle': 'Apparence de lecture',
  'reader.toolbar.text': 'Texte',
  'reader.toolbar.marksActiveAriaLabel': 'Marque-pages, page marquée, marque-pages et historique',
  'reader.toolbar.marksAriaLabel': 'Marque-pages et historique',
  'reader.toolbar.marksTitle': 'Ouvrir les marque-pages et l’historique',
  'reader.toolbar.marks': 'Repères',
  'reader.toolbar.notesAriaLabel': 'Notes : surlignages et annotations',
  'reader.toolbar.notesTitle': 'Ouvrir les surlignages et notes',
  'reader.toolbar.notes': 'Notes',
  'reader.toolbar.searchTitle': 'Rechercher dans ce livre',
  'reader.toolbar.search': 'Rechercher',
  'reader.toolbar.syncTitle': 'Synchroniser la dernière position de lecture',
  'reader.toolbar.syncLocalOnlyTitle':
    'La progression des chapitres multi-EPUB est enregistrée sur cet appareil',
  'reader.toolbar.sync': 'Sync',
  'reader.showReadingDetails': 'Afficher les détails de lecture',
  'reader.hideReadingDetails': 'Masquer les détails de lecture',
  'reader.showReadingDetailsAriaLabel': 'Afficher les détails de lecture, {progress} terminé',
  'reader.hideReadingDetailsAriaLabel': 'Masquer les détails de lecture, {progress} terminé',

  // Reader appearance panel
  'reader.appearance.title': 'Apparence de lecture',
  'reader.appearance.closeAriaLabel': 'Fermer l’apparence de lecture',
  'reader.appearance.colorModeAriaLabel': 'Mode de couleur de lecture',
  'reader.appearance.modeSepia': 'Sépia',
  'reader.appearance.screenDimming': 'Atténuation de l’écran',
  'reader.appearance.percent': '{value} %',
  'reader.appearance.resetDimming': 'Réinitialiser',
  'reader.appearance.resetDimmingAriaLabel': 'Réinitialiser l’atténuation de l’écran',
  'reader.appearance.screenDimmingHint': 'Assombrit la page superposée sur tous les appareils',
  'reader.appearance.font': 'Police',
  'reader.appearance.fontBook': 'Sérif livre',
  'reader.appearance.fontSans': 'Sans moderne',
  'reader.appearance.fontAccessible': 'Accessible',
  'reader.appearance.fontDyslexic': 'OpenDyslexic',
  'reader.appearance.fontPublisher': 'Par défaut de l’éditeur',
  'reader.appearance.textSize': 'Taille du texte',
  'reader.appearance.pixels': '{value} pixels',
  'reader.appearance.lineHeight': 'Interligne',
  'reader.appearance.pageMargins': 'Marges de page',
  'reader.appearance.bottomMargin': 'Marge inférieure',
  'reader.appearance.paragraphSpacing': 'Espacement des paragraphes',
  'reader.appearance.letterSpacing': 'Espacement des lettres',
  'reader.appearance.wordSpacing': 'Espacement des mots',
  'reader.appearance.textIndent': 'Retrait de paragraphe',
  'reader.appearance.em': '{value} em',
  'reader.appearance.alignment': 'Alignement',
  'reader.appearance.alignmentNatural': 'Naturel',
  'reader.appearance.alignmentJustified': 'Justifié',
  'reader.appearance.readingMode': 'Mode de lecture',
  'reader.appearance.readingModePaginated': 'Pages',
  'reader.appearance.readingModeScrolled': 'Défilement continu',
  'reader.appearance.columns': 'Colonnes',
  'reader.appearance.columnsAuto': 'Automatique',
  'reader.appearance.columnsSingle': 'Une colonne',
  'reader.appearance.columnsTwo': 'Deux colonnes',
  'reader.appearance.tapZones': 'Zones tactiles',
  'reader.appearance.tapZonesRightHanded': 'Droitier',
  'reader.appearance.tapZonesLeftHanded': 'Gaucher',
  'reader.appearance.tapZonesTopBottom': 'Haut et bas',
  'reader.appearance.tapZonesLeftRight': 'Gauche et droite',
  'reader.appearance.tapZonesDisabled': 'Balayage uniquement',
  'reader.tapZones.menu': 'Menu',
  'reader.tapZones.swipeHint': 'Balayez pour tourner les pages',
  'reader.tapZones.nextRight':
    'Aperçu des zones tactiles : à gauche pour Précédent, en haut au centre pour Menu, à droite et en bas au centre pour Suivant',
  'reader.tapZones.nextLeft':
    'Aperçu des zones tactiles : à gauche et en bas au centre pour Suivant, en haut au centre pour Menu, à droite pour Précédent',
  'reader.tapZones.topBottom':
    'Aperçu des zones tactiles : en haut pour Précédent, au milieu pour Menu, en bas pour Suivant',
  'reader.tapZones.leftRight':
    'Aperçu des zones tactiles : à gauche pour Précédent, au milieu pour Menu, à droite pour Suivant',
  'reader.tapZones.leftRightMirrored':
    'Aperçu des zones tactiles : à gauche pour Suivant, au milieu pour Menu, à droite pour Précédent',
  'reader.tapZones.disabled':
    'Aperçu des zones tactiles : touchez n’importe où pour Menu, balayez pour tourner les pages',
  'reader.appearance.publisherStyles': 'Respecter la mise en page de l’éditeur',
  'reader.appearance.hyphenation': 'Césure',
  'reader.appearance.progressBar': 'Barre de progression',
  'reader.appearance.pageAnimation': 'Animer les changements de page',
  'reader.appearance.readingShortcuts': 'Afficher les raccourcis de lecture',
  'reader.appearance.showClock': 'Afficher l’heure dans les détails de lecture',
  'reader.appearance.footerStyle': 'Style des détails de lecture',
  'reader.appearance.footerStyleBar': 'Barre',
  'reader.appearance.footerStyleSubtle': 'Texte discret',
  'reader.appearance.footerVisibility': 'Afficher les détails de lecture',
  'reader.appearance.footerVisibilityTapped': 'En touchant',
  'reader.appearance.footerVisibilityAlways': 'Toujours',
  'reader.appearance.searchClose': 'À la fermeture de la recherche',
  'reader.appearance.searchCloseAsk': 'Afficher Revenir / Rester',
  'reader.appearance.searchCloseReturn': 'Revenir à l’emplacement précédent',
  'reader.appearance.searchCloseStay': 'Rester sur le résultat',
  'reader.footer.chapterAriaLabel': '{chapter}. Touchez pour afficher l’heure.',
  'reader.footer.clockAriaLabel': 'Heure : {time}. Touchez pour afficher le chapitre.',
  'reader.appearance.keepAwake': 'Garder l’écran allumé pendant la lecture',
  'reader.appearance.orientation': 'Orientation de l’écran pendant la lecture',
  'reader.appearance.orientationAuto': 'Automatique',
  'reader.appearance.orientationPortrait': 'Portrait',
  'reader.appearance.orientationLandscape': 'Paysage',
  'reader.appearance.volumeButtons': 'Tourner les pages avec les boutons de volume',
  'reader.appearance.invertHardwareButtons': 'Inverser les boutons physiques de page',
  'dictionary.title': 'Dictionnaire',
  'dictionary.loading': 'Recherche…',
  'dictionary.consentBody':
    'La recherche en ligne envoie le mot sélectionné à {host}. Autorisez les recherches en ligne ou téléchargez un dictionnaire dans les réglages du texte pour chercher hors ligne.',
  'dictionary.allowOnline': 'Autoriser la recherche en ligne',
  'dictionary.notFound': 'Aucune définition trouvée.',
  'dictionary.notFoundOffline':
    'Aucune définition dans le dictionnaire téléchargé. Activez la recherche en ligne dans les réglages du texte pour chercher aussi en ligne.',
  'dictionary.errorOffline':
    'Connectez-vous à Internet pour le chercher ou téléchargez un dictionnaire dans les réglages du texte.',
  'dictionary.errorFailed': 'Le dictionnaire est inaccessible. Réessayez plus tard.',
  'dictionary.sourceOnline': 'En ligne : {attribution} ({license})',
  'dictionary.sourceOffline': 'Hors ligne : {attribution} ({license})',
  'dictionary.settings.title': 'Dictionnaire',
  'dictionary.settings.onlineLookup': 'Chercher les mots en ligne',
  'dictionary.settings.onlineNote':
    'Désactivé tant que vous ne l’autorisez pas. Seul le mot recherché est envoyé à {host}, un service tiers.',
  'dictionary.settings.attribution': 'Données : {attribution}. Licence : {license}.',
  'dictionary.settings.offlineHeading': 'Dictionnaire hors ligne',
  'dictionary.settings.notInstalled':
    'Aucun dictionnaire téléchargé. Les recherches utilisent le dictionnaire en ligne.',
  'dictionary.settings.installed':
    '{name}, {count} entrées. Utilisé à la place de la recherche en ligne.',
  'dictionary.settings.manifestUrl': 'Adresse de téléchargement du dictionnaire (URL du manifeste)',
  'dictionary.settings.download': 'Télécharger le dictionnaire',
  'dictionary.settings.importFile': 'Importer un fichier de dictionnaire',
  'dictionary.settings.remove': 'Supprimer le dictionnaire',
  'dictionary.settings.downloading': 'Téléchargement… {size}',
  'dictionary.settings.importing': 'Importation… {count} entrées',
  'dictionary.settings.installedMessage': 'Dictionnaire prêt : {count} entrées.',
  'dictionary.settings.removedMessage': 'Dictionnaire supprimé.',
  'dictionary.settings.unavailable':
    'Les dictionnaires hors ligne ne sont pas disponibles sur cet appareil.',
  'dictionary.settings.errorManifest':
    'Cette adresse ne mène pas à un manifeste de dictionnaire Turnleaf.',
  'dictionary.settings.errorFile': 'Ce fichier n’est pas un dictionnaire Turnleaf.',
  'dictionary.settings.errorChecksum': 'Le téléchargement est endommagé. Réessayez.',
  'dictionary.settings.errorTooLarge': 'Ce dictionnaire est trop volumineux.',
  'dictionary.settings.errorNetwork':
    'Impossible de télécharger le dictionnaire. Vérifiez l’adresse et la connexion.',
  'dictionary.settings.errorUnsupported':
    'Cet appareil ne peut pas décompresser les dictionnaires. Importez plutôt un fichier .jsonl non compressé.',

  // Reader contents (TOC) panel
  'reader.toc.title': 'Sommaire',
  'reader.toc.closeAriaLabel': 'Fermer le sommaire',
  'reader.toc.empty': 'Cet EPUB ne contient pas de sommaire.',

  // Reader jump panel
  'reader.jump.title': 'Aller à une page ou un pourcentage',
  'reader.jump.closeAriaLabel': 'Fermer aller à une page ou un pourcentage',
  'reader.jump.openWithLocationAriaLabel':
    'Aller à une page ou un pourcentage, page {page} sur {total}, {percent}% terminé',
  'reader.jump.locationSummary': '{section} · Page {page} sur {total} · {percent}%',
  'reader.jump.bookProgressLabel': 'Progression du livre :',
  'reader.jump.bookProgressAriaLabel': 'Pourcentage de progression du livre',
  'reader.jump.chapterPageLabel': 'Page du chapitre (1–{max})',
  'reader.jump.goToPage': 'Aller à la page',
  'reader.jump.bookPercentLabel': 'Pourcentage du livre (0–100%)',
  'reader.jump.goToPercent': 'Aller à %',
  'reader.jump.error.positionUnavailable': 'Impossible d’ouvrir cette position du livre.',
  'reader.jump.error.pageRange': 'Entrez une page comprise entre 1 et {max}.',
  'reader.jump.error.pageUnavailable': 'Impossible d’ouvrir cette page.',
  'reader.jump.error.percentRange': 'Entrez un pourcentage compris entre 0 et 100.',

  // Reader search panel
  'reader.search.title': 'Rechercher dans ce livre',
  'reader.search.closeAriaLabel': 'Fermer la recherche dans le livre',
  'reader.search.placeholder': 'Rechercher un mot ou une phrase',
  'reader.search.searching': 'Recherche…',
  'reader.search.submit': 'Rechercher',
  'reader.search.noMatches': 'Aucun résultat trouvé.',
  'reader.search.matchesOne': '{count} résultat affiché.',
  'reader.search.matchesOther': '{count} résultats affichés.',
  'reader.search.resultsAriaLabel': 'Résultats de recherche',
  'reader.search.stillOpening': 'Le lecteur est encore en cours d’ouverture.',
  'reader.search.failed': 'La recherche n’a pas pu aboutir.',
  'reader.search.resultUnavailable':
    'Ce résultat de recherche n’est plus disponible dans l’EPUB actuel.',
  'reader.search.continueResults': 'Continuer les résultats',
  'reader.search.scanningProgress': 'Recherche dans le chapitre {current} sur {total}…',
  'reader.search.scanningProgressWithMatches':
    'Recherche dans le chapitre {current} sur {total} ({count} trouvés)…',
  'reader.search.limitWarning':
    'Jusqu’à {max} résultats sont affichés par lot. Continuez pour en charger davantage ou affinez votre recherche.',
  'reader.search.matchBarAriaLabel': 'Navigation dans les résultats de recherche',
  'reader.search.previousMatch': 'Précédent',
  'reader.search.previousMatchAriaLabel': 'Résultat de recherche précédent',
  'reader.search.nextMatch': 'Suivant',
  'reader.search.nextMatchAriaLabel': 'Résultat de recherche suivant',
  'reader.search.closeMatchBar': 'Fermer',
  'reader.search.backToResults': 'Résultats',
  'reader.search.backToResultsAriaLabel': 'Retour aux résultats de recherche',
  'reader.search.noMoreResults': 'Plus aucun résultat dans cette direction.',
  'reader.search.closeMatchBarAriaLabel': 'Fermer la barre de résultats de recherche',
  'reader.search.matchPositionInSection': '{section} · {index} sur {total}',
  'reader.search.returnLocationUnavailable':
    'La page précédant cette recherche n’est plus disponible dans l’EPUB actuel.',

  // Reader bookmarks & history panel
  'reader.bookmarks.title': 'Marque-pages et historique',
  'reader.bookmarks.closeAriaLabel': 'Fermer les marque-pages et l’historique',
  'reader.bookmarks.description':
    'Enregistrés sur cet appareil avec des emplacements EPUB. Ils ne sont pas envoyés à Kavita.',
  'reader.bookmarks.addCurrent': 'Ajouter un marque-page ici',
  'reader.bookmarks.removeCurrent': 'Retirer le marque-page de cette page',
  'reader.bookmarks.listTitle': 'Marque-pages',
  'reader.bookmarks.empty': 'Aucun marque-page pour le moment.',
  'reader.bookmarks.nameAriaLabel': 'Nom du marque-page',
  'reader.bookmarks.renameAriaLabel': 'Renommer {label}',
  'reader.bookmarks.deleteAriaLabel': 'Supprimer {label}',
  'reader.bookmarks.deleteConfirmTitle': 'Supprimer le marque-page ?',
  'reader.bookmarks.deleteConfirmBody':
    'Supprimer le marque-page « {label} » de cet appareil ? Cette action est irréversible.',
  'reader.bookmarks.deleteConfirmAction': 'Supprimer le marque-page',
  'reader.externalLink.title': 'Ouvrir le lien dans le navigateur ?',
  'reader.externalLink.body': 'Ce lien quitte le livre et ouvre {host} dans votre navigateur web.',
  'reader.externalLink.confirm': 'Ouvrir le lien',
  'reader.bookmarks.deleted': 'Marque-page « {label} » supprimé.',
  'reader.bookmarks.limitReached':
    'Vous pouvez enregistrer jusqu’à {max} marque-pages par livre. Supprimez-en un pour en ajouter un autre.',
  'reader.bookmarks.recentTitle': 'Emplacements récents',
  'reader.bookmarks.recentEmpty': 'Vos pages récentes apparaîtront ici.',
  'reader.bookmarks.currentPage': 'page actuelle',
  'reader.bookmarks.markdownHeading': 'Marque-pages pour {title}',
  'reader.bookmarks.searchLabel': 'Rechercher des marque-pages',
  'reader.bookmarks.searchPlaceholder': 'Rechercher des marque-pages, extraits ou chapitres',
  'reader.bookmarks.noMatches': 'Aucun marque-page ne correspond à vos filtres.',

  // Reader highlights & notes panel
  'reader.annotations.title': 'Surlignages et notes',
  'reader.annotations.closeAriaLabel': 'Fermer les surlignages et notes',
  'reader.annotations.description':
    'Enregistrés sur cet appareil. Choisissez un passage sur cette page ou sélectionnez du texte dans le livre pour ajouter un surlignage et une note facultative.',
  'reader.annotations.noteOptional': 'Note (facultative)',
  'reader.annotations.note': 'Note',
  'reader.annotations.saveHighlight': 'Enregistrer le surlignage',
  'reader.annotations.passageOnPage': 'Passage sur cette page',
  'reader.annotations.passageOption': 'Passage {index} : {preview}',
  'reader.annotations.savedTitle': 'Surlignages enregistrés',
  'reader.annotations.searchLabel': 'Rechercher des surlignages et notes',
  'reader.annotations.searchPlaceholder': 'Rechercher des passages, notes ou chapitres',
  'reader.annotations.sortLabel': 'Ordre de tri',
  'reader.annotations.sortReadingOrder': 'Ordre de lecture',
  'reader.annotations.sortNewest': 'Plus récents d’abord',
  'reader.annotations.chapterFilterLabel': 'Chapitre',
  'reader.annotations.allChapters': 'Tous les chapitres',
  'reader.annotations.noteFilterLabel': 'Filtre',
  'reader.annotations.filterAll': 'Tous les surlignages',
  'reader.annotations.filterWithNotes': 'Avec notes',
  'reader.annotations.filterWithoutNotes': 'Surlignages seuls',
  'reader.annotations.filteredCount': '{visible} sur {total} affichés',
  'reader.annotations.noMatches': 'Aucun surlignage ne correspond à vos filtres.',
  'reader.annotations.clearFilters': 'Effacer les filtres',
  'reader.annotations.exportMarkdown': 'Exporter en Markdown',
  'reader.annotations.exportFilteredMarkdown': 'Exporter le Markdown filtré ({count})',
  'reader.annotations.copyMarkdown': 'Copier le Markdown',
  'reader.annotations.copyFilteredMarkdown': 'Copier le Markdown filtré ({count})',
  'reader.annotations.includeBookmarks': 'Inclure les marque-pages ({count})',
  'reader.annotations.exportedMarkdown': 'Markdown exporté',
  'reader.annotations.empty': 'Aucun surlignage pour le moment.',
  'reader.annotations.editNote': 'Modifier la note',
  'reader.annotations.editNoteAriaLabel': 'Modifier la note pour {excerpt}',
  'reader.annotations.deleteHighlightAriaLabel': 'Supprimer le surlignage {excerpt}',
  'reader.annotations.deleteHighlightTitle': 'Supprimer le surlignage ?',
  'reader.annotations.deleteHighlightAndNoteTitle': 'Supprimer le surlignage et la note ?',
  'reader.annotations.deleteHighlightBody':
    'Cela supprime définitivement votre surlignage enregistré de cet appareil.',
  'reader.annotations.deleteHighlightAndNoteBody':
    'Cela supprime définitivement votre surlignage et votre note enregistrés de cet appareil.',
  'reader.annotations.deleteHighlightConfirm': 'Supprimer le surlignage',
  'reader.annotations.previewExcerpt': '« {excerpt} »',
  'reader.annotations.previewNote': 'Note : {note}',
  'reader.annotations.highlightDeleted': 'Surlignage supprimé.',
  'reader.annotations.highlightAndNoteDeleted': 'Surlignage et note supprimés.',
  'reader.annotations.highlightSaved': 'Surlignage enregistré.',
  'reader.annotations.highlightSavedTruncated':
    'Surlignage enregistré (raccourci à {max} caractères).',
  'reader.annotations.highlightAndNoteSaved': 'Surlignage et note enregistrés.',
  'reader.annotations.highlightAndNoteSavedTruncated':
    'Surlignage et note enregistrés (raccourcis à {max} caractères).',
  'reader.annotations.limitReached':
    'Vous pouvez enregistrer jusqu’à {max} surlignages par livre. Supprimez-en un pour en ajouter un autre.',
  'reader.annotations.selectionCopied': 'Texte sélectionné copié.',
  'reader.annotations.selectionCopyFailed': 'Turnleaf n’a pas pu copier la sélection.',
  'reader.annotations.markdownCopied': 'Markdown copié.',
  'reader.annotations.savedMarkdown': 'Markdown enregistré sous {filename}.',
  'reader.annotations.savedToDocuments': 'Enregistré dans Documents sous {filename}.',
  'reader.annotations.copyFallback': 'Copiez le Markdown depuis le champ ci-dessous.',
  'reader.annotations.markdownHeading': 'Notes pour {title}',
  'reader.annotations.markdownAuthor': 'Auteur : {author}',
  'reader.annotations.markdownSeries': 'Série : {series}',

  // Reader sync & errors
  'reader.sync.confirmTitle': 'Aller à la dernière position de Kavita ?',
  'reader.sync.confirmDescription':
    'Kavita possède une position de lecture différente. Déplacer le lecteur à cet endroit ?',
  'reader.sync.stayHere': 'Rester ici',
  'reader.sync.goToLatest': 'Aller à la dernière position',
  'reader.sync.synced': 'Progression de lecture synchronisée.',
  'reader.sync.failed': 'Impossible de synchroniser la progression de lecture.',
  'reader.sync.latestOpenFailed': 'Impossible d’ouvrir la dernière position de lecture Kavita.',
  'reader.error.unableToOpen': 'Impossible d’ouvrir le livre',
  'reader.error.readerProblem': 'Problème du lecteur',
  'reader.error.epubOpenFailed':
    'Impossible d’ouvrir cet EPUB. Le téléchargement est peut-être incomplet ou corrompu.',
  'reader.error.epubOpenTimedOut': 'Le délai d’ouverture de cet EPUB a expiré.',
  'reader.error.epubStartupDisplayFailed':
    'Cet EPUB n’a pas pu terminer l’affichage de sa page initiale.',
  'reader.error.epubXmlParseFailed':
    'Impossible d’afficher ce chapitre car son balisage XHTML n’est pas valide.',
  'reader.error.epubSecurityVerificationFailed':
    'Impossible d’afficher ce chapitre car il n’a pas réussi la vérification de sécurité.',
  'reader.error.epubRetryFailed':
    'Impossible d’ouvrir l’EPUB après avoir réessayé le téléchargement.',
  'reader.error.retryingDownload': 'Nouvelle tentative de téléchargement…',
  'reader.error.retryDownload': 'Réessayer le téléchargement',
  'reader.error.savedLocationUnavailable':
    'Cet emplacement enregistré n’est plus disponible dans l’EPUB actuel.',
  'reader.error.previousLocationUnavailable':
    'L’emplacement de lecture précédent n’est plus disponible dans l’EPUB actuel.',
  'reader.error.pageDisplayFailed':
    'Impossible d’afficher cette page. Essayez de rouvrir le livre.',

  // Reader illustration viewer
  'reader.imageViewer.title': 'Visionneuse d’illustrations',
  'reader.imageViewer.closeAriaLabel': 'Fermer la visionneuse d’illustrations',
  'reader.imageViewer.zoomOut': 'Zoom arrière',
  'reader.imageViewer.zoomIn': 'Zoom avant',
  'reader.imageViewer.fit': 'Ajuster',
  'reader.imageViewer.fitAriaLabel': 'Ajuster l’illustration à l’écran',
  'reader.imageViewer.actualSize': '100%',
  'reader.imageViewer.actualSizeAriaLabel': 'Afficher l’illustration à 100 % de sa taille réelle',
  'reader.imageViewer.paper': 'Papier',
  'reader.imageViewer.paperAriaLabel':
    'Papier clair en arrière-plan pour les illustrations transparentes',
  'reader.imageViewer.zoomLevel': '{percent}%',
  'reader.imageViewer.panLeft': 'Déplacer vers la gauche',
  'reader.imageViewer.panUp': 'Déplacer vers le haut',
  'reader.imageViewer.panDown': 'Déplacer vers le bas',
  'reader.imageViewer.panRight': 'Déplacer vers la droite',
  'reader.imageViewer.canvasAriaLabel': 'Zone d’illustration interactive',
  'reader.imageViewer.captionAriaLabel': 'Légende de l’illustration',
  'reader.imageViewer.keyboardHelp':
    'Utilisez plus et moins lorsque la zone d’illustration a le focus ou les boutons pour zoomer, les flèches, les boutons de déplacement ou le glissement pour déplacer l’image agrandie et Échap pour fermer.',
  'reader.imageViewer.illustrationAlt': 'Illustration du livre',

  // Book accessibility labels
  'bookLabels.byAuthor': 'par {author}',
  'bookLabels.removedFromServer': 'retiré du serveur',
  'bookLabels.updateAvailable': 'mise à jour disponible',
  'bookLabels.cancelDownloadFor': 'Annuler le téléchargement de {title}',
  'bookLabels.downloadProgressFor': 'Progression du téléchargement de {title}',
  'bookLabels.downloadInProgress': 'Téléchargement en cours',
  'bookLabels.percentDownloaded': '{percent}% téléchargé',
  'bookLabels.openBook': 'Ouvrir {title}',
  'bookLabels.downloadedForOffline': 'téléchargé pour lecture hors ligne',
  'bookLabels.percentComplete': '{percent}% terminé',
  'bookLabels.bookActionsFor': 'Actions du livre {title}',

  // Server continuity confirmation dialogs
  'continuity.differentAccount.title': 'Réinitialiser la bibliothèque locale pour ce compte ?',
  'continuity.differentAccount.body':
    'Ces identifiants appartiennent à un autre compte Kavita. La réinitialisation effacera vos livres enregistrés, téléchargements, marque-pages, surlignages, notes et progressions non synchronisées de cet appareil.',
  'continuity.incompatibleLibraries.title':
    'Réinitialiser la bibliothèque locale pour ce serveur ?',
  'continuity.incompatibleLibraries.body':
    'Les bibliothèques de livres de ce serveur ne correspondent pas à votre bibliothèque enregistrée. La réinitialisation effacera vos livres enregistrés, téléchargements, marque-pages, surlignages, notes et progressions non synchronisées de cet appareil.',
  'continuity.unverified.title':
    'Conserver votre bibliothèque enregistrée ou réinitialiser les données locales ?',
  'continuity.unverified.body':
    'Turnleaf n’a pas pu vérifier automatiquement que cette connexion utilise le même compte Kavita. Conservez votre bibliothèque enregistrée s’il s’agit du même compte, ou réinitialisez les données locales si vous changez de compte.',
  'continuity.crossOriginVerified.body':
    'Compte Kavita {username} vérifié lors du changement d’origine du serveur de {previousOrigin} vers {nextOrigin}. Conservez votre bibliothèque enregistrée si les deux adresses pointent vers le même serveur Kavita, ou réinitialisez les données locales s’il s’agit d’un serveur distinct.',
  'continuity.confirmReset.title': 'Confirmer la réinitialisation des données locales ?',
  'continuity.confirmReset.body':
    'La réinitialisation supprime définitivement les livres locaux, téléchargements, marque-pages, surlignages, notes et progressions non synchronisées de cet appareil avant de charger la nouvelle bibliothèque. Cette action est irréversible.',
  'continuity.gateDismissed.banner':
    'Les livres en ligne, le chargement des couvertures et la synchronisation de la progression restent en pause tant que vous n’avez pas vérifié cette connexion au serveur. Les livres téléchargés restent disponibles.',
  'continuity.gateDismissed.reviewAction': 'Vérifier la connexion',
  'continuity.keepAction': 'Conserver la bibliothèque',
  'continuity.keepingAction': 'Conservation…',
  'continuity.resetAction': 'Réinitialiser les données locales',
  'continuity.resettingAction': 'Réinitialisation…',
  'continuity.detail.server': 'Serveur',
  'continuity.detail.account': 'Compte Kavita',
  'continuity.detail.accountUnverified': 'Non vérifié',
  'continuity.detail.libraries': 'Bibliothèques',
  'continuity.detail.localData': 'Sur cet appareil',
  'continuity.detail.booksOne': '{count} livre enregistré',
  'continuity.detail.booksOther': '{count} livres enregistrés',
  'continuity.detail.downloadsOne': '{count} téléchargement',
  'continuity.detail.downloadsOther': '{count} téléchargements',
  'continuity.detail.pendingSyncOne': '{count} synchronisation en attente',
  'continuity.detail.pendingSyncOther': '{count} synchronisations en attente',
  'notesBackup.scopeHeading': 'Inclure dans la sauvegarde et la restauration',
  'notesBackup.scopeNotesLabel': 'Notes de lecture et progression',
  'notesBackup.scopeNotesHint': 'Marque-pages, surlignages, annotations et positions',
  'notesBackup.scopePreferencesLabel': 'Préférences du lecteur et de l’app',
  'notesBackup.scopePreferencesHint':
    'Typographie et réglages matériels, thème, langue, vue de bibliothèque',
  'notesBackup.restoredPreferencesOnly': 'Paramètres du lecteur et préférences de l’app restaurés.',
  'notesBackup.restoredBooksAndPreferencesOne':
    '{count} livre, paramètres du lecteur et préférences de l’app restaurés.',
  'notesBackup.restoredBooksAndPreferencesOther':
    '{count} livres, paramètres du lecteur et préférences de l’app restaurés.',
  'notesBackup.restoredBooksAndPreferencesWithSkippedOne':
    '{count} livre, paramètres du lecteur et préférences de l’app restaurés ({skipped} non synchronisés ignorés).',
  'notesBackup.restoredBooksAndPreferencesWithSkippedOther':
    '{count} livres, paramètres du lecteur et préférences de l’app restaurés ({skipped} non synchronisés ignorés).',
  'notesBackup.summaryPreferencesIncluded':
    'Paramètres du lecteur et préférences de l’app restaurés.',
  'notesBackup.summaryPreferencesOnlyHeading': 'Préférences du lecteur et de l’app restaurées',
};
