import type { PartialMessages } from './en';

export const es: PartialMessages = {
  'settings.notesBackupTitle': 'Copia de seguridad de notas y progreso',
  'settings.notesBackupDescription':
    'Guarda marcadores, resaltados, notas y posiciones de lectura locales en una copia JSON, o exporta las notas como Markdown.',
  'notesBackup.exportJsonBackup': 'Exportar copia JSON',
  'notesBackup.exportMarkdown': 'Exportar Markdown',
  'notesBackup.exportBackupFirst': 'Exportar copia primero',
  'notesBackup.exportingBackup': 'Exportando…',
  'notesBackup.markdownHeading': 'Notas de lectura',
  'notesBackup.copyJsonBackup': 'Copiar copia JSON',
  'notesBackup.restoreJsonBackup': 'Restaurar copia JSON',
  'notesBackup.pasteJsonBackup': 'Pegar copia JSON',
  'notesBackup.hidePasteRestore': 'Ocultar restauración de JSON pegado',
  'notesBackup.pasteJsonLabel': 'Pegar JSON de notas de lectura de Turnleaf',
  'notesBackup.pasteJsonHint':
    'Pega un objeto JSON de copia de Turnleaf versión 2 o 3 exportado desde este servidor Kavita (con serverFingerprint y books).',
  'notesBackup.restorePastedJson': 'Restaurar JSON pegado',
  'notesBackup.exportedReadingNotes': 'Notas de lectura exportadas',
  'notesBackup.selectAll': 'Seleccionar todo',
  'notesBackup.copied': 'Se copió el JSON de las notas de lectura al portapapeles.',
  'notesBackup.markdownCopied': 'Se copió el Markdown de las notas de lectura al portapapeles.',
  'notesBackup.downloaded': 'Se descargó la copia JSON de las notas de lectura.',
  'notesBackup.downloadedMarkdown': 'Se descargó el Markdown de las notas de lectura.',
  'notesBackup.savedJson': 'Se guardó la copia JSON de las notas de lectura como {filename}.',
  'notesBackup.savedMarkdown': 'Se guardó el Markdown de las notas de lectura como {filename}.',
  'notesBackup.copyFallback':
    'El portapapeles no está disponible. Selecciona y copia el texto del campo siguiente.',
  'notesBackup.emptyLibrary': 'Aún no hay marcadores ni resaltados guardados para exportar.',
  'notesBackup.emptyBackup': 'El archivo de copia no contiene marcadores ni resaltados.',
  'notesBackup.restoredOne': 'Se restauraron marcadores y notas de {count} libro.',
  'notesBackup.restoredOther': 'Se restauraron marcadores y notas de {count} libros.',
  'notesBackup.restoredWithSkippedOne':
    'Se restauraron marcadores y notas de {count} libro ({skipped} sin sincronizar omitidos).',
  'notesBackup.restoredWithSkippedOther':
    'Se restauraron marcadores y notas de {count} libros ({skipped} sin sincronizar omitidos).',
  'notesBackup.summaryHeadingBooksOnlyOne': 'Se restauró {count} libro',
  'notesBackup.summaryHeadingBooksOnlyOther': 'Se restauraron {count} libros',
  'notesBackup.summaryHeadingWithPositionsOneBookOnePos':
    'Se restauró {books} libro y {positions} posición de lectura',
  'notesBackup.summaryHeadingWithPositionsOneBookOtherPos':
    'Se restauró {books} libro y {positions} posiciones de lectura',
  'notesBackup.summaryHeadingWithPositionsOtherBookOnePos':
    'Se restauraron {books} libros y {positions} posición de lectura',
  'notesBackup.summaryHeadingWithPositionsOtherBookOtherPos':
    'Se restauraron {books} libros y {positions} posiciones de lectura',
  'notesBackup.summarySkippedOne': '{count} entrada omitida',
  'notesBackup.summarySkippedOther': '{count} entradas omitidas',
  'notesBackup.summaryNoteCountOne': '{count} nota',
  'notesBackup.summaryNoteCountOther': '{count} notas',
  'notesBackup.summaryMoreBooks': '+{count} más',
  'notesBackup.confirmMismatchTitle': '¿Restaurar copia de otro servidor o cuenta?',
  'notesBackup.confirmMismatchBody':
    'Esta copia se exportó desde otra cuenta o dirección de servidor de Kavita. Los libros coincidentes de tu biblioteca actual aún se pueden restaurar.',
  'notesBackup.confirmMismatchAction': 'Restaurar libros coincidentes',
  'notesBackup.readFailed': 'Turnleaf no pudo leer los marcadores y notas guardados.',
  'notesBackup.restoreFailed': 'Turnleaf no pudo restaurar la copia de las notas de lectura.',
  'notesBackup.fileReadFailed': 'No se pudo leer el archivo de copia seleccionado.',
  'notesBackup.exportFailed': 'No se pudo guardar el archivo exportado. Inténtalo de nuevo.',
  'notesBackup.error.tooLarge':
    'El archivo de copia es demasiado grande para importarlo de forma segura.',
  'notesBackup.error.invalidJson': 'El archivo de copia no contiene JSON válido.',
  'notesBackup.error.notObject':
    'El archivo no contiene un objeto de copia de notas de lectura de Turnleaf.',
  'notesBackup.error.unsupportedFormat':
    'Formato no compatible. Selecciona una copia JSON de notas de lectura de Turnleaf.',
  'notesBackup.error.missingBooks': 'Falta la lista de libros en el archivo de copia.',
  'notesBackup.error.tooManyBooks': 'El archivo de copia contiene demasiados libros.',
  'notesBackup.error.invalidBookEntry':
    'El archivo de copia contiene una entrada de libro no válida.',
  'notesBackup.error.invalidBookId':
    'El archivo de copia contiene un identificador de libro no válido.',
  'notesBackup.error.bookmarksNotArray': 'Los marcadores de "{bookId}" deben ser una matriz JSON.',
  'notesBackup.error.annotationsNotArray':
    'Las anotaciones de "{bookId}" deben ser una matriz JSON.',
  'notesBackup.error.tooManyBookmarks': 'La copia contiene demasiados marcadores para "{bookId}".',
  'notesBackup.error.tooManyAnnotations':
    'La copia contiene demasiadas anotaciones para "{bookId}".',
  'notesBackup.error.invalidServerFingerprint':
    'El archivo de copia no incluye una identidad de servidor válida.',
  'notesBackup.error.serverIdentityUnavailable':
    'Turnleaf no pudo verificar la identidad del servidor guardado. Vuelve a conectarte e inténtalo de nuevo.',
  'notesBackup.error.serverMismatch':
    'Esta copia pertenece a otro servidor o cuenta de Kavita. No se modificó ninguna nota.',
  'notesBackup.error.noMatchingBooks': 'Esta copia no contiene notas para el servidor conectado.',
  'notesBackup.error.noSyncedMatchingBooks':
    'Se omitieron {skipped} libros sin sincronizar de la copia. Sincroniza tu biblioteca e inténtalo de nuevo.',

  // Common actions
  'common.cancel': 'Cancelar',
  'common.close': 'Cerrar',
  'common.save': 'Guardar',
  'common.delete': 'Eliminar',
  'common.dismiss': 'Descartar',
  'common.retry': 'Reintentar',
  'common.back': 'Volver',
  'common.system': 'Sistema',
  'common.light': 'Claro',
  'common.dark': 'Oscuro',
  'common.eink': 'Tinta electrónica',
  'common.opensInNewTab': '(se abre en una nueva pestaña)',
  'confirm.errorFailed': 'No se pudo completar la acción. Inténtalo de nuevo.',

  // App shell, startup & release banner
  'app.openingAriaLabel': 'Abriendo Turnleaf',
  'app.setupToolbarAriaLabel': 'Apariencia e idioma de configuración',
  'app.openingLibrary': 'Abriendo tu biblioteca…',
  'app.startupErrorTitle': 'No se puede abrir Turnleaf',
  'app.updateAvailable': 'Actualización disponible',
  'app.updateFoundAtStartup': 'Se encontró una versión más reciente en GitHub al iniciar.',
  'app.updateFoundManual': 'Hay una versión más reciente disponible en GitHub.',
  'app.downloadApk': 'Descargar APK',
  'app.releaseNotes': 'Notas de la versión',
  'app.releasePublishedOn': 'Publicado el {date}',
  'app.releaseApkSize': 'APK de {size} MB',
  'app.enterAuthKey': 'Introducir clave de autenticación',
  'app.resetLocalData': 'Restablecer datos locales',
  'app.resetLocalDataConfirmTitle': '¿Restablecer los datos locales?',
  'app.resetting': 'Restableciendo…',
  'app.resetLocalDataConfirm':
    '¿Restablecer los datos locales? Esto borra el progreso de lectura, los marcadores, los resaltados, las notas, la configuración y los datos del servidor guardados. Los archivos EPUB descargados válidos permanecen en este dispositivo y se reconectan tras sincronizar la biblioteca.',
  'app.error.credentialReadFailed':
    'Turnleaf no pudo leer la clave de Kavita guardada. Reintenta o vuelve a introducir la clave.',
  'app.error.databaseOpenFailed':
    'Turnleaf no pudo abrir sus datos locales. Reintenta primero; restablecer es el último recurso y borra el progreso de lectura y la configuración guardados.',
  'app.error.databaseResetFailed':
    'No se pudieron restablecer los datos locales. Tus archivos EPUB descargados se mantuvieron; inténtalo de nuevo o reinstala la aplicación.',
  'app.error.viewLoadFailed':
    'Turnleaf no pudo cargar esta pantalla. Reintenta o vuelve a cargar la aplicación.',

  // Onboarding & reconnect
  'onboarding.defaultLibraryName': 'Libros',
  'onboarding.titleReconnect': 'Reconectar con Kavita',
  'onboarding.titleWelcomeLine1': 'Tus libros,',
  'onboarding.titleWelcomeLine2': 'siempre a mano.',
  'onboarding.subtitleReconnectNewAddress':
    'Introduce una nueva clave de autenticación para la dirección del servidor de abajo para volver a abrir tu biblioteca guardada.',
  'onboarding.subtitleReconnectSaved':
    'Introduce una nueva clave de autenticación para {baseUrl} para volver a abrir tu biblioteca guardada.',
  'onboarding.subtitleWelcome':
    'Conéctate directamente a Kavita. Descarga libros EPUB y mantén tu punto de lectura en todos tus dispositivos.',
  'onboarding.serverAddressLabel': 'Dirección del servidor Kavita',
  'onboarding.newServerAddressLabel': 'Nueva dirección del servidor Kavita',
  'onboarding.allowHttp':
    'Permitir HTTP sin cifrar. Cualquier persona en esta red podría observar tu tráfico de lectura y tu clave de autenticación.',
  'onboarding.useSavedAddress': 'Usar dirección guardada',
  'onboarding.changeServerAddress': 'Cambiar dirección del servidor',
  'onboarding.changeAddressNote':
    'Usa esto solo cuando la nueva dirección apunte al mismo servidor y bibliotecas de Kavita.',
  'onboarding.authKeyLabel': 'Clave de autenticación',
  'onboarding.showKey': 'Mostrar clave',
  'onboarding.hideKey': 'Ocultar clave',
  'onboarding.authKeyHelp':
    'Créala en Kavita para una cuenta dedicada sin permisos de administrador para limitar el riesgo del servidor si se filtra una clave. Puedes cambiar entre tus bibliotecas de libros y novelas ligeras desde la vista de biblioteca.',
  'onboarding.libraryNameLabel': 'Nombre de la biblioteca',
  'onboarding.optional': 'Opcional',
  'onboarding.testingConnection': 'Probando conexión…',
  'onboarding.connectButton': 'Conectar con Kavita',
  'onboarding.reconnectButton': 'Reconectar con Kavita',
  'onboarding.gettingStartedTitle': 'Primeros pasos',
  'onboarding.step1Lead': '1. Conecta.',
  'onboarding.step1Body': 'Turnleaf comprueba la dirección y la clave antes de guardarlas.',
  'onboarding.step2Lead': '2. Descarga.',
  'onboarding.step2Body': 'Usa la acción de descarga de un libro para tener el EPUB sin conexión.',
  'onboarding.step3Lead': '3. Continúa.',
  'onboarding.step3Body':
    'Tu posición de lectura se guarda localmente y se sincroniza cuando Kavita está disponible.',
  'onboarding.error.acceptHttp': 'Confirma que aceptas una conexión HTTP sin cifrar.',
  'onboarding.error.missingAuthKey': 'Introduce una clave de autenticación de Kavita.',
  'onboarding.error.noBookLibraries':
    'Esta cuenta no tiene bibliotecas de libros ni novelas ligeras. No se admiten otros tipos de contenido.',
  'onboarding.error.apiNotFound404':
    'No se encontró la API de Kavita en esta dirección (404). Comprueba la dirección del servidor o la subruta del proxy inverso, o pega tu URL OPDS de Kavita.',
  'onboarding.error.reconnectSaveFailed':
    'La nueva dirección funcionó, pero no se pudo guardar la configuración local. Se conservaron la conexión y la clave guardadas; reintenta reconectar.',
  'onboarding.error.reconnectCleanupFailed':
    'La nueva dirección funcionó, pero no se pudo guardar la configuración local ni limpiar la nueva clave. Se conservó la conexión guardada; reintenta reconectar.',
  'onboarding.error.setupSaveFailed':
    'La conexión funcionó, pero no se pudo guardar la configuración local. No se conservó ninguna clave; inténtalo de nuevo.',
  'onboarding.error.setupCleanupFailed':
    'La conexión funcionó, pero no se pudo guardar la configuración local ni limpiar la clave. Reintenta la configuración o elimina el servidor desde Ajustes.',
  'onboarding.error.setupFailed': 'Turnleaf no pudo completar la configuración.',
  'onboarding.error.emptyServerUrl': 'Introduce la dirección de tu servidor Kavita.',
  'onboarding.error.invalidServerUrl': 'Introduce una URL de servidor Kavita HTTP o HTTPS válida.',
  'onboarding.error.serverUrlCredentialsOrQuery':
    'Elimina las credenciales y los parámetros de consulta de la dirección del servidor.',
  'onboarding.error.credentialSaveFailed':
    'Turnleaf no pudo guardar la clave de Kavita en el almacenamiento seguro.',
  'kavita.error.authRejected': 'Kavita rechazó esta clave de autenticación.',
  'kavita.error.network':
    'No se pudo conectar con el servidor Kavita. Comprueba la dirección y tu conexión de red.',
  'kavita.error.serverStatus': 'Kavita devolvió HTTP {status}.',
  'kavita.error.server': 'Kavita devolvió un error del servidor.',
  'kavita.error.invalidResponse': 'Kavita devolvió una respuesta inesperada.',
  'kavita.error.redirectHttpsToHttp':
    'Kavita redirigió de HTTPS a HTTP no seguro. Comprueba la configuración del proxy del servidor.',
  'kavita.error.redirectHttpToHttps':
    'Kavita redirigió de HTTP a HTTPS. Actualiza la dirección guardada a su dirección HTTPS final.',
  'kavita.error.redirectDifferentServer':
    'Kavita redirigió a un servidor diferente. Actualiza la dirección guardada a su dirección final.',
  'kavita.error.redirectOpaque':
    'Kavita redirigió, pero el navegador no pudo verificar el destino de forma segura. Actualiza la dirección guardada a la dirección final de Kavita.',
  'kavita.error.redirectUnsupportedStatus':
    'Kavita devolvió un tipo de redirección que Turnleaf no puede seguir. Actualiza la dirección guardada a la dirección final de la API.',
  'kavita.error.redirectMissingLocation': 'Kavita redirigió sin una dirección de destino.',
  'kavita.error.redirectInvalidLocation': 'Kavita devolvió una dirección de redirección no válida.',
  'kavita.error.redirectPostMethodChanged':
    'Kavita redirigió una solicitud POST con un estado que cambia su método. Actualiza la dirección guardada a la dirección final de la API.',
  'kavita.error.redirectTooMany':
    'Kavita redirigió demasiadas veces. Comprueba la dirección del servidor guardada.',
  'kavita.error.redirectLoop':
    'Kavita redirigió en bucle. Comprueba la dirección del servidor guardada.',

  // Diagnostics panel
  'diagnostics.title': 'Diagnóstico',
  'diagnostics.compactTitle': 'Diagnóstico ({count})',
  'diagnostics.compactNote': 'Excluye la dirección del servidor, la clave y los títulos de libros.',
  'diagnostics.description':
    'Copia o descarga los detalles recientes de inicio, conexión y descarga de libros. El registro incluye rutas de API, estados HTTP y categorías de error, y permanece en almacenamiento privado hasta que lo borres. Revísalo antes de compartirlo.',
  'diagnostics.copy': 'Copiar diagnóstico',
  'diagnostics.download': 'Descargar registro',
  'diagnostics.view': 'Ver diagnóstico',
  'diagnostics.hide': 'Ocultar diagnóstico',
  'diagnostics.clear': 'Borrar diagnóstico',
  'diagnostics.manualCopyHint':
    'Si no puedes copiar o descargar, selecciona todo el texto de abajo y cópialo manualmente.',
  'diagnostics.logAriaLabel': 'Registro de diagnóstico de Turnleaf',
  'diagnostics.selectAll': 'Seleccionar todo el texto',
  'diagnostics.copied': 'Diagnóstico copiado. Revísalo antes de compartirlo.',
  'diagnostics.copyUnavailable':
    'No se puede copiar aquí. Abre el registro de abajo para seleccionarlo y copiarlo, o descárgalo.',
  'diagnostics.savedToDocuments': 'Guardado como {filename}. Revísalo antes de compartirlo.',
  'diagnostics.downloadReviewHint':
    'Revisa el registro antes de compartirlo. Si el archivo no se descargó, selecciónalo y cópialo abajo.',
  'diagnostics.downloadUnavailable':
    'La descarga no está disponible aquí. Selecciona todo el texto de abajo para copiar el registro manualmente.',
  'diagnostics.exportFailed':
    'No se pudo guardar el registro de diagnóstico. Intenta descargarlo de nuevo.',
  'diagnostics.cleared': 'Diagnóstico borrado.',

  // Library header, search, filters & views
  'library.skipToSearch': 'Ir a la búsqueda de la biblioteca',
  'library.skipToBooks': 'Ir a los libros de la biblioteca',
  'library.openingReader': 'Abriendo lector…',
  'library.readerLoadError':
    'Turnleaf no pudo cargar el lector. Recarga la aplicación para intentarlo de nuevo.',
  'library.backToLibrary': 'Volver a la biblioteca',
  'library.refreshing': 'Actualizando biblioteca',
  'library.booksCount': '{visible} de {total} libros',
  'library.booksCountSentence': '{visible} de {total} libros.',
  'library.openSettingsAriaLabel': 'Abrir ajustes',
  'library.settingsTitle': 'Ajustes',
  'library.refreshLibraryAriaLabel': 'Actualizar biblioteca',
  'library.refreshTitle': 'Actualizar',
  'library.continueReadingNextVolume': 'Seguir leyendo · Siguiente volumen',
  'library.continueReadingNextPart': 'Seguir leyendo · Siguiente parte',
  'library.continueReadingNextInList': 'Seguir leyendo · Siguiente en la lista',
  'library.downloadToResumeSuffix': '· Descargar para continuar',
  'library.unavailableOfflineSuffix': '· No disponible sin conexión',
  'library.continueReading': 'Seguir leyendo',
  'library.unknownAuthor': 'Autor desconocido',
  'library.complete': 'completado',
  'library.completeRemovedFromServer': 'completado, eliminado del servidor',
  'library.searchLabel': 'Buscar en tu biblioteca',
  'library.searchPlaceholder': 'Buscar libros o autores',
  'library.clearSearch': 'Borrar búsqueda',
  'library.filtersAriaLabel': 'Filtros de biblioteca',
  'library.downloadedShort': 'Descargados',
  'library.downloadedOnly': 'Solo descargados',
  'library.readingStatus': 'Estado de lectura',
  'library.chipReadingStatus': 'Estado: {status}',
  'library.readingStatusNotCompleted': 'No completados',
  'library.readingStatusAll': 'Todos',
  'library.readingStatusUnread': 'Sin leer',
  'library.readingStatusInProgress': 'En curso',
  'library.readingStatusCompleted': 'Completados',
  'library.showFilters': 'Mostrar filtros de biblioteca',
  'library.hideFilters': 'Ocultar filtros de biblioteca',
  'library.moreFiltersTooltip': 'Más filtros y ordenación',
  'library.clearFiltersAriaLabel': 'Borrar filtros de biblioteca',
  'library.clearFiltersTooltip': 'Borrar filtros',
  'library.moreFiltersTitle': 'Más filtros',
  'library.filtersActive': 'Filtros activos',
  'library.sortOrder': 'Orden',
  'library.sortTitle': 'Título',
  'library.sortAuthor': 'Autor',
  'library.sortRecent': 'Leídos recientemente',
  'library.sortAdded': 'Añadidos recientemente',
  'library.sortSize': 'Tamaño de archivo',
  'library.sortRating': 'Valoración',
  'library.ratingBadge': 'Valorado con {rating} de 5',
  'library.sortSequence': 'Orden de la lista de lectura',
  'library.shelvesAriaLabel': 'Estantes de la biblioteca',
  'library.shelfAll': 'Todos los libros',
  'library.shelfWantToRead': 'Quiero leer',
  'library.shelfHighlights': 'Resaltados',
  'library.highlightsSearchPlaceholder': 'Buscar resaltados y notas',
  'library.highlightsFiltersAriaLabel': 'Filtros de resaltados',
  'library.highlightsBookFilterAriaLabel': 'Filtrar resaltados por libro',
  'library.highlightsWithNotes': 'Con notas',
  'library.highlightsCount': '{visible} de {total} resaltados',
  'library.loadingHighlights': 'Cargando resaltados…',
  'library.highlightsLoadFailed': 'No se pudieron cargar los resaltados guardados.',
  'library.retryLoadHighlights': 'Intentar de nuevo',
  'library.noHighlightsYet': 'Todavía no hay resaltados guardados.',
  'library.noHighlightsMatch': 'Ningún resaltado coincide con tu búsqueda o filtros.',
  'library.clearHighlightFilters': 'Limpiar filtros de resaltados',
  'library.openInBook': 'Abrir en el libro',
  'library.openHighlightInBookAriaLabel': 'Abrir resaltado en {title}',
  'library.highlightOfflineUnavailable': 'No disponible sin conexión · Libro no descargado',
  'library.highlightRemovedUnavailable': 'No disponible en Kavita · Libro no descargado',
  'library.shelfReadingListLabel': 'Lista: {title}',
  'library.shelfCollectionLabel': 'Colección: {title}',
  'library.fallbackLibraryName': 'Biblioteca {id}',
  'library.moreShelvesAriaLabel': 'Más estantes de la biblioteca',
  'library.moreShelvesPlaceholder': 'Más estantes ({count})',
  'library.author': 'Autor',
  'library.allAuthors': 'Todos los autores',
  'library.series': 'Serie',
  'library.allSeries': 'Todas las series',
  'library.genre': 'Género',
  'library.allGenres': 'Todos los géneros',
  'library.tag': 'Etiqueta',
  'library.allTags': 'Todas las etiquetas',
  'library.clearAuthorChipAriaLabel': 'Autor: {author}, borrar filtro',
  'library.clearSeriesChipAriaLabel': 'Serie: {series}, borrar filtro',
  'library.clearGenreChipAriaLabel': 'Género: {genre}, borrar filtro',
  'library.clearTagChipAriaLabel': 'Etiqueta: {tag}, borrar filtro',
  'library.clearFilterValue': 'Borrar filtro de {label}',
  'library.filterSelectedAnnouncement': '{label}: {value}',
  'library.filterMatchesShown': '{shown} opciones disponibles.',
  'library.filterMatchesTruncated': 'Mostrando {shown} de {total} opciones. Escribe para acotar.',
  'library.filterNoMatches': 'No hay opciones coincidentes.',
  'library.activeFiltersAriaLabel': 'Filtros activos',
  'library.activeFiltersCountNone': 'Sin filtros activos.',
  'library.activeFiltersCountOne': '{count} filtro activo.',
  'library.activeFiltersCountOther': '{count} filtros activos.',
  'library.chipShelf': 'Estante: {shelf}',
  'library.removeShelfFilter': 'Quitar filtro de estante: {shelf}',
  'library.chipSort': 'Orden: {sort}',
  'library.removeSortFilter': 'Quitar orden: {sort}',
  'library.chipAuthor': 'Autor: {author}',
  'library.chipSeries': 'Serie: {series}',
  'library.chipGenre': 'Género: {genre}',
  'library.chipTag': 'Etiqueta: {tag}',
  'library.viewAriaLabel': 'Vista de biblioteca',
  'library.viewGrid': 'Cuadrícula',
  'library.viewList': 'Lista',
  'library.booksSectionAriaLabel': 'Libros',
  'library.removedFromServer': 'Eliminado del servidor',
  'library.updateAvailable': 'Actualización disponible',
  'library.unavailableSavedOffline': 'No disponible en Kavita · Guardado sin conexión',
  'library.unavailableNotesSaved': 'No disponible en Kavita · Notas guardadas',
  'library.readingProgressFor': 'Progreso de lectura de {title}',
  'library.percentComplete': '{percent}% completado',
  'library.moreActions': 'Más acciones',

  // Library states & banners
  'library.openingSavedLibrary': 'Abriendo tu biblioteca guardada…',
  'library.noEpubBooks': 'No se encontraron libros EPUB.',
  'library.refreshingButton': 'Actualizando…',
  'library.refreshLibraryButton': 'Actualizar biblioteca',
  'library.noBooksMatch': 'Ningún libro coincide con tu búsqueda.',
  'library.noBooksInShelf': 'No hay libros en {shelf}.',
  'library.noBooksMatchFilters': 'Ningún libro coincide con los filtros activos: {filters}.',
  'library.showAllBooks': 'Mostrar todos los libros',
  'library.clearActiveFilters': 'Borrar filtros',
  'library.clearSearchAndFilters': 'Borrar búsqueda y filtros',
  'library.openingDownloadedBook': 'Abriendo libro descargado…',
  'library.openOffline': 'Abrir sin conexión',
  'library.downloadProgressFallback': 'Progreso de descarga del libro',
  'library.cleaningUp': 'Limpiando…',
  'library.manageStorage': 'Gestionar almacenamiento',
  'library.retryCleanup': 'Reintentar limpieza',
  'library.retryDownload': 'Reintentar descarga',
  'library.syncFailedOne': '{count} actualización de progreso falló y sigue en cola.',
  'library.syncFailedOther': '{count} actualizaciones de progreso fallaron y siguen en cola.',
  'library.syncPendingOne': '{count} actualización de progreso esperando sincronización.',
  'library.syncPendingOther': '{count} actualizaciones de progreso esperando sincronización.',
  'library.lastError': 'Último error: {error}',
  'library.syncErrorHint':
    'Comprueba tu conexión con Kavita o abre Ajustes para copiar el diagnóstico.',
  'library.retrying': 'Reintentando…',
  'library.retrySync': 'Reintentar sincronización',
  'library.conflictPausedOne': 'Un conflicto de lectura pausó la sincronización de {title}.',
  'library.conflictPausedOther':
    '{count} libros tienen conflictos de lectura que pausan la sincronización.',
  'library.conflictPositions':
    'Este dispositivo está en {localPercent}% y Kavita está en {remotePercent}%. Elige dónde continuar.',
  'library.conflictChooseWhere': 'Elige dónde continuar.',
  'library.reviewConflict': 'Revisar conflicto',
  'library.conflictBadge': 'Conflicto',
  'library.conflictChooseBook': 'Elige un libro para revisar su posición de lectura.',
  'library.reviewConflictShort': 'Revisar',
  'library.reviewConflictForBook': 'Revisar conflicto de {title}',
  'library.conflictBadgeAriaLabel': 'Conflicto: revisar {title}',
  'library.msg.conflictReviewOffline':
    'No se pudo cargar el progreso de Kavita sin conexión. Conéctate a Kavita e inténtalo de nuevo.',
  'library.msg.conflictReviewFailed':
    'No se pudo cargar el progreso de Kavita en este momento. Comprueba tu conexión e inténtalo de nuevo.',
  'library.msg.syncConflictPaused':
    'Un conflicto de lectura pausó la sincronización. Revisa el conflicto para elegir dónde continuar.',

  // Library status & error messages
  'library.msg.offlineShowingSaved': 'Sin conexión de red. Mostrando tu biblioteca guardada.',
  'library.msg.offlineConnectToLoad':
    'Sin conexión de red. Conéctate a Kavita para cargar tu biblioteca.',
  'library.msg.showingSaved': 'Mostrando tu biblioteca guardada.',
  'library.msg.noSavedBooksYet': 'Todavía no hay libros guardados.',
  'library.msg.syncOffline':
    'Sin conexión. El progreso de lectura se sincronizará cuando Kavita esté disponible.',
  'library.msg.progressSynced': 'Progreso de lectura sincronizado.',
  'library.msg.syncAuthRejected':
    'Kavita rechazó la clave guardada. Actualízala en Ajustes para sincronizar el progreso.',
  'library.msg.syncWaiting':
    'Parte del progreso de lectura está pendiente de sincronizar. Reintenta cuando Kavita esté disponible.',
  'library.msg.bookReadyOffline': '{title} está listo sin conexión.',
  'library.msg.refreshedCanRetry':
    'Estado de la biblioteca actualizado. Puedes reintentar la descarga.',
  'library.msg.incompleteDetails':
    'Kavita devolvió algunos detalles incompletos. Se actualizaron los libros disponibles y se conservaron los guardados. Abre Ajustes para copiar el diagnóstico si faltan libros.',
  'library.msg.refreshAuthRejected':
    'Kavita rechazó la clave guardada. Actualízala en Ajustes. {savedBooks}',
  'library.msg.refreshInvalidUrl':
    'La URL guardada del servidor Kavita no es válida. Actualízala en Ajustes. {savedBooks}',
  'library.msg.refreshNetworkFailed': 'No se pudo conectar con el servidor Kavita. {savedBooks}',
  'library.msg.refreshHttpStatus': 'Kavita devolvió HTTP {status} al actualizar. {savedBooks}',
  'library.msg.refreshInvalidResponse':
    'Kavita devolvió una respuesta de catálogo inesperada. Abre Ajustes para copiar el diagnóstico. {savedBooks}',
  'library.msg.refreshFailed': 'No se pudo actualizar la biblioteca de Kavita. {savedBooks}',
  'library.msg.downloadBusy':
    'Ya hay un libro descargándose o limpiándose. Inténtalo de nuevo cuando termine.',
  'library.msg.downloadOffline':
    'Sin conexión de red. Conéctate a Kavita para descargar este libro.',
  'library.msg.downloadCancelled': 'Descarga de {title} cancelada.',
  'library.msg.downloadingBook': 'Descargando {title}…',
  'library.msg.downloadAuthRejected':
    'Kavita rechazó la autenticación para esta descarga. Comprueba tu clave de API.',
  'library.msg.downloadDenied':
    'Kavita denegó la descarga. Comprueba los permisos de descarga de tu cuenta.',
  'library.msg.downloadInvalidUrl': 'La URL de descarga de Kavita no es válida.',
  'library.msg.downloadHttpStatus': 'Kavita devolvió HTTP {status} durante la descarga.',
  'library.msg.downloadConnectionFailed':
    'Turnleaf no pudo conectarse a Kavita para descargar este libro.',
  'library.msg.downloadInvalidResponse':
    'Kavita devolvió una respuesta inesperada durante la descarga.',
  'library.msg.downloadValidationFailed': 'El archivo descargado no es un archivo EPUB válido.',
  'library.msg.downloadTransferFailed': 'Error en la transferencia del archivo.',
  'library.msg.downloadSaveFailed': 'Turnleaf no pudo guardar el libro en este dispositivo.',
  'library.msg.downloadStorageFull':
    'No hay suficiente espacio de almacenamiento en este dispositivo para guardar este libro. Libera espacio e inténtalo de nuevo.',
  'library.msg.downloadCleanupFailed':
    'Turnleaf no pudo guardar el libro ni eliminar su archivo local. Reintenta la limpieza.',
  'library.msg.downloadStatusUnconfirmed':
    'La descarga terminó, pero no se pudo comprobar su estado guardado. Actualiza antes de reintentar.',
  'library.msg.openSettingsForDiagnostics': 'Abre Ajustes para copiar el diagnóstico.',
  'library.msg.removingLeftover': 'Eliminando el archivo local sobrante…',
  'library.msg.leftoverRemoved':
    'Se eliminó el archivo local sobrante. Puedes reintentar la descarga.',
  'library.msg.leftoverRemoveFailed':
    'Turnleaf todavía no pudo eliminar el archivo local. Reintenta la limpieza más tarde.',
  'library.msg.removeBusy':
    'Espera a que termine la descarga o limpieza actual antes de eliminar un libro.',
  'library.msg.storageError': 'error de almacenamiento',
  'library.msg.removeStatusFailed':
    'Se eliminó el archivo de {title}, pero Turnleaf no pudo actualizar su estado guardado. Intenta eliminarlo de nuevo.',
  'library.msg.removeFailed': 'No se pudo eliminar {title}: {detail}',
  'library.msg.openReadFailed':
    'Turnleaf no pudo leer el libro descargado. El archivo se conservó. Intenta abrirlo de nuevo.',
  'library.msg.openProgressFailed':
    'Turnleaf no pudo cargar la posición de lectura guardada. Intenta abrir el libro de nuevo.',
  'library.msg.downloadedFileMissingOffline':
    'Falta el archivo descargado. Conéctate a Kavita para descargarlo de nuevo.',
  'library.msg.downloadedFileMissing': 'Falta el archivo descargado. Descárgalo de nuevo.',
  'library.msg.savedPositionChangedReopen':
    'La posición de lectura guardada cambió. Abre el libro de nuevo.',
  'library.msg.saveRemotePositionFailed':
    'Turnleaf no pudo guardar la posición de lectura de Kavita. Abre el libro de nuevo.',
  'library.msg.bookUnavailableFromKavita': 'Este libro no está disponible en Kavita ahora mismo.',
  'library.msg.removedNotesRetained':
    '{title} ya no está disponible en Kavita, por lo que no se puede descargar su EPUB. Los marcadores y notas locales siguen guardados en este dispositivo.',
  'library.msg.couldNotDownloadBook': 'Turnleaf no pudo descargar este libro.',
  'library.msg.kavitaUnavailableSavedHere':
    'Kavita no está disponible. Tu posición de lectura se guardó aquí.',
  'library.msg.progressWaitingToUpload':
    'El progreso de lectura está guardado aquí y sigue pendiente de subir.',
  'library.msg.newerPositionSavedHere':
    'Hay una posición más reciente guardada aquí. Sincroniza de nuevo para subirla.',
  'library.msg.savedPositionChangedResync':
    'La posición de lectura guardada cambió. Sincroniza de nuevo para reintentar.',
  'library.msg.markedAsRead': '{title} marcado como leído.',
  'library.msg.addedToWantToRead': 'Se añadió «{title}» a Quiero leer.',
  'library.msg.removedFromWantToRead': 'Se quitó «{title}» de Quiero leer.',
  'library.msg.removedAllOne': 'Se eliminó {count} libro descargado. Kavita no se modificó.',
  'library.msg.removedAllOther': 'Se eliminaron {count} libros descargados. Kavita no se modificó.',
  'library.msg.removedPartialOne':
    'Se eliminó {succeeded} descarga; {failed} no se pudieron eliminar ({names}). Inténtalo de nuevo.',
  'library.msg.removedPartialOther':
    'Se eliminaron {succeeded} descargas; {failed} no se pudieron eliminar ({names}). Inténtalo de nuevo.',
  'library.msg.removeAllCleanupFailed':
    'No se pudieron borrar todos los archivos locales de libros: {detail}. Inténtalo de nuevo.',
  'library.msg.coverCacheCleared': 'Caché de portadas borrada.',
  'library.msg.apiKeyUpdated': 'Clave de API actualizada.',
  'library.msg.serverAddressUpdated': 'Dirección del servidor actualizada.',
  'library.msg.previousAuthKeyRemoved':
    'Se eliminó la clave de autenticación anterior de este dispositivo.',
  'library.msg.serverRemoved': 'Servidor eliminado. Añádelo de nuevo para explorar la biblioteca.',

  // Book actions modal
  'bookActions.eyebrow': 'Acciones del libro',
  'bookActions.closeAriaLabel': 'Cerrar acciones del libro',
  'bookActions.removedWarning':
    'Eliminado del servidor. Eliminar esta descarga borra tu copia guardada y no podrá descargarse de nuevo desde Kavita.',
  'bookActions.removedNotesWarning':
    'Eliminado del servidor. Los marcadores, notas y el historial de lectura locales siguen guardados en este dispositivo y no podrá descargarse de nuevo desde Kavita.',
  'bookActions.outdatedWarning':
    'Kavita tiene un EPUB actualizado para este libro. Tu copia sin conexión actual seguirá siendo legible hasta que actualices.',
  'bookActions.conflictSummaryTitle': 'Un conflicto de lectura pausó la sincronización',
  'bookActions.openBook': 'Abrir libro',
  'bookActions.downloadAndOpen': 'Descargar y abrir',
  'bookActions.updateDownload': 'Actualizar descarga',
  'bookActions.downloadForOffline': 'Descargar para leer sin conexión',
  'bookActions.addToWantToRead': 'Añadir a Quiero leer',
  'bookActions.removeFromWantToRead': 'Quitar de Quiero leer',
  'bookActions.addSeriesToWantToRead': 'Añadir serie a Quiero leer',
  'bookActions.removeSeriesFromWantToRead': 'Quitar serie de Quiero leer',
  'bookActions.addingToWantToRead': 'Añadiendo a Quiero leer…',
  'bookActions.removingFromWantToRead': 'Quitando de Quiero leer…',
  'bookActions.wantToReadOffline': 'Sin conexión: conéctate para actualizar Quiero leer.',
  'bookActions.wantToReadFailed': 'No se pudo actualizar Quiero leer. Inténtalo de nuevo.',
  'bookActions.savedOnThisDevice':
    'El progreso de los capítulos con varios EPUB se guarda en este dispositivo.',
  'bookActions.syncFurthestRead': 'Sincronizar lectura más avanzada',
  'bookActions.filterBySeries': 'Filtrar por serie: {series}',
  'bookActions.filterByAuthor': 'Filtrar por autor: {author}',
  'bookActions.genresLabel': 'Géneros',
  'bookActions.tagsLabel': 'Etiquetas',
  'bookActions.filterByGenre': 'Filtrar por género: {genre}',
  'bookActions.filterByTag': 'Filtrar por etiqueta: {tag}',
  'bookActions.markAsRead': 'Marcar como leído',
  'bookActions.removeDownload': 'Eliminar descarga',
  'bookActions.showMoreSynopsis': 'Mostrar sinopsis completa',
  'bookActions.showLessSynopsis': 'Mostrar menos sinopsis',
  'bookActions.yourRating': 'Tu valoración',
  'bookActions.ratingOutOfFive': '{rating} / 5',
  'bookActions.readingListLabel': 'En la lista de lectura: {title}',
  'bookActions.readingListPosition': '{position} de {total}',
  'bookActions.readingListCurrentBook': '(este libro, {position} de {total})',
  'bookActions.readingListOpenBook': '{title}, {position} de {total}',
  'bookActions.readingListOpenCompletedBook': '{title}, {position} de {total}, completado',
  'bookActions.showReadingList': 'Mostrar esta lista en la biblioteca',

  // Library destructive action confirmations
  'library.confirm.markDoneTitle': '¿Marcar «{title}» como leído?',
  'library.confirm.markDoneReplaceProgressHideOn':
    'Esto reemplaza tu posición de lectura guardada ({percent}% completado) con un 100% completado y sincroniza el 100% con Kavita. Tu filtro actual de estado de lectura oculta los libros completados, por lo que este libro se ocultará de la vista actual de la biblioteca.',
  'library.confirm.markDoneReplaceProgressHideOff':
    'Esto reemplaza tu posición de lectura guardada ({percent}% completado) con un 100% completado y sincroniza el 100% con Kavita. Este libro seguirá visible en tu biblioteca.',
  'library.confirm.markDoneOverwriteProgressHideOn':
    'Esto sobrescribe cualquier posición de lectura guardada con un 100% completado y sincroniza el 100% con Kavita. Tu filtro actual de estado de lectura oculta los libros completados, por lo que este libro se ocultará de la vista actual de la biblioteca.',
  'library.confirm.markDoneOverwriteProgressHideOff':
    'Esto sobrescribe cualquier posición de lectura guardada con un 100% completado y sincroniza el 100% con Kavita. Este libro seguirá visible en tu biblioteca.',
  'library.confirm.markDoneLocalReplaceProgressHideOn':
    'Esto reemplaza tu posición de lectura guardada ({percent}% completado) con un 100% completado solo en este dispositivo. El progreso de los capítulos con varios EPUB no se sincroniza con Kavita. Tu filtro actual de estado de lectura oculta los libros completados, por lo que este libro se ocultará de la vista actual de la biblioteca.',
  'library.confirm.markDoneLocalReplaceProgressHideOff':
    'Esto reemplaza tu posición de lectura guardada ({percent}% completado) con un 100% completado solo en este dispositivo. El progreso de los capítulos con varios EPUB no se sincroniza con Kavita. Este libro seguirá visible en tu biblioteca.',
  'library.confirm.markDoneLocalOverwriteProgressHideOn':
    'Esto sobrescribe cualquier posición de lectura guardada con un 100% completado solo en este dispositivo. El progreso de los capítulos con varios EPUB no se sincroniza con Kavita. Tu filtro actual de estado de lectura oculta los libros completados, por lo que este libro se ocultará de la vista actual de la biblioteca.',
  'library.confirm.markDoneLocalOverwriteProgressHideOff':
    'Esto sobrescribe cualquier posición de lectura guardada con un 100% completado solo en este dispositivo. El progreso de los capítulos con varios EPUB no se sincroniza con Kavita. Este libro seguirá visible en tu biblioteca.',
  'library.confirm.removePermanentTitle': '¿Eliminar «{title}» permanentemente?',
  'library.confirm.removePermanentBody':
    'Kavita ya no ofrece este libro, por lo que Turnleaf no puede volver a descargar este EPUB. Eliminar la única copia local elimina este libro permanentemente de tu biblioteca.',
  'library.confirm.removePermanentAction': 'Eliminar permanentemente',
  'library.confirm.removeFailedRetry': 'No se pudo eliminar {title}: {detail}. Inténtalo de nuevo.',
  'library.confirm.removeAllTitleOne': '¿Eliminar {count} libro descargado?',
  'library.confirm.removeAllTitleOther': '¿Eliminar {count} libros descargados?',
  'library.confirm.removeAllBodyOne':
    'Esto elimina {count} archivo EPUB local de este dispositivo. Tu progreso de lectura sigue guardado y Kavita no se modifica.',
  'library.confirm.removeAllBodyOther':
    'Esto elimina {count} archivos EPUB locales de este dispositivo. Tu progreso de lectura sigue guardado y Kavita no se modifica.',
  'library.confirm.removeAllMissingOneOfOne':
    'Esto elimina {count} archivo EPUB local de este dispositivo. {missing} libro ya no está disponible en Kavita y se eliminará permanentemente de tu biblioteca.',
  'library.confirm.removeAllMissingOneOfOther':
    'Esto elimina {count} archivos EPUB locales de este dispositivo. {missing} libro ya no está disponible en Kavita y se eliminará permanentemente de tu biblioteca.',
  'library.confirm.removeAllMissingOtherOfOther':
    'Esto elimina {count} archivos EPUB locales de este dispositivo. {missing} libros ya no están disponibles en Kavita y se eliminarán permanentemente de tu biblioteca.',
  'library.confirm.removeAllChanged':
    'Los libros descargados cambiaron mientras esta confirmación estaba abierta. Revisa el aviso actualizado y confirma de nuevo.',
  'library.confirm.removeAllAction': 'Eliminar descargas',

  // Sync conflict modal
  'conflict.title': 'Elige dónde continuar',
  'conflict.descriptionPrefix': 'Este dispositivo y Kavita tienen posiciones diferentes para ',
  'conflict.descriptionSuffix': '.',
  'conflict.thisDevice': 'Este dispositivo',
  'conflict.kavita': 'Kavita',
  'conflict.percentWithChapter': '{percent}% ({chapter})',
  'conflict.percentSectionOf': '{percent}% (Sección {section} de {total})',
  'conflict.percentSection': '{percent}% (Sección {section})',
  'conflict.percentOnly': '{percent}%',
  'conflict.section': 'Sección {section}',
  'conflict.continueLocal': 'Continuar desde este dispositivo',
  'conflict.continueKavita': 'Continuar desde Kavita',
  'conflict.keepLocal': 'Mantener la posición de este dispositivo',
  'conflict.useKavita': 'Usar la posición de Kavita',
  'conflict.savingChoice': 'Guardando elección…',
  'conflict.localChanged':
    'La posición de lectura local cambió. Cierra y vuelve a abrir este libro para elegir de nuevo.',
  'conflict.confirmFailed':
    'Turnleaf no pudo confirmar esa elección. Vuelve a abrir el libro para comprobar su posición guardada.',

  // Settings modal
  'settings.title': 'Ajustes',
  'settings.closeAriaLabel': 'Cerrar ajustes',
  'settings.appearanceTitle': 'Apariencia de la aplicación',
  'settings.appearanceDescription':
    'Elige los colores y el tema que hagan la lectura cómoda. Los cambios se aplican al instante.',
  'settings.themePalette': 'Paleta de temas',
  'settings.useThemeAriaLabel': 'Usar tema {theme}',
  'settings.themeLoadError': 'No se pudo cargar el tema. Inténtalo de nuevo.',
  'settings.languageTitle': 'Idioma',
  'settings.languageDescription':
    'Elige el idioma de la interfaz. Las traducciones pendientes muestran inglés.',
  'settings.languageSystemDefault': 'Predeterminado del sistema',
  'settings.syncSectionTitle': 'Sincronización',
  'settings.syncDescription':
    'Turnleaf siempre guarda tu última posición en este dispositivo. La sincronización automática de la lectura más avanzada también permite que una posición local más reciente reemplace una anterior en Kavita al subir el progreso.',
  'settings.autoSyncFurthest': 'Sincronizar automáticamente la lectura más avanzada',
  'settings.reopenLastBook': 'Reabrir el último libro al iniciar',
  'settings.readingControlsTitle': 'Controles de lectura',
  'settings.readingControlsDescription':
    'Usa los botones de volumen del dispositivo para pasar páginas mientras lees.',
  'settings.showRatingBadges': 'Mostrar valoraciones en las portadas',
  'settings.connectionTitle': 'Conexión',
  'settings.connectionDescription':
    'Actualiza la dirección del servidor o reemplaza la clave usada para acceder a esta biblioteca.',
  'settings.serverLabel': 'Servidor',
  'settings.addressLabel': 'Dirección',
  'settings.changeServerAddress': 'Cambiar dirección del servidor',
  'settings.changeAddressHelp':
    'Usa esto solo cuando la nueva dirección apunte al mismo servidor y bibliotecas de Kavita. Deja «Reemplazar clave de API» en blanco para conservar tu clave actual o pega una URL OPDS de Kavita.',
  'settings.saveAddress': 'Guardar dirección',
  'settings.plainHttpWarning':
    'HTTP sin cifrar está activado. Cualquier persona en esta red podría observar tu tráfico de lectura y tu clave de Kavita. Se recomienda encarecidamente usar HTTPS.',
  'settings.replaceApiKey': 'Reemplazar clave de API',
  'settings.replaceApiKeyPlaceholder': 'Introduce una nueva clave de Kavita',
  'settings.testing': 'Probando…',
  'settings.newKeyHelp':
    'Usa una cuenta dedicada sin permisos de administrador en Kavita para limitar el riesgo si se filtra una clave. La nueva clave se prueba antes de guardarse.',
  'settings.error.enterNewKey': 'Introduce una nueva clave de autenticación de Kavita.',
  'settings.error.updateApiKeyOffline':
    'Sin conexión de red. Conéctate a Kavita para actualizar la clave de API.',
  'settings.error.noBookLibraries':
    'Esta cuenta no tiene bibliotecas de libros ni novelas ligeras. Solo se admiten libros EPUB.',
  'settings.error.credentialSaveFailed':
    'La nueva clave funcionó, pero Turnleaf no pudo guardarla en el almacenamiento seguro.',
  'settings.error.updateAddressFailed': 'Turnleaf no pudo actualizar la dirección del servidor.',
  'settings.error.updateApiKeyFailed': 'Turnleaf no pudo actualizar la clave de API.',
  'settings.warning.staleCredentialCleanup':
    'Se actualizó la dirección del servidor, pero no se pudo eliminar la clave de autenticación anterior de este dispositivo. Reintenta la limpieza para eliminarla.',
  'settings.warning.staleCredentialPersistFailed':
    'Se actualizó la dirección del servidor, pero no se pudo eliminar la clave de autenticación anterior ni registrarla para limpiarla después. Reintenta la limpieza antes de cerrar Turnleaf.',
  'settings.warning.staleCredentialRetryFailed':
    'Turnleaf todavía no pudo eliminar la clave de autenticación anterior de este dispositivo. Reintenta la limpieza más tarde.',
  'settings.warning.staleCredentialRetryPersistFailed':
    'Turnleaf todavía no pudo eliminar la clave de autenticación anterior ni guardar el estado local de limpieza. Reintenta la limpieza antes de cerrar Turnleaf.',
  'settings.warning.staleCredentialStatusPersistFailed':
    'Se eliminó la clave de autenticación anterior, pero no se pudo guardar el estado local de limpieza. Reintenta la limpieza para borrar este aviso.',
  'settings.deleteServer': 'Eliminar servidor',
  'settings.storageTitle': 'Almacenamiento y mantenimiento',
  'settings.storageDescription':
    'Las descargas y el progreso de lectura permanecen en este dispositivo. Borrar las portadas es seguro; eliminar las descargas borra los archivos EPUB locales pero no cambia Kavita.',
  'settings.clearCoverCache': 'Borrar caché de portadas',
  'settings.removeAllDownloads': 'Eliminar todos los libros descargados',
  'settings.downloadedStorage': 'Espacio de descargas',
  'settings.coverCacheStorage': 'Caché de portadas',
  'settings.totalStorage': 'Almacenamiento local total',
  'settings.megabytes': '{value} MB',
  'settings.kilobytes': '{value} KB',
  'settings.updatesTitle': 'Actualizaciones de la aplicación',
  'settings.updatesDescription':
    'Versión instalada: {version}. Comprueba GitHub Releases para buscar un APK de Android firmado más reciente.',
  'settings.checkForUpdates': 'Buscar actualizaciones',
  'settings.checkingForUpdates': 'Buscando actualizaciones…',
  'settings.noUpdatesFound': 'No se encontró una versión más reciente para Turnleaf {version}.',
  'settings.updatesOffline': 'Conéctate a internet para buscar actualizaciones.',
  'settings.openGithubReleases': 'Abrir GitHub Releases',
  'settings.updatesErrorRateLimited':
    'Se alcanzó el límite de solicitudes de GitHub. Inténtalo más tarde o abre GitHub Releases.',
  'settings.updatesErrorTimeout':
    'Se agotó el tiempo de espera al consultar GitHub Releases. Comprueba tu conexión o abre GitHub Releases.',
  'settings.updatesErrorHttpStatus':
    'GitHub Releases devolvió HTTP {status}. Inténtalo más tarde o abre GitHub Releases.',
  'settings.updatesErrorHttp':
    'GitHub Releases devolvió una respuesta inesperada. Inténtalo más tarde o abre GitHub Releases.',
  'settings.updatesErrorNetwork':
    'No se pudo conectar con GitHub Releases. Comprueba tu conexión a internet o abre GitHub Releases.',
  'settings.deleteServerConfirmTitle': '¿Eliminar este servidor?',
  'settings.deleteServerConfirmBody':
    'Esto elimina la conexión del servidor, los libros descargados, las portadas en caché, los marcadores, los resaltados, las notas y el progreso local de este dispositivo.',
  'settings.deleting': 'Eliminando…',
  'settings.deleteNow': 'Eliminar ahora',
  'settings.error.deleteServerPartial':
    'Se eliminó la clave de autenticación, pero no se pudo borrar la configuración local del servidor. Reintenta Eliminar servidor para terminar.',
  'settings.error.deleteServerCredentialFailed':
    'No se pudo eliminar la clave de Kavita del almacenamiento seguro. La conexión se mantuvo; reintenta Eliminar servidor.',
  'settings.error.deleteServerDetail':
    'No se pudo eliminar el servidor de forma segura: {detail} La conexión se mantuvo; reintenta Eliminar servidor.',
  'settings.error.deleteServerGeneric':
    'No se pudo eliminar el servidor de forma segura. La conexión se mantuvo; reintenta Eliminar servidor.',

  // Reader shell, toolbar & navigation
  'reader.openingBook': 'Abriendo libro…',
  'reader.sectionFallback': 'Sección {index}',
  'reader.documentTitlePage': 'página {page}',
  'reader.selectedTextAriaLabel': 'Texto seleccionado',
  'reader.highlight': 'Resaltar',
  'reader.addNote': 'Añadir nota',
  'reader.copyText': 'Copiar texto',
  'reader.define': 'Definir',
  'reader.liveLocation': '{section}, página {page} de {total}, {progress} completado.',
  'reader.keyboardHelp':
    'Usa Izquierda, Arriba, Re Pág o Mayús+Espacio para la página anterior. Usa Derecha, Abajo, Av Pág o Espacio para la página siguiente. Pulsa Escape para cerrar un panel del lector o quitar la selección.',
  'reader.keyboardHelpRtl':
    'Usa Derecha, Arriba, Re Pág o Mayús+Espacio para la página anterior. Usa Izquierda, Abajo, Av Pág o Espacio para la página siguiente. Pulsa Escape para cerrar un panel del lector o quitar la selección.',
  'reader.pageNavigationAriaLabel': 'Navegación de páginas',
  'reader.previousPage': 'Página anterior',
  'reader.nextPage': 'Página siguiente',
  'reader.showControls': 'Mostrar controles de lectura',
  'reader.hideControls': 'Ocultar controles de lectura',
  'reader.excursionControlsAriaLabel': 'Controles de salto de lectura',
  'reader.excursionReturn': 'Volver',
  'reader.excursionReturnCount': 'Volver ({count})',
  'reader.excursionReturnAriaLabel': 'Volver a la ubicación de lectura anterior',
  'reader.excursionReturnCountAriaLabel': 'Volver ({count}) a la ubicación de lectura anterior',
  'reader.excursionReturnTo': 'Volver a {progress}',
  'reader.excursionReturnToCount': 'Volver a {progress} ({count})',
  'reader.excursionReturnToAriaLabel': 'Volver a la ubicación de lectura anterior en {progress}',
  'reader.excursionReturnToCountAriaLabel':
    'Volver ({count}) a la ubicación de lectura anterior en {progress}',
  'reader.excursionStay': 'Quedarse',
  'reader.excursionStayAriaLabel': 'Quedarse en esta página y guardar la posición de lectura',
  'reader.footnote.ariaLabel': 'Nota al pie {label}',
  'reader.footnote.ariaLabelDefault': 'Nota al pie',
  'reader.footnote.jumpToNote': 'Ir a la nota',
  'reader.footnote.close': 'Cerrar',
  'reader.pageOfProgress': 'Página {page} de {total} · {progress}',
  'reader.timeLeft.chapter': 'Quedan {time} en el capítulo',
  'reader.timeLeft.book': 'Quedan {time} en el libro',
  'reader.timeLeft.minutes': '{minutes} min',
  'reader.timeLeft.hoursMinutes': '{hours} h {minutes} min',
  'reader.timeLeft.lessThanMinute': 'Menos de un minuto',
  'reader.timeLeft.calculating': 'Calculando el tiempo restante…',
  'reader.timeLeft.cycleAriaLabel':
    '{current}. Toca para alternar entre página, tiempo restante del capítulo y tiempo restante del libro.',
  'reader.scrubBookProgressAriaLabel': 'Deslizar el progreso de lectura del libro',
  'reader.bookProgressAriaLabel': 'Progreso de lectura del libro',
  'reader.toolbar.backAriaLabel': 'Volver a la biblioteca',
  'reader.toolbar.contents': 'Índice',
  'reader.toolbar.textAriaLabel': 'Texto, apariencia de lectura',
  'reader.toolbar.textTitle': 'Apariencia de lectura',
  'reader.toolbar.text': 'Texto',
  'reader.toolbar.marksActiveAriaLabel': 'Marcadores, página marcada, marcadores e historial',
  'reader.toolbar.marksAriaLabel': 'Marcadores e historial',
  'reader.toolbar.marksTitle': 'Abrir marcadores e historial',
  'reader.toolbar.marks': 'Marcas',
  'reader.toolbar.notesAriaLabel': 'Notas: resaltados y anotaciones',
  'reader.toolbar.notesTitle': 'Abrir resaltados y notas',
  'reader.toolbar.notes': 'Notas',
  'reader.toolbar.searchTitle': 'Buscar en este libro',
  'reader.toolbar.search': 'Buscar',
  'reader.toolbar.syncTitle': 'Sincronizar última posición de lectura',
  'reader.toolbar.syncLocalOnlyTitle':
    'El progreso de los capítulos con varios EPUB se guarda en este dispositivo',
  'reader.toolbar.sync': 'Sincronizar',
  'reader.showReadingDetails': 'Mostrar detalles de lectura',
  'reader.hideReadingDetails': 'Ocultar detalles de lectura',
  'reader.showReadingDetailsAriaLabel': 'Mostrar detalles de lectura, {progress} completado',
  'reader.hideReadingDetailsAriaLabel': 'Ocultar detalles de lectura, {progress} completado',

  // Reader appearance panel
  'reader.appearance.title': 'Apariencia de lectura',
  'reader.appearance.closeAriaLabel': 'Cerrar apariencia de lectura',
  'reader.appearance.colorModeAriaLabel': 'Modo de color de lectura',
  'reader.appearance.modeSepia': 'Sepia',
  'reader.appearance.screenDimming': 'Atenuación de pantalla',
  'reader.appearance.percent': '{value}%',
  'reader.appearance.resetDimming': 'Restablecer',
  'reader.appearance.resetDimmingAriaLabel': 'Restablecer atenuación de pantalla',
  'reader.appearance.screenDimmingHint':
    'Atenúa la superposición de página en todos los dispositivos',
  'reader.appearance.font': 'Fuente',
  'reader.appearance.fontBook': 'Serif de libro',
  'reader.appearance.fontSans': 'Sans moderna',
  'reader.appearance.fontAccessible': 'Accesible',
  'reader.appearance.fontDyslexic': 'OpenDyslexic',
  'reader.appearance.fontPublisher': 'Predeterminada editorial',
  'reader.appearance.textSize': 'Tamaño de texto',
  'reader.appearance.pixels': '{value} píxeles',
  'reader.appearance.lineHeight': 'Interlineado',
  'reader.appearance.pageMargins': 'Márgenes de página',
  'reader.appearance.bottomMargin': 'Margen inferior',
  'reader.appearance.paragraphSpacing': 'Espaciado de párrafos',
  'reader.appearance.letterSpacing': 'Espaciado entre letras',
  'reader.appearance.wordSpacing': 'Espaciado entre palabras',
  'reader.appearance.textIndent': 'Sangría de párrafo',
  'reader.appearance.em': '{value} em',
  'reader.appearance.alignment': 'Alineación',
  'reader.appearance.alignmentNatural': 'Natural',
  'reader.appearance.alignmentJustified': 'Justificada',
  'reader.appearance.readingMode': 'Modo de lectura',
  'reader.appearance.readingModePaginated': 'Páginas',
  'reader.appearance.readingModeScrolled': 'Desplazamiento continuo',
  'reader.appearance.columns': 'Columnas',
  'reader.appearance.columnsAuto': 'Automático',
  'reader.appearance.columnsSingle': 'Una columna',
  'reader.appearance.columnsTwo': 'Dos columnas',
  'reader.appearance.tapZones': 'Zonas táctiles',
  'reader.appearance.tapZonesRightHanded': 'Diestro',
  'reader.appearance.tapZonesLeftHanded': 'Zurdo',
  'reader.appearance.tapZonesTopBottom': 'Arriba y abajo',
  'reader.appearance.tapZonesLeftRight': 'Izquierda y derecha',
  'reader.appearance.tapZonesDisabled': 'Solo deslizar',
  'reader.tapZones.menu': 'Menú',
  'reader.tapZones.swipeHint': 'Desliza para pasar página',
  'reader.tapZones.nextRight':
    'Vista previa de zonas táctiles: izquierda para Anterior, centro superior para Menú, derecha y centro inferior para Siguiente',
  'reader.tapZones.nextLeft':
    'Vista previa de zonas táctiles: izquierda y centro inferior para Siguiente, centro superior para Menú, derecha para Anterior',
  'reader.tapZones.topBottom':
    'Vista previa de zonas táctiles: arriba para Anterior, centro para Menú, abajo para Siguiente',
  'reader.tapZones.leftRight':
    'Vista previa de zonas táctiles: izquierda para Anterior, centro para Menú, derecha para Siguiente',
  'reader.tapZones.leftRightMirrored':
    'Vista previa de zonas táctiles: izquierda para Siguiente, centro para Menú, derecha para Anterior',
  'reader.tapZones.disabled':
    'Vista previa de zonas táctiles: toca en cualquier lugar para Menú, desliza para pasar página',
  'reader.appearance.publisherStyles': 'Respetar formato editorial',
  'reader.appearance.hyphenation': 'Separación silábica',
  'reader.appearance.progressBar': 'Barra de progreso',
  'reader.appearance.pageAnimation': 'Animar el paso de página',
  'reader.appearance.readingShortcuts': 'Mostrar accesos rápidos de lectura',
  'reader.appearance.showClock': 'Mostrar la hora en los detalles de lectura',
  'reader.appearance.footerStyle': 'Estilo de los detalles de lectura',
  'reader.appearance.footerStyleBar': 'Barra',
  'reader.appearance.footerStyleSubtle': 'Texto discreto',
  'reader.appearance.footerVisibility': 'Mostrar detalles de lectura',
  'reader.appearance.footerVisibilityTapped': 'Al tocar',
  'reader.appearance.footerVisibilityAlways': 'Siempre',
  'reader.appearance.searchClose': 'Al cerrar la búsqueda',
  'reader.appearance.searchCloseAsk': 'Mostrar Volver / Quedarse',
  'reader.appearance.searchCloseReturn': 'Volver a la ubicación anterior',
  'reader.appearance.searchCloseStay': 'Quedarse en el resultado',
  'reader.footer.chapterAriaLabel': '{chapter}. Toca para mostrar la hora.',
  'reader.footer.clockAriaLabel': 'Hora: {time}. Toca para mostrar el capítulo.',
  'reader.appearance.keepAwake': 'Mantener la pantalla encendida al leer',
  'reader.appearance.orientation': 'Orientación de la pantalla al leer',
  'reader.appearance.orientationAuto': 'Automática',
  'reader.appearance.orientationPortrait': 'Vertical',
  'reader.appearance.orientationLandscape': 'Horizontal',
  'reader.appearance.volumeButtons': 'Pasar páginas con botones de volumen',
  'reader.appearance.invertHardwareButtons': 'Invertir botones físicos de página',
  'dictionary.title': 'Diccionario',
  'dictionary.loading': 'Buscando…',
  'dictionary.consentBody':
    'La búsqueda en línea envía la palabra seleccionada a {host}. Permite las búsquedas en línea o descarga un diccionario en los ajustes de texto para buscar sin conexión.',
  'dictionary.allowOnline': 'Permitir búsquedas en línea',
  'dictionary.notFound': 'No se encontró ninguna definición.',
  'dictionary.notFoundOffline':
    'No se encontró ninguna definición en el diccionario descargado. Activa las búsquedas en línea en los ajustes de texto para buscar también en línea.',
  'dictionary.errorOffline':
    'Conéctate a internet para buscarlo o descarga un diccionario en los ajustes de texto.',
  'dictionary.errorFailed': 'No se pudo acceder al diccionario. Inténtalo más tarde.',
  'dictionary.sourceOnline': 'En línea: {attribution} ({license})',
  'dictionary.sourceOffline': 'Sin conexión: {attribution} ({license})',
  'dictionary.settings.title': 'Diccionario',
  'dictionary.settings.onlineLookup': 'Buscar palabras en línea',
  'dictionary.settings.onlineNote':
    'Desactivado hasta que lo permitas. Solo se envía la palabra buscada a {host}, un servicio de terceros.',
  'dictionary.settings.attribution': 'Datos: {attribution}. Licencia: {license}.',
  'dictionary.settings.offlineHeading': 'Diccionario sin conexión',
  'dictionary.settings.notInstalled':
    'No hay ningún diccionario descargado. Las búsquedas usan el diccionario en línea.',
  'dictionary.settings.installed':
    '{name}, {count} entradas. Se usa en lugar de las búsquedas en línea.',
  'dictionary.settings.manifestUrl': 'Dirección de descarga del diccionario (URL del manifiesto)',
  'dictionary.settings.download': 'Descargar diccionario',
  'dictionary.settings.importFile': 'Importar archivo de diccionario',
  'dictionary.settings.remove': 'Quitar diccionario',
  'dictionary.settings.downloading': 'Descargando… {size}',
  'dictionary.settings.importing': 'Importando… {count} entradas',
  'dictionary.settings.installedMessage': 'Diccionario listo: {count} entradas.',
  'dictionary.settings.removedMessage': 'Diccionario eliminado.',
  'dictionary.settings.unavailable':
    'Los diccionarios sin conexión no están disponibles en este dispositivo.',
  'dictionary.settings.errorManifest':
    'Esa dirección no apunta a un manifiesto de diccionario de Turnleaf.',
  'dictionary.settings.errorFile': 'Ese archivo no es un diccionario de Turnleaf.',
  'dictionary.settings.errorChecksum': 'La descarga está dañada. Inténtalo de nuevo.',
  'dictionary.settings.errorTooLarge': 'Ese diccionario es demasiado grande.',
  'dictionary.settings.errorNetwork':
    'No se pudo descargar el diccionario. Comprueba la dirección y la conexión.',
  'dictionary.settings.errorUnsupported':
    'Este dispositivo no puede descomprimir diccionarios. Importa un archivo .jsonl sin comprimir.',

  // Reader contents (TOC) panel
  'reader.toc.title': 'Índice',
  'reader.toc.closeAriaLabel': 'Cerrar índice',
  'reader.toc.empty': 'Este EPUB no incluye índice.',

  // Reader jump panel
  'reader.jump.title': 'Ir a página o porcentaje',
  'reader.jump.closeAriaLabel': 'Cerrar ir a página o porcentaje',
  'reader.jump.openWithLocationAriaLabel':
    'Ir a página o porcentaje, página {page} de {total}, {percent}% completado',
  'reader.jump.locationSummary': '{section} · Página {page} de {total} · {percent}%',
  'reader.jump.bookProgressLabel': 'Progreso del libro:',
  'reader.jump.bookProgressAriaLabel': 'Porcentaje de progreso del libro',
  'reader.jump.chapterPageLabel': 'Página del capítulo (1–{max})',
  'reader.jump.goToPage': 'Ir a página',
  'reader.jump.bookPercentLabel': 'Porcentaje del libro (0–100%)',
  'reader.jump.goToPercent': 'Ir a %',
  'reader.jump.error.positionUnavailable': 'No se pudo abrir esa posición del libro.',
  'reader.jump.error.pageRange': 'Introduce una página entre 1 y {max}.',
  'reader.jump.error.pageUnavailable': 'No se pudo abrir esa página.',
  'reader.jump.error.percentRange': 'Introduce un porcentaje entre 0 y 100.',

  // Reader search panel
  'reader.search.title': 'Buscar en este libro',
  'reader.search.closeAriaLabel': 'Cerrar búsqueda en el libro',
  'reader.search.placeholder': 'Buscar palabra o frase',
  'reader.search.searching': 'Buscando…',
  'reader.search.submit': 'Buscar',
  'reader.search.noMatches': 'No se encontraron coincidencias.',
  'reader.search.matchesOne': 'Mostrando {count} coincidencia.',
  'reader.search.matchesOther': 'Mostrando {count} coincidencias.',
  'reader.search.resultsAriaLabel': 'Resultados de búsqueda',
  'reader.search.stillOpening': 'El lector todavía se está abriendo.',
  'reader.search.failed': 'No se pudo completar la búsqueda.',
  'reader.search.resultUnavailable':
    'Este resultado de búsqueda ya no está disponible en el EPUB actual.',
  'reader.search.continueResults': 'Continuar resultados',
  'reader.search.scanningProgress': 'Buscando en el capítulo {current} de {total}…',
  'reader.search.scanningProgressWithMatches':
    'Buscando en el capítulo {current} de {total} ({count} encontrados)…',
  'reader.search.limitWarning':
    'Se muestran hasta {max} coincidencias por lote. Continúa para cargar más resultados o afina la búsqueda.',
  'reader.search.matchBarAriaLabel': 'Navegación de coincidencias de búsqueda',
  'reader.search.previousMatch': 'Anterior',
  'reader.search.previousMatchAriaLabel': 'Coincidencia de búsqueda anterior',
  'reader.search.nextMatch': 'Siguiente',
  'reader.search.nextMatchAriaLabel': 'Siguiente coincidencia de búsqueda',
  'reader.search.closeMatchBar': 'Cerrar',
  'reader.search.backToResults': 'Resultados',
  'reader.search.backToResultsAriaLabel': 'Volver a los resultados de búsqueda',
  'reader.search.noMoreResults': 'No hay más resultados en esta dirección.',
  'reader.search.closeMatchBarAriaLabel': 'Cerrar barra de coincidencias de búsqueda',
  'reader.search.matchPositionInSection': '{section} · {index} de {total}',
  'reader.search.returnLocationUnavailable':
    'La página anterior a esta búsqueda ya no está disponible en el EPUB actual.',

  // Reader bookmarks & history panel
  'reader.bookmarks.title': 'Marcadores e historial',
  'reader.bookmarks.closeAriaLabel': 'Cerrar marcadores e historial',
  'reader.bookmarks.description':
    'Guardados en este dispositivo con ubicaciones EPUB. No se envían a Kavita.',
  'reader.bookmarks.addCurrent': 'Marcar esta página',
  'reader.bookmarks.removeCurrent': 'Quitar marcador de esta página',
  'reader.bookmarks.listTitle': 'Marcadores',
  'reader.bookmarks.empty': 'Aún no hay marcadores.',
  'reader.bookmarks.nameAriaLabel': 'Nombre del marcador',
  'reader.bookmarks.renameAriaLabel': 'Renombrar {label}',
  'reader.bookmarks.deleteAriaLabel': 'Eliminar {label}',
  'reader.bookmarks.deleteConfirmTitle': '¿Eliminar marcador?',
  'reader.bookmarks.deleteConfirmBody':
    '¿Eliminar el marcador «{label}» de este dispositivo? Esta acción no se puede deshacer.',
  'reader.bookmarks.deleteConfirmAction': 'Eliminar marcador',
  'reader.externalLink.title': '¿Abrir el enlace en el navegador?',
  'reader.externalLink.body': 'Este enlace sale del libro y abre {host} en tu navegador web.',
  'reader.externalLink.confirm': 'Abrir enlace',
  'reader.bookmarks.deleted': 'Marcador «{label}» eliminado.',
  'reader.bookmarks.limitReached':
    'Puedes guardar hasta {max} marcadores por libro. Elimina uno para añadir otro.',
  'reader.bookmarks.recentTitle': 'Ubicaciones recientes',
  'reader.bookmarks.recentEmpty': 'Los cambios de página recientes aparecerán aquí.',
  'reader.bookmarks.currentPage': 'página actual',
  'reader.bookmarks.markdownHeading': 'Marcadores de {title}',
  'reader.bookmarks.searchLabel': 'Buscar marcadores',
  'reader.bookmarks.searchPlaceholder': 'Buscar marcadores, fragmentos o capítulos',
  'reader.bookmarks.noMatches': 'Ningún marcador coincide con tus filtros.',

  // Reader highlights & notes panel
  'reader.annotations.title': 'Resaltados y notas',
  'reader.annotations.closeAriaLabel': 'Cerrar resaltados y notas',
  'reader.annotations.description':
    'Guardados en este dispositivo. Elige un pasaje de esta página o selecciona texto en el libro para añadir un resaltado y una nota opcional.',
  'reader.annotations.noteOptional': 'Nota (opcional)',
  'reader.annotations.note': 'Nota',
  'reader.annotations.saveHighlight': 'Guardar resaltado',
  'reader.annotations.passageOnPage': 'Pasaje en esta página',
  'reader.annotations.passageOption': 'Pasaje {index}: {preview}',
  'reader.annotations.savedTitle': 'Resaltados guardados',
  'reader.annotations.searchLabel': 'Buscar resaltados y notas',
  'reader.annotations.searchPlaceholder': 'Buscar pasajes, notas o capítulos',
  'reader.annotations.sortLabel': 'Ordenar por',
  'reader.annotations.sortReadingOrder': 'Orden de lectura',
  'reader.annotations.sortNewest': 'Más recientes primero',
  'reader.annotations.chapterFilterLabel': 'Capítulo',
  'reader.annotations.allChapters': 'Todos los capítulos',
  'reader.annotations.noteFilterLabel': 'Filtro',
  'reader.annotations.filterAll': 'Todos los resaltados',
  'reader.annotations.filterWithNotes': 'Con notas',
  'reader.annotations.filterWithoutNotes': 'Solo resaltados',
  'reader.annotations.filteredCount': 'Mostrando {visible} de {total}',
  'reader.annotations.noMatches': 'Ningún resaltado coincide con tus filtros.',
  'reader.annotations.clearFilters': 'Limpiar filtros',
  'reader.annotations.exportMarkdown': 'Exportar Markdown',
  'reader.annotations.exportFilteredMarkdown': 'Exportar Markdown filtrado ({count})',
  'reader.annotations.copyMarkdown': 'Copiar Markdown',
  'reader.annotations.copyFilteredMarkdown': 'Copiar Markdown filtrado ({count})',
  'reader.annotations.includeBookmarks': 'Incluir marcadores ({count})',
  'reader.annotations.exportedMarkdown': 'Markdown exportado',
  'reader.annotations.empty': 'Aún no hay resaltados.',
  'reader.annotations.editNote': 'Editar nota',
  'reader.annotations.editNoteAriaLabel': 'Editar nota de {excerpt}',
  'reader.annotations.deleteHighlightAriaLabel': 'Eliminar resaltado {excerpt}',
  'reader.annotations.deleteHighlightTitle': '¿Eliminar resaltado?',
  'reader.annotations.deleteHighlightAndNoteTitle': '¿Eliminar resaltado y nota?',
  'reader.annotations.deleteHighlightBody':
    'Esto elimina permanentemente tu resaltado guardado de este dispositivo.',
  'reader.annotations.deleteHighlightAndNoteBody':
    'Esto elimina permanentemente tu resaltado y nota guardados de este dispositivo.',
  'reader.annotations.deleteHighlightConfirm': 'Eliminar resaltado',
  'reader.annotations.previewExcerpt': '«{excerpt}»',
  'reader.annotations.previewNote': 'Nota: {note}',
  'reader.annotations.highlightDeleted': 'Resaltado eliminado.',
  'reader.annotations.highlightAndNoteDeleted': 'Resaltado y nota eliminados.',
  'reader.annotations.highlightSaved': 'Resaltado guardado.',
  'reader.annotations.highlightSavedTruncated': 'Resaltado guardado (acortado a {max} caracteres).',
  'reader.annotations.highlightAndNoteSaved': 'Resaltado y nota guardados.',
  'reader.annotations.highlightAndNoteSavedTruncated':
    'Resaltado y nota guardados (acortados a {max} caracteres).',
  'reader.annotations.limitReached':
    'Puedes guardar hasta {max} resaltados por libro. Elimina uno para añadir otro.',
  'reader.annotations.selectionCopied': 'Texto seleccionado copiado.',
  'reader.annotations.selectionCopyFailed': 'Turnleaf no pudo copiar la selección.',
  'reader.annotations.markdownCopied': 'Markdown copiado.',
  'reader.annotations.savedMarkdown': 'Markdown guardado como {filename}.',
  'reader.annotations.savedToDocuments': 'Guardado en Documentos como {filename}.',
  'reader.annotations.copyFallback': 'Copia el Markdown del campo de abajo.',
  'reader.annotations.markdownHeading': 'Notas de {title}',
  'reader.annotations.markdownAuthor': 'Autor: {author}',
  'reader.annotations.markdownSeries': 'Serie: {series}',

  // Reader sync & errors
  'reader.sync.confirmTitle': '¿Ir a la última posición de Kavita?',
  'reader.sync.confirmDescription':
    'Kavita tiene guardada una posición de lectura diferente. ¿Mover el lector allí?',
  'reader.sync.stayHere': 'Quedarse aquí',
  'reader.sync.goToLatest': 'Ir a la última posición',
  'reader.sync.synced': 'Progreso de lectura sincronizado.',
  'reader.sync.failed': 'No se pudo sincronizar el progreso de lectura.',
  'reader.sync.latestOpenFailed': 'No se pudo abrir la última posición de lectura de Kavita.',
  'reader.error.unableToOpen': 'No se puede abrir el libro',
  'reader.error.readerProblem': 'Problema del lector',
  'reader.error.epubOpenFailed':
    'No se pudo abrir este EPUB. La descarga puede estar incompleta o dañada.',
  'reader.error.epubOpenTimedOut': 'Se agotó el tiempo de espera al abrir este EPUB.',
  'reader.error.epubStartupDisplayFailed':
    'Este EPUB no pudo terminar de mostrar su página inicial.',
  'reader.error.epubXmlParseFailed':
    'No se pudo mostrar este capítulo porque su marcado XHTML no es válido.',
  'reader.error.epubSecurityVerificationFailed':
    'No se pudo mostrar este capítulo porque no superó la verificación de seguridad.',
  'reader.error.epubRetryFailed': 'No se pudo abrir el EPUB tras reintentar la descarga.',
  'reader.error.retryingDownload': 'Reintentando descarga…',
  'reader.error.retryDownload': 'Reintentar descarga',
  'reader.error.savedLocationUnavailable':
    'Esta ubicación guardada ya no está disponible en el EPUB actual.',
  'reader.error.previousLocationUnavailable':
    'La ubicación de lectura anterior ya no está disponible en el EPUB actual.',
  'reader.error.pageDisplayFailed':
    'No se pudo mostrar esta página. Intenta volver a abrir el libro.',

  // Reader illustration viewer
  'reader.imageViewer.title': 'Visor de ilustraciones',
  'reader.imageViewer.closeAriaLabel': 'Cerrar visor de ilustraciones',
  'reader.imageViewer.zoomOut': 'Alejar',
  'reader.imageViewer.zoomIn': 'Acercar',
  'reader.imageViewer.fit': 'Ajustar',
  'reader.imageViewer.fitAriaLabel': 'Ajustar ilustración a la pantalla',
  'reader.imageViewer.actualSize': '100%',
  'reader.imageViewer.actualSizeAriaLabel': 'Mostrar ilustración al 100 % de su tamaño real',
  'reader.imageViewer.paper': 'Papel',
  'reader.imageViewer.paperAriaLabel': 'Papel claro de fondo para ilustraciones transparentes',
  'reader.imageViewer.zoomLevel': '{percent}%',
  'reader.imageViewer.panLeft': 'Desplazar a la izquierda',
  'reader.imageViewer.panUp': 'Desplazar hacia arriba',
  'reader.imageViewer.panDown': 'Desplazar hacia abajo',
  'reader.imageViewer.panRight': 'Desplazar a la derecha',
  'reader.imageViewer.canvasAriaLabel': 'Lienzo interactivo de ilustración',
  'reader.imageViewer.captionAriaLabel': 'Pie de ilustración',
  'reader.imageViewer.keyboardHelp':
    'Usa más y menos cuando el lienzo de ilustración tenga el foco o los botones para acercar o alejar, las flechas, los botones de desplazamiento o arrastrar para desplazar y Escape para cerrar.',
  'reader.imageViewer.illustrationAlt': 'Ilustración del libro',

  // Book accessibility labels
  'bookLabels.byAuthor': 'por {author}',
  'bookLabels.removedFromServer': 'eliminado del servidor',
  'bookLabels.updateAvailable': 'actualización disponible',
  'bookLabels.cancelDownloadFor': 'Cancelar descarga de {title}',
  'bookLabels.downloadProgressFor': 'Progreso de descarga de {title}',
  'bookLabels.downloadInProgress': 'Descarga en curso',
  'bookLabels.percentDownloaded': '{percent}% descargado',
  'bookLabels.openBook': 'Abrir {title}',
  'bookLabels.downloadedForOffline': 'descargado para leer sin conexión',
  'bookLabels.percentComplete': '{percent}% completado',
  'bookLabels.bookActionsFor': 'Acciones del libro {title}',

  // Server continuity confirmation dialogs
  'continuity.differentAccount.title': '¿Restablecer la biblioteca local para esta cuenta?',
  'continuity.differentAccount.body':
    'Estas credenciales pertenecen a otra cuenta de Kavita. Restablecer borrará tus libros guardados, descargas, marcadores, resaltados, notas y el progreso de lectura sin sincronizar de este dispositivo.',
  'continuity.incompatibleLibraries.title': '¿Restablecer la biblioteca local para este servidor?',
  'continuity.incompatibleLibraries.body':
    'Las bibliotecas de libros de este servidor no coinciden con tu biblioteca guardada. Restablecer borrará tus libros guardados, descargas, marcadores, resaltados, notas y el progreso de lectura sin sincronizar de este dispositivo.',
  'continuity.unverified.title':
    '¿Conservar tu biblioteca guardada o restablecer los datos locales?',
  'continuity.unverified.body':
    'Turnleaf no pudo verificar automáticamente si esta conexión usa la misma cuenta de Kavita. Conserva tu biblioteca guardada si es la misma cuenta o restablece los datos locales si estás cambiando de cuenta.',
  'continuity.crossOriginVerified.body':
    'Se verificó la cuenta de Kavita {username} al cambiar el origen del servidor de {previousOrigin} a {nextOrigin}. Conserva tu biblioteca guardada si ambas direcciones apuntan al mismo servidor Kavita o restablece los datos locales si se trata de un servidor distinto.',
  'continuity.confirmReset.title': '¿Confirmar el restablecimiento de datos locales?',
  'continuity.confirmReset.body':
    'Al restablecer se eliminan permanentemente los libros locales, descargas, marcadores, resaltados, notas y el progreso no sincronizado de este dispositivo antes de cargar la nueva biblioteca. Esta acción no se puede deshacer.',
  'continuity.gateDismissed.banner':
    'Los libros en línea, la carga de portadas y la sincronización de progreso permanecen en pausa hasta que revises esta conexión del servidor. Los libros descargados siguen disponibles.',
  'continuity.gateDismissed.reviewAction': 'Revisar conexión',
  'continuity.keepAction': 'Conservar biblioteca guardada',
  'continuity.keepingAction': 'Conservando biblioteca…',
  'continuity.resetAction': 'Restablecer datos locales',
  'continuity.resettingAction': 'Restableciendo…',
  'continuity.detail.server': 'Servidor',
  'continuity.detail.account': 'Cuenta de Kavita',
  'continuity.detail.accountUnverified': 'Sin verificar',
  'continuity.detail.libraries': 'Bibliotecas',
  'continuity.detail.localData': 'En este dispositivo',
  'continuity.detail.booksOne': '{count} libro guardado',
  'continuity.detail.booksOther': '{count} libros guardados',
  'continuity.detail.downloadsOne': '{count} descarga',
  'continuity.detail.downloadsOther': '{count} descargas',
  'continuity.detail.pendingSyncOne': '{count} sincronización pendiente',
  'continuity.detail.pendingSyncOther': '{count} sincronizaciones pendientes',
  'notesBackup.scopeHeading': 'Incluir en copia y restauración',
  'notesBackup.scopeNotesLabel': 'Notas de lectura y progreso',
  'notesBackup.scopeNotesHint': 'Marcadores, resaltados, anotaciones y posiciones',
  'notesBackup.scopePreferencesLabel': 'Preferencias del lector y de la app',
  'notesBackup.scopePreferencesHint':
    'Tipografía y ajustes de hardware, tema, idioma, vista de biblioteca',
  'notesBackup.restoredPreferencesOnly':
    'Se restauraron los ajustes del lector y las preferencias de la app.',
  'notesBackup.restoredBooksAndPreferencesOne':
    'Se restauró {count} libro, los ajustes del lector y las preferencias de la app.',
  'notesBackup.restoredBooksAndPreferencesOther':
    'Se restauraron {count} libros, los ajustes del lector y las preferencias de la app.',
  'notesBackup.restoredBooksAndPreferencesWithSkippedOne':
    'Se restauró {count} libro, los ajustes del lector y las preferencias de la app ({skipped} sin sincronizar omitidos).',
  'notesBackup.restoredBooksAndPreferencesWithSkippedOther':
    'Se restauraron {count} libros, los ajustes del lector y las preferencias de la app ({skipped} sin sincronizar omitidos).',
  'notesBackup.summaryPreferencesIncluded':
    'Ajustes del lector y preferencias de la app restaurados.',
  'notesBackup.summaryPreferencesOnlyHeading': 'Preferencias del lector y de la app restauradas',
};
