import type { PartialMessages } from './en';

export const ja: PartialMessages = {
  'settings.notesBackupTitle': '読書メモと進捗のバックアップ',
  'settings.notesBackupDescription':
    'ブックマーク、ハイライト、メモ、ローカルの読書位置を JSON バックアップに保存するか、メモを Markdown としてエクスポートします。',
  'notesBackup.exportJsonBackup': 'JSON バックアップをエクスポート',
  'notesBackup.exportMarkdown': 'Markdown をエクスポート',
  'notesBackup.exportBackupFirst': '先にバックアップをエクスポート',
  'notesBackup.exportingBackup': 'エクスポート中…',
  'notesBackup.markdownHeading': '読書メモ',
  'notesBackup.copyJsonBackup': 'JSON バックアップをコピー',
  'notesBackup.restoreJsonBackup': 'JSON バックアップを復元',
  'notesBackup.pasteJsonBackup': 'JSON バックアップを貼り付け',
  'notesBackup.hidePasteRestore': '貼り付けた JSON の復元を隠す',
  'notesBackup.pasteJsonLabel': 'Turnleaf の読書メモ JSON を貼り付け',
  'notesBackup.pasteJsonHint':
    'この Kavita サーバーからエクスポートしたバージョン 2 または 3 の Turnleaf バックアップ JSON オブジェクト（serverFingerprint と books を含む）を貼り付けてください。',
  'notesBackup.restorePastedJson': '貼り付けた JSON を復元',
  'notesBackup.exportedReadingNotes': 'エクスポートした読書メモ',
  'notesBackup.selectAll': 'すべて選択',
  'notesBackup.copied': '読書メモの JSON をクリップボードにコピーしました。',
  'notesBackup.markdownCopied': '読書メモの Markdown をクリップボードにコピーしました。',
  'notesBackup.downloaded': '読書メモの JSON バックアップをダウンロードしました。',
  'notesBackup.downloadedMarkdown': '読書メモの Markdown をダウンロードしました。',
  'notesBackup.savedJson': '読書メモの JSON バックアップを {filename} として保存しました。',
  'notesBackup.savedMarkdown': '読書メモの Markdown を {filename} として保存しました。',
  'notesBackup.copyFallback':
    'クリップボードを利用できません。下の欄のテキストを選択してコピーしてください。',
  'notesBackup.emptyLibrary': 'エクスポートできる保存済みのブックマークやハイライトはありません。',
  'notesBackup.emptyBackup': 'バックアップファイルにブックマークやハイライトがありませんでした。',
  'notesBackup.restoredOne': '{count} 冊のブックマークとメモを復元しました。',
  'notesBackup.restoredOther': '{count} 冊のブックマークとメモを復元しました。',
  'notesBackup.restoredWithSkippedOne':
    '{count} 冊のブックマークとメモを復元しました（未同期の {skipped} 冊をスキップ）。',
  'notesBackup.restoredWithSkippedOther':
    '{count} 冊のブックマークとメモを復元しました（未同期の {skipped} 冊をスキップ）。',
  'notesBackup.summaryHeadingBooksOnlyOne': '{count} 冊を復元しました',
  'notesBackup.summaryHeadingBooksOnlyOther': '{count} 冊を復元しました',
  'notesBackup.summaryHeadingWithPositionsOneBookOnePos':
    '{books} 冊と {positions} 件の読書位置を復元しました',
  'notesBackup.summaryHeadingWithPositionsOneBookOtherPos':
    '{books} 冊と {positions} 件の読書位置を復元しました',
  'notesBackup.summaryHeadingWithPositionsOtherBookOnePos':
    '{books} 冊と {positions} 件の読書位置を復元しました',
  'notesBackup.summaryHeadingWithPositionsOtherBookOtherPos':
    '{books} 冊と {positions} 件の読書位置を復元しました',
  'notesBackup.summarySkippedOne': '{count} 件をスキップ',
  'notesBackup.summarySkippedOther': '{count} 件をスキップ',
  'notesBackup.summaryNoteCountOne': '{count} 件のメモ',
  'notesBackup.summaryNoteCountOther': '{count} 件のメモ',
  'notesBackup.summaryMoreBooks': 'ほか {count} 件',
  'notesBackup.confirmMismatchTitle': '別のサーバーまたはアカウントのバックアップを復元しますか？',
  'notesBackup.confirmMismatchBody':
    'このバックアップは別の Kavita アカウントまたはサーバーアドレスからエクスポートされました。現在のライブラリで一致する本は引き続き復元できます。',
  'notesBackup.confirmMismatchAction': '一致する本を復元',
  'notesBackup.readFailed': '保存済みのブックマークとメモを読み込めませんでした。',
  'notesBackup.restoreFailed': '読書メモのバックアップを復元できませんでした。',
  'notesBackup.fileReadFailed': '選択したバックアップファイルを読み込めませんでした。',
  'notesBackup.exportFailed':
    'エクスポートしたファイルを保存できませんでした。もう一度エクスポートしてください。',
  'notesBackup.error.tooLarge':
    'バックアップファイルが大きすぎるため、安全にインポートできません。',
  'notesBackup.error.invalidJson': 'バックアップファイルは有効な JSON ではありません。',
  'notesBackup.error.notObject':
    'Turnleaf の読書メモバックアップオブジェクトがファイルにありません。',
  'notesBackup.error.unsupportedFormat':
    '未対応の形式です。Turnleaf の読書メモ JSON バックアップを選択してください。',
  'notesBackup.error.missingBooks': 'バックアップファイルに本の一覧がありません。',
  'notesBackup.error.tooManyBooks': 'バックアップファイルに本が多すぎます。',
  'notesBackup.error.invalidBookEntry': 'バックアップファイルに無効な本の項目があります。',
  'notesBackup.error.invalidBookId': 'バックアップファイルに無効な本の識別子があります。',
  'notesBackup.error.bookmarksNotArray':
    '「{bookId}」のブックマークは JSON 配列である必要があります。',
  'notesBackup.error.annotationsNotArray': '「{bookId}」の注釈は JSON 配列である必要があります。',
  'notesBackup.error.tooManyBookmarks': '「{bookId}」のブックマークがバックアップに多すぎます。',
  'notesBackup.error.tooManyAnnotations': '「{bookId}」の注釈がバックアップに多すぎます。',
  'notesBackup.error.invalidServerFingerprint':
    'バックアップファイルに有効なサーバー識別情報がありません。',
  'notesBackup.error.serverIdentityUnavailable':
    '保存済みサーバーの識別情報を確認できませんでした。再接続してもう一度お試しください。',
  'notesBackup.error.serverMismatch':
    'このバックアップは別の Kavita サーバーまたはアカウントのものです。メモは変更されませんでした。',
  'notesBackup.error.noMatchingBooks': 'このバックアップには、接続中のサーバーのメモがありません。',
  'notesBackup.error.noSyncedMatchingBooks':
    'バックアップ内の未同期の {skipped} 冊をスキップしました。ライブラリを同期してからもう一度お試しください。',

  // Common actions
  'common.cancel': 'キャンセル',
  'common.close': '閉じる',
  'common.save': '保存',
  'common.delete': '削除',
  'common.dismiss': '閉じる',
  'common.retry': '再試行',
  'common.back': '戻る',
  'common.system': 'システム',
  'common.light': 'ライト',
  'common.dark': 'ダーク',
  'common.eink': '電子ペーパー',
  'common.opensInNewTab': '（新しいタブで開きます）',
  'confirm.errorFailed': '操作を完了できませんでした。もう一度お試しください。',

  // App shell, startup & release banner
  'app.openingAriaLabel': 'Turnleaf を開いています',
  'app.setupToolbarAriaLabel': 'セットアップの外観と言語',
  'app.openingLibrary': 'ライブラリを開いています…',
  'app.startupErrorTitle': 'Turnleaf を開けません',
  'app.updateAvailable': 'アップデートがあります',
  'app.updateFoundAtStartup': '起動時に新しい GitHub リリースが見つかりました。',
  'app.updateFoundManual': '新しい GitHub リリースが利用可能です。',
  'app.downloadApk': 'APK をダウンロード',
  'app.releaseNotes': 'リリースノート',
  'app.releasePublishedOn': '{date} 公開',
  'app.releaseApkSize': 'APK サイズ {size} MB',
  'app.enterAuthKey': '認証キーを入力',
  'app.resetLocalData': 'ローカルデータをリセット',
  'app.resetLocalDataConfirmTitle': 'ローカルデータをリセットしますか？',
  'app.resetting': 'リセット中…',
  'app.resetLocalDataConfirm':
    'ローカルデータをリセットしますか？保存された読書進捗、ブックマーク、ハイライト、メモ、設定、サーバー構成が消去されます。有効なダウンロード済み EPUB ファイルは端末に残り、ライブラリ同期後に再接続されます。',
  'app.error.credentialReadFailed':
    '保存された Kavita キーを読み取れませんでした。再試行するか、キーを再入力してください。',
  'app.error.databaseOpenFailed':
    'ローカルデータを開けませんでした。まず再試行してください。リセットは最終手段であり、保存された読書進捗と設定が消去されます。',
  'app.error.databaseResetFailed':
    'ローカルデータをリセットできませんでした。ダウンロード済みの EPUB ファイルは残っています。再試行するか、アプリを再インストールしてください。',
  'app.error.viewLoadFailed':
    'Turnleaf はこの画面を読み込めませんでした。再試行するか、アプリを再読み込みしてください。',

  // Onboarding & reconnect
  'onboarding.defaultLibraryName': '書籍',
  'onboarding.titleReconnect': 'Kavita に再接続',
  'onboarding.titleWelcomeLine1': 'あなたの本を、',
  'onboarding.titleWelcomeLine2': 'いつでも手元に。',
  'onboarding.subtitleReconnectNewAddress':
    '保存されたライブラリを再度開くには、下のサーバーアドレス用の新しい認証キーを入力してください。',
  'onboarding.subtitleReconnectSaved':
    '保存されたライブラリを再度開くには、{baseUrl} 用の新しい認証キーを入力してください。',
  'onboarding.subtitleWelcome':
    'Kavita に直接接続。EPUB 書籍をダウンロードして、端末間で読書位置を同期できます。',
  'onboarding.serverAddressLabel': 'Kavita サーバーアドレス',
  'onboarding.newServerAddressLabel': '新しい Kavita サーバーアドレス',
  'onboarding.allowHttp':
    '平文の HTTP を許可する。同じネットワーク上の第三者が読書通信や認証キーを閲覧できる可能性があります。',
  'onboarding.useSavedAddress': '保存済みアドレスを使用',
  'onboarding.changeServerAddress': 'サーバーアドレスを変更',
  'onboarding.changeAddressNote':
    '新しいアドレスが同じ Kavita サーバーおよびライブラリを指している場合のみ使用してください。',
  'onboarding.authKeyLabel': '認証キー',
  'onboarding.showKey': 'キーを表示',
  'onboarding.hideKey': 'キーを隠す',
  'onboarding.authKeyHelp':
    'キー漏洩時のサーバーリスクを抑えるため、Kavita で専用の非管理者アカウント用に作成してください。書籍やライトノベルのライブラリはライブラリ画面内で切り替えられます。',
  'onboarding.libraryNameLabel': 'ライブラリ名',
  'onboarding.optional': '任意',
  'onboarding.testingConnection': '接続テスト中…',
  'onboarding.connectButton': 'Kavita に接続',
  'onboarding.reconnectButton': 'Kavita に再接続',
  'onboarding.gettingStartedTitle': 'はじめに',
  'onboarding.step1Lead': '1. 接続。',
  'onboarding.step1Body': 'Turnleaf は保存前にアドレスとキーを確認します。',
  'onboarding.step2Lead': '2. ダウンロード。',
  'onboarding.step2Body': '本のダウンロード操作で EPUB をオフライン保存できます。',
  'onboarding.step3Lead': '3. 続きから読む。',
  'onboarding.step3Body': '読書位置はローカルに保存され、Kavita に接続できるときに同期されます。',
  'onboarding.error.acceptHttp': '暗号化されていない HTTP 接続を許可することを確認してください。',
  'onboarding.error.missingAuthKey': 'Kavita の認証キーを入力してください。',
  'onboarding.error.noBookLibraries':
    'このアカウントには書籍またはライトノベルのライブラリがありません。他のメディア形式は非対応です。',
  'onboarding.error.apiNotFound404':
    'このアドレスで Kavita API が見つかりませんでした (404)。サーバーアドレスやリバースプロキシのサブパスを確認するか、Kavita の OPDS URL を貼り付けてください。',
  'onboarding.error.reconnectSaveFailed':
    '新しいアドレスの接続テストは成功しましたが、ローカル設定を保存できませんでした。既存の接続とキーは保持されています。再接続を再試行してください。',
  'onboarding.error.reconnectCleanupFailed':
    '新しいアドレスの接続テストは成功しましたが、ローカル設定の保存および新しいキーの削除に失敗しました。既存の接続は保持されています。再接続を再試行してください。',
  'onboarding.error.setupSaveFailed':
    '接続は成功しましたが、ローカル設定を保存できませんでした。認証キーは保持されていません。再試行してください。',
  'onboarding.error.setupCleanupFailed':
    '接続は成功しましたが、ローカル設定の保存および認証キーの削除に失敗しました。設定を再試行するか、設定からサーバーを削除してください。',
  'onboarding.error.setupFailed': 'Turnleaf のセットアップを完了できませんでした。',
  'onboarding.error.emptyServerUrl': 'Kavita サーバーアドレスを入力してください。',
  'onboarding.error.invalidServerUrl':
    '有効な HTTP または HTTPS の Kavita サーバー URL を入力してください。',
  'onboarding.error.serverUrlCredentialsOrQuery':
    'サーバーアドレスから認証情報とクエリパラメータを削除してください。',
  'onboarding.error.credentialSaveFailed':
    'Kavita の認証キーを安全なストレージに保存できませんでした。',
  'kavita.error.authRejected': 'Kavita がこの認証キーを拒否しました。',
  'kavita.error.network':
    'Kavita サーバーに接続できませんでした。アドレスとネットワーク接続を確認してください。',
  'kavita.error.serverStatus': 'Kavita が HTTP {status} を返しました。',
  'kavita.error.server': 'Kavita がサーバーエラーを返しました。',
  'kavita.error.invalidResponse': 'Kavita から予期しない応答が返されました。',
  'kavita.error.redirectHttpsToHttp':
    'Kavita が HTTPS から安全でない HTTP へリダイレクトしました。サーバーのプロキシ設定を確認してください。',
  'kavita.error.redirectHttpToHttps':
    'Kavita が HTTP から HTTPS へリダイレクトしました。保存済みアドレスを最終的な HTTPS アドレスに更新してください。',
  'kavita.error.redirectDifferentServer':
    'Kavita が別のサーバーへリダイレクトしました。保存済みアドレスを最終的なアドレスに更新してください。',
  'kavita.error.redirectOpaque':
    'Kavita がリダイレクトしましたが、ブラウザが転送先を安全に検証できませんでした。保存済みアドレスを Kavita の最終アドレスに更新してください。',
  'kavita.error.redirectUnsupportedStatus':
    'Kavita が Turnleaf で追跡できない種類のリダイレクトを返しました。保存済みアドレスを最終的な API アドレスに更新してください。',
  'kavita.error.redirectMissingLocation': 'Kavita が転送先アドレスなしでリダイレクトしました。',
  'kavita.error.redirectInvalidLocation': 'Kavita が無効なリダイレクト先アドレスを返しました。',
  'kavita.error.redirectPostMethodChanged':
    'Kavita がメソッドを変更するステータスで POST リクエストをリダイレクトしました。保存済みアドレスを最終的な API アドレスに更新してください。',
  'kavita.error.redirectTooMany':
    'Kavita のリダイレクト回数が上限を超えました。保存済みのサーバーアドレスを確認してください。',
  'kavita.error.redirectLoop':
    'Kavita がリダイレクトループしています。保存済みのサーバーアドレスを確認してください。',

  // Diagnostics panel
  'diagnostics.title': '診断情報',
  'diagnostics.compactTitle': '診断情報 ({count})',
  'diagnostics.compactNote': 'サーバーアドレス、認証キー、書名は含まれません。',
  'diagnostics.description':
    '最近の起動、接続、ダウンロードの詳細をコピーまたはダウンロードします。ログには API パス、HTTP ステータス、エラー種別が含まれ、消去するまでアプリのプライベート領域に保存されます。共有前に内容を確認してください。',
  'diagnostics.copy': '診断情報をコピー',
  'diagnostics.download': 'ログをダウンロード',
  'diagnostics.view': '診断情報を表示',
  'diagnostics.hide': '診断情報を隠す',
  'diagnostics.clear': '診断情報を消去',
  'diagnostics.manualCopyHint':
    'コピーやダウンロードが使えない場合は、下のテキストを全選択して手動でコピーしてください。',
  'diagnostics.logAriaLabel': 'Turnleaf 診断ログ',
  'diagnostics.selectAll': 'すべて選択',
  'diagnostics.copied': '診断情報をコピーしました。共有前に確認してください。',
  'diagnostics.copyUnavailable':
    'ここではコピーできません。下のログを開いて選択・コピーするか、ダウンロードしてください。',
  'diagnostics.savedToDocuments': '{filename} として保存しました。共有前に確認してください。',
  'diagnostics.downloadReviewHint':
    '共有前にログを確認してください。ダウンロードされない場合は下で選択してコピーしてください。',
  'diagnostics.downloadUnavailable':
    'ここではダウンロードできません。下のテキストを全選択して手動でコピーしてください。',
  'diagnostics.exportFailed': '診断ログを保存できませんでした。もう一度ダウンロードしてください。',
  'diagnostics.cleared': '診断情報を消去しました。',

  // Library header, search, filters & views
  'library.skipToSearch': 'ライブラリ検索へスキップ',
  'library.skipToBooks': 'ライブラリの書籍へスキップ',
  'library.openingReader': 'リーダーを開いています…',
  'library.readerLoadError':
    'リーダーを読み込めませんでした。アプリを再読み込みして再試行してください。',
  'library.backToLibrary': 'ライブラリに戻る',
  'library.refreshing': 'ライブラリを更新中',
  'library.booksCount': '{total} 冊中 {visible} 冊',
  'library.booksCountSentence': '{total} 冊中 {visible} 冊。',
  'library.openSettingsAriaLabel': '設定を開く',
  'library.settingsTitle': '設定',
  'library.refreshLibraryAriaLabel': 'ライブラリを更新',
  'library.refreshTitle': '更新',
  'library.continueReadingNextVolume': '続きを読む · 次の巻',
  'library.continueReadingNextPart': '続きを読む · 次のパート',
  'library.continueReadingNextInList': '続きを読む · リストの次',
  'library.downloadToResumeSuffix': '· ダウンロードして再開',
  'library.unavailableOfflineSuffix': '· オフラインでは利用不可',
  'library.continueReading': '続きを読む',
  'library.unknownAuthor': '著者不明',
  'library.complete': '完了',
  'library.completeRemovedFromServer': '完了、サーバーから削除済み',
  'library.searchLabel': 'ライブラリを検索',
  'library.searchPlaceholder': '書名または著者で検索',
  'library.clearSearch': '検索をクリア',
  'library.filtersAriaLabel': 'ライブラリフィルター',
  'library.downloadedShort': 'DL済み',
  'library.downloadedOnly': 'ダウンロード済みのみ',
  'library.readingStatus': '読書状況',
  'library.chipReadingStatus': '状況: {status}',
  'library.readingStatusNotCompleted': '未完了',
  'library.readingStatusAll': 'すべて',
  'library.readingStatusUnread': '未読',
  'library.readingStatusInProgress': '読書中',
  'library.readingStatusCompleted': '読了',
  'library.showFilters': 'ライブラリフィルターを表示',
  'library.hideFilters': 'ライブラリフィルターを隠す',
  'library.moreFiltersTooltip': '詳細フィルターと並び替え',
  'library.clearFiltersAriaLabel': 'ライブラリフィルターをクリア',
  'library.clearFiltersTooltip': 'フィルターをクリア',
  'library.moreFiltersTitle': '詳細フィルター',
  'library.filtersActive': 'フィルター適用中',
  'library.sortOrder': '並び順',
  'library.sortTitle': 'タイトル',
  'library.sortAuthor': '著者',
  'library.sortRecent': '最近読んだ順',
  'library.sortAdded': '最近追加された順',
  'library.sortSize': 'ファイルサイズ',
  'library.sortRating': '評価',
  'library.ratingBadge': '5 段階中 {rating} の評価',
  'library.sortSequence': '読書リスト順',
  'library.shelvesAriaLabel': 'ライブラリ棚',
  'library.shelfAll': 'すべての書籍',
  'library.shelfWantToRead': '読みたい',
  'library.shelfHighlights': 'ハイライト',
  'library.highlightsSearchPlaceholder': 'ハイライトとメモを検索',
  'library.highlightsFiltersAriaLabel': 'ハイライトフィルター',
  'library.highlightsBookFilterAriaLabel': '本でハイライトを絞り込む',
  'library.highlightsWithNotes': 'メモあり',
  'library.highlightsCount': '{total}件中{visible}件のハイライト',
  'library.loadingHighlights': 'ハイライトを読み込んでいます…',
  'library.highlightsLoadFailed': '保存されたハイライトを読み込めませんでした。',
  'library.retryLoadHighlights': '再試行',
  'library.noHighlightsYet': '保存されたハイライトはまだありません。',
  'library.noHighlightsMatch': '検索やフィルターに一致するハイライトがありません。',
  'library.clearHighlightFilters': 'ハイライトフィルターをクリア',
  'library.openInBook': '本で開く',
  'library.openHighlightInBookAriaLabel': '「{title}」でハイライトを開く',
  'library.highlightOfflineUnavailable': 'オフラインでは利用不可 · 未ダウンロードの本',
  'library.highlightRemovedUnavailable': 'Kavitaで利用不可 · 未ダウンロードの本',
  'library.shelfReadingListLabel': 'リスト: {title}',
  'library.shelfCollectionLabel': 'コレクション: {title}',
  'library.fallbackLibraryName': 'ライブラリ {id}',
  'library.moreShelvesAriaLabel': 'その他のライブラリ棚',
  'library.moreShelvesPlaceholder': 'その他の棚 ({count})',
  'library.author': '著者',
  'library.allAuthors': 'すべての著者',
  'library.series': 'シリーズ',
  'library.allSeries': 'すべてのシリーズ',
  'library.genre': 'ジャンル',
  'library.allGenres': 'すべてのジャンル',
  'library.tag': 'タグ',
  'library.allTags': 'すべてのタグ',
  'library.clearAuthorChipAriaLabel': '著者: {author}、フィルターをクリア',
  'library.clearSeriesChipAriaLabel': 'シリーズ: {series}、フィルターをクリア',
  'library.clearGenreChipAriaLabel': 'ジャンル: {genre}、フィルターをクリア',
  'library.clearTagChipAriaLabel': 'タグ: {tag}、フィルターをクリア',
  'library.clearFilterValue': '{label}フィルターをクリア',
  'library.filterSelectedAnnouncement': '{label}: {value}',
  'library.filterMatchesShown': '{shown} 件の候補があります。',
  'library.filterMatchesTruncated': '{total} 件中 {shown} 件の候補を表示中。入力して絞り込めます。',
  'library.filterNoMatches': '一致する候補がありません。',
  'library.activeFiltersAriaLabel': '適用中のフィルター',
  'library.activeFiltersCountNone': '適用中のフィルターはありません。',
  'library.activeFiltersCountOne': '{count} 件のフィルターを適用中。',
  'library.activeFiltersCountOther': '{count} 件のフィルターを適用中。',
  'library.chipShelf': '棚: {shelf}',
  'library.removeShelfFilter': '棚フィルターを解除: {shelf}',
  'library.chipSort': '並び順: {sort}',
  'library.removeSortFilter': '並び順を解除: {sort}',
  'library.chipAuthor': '著者: {author}',
  'library.chipSeries': 'シリーズ: {series}',
  'library.chipGenre': 'ジャンル: {genre}',
  'library.chipTag': 'タグ: {tag}',
  'library.viewAriaLabel': 'ライブラリ表示',
  'library.viewGrid': 'グリッド',
  'library.viewList': 'リスト',
  'library.booksSectionAriaLabel': '書籍',
  'library.removedFromServer': 'サーバーから削除済み',
  'library.updateAvailable': '更新あり',
  'library.unavailableSavedOffline': 'Kavita で利用不可 · オフライン保存済み',
  'library.unavailableNotesSaved': 'Kavita で利用不可 · メモ保存済み',
  'library.readingProgressFor': '{title} の読書進捗',
  'library.percentComplete': '{percent}% 完了',
  'library.moreActions': 'その他の操作',

  // Library states & banners
  'library.openingSavedLibrary': '保存されたライブラリを開いています…',
  'library.noEpubBooks': 'EPUB 書籍が見つかりません。',
  'library.refreshingButton': '更新中…',
  'library.refreshLibraryButton': 'ライブラリを更新',
  'library.noBooksMatch': '検索条件に一致する書籍がありません。',
  'library.noBooksInShelf': '{shelf} に書籍がありません。',
  'library.noBooksMatchFilters': '適用中のフィルターに一致する書籍がありません: {filters}。',
  'library.showAllBooks': 'すべての書籍を表示',
  'library.clearActiveFilters': 'フィルターをクリア',
  'library.clearSearchAndFilters': '検索とフィルターをクリア',
  'library.openingDownloadedBook': 'ダウンロード済みの書籍を開いています…',
  'library.openOffline': 'オフラインで開く',
  'library.downloadProgressFallback': '書籍のダウンロード進捗',
  'library.cleaningUp': 'クリーンアップ中…',
  'library.manageStorage': 'ストレージを管理',
  'library.retryCleanup': 'クリーンアップを再試行',
  'library.retryDownload': 'ダウンロードを再試行',
  'library.syncFailedOne': '{count} 件の読書進捗の更新に失敗し、待機中です。',
  'library.syncFailedOther': '{count} 件の読書進捗の更新に失敗し、待機中です。',
  'library.syncPendingOne': '{count} 件の読書進捗が同期待ちです。',
  'library.syncPendingOther': '{count} 件の読書進捗が同期待ちです。',
  'library.lastError': '最新のエラー: {error}',
  'library.syncErrorHint':
    'Kavita への接続を確認するか、設定を開いて診断情報をコピーしてください。',
  'library.retrying': '再試行中…',
  'library.retrySync': '同期を再試行',
  'library.conflictPausedOne': '読書位置の競合により {title} の同期が一時停止されました。',
  'library.conflictPausedOther': '{count} 冊の本で読書位置の競合により同期が一時停止されています。',
  'library.conflictPositions':
    'この端末は {localPercent}%、Kavita は {remotePercent}% です。続きから読む位置を選択してください。',
  'library.conflictChooseWhere': '続きから読む位置を選択してください。',
  'library.reviewConflict': '競合を確認',
  'library.conflictBadge': '競合',
  'library.conflictChooseBook': '読書位置を確認する書籍を選択してください。',
  'library.reviewConflictShort': '確認',
  'library.reviewConflictForBook': '{title} の競合を確認',
  'library.conflictBadgeAriaLabel': '競合: {title} を確認',
  'library.msg.conflictReviewOffline':
    'オフラインのため Kavita の進捗を読み込めませんでした。Kavita に接続してもう一度お試しください。',
  'library.msg.conflictReviewFailed':
    '現在 Kavita の進捗を読み込めませんでした。接続を確認してもう一度お試しください。',
  'library.msg.syncConflictPaused':
    '読書位置の競合により同期が一時停止されました。競合を確認して続きから読む位置を選択してください。',

  // Library status & error messages
  'library.msg.offlineShowingSaved':
    'ネットワーク接続がありません。保存済みのライブラリを表示しています。',
  'library.msg.offlineConnectToLoad':
    'ネットワーク接続がありません。ライブラリを読み込むには Kavita に接続してください。',
  'library.msg.showingSaved': '保存済みのライブラリを表示しています。',
  'library.msg.noSavedBooksYet': '保存済みの書籍はまだありません。',
  'library.msg.syncOffline': 'オフラインです。Kavita に接続でき次第、読書進捗を同期します。',
  'library.msg.progressSynced': '読書進捗を同期しました。',
  'library.msg.syncAuthRejected':
    'Kavita が保存済みの認証キーを拒否しました。読書進捗を同期するには設定で更新してください。',
  'library.msg.syncWaiting':
    '一部の読書進捗が同期待ちです。Kavita が利用可能なときに再試行してください。',
  'library.msg.bookReadyOffline': '{title} をオフラインで読めるようになりました。',
  'library.msg.refreshedCanRetry': 'ライブラリの状態を更新しました。ダウンロードを再試行できます。',
  'library.msg.incompleteDetails':
    'Kavita から一部不完全な詳細が返されました。利用可能な書籍を更新し、以前の項目は保持しました。書籍が不足している場合は設定から診断情報をコピーしてください。',
  'library.msg.refreshAuthRejected':
    'Kavita が保存済みの認証キーを拒否しました。設定で更新してください。{savedBooks}',
  'library.msg.refreshInvalidUrl':
    '保存された Kavita サーバー URL が無効です。設定で更新してください。{savedBooks}',
  'library.msg.refreshNetworkFailed': 'Kavita サーバーに接続できませんでした。{savedBooks}',
  'library.msg.refreshHttpStatus': '更新中に Kavita が HTTP {status} を返しました。{savedBooks}',
  'library.msg.refreshInvalidResponse':
    'Kavita から予期しないカタログ応答が返されました。設定を開いて診断情報をコピーしてください。{savedBooks}',
  'library.msg.refreshFailed': 'Kavita ライブラリを更新できませんでした。{savedBooks}',
  'library.msg.downloadBusy':
    '別の書籍をダウンロードまたはクリーンアップ中です。完了してから再試行してください。',
  'library.msg.downloadOffline':
    'ネットワーク接続がありません。この書籍をダウンロードするには Kavita に接続してください。',
  'library.msg.downloadCancelled': '{title} のダウンロードをキャンセルしました。',
  'library.msg.downloadingBook': '{title} をダウンロード中…',
  'library.msg.downloadAuthRejected':
    'このダウンロードの認証が Kavita に拒否されました。API キーを確認してください。',
  'library.msg.downloadDenied':
    'Kavita によりダウンロードが拒否されました。アカウントのダウンロード権限を確認してください。',
  'library.msg.downloadInvalidUrl': 'Kavita のダウンロード URL が無効です。',
  'library.msg.downloadHttpStatus': 'ダウンロード中に Kavita が HTTP {status} を返しました。',
  'library.msg.downloadConnectionFailed':
    'この書籍をダウンロードするため Kavita に接続できませんでした。',
  'library.msg.downloadInvalidResponse':
    'ダウンロード中に Kavita から予期しない応答が返されました。',
  'library.msg.downloadValidationFailed':
    'ダウンロードされたファイルは有効な EPUB アーカイブではありません。',
  'library.msg.downloadTransferFailed': 'ファイル転送に失敗しました。',
  'library.msg.downloadSaveFailed': 'この端末に書籍を保存できませんでした。',
  'library.msg.downloadStorageFull':
    'この端末の空き容量が不足しているため、書籍を保存できません。空き容量を増やしてからもう一度お試しください。',
  'library.msg.downloadCleanupFailed':
    '書籍の保存およびローカルファイルの削除に失敗しました。クリーンアップを再試行してください。',
  'library.msg.downloadStatusUnconfirmed':
    'ダウンロードは完了しましたが、保存状態を確認できませんでした。更新してから再試行してください。',
  'library.msg.openSettingsForDiagnostics': '設定を開いて診断情報をコピーしてください。',
  'library.msg.removingLeftover': '残ったローカルファイルを削除中…',
  'library.msg.leftoverRemoved':
    '残ったローカルファイルを削除しました。ダウンロードを再試行できます。',
  'library.msg.leftoverRemoveFailed':
    'ローカルファイルを削除できませんでした。後でクリーンアップを再試行してください。',
  'library.msg.removeBusy':
    '書籍を削除する前に、現在のダウンロードまたはクリーンアップの完了を待ってください。',
  'library.msg.storageError': 'ストレージエラー',
  'library.msg.removeStatusFailed':
    '{title} のファイルは削除されましたが、保存状態を更新できませんでした。もう一度削除をお試しください。',
  'library.msg.removeFailed': '{title} を削除できませんでした: {detail}',
  'library.msg.openReadFailed':
    'ダウンロード済みの書籍を読み取れませんでした。ファイルは保持されています。もう一度開いてみてください。',
  'library.msg.openProgressFailed':
    '保存された読書位置を読み込めませんでした。もう一度書籍を開いてみてください。',
  'library.msg.downloadedFileMissingOffline':
    'ダウンロード済みファイルが見つかりません。再ダウンロードするには Kavita に接続してください。',
  'library.msg.downloadedFileMissing':
    'ダウンロード済みファイルが見つかりません。再ダウンロードしてください。',
  'library.msg.savedPositionChangedReopen':
    '保存された読書位置が変更されました。書籍を開き直してください。',
  'library.msg.saveRemotePositionFailed':
    'Kavita の読書位置を保存できませんでした。書籍を開き直してください。',
  'library.msg.bookUnavailableFromKavita': 'この書籍は現在 Kavita から取得できません。',
  'library.msg.removedNotesRetained':
    '{title} は Kavita で利用できなくなったため、EPUB をダウンロードできません。ローカルのしおりとメモはこの端末に保存されたままです。',
  'library.msg.couldNotDownloadBook': 'この書籍をダウンロードできませんでした。',
  'library.msg.kavitaUnavailableSavedHere':
    'Kavita に接続できません。読書位置はこの端末に保存されています。',
  'library.msg.progressWaitingToUpload':
    '読書進捗はこの端末に保存されており、アップロード待ちです。',
  'library.msg.newerPositionSavedHere':
    'より新しい位置がこの端末に保存されています。アップロードするには再同期してください。',
  'library.msg.savedPositionChangedResync':
    '保存された読書位置が変更されました。再同期してやり直してください。',
  'library.msg.markedAsRead': '{title} を既読にしました。',
  'library.msg.addedToWantToRead': '「{title}」を読みたいに追加しました。',
  'library.msg.removedFromWantToRead': '「{title}」を読みたいから削除しました。',
  'library.msg.removedAllOne':
    'ダウンロード済みの書籍 {count} 冊を削除しました。Kavita は変更されていません。',
  'library.msg.removedAllOther':
    'ダウンロード済みの書籍 {count} 冊を削除しました。Kavita は変更されていません。',
  'library.msg.removedPartialOne':
    '{succeeded} 件削除しました。{failed} 件は削除できませんでした（{names}）。再試行してください。',
  'library.msg.removedPartialOther':
    '{succeeded} 件削除しました。{failed} 件は削除できませんでした（{names}）。再試行してください。',
  'library.msg.removeAllCleanupFailed':
    'ローカルの書籍ファイルをすべて消去できませんでした: {detail}。再試行してください。',
  'library.msg.coverCacheCleared': '表紙キャッシュを消去しました。',
  'library.msg.apiKeyUpdated': 'API キーを更新しました。',
  'library.msg.serverAddressUpdated': 'サーバーアドレスを更新しました。',
  'library.msg.previousAuthKeyRemoved': '以前の認証キーをこの端末から削除しました。',
  'library.msg.serverRemoved': 'サーバーを削除しました。ライブラリを見るには再追加してください。',

  // Book actions modal
  'bookActions.eyebrow': '書籍の操作',
  'bookActions.closeAriaLabel': '書籍の操作を閉じる',
  'bookActions.removedWarning':
    'サーバーから削除済みです。このダウンロードを削除するとローカルコピーが消去され、Kavita から再ダウンロードできません。',
  'bookActions.removedNotesWarning':
    'サーバーから削除済みです。ローカルのしおり、メモ、読書履歴はこの端末に保存されたままですが、Kavita から再ダウンロードできません。',
  'bookActions.outdatedWarning':
    'Kavita にこの書籍の更新された EPUB があります。更新するまで現在のオフラインコピーを引き続き読めます。',
  'bookActions.conflictSummaryTitle': '読書の競合により同期が一時停止されています',
  'bookActions.openBook': '書籍を開く',
  'bookActions.downloadAndOpen': 'ダウンロードして開く',
  'bookActions.updateDownload': 'ダウンロードを更新',
  'bookActions.downloadForOffline': 'オフライン用にダウンロード',
  'bookActions.addToWantToRead': '読みたいに追加',
  'bookActions.removeFromWantToRead': '読みたいから削除',
  'bookActions.addSeriesToWantToRead': 'シリーズを読みたいに追加',
  'bookActions.removeSeriesFromWantToRead': 'シリーズを読みたいから削除',
  'bookActions.addingToWantToRead': '読みたいに追加中…',
  'bookActions.removingFromWantToRead': '読みたいから削除中…',
  'bookActions.wantToReadOffline': 'オフラインです。読みたいを更新するには接続してください。',
  'bookActions.wantToReadFailed': '読みたいを更新できませんでした。もう一度お試しください。',
  'bookActions.savedOnThisDevice': '複数 EPUB チャプターの進捗はこの端末に保存されます。',
  'bookActions.syncFurthestRead': '最も進んだ位置に同期',
  'bookActions.filterBySeries': 'シリーズで絞り込む: {series}',
  'bookActions.filterByAuthor': '著者で絞り込む: {author}',
  'bookActions.genresLabel': 'ジャンル',
  'bookActions.tagsLabel': 'タグ',
  'bookActions.filterByGenre': 'ジャンルで絞り込む: {genre}',
  'bookActions.filterByTag': 'タグで絞り込む: {tag}',
  'bookActions.markAsRead': '既読にする',
  'bookActions.removeDownload': 'ダウンロードを削除',
  'bookActions.showMoreSynopsis': 'あらすじをすべて表示',
  'bookActions.showLessSynopsis': 'あらすじを折りたたむ',
  'bookActions.yourRating': 'あなたの評価',
  'bookActions.ratingOutOfFive': '{rating} / 5',
  'bookActions.readingListLabel': 'リーディングリスト: {title}',
  'bookActions.readingListPosition': '{position} / {total}',
  'bookActions.readingListCurrentBook': '(この本、{position} / {total})',
  'bookActions.readingListOpenBook': '{title}、{position} / {total}',
  'bookActions.readingListOpenCompletedBook': '{title}、{position} / {total}、読了',
  'bookActions.showReadingList': 'このリストをライブラリで表示',

  // Library destructive action confirmations
  'library.confirm.markDoneTitle': '「{title}」を既読にしますか？',
  'library.confirm.markDoneReplaceProgressHideOn':
    '保存された読書位置（{percent}% 完了）を 100% 完了に置き換え、Kavita に 100% を同期します。現在の読書状況フィルターでは読了済みの書籍が非表示になるため、この書籍は現在のライブラリ表示から非表示になります。',
  'library.confirm.markDoneReplaceProgressHideOff':
    '保存された読書位置（{percent}% 完了）を 100% 完了に置き換え、Kavita に 100% を同期します。この書籍はライブラリに表示されたままになります。',
  'library.confirm.markDoneOverwriteProgressHideOn':
    '保存された読書位置を 100% 完了で上書きし、Kavita に 100% を同期します。現在の読書状況フィルターでは読了済みの書籍が非表示になるため、この書籍は現在のライブラリ表示から非表示になります。',
  'library.confirm.markDoneOverwriteProgressHideOff':
    '保存された読書位置を 100% 完了で上書きし、Kavita に 100% を同期します。この書籍はライブラリに表示されたままになります。',
  'library.confirm.markDoneLocalReplaceProgressHideOn':
    '保存された読書位置（{percent}% 完了）をこの端末のみで 100% 完了に置き換えます。複数 EPUB チャプターの進捗は Kavita と同期されません。現在の読書状況フィルターでは読了済みの書籍が非表示になるため、この書籍は現在のライブラリ表示から非表示になります。',
  'library.confirm.markDoneLocalReplaceProgressHideOff':
    '保存された読書位置（{percent}% 完了）をこの端末のみで 100% 完了に置き換えます。複数 EPUB チャプターの進捗は Kavita と同期されません。この書籍はライブラリに表示されたままになります。',
  'library.confirm.markDoneLocalOverwriteProgressHideOn':
    '保存された読書位置をこの端末のみで 100% 完了で上書きします。複数 EPUB チャプターの進捗は Kavita と同期されません。現在の読書状況フィルターでは読了済みの書籍が非表示になるため、この書籍は現在のライブラリ表示から非表示になります。',
  'library.confirm.markDoneLocalOverwriteProgressHideOff':
    '保存された読書位置をこの端末のみで 100% 完了で上書きします。複数 EPUB チャプターの進捗は Kavita と同期されません。この書籍はライブラリに表示されたままになります。',
  'library.confirm.removePermanentTitle': '「{title}」を完全に削除しますか？',
  'library.confirm.removePermanentBody':
    'Kavita でこの書籍が配信されなくなったため、Turnleaf はこの EPUB を再ダウンロードできません。唯一のローカルコピーを削除すると、ライブラリから完全に削除されます。',
  'library.confirm.removePermanentAction': '完全に削除',
  'library.confirm.removeFailedRetry':
    '{title} を削除できませんでした: {detail}。もう一度お試しください。',
  'library.confirm.removeAllTitleOne': 'ダウンロード済みの書籍 {count} 冊を削除しますか？',
  'library.confirm.removeAllTitleOther': 'ダウンロード済みの書籍 {count} 冊を削除しますか？',
  'library.confirm.removeAllBodyOne':
    'この端末からローカルの EPUB ファイル {count} 件を削除します。読書進捗は保持され、Kavita は変更されません。',
  'library.confirm.removeAllBodyOther':
    'この端末からローカルの EPUB ファイル {count} 件を削除します。読書進捗は保持され、Kavita は変更されません。',
  'library.confirm.removeAllMissingOneOfOne':
    'この端末からローカルの EPUB ファイル {count} 件を削除します。{missing} 冊は Kavita で利用できなくなっており、ライブラリから完全に削除されます。',
  'library.confirm.removeAllMissingOneOfOther':
    'この端末からローカルの EPUB ファイル {count} 件を削除します。{missing} 冊は Kavita で利用できなくなっており、ライブラリから完全に削除されます。',
  'library.confirm.removeAllMissingOtherOfOther':
    'この端末からローカルの EPUB ファイル {count} 件を削除します。{missing} 冊は Kavita で利用できなくなっており、ライブラリから完全に削除されます。',
  'library.confirm.removeAllChanged':
    'この確認を開いている間にダウンロード済みの書籍が変更されました。更新された警告を確認して、もう一度確定してください。',
  'library.confirm.removeAllAction': 'ダウンロードを削除',

  // Sync conflict modal
  'conflict.title': '再開する位置を選択',
  'conflict.descriptionPrefix': 'この端末と Kavita で「',
  'conflict.descriptionSuffix': '」の読書位置が異なります。',
  'conflict.thisDevice': 'この端末',
  'conflict.kavita': 'Kavita',
  'conflict.percentWithChapter': '{percent}%（{chapter}）',
  'conflict.percentSectionOf': '{percent}%（セクション {section} / {total}）',
  'conflict.percentSection': '{percent}%（セクション {section}）',
  'conflict.percentOnly': '{percent}%',
  'conflict.section': 'セクション {section}',
  'conflict.continueLocal': 'この端末の位置から続ける',
  'conflict.continueKavita': 'Kavita の位置から続ける',
  'conflict.keepLocal': 'この端末の位置を保持',
  'conflict.useKavita': 'Kavita の位置を使用',
  'conflict.savingChoice': '選択を保存中…',
  'conflict.localChanged':
    'ローカルの読書位置が変更されました。選び直すには書籍を閉じて開き直してください。',
  'conflict.confirmFailed':
    '選択を確定できませんでした。保存位置を確認するには書籍を開き直してください。',

  // Settings modal
  'settings.title': '設定',
  'settings.closeAriaLabel': '設定を閉じる',
  'settings.appearanceTitle': 'アプリの外観',
  'settings.appearanceDescription':
    '読みやすい配色とテーマを選択します。変更はすぐに反映されます。',
  'settings.themePalette': 'テーマパレット',
  'settings.useThemeAriaLabel': '{theme} テーマを使用',
  'settings.themeLoadError': 'テーマを読み込めませんでした。再試行してください。',
  'settings.languageTitle': '言語',
  'settings.languageDescription':
    'インターフェースの言語を選択します。未翻訳の項目は英語で表示されます。',
  'settings.languageSystemDefault': 'システムのデフォルト',
  'settings.syncSectionTitle': '同期',
  'settings.syncDescription':
    'Turnleaf は常に最新の読書位置をこの端末に保存します。「最も進んだ位置を自動同期」を有効にすると、進捗アップロード時に新しいローカル位置で古い Kavita 位置を上書きできます。',
  'settings.autoSyncFurthest': '最も進んだ位置を自動同期',
  'settings.reopenLastBook': '起動時に前回の本を開く',
  'settings.readingControlsTitle': '読書操作',
  'settings.readingControlsDescription': '読書中に端末の音量ボタンでページをめくります。',
  'settings.showRatingBadges': '表紙に評価を表示',
  'settings.connectionTitle': '接続',
  'settings.connectionDescription':
    'サーバーアドレスを更新するか、このライブラリ用のキーを置き換えます。',
  'settings.serverLabel': 'サーバー',
  'settings.addressLabel': 'アドレス',
  'settings.changeServerAddress': 'サーバーアドレスを変更',
  'settings.changeAddressHelp':
    '新しいアドレスが同じ Kavita サーバーおよびライブラリを指している場合のみ使用してください。現在のキーを維持するには「API キーを置き換え」を空欄のままにするか、Kavita の OPDS URL を貼り付けてください。',
  'settings.saveAddress': 'アドレスを保存',
  'settings.plainHttpWarning':
    '平文の HTTP が有効です。同じネットワーク上の第三者が読書通信と Kavita 認証キーを閲覧できる可能性があります。HTTPS の使用を強く推奨します。',
  'settings.replaceApiKey': 'API キーを置き換え',
  'settings.replaceApiKeyPlaceholder': '新しい Kavita キーを入力',
  'settings.testing': 'テスト中…',
  'settings.newKeyHelp':
    'キー漏洩時のリスクを抑えるため、Kavita の専用非管理者アカウントを使用してください。新しいキーは保存前に接続テストされます。',
  'settings.error.enterNewKey': '新しい Kavita 認証キーを入力してください。',
  'settings.error.updateApiKeyOffline':
    'ネットワーク接続がありません。API キーを更新するには Kavita に接続してください。',
  'settings.error.noBookLibraries':
    'このアカウントには書籍またはライトノベルのライブラリがありません。EPUB 書籍のみ対応しています。',
  'settings.error.credentialSaveFailed':
    '新しいキーの接続は成功しましたが、安全なストレージに保存できませんでした。',
  'settings.error.updateAddressFailed': 'サーバーアドレスを更新できませんでした。',
  'settings.error.updateApiKeyFailed': 'API キーを更新できませんでした。',
  'settings.warning.staleCredentialCleanup':
    'サーバーアドレスは更新されましたが、以前の認証キーをこの端末から削除できませんでした。「クリーンアップを再試行」を実行して削除してください。',
  'settings.warning.staleCredentialPersistFailed':
    'サーバーアドレスは更新されましたが、以前の認証キーを削除できず、後でクリーンアップするための記録も保存できませんでした。Turnleaf を閉じる前にクリーンアップを再試行してください。',
  'settings.warning.staleCredentialRetryFailed':
    '以前の認証キーをこの端末から削除できませんでした。しばらくしてからクリーンアップを再試行してください。',
  'settings.warning.staleCredentialRetryPersistFailed':
    '以前の認証キーの削除およびローカルのクリーンアップ状態の保存ができませんでした。Turnleaf を閉じる前にクリーンアップを再試行してください。',
  'settings.warning.staleCredentialStatusPersistFailed':
    '以前の認証キーは削除されましたが、ローカルのクリーンアップ状態を保存できませんでした。この警告を消すにはクリーンアップを再試行してください。',
  'settings.deleteServer': 'サーバーを削除',
  'settings.storageTitle': 'ストレージとメンテナンス',
  'settings.storageDescription':
    'ダウンロードと読書進捗はこの端末に保存されます。表紙の消去は安全です。ダウンロード削除はローカルの EPUB のみ削除し、Kavita は変更しません。',
  'settings.clearCoverCache': '表紙キャッシュを消去',
  'settings.removeAllDownloads': 'ダウンロード済みの書籍をすべて削除',
  'settings.downloadedStorage': 'ダウンロード使用量',
  'settings.coverCacheStorage': '表紙キャッシュ',
  'settings.totalStorage': 'ローカルストレージ合計',
  'settings.megabytes': '{value} MB',
  'settings.kilobytes': '{value} KB',
  'settings.updatesTitle': 'アプリのアップデート',
  'settings.updatesDescription':
    'インストール済みバージョン: {version}。GitHub Releases で新しい署名済み Android APK を確認します。',
  'settings.checkForUpdates': 'アップデートを確認',
  'settings.checkingForUpdates': 'アップデートを確認中…',
  'settings.noUpdatesFound': 'Turnleaf {version} より新しいリリースは見つかりませんでした。',
  'settings.updatesOffline': 'アップデートを確認するにはインターネットに接続してください。',
  'settings.openGithubReleases': 'GitHub Releases を開く',
  'settings.updatesErrorRateLimited':
    'GitHub のレート制限に達しました。しばらくしてから再試行するか、GitHub Releases を開いてください。',
  'settings.updatesErrorTimeout':
    'GitHub Releases の確認がタイムアウトしました。接続を確認するか、GitHub Releases を開いてください。',
  'settings.updatesErrorHttpStatus':
    'GitHub Releases が HTTP {status} を返しました。しばらくしてから再試行するか、GitHub Releases を開いてください。',
  'settings.updatesErrorHttp':
    'GitHub Releases から予期しない応答が返されました。しばらくしてから再試行するか、GitHub Releases を開いてください。',
  'settings.updatesErrorNetwork':
    'GitHub Releases に接続できませんでした。インターネット接続を確認するか、GitHub Releases を開いてください。',
  'settings.deleteServerConfirmTitle': 'このサーバーを削除しますか？',
  'settings.deleteServerConfirmBody':
    'サーバー接続、ダウンロード済みの書籍、表紙キャッシュ、ブックマーク、ハイライト、メモ、ローカル進捗がこの端末から削除されます。',
  'settings.deleting': '削除中…',
  'settings.deleteNow': '今すぐ削除',
  'settings.error.deleteServerPartial':
    '認証キーは削除されましたが、ローカルのサーバー設定を消去できませんでした。もう一度「サーバーを削除」を実行してください。',
  'settings.error.deleteServerCredentialFailed':
    '保存された Kavita 認証キーを安全なストレージから削除できませんでした。接続は保持されています。もう一度「サーバーを削除」を実行してください。',
  'settings.error.deleteServerDetail':
    'サーバーを安全に削除できませんでした: {detail} 接続は保持されています。もう一度「サーバーを削除」を実行してください。',
  'settings.error.deleteServerGeneric':
    'サーバーを安全に削除できませんでした。接続は保持されています。もう一度「サーバーを削除」を実行してください。',

  // Reader shell, toolbar & navigation
  'reader.openingBook': '書籍を開いています…',
  'reader.sectionFallback': 'セクション {index}',
  'reader.documentTitlePage': '{page} ページ',
  'reader.selectedTextAriaLabel': '選択中のテキスト',
  'reader.highlight': 'ハイライト',
  'reader.addNote': 'メモを追加',
  'reader.copyText': 'テキストをコピー',
  'reader.define': '辞書',
  'reader.liveLocation': '{section}、{page} / {total} ページ、{progress} 完了。',
  'reader.keyboardHelp':
    '左矢印・上矢印・Page Up・Shift+スペースで前のページへ、右矢印・下矢印・Page Down・スペースで次のページへ移動します。Escape で開いているパネルを閉じるかテキスト選択を解除します。',
  'reader.keyboardHelpRtl':
    '右矢印・上矢印・Page Up・Shift+スペースで前のページへ、左矢印・下矢印・Page Down・スペースで次のページへ移動します。Escape で開いているパネルを閉じるかテキスト選択を解除します。',
  'reader.pageNavigationAriaLabel': 'ページナビゲーション',
  'reader.previousPage': '前のページ',
  'reader.nextPage': '次のページ',
  'reader.showControls': '読書コントロールを表示',
  'reader.hideControls': '読書コントロールを隠す',
  'reader.excursionControlsAriaLabel': '読書ジャンプコントロール',
  'reader.excursionReturn': '戻る',
  'reader.excursionReturnCount': '戻る ({count})',
  'reader.excursionReturnAriaLabel': '前の読書位置に戻る',
  'reader.excursionReturnCountAriaLabel': '前の読書位置に戻る ({count})',
  'reader.excursionReturnTo': '{progress} に戻る',
  'reader.excursionReturnToCount': '{progress} に戻る ({count})',
  'reader.excursionReturnToAriaLabel': '{progress} の前の読書位置に戻る',
  'reader.excursionReturnToCountAriaLabel': '{progress} の前の読書位置に戻る ({count})',
  'reader.excursionStay': 'とどまる',
  'reader.excursionStayAriaLabel': 'このページにとどまり読書位置を保存',
  'reader.footnote.ariaLabel': '脚注 {label}',
  'reader.footnote.ariaLabelDefault': '脚注',
  'reader.footnote.jumpToNote': '注釈へ移動',
  'reader.footnote.close': '閉じる',
  'reader.pageOfProgress': '{page} / {total} ページ · {progress}',
  'reader.timeLeft.chapter': '章の残り {time}',
  'reader.timeLeft.book': '本の残り {time}',
  'reader.timeLeft.minutes': '{minutes} 分',
  'reader.timeLeft.hoursMinutes': '{hours} 時間 {minutes} 分',
  'reader.timeLeft.lessThanMinute': '1 分未満',
  'reader.timeLeft.calculating': '残り時間を計算中…',
  'reader.timeLeft.cycleAriaLabel':
    '{current}。タップでページ、章の残り時間、本の残り時間を切り替えます。',
  'reader.scrubBookProgressAriaLabel': '書籍の読書進捗をスクラブ',
  'reader.bookProgressAriaLabel': '書籍の読書進捗',
  'reader.toolbar.backAriaLabel': 'ライブラリに戻る',
  'reader.toolbar.contents': '目次',
  'reader.toolbar.textAriaLabel': '文字と読書外観',
  'reader.toolbar.textTitle': '読書外観',
  'reader.toolbar.text': '文字',
  'reader.toolbar.marksActiveAriaLabel': 'しおり（このページにしおりあり）、しおりと履歴',
  'reader.toolbar.marksAriaLabel': 'しおりと履歴',
  'reader.toolbar.marksTitle': 'しおりと履歴を開く',
  'reader.toolbar.marks': 'しおり',
  'reader.toolbar.notesAriaLabel': 'メモ：ハイライトと注釈',
  'reader.toolbar.notesTitle': 'ハイライトとメモを開く',
  'reader.toolbar.notes': 'メモ',
  'reader.toolbar.searchTitle': 'この本を検索',
  'reader.toolbar.search': '検索',
  'reader.toolbar.syncTitle': '最新の読書位置を同期',
  'reader.toolbar.syncLocalOnlyTitle': '複数 EPUB チャプターの進捗はこの端末に保存されます',
  'reader.toolbar.sync': '同期',
  'reader.showReadingDetails': '読書詳細を表示',
  'reader.hideReadingDetails': '読書詳細を隠す',
  'reader.showReadingDetailsAriaLabel': '読書詳細を表示、{progress} 完了',
  'reader.hideReadingDetailsAriaLabel': '読書詳細を隠す、{progress} 完了',

  // Reader appearance panel
  'reader.appearance.title': '読書外観',
  'reader.appearance.closeAriaLabel': '読書外観を閉じる',
  'reader.appearance.colorModeAriaLabel': '読書カラーモード',
  'reader.appearance.modeSepia': 'セピア',
  'reader.appearance.screenDimming': '画面の減光',
  'reader.appearance.percent': '{value}%',
  'reader.appearance.resetDimming': 'リセット',
  'reader.appearance.resetDimmingAriaLabel': 'リセット：画面の減光',
  'reader.appearance.screenDimmingHint': 'すべてのデバイスでページオーバーレイを暗くします',
  'reader.appearance.font': 'フォント',
  'reader.appearance.fontBook': '書籍明朝・セリフ',
  'reader.appearance.fontSans': 'モダンゴシック・サンセリフ',
  'reader.appearance.fontAccessible': 'ユニバーサルデザイン',
  'reader.appearance.fontDyslexic': 'OpenDyslexic',
  'reader.appearance.fontPublisher': '出版社の標準',
  'reader.appearance.textSize': '文字サイズ',
  'reader.appearance.pixels': '{value} ピクセル',
  'reader.appearance.lineHeight': '行間',
  'reader.appearance.pageMargins': 'ページ余白',
  'reader.appearance.bottomMargin': '下余白',
  'reader.appearance.paragraphSpacing': '段落間隔',
  'reader.appearance.letterSpacing': '文字間隔',
  'reader.appearance.wordSpacing': '単語間隔',
  'reader.appearance.textIndent': '字下げ',
  'reader.appearance.em': '{value} em',
  'reader.appearance.alignment': '文字揃え',
  'reader.appearance.alignmentNatural': '標準',
  'reader.appearance.alignmentJustified': '両端揃え',
  'reader.appearance.readingMode': '読書モード',
  'reader.appearance.readingModePaginated': 'ページめくり',
  'reader.appearance.readingModeScrolled': '連続スクロール',
  'reader.appearance.columns': '段組み',
  'reader.appearance.columnsAuto': '自動',
  'reader.appearance.columnsSingle': '1段',
  'reader.appearance.columnsTwo': '2段',
  'reader.appearance.tapZones': 'タップ領域',
  'reader.appearance.tapZonesRightHanded': '右利き',
  'reader.appearance.tapZonesLeftHanded': '左利き',
  'reader.appearance.tapZonesTopBottom': '上下',
  'reader.appearance.tapZonesLeftRight': '左右',
  'reader.appearance.tapZonesDisabled': 'スワイプのみ',
  'reader.tapZones.menu': 'メニュー',
  'reader.tapZones.swipeHint': 'スワイプでページをめくる',
  'reader.tapZones.nextRight': 'タップ領域プレビュー：左で前へ、中央上でメニュー、右と中央下で次へ',
  'reader.tapZones.nextLeft': 'タップ領域プレビュー：左と中央下で次へ、中央上でメニュー、右で前へ',
  'reader.tapZones.topBottom': 'タップ領域プレビュー：上で前へ、中央でメニュー、下で次へ',
  'reader.tapZones.leftRight': 'タップ領域プレビュー：左で前へ、中央でメニュー、右で次へ',
  'reader.tapZones.leftRightMirrored': 'タップ領域プレビュー：左で次へ、中央でメニュー、右で前へ',
  'reader.tapZones.disabled':
    'タップ領域プレビュー：どこをタップしてもメニュー、スワイプでページをめくる',
  'reader.appearance.publisherStyles': '出版社の書式を尊重',
  'reader.appearance.hyphenation': 'ハイフネーション',
  'reader.appearance.progressBar': '進捗バー',
  'reader.appearance.pageAnimation': 'ページめくりをアニメーション表示',
  'reader.appearance.readingShortcuts': '読書ショートカットを表示',
  'reader.appearance.showClock': '読書の詳細に時計を表示',
  'reader.appearance.footerStyle': '読書の詳細の表示スタイル',
  'reader.appearance.footerStyleBar': 'バー',
  'reader.appearance.footerStyleSubtle': '控えめな文字',
  'reader.appearance.footerVisibility': '読書の詳細を表示',
  'reader.appearance.footerVisibilityTapped': 'タップしたとき',
  'reader.appearance.footerVisibilityAlways': '常に表示',
  'reader.appearance.searchClose': '検索を閉じるとき',
  'reader.appearance.searchCloseAsk': '「戻る」／「とどまる」を表示',
  'reader.appearance.searchCloseReturn': '前の位置に戻る',
  'reader.appearance.searchCloseStay': '検索結果の位置に留まる',
  'reader.footer.chapterAriaLabel': '{chapter}。タップで時刻を表示します。',
  'reader.footer.clockAriaLabel': '時刻 {time}。タップで章を表示します。',
  'reader.appearance.keepAwake': '読書中は画面をオンに保つ',
  'reader.appearance.orientation': '読書中の画面の向き',
  'reader.appearance.orientationAuto': '自動',
  'reader.appearance.orientationPortrait': '縦向き',
  'reader.appearance.orientationLandscape': '横向き',
  'reader.appearance.volumeButtons': '音量ボタンでページをめくる',
  'reader.appearance.invertHardwareButtons': 'ハードウェアのページ送りボタンを反転',
  'dictionary.title': '辞書',
  'dictionary.loading': '検索中…',
  'dictionary.consentBody':
    'オンライン検索では、選択した単語が {host} に送信されます。オンライン検索を許可するか、テキスト設定で辞書をダウンロードしてオフラインで調べてください。',
  'dictionary.allowOnline': 'オンライン検索を許可',
  'dictionary.notFound': '定義が見つかりません。',
  'dictionary.notFoundOffline':
    'ダウンロードした辞書に定義がありません。オンラインでも調べるには、テキスト設定でオンライン検索をオンにしてください。',
  'dictionary.errorOffline':
    '調べるにはインターネットに接続するか、テキスト設定で辞書をダウンロードしてください。',
  'dictionary.errorFailed': '辞書に接続できませんでした。後でもう一度お試しください。',
  'dictionary.sourceOnline': 'オンライン: {attribution}（{license}）',
  'dictionary.sourceOffline': 'オフライン: {attribution}（{license}）',
  'dictionary.settings.title': '辞書',
  'dictionary.settings.onlineLookup': '単語をオンラインで調べる',
  'dictionary.settings.onlineNote':
    '許可するまでオフです。調べた単語だけが第三者サービスの {host} に送信されます。',
  'dictionary.settings.attribution': 'データ: {attribution}。ライセンス: {license}。',
  'dictionary.settings.offlineHeading': 'オフライン辞書',
  'dictionary.settings.notInstalled':
    '辞書はダウンロードされていません。オンライン辞書を使います。',
  'dictionary.settings.installed': '{name}（{count} 項目）。オンライン検索の代わりに使います。',
  'dictionary.settings.manifestUrl': '辞書のダウンロード先（マニフェスト URL）',
  'dictionary.settings.download': '辞書をダウンロード',
  'dictionary.settings.importFile': '辞書ファイルを読み込む',
  'dictionary.settings.remove': '辞書を削除',
  'dictionary.settings.downloading': 'ダウンロード中… {size}',
  'dictionary.settings.importing': '読み込み中… {count} 項目',
  'dictionary.settings.installedMessage': '辞書の準備ができました（{count} 項目）。',
  'dictionary.settings.removedMessage': '辞書を削除しました。',
  'dictionary.settings.unavailable': 'このデバイスではオフライン辞書を利用できません。',
  'dictionary.settings.errorManifest': 'このアドレスは Turnleaf の辞書マニフェストではありません。',
  'dictionary.settings.errorFile': 'このファイルは Turnleaf の辞書ではありません。',
  'dictionary.settings.errorChecksum': 'ダウンロードが破損しています。もう一度お試しください。',
  'dictionary.settings.errorTooLarge': 'この辞書は大きすぎます。',
  'dictionary.settings.errorNetwork':
    '辞書をダウンロードできませんでした。アドレスと接続を確認してください。',
  'dictionary.settings.errorUnsupported':
    'このデバイスは圧縮された辞書を展開できません。代わりに非圧縮の .jsonl ファイルを読み込んでください。',

  // Reader contents (TOC) panel
  'reader.toc.title': '目次',
  'reader.toc.closeAriaLabel': '目次を閉じる',
  'reader.toc.empty': 'この EPUB には目次がありません。',

  // Reader jump panel
  'reader.jump.title': 'ページまたはパーセントへ移動',
  'reader.jump.closeAriaLabel': 'ページまたはパーセントへ移動を閉じる',
  'reader.jump.openWithLocationAriaLabel':
    'ページまたはパーセントへ移動、{page} / {total} ページ、{percent}% 完了',
  'reader.jump.locationSummary': '{section} · {page} / {total} ページ · {percent}%',
  'reader.jump.bookProgressLabel': '書籍の進捗:',
  'reader.jump.bookProgressAriaLabel': '書籍の進捗パーセント',
  'reader.jump.chapterPageLabel': '章内ページ（1–{max}）',
  'reader.jump.goToPage': 'ページへ移動',
  'reader.jump.bookPercentLabel': '書籍パーセント（0–100%）',
  'reader.jump.goToPercent': '%へ移動',
  'reader.jump.error.positionUnavailable': 'その書籍位置を開けませんでした。',
  'reader.jump.error.pageRange': '1 から {max} の間のページを入力してください。',
  'reader.jump.error.pageUnavailable': 'そのページを開けませんでした。',
  'reader.jump.error.percentRange': '0 から 100 の間のパーセントを入力してください。',

  // Reader search panel
  'reader.search.title': 'この本を検索',
  'reader.search.closeAriaLabel': '書籍検索を閉じる',
  'reader.search.placeholder': '語句を検索',
  'reader.search.searching': '検索中…',
  'reader.search.submit': '検索',
  'reader.search.noMatches': '一致する結果が見つかりません。',
  'reader.search.matchesOne': '{count} 件の一致を表示しています。',
  'reader.search.matchesOther': '{count} 件の一致を表示しています。',
  'reader.search.resultsAriaLabel': '検索結果',
  'reader.search.stillOpening': 'リーダーをまだ開いています。',
  'reader.search.failed': '検索を完了できませんでした。',
  'reader.search.resultUnavailable': 'この検索結果は現在の EPUB では利用できません。',
  'reader.search.continueResults': '結果を続けて表示',
  'reader.search.scanningProgress': '全 {total} 章中 {current} 章を検索中…',
  'reader.search.scanningProgressWithMatches':
    '全 {total} 章中 {current} 章を検索中（{count} 件一致）…',
  'reader.search.limitWarning':
    '一度に最大 {max} 件を表示します。続けて読み込むか、検索語を絞り込んでください。',
  'reader.search.matchBarAriaLabel': '検索一致ナビゲーション',
  'reader.search.previousMatch': '前へ',
  'reader.search.previousMatchAriaLabel': '前の検索一致',
  'reader.search.nextMatch': '次へ',
  'reader.search.nextMatchAriaLabel': '次の検索一致',
  'reader.search.closeMatchBar': '閉じる',
  'reader.search.backToResults': '結果',
  'reader.search.backToResultsAriaLabel': '検索結果に戻る',
  'reader.search.noMoreResults': 'この方向にはこれ以上の結果はありません。',
  'reader.search.closeMatchBarAriaLabel': '検索バーを閉じる',
  'reader.search.matchPositionInSection': '{section} · {index} / {total}',
  'reader.search.returnLocationUnavailable': '検索前のページは現在の EPUB では利用できません。',

  // Reader bookmarks & history panel
  'reader.bookmarks.title': 'しおりと履歴',
  'reader.bookmarks.closeAriaLabel': 'しおりと履歴を閉じる',
  'reader.bookmarks.description':
    'EPUB の位置情報とともにこの端末に保存されます。Kavita には送信されません。',
  'reader.bookmarks.addCurrent': 'このページにしおりを追加',
  'reader.bookmarks.removeCurrent': 'このページのしおりを削除',
  'reader.bookmarks.listTitle': 'しおり',
  'reader.bookmarks.empty': 'しおりはまだありません。',
  'reader.bookmarks.nameAriaLabel': 'しおり名',
  'reader.bookmarks.renameAriaLabel': '{label} の名前を変更',
  'reader.bookmarks.deleteAriaLabel': '{label} を削除',
  'reader.bookmarks.deleteConfirmTitle': 'しおりを削除しますか？',
  'reader.bookmarks.deleteConfirmBody':
    'この端末からしおり「{label}」を削除しますか？この操作は元に戻せません。',
  'reader.bookmarks.deleteConfirmAction': 'しおりを削除',
  'reader.externalLink.title': 'ブラウザでリンクを開きますか?',
  'reader.externalLink.body': 'このリンクは本の外に移動し、Web ブラウザで {host} を開きます。',
  'reader.externalLink.confirm': 'リンクを開く',
  'reader.bookmarks.deleted': 'しおり「{label}」を削除しました。',
  'reader.bookmarks.limitReached':
    '1 冊につき最大 {max} 件のしおりを保存できます。追加するには既存のしおりを削除してください。',
  'reader.bookmarks.recentTitle': '最近の履歴',
  'reader.bookmarks.recentEmpty': '最近のページ移動がここに表示されます。',
  'reader.bookmarks.currentPage': '現在のページ',
  'reader.bookmarks.markdownHeading': '{title} のしおり',
  'reader.bookmarks.searchLabel': 'しおりを検索',
  'reader.bookmarks.searchPlaceholder': 'しおり、抜粋、または章を検索',
  'reader.bookmarks.noMatches': 'フィルターに一致するしおりがありません。',

  // Reader highlights & notes panel
  'reader.annotations.title': 'ハイライトとメモ',
  'reader.annotations.closeAriaLabel': 'ハイライトとメモを閉じる',
  'reader.annotations.description':
    'この端末に保存されます。このページの箇所を選ぶか本文を選択して、ハイライトと任意のメモを追加できます。',
  'reader.annotations.noteOptional': 'メモ（任意）',
  'reader.annotations.note': 'メモ',
  'reader.annotations.saveHighlight': 'ハイライトを保存',
  'reader.annotations.passageOnPage': 'このページの箇所',
  'reader.annotations.passageOption': '箇所 {index}: {preview}',
  'reader.annotations.savedTitle': '保存済みのハイライト',
  'reader.annotations.searchLabel': 'ハイライトとメモを検索',
  'reader.annotations.searchPlaceholder': '本文、メモ、章を検索',
  'reader.annotations.sortLabel': '並び順',
  'reader.annotations.sortReadingOrder': '読書順',
  'reader.annotations.sortNewest': '新しい順',
  'reader.annotations.chapterFilterLabel': '章',
  'reader.annotations.allChapters': 'すべての章',
  'reader.annotations.noteFilterLabel': '絞り込み',
  'reader.annotations.filterAll': 'すべてのハイライト',
  'reader.annotations.filterWithNotes': 'メモあり',
  'reader.annotations.filterWithoutNotes': 'ハイライトのみ',
  'reader.annotations.filteredCount': '{total} 件中 {visible} 件を表示',
  'reader.annotations.noMatches': '条件に一致するハイライトはありません。',
  'reader.annotations.clearFilters': '絞り込みを解除',
  'reader.annotations.exportMarkdown': 'Markdown を書き出す',
  'reader.annotations.exportFilteredMarkdown': '絞り込んだ Markdown を書き出す ({count})',
  'reader.annotations.copyMarkdown': 'Markdown をコピー',
  'reader.annotations.copyFilteredMarkdown': '絞り込んだ Markdown をコピー ({count})',
  'reader.annotations.includeBookmarks': 'しおりを含める ({count})',
  'reader.annotations.exportedMarkdown': '書き出された Markdown',
  'reader.annotations.empty': 'ハイライトはまだありません。',
  'reader.annotations.editNote': 'メモを編集',
  'reader.annotations.editNoteAriaLabel': '「{excerpt}」のメモを編集',
  'reader.annotations.deleteHighlightAriaLabel': 'ハイライト「{excerpt}」を削除',
  'reader.annotations.deleteHighlightTitle': 'ハイライトを削除しますか？',
  'reader.annotations.deleteHighlightAndNoteTitle': 'ハイライトとメモを削除しますか？',
  'reader.annotations.deleteHighlightBody': '保存済みのハイライトをこの端末から完全に削除します。',
  'reader.annotations.deleteHighlightAndNoteBody':
    '保存済みのハイライトとメモをこの端末から完全に削除します。',
  'reader.annotations.deleteHighlightConfirm': 'ハイライトを削除',
  'reader.annotations.previewExcerpt': '「{excerpt}」',
  'reader.annotations.previewNote': 'メモ: {note}',
  'reader.annotations.highlightDeleted': 'ハイライトを削除しました。',
  'reader.annotations.highlightAndNoteDeleted': 'ハイライトとメモを削除しました。',
  'reader.annotations.highlightSaved': 'ハイライトを保存しました。',
  'reader.annotations.highlightAndNoteSaved': 'ハイライトとメモを保存しました。',
  'reader.annotations.highlightSavedTruncated':
    'ハイライトを保存しました（{max} 文字で省略されました）。',
  'reader.annotations.highlightAndNoteSavedTruncated':
    'ハイライトとメモを保存しました（{max} 文字で省略されました）。',
  'reader.annotations.limitReached':
    '1 冊につき最大 {max} 件のハイライトを保存できます。追加するには既存のハイライトを削除してください。',
  'reader.annotations.selectionCopied': '選択テキストをコピーしました。',
  'reader.annotations.selectionCopyFailed': '選択テキストをコピーできませんでした。',
  'reader.annotations.markdownCopied': 'Markdown をコピーしました。',
  'reader.annotations.savedMarkdown': 'Markdown を {filename} として保存しました。',
  'reader.annotations.savedToDocuments': 'ドキュメントに {filename} として保存しました。',
  'reader.annotations.copyFallback': '下の欄から Markdown をコピーしてください。',
  'reader.annotations.markdownHeading': '{title} のメモ',
  'reader.annotations.markdownAuthor': '著者: {author}',
  'reader.annotations.markdownSeries': 'シリーズ: {series}',

  // Reader sync & errors
  'reader.sync.confirmTitle': 'Kavita の最新位置へ移動しますか？',
  'reader.sync.confirmDescription':
    'Kavita に別の読書位置が保存されています。リーダーをそこへ移動しますか？',
  'reader.sync.stayHere': 'ここにとどまる',
  'reader.sync.goToLatest': '最新位置へ移動',
  'reader.sync.synced': '読書進捗を同期しました。',
  'reader.sync.failed': '読書進捗を同期できませんでした。',
  'reader.sync.latestOpenFailed': 'Kavita の最新読書位置を開けませんでした。',
  'reader.error.unableToOpen': '書籍を開けません',
  'reader.error.readerProblem': 'リーダーのエラー',
  'reader.error.epubOpenFailed':
    'この EPUB を開けませんでした。ダウンロードが不完全か、ファイルが破損している可能性があります。',
  'reader.error.epubOpenTimedOut': 'この EPUB を開く処理がタイムアウトしました。',
  'reader.error.epubStartupDisplayFailed': 'この EPUB の最初のページの表示を完了できませんでした。',
  'reader.error.epubXmlParseFailed':
    'XHTML マークアップが無効なため、この章を表示できませんでした。',
  'reader.error.epubSecurityVerificationFailed':
    '安全性検証に失敗したため、この章を表示できませんでした。',
  'reader.error.epubRetryFailed': '再ダウンロード後も EPUB を開けませんでした。',
  'reader.error.retryingDownload': 'ダウンロード再試行中…',
  'reader.error.retryDownload': 'ダウンロードを再試行',
  'reader.error.savedLocationUnavailable':
    'この保存位置は現在の EPUB では利用できなくなっています。',
  'reader.error.previousLocationUnavailable':
    '前の読書位置は現在の EPUB では利用できなくなっています。',
  'reader.error.pageDisplayFailed':
    'このページを表示できませんでした。書籍を開き直してみてください。',

  // Reader illustration viewer
  'reader.imageViewer.title': '挿絵ビューアー',
  'reader.imageViewer.closeAriaLabel': '挿絵ビューアーを閉じる',
  'reader.imageViewer.zoomOut': '縮小',
  'reader.imageViewer.zoomIn': '拡大',
  'reader.imageViewer.fit': '全体表示',
  'reader.imageViewer.fitAriaLabel': '挿絵を画面に合わせて表示',
  'reader.imageViewer.actualSize': '100%',
  'reader.imageViewer.actualSizeAriaLabel': '挿絵を 100% の原寸で表示',
  'reader.imageViewer.paper': '紙面',
  'reader.imageViewer.paperAriaLabel': '紙面の明るい背景を透過挿絵に表示',
  'reader.imageViewer.zoomLevel': '{percent}%',
  'reader.imageViewer.panLeft': '左へ移動',
  'reader.imageViewer.panUp': '上へ移動',
  'reader.imageViewer.panDown': '下へ移動',
  'reader.imageViewer.panRight': '右へ移動',
  'reader.imageViewer.canvasAriaLabel': '操作可能な挿絵キャンバス',
  'reader.imageViewer.captionAriaLabel': '挿絵のキャプション',
  'reader.imageViewer.keyboardHelp':
    '挿絵キャンバスにフォーカスがあるときはプラス・マイナスキー、またはボタンで拡大縮小し、拡大時は矢印キー・移動ボタン・ドラッグで移動、Escape キーで閉じます。',
  'reader.imageViewer.illustrationAlt': '書籍の挿絵',

  // Book accessibility labels
  'bookLabels.byAuthor': '著者 {author}',
  'bookLabels.removedFromServer': 'サーバーから削除済み',
  'bookLabels.updateAvailable': '更新あり',
  'bookLabels.cancelDownloadFor': '{title} のダウンロードをキャンセル',
  'bookLabels.downloadProgressFor': '{title} のダウンロード進捗',
  'bookLabels.downloadInProgress': 'ダウンロード中',
  'bookLabels.percentDownloaded': '{percent}% ダウンロード済み',
  'bookLabels.openBook': '{title} を開く',
  'bookLabels.downloadedForOffline': 'オフライン読書用にダウンロード済み',
  'bookLabels.percentComplete': '{percent}% 完了',
  'bookLabels.bookActionsFor': '{title} の書籍操作',

  // Server continuity confirmation dialogs
  'continuity.differentAccount.title': 'このアカウント用にローカルライブラリをリセットしますか？',
  'continuity.differentAccount.body':
    'この認証情報は別の Kavita アカウントのものです。リセットすると、保存済みの書籍、ダウンロード、しおり、ハイライト、メモ、未同期の読書進捗がこの端末から消去されます。',
  'continuity.incompatibleLibraries.title':
    'このサーバー用にローカルライブラリをリセットしますか？',
  'continuity.incompatibleLibraries.body':
    'このサーバーの書籍ライブラリは保存済みのライブラリと一致しません。リセットすると、保存済みの書籍、ダウンロード、しおり、ハイライト、メモ、未同期の読書進捗がこの端末から消去されます。',
  'continuity.unverified.title':
    '保存済みのライブラリを保持しますか、ローカルデータをリセットしますか？',
  'continuity.unverified.body':
    'この接続が同じ Kavita アカウントを使用しているか自動で確認できませんでした。同じアカウントの場合は保存済みのライブラリを保持し、アカウントを切り替える場合はローカルデータをリセットしてください。',
  'continuity.crossOriginVerified.body':
    'サーバーのオリジンを {previousOrigin} から {nextOrigin} に変更する際、Kavita アカウント {username} を確認しました。両方のアドレスが同じ Kavita サーバーを指している場合は保存済みのライブラリを保持し、別のサーバーの場合はローカルデータをリセットしてください。',
  'continuity.confirmReset.title': 'ローカルデータのリセットを確認しますか？',
  'continuity.confirmReset.body':
    'リセットすると、新しいライブラリを読み込む前に、この端末からローカルの書籍、ダウンロード、しおり、ハイライト、メモ、未同期の読書進捗が完全に削除されます。この操作は元に戻せません。',
  'continuity.gateDismissed.banner':
    'このサーバー接続を確認するまで、オンラインの書籍、表紙の読み込み、進捗の同期は一時停止されたままになります。ダウンロード済みの書籍は引き続き利用できます。',
  'continuity.gateDismissed.reviewAction': '接続を確認',
  'continuity.keepAction': '保存済みのライブラリを保持',
  'continuity.keepingAction': '保持しています…',
  'continuity.resetAction': 'ローカルデータをリセット',
  'continuity.resettingAction': 'リセット中…',
  'continuity.detail.server': 'サーバー',
  'continuity.detail.account': 'Kavita アカウント',
  'continuity.detail.accountUnverified': '未確認',
  'continuity.detail.libraries': 'ライブラリ',
  'continuity.detail.localData': 'この端末のデータ',
  'continuity.detail.booksOne': '保存済み {count} 冊',
  'continuity.detail.booksOther': '保存済み {count} 冊',
  'continuity.detail.downloadsOne': 'ダウンロード {count} 件',
  'continuity.detail.downloadsOther': 'ダウンロード {count} 件',
  'continuity.detail.pendingSyncOne': '未同期 {count} 件',
  'continuity.detail.pendingSyncOther': '未同期 {count} 件',
  'notesBackup.scopeHeading': 'バックアップと復元の対象',
  'notesBackup.scopeNotesLabel': '読書メモと進捗',
  'notesBackup.scopeNotesHint': 'しおり、ハイライト、メモ、読書位置',
  'notesBackup.scopePreferencesLabel': 'リーダーとアプリの設定',
  'notesBackup.scopePreferencesHint': '文字・ハードウェア設定、テーマ、言語、ライブラリ表示',
  'notesBackup.restoredPreferencesOnly': 'リーダー設定とアプリ設定を復元しました。',
  'notesBackup.restoredBooksAndPreferencesOne':
    '{count} 冊、リーダー設定、アプリ設定を復元しました。',
  'notesBackup.restoredBooksAndPreferencesOther':
    '{count} 冊、リーダー設定、アプリ設定を復元しました。',
  'notesBackup.restoredBooksAndPreferencesWithSkippedOne':
    '{count} 冊、リーダー設定、アプリ設定を復元しました（未同期 {skipped} 件をスキップ）。',
  'notesBackup.restoredBooksAndPreferencesWithSkippedOther':
    '{count} 冊、リーダー設定、アプリ設定を復元しました（未同期 {skipped} 件をスキップ）。',
  'notesBackup.summaryPreferencesIncluded': 'リーダー設定とアプリ設定を復元しました。',
  'notesBackup.summaryPreferencesOnlyHeading': 'リーダーとアプリの設定を復元しました',
};
