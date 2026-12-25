import type { PartialMessages } from './en';

export const pt: PartialMessages = {
  'settings.notesBackupTitle': 'Backup de notas e progresso de leitura',
  'settings.notesBackupDescription':
    'Salve marcadores, destaques, notas e posições locais de leitura em um backup JSON, ou exporte as notas como Markdown.',
  'notesBackup.exportJsonBackup': 'Exportar backup JSON',
  'notesBackup.exportMarkdown': 'Exportar Markdown',
  'notesBackup.exportBackupFirst': 'Exportar backup primeiro',
  'notesBackup.exportingBackup': 'Exportando…',
  'notesBackup.markdownHeading': 'Notas de leitura',
  'notesBackup.copyJsonBackup': 'Copiar backup JSON',
  'notesBackup.restoreJsonBackup': 'Restaurar backup JSON',
  'notesBackup.pasteJsonBackup': 'Colar backup JSON',
  'notesBackup.hidePasteRestore': 'Ocultar restauração do JSON colado',
  'notesBackup.pasteJsonLabel': 'Cole o JSON das notas de leitura do Turnleaf',
  'notesBackup.pasteJsonHint':
    'Cole um objeto JSON de backup do Turnleaf versão 2 ou 3 exportado deste servidor Kavita (incluindo serverFingerprint e books).',
  'notesBackup.restorePastedJson': 'Restaurar JSON colado',
  'notesBackup.exportedReadingNotes': 'Notas de leitura exportadas',
  'notesBackup.selectAll': 'Selecionar tudo',
  'notesBackup.copied': 'O JSON das notas de leitura foi copiado para a área de transferência.',
  'notesBackup.markdownCopied':
    'O Markdown das notas de leitura foi copiado para a área de transferência.',
  'notesBackup.downloaded': 'O backup JSON das notas de leitura foi baixado.',
  'notesBackup.downloadedMarkdown': 'O Markdown das notas de leitura foi baixado.',
  'notesBackup.savedJson': 'Backup JSON das notas de leitura salvo como {filename}.',
  'notesBackup.savedMarkdown': 'Markdown das notas de leitura salvo como {filename}.',
  'notesBackup.copyFallback':
    'A área de transferência não está disponível. Selecione e copie o texto do campo abaixo.',
  'notesBackup.emptyLibrary': 'Ainda não há marcadores ou destaques salvos para exportar.',
  'notesBackup.emptyBackup': 'O arquivo de backup não continha marcadores ou destaques.',
  'notesBackup.restoredOne': 'Marcadores e notas restaurados para {count} livro.',
  'notesBackup.restoredOther': 'Marcadores e notas restaurados para {count} livros.',
  'notesBackup.restoredWithSkippedOne':
    'Marcadores e notas restaurados para {count} livro ({skipped} não sincronizados ignorados).',
  'notesBackup.restoredWithSkippedOther':
    'Marcadores e notas restaurados para {count} livros ({skipped} não sincronizados ignorados).',
  'notesBackup.summaryHeadingBooksOnlyOne': '{count} livro restaurado',
  'notesBackup.summaryHeadingBooksOnlyOther': '{count} livros restaurados',
  'notesBackup.summaryHeadingWithPositionsOneBookOnePos':
    '{books} livro e {positions} posição de leitura restaurados',
  'notesBackup.summaryHeadingWithPositionsOneBookOtherPos':
    '{books} livro e {positions} posições de leitura restaurados',
  'notesBackup.summaryHeadingWithPositionsOtherBookOnePos':
    '{books} livros e {positions} posição de leitura restaurados',
  'notesBackup.summaryHeadingWithPositionsOtherBookOtherPos':
    '{books} livros e {positions} posições de leitura restaurados',
  'notesBackup.summarySkippedOne': '{count} item ignorado',
  'notesBackup.summarySkippedOther': '{count} itens ignorados',
  'notesBackup.summaryNoteCountOne': '{count} nota',
  'notesBackup.summaryNoteCountOther': '{count} notas',
  'notesBackup.summaryMoreBooks': '+{count} mais',
  'notesBackup.confirmMismatchTitle': 'Restaurar backup de outro servidor ou conta?',
  'notesBackup.confirmMismatchBody':
    'Este backup foi exportado de outra conta ou endereço de servidor Kavita. Os livros correspondentes na sua biblioteca atual ainda podem ser restaurados.',
  'notesBackup.confirmMismatchAction': 'Restaurar livros correspondentes',
  'notesBackup.readFailed': 'O Turnleaf não conseguiu ler os marcadores e notas salvos.',
  'notesBackup.restoreFailed': 'O Turnleaf não conseguiu restaurar o backup das notas de leitura.',
  'notesBackup.fileReadFailed': 'Não foi possível ler o arquivo de backup selecionado.',
  'notesBackup.exportFailed':
    'Não foi possível salvar o arquivo exportado. Tente exportar novamente.',
  'notesBackup.error.tooLarge': 'O arquivo de backup é grande demais para importar com segurança.',
  'notesBackup.error.invalidJson': 'O arquivo de backup não contém JSON válido.',
  'notesBackup.error.notObject':
    'O arquivo não contém um objeto de backup de notas de leitura do Turnleaf.',
  'notesBackup.error.unsupportedFormat':
    'Formato não compatível. Selecione um backup JSON de notas de leitura do Turnleaf.',
  'notesBackup.error.missingBooks': 'A lista de livros está ausente no arquivo de backup.',
  'notesBackup.error.tooManyBooks': 'O arquivo de backup contém livros demais.',
  'notesBackup.error.invalidBookEntry': 'O arquivo de backup contém uma entrada de livro inválida.',
  'notesBackup.error.invalidBookId':
    'O arquivo de backup contém um identificador de livro inválido.',
  'notesBackup.error.bookmarksNotArray':
    'Os marcadores de "{bookId}" precisam ser uma matriz JSON.',
  'notesBackup.error.annotationsNotArray':
    'As anotações de "{bookId}" precisam ser uma matriz JSON.',
  'notesBackup.error.tooManyBookmarks': 'O backup contém marcadores demais para "{bookId}".',
  'notesBackup.error.tooManyAnnotations': 'O backup contém anotações demais para "{bookId}".',
  'notesBackup.error.invalidServerFingerprint':
    'O arquivo de backup não contém uma identidade de servidor válida.',
  'notesBackup.error.serverIdentityUnavailable':
    'O Turnleaf não conseguiu verificar a identidade do servidor salvo. Conecte-se novamente e tente outra vez.',
  'notesBackup.error.serverMismatch':
    'Este backup pertence a outro servidor ou conta Kavita. Nenhuma nota foi alterada.',
  'notesBackup.error.noMatchingBooks': 'Este backup não contém notas para o servidor conectado.',
  'notesBackup.error.noSyncedMatchingBooks':
    '{skipped} livros não sincronizados do backup foram ignorados. Sincronize sua biblioteca e tente novamente.',

  // Common actions
  'common.cancel': 'Cancelar',
  'common.close': 'Fechar',
  'common.save': 'Salvar',
  'common.delete': 'Excluir',
  'common.dismiss': 'Dispensar',
  'common.retry': 'Tentar novamente',
  'common.back': 'Voltar',
  'common.system': 'Sistema',
  'common.light': 'Claro',
  'common.dark': 'Escuro',
  'common.eink': 'Tinta eletrônica',
  'common.opensInNewTab': '(abre em uma nova aba)',
  'confirm.errorFailed': 'Não foi possível concluir a ação. Tente novamente.',

  // App shell, startup & release banner
  'app.openingAriaLabel': 'Abrindo o Turnleaf',
  'app.setupToolbarAriaLabel': 'Aparência e idioma de configuração',
  'app.openingLibrary': 'Abrindo sua biblioteca…',
  'app.startupErrorTitle': 'Não foi possível abrir o Turnleaf',
  'app.updateAvailable': 'Atualização disponível',
  'app.updateFoundAtStartup': 'Uma versão mais recente do GitHub foi encontrada na inicialização.',
  'app.updateFoundManual': 'Uma versão mais recente do GitHub está disponível.',
  'app.downloadApk': 'Baixar APK',
  'app.releaseNotes': 'Notas da versão',
  'app.releasePublishedOn': 'Publicado em {date}',
  'app.releaseApkSize': 'APK de {size} MB',
  'app.enterAuthKey': 'Inserir chave de autenticação',
  'app.resetLocalData': 'Redefinir dados locais',
  'app.resetLocalDataConfirmTitle': 'Redefinir os dados locais?',
  'app.resetting': 'Redefinindo…',
  'app.resetLocalDataConfirm':
    'Redefinir os dados locais? Isso apaga o progresso de leitura, marcadores, destaques, notas, as configurações e a configuração do servidor salvos. Os arquivos EPUB baixados válidos permanecem neste dispositivo e são reconectados após a sincronização da biblioteca.',
  'app.error.credentialReadFailed':
    'O Turnleaf não conseguiu ler a chave Kavita salva. Tente novamente ou insira a chave outra vez.',
  'app.error.databaseOpenFailed':
    'O Turnleaf não conseguiu abrir seus dados locais. Tente novamente primeiro; redefinir é o último recurso e apaga o progresso de leitura e as configurações salvos.',
  'app.error.databaseResetFailed':
    'Não foi possível redefinir os dados locais. Seus arquivos EPUB baixados foram mantidos; tente novamente ou reinstale o aplicativo.',
  'app.error.viewLoadFailed':
    'O Turnleaf não conseguiu carregar esta tela. Tente novamente ou recarregue o aplicativo.',

  // Onboarding & reconnect
  'onboarding.defaultLibraryName': 'Livros',
  'onboarding.titleReconnect': 'Reconectar ao Kavita',
  'onboarding.titleWelcomeLine1': 'Seus livros,',
  'onboarding.titleWelcomeLine2': 'sempre à mão.',
  'onboarding.subtitleReconnectNewAddress':
    'Insira uma nova chave de autenticação para o endereço do servidor abaixo para reabrir sua biblioteca salva.',
  'onboarding.subtitleReconnectSaved':
    'Insira uma nova chave de autenticação para {baseUrl} para reabrir sua biblioteca salva.',
  'onboarding.subtitleWelcome':
    'Conecte-se diretamente ao Kavita. Baixe livros EPUB e mantenha sua página sincronizada entre dispositivos.',
  'onboarding.serverAddressLabel': 'Endereço do servidor Kavita',
  'onboarding.newServerAddressLabel': 'Novo endereço do servidor Kavita',
  'onboarding.allowHttp':
    'Permitir HTTP sem criptografia. Qualquer pessoa nesta rede pode observar seu tráfego de leitura e sua chave de autenticação.',
  'onboarding.useSavedAddress': 'Usar endereço salvo',
  'onboarding.changeServerAddress': 'Alterar endereço do servidor',
  'onboarding.changeAddressNote':
    'Use isso apenas quando o novo endereço apontar para o mesmo servidor e bibliotecas do Kavita.',
  'onboarding.authKeyLabel': 'Chave de autenticação',
  'onboarding.showKey': 'Mostrar chave',
  'onboarding.hideKey': 'Ocultar chave',
  'onboarding.authKeyHelp':
    'Crie esta chave no Kavita para uma conta dedicada sem privilégios de administrador para limitar o risco no servidor caso uma chave vaze. Você pode alternar entre suas bibliotecas de livros e light novels na visualização da biblioteca.',
  'onboarding.libraryNameLabel': 'Nome da biblioteca',
  'onboarding.optional': 'Opcional',
  'onboarding.testingConnection': 'Testando conexão…',
  'onboarding.connectButton': 'Conectar ao Kavita',
  'onboarding.reconnectButton': 'Reconectar ao Kavita',
  'onboarding.gettingStartedTitle': 'Primeiros passos',
  'onboarding.step1Lead': '1. Conecte.',
  'onboarding.step1Body': 'O Turnleaf verifica o endereço e a chave antes de salvá-los.',
  'onboarding.step2Lead': '2. Baixe.',
  'onboarding.step2Body':
    'Use a ação de download de um livro para manter o EPUB disponível offline.',
  'onboarding.step3Lead': '3. Continue.',
  'onboarding.step3Body':
    'Sua posição de leitura é salva localmente e sincronizada quando o Kavita estiver acessível.',
  'onboarding.error.acceptHttp': 'Confirme que você aceita uma conexão HTTP não criptografada.',
  'onboarding.error.missingAuthKey': 'Insira uma chave de autenticação do Kavita.',
  'onboarding.error.noBookLibraries':
    'Esta conta não tem bibliotecas de livros ou light novels. Outros tipos de mídia não são suportados.',
  'onboarding.error.apiNotFound404':
    'A API do Kavita não foi encontrada neste endereço (404). Verifique o endereço do servidor ou o subcaminho do proxy reverso, ou cole sua URL OPDS do Kavita.',
  'onboarding.error.reconnectSaveFailed':
    'O novo endereço foi testado com sucesso, mas a configuração local não pôde ser salva. A conexão e a chave salvas foram mantidas; tente reconectar.',
  'onboarding.error.reconnectCleanupFailed':
    'O novo endereço foi testado com sucesso, mas a configuração local não pôde ser salva e a nova chave não pôde ser removida. A conexão salva foi mantida; tente reconectar.',
  'onboarding.error.setupSaveFailed':
    'A conexão funcionou, mas a configuração local não pôde ser salva. Nenhuma chave foi mantida; tente novamente.',
  'onboarding.error.setupCleanupFailed':
    'A conexão funcionou, mas a configuração local não pôde ser salva e a chave não pôde ser removida. Tente novamente ou remova o servidor nas configurações.',
  'onboarding.error.setupFailed': 'O Turnleaf não conseguiu concluir a configuração.',
  'onboarding.error.emptyServerUrl': 'Insira o endereço do seu servidor Kavita.',
  'onboarding.error.invalidServerUrl': 'Insira uma URL de servidor Kavita HTTP ou HTTPS válida.',
  'onboarding.error.serverUrlCredentialsOrQuery':
    'Remova as credenciais e os parâmetros de consulta do endereço do servidor.',
  'onboarding.error.credentialSaveFailed':
    'O Turnleaf não conseguiu salvar a chave do Kavita no armazenamento seguro.',
  'kavita.error.authRejected': 'O Kavita rejeitou esta chave de autenticação.',
  'kavita.error.network':
    'Não foi possível conectar ao servidor Kavita. Verifique o endereço e sua conexão de rede.',
  'kavita.error.serverStatus': 'O Kavita retornou HTTP {status}.',
  'kavita.error.server': 'O Kavita retornou um erro do servidor.',
  'kavita.error.invalidResponse': 'O Kavita retornou uma resposta inesperada.',
  'kavita.error.redirectHttpsToHttp':
    'O Kavita redirecionou de HTTPS para HTTP inseguro. Verifique a configuração de proxy do servidor.',
  'kavita.error.redirectHttpToHttps':
    'O Kavita redirecionou de HTTP para HTTPS. Atualize o endereço salvo para o endereço HTTPS final.',
  'kavita.error.redirectDifferentServer':
    'O Kavita redirecionou para um servidor diferente. Atualize o endereço salvo para o endereço final.',
  'kavita.error.redirectOpaque':
    'O Kavita redirecionou, mas o navegador não pôde verificar o destino com segurança. Atualize o endereço salvo para o endereço final do Kavita.',
  'kavita.error.redirectUnsupportedStatus':
    'O Kavita retornou um tipo de redirecionamento que o Turnleaf não pode seguir. Atualize o endereço salvo para o endereço final da API.',
  'kavita.error.redirectMissingLocation': 'O Kavita redirecionou sem um endereço de destino.',
  'kavita.error.redirectInvalidLocation':
    'O Kavita retornou um endereço de redirecionamento inválido.',
  'kavita.error.redirectPostMethodChanged':
    'O Kavita redirecionou uma solicitação POST com um status que altera seu método. Atualize o endereço salvo para o endereço final da API.',
  'kavita.error.redirectTooMany':
    'O Kavita redirecionou vezes demais. Verifique o endereço do servidor salvo.',
  'kavita.error.redirectLoop':
    'O Kavita redirecionou em loop. Verifique o endereço do servidor salvo.',

  // Diagnostics panel
  'diagnostics.title': 'Diagnóstico',
  'diagnostics.compactTitle': 'Diagnóstico ({count})',
  'diagnostics.compactNote':
    'Exclui endereço do servidor, chave de autenticação e títulos de livros.',
  'diagnostics.description':
    'Copie ou baixe detalhes recentes de inicialização, conexão e download de livros. O registro inclui rotas de API, status HTTP e categorias de erro, permanecendo no armazenamento privado até ser limpo. Revise antes de compartilhar.',
  'diagnostics.copy': 'Copiar diagnóstico',
  'diagnostics.download': 'Baixar registro',
  'diagnostics.view': 'Ver diagnóstico',
  'diagnostics.hide': 'Ocultar diagnóstico',
  'diagnostics.clear': 'Limpar diagnóstico',
  'diagnostics.manualCopyHint':
    'Se copiar ou baixar não estiver disponível, selecione todo o texto abaixo e copie manualmente.',
  'diagnostics.logAriaLabel': 'Registro de diagnóstico do Turnleaf',
  'diagnostics.selectAll': 'Selecionar todo o texto',
  'diagnostics.copied': 'Diagnóstico copiado. Revise antes de compartilhar.',
  'diagnostics.copyUnavailable':
    'Não é possível copiar aqui. Abra o registro abaixo para selecionar e copiar, ou baixe-o.',
  'diagnostics.savedToDocuments': 'Salvo como {filename}. Revise antes de compartilhar.',
  'diagnostics.downloadReviewHint':
    'Revise o registro antes de compartilhar. Se o arquivo não foi baixado, selecione e copie abaixo.',
  'diagnostics.downloadUnavailable':
    'O download não está disponível aqui. Selecione todo o texto abaixo para copiar manualmente.',
  'diagnostics.exportFailed':
    'Não foi possível salvar o log de diagnóstico. Tente baixar novamente.',
  'diagnostics.cleared': 'Diagnóstico limpo.',

  // Library header, search, filters & views
  'library.skipToSearch': 'Ir para a pesquisa da biblioteca',
  'library.skipToBooks': 'Ir para os livros da biblioteca',
  'library.openingReader': 'Abrindo leitor…',
  'library.readerLoadError':
    'O Turnleaf não conseguiu carregar o leitor. Recarregue o aplicativo para tentar novamente.',
  'library.backToLibrary': 'Voltar à biblioteca',
  'library.refreshing': 'Atualizando biblioteca',
  'library.booksCount': '{visible} de {total} livros',
  'library.booksCountSentence': '{visible} de {total} livros.',
  'library.openSettingsAriaLabel': 'Abrir configurações',
  'library.settingsTitle': 'Configurações',
  'library.refreshLibraryAriaLabel': 'Atualizar biblioteca',
  'library.refreshTitle': 'Atualizar',
  'library.continueReadingNextVolume': 'Continuar lendo · Próximo volume',
  'library.continueReadingNextPart': 'Continuar lendo · Próxima parte',
  'library.continueReadingNextInList': 'Continuar lendo · Próximo na lista',
  'library.downloadToResumeSuffix': '· Baixar para retomar',
  'library.unavailableOfflineSuffix': '· Indisponível offline',
  'library.continueReading': 'Continuar lendo',
  'library.unknownAuthor': 'Autor desconhecido',
  'library.complete': 'concluído',
  'library.completeRemovedFromServer': 'concluído, removido do servidor',
  'library.searchLabel': 'Pesquisar na biblioteca',
  'library.searchPlaceholder': 'Pesquisar livros ou autores',
  'library.clearSearch': 'Limpar pesquisa',
  'library.filtersAriaLabel': 'Filtros da biblioteca',
  'library.downloadedShort': 'Baixados',
  'library.downloadedOnly': 'Somente baixados',
  'library.readingStatus': 'Status de leitura',
  'library.chipReadingStatus': 'Status: {status}',
  'library.readingStatusNotCompleted': 'Não concluídos',
  'library.readingStatusAll': 'Todos',
  'library.readingStatusUnread': 'Não lidos',
  'library.readingStatusInProgress': 'Em andamento',
  'library.readingStatusCompleted': 'Concluídos',
  'library.showFilters': 'Mostrar filtros da biblioteca',
  'library.hideFilters': 'Ocultar filtros da biblioteca',
  'library.moreFiltersTooltip': 'Mais filtros e ordenação',
  'library.clearFiltersAriaLabel': 'Limpar filtros da biblioteca',
  'library.clearFiltersTooltip': 'Limpar filtros',
  'library.moreFiltersTitle': 'Mais filtros',
  'library.filtersActive': 'Filtros ativos',
  'library.sortOrder': 'Ordenar por',
  'library.sortTitle': 'Título',
  'library.sortAuthor': 'Autor',
  'library.sortRecent': 'Lidos recentemente',
  'library.sortAdded': 'Adicionados recentemente',
  'library.sortSize': 'Tamanho do arquivo',
  'library.sortRating': 'Avaliação',
  'library.ratingBadge': 'Avaliado com {rating} de 5',
  'library.sortSequence': 'Ordem da lista de leitura',
  'library.shelvesAriaLabel': 'Estantes da biblioteca',
  'library.shelfAll': 'Todos os livros',
  'library.shelfWantToRead': 'Quero ler',
  'library.shelfHighlights': 'Destaques',
  'library.highlightsSearchPlaceholder': 'Pesquisar destaques e notas',
  'library.highlightsFiltersAriaLabel': 'Filtros de destaques',
  'library.highlightsBookFilterAriaLabel': 'Filtrar destaques por livro',
  'library.highlightsWithNotes': 'Com notas',
  'library.highlightsCount': '{visible} de {total} destaques',
  'library.loadingHighlights': 'Carregando destaques…',
  'library.highlightsLoadFailed': 'Não foi possível carregar os destaques salvos.',
  'library.retryLoadHighlights': 'Tentar novamente',
  'library.noHighlightsYet': 'Ainda não há destaques salvos.',
  'library.noHighlightsMatch': 'Nenhum destaque corresponde à sua pesquisa ou filtros.',
  'library.clearHighlightFilters': 'Limpar filtros de destaques',
  'library.openInBook': 'Abrir no livro',
  'library.openHighlightInBookAriaLabel': 'Abrir destaque em {title}',
  'library.highlightOfflineUnavailable': 'Indisponível offline · Livro não baixado',
  'library.highlightRemovedUnavailable': 'Indisponível no Kavita · Livro não baixado',
  'library.shelfReadingListLabel': 'Lista: {title}',
  'library.shelfCollectionLabel': 'Coleção: {title}',
  'library.fallbackLibraryName': 'Biblioteca {id}',
  'library.moreShelvesAriaLabel': 'Mais estantes da biblioteca',
  'library.moreShelvesPlaceholder': 'Mais estantes ({count})',
  'library.author': 'Autor',
  'library.allAuthors': 'Todos os autores',
  'library.series': 'Série',
  'library.allSeries': 'Todas as séries',
  'library.genre': 'Gênero',
  'library.allGenres': 'Todos os gêneros',
  'library.tag': 'Tag',
  'library.allTags': 'Todas as tags',
  'library.clearAuthorChipAriaLabel': 'Autor: {author}, limpar filtro',
  'library.clearSeriesChipAriaLabel': 'Série: {series}, limpar filtro',
  'library.clearGenreChipAriaLabel': 'Gênero: {genre}, limpar filtro',
  'library.clearTagChipAriaLabel': 'Tag: {tag}, limpar filtro',
  'library.clearFilterValue': 'Limpar filtro de {label}',
  'library.filterSelectedAnnouncement': '{label}: {value}',
  'library.filterMatchesShown': '{shown} opções disponíveis.',
  'library.filterMatchesTruncated': 'Mostrando {shown} de {total} opções. Digite para filtrar.',
  'library.filterNoMatches': 'Nenhuma opção correspondente.',
  'library.activeFiltersAriaLabel': 'Filtros ativos',
  'library.activeFiltersCountNone': 'Nenhum filtro ativo.',
  'library.activeFiltersCountOne': '{count} filtro ativo.',
  'library.activeFiltersCountOther': '{count} filtros ativos.',
  'library.chipShelf': 'Estante: {shelf}',
  'library.removeShelfFilter': 'Remover filtro de estante: {shelf}',
  'library.chipSort': 'Ordem: {sort}',
  'library.removeSortFilter': 'Remover ordenação: {sort}',
  'library.chipAuthor': 'Autor: {author}',
  'library.chipSeries': 'Série: {series}',
  'library.chipGenre': 'Gênero: {genre}',
  'library.chipTag': 'Tag: {tag}',
  'library.viewAriaLabel': 'Visualização da biblioteca',
  'library.viewGrid': 'Grade',
  'library.viewList': 'Lista',
  'library.booksSectionAriaLabel': 'Livros',
  'library.removedFromServer': 'Removido do servidor',
  'library.updateAvailable': 'Atualização disponível',
  'library.unavailableSavedOffline': 'Indisponível no Kavita · Salvo offline',
  'library.unavailableNotesSaved': 'Indisponível no Kavita · Notas salvas',
  'library.readingProgressFor': 'Progresso de leitura de {title}',
  'library.percentComplete': '{percent}% concluído',
  'library.moreActions': 'Mais ações',

  // Library states & banners
  'library.openingSavedLibrary': 'Abrindo sua biblioteca salva…',
  'library.noEpubBooks': 'Nenhum livro EPUB encontrado.',
  'library.refreshingButton': 'Atualizando…',
  'library.refreshLibraryButton': 'Atualizar biblioteca',
  'library.noBooksMatch': 'Nenhum livro corresponde à sua pesquisa.',
  'library.noBooksInShelf': 'Nenhum livro em {shelf}.',
  'library.noBooksMatchFilters': 'Nenhum livro corresponde aos filtros ativos: {filters}.',
  'library.showAllBooks': 'Mostrar todos os livros',
  'library.clearActiveFilters': 'Limpar filtros',
  'library.clearSearchAndFilters': 'Limpar pesquisa e filtros',
  'library.openingDownloadedBook': 'Abrindo livro baixado…',
  'library.openOffline': 'Abrir offline',
  'library.downloadProgressFallback': 'Progresso de download do livro',
  'library.cleaningUp': 'Limpando…',
  'library.manageStorage': 'Gerenciar armazenamento',
  'library.retryCleanup': 'Tentar limpeza novamente',
  'library.retryDownload': 'Tentar download novamente',
  'library.syncFailedOne': '{count} atualização de progresso falhou e continua na fila.',
  'library.syncFailedOther': '{count} atualizações de progresso falharam e continuam na fila.',
  'library.syncPendingOne': '{count} atualização de progresso aguardando sincronização.',
  'library.syncPendingOther': '{count} atualizações de progresso aguardando sincronização.',
  'library.lastError': 'Último erro: {error}',
  'library.syncErrorHint':
    'Verifique sua conexão com o Kavita ou abra as Configurações para copiar o diagnóstico.',
  'library.retrying': 'Tentando novamente…',
  'library.retrySync': 'Tentar sincronizar novamente',
  'library.conflictPausedOne': 'Um conflito de leitura pausou a sincronização de {title}.',
  'library.conflictPausedOther':
    '{count} livros têm conflitos de leitura pausando a sincronização.',
  'library.conflictPositions':
    'Este dispositivo está em {localPercent}% e o Kavita está em {remotePercent}%. Escolha onde continuar.',
  'library.conflictChooseWhere': 'Escolha onde continuar.',
  'library.reviewConflict': 'Revisar conflito',
  'library.conflictBadge': 'Conflito',
  'library.conflictChooseBook': 'Escolha um livro para revisar sua posição de leitura.',
  'library.reviewConflictShort': 'Revisar',
  'library.reviewConflictForBook': 'Revisar conflito de {title}',
  'library.conflictBadgeAriaLabel': 'Conflito: revisar {title}',
  'library.msg.conflictReviewOffline':
    'Não foi possível carregar o progresso do Kavita offline. Conecte-se ao Kavita e tente novamente.',
  'library.msg.conflictReviewFailed':
    'Não foi possível carregar o progresso do Kavita agora. Verifique sua conexão e tente novamente.',
  'library.msg.syncConflictPaused':
    'Um conflito de leitura pausou a sincronização. Revise o conflito para escolher onde continuar.',

  // Library status & error messages
  'library.msg.offlineShowingSaved': 'Sem conexão de rede. Mostrando sua biblioteca salva.',
  'library.msg.offlineConnectToLoad':
    'Sem conexão de rede. Conecte-se ao Kavita para carregar sua biblioteca.',
  'library.msg.showingSaved': 'Mostrando sua biblioteca salva.',
  'library.msg.noSavedBooksYet': 'Ainda não há livros salvos.',
  'library.msg.syncOffline':
    'Offline. O progresso de leitura tentará sincronizar quando o Kavita estiver disponível.',
  'library.msg.progressSynced': 'Progresso de leitura sincronizado.',
  'library.msg.syncAuthRejected':
    'O Kavita rejeitou a chave salva. Atualize-a nas Configurações para sincronizar o progresso.',
  'library.msg.syncWaiting':
    'Parte do progresso de leitura está aguardando sincronização. Tente novamente quando o Kavita estiver disponível.',
  'library.msg.bookReadyOffline': '{title} está pronto offline.',
  'library.msg.refreshedCanRetry':
    'Estado da biblioteca atualizado. Você pode tentar baixar novamente.',
  'library.msg.incompleteDetails':
    'O Kavita retornou alguns detalhes incompletos. Os livros disponíveis foram atualizados e os salvos foram mantidos. Abra as Configurações para copiar o diagnóstico se faltarem livros.',
  'library.msg.refreshAuthRejected':
    'O Kavita rejeitou a chave salva. Atualize-a nas Configurações. {savedBooks}',
  'library.msg.refreshInvalidUrl':
    'A URL salva do servidor Kavita é inválida. Atualize-a nas Configurações. {savedBooks}',
  'library.msg.refreshNetworkFailed': 'Não foi possível conectar ao servidor Kavita. {savedBooks}',
  'library.msg.refreshHttpStatus': 'O Kavita retornou HTTP {status} ao atualizar. {savedBooks}',
  'library.msg.refreshInvalidResponse':
    'O Kavita retornou uma resposta de catálogo inesperada. Abra as Configurações para copiar o diagnóstico. {savedBooks}',
  'library.msg.refreshFailed': 'Não foi possível atualizar a biblioteca do Kavita. {savedBooks}',
  'library.msg.downloadBusy':
    'Um livro já está sendo baixado ou limpo. Tente novamente quando terminar.',
  'library.msg.downloadOffline':
    'Sem conexão de rede. Conecte-se ao Kavita para baixar este livro.',
  'library.msg.downloadCancelled': 'Download de {title} cancelado.',
  'library.msg.downloadingBook': 'Baixando {title}…',
  'library.msg.downloadAuthRejected':
    'O Kavita rejeitou a autenticação para este download. Verifique sua chave de API.',
  'library.msg.downloadDenied':
    'O Kavita negou o download. Verifique as permissões de download da sua conta.',
  'library.msg.downloadInvalidUrl': 'A URL de download do Kavita é inválida.',
  'library.msg.downloadHttpStatus': 'O Kavita retornou HTTP {status} durante o download.',
  'library.msg.downloadConnectionFailed':
    'O Turnleaf não conseguiu se conectar ao Kavita para baixar este livro.',
  'library.msg.downloadInvalidResponse':
    'O Kavita retornou uma resposta inesperada durante o download.',
  'library.msg.downloadValidationFailed': 'O arquivo baixado não é um arquivo EPUB válido.',
  'library.msg.downloadTransferFailed': 'A transferência do arquivo falhou.',
  'library.msg.downloadSaveFailed': 'O Turnleaf não conseguiu salvar o livro neste dispositivo.',
  'library.msg.downloadStorageFull':
    'Não há espaço de armazenamento suficiente neste dispositivo para salvar este livro. Libere espaço e tente novamente.',
  'library.msg.downloadCleanupFailed':
    'O Turnleaf não conseguiu salvar o livro nem remover o arquivo local. Tente a limpeza novamente.',
  'library.msg.downloadStatusUnconfirmed':
    'O download terminou, mas não foi possível verificar seu status salvo. Atualize antes de tentar novamente.',
  'library.msg.openSettingsForDiagnostics': 'Abra as Configurações para copiar o diagnóstico.',
  'library.msg.removingLeftover': 'Removendo arquivo local restante…',
  'library.msg.leftoverRemoved':
    'O arquivo local restante foi removido. Você pode tentar baixar novamente.',
  'library.msg.leftoverRemoveFailed':
    'O Turnleaf ainda não conseguiu remover o arquivo local. Tente limpar novamente mais tarde.',
  'library.msg.removeBusy':
    'Aguarde o download ou a limpeza atual terminar antes de remover um livro.',
  'library.msg.storageError': 'erro de armazenamento',
  'library.msg.removeStatusFailed':
    'O arquivo de {title} foi removido, mas o Turnleaf não pôde atualizar seu status salvo. Tente remover novamente.',
  'library.msg.removeFailed': 'Não foi possível remover {title}: {detail}',
  'library.msg.openReadFailed':
    'O Turnleaf não conseguiu ler o livro baixado. O arquivo foi mantido. Tente abri-lo novamente.',
  'library.msg.openProgressFailed':
    'O Turnleaf não conseguiu carregar a posição de leitura salva. Tente abrir o livro novamente.',
  'library.msg.downloadedFileMissingOffline':
    'O arquivo baixado está ausente. Conecte-se ao Kavita para baixá-lo novamente.',
  'library.msg.downloadedFileMissing': 'O arquivo baixado está ausente. Baixe-o novamente.',
  'library.msg.savedPositionChangedReopen':
    'A posição de leitura salva mudou. Abra o livro novamente.',
  'library.msg.saveRemotePositionFailed':
    'O Turnleaf não conseguiu salvar a posição de leitura do Kavita. Abra o livro novamente.',
  'library.msg.bookUnavailableFromKavita': 'Este livro não está disponível no Kavita no momento.',
  'library.msg.removedNotesRetained':
    '{title} não está mais disponível no Kavita, então seu EPUB não pode ser baixado. Os marcadores e notas locais permanecem salvos neste dispositivo.',
  'library.msg.couldNotDownloadBook': 'O Turnleaf não conseguiu baixar este livro.',
  'library.msg.kavitaUnavailableSavedHere':
    'O Kavita está indisponível. Sua posição de leitura foi salva aqui.',
  'library.msg.progressWaitingToUpload':
    'O progresso de leitura está salvo aqui e ainda aguarda envio.',
  'library.msg.newerPositionSavedHere':
    'Uma posição mais recente está salva aqui. Sincronize novamente para enviá-la.',
  'library.msg.savedPositionChangedResync':
    'A posição de leitura salva mudou. Sincronize novamente para tentar outra vez.',
  'library.msg.markedAsRead': '{title} marcado como lido.',
  'library.msg.addedToWantToRead': '“{title}” adicionado a Quero ler.',
  'library.msg.removedFromWantToRead': '“{title}” removido de Quero ler.',
  'library.msg.removedAllOne': '{count} livro baixado removido. O Kavita não foi alterado.',
  'library.msg.removedAllOther': '{count} livros baixados removidos. O Kavita não foi alterado.',
  'library.msg.removedPartialOne':
    '{succeeded} download removido; {failed} não puderam ser removidos ({names}). Tente novamente.',
  'library.msg.removedPartialOther':
    '{succeeded} downloads removidos; {failed} não puderam ser removidos ({names}). Tente novamente.',
  'library.msg.removeAllCleanupFailed':
    'Não foi possível limpar todos os arquivos locais de livros: {detail}. Tente novamente.',
  'library.msg.coverCacheCleared': 'Cache de capas limpo.',
  'library.msg.apiKeyUpdated': 'Chave de API atualizada.',
  'library.msg.serverAddressUpdated': 'Endereço do servidor atualizado.',
  'library.msg.previousAuthKeyRemoved':
    'A chave de autenticação anterior foi removida deste dispositivo.',
  'library.msg.serverRemoved':
    'Servidor removido. Adicione-o novamente para navegar na biblioteca.',

  // Book actions modal
  'bookActions.eyebrow': 'Ações do livro',
  'bookActions.closeAriaLabel': 'Fechar ações do livro',
  'bookActions.removedWarning':
    'Removido do servidor. Remover este download apaga sua cópia local e não será possível baixá-lo novamente do Kavita.',
  'bookActions.removedNotesWarning':
    'Removido do servidor. Marcadores, notas e histórico de leitura locais permanecem salvos neste dispositivo e não será possível baixá-lo novamente do Kavita.',
  'bookActions.outdatedWarning':
    'O Kavita tem um EPUB atualizado para este livro. Sua cópia offline atual continua legível até você atualizar.',
  'bookActions.conflictSummaryTitle': 'Conflito de leitura pausou a sincronização',
  'bookActions.openBook': 'Abrir livro',
  'bookActions.downloadAndOpen': 'Baixar e abrir',
  'bookActions.updateDownload': 'Atualizar download',
  'bookActions.downloadForOffline': 'Baixar para leitura offline',
  'bookActions.addToWantToRead': 'Adicionar a Quero ler',
  'bookActions.removeFromWantToRead': 'Remover de Quero ler',
  'bookActions.addSeriesToWantToRead': 'Adicionar série a Quero ler',
  'bookActions.removeSeriesFromWantToRead': 'Remover série de Quero ler',
  'bookActions.addingToWantToRead': 'Adicionando a Quero ler…',
  'bookActions.removingFromWantToRead': 'Removendo de Quero ler…',
  'bookActions.wantToReadOffline': 'Você está offline. Conecte-se para atualizar Quero ler.',
  'bookActions.wantToReadFailed': 'Não foi possível atualizar Quero ler. Tente novamente.',
  'bookActions.savedOnThisDevice':
    'O progresso de capítulos com vários EPUBs é salvo neste dispositivo.',
  'bookActions.syncFurthestRead': 'Sincronizar leitura mais avançada',
  'bookActions.filterBySeries': 'Filtrar por série: {series}',
  'bookActions.filterByAuthor': 'Filtrar por autor: {author}',
  'bookActions.genresLabel': 'Gêneros',
  'bookActions.tagsLabel': 'Tags',
  'bookActions.filterByGenre': 'Filtrar por gênero: {genre}',
  'bookActions.filterByTag': 'Filtrar por tag: {tag}',
  'bookActions.markAsRead': 'Marcar como lido',
  'bookActions.removeDownload': 'Remover download',
  'bookActions.showMoreSynopsis': 'Mostrar sinopse completa',
  'bookActions.showLessSynopsis': 'Mostrar menos sinopse',
  'bookActions.yourRating': 'Sua avaliação',
  'bookActions.ratingOutOfFive': '{rating} / 5',
  'bookActions.readingListLabel': 'Na lista de leitura: {title}',
  'bookActions.readingListPosition': '{position} de {total}',
  'bookActions.readingListCurrentBook': '(este livro, {position} de {total})',
  'bookActions.readingListOpenBook': '{title}, {position} de {total}',
  'bookActions.readingListOpenCompletedBook': '{title}, {position} de {total}, concluído',
  'bookActions.showReadingList': 'Mostrar esta lista na biblioteca',

  // Library destructive action confirmations
  'library.confirm.markDoneTitle': 'Marcar “{title}” como lido?',
  'library.confirm.markDoneReplaceProgressHideOn':
    'Isso substitui sua posição de leitura salva ({percent}% concluído) por 100% concluído e sincroniza 100% com o Kavita. Seu filtro atual de status de leitura oculta livros concluídos, então este livro ficará oculto na visualização atual da biblioteca.',
  'library.confirm.markDoneReplaceProgressHideOff':
    'Isso substitui sua posição de leitura salva ({percent}% concluído) por 100% concluído e sincroniza 100% com o Kavita. Este livro continuará visível na sua biblioteca.',
  'library.confirm.markDoneOverwriteProgressHideOn':
    'Isso substitui qualquer posição de leitura salva por 100% concluído e sincroniza 100% com o Kavita. Seu filtro atual de status de leitura oculta livros concluídos, então este livro ficará oculto na visualização atual da biblioteca.',
  'library.confirm.markDoneOverwriteProgressHideOff':
    'Isso substitui qualquer posição de leitura salva por 100% concluído e sincroniza 100% com o Kavita. Este livro continuará visível na sua biblioteca.',
  'library.confirm.markDoneLocalReplaceProgressHideOn':
    'Isso substitui sua posição de leitura salva ({percent}% concluído) por 100% concluído apenas neste dispositivo. O progresso de capítulos com vários EPUBs não é sincronizado com o Kavita. Seu filtro atual de status de leitura oculta livros concluídos, então este livro ficará oculto na visualização atual da biblioteca.',
  'library.confirm.markDoneLocalReplaceProgressHideOff':
    'Isso substitui sua posição de leitura salva ({percent}% concluído) por 100% concluído apenas neste dispositivo. O progresso de capítulos com vários EPUBs não é sincronizado com o Kavita. Este livro continuará visível na sua biblioteca.',
  'library.confirm.markDoneLocalOverwriteProgressHideOn':
    'Isso substitui qualquer posição de leitura salva por 100% concluído apenas neste dispositivo. O progresso de capítulos com vários EPUBs não é sincronizado com o Kavita. Seu filtro atual de status de leitura oculta livros concluídos, então este livro ficará oculto na visualização atual da biblioteca.',
  'library.confirm.markDoneLocalOverwriteProgressHideOff':
    'Isso substitui qualquer posição de leitura salva por 100% concluído apenas neste dispositivo. O progresso de capítulos com vários EPUBs não é sincronizado com o Kavita. Este livro continuará visível na sua biblioteca.',
  'library.confirm.removePermanentTitle': 'Remover “{title}” permanentemente?',
  'library.confirm.removePermanentBody':
    'O Kavita não disponibiliza mais este livro, então o Turnleaf não pode baixar este EPUB novamente. Remover a única cópia local remove este livro permanentemente da sua biblioteca.',
  'library.confirm.removePermanentAction': 'Remover permanentemente',
  'library.confirm.removeFailedRetry':
    'Não foi possível remover {title}: {detail}. Tente novamente.',
  'library.confirm.removeAllTitleOne': 'Remover {count} livro baixado?',
  'library.confirm.removeAllTitleOther': 'Remover {count} livros baixados?',
  'library.confirm.removeAllBodyOne':
    'Isso exclui {count} arquivo EPUB local deste dispositivo. Seu progresso de leitura permanece salvo e o Kavita não é alterado.',
  'library.confirm.removeAllBodyOther':
    'Isso exclui {count} arquivos EPUB locais deste dispositivo. Seu progresso de leitura permanece salvo e o Kavita não é alterado.',
  'library.confirm.removeAllMissingOneOfOne':
    'Isso exclui {count} arquivo EPUB local deste dispositivo. {missing} livro não está mais disponível no Kavita e será removido permanentemente da sua biblioteca.',
  'library.confirm.removeAllMissingOneOfOther':
    'Isso exclui {count} arquivos EPUB locais deste dispositivo. {missing} livro não está mais disponível no Kavita e será removido permanentemente da sua biblioteca.',
  'library.confirm.removeAllMissingOtherOfOther':
    'Isso exclui {count} arquivos EPUB locais deste dispositivo. {missing} livros não estão mais disponíveis no Kavita e serão removidos permanentemente da sua biblioteca.',
  'library.confirm.removeAllChanged':
    'Os livros baixados mudaram enquanto esta confirmação estava aberta. Revise o aviso atualizado e confirme novamente.',
  'library.confirm.removeAllAction': 'Remover downloads',

  // Sync conflict modal
  'conflict.title': 'Escolha onde continuar',
  'conflict.descriptionPrefix': 'Este dispositivo e o Kavita têm posições diferentes para ',
  'conflict.descriptionSuffix': '.',
  'conflict.thisDevice': 'Este dispositivo',
  'conflict.kavita': 'Kavita',
  'conflict.percentWithChapter': '{percent}% ({chapter})',
  'conflict.percentSectionOf': '{percent}% (Seção {section} de {total})',
  'conflict.percentSection': '{percent}% (Seção {section})',
  'conflict.percentOnly': '{percent}%',
  'conflict.section': 'Seção {section}',
  'conflict.continueLocal': 'Continuar deste dispositivo',
  'conflict.continueKavita': 'Continuar do Kavita',
  'conflict.keepLocal': 'Manter a posição deste dispositivo',
  'conflict.useKavita': 'Usar a posição do Kavita',
  'conflict.savingChoice': 'Salvando escolha…',
  'conflict.localChanged':
    'A posição local mudou. Feche e reabra este livro para escolher novamente.',
  'conflict.confirmFailed':
    'O Turnleaf não conseguiu confirmar essa escolha. Reabra o livro para verificar sua posição salva.',

  // Settings modal
  'settings.title': 'Configurações',
  'settings.closeAriaLabel': 'Fechar configurações',
  'settings.appearanceTitle': 'Aparência do aplicativo',
  'settings.appearanceDescription':
    'Escolha as cores e o tema mais confortáveis para ler. As alterações são aplicadas imediatamente.',
  'settings.themePalette': 'Paleta de temas',
  'settings.useThemeAriaLabel': 'Usar tema {theme}',
  'settings.themeLoadError': 'Não foi possível carregar o tema. Tente novamente.',
  'settings.languageTitle': 'Idioma',
  'settings.languageDescription':
    'Escolha o idioma da interface. Traduções ausentes voltam para o inglês.',
  'settings.languageSystemDefault': 'Padrão do sistema',
  'settings.syncSectionTitle': 'Sincronização',
  'settings.syncDescription':
    'O Turnleaf sempre salva sua última posição neste dispositivo. A sincronização automática da leitura mais avançada também permite que uma posição local mais recente substitua uma posição mais antiga no Kavita ao enviar o progresso.',
  'settings.autoSyncFurthest': 'Sincronizar automaticamente a leitura mais avançada',
  'settings.reopenLastBook': 'Reabrir o último livro ao iniciar',
  'settings.readingControlsTitle': 'Controles de leitura',
  'settings.readingControlsDescription':
    'Use os botões de volume do dispositivo para virar páginas durante a leitura.',
  'settings.showRatingBadges': 'Mostrar avaliações nas capas',
  'settings.connectionTitle': 'Conexão',
  'settings.connectionDescription':
    'Atualize o endereço do servidor ou substitua a chave usada para acessar esta biblioteca.',
  'settings.serverLabel': 'Servidor',
  'settings.addressLabel': 'Endereço',
  'settings.changeServerAddress': 'Alterar endereço do servidor',
  'settings.changeAddressHelp':
    'Use isso apenas quando o novo endereço apontar para o mesmo servidor e bibliotecas do Kavita. Deixe "Substituir chave de API" em branco para manter sua chave atual, ou cole uma URL OPDS do Kavita.',
  'settings.saveAddress': 'Salvar endereço',
  'settings.plainHttpWarning':
    'HTTP sem criptografia está ativado. Qualquer pessoa nesta rede pode observar seu tráfego de leitura e sua chave Kavita. HTTPS é fortemente recomendado.',
  'settings.replaceApiKey': 'Substituir chave de API',
  'settings.replaceApiKeyPlaceholder': 'Insira uma nova chave Kavita',
  'settings.testing': 'Testando…',
  'settings.newKeyHelp':
    'Use uma conta dedicada sem privilégios de administrador no Kavita para limitar o risco caso uma chave vaze. A nova chave é testada antes de ser salva.',
  'settings.error.enterNewKey': 'Insira uma nova chave de autenticação do Kavita.',
  'settings.error.updateApiKeyOffline':
    'Sem conexão de rede. Conecte-se ao Kavita para atualizar a chave de API.',
  'settings.error.noBookLibraries':
    'Esta conta não tem bibliotecas de livros ou light novels. Apenas livros EPUB são suportados.',
  'settings.error.credentialSaveFailed':
    'A nova chave funcionou, mas o Turnleaf não conseguiu salvá-la no armazenamento seguro.',
  'settings.error.updateAddressFailed':
    'O Turnleaf não conseguiu atualizar o endereço do servidor.',
  'settings.error.updateApiKeyFailed': 'O Turnleaf não conseguiu atualizar a chave de API.',
  'settings.warning.staleCredentialCleanup':
    'O endereço do servidor foi atualizado, mas a chave de autenticação anterior não pôde ser removida deste dispositivo. Tente a limpeza novamente para removê-la.',
  'settings.warning.staleCredentialPersistFailed':
    'O endereço do servidor foi atualizado, mas a chave de autenticação anterior não pôde ser removida nem registrada para limpeza posterior. Tente a limpeza novamente antes de fechar o Turnleaf.',
  'settings.warning.staleCredentialRetryFailed':
    'O Turnleaf ainda não conseguiu remover a chave de autenticação anterior deste dispositivo. Tente a limpeza novamente mais tarde.',
  'settings.warning.staleCredentialRetryPersistFailed':
    'O Turnleaf ainda não conseguiu remover a chave de autenticação anterior nem salvar o status local da limpeza. Tente a limpeza novamente antes de fechar o Turnleaf.',
  'settings.warning.staleCredentialStatusPersistFailed':
    'A chave de autenticação anterior foi removida, mas o status local da limpeza não pôde ser salvo. Tente a limpeza novamente para limpar este aviso.',
  'settings.deleteServer': 'Excluir servidor',
  'settings.storageTitle': 'Armazenamento e manutenção',
  'settings.storageDescription':
    'Downloads e progresso de leitura ficam neste dispositivo. Limpar capas é seguro; remover downloads apaga os arquivos EPUB locais sem alterar o Kavita.',
  'settings.clearCoverCache': 'Limpar cache de capas',
  'settings.removeAllDownloads': 'Remover todos os livros baixados',
  'settings.downloadedStorage': 'Espaço de downloads',
  'settings.coverCacheStorage': 'Cache de capas',
  'settings.totalStorage': 'Armazenamento local total',
  'settings.megabytes': '{value} MB',
  'settings.kilobytes': '{value} KB',
  'settings.updatesTitle': 'Atualizações do aplicativo',
  'settings.updatesDescription':
    'Versão instalada: {version}. Verifique o GitHub Releases para procurar um APK Android assinado mais recente.',
  'settings.checkForUpdates': 'Verificar atualizações',
  'settings.checkingForUpdates': 'Verificando atualizações…',
  'settings.noUpdatesFound':
    'Nenhuma versão mais recente foi encontrada para o Turnleaf {version}.',
  'settings.updatesOffline': 'Conecte-se à internet para verificar atualizações.',
  'settings.openGithubReleases': 'Abrir o GitHub Releases',
  'settings.updatesErrorRateLimited':
    'Limite de solicitações do GitHub atingido. Tente novamente mais tarde ou abra o GitHub Releases.',
  'settings.updatesErrorTimeout':
    'A verificação do GitHub Releases expirou. Verifique sua conexão ou abra o GitHub Releases.',
  'settings.updatesErrorHttpStatus':
    'O GitHub Releases retornou HTTP {status}. Tente novamente mais tarde ou abra o GitHub Releases.',
  'settings.updatesErrorHttp':
    'O GitHub Releases retornou uma resposta inesperada. Tente novamente mais tarde ou abra o GitHub Releases.',
  'settings.updatesErrorNetwork':
    'Não foi possível acessar o GitHub Releases. Verifique sua conexão com a internet ou abra o GitHub Releases.',
  'settings.deleteServerConfirmTitle': 'Excluir este servidor?',
  'settings.deleteServerConfirmBody':
    'Isso remove a conexão do servidor, livros baixados, capas em cache, marcadores, destaques, notas e progresso local deste dispositivo.',
  'settings.deleting': 'Excluindo…',
  'settings.deleteNow': 'Excluir agora',
  'settings.error.deleteServerPartial':
    'A chave de autenticação foi removida, mas a configuração local do servidor não pôde ser limpa. Tente Excluir servidor novamente.',
  'settings.error.deleteServerCredentialFailed':
    'Não foi possível remover a chave salva do Kavita do armazenamento seguro. A conexão foi mantida; tente Excluir servidor novamente.',
  'settings.error.deleteServerDetail':
    'Não foi possível remover o servidor com segurança: {detail} A conexão foi mantida; tente Excluir servidor novamente.',
  'settings.error.deleteServerGeneric':
    'Não foi possível remover o servidor com segurança. A conexão foi mantida; tente Excluir servidor novamente.',

  // Reader shell, toolbar & navigation
  'reader.openingBook': 'Abrindo livro…',
  'reader.sectionFallback': 'Seção {index}',
  'reader.documentTitlePage': 'página {page}',
  'reader.selectedTextAriaLabel': 'Texto selecionado',
  'reader.highlight': 'Destacar',
  'reader.addNote': 'Adicionar nota',
  'reader.copyText': 'Copiar texto',
  'reader.define': 'Definir',
  'reader.liveLocation': '{section}, página {page} de {total}, {progress} concluído.',
  'reader.keyboardHelp':
    'Use Seta esquerda, Seta para cima, Page Up ou Shift+Espaço para a página anterior. Use Seta direita, Seta para baixo, Page Down ou Espaço para a próxima página. Pressione Escape para fechar um painel ou limpar a seleção.',
  'reader.keyboardHelpRtl':
    'Use Seta direita, Seta para cima, Page Up ou Shift+Espaço para a página anterior. Use Seta esquerda, Seta para baixo, Page Down ou Espaço para a próxima página. Pressione Escape para fechar um painel ou limpar a seleção.',
  'reader.pageNavigationAriaLabel': 'Navegação de páginas',
  'reader.previousPage': 'Página anterior',
  'reader.nextPage': 'Próxima página',
  'reader.showControls': 'Mostrar controles de leitura',
  'reader.hideControls': 'Ocultar controles de leitura',
  'reader.excursionControlsAriaLabel': 'Controles de salto de leitura',
  'reader.excursionReturn': 'Voltar',
  'reader.excursionReturnCount': 'Voltar ({count})',
  'reader.excursionReturnAriaLabel': 'Voltar ao local de leitura anterior',
  'reader.excursionReturnCountAriaLabel': 'Voltar ({count}) ao local de leitura anterior',
  'reader.excursionReturnTo': 'Voltar a {progress}',
  'reader.excursionReturnToCount': 'Voltar a {progress} ({count})',
  'reader.excursionReturnToAriaLabel': 'Voltar ao local de leitura anterior em {progress}',
  'reader.excursionReturnToCountAriaLabel':
    'Voltar ({count}) ao local de leitura anterior em {progress}',
  'reader.excursionStay': 'Ficar',
  'reader.excursionStayAriaLabel': 'Ficar nesta página e salvar a posição de leitura',
  'reader.footnote.ariaLabel': 'Nota de rodapé {label}',
  'reader.footnote.ariaLabelDefault': 'Nota de rodapé',
  'reader.footnote.jumpToNote': 'Ir para a nota',
  'reader.footnote.close': 'Fechar',
  'reader.pageOfProgress': 'Página {page} de {total} · {progress}',
  'reader.timeLeft.chapter': 'Faltam {time} no capítulo',
  'reader.timeLeft.book': 'Faltam {time} no livro',
  'reader.timeLeft.minutes': '{minutes} min',
  'reader.timeLeft.hoursMinutes': '{hours} h {minutes} min',
  'reader.timeLeft.lessThanMinute': 'Menos de um minuto',
  'reader.timeLeft.calculating': 'A calcular o tempo restante…',
  'reader.timeLeft.cycleAriaLabel':
    '{current}. Toque para alternar entre página, tempo restante do capítulo e tempo restante do livro.',
  'reader.scrubBookProgressAriaLabel': 'Ajustar progresso de leitura do livro',
  'reader.bookProgressAriaLabel': 'Progresso de leitura do livro',
  'reader.toolbar.backAriaLabel': 'Voltar à biblioteca',
  'reader.toolbar.contents': 'Sumário',
  'reader.toolbar.textAriaLabel': 'Texto, aparência de leitura',
  'reader.toolbar.textTitle': 'Aparência de leitura',
  'reader.toolbar.text': 'Texto',
  'reader.toolbar.marksActiveAriaLabel': 'Marcadores, página marcada, marcadores e histórico',
  'reader.toolbar.marksAriaLabel': 'Marcadores e histórico',
  'reader.toolbar.marksTitle': 'Abrir marcadores e histórico',
  'reader.toolbar.marks': 'Marcas',
  'reader.toolbar.notesAriaLabel': 'Notas: destaques e anotações',
  'reader.toolbar.notesTitle': 'Abrir destaques e notas',
  'reader.toolbar.notes': 'Notas',
  'reader.toolbar.searchTitle': 'Pesquisar neste livro',
  'reader.toolbar.search': 'Pesquisar',
  'reader.toolbar.syncTitle': 'Sincronizar última posição de leitura',
  'reader.toolbar.syncLocalOnlyTitle':
    'O progresso de capítulos com vários EPUBs é salvo neste dispositivo',
  'reader.toolbar.sync': 'Sincronizar',
  'reader.showReadingDetails': 'Mostrar detalhes de leitura',
  'reader.hideReadingDetails': 'Ocultar detalhes de leitura',
  'reader.showReadingDetailsAriaLabel': 'Mostrar detalhes de leitura, {progress} concluído',
  'reader.hideReadingDetailsAriaLabel': 'Ocultar detalhes de leitura, {progress} concluído',

  // Reader appearance panel
  'reader.appearance.title': 'Aparência de leitura',
  'reader.appearance.closeAriaLabel': 'Fechar aparência de leitura',
  'reader.appearance.colorModeAriaLabel': 'Modo de cor de leitura',
  'reader.appearance.modeSepia': 'Sépia',
  'reader.appearance.screenDimming': 'Escurecimento da tela',
  'reader.appearance.percent': '{value}%',
  'reader.appearance.resetDimming': 'Redefinir',
  'reader.appearance.resetDimmingAriaLabel': 'Redefinir escurecimento da tela',
  'reader.appearance.screenDimmingHint':
    'Escurece a sobreposição da página em todos os dispositivos',
  'reader.appearance.font': 'Fonte',
  'reader.appearance.fontBook': 'Serifa de livro',
  'reader.appearance.fontSans': 'Sans moderna',
  'reader.appearance.fontAccessible': 'Acessível',
  'reader.appearance.fontDyslexic': 'OpenDyslexic',
  'reader.appearance.fontPublisher': 'Padrão da editora',
  'reader.appearance.textSize': 'Tamanho do texto',
  'reader.appearance.pixels': '{value} pixels',
  'reader.appearance.lineHeight': 'Altura da linha',
  'reader.appearance.pageMargins': 'Margens da página',
  'reader.appearance.bottomMargin': 'Margem inferior',
  'reader.appearance.paragraphSpacing': 'Espaçamento de parágrafos',
  'reader.appearance.letterSpacing': 'Espaçamento entre letras',
  'reader.appearance.wordSpacing': 'Espaçamento entre palavras',
  'reader.appearance.textIndent': 'Recuo de parágrafo',
  'reader.appearance.em': '{value} em',
  'reader.appearance.alignment': 'Alinhamento',
  'reader.appearance.alignmentNatural': 'Natural',
  'reader.appearance.alignmentJustified': 'Justificado',
  'reader.appearance.readingMode': 'Modo de leitura',
  'reader.appearance.readingModePaginated': 'Páginas',
  'reader.appearance.readingModeScrolled': 'Rolagem contínua',
  'reader.appearance.columns': 'Colunas',
  'reader.appearance.columnsAuto': 'Automático',
  'reader.appearance.columnsSingle': 'Uma coluna',
  'reader.appearance.columnsTwo': 'Duas colunas',
  'reader.appearance.tapZones': 'Zonas de toque',
  'reader.appearance.tapZonesRightHanded': 'Destro',
  'reader.appearance.tapZonesLeftHanded': 'Canhoto',
  'reader.appearance.tapZonesTopBottom': 'Topo e base',
  'reader.appearance.tapZonesLeftRight': 'Esquerda e direita',
  'reader.appearance.tapZonesDisabled': 'Apenas deslizar',
  'reader.tapZones.menu': 'Menu',
  'reader.tapZones.swipeHint': 'Deslize para virar páginas',
  'reader.tapZones.nextRight':
    'Pré-visualização das zonas de toque: esquerda para Anterior, centro superior para Menu, direita e centro inferior para Próxima',
  'reader.tapZones.nextLeft':
    'Pré-visualização das zonas de toque: esquerda e centro inferior para Próxima, centro superior para Menu, direita para Anterior',
  'reader.tapZones.topBottom':
    'Pré-visualização das zonas de toque: topo para Anterior, meio para Menu, base para Próxima',
  'reader.tapZones.leftRight':
    'Pré-visualização das zonas de toque: esquerda para Anterior, meio para Menu, direita para Próxima',
  'reader.tapZones.leftRightMirrored':
    'Pré-visualização das zonas de toque: esquerda para Próxima, meio para Menu, direita para Anterior',
  'reader.tapZones.disabled':
    'Pré-visualização das zonas de toque: toque em qualquer lugar para Menu, deslize para virar páginas',
  'reader.appearance.publisherStyles': 'Respeitar formatação da editora',
  'reader.appearance.hyphenation': 'Hifenização',
  'reader.appearance.progressBar': 'Barra de progresso',
  'reader.appearance.pageAnimation': 'Animar a mudança de página',
  'reader.appearance.readingShortcuts': 'Mostrar atalhos de leitura',
  'reader.appearance.showClock': 'Mostrar relógio nos detalhes de leitura',
  'reader.appearance.footerStyle': 'Estilo dos detalhes de leitura',
  'reader.appearance.footerStyleBar': 'Barra',
  'reader.appearance.footerStyleSubtle': 'Texto discreto',
  'reader.appearance.footerVisibility': 'Mostrar detalhes de leitura',
  'reader.appearance.footerVisibilityTapped': 'Ao tocar',
  'reader.appearance.footerVisibilityAlways': 'Sempre',
  'reader.appearance.searchClose': 'Ao fechar a pesquisa',
  'reader.appearance.searchCloseAsk': 'Mostrar Voltar / Ficar',
  'reader.appearance.searchCloseReturn': 'Voltar ao local anterior',
  'reader.appearance.searchCloseStay': 'Ficar no resultado',
  'reader.footer.chapterAriaLabel': '{chapter}. Toque para mostrar a hora.',
  'reader.footer.clockAriaLabel': 'Hora: {time}. Toque para mostrar o capítulo.',
  'reader.appearance.keepAwake': 'Manter a tela ligada durante a leitura',
  'reader.appearance.orientation': 'Orientação do ecrã durante a leitura',
  'reader.appearance.orientationAuto': 'Automática',
  'reader.appearance.orientationPortrait': 'Vertical',
  'reader.appearance.orientationLandscape': 'Horizontal',
  'reader.appearance.volumeButtons': 'Virar páginas com botões de volume',
  'reader.appearance.invertHardwareButtons': 'Inverter botões físicos de página',
  'dictionary.title': 'Dicionário',
  'dictionary.loading': 'A procurar…',
  'dictionary.consentBody':
    'A pesquisa online envia a palavra selecionada para {host}. Permita pesquisas online ou transfira um dicionário nas definições de texto para pesquisar offline.',
  'dictionary.allowOnline': 'Permitir pesquisas online',
  'dictionary.notFound': 'Nenhuma definição encontrada.',
  'dictionary.notFoundOffline':
    'Nenhuma definição no dicionário transferido. Ative as pesquisas online nas definições de texto para pesquisar também online.',
  'dictionary.errorOffline':
    'Ligue-se à internet para pesquisar ou transfira um dicionário nas definições de texto.',
  'dictionary.errorFailed': 'Não foi possível aceder ao dicionário. Tente mais tarde.',
  'dictionary.sourceOnline': 'Online: {attribution} ({license})',
  'dictionary.sourceOffline': 'Offline: {attribution} ({license})',
  'dictionary.settings.title': 'Dicionário',
  'dictionary.settings.onlineLookup': 'Pesquisar palavras online',
  'dictionary.settings.onlineNote':
    'Desativado até o permitir. Apenas a palavra pesquisada é enviada para {host}, um serviço de terceiros.',
  'dictionary.settings.attribution': 'Dados: {attribution}. Licença: {license}.',
  'dictionary.settings.offlineHeading': 'Dicionário offline',
  'dictionary.settings.notInstalled':
    'Nenhum dicionário transferido. As pesquisas usam o dicionário online.',
  'dictionary.settings.installed': '{name}, {count} entradas. Usado em vez das pesquisas online.',
  'dictionary.settings.manifestUrl': 'Endereço de transferência do dicionário (URL do manifesto)',
  'dictionary.settings.download': 'Transferir dicionário',
  'dictionary.settings.importFile': 'Importar ficheiro de dicionário',
  'dictionary.settings.remove': 'Remover dicionário',
  'dictionary.settings.downloading': 'A transferir… {size}',
  'dictionary.settings.importing': 'A importar… {count} entradas',
  'dictionary.settings.installedMessage': 'Dicionário pronto: {count} entradas.',
  'dictionary.settings.removedMessage': 'Dicionário removido.',
  'dictionary.settings.unavailable':
    'Os dicionários offline não estão disponíveis neste dispositivo.',
  'dictionary.settings.errorManifest':
    'Esse endereço não aponta para um manifesto de dicionário do Turnleaf.',
  'dictionary.settings.errorFile': 'Esse ficheiro não é um dicionário do Turnleaf.',
  'dictionary.settings.errorChecksum': 'A transferência está danificada. Tente novamente.',
  'dictionary.settings.errorTooLarge': 'Esse dicionário é demasiado grande.',
  'dictionary.settings.errorNetwork':
    'Não foi possível transferir o dicionário. Verifique o endereço e a ligação.',
  'dictionary.settings.errorUnsupported':
    'Este dispositivo não consegue descompactar dicionários. Importe um ficheiro .jsonl não comprimido.',

  // Reader contents (TOC) panel
  'reader.toc.title': 'Sumário',
  'reader.toc.closeAriaLabel': 'Fechar sumário',
  'reader.toc.empty': 'Este EPUB não inclui sumário.',

  // Reader jump panel
  'reader.jump.title': 'Ir para página ou porcentagem',
  'reader.jump.closeAriaLabel': 'Fechar ir para página ou porcentagem',
  'reader.jump.openWithLocationAriaLabel':
    'Ir para página ou porcentagem, página {page} de {total}, {percent}% concluído',
  'reader.jump.locationSummary': '{section} · Página {page} de {total} · {percent}%',
  'reader.jump.bookProgressLabel': 'Progresso do livro:',
  'reader.jump.bookProgressAriaLabel': 'Porcentagem de progresso do livro',
  'reader.jump.chapterPageLabel': 'Página do capítulo (1–{max})',
  'reader.jump.goToPage': 'Ir à página',
  'reader.jump.bookPercentLabel': 'Porcentagem do livro (0–100%)',
  'reader.jump.goToPercent': 'Ir a %',
  'reader.jump.error.positionUnavailable': 'Não foi possível abrir essa posição do livro.',
  'reader.jump.error.pageRange': 'Digite uma página entre 1 e {max}.',
  'reader.jump.error.pageUnavailable': 'Não foi possível abrir essa página.',
  'reader.jump.error.percentRange': 'Digite uma porcentagem entre 0 e 100.',

  // Reader search panel
  'reader.search.title': 'Pesquisar neste livro',
  'reader.search.closeAriaLabel': 'Fechar pesquisa no livro',
  'reader.search.placeholder': 'Encontrar palavra ou frase',
  'reader.search.searching': 'Pesquisando…',
  'reader.search.submit': 'Pesquisar',
  'reader.search.noMatches': 'Nenhum resultado encontrado.',
  'reader.search.matchesOne': '{count} resultado exibido.',
  'reader.search.matchesOther': '{count} resultados exibidos.',
  'reader.search.resultsAriaLabel': 'Resultados da pesquisa',
  'reader.search.stillOpening': 'O leitor ainda está abrindo.',
  'reader.search.failed': 'Não foi possível concluir a pesquisa.',
  'reader.search.resultUnavailable':
    'Este resultado de pesquisa não está mais disponível no EPUB atual.',
  'reader.search.continueResults': 'Continuar resultados',
  'reader.search.scanningProgress': 'Pesquisando capítulo {current} de {total}…',
  'reader.search.scanningProgressWithMatches':
    'Pesquisando capítulo {current} de {total} ({count} encontrados)…',
  'reader.search.limitWarning':
    'São exibidos até {max} resultados por vez. Continue para carregar mais ou refine sua pesquisa.',
  'reader.search.matchBarAriaLabel': 'Navegação de resultados da pesquisa',
  'reader.search.previousMatch': 'Anterior',
  'reader.search.previousMatchAriaLabel': 'Resultado de pesquisa anterior',
  'reader.search.nextMatch': 'Próximo',
  'reader.search.nextMatchAriaLabel': 'Próximo resultado de pesquisa',
  'reader.search.closeMatchBar': 'Fechar',
  'reader.search.backToResults': 'Resultados',
  'reader.search.backToResultsAriaLabel': 'Voltar aos resultados da pesquisa',
  'reader.search.noMoreResults': 'Não há mais resultados nesta direção.',
  'reader.search.closeMatchBarAriaLabel': 'Fechar barra de resultados da pesquisa',
  'reader.search.matchPositionInSection': '{section} · {index} de {total}',
  'reader.search.returnLocationUnavailable':
    'A página anterior a esta pesquisa não está mais disponível no EPUB atual.',

  // Reader bookmarks & history panel
  'reader.bookmarks.title': 'Marcadores e histórico',
  'reader.bookmarks.closeAriaLabel': 'Fechar marcadores e histórico',
  'reader.bookmarks.description':
    'Salvos neste dispositivo com locais do EPUB. Não são enviados ao Kavita.',
  'reader.bookmarks.addCurrent': 'Marcar esta página',
  'reader.bookmarks.removeCurrent': 'Remover marcador desta página',
  'reader.bookmarks.listTitle': 'Marcadores',
  'reader.bookmarks.empty': 'Nenhum marcador ainda.',
  'reader.bookmarks.nameAriaLabel': 'Nome do marcador',
  'reader.bookmarks.renameAriaLabel': 'Renomear {label}',
  'reader.bookmarks.deleteAriaLabel': 'Excluir {label}',
  'reader.bookmarks.deleteConfirmTitle': 'Excluir marcador?',
  'reader.bookmarks.deleteConfirmBody':
    'Excluir o marcador “{label}” deste dispositivo? Esta ação não pode ser desfeita.',
  'reader.bookmarks.deleteConfirmAction': 'Excluir marcador',
  'reader.externalLink.title': 'Abrir link no navegador?',
  'reader.externalLink.body': 'Este link sai do livro e abre {host} no seu navegador.',
  'reader.externalLink.confirm': 'Abrir link',
  'reader.bookmarks.deleted': 'Marcador “{label}” excluído.',
  'reader.bookmarks.limitReached':
    'Você pode salvar até {max} marcadores por livro. Exclua um para adicionar outro.',
  'reader.bookmarks.recentTitle': 'Locais recentes',
  'reader.bookmarks.recentEmpty': 'As viradas de página recentes aparecerão aqui.',
  'reader.bookmarks.currentPage': 'página atual',
  'reader.bookmarks.markdownHeading': 'Marcadores de {title}',
  'reader.bookmarks.searchLabel': 'Pesquisar marcadores',
  'reader.bookmarks.searchPlaceholder': 'Pesquisar marcadores, trechos ou capítulos',
  'reader.bookmarks.noMatches': 'Nenhum marcador corresponde aos seus filtros.',

  // Reader highlights & notes panel
  'reader.annotations.title': 'Destaques e notas',
  'reader.annotations.closeAriaLabel': 'Fechar destaques e notas',
  'reader.annotations.description':
    'Salvos neste dispositivo. Escolha um trecho desta página ou selecione texto no livro para adicionar um destaque e uma nota opcional.',
  'reader.annotations.noteOptional': 'Nota (opcional)',
  'reader.annotations.note': 'Nota',
  'reader.annotations.saveHighlight': 'Salvar destaque',
  'reader.annotations.passageOnPage': 'Trecho nesta página',
  'reader.annotations.passageOption': 'Trecho {index}: {preview}',
  'reader.annotations.savedTitle': 'Destaques salvos',
  'reader.annotations.searchLabel': 'Pesquisar destaques e notas',
  'reader.annotations.searchPlaceholder': 'Pesquisar trechos, notas ou capítulos',
  'reader.annotations.sortLabel': 'Ordenação',
  'reader.annotations.sortReadingOrder': 'Ordem de leitura',
  'reader.annotations.sortNewest': 'Mais recentes primeiro',
  'reader.annotations.chapterFilterLabel': 'Capítulo',
  'reader.annotations.allChapters': 'Todos os capítulos',
  'reader.annotations.noteFilterLabel': 'Filtro',
  'reader.annotations.filterAll': 'Todos os destaques',
  'reader.annotations.filterWithNotes': 'Com notas',
  'reader.annotations.filterWithoutNotes': 'Apenas destaques',
  'reader.annotations.filteredCount': '{visible} de {total} exibidos',
  'reader.annotations.noMatches': 'Nenhum destaque corresponde aos seus filtros.',
  'reader.annotations.clearFilters': 'Limpar filtros',
  'reader.annotations.exportMarkdown': 'Exportar Markdown',
  'reader.annotations.exportFilteredMarkdown': 'Exportar Markdown filtrado ({count})',
  'reader.annotations.copyMarkdown': 'Copiar Markdown',
  'reader.annotations.copyFilteredMarkdown': 'Copiar Markdown filtrado ({count})',
  'reader.annotations.includeBookmarks': 'Incluir marcadores ({count})',
  'reader.annotations.exportedMarkdown': 'Markdown exportado',
  'reader.annotations.empty': 'Nenhum destaque ainda.',
  'reader.annotations.editNote': 'Editar nota',
  'reader.annotations.editNoteAriaLabel': 'Editar nota para {excerpt}',
  'reader.annotations.deleteHighlightAriaLabel': 'Excluir destaque {excerpt}',
  'reader.annotations.deleteHighlightTitle': 'Excluir destaque?',
  'reader.annotations.deleteHighlightAndNoteTitle': 'Excluir destaque e nota?',
  'reader.annotations.deleteHighlightBody':
    'Isso exclui permanentemente o destaque salvo deste dispositivo.',
  'reader.annotations.deleteHighlightAndNoteBody':
    'Isso exclui permanentemente o destaque e a nota salvos deste dispositivo.',
  'reader.annotations.deleteHighlightConfirm': 'Excluir destaque',
  'reader.annotations.previewExcerpt': '“{excerpt}”',
  'reader.annotations.previewNote': 'Nota: {note}',
  'reader.annotations.highlightDeleted': 'Destaque excluído.',
  'reader.annotations.highlightAndNoteDeleted': 'Destaque e nota excluídos.',
  'reader.annotations.highlightSaved': 'Destaque salvo.',
  'reader.annotations.highlightSavedTruncated': 'Destaque salvo (encurtado para {max} caracteres).',
  'reader.annotations.highlightAndNoteSaved': 'Destaque e nota salvos.',
  'reader.annotations.highlightAndNoteSavedTruncated':
    'Destaque e nota salvos (encurtados para {max} caracteres).',
  'reader.annotations.limitReached':
    'Você pode salvar até {max} destaques por livro. Exclua um para adicionar outro.',
  'reader.annotations.selectionCopied': 'Texto selecionado copiado.',
  'reader.annotations.selectionCopyFailed': 'O Turnleaf não conseguiu copiar a seleção.',
  'reader.annotations.markdownCopied': 'Markdown copiado.',
  'reader.annotations.savedMarkdown': 'Markdown salvo como {filename}.',
  'reader.annotations.savedToDocuments': 'Salvo em Documentos como {filename}.',
  'reader.annotations.copyFallback': 'Copie o Markdown do campo abaixo.',
  'reader.annotations.markdownHeading': 'Notas de {title}',
  'reader.annotations.markdownAuthor': 'Autor: {author}',
  'reader.annotations.markdownSeries': 'Série: {series}',

  // Reader sync & errors
  'reader.sync.confirmTitle': 'Ir para a última posição do Kavita?',
  'reader.sync.confirmDescription':
    'O Kavita tem uma posição de leitura diferente salva. Mover este leitor para lá?',
  'reader.sync.stayHere': 'Ficar aqui',
  'reader.sync.goToLatest': 'Ir para a última posição',
  'reader.sync.synced': 'Progresso de leitura sincronizado.',
  'reader.sync.failed': 'Não foi possível sincronizar o progresso de leitura.',
  'reader.sync.latestOpenFailed': 'Não foi possível abrir a última posição de leitura do Kavita.',
  'reader.error.unableToOpen': 'Não foi possível abrir o livro',
  'reader.error.readerProblem': 'Problema no leitor',
  'reader.error.epubOpenFailed':
    'Este EPUB não pôde ser aberto. O download pode estar incompleto ou corrompido.',
  'reader.error.epubOpenTimedOut': 'Tempo esgotado ao abrir este EPUB.',
  'reader.error.epubStartupDisplayFailed':
    'Este EPUB não conseguiu concluir a exibição da página inicial.',
  'reader.error.epubXmlParseFailed':
    'Este capítulo não pôde ser exibido porque sua marcação XHTML é inválida.',
  'reader.error.epubSecurityVerificationFailed':
    'Este capítulo não pôde ser exibido porque falhou na verificação de segurança.',
  'reader.error.epubRetryFailed': 'O EPUB não pôde ser aberto após tentar o download novamente.',
  'reader.error.retryingDownload': 'Tentando download novamente…',
  'reader.error.retryDownload': 'Tentar download novamente',
  'reader.error.savedLocationUnavailable':
    'Este local salvo não está mais disponível no EPUB atual.',
  'reader.error.previousLocationUnavailable':
    'O local de leitura anterior não está mais disponível no EPUB atual.',
  'reader.error.pageDisplayFailed': 'Esta página não pôde ser exibida. Tente reabrir o livro.',

  // Reader illustration viewer
  'reader.imageViewer.title': 'Visualizador de ilustrações',
  'reader.imageViewer.closeAriaLabel': 'Fechar visualizador de ilustrações',
  'reader.imageViewer.zoomOut': 'Diminuir zoom',
  'reader.imageViewer.zoomIn': 'Aumentar zoom',
  'reader.imageViewer.fit': 'Ajustar',
  'reader.imageViewer.fitAriaLabel': 'Ajustar ilustração à tela',
  'reader.imageViewer.actualSize': '100%',
  'reader.imageViewer.actualSizeAriaLabel': 'Mostrar ilustração em 100% do tamanho real',
  'reader.imageViewer.paper': 'Papel',
  'reader.imageViewer.paperAriaLabel': 'Papel claro de fundo para ilustrações transparentes',
  'reader.imageViewer.zoomLevel': '{percent}%',
  'reader.imageViewer.panLeft': 'Mover para a esquerda',
  'reader.imageViewer.panUp': 'Mover para cima',
  'reader.imageViewer.panDown': 'Mover para baixo',
  'reader.imageViewer.panRight': 'Mover para a direita',
  'reader.imageViewer.canvasAriaLabel': 'Área interativa da ilustração',
  'reader.imageViewer.captionAriaLabel': 'Legenda da ilustração',
  'reader.imageViewer.keyboardHelp':
    'Use mais e menos quando a área da ilustração estiver em foco ou os botões para aplicar zoom, as setas, os botões de movimento ou arraste para mover quando ampliado e Escape para fechar.',
  'reader.imageViewer.illustrationAlt': 'Ilustração do livro',

  // Book accessibility labels
  'bookLabels.byAuthor': 'por {author}',
  'bookLabels.removedFromServer': 'removido do servidor',
  'bookLabels.updateAvailable': 'atualização disponível',
  'bookLabels.cancelDownloadFor': 'Cancelar download de {title}',
  'bookLabels.downloadProgressFor': 'Progresso de download de {title}',
  'bookLabels.downloadInProgress': 'Download em andamento',
  'bookLabels.percentDownloaded': '{percent}% baixado',
  'bookLabels.openBook': 'Abrir {title}',
  'bookLabels.downloadedForOffline': 'baixado para leitura offline',
  'bookLabels.percentComplete': '{percent}% concluído',
  'bookLabels.bookActionsFor': 'Ações do livro {title}',

  // Server continuity confirmation dialogs
  'continuity.differentAccount.title': 'Redefinir a biblioteca local para esta conta?',
  'continuity.differentAccount.body':
    'Estas credenciais pertencem a outra conta do Kavita. A redefinição apagará seus livros salvos, downloads, marcadores, destaques, notas e progresso de leitura não sincronizado deste dispositivo.',
  'continuity.incompatibleLibraries.title': 'Redefinir a biblioteca local para este servidor?',
  'continuity.incompatibleLibraries.body':
    'As bibliotecas de livros deste servidor não correspondem à sua biblioteca salva. A redefinição apagará seus livros salvos, downloads, marcadores, destaques, notas e progresso de leitura não sincronizado deste dispositivo.',
  'continuity.unverified.title': 'Manter sua biblioteca salva ou redefinir os dados locais?',
  'continuity.unverified.body':
    'O Turnleaf não conseguiu verificar automaticamente se esta conexão usa a mesma conta do Kavita. Mantenha sua biblioteca salva se for a mesma conta ou redefina os dados locais se estiver trocando de conta.',
  'continuity.crossOriginVerified.body':
    'Conta do Kavita {username} verificada ao alterar a origem do servidor de {previousOrigin} para {nextOrigin}. Mantenha sua biblioteca salva se ambos os endereços apontarem para o mesmo servidor Kavita ou redefina os dados locais se este for um servidor separado.',
  'continuity.confirmReset.title': 'Confirmar a redefinição dos dados locais?',
  'continuity.confirmReset.body':
    'A redefinição exclui permanentemente livros locais, downloads, marcadores, destaques, notas e progresso não sincronizado deste dispositivo antes de carregar a nova biblioteca. Esta ação não pode ser desfeita.',
  'continuity.gateDismissed.banner':
    'Os livros online, o carregamento de capas e a sincronização de progresso permanecem pausados até você revisar esta conexão com o servidor. Os livros baixados continuam disponíveis.',
  'continuity.gateDismissed.reviewAction': 'Revisar conexão',
  'continuity.keepAction': 'Manter biblioteca salva',
  'continuity.keepingAction': 'Mantendo biblioteca…',
  'continuity.resetAction': 'Redefinir dados locais',
  'continuity.resettingAction': 'Redefinindo…',
  'continuity.detail.server': 'Servidor',
  'continuity.detail.account': 'Conta do Kavita',
  'continuity.detail.accountUnverified': 'Não verificada',
  'continuity.detail.libraries': 'Bibliotecas',
  'continuity.detail.localData': 'Neste dispositivo',
  'continuity.detail.booksOne': '{count} livro salvo',
  'continuity.detail.booksOther': '{count} livros salvos',
  'continuity.detail.downloadsOne': '{count} arquivo baixado',
  'continuity.detail.downloadsOther': '{count} arquivos baixados',
  'continuity.detail.pendingSyncOne': '{count} sincronização pendente',
  'continuity.detail.pendingSyncOther': '{count} sincronizações pendentes',
  'notesBackup.scopeHeading': 'Incluir no backup e restauração',
  'notesBackup.scopeNotesLabel': 'Notas de leitura e progresso',
  'notesBackup.scopeNotesHint': 'Marcadores, destaques, anotações e posições',
  'notesBackup.scopePreferencesLabel': 'Preferências do leitor e do app',
  'notesBackup.scopePreferencesHint':
    'Tipografia e ajustes de hardware, tema, idioma, visualização da biblioteca',
  'notesBackup.restoredPreferencesOnly':
    'Configurações do leitor e preferências do app restauradas.',
  'notesBackup.restoredBooksAndPreferencesOne':
    'Restaurado {count} livro, configurações do leitor e preferências do app.',
  'notesBackup.restoredBooksAndPreferencesOther':
    'Restaurados {count} livros, configurações do leitor e preferências do app.',
  'notesBackup.restoredBooksAndPreferencesWithSkippedOne':
    'Restaurado {count} livro, configurações do leitor e preferências do app ({skipped} não sincronizados ignorados).',
  'notesBackup.restoredBooksAndPreferencesWithSkippedOther':
    'Restaurados {count} livros, configurações do leitor e preferências do app ({skipped} não sincronizados ignorados).',
  'notesBackup.summaryPreferencesIncluded':
    'Configurações do leitor e preferências do app restauradas.',
  'notesBackup.summaryPreferencesOnlyHeading': 'Preferências do leitor e do app restauradas',
};
