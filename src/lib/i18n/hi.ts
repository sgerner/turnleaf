import type { PartialMessages } from './en';

export const hi: PartialMessages = {
  // Common actions
  'common.cancel': 'रद्द करें',
  'common.close': 'बंद करें',
  'common.save': 'सहेजें',
  'common.delete': 'हटाएं',
  'common.dismiss': 'बंद करें',
  'common.retry': 'पुनः प्रयास करें',
  'common.back': 'वापस',
  'common.light': 'हल्का',
  'common.dark': 'गहरा',
  'common.eink': 'ई-इंक',
  'common.opensInNewTab': '(नए टैब में खुलता है)',
  'confirm.errorFailed': 'यह क्रिया पूरी नहीं की जा सकी। पुनः प्रयास करें।',

  // App shell, startup & release banner
  'app.openingAriaLabel': 'Turnleaf खुल रहा है',
  'app.setupToolbarAriaLabel': 'सेटअप दिखावट और भाषा',
  'app.openingLibrary': 'आपकी लाइब्रेरी खुल रही है…',
  'app.startupErrorTitle': 'Turnleaf नहीं खोला जा सका',
  'app.updateAvailable': 'अपडेट उपलब्ध है',
  'app.updateFoundAtStartup': 'शुरू होते समय एक नया GitHub रिलीज़ मिला।',
  'app.updateFoundManual': 'एक नया GitHub रिलीज़ उपलब्ध है।',
  'app.downloadApk': 'APK डाउनलोड करें',
  'app.releaseNotes': 'रिलीज़ नोट्स',
  'app.releasePublishedOn': '{date} को प्रकाशित',
  'app.releaseApkSize': 'APK आकार {size} MB',
  'app.enterAuthKey': 'ऑथ कुंजी दर्ज करें',
  'app.resetLocalData': 'स्थानीय डेटा रीसेट करें',
  'app.resetting': 'रीसेट हो रहा है…',
  'app.resetLocalDataConfirm':
    'क्या स्थानीय डेटा रीसेट करें? इससे सहेजी गई पठन प्रगति, सेटिंग्स और सर्वर कॉन्फ़िगरेशन हट जाएंगे। मान्य डाउनलोड की गई EPUB फ़ाइलें इस डिवाइस पर बनी रहेंगी और लाइब्रेरी सिंक के बाद फिर से जुड़ जाएंगी।',
  'app.error.credentialReadFailed':
    'Turnleaf सहेजी गई Kavita कुंजी नहीं पढ़ सका। पुनः प्रयास करें या कुंजी फिर से दर्ज करें।',
  'app.error.databaseOpenFailed':
    'Turnleaf अपना स्थानीय डेटा नहीं खोल सका। पहले पुनः प्रयास करें; रीसेट अंतिम विकल्प है और इससे सहेजी गई पठन प्रगति व सेटिंग्स हट जाती हैं।',
  'app.error.databaseResetFailed':
    'स्थानीय डेटा रीसेट नहीं किया जा सका। आपकी डाउनलोड की गई EPUB फ़ाइलें सुरक्षित हैं; पुनः प्रयास करें या ऐप पुनः इंस्टॉल करें।',
  'app.error.notesRestoreFailed':
    'स्थानीय डेटा रीसेट हो गया, लेकिन Turnleaf आपके सहेजे गए बुकमार्क और नोट्स पुनर्स्थापित नहीं कर सका। नीचे बैकअप निर्यात या कॉपी करें, या उन्हें पुनर्स्थापित करने का पुनः प्रयास करें।',
  'app.salvagedHeldInMemory':
    'आपके बचाए गए बुकमार्क और नोट्स अभी भी मेमोरी में हैं। Turnleaf बंद करने से पहले बैकअप निर्यात या कॉपी करें, या उन्हें सहेजने का पुनः प्रयास करें।',
  'app.salvagedFoundBeforeReset':
    'पठनीय बुकमार्क या नोट्स मिले हैं और संभव होने पर सुरक्षित रखे जाएंगे। स्थानीय डेटा रीसेट करने से पहले बैकअप निर्यात करें।',

  // Onboarding & reconnect
  'onboarding.defaultLibraryName': 'पुस्तकें',
  'onboarding.titleReconnect': 'Kavita से पुनः जुड़ें',
  'onboarding.titleWelcomeLine1': 'आपकी पुस्तकें,',
  'onboarding.titleWelcomeLine2': 'हमेशा आपके पास।',
  'onboarding.subtitleReconnectNewAddress':
    'अपनी सहेजी गई लाइब्रेरी को फिर से खोलने के लिए नीचे दिए गए सर्वर पते के लिए नई ऑथ कुंजी दर्ज करें।',
  'onboarding.subtitleReconnectSaved':
    'अपनी सहेजी गई लाइब्रेरी को फिर से खोलने के लिए {baseUrl} हेतु नई ऑथ कुंजी दर्ज करें।',
  'onboarding.subtitleWelcome':
    'सीधे Kavita से जुड़ें। EPUB पुस्तकें डाउनलोड करें और सभी डिवाइस पर अपनी पठन स्थिति सहेजें।',
  'onboarding.serverAddressLabel': 'Kavita सर्वर पता',
  'onboarding.newServerAddressLabel': 'नया Kavita सर्वर पता',
  'onboarding.allowHttp':
    'सादा HTTP की अनुमति दें। इस नेटवर्क पर कोई भी आपका पठन ट्रैफ़िक और ऑथ कुंजी देख सकता है।',
  'onboarding.useSavedAddress': 'सहेजा गया पता उपयोग करें',
  'onboarding.changeServerAddress': 'सर्वर पता बदलें',
  'onboarding.changeAddressNote':
    'इसका उपयोग तभी करें जब नया पता उसी Kavita सर्वर और लाइब्रेरी तक जाता हो।',
  'onboarding.authKeyLabel': 'ऑथ कुंजी',
  'onboarding.showKey': 'कुंजी दिखाएं',
  'onboarding.hideKey': 'कुंजी छिपाएं',
  'onboarding.authKeyHelp':
    'कुंजी लीक होने पर सर्वर जोखिम सीमित करने के लिए इसे Kavita में एक समर्पित गैर-प्रशासक खाते के लिए बनाएं। आप लाइब्रेरी दृश्य के भीतर पुस्तक और लाइट नॉवेल लाइब्रेरी के बीच स्विच कर सकते हैं।',
  'onboarding.libraryNameLabel': 'लाइब्रेरी का नाम',
  'onboarding.optional': 'वैकल्पिक',
  'onboarding.testingConnection': 'कनेक्शन की जांच हो रही है…',
  'onboarding.connectButton': 'Kavita से जुड़ें',
  'onboarding.reconnectButton': 'Kavita से पुनः जुड़ें',
  'onboarding.gettingStartedTitle': 'शुरुआत करें',
  'onboarding.step1Lead': '1. जुड़ें।',
  'onboarding.step1Body': 'Turnleaf सहेजने से पहले पते और कुंजी की जांच करता है।',
  'onboarding.step2Lead': '2. डाउनलोड करें।',
  'onboarding.step2Body': 'EPUB को ऑफ़लाइन उपलब्ध रखने के लिए पुस्तक का डाउनलोड विकल्प उपयोग करें।',
  'onboarding.step3Lead': '3. जारी रखें।',
  'onboarding.step3Body':
    'आपकी पठन स्थिति स्थानीय रूप से सहेजी जाती है और Kavita उपलब्ध होने पर सिंक हो सकती है।',
  'onboarding.error.acceptHttp': 'पुष्टि करें कि आप बिना एन्क्रिप्शन वाले HTTP कनेक्शन को स्वीकार करते हैं।',
  'onboarding.error.missingAuthKey': 'Kavita ऑथ कुंजी दर्ज करें।',
  'onboarding.error.noBookLibraries':
    'इस खाते में कोई पुस्तक या लाइट नॉवेल लाइब्रेरी नहीं है। अन्य मीडिया प्रकार समर्थित नहीं हैं।',
  'onboarding.error.apiNotFound404':
    'इस पते पर Kavita API नहीं मिला (404)। सर्वर पता या रिवर्स-प्रॉक्सी सबपाथ जांचें, या अपना Kavita OPDS URL पेस्ट करें।',
  'onboarding.error.reconnectSaveFailed':
    'नया पता सफलतापूर्वक जांच लिया गया, लेकिन स्थानीय सेटअप सहेजा नहीं जा सका। सहेजा गया कनेक्शन और कुंजी सुरक्षित हैं; पुनः जुड़ने का प्रयास करें।',
  'onboarding.error.reconnectCleanupFailed':
    'नया पता सफलतापूर्वक जांच लिया गया, लेकिन स्थानीय सेटअप सहेजा नहीं जा सका और नई ऑथ कुंजी साफ नहीं हो सकी। सहेजा गया कनेक्शन सुरक्षित है; पुनः प्रयास करें।',
  'onboarding.error.setupSaveFailed':
    'कनेक्शन सफल रहा, लेकिन स्थानीय सेटअप सहेजा नहीं जा सका। कोई ऑथ कुंजी नहीं रखी गई; पुनः प्रयास करें।',
  'onboarding.error.setupCleanupFailed':
    'कनेक्शन सफल रहा, लेकिन स्थानीय सेटअप सहेजा नहीं जा सका और ऑथ कुंजी साफ नहीं हो सकी। सेटअप पुनः करें या सेटिंग्स से सर्वर हटाएं।',
  'onboarding.error.setupFailed': 'Turnleaf सेटअप पूरा नहीं कर सका।',
  'onboarding.error.invalidServerUrl': 'एक मान्य HTTP या HTTPS Kavita सर्वर URL दर्ज करें।',
  'onboarding.error.credentialSaveFailed': 'Turnleaf सुरक्षित स्टोरेज में Kavita ऑथ कुंजी सहेज नहीं सका।',
  'kavita.error.authRejected': 'Kavita ने इस ऑथ कुंजी को अस्वीकार कर दिया।',
  'kavita.error.network': 'Kavita सर्वर से संपर्क नहीं हो सका। पता और अपना नेटवर्क कनेक्शन जांचें।',
  'kavita.error.serverStatus': 'Kavita ने HTTP {status} लौटाया।',
  'kavita.error.server': 'Kavita ने सर्वर त्रुटि लौटाई।',
  'kavita.error.invalidResponse': 'Kavita ने अनपेक्षित प्रतिक्रिया लौटाई।',
  'kavita.error.redirectHttpsToHttp':
    'Kavita ने HTTPS से असुरक्षित HTTP पर रीडायरेक्ट किया। सर्वर की प्रॉक्सी कॉन्फ़िगरेशन जांचें।',
  'kavita.error.redirectHttpToHttps':
    'Kavita ने HTTP से HTTPS पर रीडायरेक्ट किया। सहेजे गए पते को उसके अंतिम HTTPS पते पर अपडेट करें।',
  'kavita.error.redirectDifferentServer':
    'Kavita ने किसी अन्य सर्वर पर रीडायरेक्ट किया। सहेजे गए पते को उसके अंतिम पते पर अपडेट करें।',
  'kavita.error.redirectOpaque':
    'Kavita ने रीडायरेक्ट किया, लेकिन ब्राउज़र गंतव्य को सुरक्षित रूप से सत्यापित नहीं कर सका। सहेजे गए पते को Kavita के अंतिम पते पर अपडेट करें।',
  'kavita.error.redirectUnsupportedStatus':
    'Kavita ने एक ऐसा रीडायरेक्ट प्रकार लौटाया जिसका Turnleaf अनुसरण नहीं कर सकता। सहेजे गए पते को अंतिम API पते पर अपडेट करें।',
  'kavita.error.redirectMissingLocation': 'Kavita ने बिना गंतव्य पते के रीडायरेक्ट किया।',
  'kavita.error.redirectInvalidLocation': 'Kavita ने अमान्य रीडायरेक्ट पता लौटाया।',
  'kavita.error.redirectPostMethodChanged':
    'Kavita ने POST अनुरोध को ऐसी स्थिति के साथ रीडायरेक्ट किया जो उसकी विधि बदल देती है। सहेजे गए पते को अंतिम API पते पर अपडेट करें।',
  'kavita.error.redirectTooMany': 'Kavita ने बहुत अधिक बार रीडायरेक्ट किया। सहेजा गया सर्वर पता जांचें।',
  'kavita.error.redirectLoop': 'Kavita ने लूप में रीडायरेक्ट किया। सहेजा गया सर्वर पता जांचें।',

  // Diagnostics panel
  'diagnostics.title': 'निदान (डायग्नोस्टिक्स)',
  'diagnostics.compactTitle': 'निदान ({count})',
  'diagnostics.compactNote': 'इसमें सर्वर पता, ऑथ कुंजी और पुस्तक शीर्षक शामिल नहीं हैं।',
  'diagnostics.description':
    'हाल के स्टार्टअप, कनेक्शन और पुस्तक डाउनलोड विवरण कॉपी या डाउनलोड करें। लॉग में API रूट, HTTP स्थिति और त्रुटि श्रेणियां शामिल होती हैं और यह आपके मिटाने तक ऐप के निजी स्टोरेज में रहता है। साझा करने से पहले जांचें।',
  'diagnostics.copy': 'निदान कॉपी करें',
  'diagnostics.download': 'लॉग डाउनलोड करें',
  'diagnostics.view': 'निदान देखें',
  'diagnostics.hide': 'निदान छिपाएं',
  'diagnostics.clear': 'निदान साफ करें',
  'diagnostics.manualCopyHint':
    'यदि कॉपी या डाउनलोड उपलब्ध नहीं है, तो नीचे पूरा टेक्स्ट चुनें और मैन्युअल रूप से कॉपी करें।',
  'diagnostics.logAriaLabel': 'Turnleaf निदान लॉग',
  'diagnostics.selectAll': 'सभी टेक्स्ट चुनें',
  'diagnostics.copied': 'निदान कॉपी हो गया। साझा करने से पहले जांचें।',
  'diagnostics.copyUnavailable':
    'यहां कॉपी उपलब्ध नहीं है। चुनने और कॉपी करने के लिए नीचे लॉग खोलें, या इसे डाउनलोड करें।',
  'diagnostics.savedToDocuments': 'दस्तावेज़ में {filename} के रूप में सहेजा गया। साझा करने से पहले जांचें।',
  'diagnostics.downloadReviewHint':
    'साझा करने से पहले लॉग जांचें। यदि फ़ाइल डाउनलोड नहीं हुई, तो नीचे चुनें और कॉपी करें।',
  'diagnostics.downloadUnavailable':
    'यहां डाउनलोड उपलब्ध नहीं है। लॉग मैन्युअल कॉपी करने के लिए नीचे सभी टेक्स्ट चुनें।',
  'diagnostics.cleared': 'निदान साफ किया गया।',

  // Library header, search, filters & views
  'library.skipToBooks': 'लाइब्रेरी की पुस्तकों पर जाएं',
  'library.openingReader': 'रीडर खुल रहा है…',
  'library.readerLoadError': 'Turnleaf रीडर लोड नहीं कर सका। पुनः प्रयास करने के लिए ऐप रीलोड करें।',
  'library.backToLibrary': 'लाइब्रेरी पर वापस जाएं',
  'library.refreshing': 'लाइब्रेरी रीफ़्रेश हो रही है',
  'library.booksCount': '{total} में से {visible} पुस्तकें',
  'library.booksCountSentence': '{total} में से {visible} पुस्तकें।',
  'library.openSettingsAriaLabel': 'सेटिंग्स खोलें',
  'library.settingsTitle': 'सेटिंग्स',
  'library.refreshLibraryAriaLabel': 'लाइब्रेरी रीफ़्रेश करें',
  'library.refreshTitle': 'रीफ़्रेश करें',
  'library.continueReadingNextVolume': 'पढ़ना जारी रखें · अगला खंड',
  'library.downloadToResumeSuffix': '· जारी रखने के लिए डाउनलोड करें',
  'library.continueReading': 'पढ़ना जारी रखें',
  'library.unknownAuthor': 'अज्ञात लेखक',
  'library.complete': 'पूर्ण',
  'library.completeRemovedFromServer': 'पूर्ण, सर्वर से हटाया गया',
  'library.searchLabel': 'अपनी लाइब्रेरी खोजें',
  'library.searchPlaceholder': 'पुस्तकें या लेखक खोजें',
  'library.clearSearch': 'खोज साफ करें',
  'library.filtersAriaLabel': 'लाइब्रेरी फ़िल्टर',
  'library.downloadedShort': 'डाउनलोड की गई',
  'library.downloadedOnly': 'केवल डाउनलोड की गई',
  'library.hideDoneShort': 'पढ़ी छिपाएं',
  'library.hideCompleted': 'पूर्ण छिपाएं',
  'library.showFilters': 'लाइब्रेरी फ़िल्टर दिखाएं',
  'library.hideFilters': 'लाइब्रेरी फ़िल्टर छिपाएं',
  'library.moreFiltersTooltip': 'अधिक फ़िल्टर और क्रमबद्धता',
  'library.clearFiltersAriaLabel': 'लाइब्रेरी फ़िल्टर साफ करें',
  'library.clearFiltersTooltip': 'फ़िल्टर साफ करें',
  'library.moreFiltersTitle': 'अधिक फ़िल्टर',
  'library.filtersActive': 'फ़िल्टर सक्रिय',
  'library.sortOrder': 'क्रमबद्धता',
  'library.sortTitle': 'शीर्षक',
  'library.sortAuthor': 'लेखक',
  'library.sortRecent': 'हाल ही में पढ़ी गई',
  'library.sortAdded': 'हाल ही में जोड़ी गई',
  'library.sortSequence': 'पठन सूची क्रम',
  'library.shelvesAriaLabel': 'लाइब्रेरी शेल्फ़',
  'library.shelfAll': 'सभी पुस्तकें',
  'library.shelfWantToRead': 'पढ़ना चाहते हैं',
  'library.shelfReadingListLabel': 'सूची: {title}',
  'library.shelfCollectionLabel': 'संग्रह: {title}',
  'library.fallbackLibraryName': 'लाइब्रेरी {id}',
  'library.author': 'लेखक',
  'library.allAuthors': 'सभी लेखक',
  'library.series': 'श्रृंखला',
  'library.allSeries': 'सभी श्रृंखलाएं',
  'library.activeAuthorChip': 'लेखक: {author}',
  'library.clearAuthorChipAriaLabel': 'लेखक: {author}, फ़िल्टर साफ करें',
  'library.activeSeriesChip': 'श्रृंखला: {series}',
  'library.clearSeriesChipAriaLabel': 'श्रृंखला: {series}, फ़िल्टर साफ करें',
  'library.clearFilterValue': '{label} फ़िल्टर साफ करें',
  'library.filterSelectedAnnouncement': '{label}: {value}',
  'library.filterMatchesShown': '{shown} विकल्प उपलब्ध हैं।',
  'library.filterNoMatches': 'कोई मेल खाता विकल्प नहीं।',
  'library.activeFiltersAriaLabel': 'सक्रिय फ़िल्टर',
  'library.activeFiltersCountNone': 'कोई सक्रिय फ़िल्टर नहीं।',
  'library.activeFiltersCountOne': '{count} सक्रिय फ़िल्टर।',
  'library.activeFiltersCountOther': '{count} सक्रिय फ़िल्टर।',
  'library.chipShelf': 'शेल्फ़: {shelf}',
  'library.removeShelfFilter': 'शेल्फ़ फ़िल्टर हटाएं: {shelf}',
  'library.chipSort': 'क्रम: {sort}',
  'library.removeSortFilter': 'क्रम हटाएं: {sort}',
  'library.chipAuthor': 'लेखक: {author}',
  'library.removeAuthorFilter': 'लेखक फ़िल्टर हटाएं: {author}',
  'library.chipSeries': 'श्रृंखला: {series}',
  'library.removeSeriesFilter': 'श्रृंखला फ़िल्टर हटाएं: {series}',
  'library.viewAriaLabel': 'लाइब्रेरी दृश्य',
  'library.viewGrid': 'ग्रिड',
  'library.viewList': 'सूची',
  'library.booksSectionAriaLabel': 'पुस्तकें',
  'library.removedFromServer': 'सर्वर से हटाया गया',
  'library.updateAvailable': 'अपडेट उपलब्ध',
  'library.unavailableSavedOffline': 'Kavita पर उपलब्ध नहीं · ऑफ़लाइन सहेजा गया',
  'library.unavailableNotesSaved': 'Kavita पर उपलब्ध नहीं · नोट्स सहेजे गए',
  'library.readingProgressFor': '{title} की पठन प्रगति',
  'library.percentComplete': '{percent}% पूर्ण',
  'library.moreActions': 'अधिक क्रियाएं',

  // Library states & banners
  'library.openingSavedLibrary': 'सहेजी गई लाइब्रेरी खुल रही है…',
  'library.noEpubBooks': 'कोई EPUB पुस्तक नहीं मिली।',
  'library.refreshingButton': 'रीफ़्रेश हो रहा है…',
  'library.refreshLibraryButton': 'लाइब्रेरी रीफ़्रेश करें',
  'library.noBooksMatch': 'आपकी खोज से कोई पुस्तक मेल नहीं खाती।',
  'library.noBooksInShelf': '{shelf} में कोई पुस्तक नहीं है।',
  'library.noBooksMatchFilters': 'सक्रिय फ़िल्टर से कोई पुस्तक मेल नहीं खाती: {filters}।',
  'library.showAllBooks': 'सभी पुस्तकें दिखाएं',
  'library.clearActiveFilters': 'फ़िल्टर साफ करें',
  'library.clearSearchAndFilters': 'खोज और फ़िल्टर साफ करें',
  'library.openingDownloadedBook': 'डाउनलोड की गई पुस्तक खुल रही है…',
  'library.openOffline': 'ऑफ़लाइन खोलें',
  'library.downloadProgressFallback': 'पुस्तक डाउनलोड प्रगति',
  'library.cleaningUp': 'सफाई हो रही है…',
  'library.retryCleanup': 'सफाई पुनः प्रयास करें',
  'library.retryDownload': 'डाउनलोड पुनः प्रयास करें',
  'library.syncFailedOne': '{count} पठन प्रगति अपडेट विफल रहा और कतार में है।',
  'library.syncFailedOther': '{count} पठन प्रगति अपडेट विफल रहे और कतार में हैं।',
  'library.syncPendingOne': '{count} पठन प्रगति अपडेट सिंक की प्रतीक्षा में है।',
  'library.syncPendingOther': '{count} पठन प्रगति अपडेट सिंक की प्रतीक्षा में हैं।',
  'library.lastError': 'अंतिम त्रुटि: {error}',
  'library.syncErrorHint': 'अपना Kavita कनेक्शन जांचें या निदान कॉपी करने के लिए सेटिंग्स खोलें।',
  'library.retrying': 'पुनः प्रयास हो रहा है…',
  'library.retrySync': 'सिंक पुनः प्रयास करें',

  // Library status & error messages
  'library.msg.offlineShowingSaved': 'नेटवर्क कनेक्शन नहीं है। आपकी सहेजी गई लाइब्रेरी दिखाई जा रही है।',
  'library.msg.offlineConnectToLoad': 'नेटवर्क कनेक्शन नहीं है। लाइब्रेरी लोड करने के लिए Kavita से जुड़ें।',
  'library.msg.showingSaved': 'आपकी सहेजी गई लाइब्रेरी दिखाई जा रही है।',
  'library.msg.noSavedBooksYet': 'अभी कोई सहेजी गई पुस्तक उपलब्ध नहीं है।',
  'library.msg.syncOffline': 'ऑफ़लाइन। Kavita उपलब्ध होने पर पठन प्रगति पुनः सिंक होगी।',
  'library.msg.progressSynced': 'पठन प्रगति सिंक हो गई।',
  'library.msg.syncAuthRejected':
    'Kavita ने सहेजी गई ऑथ कुंजी अस्वीकार कर दी। प्रगति सिंक करने के लिए सेटिंग्स में इसे अपडेट करें।',
  'library.msg.syncWaiting': 'कुछ पठन प्रगति सिंक की प्रतीक्षा में है। Kavita उपलब्ध होने पर पुनः प्रयास करें।',
  'library.msg.bookReadyOffline': '{title} ऑफ़लाइन पढ़ने के लिए तैयार है।',
  'library.msg.refreshedCanRetry': 'लाइब्रेरी स्थिति रीफ़्रेश हो गई। आप डाउनलोड पुनः प्रयास कर सकते हैं।',
  'library.msg.incompleteDetails':
    'Kavita ने कुछ अधूरे विवरण लौटाए। उपलब्ध पुस्तकें अपडेट हो गईं और पहले सहेजी गई प्रविष्टियां सुरक्षित रखी गईं। यदि पुस्तकें गायब हैं तो निदान कॉपी करने के लिए सेटिंग्स खोलें।',
  'library.msg.refreshAuthRejected':
    'Kavita ने सहेजी गई ऑथ कुंजी अस्वीकार कर दी। सेटिंग्स में इसे अपडेट करें। {savedBooks}',
  'library.msg.refreshInvalidUrl':
    'सहेजा गया Kavita सर्वर URL अमान्य है। सेटिंग्स में इसे अपडेट करें। {savedBooks}',
  'library.msg.refreshNetworkFailed': 'Kavita सर्वर से संपर्क नहीं हो सका। {savedBooks}',
  'library.msg.refreshHttpStatus': 'रीफ़्रेश करते समय Kavita ने HTTP {status} लौटाया। {savedBooks}',
  'library.msg.refreshInvalidResponse':
    'Kavita ने अनपेक्षित कैटलॉग प्रतिक्रिया लौटाई। निदान कॉपी करने के लिए सेटिंग्स खोलें। {savedBooks}',
  'library.msg.refreshFailed': 'Kavita लाइब्रेरी रीफ़्रेश नहीं हो सकी। {savedBooks}',
  'library.msg.downloadBusy': 'एक पुस्तक पहले से डाउनलोड या साफ हो रही है। इसके पूरा होने के बाद प्रयास करें।',
  'library.msg.downloadOffline': 'नेटवर्क कनेक्शन नहीं है। इस पुस्तक को डाउनलोड करने के लिए Kavita से जुड़ें।',
  'library.msg.downloadCancelled': '{title} का डाउनलोड रद्द किया गया।',
  'library.msg.downloadingBook': '{title} डाउनलोड हो रही है…',
  'library.msg.downloadAuthRejected':
    'Kavita ने इस डाउनलोड के लिए प्रमाणीकरण अस्वीकार कर दिया। अपनी API कुंजी जांचें।',
  'library.msg.downloadDenied': 'Kavita ने डाउनलोड अस्वीकार कर दिया। अपने खाते की डाउनलोड अनुमतियां जांचें।',
  'library.msg.downloadInvalidUrl': 'Kavita डाउनलोड URL अमान्य है।',
  'library.msg.downloadHttpStatus': 'डाउनलोड के दौरान Kavita ने HTTP {status} लौटाया।',
  'library.msg.downloadConnectionFailed':
    'Turnleaf इस पुस्तक को डाउनलोड करने के लिए Kavita से जुड़ नहीं सका।',
  'library.msg.downloadInvalidResponse': 'डाउनलोड के दौरान Kavita ने अनपेक्षित प्रतिक्रिया लौटाई।',
  'library.msg.downloadValidationFailed': 'डाउनलोड की गई फ़ाइल एक मान्य EPUB संग्रह नहीं है।',
  'library.msg.downloadTransferFailed': 'फ़ाइल स्थानांतरण विफल रहा।',
  'library.msg.downloadSaveFailed': 'Turnleaf इस डिवाइस पर पुस्तक सहेज नहीं सका।',
  'library.msg.downloadCleanupFailed':
    'Turnleaf पुस्तक सहेज नहीं सका और न ही स्थानीय फ़ाइल हटा सका। सफाई पुनः प्रयास करें।',
  'library.msg.downloadStatusUnconfirmed':
    'डाउनलोड पूरा हो गया, लेकिन इसकी सहेजी गई स्थिति की जांच नहीं हो सकी। पुनः प्रयास से पहले रीफ़्रेश करें।',
  'library.msg.openSettingsForDiagnostics': 'निदान कॉपी करने के लिए सेटिंग्स खोलें।',
  'library.msg.removingLeftover': 'बची हुई स्थानीय फ़ाइल हटाई जा रही है…',
  'library.msg.leftoverRemoved': 'बची हुई स्थानीय फ़ाइल हटा दी गई। आप डाउनलोड पुनः प्रयास कर सकते हैं।',
  'library.msg.leftoverRemoveFailed':
    'Turnleaf अभी भी स्थानीय फ़ाइल नहीं हटा सका। बाद में सफाई पुनः प्रयास करें।',
  'library.msg.removeBusy': 'पुस्तक हटाने से पहले वर्तमान डाउनलोड या सफाई पूरी होने की प्रतीक्षा करें।',
  'library.msg.storageError': 'स्टोरेज त्रुटि',
  'library.msg.removeStatusFailed':
    '{title} की फ़ाइल हटा दी गई, लेकिन Turnleaf इसकी सहेजी गई स्थिति अपडेट नहीं कर सका। फिर से हटाने का प्रयास करें।',
  'library.msg.removeFailed': '{title} को हटाया नहीं जा सका: {detail}',
  'library.msg.openReadFailed':
    'Turnleaf डाउनलोड की गई पुस्तक नहीं पढ़ सका। फ़ाइल सुरक्षित रखी गई है। इसे फिर से खोलने का प्रयास करें।',
  'library.msg.openProgressFailed':
    'Turnleaf सहेजी गई पठन स्थिति लोड नहीं कर सका। पुस्तक फिर से खोलने का प्रयास करें।',
  'library.msg.downloadedFileMissingOffline':
    'डाउनलोड की गई फ़ाइल गायब है। इसे फिर से डाउनलोड करने के लिए Kavita से जुड़ें।',
  'library.msg.downloadedFileMissing': 'डाउनलोड की गई फ़ाइल गायब है। इसे फिर से डाउनलोड करें।',
  'library.msg.savedPositionChangedReopen': 'सहेजी गई पठन स्थिति बदल गई। पुस्तक फिर से खोलें।',
  'library.msg.saveRemotePositionFailed':
    'Turnleaf Kavita की पठन स्थिति सहेज नहीं सका। पुस्तक फिर से खोलें।',
  'library.msg.bookUnavailableFromKavita': 'यह पुस्तक अभी Kavita से उपलब्ध नहीं है।',
  'library.msg.removedNotesRetained':
    '{title} अब Kavita पर उपलब्ध नहीं है, इसलिए इसका EPUB डाउनलोड नहीं किया जा सकता। स्थानीय बुकमार्क और नोट्स इस डिवाइस पर सहेजे रहते हैं।',
  'library.msg.couldNotDownloadBook': 'Turnleaf यह पुस्तक डाउनलोड नहीं कर सका।',
  'library.msg.kavitaUnavailableSavedHere': 'Kavita उपलब्ध नहीं है। आपकी पठन स्थिति यहां सहेजी गई है।',
  'library.msg.progressWaitingToUpload': 'पठन प्रगति यहां सहेजी गई है और अभी अपलोड की प्रतीक्षा में है।',
  'library.msg.newerPositionSavedHere':
    'यहां एक नई स्थिति सहेजी गई है। इसे अपलोड करने के लिए फिर से सिंक करें।',
  'library.msg.savedPositionChangedResync':
    'सहेजी गई पठन स्थिति बदल गई। पुनः प्रयास के लिए फिर से सिंक करें।',
  'library.msg.markedAsRead': '{title} को पढ़ा हुआ चिह्नित किया गया।',
  'library.msg.removedBook': '{title} को इस डिवाइस से हटा दिया गया।',
  'library.msg.removeAllConfirmOne': 'क्या इस डिवाइस से {count} डाउनलोड की गई पुस्तक हटाएं?',
  'library.msg.removeAllConfirmOther': 'क्या इस डिवाइस से {count} डाउनलोड की गई पुस्तकें हटाएं?',
  'library.msg.removedAllOne': '{count} डाउनलोड की गई पुस्तक हटाई गई। Kavita में कोई बदलाव नहीं हुआ।',
  'library.msg.removedAllOther': '{count} डाउनलोड की गई पुस्तकें हटाई गईं। Kavita में कोई बदलाव नहीं हुआ।',
  'library.msg.removedPartialOne':
    '{succeeded} डाउनलोड हटाया गया; {failed} हटाए नहीं जा सके ({names})। पुनः प्रयास करें।',
  'library.msg.removedPartialOther':
    '{succeeded} डाउनलोड हटाए गए; {failed} हटाए नहीं जा सके ({names})। पुनः प्रयास करें।',
  'library.msg.removeAllCleanupFailed':
    'सभी स्थानीय पुस्तक फ़ाइलें साफ नहीं की जा सकीं: {detail}। पुनः प्रयास करें।',
  'library.msg.coverCacheCleared': 'कवर कैश साफ किया गया।',
  'library.msg.apiKeyUpdated': 'API कुंजी अपडेट हो गई।',
  'library.msg.serverAddressUpdated': 'सर्वर पता अपडेट हो गया।',
  'library.msg.previousAuthKeyRemoved': 'इस डिवाइस से पुरानी ऑथ कुंजी हटा दी गई।',
  'library.msg.serverRemoved': 'सर्वर हटा दिया गया। लाइब्रेरी ब्राउज़ करने के लिए इसे फिर से जोड़ें।',
  'library.msg.serverRemovedLeftoverFiles':
    'सर्वर हटा दिया गया। कुछ डाउनलोड की गई EPUB फ़ाइलें डिवाइस स्टोरेज पर रह गईं।',
  'library.msg.unavailableExportNotes':
    '{title} अब Kavita पर उपलब्ध नहीं है। पुस्तक क्रियाओं से अपने सहेजे गए बुकमार्क और नोट्स निर्यात करें।',
  'library.msg.unavailableNoNotes': '{title} अब Kavita पर उपलब्ध नहीं है।',

  // Book actions modal
  'bookActions.eyebrow': 'पुस्तक क्रियाएं',
  'bookActions.closeAriaLabel': 'पुस्तक क्रियाएं बंद करें',
  'bookActions.removedWarning':
    'सर्वर से हटाया गया। इस डाउनलोड को हटाने से आपकी स्थानीय प्रति हट जाएगी और इसे Kavita से दोबारा डाउनलोड नहीं किया जा सकेगा।',
  'bookActions.removedWarningRetainedNotes':
    'सर्वर से हटाया गया। आपका स्थानीय डाउनलोड हटा दिया गया है और इसे Kavita से दोबारा डाउनलोड नहीं किया जा सकता। सहेजे गए बुकमार्क और नोट्स नीचे से अभी भी निर्यात किए जा सकते हैं।',
  'bookActions.removedNotesWarning':
    'सर्वर से हटाया गया। स्थानीय बुकमार्क, नोट्स और पठन इतिहास इस डिवाइस पर सहेजे रहते हैं, और इसे Kavita से दोबारा डाउनलोड नहीं किया जा सकेगा।',
  'bookActions.outdatedWarning':
    'Kavita पर इस पुस्तक का अपडेटेड EPUB उपलब्ध है। अपडेट करने तक आपकी वर्तमान ऑफ़लाइन प्रति पढ़ने योग्य रहेगी।',
  'bookActions.openBook': 'पुस्तक खोलें',
  'bookActions.downloadAndOpen': 'डाउनलोड करें और खोलें',
  'bookActions.updateDownload': 'डाउनलोड अपडेट करें',
  'bookActions.downloadForOffline': 'ऑफ़लाइन पढ़ने के लिए डाउनलोड करें',
  'bookActions.exportNotesMarkdown': 'नोट्स निर्यात करें (Markdown)',
  'bookActions.exportNotesJson': 'नोट्स निर्यात करें (JSON)',
  'bookActions.copyNotes': 'नोट्स कॉपी करें',
  'bookActions.savedOnThisDevice': 'इस डिवाइस पर सहेजा गया',
  'bookActions.syncFurthestRead': 'सबसे आगे की पठन स्थिति सिंक करें',
  'bookActions.filterBySeries': 'श्रृंखला के अनुसार फ़िल्टर करें: {series}',
  'bookActions.filterByAuthor': 'लेखक के अनुसार फ़िल्टर करें: {author}',
  'bookActions.markAsRead': 'पढ़ा हुआ चिह्नित करें',
  'bookActions.removeDownload': 'डाउनलोड हटाएं',

  // Library destructive action confirmations
  'library.confirm.markDoneTitle': 'क्या “{title}” को पढ़ा हुआ चिह्नित करें?',
  'library.confirm.markDoneReplaceProgressHideOn':
    'यह आपकी सहेजी गई पठन स्थिति ({percent}% पूर्ण) को 100% पूर्ण से बदल देता है और 100% प्रगति Kavita से सिंक करता है। “पूर्ण छिपाएं” सक्रिय है, इसलिए यह पुस्तक वर्तमान लाइब्रेरी दृश्य से छिप जाएगी।',
  'library.confirm.markDoneReplaceProgressHideOff':
    'यह आपकी सहेजी गई पठन स्थिति ({percent}% पूर्ण) को 100% पूर्ण से बदल देता है और 100% प्रगति Kavita से सिंक करता है। “पूर्ण छिपाएं” बंद है, इसलिए यह पुस्तक आपकी लाइब्रेरी में दिखाई देती रहेगी।',
  'library.confirm.markDoneOverwriteProgressHideOn':
    'यह किसी भी सहेजी गई पठन स्थिति को 100% पूर्ण से अधिलेखित करता है और 100% प्रगति Kavita से सिंक करता है। “पूर्ण छिपाएं” सक्रिय है, इसलिए यह पुस्तक वर्तमान लाइब्रेरी दृश्य से छिप जाएगी।',
  'library.confirm.markDoneOverwriteProgressHideOff':
    'यह किसी भी सहेजी गई पठन स्थिति को 100% पूर्ण से अधिलेखित करता है और 100% प्रगति Kavita से सिंक करता है। “पूर्ण छिपाएं” बंद है, इसलिए यह पुस्तक आपकी लाइब्रेरी में दिखाई देती रहेगी।',
  'library.confirm.removePermanentTitle': 'क्या “{title}” को स्थायी रूप से हटाएं?',
  'library.confirm.removePermanentBody':
    'Kavita अब यह पुस्तक उपलब्ध नहीं कराता, इसलिए Turnleaf इस EPUB को दोबारा डाउनलोड नहीं कर सकता। एकमात्र स्थानीय प्रति हटाने से यह पुस्तक आपकी लाइब्रेरी से स्थायी रूप से हट जाएगी।',
  'library.confirm.removePermanentAction': 'स्थायी रूप से हटाएं',
  'library.confirm.removeFailedRetry': '{title} को हटाया नहीं जा सका: {detail}। पुनः प्रयास करें।',
  'library.confirm.removeAllTitleOne': 'क्या {count} डाउनलोड की गई पुस्तक हटाएं?',
  'library.confirm.removeAllTitleOther': 'क्या {count} डाउनलोड की गई पुस्तकें हटाएं?',
  'library.confirm.removeAllBodyOne':
    'इससे इस डिवाइस से {count} स्थानीय EPUB फ़ाइल हट जाएगी। आपकी पठन प्रगति सहेजी रहेगी और Kavita में कोई बदलाव नहीं होगा।',
  'library.confirm.removeAllBodyOther':
    'इससे इस डिवाइस से {count} स्थानीय EPUB फ़ाइलें हट जाएंगी। आपकी पठन प्रगति सहेजी रहेगी और Kavita में कोई बदलाव नहीं होगा।',
  'library.confirm.removeAllMissingOneOfOne':
    'इससे इस डिवाइस से {count} स्थानीय EPUB फ़ाइल हट जाएगी। {missing} पुस्तक अब Kavita पर उपलब्ध नहीं है और आपकी लाइब्रेरी से स्थायी रूप से हट जाएगी।',
  'library.confirm.removeAllMissingOneOfOther':
    'इससे इस डिवाइस से {count} स्थानीय EPUB फ़ाइलें हट जाएंगी। {missing} पुस्तक अब Kavita पर उपलब्ध नहीं है और आपकी लाइब्रेरी से स्थायी रूप से हट जाएगी।',
  'library.confirm.removeAllMissingOtherOfOther':
    'इससे इस डिवाइस से {count} स्थानीय EPUB फ़ाइलें हट जाएंगी। {missing} पुस्तकें अब Kavita पर उपलब्ध नहीं हैं और आपकी लाइब्रेरी से स्थायी रूप से हट जाएंगी।',
  'library.confirm.removeAllChanged':
    'इस पुष्टि संवाद के खुले रहने के दौरान डाउनलोड की गई पुस्तकें बदल गईं। अपडेट की गई चेतावनी देखें और फिर से पुष्टि करें।',
  'library.confirm.removeAllAction': 'डाउनलोड हटाएं',

  // Sync conflict modal
  'conflict.title': 'चुनें कि कहां से जारी रखें',
  'conflict.descriptionPrefix': 'इस डिवाइस और Kavita में इस पुस्तक के लिए अलग-अलग पठन स्थितियां हैं: ',
  'conflict.descriptionSuffix': '।',
  'conflict.thisDevice': 'यह डिवाइस',
  'conflict.kavita': 'Kavita',
  'conflict.percentWithChapter': '{percent}% ({chapter})',
  'conflict.percentSectionOf': '{percent}% (अनुभाग {section} / {total})',
  'conflict.percentSection': '{percent}% (अनुभाग {section})',
  'conflict.percentOnly': '{percent}%',
  'conflict.section': 'अनुभाग {section}',
  'conflict.continueLocal': 'इस डिवाइस से जारी रखें',
  'conflict.continueKavita': 'Kavita से जारी रखें',
  'conflict.savingChoice': 'विकल्प सहेजा जा रहा है…',
  'conflict.localChanged': 'स्थानीय पठन स्थिति बदल गई। फिर से चुनने के लिए इस पुस्तक को बंद करके दोबारा खोलें।',
  'conflict.confirmFailed':
    'Turnleaf इस विकल्प की पुष्टि नहीं कर सका। सहेजी गई स्थिति जांचने के लिए पुस्तक दोबारा खोलें।',

  // Settings modal
  'settings.title': 'सेटिंग्स',
  'settings.closeAriaLabel': 'सेटिंग्स बंद करें',
  'settings.appearanceTitle': 'ऐप का रूप-रंग',
  'settings.appearanceDescription': 'ऐसे रंग और थीम चुनें जिनसे पढ़ना आरामदायक लगे। बदलाव तुरंत लागू होते हैं।',
  'settings.themePalette': 'थीम पैलेट',
  'settings.useThemeAriaLabel': '{theme} थीम उपयोग करें',
  'settings.themeLoadError': 'थीम लोड नहीं हो सकी। पुनः प्रयास करें।',
  'settings.languageTitle': 'भाषा',
  'settings.languageDescription': 'इंटरफ़ेस की भाषा चुनें। अनुपलब्ध अनुवाद अंग्रेज़ी में दिखाई देंगे।',
  'settings.languageSystemDefault': 'सिस्टम डिफ़ॉल्ट',
  'settings.syncSectionTitle': 'सिंक',
  'settings.syncDescription':
    'Turnleaf हमेशा आपकी नवीनतम स्थिति इस डिवाइस पर सहेजता है। सबसे आगे की पठन स्थिति का ऑटो-सिंक प्रगति अपलोड करते समय नई स्थानीय स्थिति को पुरानी Kavita स्थिति बदलने की अनुमति देता है।',
  'settings.autoSyncFurthest': 'सबसे आगे की पठन स्थिति ऑटो-सिंक करें',
  'settings.connectionTitle': 'कनेक्शन',
  'settings.connectionDescription':
    'सर्वर पता अपडेट करें या इस लाइब्रेरी तक पहुंचने के लिए उपयोग की गई कुंजी बदलें।',
  'settings.serverLabel': 'सर्वर',
  'settings.addressLabel': 'पता',
  'settings.changeServerAddress': 'सर्वर पता बदलें',
  'settings.changeAddressHelp':
    'इसका उपयोग तभी करें जब नया पता उसी Kavita सर्वर और लाइब्रेरी तक जाता हो। अपनी वर्तमान कुंजी रखने के लिए "API कुंजी बदलें" खाली छोड़ें, या Kavita OPDS URL पेस्ट करें।',
  'settings.saveAddress': 'पता सहेजें',
  'settings.plainHttpWarning':
    'सादा HTTP सक्षम है। इस नेटवर्क पर कोई भी आपका पठन ट्रैफ़िक और Kavita ऑथ कुंजी देख सकता है। HTTPS की दृढ़ता से अनुशंसा की जाती है।',
  'settings.replaceApiKey': 'API कुंजी बदलें',
  'settings.replaceApiKeyPlaceholder': 'नई Kavita कुंजी दर्ज करें',
  'settings.testing': 'जांच हो रही है…',
  'settings.newKeyHelp':
    'कुंजी लीक होने पर सर्वर जोखिम सीमित करने के लिए समर्पित गैर-प्रशासक Kavita खाते का उपयोग करें। सहेजने से पहले नई कुंजी की जांच की जाती है।',
  'settings.error.enterNewKey': 'नई Kavita ऑथ कुंजी दर्ज करें।',
  'settings.error.updateApiKeyOffline': 'नेटवर्क कनेक्शन नहीं है। API कुंजी अपडेट करने के लिए Kavita से जुड़ें।',
  'settings.error.noBookLibraries':
    'इस खाते में कोई पुस्तक या लाइट नॉवेल लाइब्रेरी नहीं है। केवल EPUB पुस्तकें समर्थित हैं।',
  'settings.error.credentialSaveFailed':
    'नई कुंजी सफल रही, लेकिन Turnleaf इसे सुरक्षित स्टोरेज में सहेज नहीं सका।',
  'settings.error.updateAddressFailed': 'Turnleaf सर्वर पता अपडेट नहीं कर सका।',
  'settings.error.updateApiKeyFailed': 'Turnleaf API कुंजी अपडेट नहीं कर सका।',
  'settings.warning.staleCredentialCleanup':
    'सर्वर पता अपडेट हो गया, लेकिन इस डिवाइस से पुरानी ऑथ कुंजी हटाई नहीं जा सकी। इसे हटाने के लिए सफाई पुनः प्रयास करें।',
  'settings.warning.staleCredentialPersistFailed':
    'सर्वर पता अपडेट हो गया, लेकिन पुरानी ऑथ कुंजी न तो हटाई जा सकी और न ही बाद की सफाई के लिए दर्ज की जा सकी। Turnleaf बंद करने से पहले सफाई पुनः प्रयास करें।',
  'settings.warning.staleCredentialRetryFailed':
    'Turnleaf अभी भी इस डिवाइस से पुरानी ऑथ कुंजी नहीं हटा सका। बाद में फिर से सफाई का प्रयास करें।',
  'settings.warning.staleCredentialRetryPersistFailed':
    'Turnleaf अभी भी पुरानी ऑथ कुंजी नहीं हटा सका और न ही स्थानीय सफाई स्थिति सहेज सका। Turnleaf बंद करने से पहले सफाई पुनः प्रयास करें।',
  'settings.warning.staleCredentialStatusPersistFailed':
    'पुरानी ऑथ कुंजी हटा दी गई, लेकिन स्थानीय सफाई स्थिति सहेजी नहीं जा सकी। इस चेतावनी को हटाने के लिए सफाई पुनः प्रयास करें।',
  'settings.deleteServer': 'सर्वर हटाएं',
  'settings.storageTitle': 'स्टोरेज और रखरखाव',
  'settings.storageDescription':
    'डाउनलोड और पठन प्रगति इस डिवाइस पर रहते हैं। कवर साफ करना सुरक्षित है; डाउनलोड हटाने से स्थानीय EPUB फ़ाइलें हट जाती हैं पर Kavita में कोई बदलाव नहीं होता।',
  'settings.clearCoverCache': 'कवर कैश साफ करें',
  'settings.removeAllDownloads': 'सभी डाउनलोड की गई पुस्तकें हटाएं',
  'settings.downloadedStorage': 'डाउनलोड स्टोरेज',
  'settings.megabytes': '{value} MB',
  'settings.continueToOnboarding': 'प्रारंभिक सेटअप पर जारी रखें',
  'settings.notesBackupTitle': 'पठन नोट्स बैकअप',
  'settings.notesBackupDescription':
    'बुकमार्क, हाइलाइट और नोट्स इसी डिवाइस पर रहते हैं और Kavita पर नहीं भेजे जाते। इन्हें JSON या Markdown के रूप में निर्यात करें, या JSON बैकअप पुनर्स्थापित करें।',
  'settings.importNotesBackupAriaLabel': 'पठन नोट्स JSON बैकअप आयात करें',
  'settings.updatesTitle': 'ऐप अपडेट',
  'settings.updatesDescription':
    'इंस्टॉल किया गया संस्करण: {version}। नए साइन किए गए Android APK के लिए GitHub Releases जांचें।',
  'settings.checkForUpdates': 'अपडेट की जांच करें',
  'settings.checkingForUpdates': 'अपडेट की जांच हो रही है…',
  'settings.noUpdatesFound': 'Turnleaf {version} के लिए कोई नया रिलीज़ नहीं मिला।',
  'settings.updatesOffline': 'अपडेट की जांच करने के लिए इंटरनेट से जुड़ें।',
  'settings.openGithubReleases': 'GitHub Releases खोलें',
  'settings.updatesErrorRateLimited':
    'GitHub अनुरोध सीमा पूरी हो गई है। बाद में पुनः प्रयास करें या GitHub Releases खोलें।',
  'settings.updatesErrorTimeout':
    'GitHub Releases की जांच का समय समाप्त हो गया। अपना कनेक्शन जांचें या GitHub Releases खोलें।',
  'settings.updatesErrorHttpStatus':
    'GitHub Releases ने HTTP {status} लौटाया। बाद में पुनः प्रयास करें या GitHub Releases खोलें।',
  'settings.updatesErrorHttp':
    'GitHub Releases ने अप्रत्याशित प्रतिक्रिया दी। बाद में पुनः प्रयास करें या GitHub Releases खोलें।',
  'settings.updatesErrorNetwork':
    'GitHub Releases से संपर्क नहीं हो सका। अपना इंटरनेट कनेक्शन जांचें या GitHub Releases खोलें।',
  'settings.deleteServerConfirmTitle': 'क्या यह सर्वर हटाएं?',
  'settings.deleteServerConfirmBody':
    'इससे इस डिवाइस से सर्वर कनेक्शन, डाउनलोड की गई पुस्तकें, कैश किए गए कवर और स्थानीय प्रगति हट जाएगी। यदि आप बैकअप रखना चाहते हैं तो पहले अपने बुकमार्क और पठन नोट्स निर्यात करें।',
  'settings.deleting': 'हटाया जा रहा है…',
  'settings.deleteNow': 'अभी हटाएं',
  'settings.error.deleteServerBusy':
    'सर्वर हटाने से पहले वर्तमान डाउनलोड या सफाई पूरी होने की प्रतीक्षा करें।',
  'settings.error.deleteServerFilesRemainingOne':
    'सर्वर कनेक्शन हटा दिया गया, लेकिन {count} डाउनलोड की गई EPUB फ़ाइल हटाई नहीं जा सकी ({names})। शेष फ़ाइलें हटाने के लिए सर्वर हटाएं पुनः प्रयास करें, या प्रारंभिक सेटअप पर जारी रखें।',
  'settings.error.deleteServerFilesRemainingOther':
    'सर्वर कनेक्शन हटा दिया गया, लेकिन {count} डाउनलोड की गई EPUB फ़ाइलें हटाई नहीं जा सकीं ({names})। शेष फ़ाइलें हटाने के लिए सर्वर हटाएं पुनः प्रयास करें, या प्रारंभिक सेटअप पर जारी रखें।',
  'settings.error.deleteServerPartial':
    'ऑथ कुंजी हटा दी गई, लेकिन स्थानीय सर्वर कॉन्फ़िगरेशन साफ नहीं हो सका। सफाई पूरी करने के लिए सर्वर हटाएं पुनः प्रयास करें।',
  'settings.error.deleteServerCredentialFailed':
    'सुरक्षित स्टोरेज से सहेजी गई Kavita ऑथ कुंजी हटाई नहीं जा सकी। कनेक्शन सुरक्षित रखा गया; सर्वर हटाएं पुनः प्रयास करें।',
  'settings.error.deleteServerDetail':
    'सर्वर को सुरक्षित रूप से हटाया नहीं जा सका: {detail} कनेक्शन सुरक्षित रखा गया; सर्वर हटाएं पुनः प्रयास करें।',
  'settings.error.deleteServerGeneric':
    'सर्वर को सुरक्षित रूप से हटाया नहीं जा सका। कनेक्शन सुरक्षित रखा गया; सर्वर हटाएं पुनः प्रयास करें।',

  // Reader shell, toolbar & navigation
  'reader.openingBook': 'पुस्तक खुल रही है…',
  'reader.sectionFallback': 'अनुभाग {index}',
  'reader.documentTitlePage': 'पृष्ठ {page}',
  'reader.selectedTextAriaLabel': 'चयनित टेक्स्ट',
  'reader.highlight': 'हाइलाइट करें',
  'reader.addNote': 'नोट जोड़ें',
  'reader.copyText': 'टेक्स्ट कॉपी करें',
  'reader.liveLocation': '{section}, पृष्ठ {page} / {total}, {progress} पूर्ण।',
  'reader.keyboardHelp':
    'पिछले पृष्ठ के लिए बायां तीर, ऊपर तीर, Page Up या Shift+Space उपयोग करें। अगले पृष्ठ के लिए दायां तीर, नीचे तीर, Page Down या Space उपयोग करें। खुले पैनल को बंद करने या चयन हटाने के लिए Escape दबाएं।',
  'reader.keyboardHelpRtl':
    'पिछले पृष्ठ के लिए दायां तीर, ऊपर तीर, Page Up या Shift+Space उपयोग करें। अगले पृष्ठ के लिए बायां तीर, नीचे तीर, Page Down या Space उपयोग करें। खुले पैनल को बंद करने या चयन हटाने के लिए Escape दबाएं।',
  'reader.pageNavigationAriaLabel': 'पृष्ठ नेविगेशन',
  'reader.previousPage': 'पिछला पृष्ठ',
  'reader.nextPage': 'अगला पृष्ठ',
  'reader.showControls': 'पठन नियंत्रण दिखाएं',
  'reader.hideControls': 'पठन नियंत्रण छिपाएं',
  'reader.returnToLinkAriaLabel': 'लिंक पर लौटें, मूल स्थान',
  'reader.returnToLink': 'लिंक पर लौटें',
  'reader.returnToPreviousAriaLabel': 'पिछली पठन स्थिति पर लौटें',
  'reader.returnToPreviousPage': 'पिछले पृष्ठ पर लौटें',
  'reader.pageOfProgress': 'पृष्ठ {page} / {total} · {progress}',
  'reader.scrubBookProgressAriaLabel': 'पुस्तक पठन प्रगति स्क्रब करें',
  'reader.bookProgressAriaLabel': 'पुस्तक पठन प्रगति',
  'reader.toolbar.backAriaLabel': 'लाइब्रेरी पर वापस जाएं',
  'reader.toolbar.contents': 'विषय-सूची',
  'reader.toolbar.textAriaLabel': 'टेक्स्ट, पठन रूप-रंग',
  'reader.toolbar.textTitle': 'पठन रूप-रंग',
  'reader.toolbar.text': 'टेक्स्ट',
  'reader.toolbar.marksActiveAriaLabel': 'बुकमार्क, पृष्ठ बुकमार्क किया गया, बुकमार्क और इतिहास',
  'reader.toolbar.marksAriaLabel': 'बुकमार्क और इतिहास',
  'reader.toolbar.marksTitle': 'बुकमार्क और इतिहास खोलें',
  'reader.toolbar.marks': 'बुकमार्क',
  'reader.toolbar.notesAriaLabel': 'नोट्स: हाइलाइट और टिप्पणियां',
  'reader.toolbar.notesTitle': 'हाइलाइट और नोट्स खोलें',
  'reader.toolbar.notes': 'नोट्स',
  'reader.toolbar.searchTitle': 'इस पुस्तक में खोजें',
  'reader.toolbar.search': 'खोजें',
  'reader.toolbar.syncTitle': 'नवीनतम पठन स्थिति सिंक करें',
  'reader.toolbar.sync': 'सिंक',
  'reader.showReadingDetails': 'पठन विवरण दिखाएं',
  'reader.hideReadingDetails': 'पठन विवरण छिपाएं',
  'reader.showReadingDetailsAriaLabel': 'पठन विवरण दिखाएं, {progress} पूर्ण',
  'reader.hideReadingDetailsAriaLabel': 'पठन विवरण छिपाएं, {progress} पूर्ण',

  // Reader appearance panel
  'reader.appearance.title': 'पठन रूप-रंग',
  'reader.appearance.closeAriaLabel': 'पठन रूप-रंग बंद करें',
  'reader.appearance.colorModeAriaLabel': 'पठन रंग मोड',
  'reader.appearance.font': 'फ़ॉन्ट',
  'reader.appearance.fontBook': 'बुक सेरिफ़',
  'reader.appearance.fontSans': 'आधुनिक सैंस',
  'reader.appearance.fontAccessible': 'सुगम्य',
  'reader.appearance.fontDyslexic': 'OpenDyslexic',
  'reader.appearance.fontPublisher': 'प्रकाशक डिफ़ॉल्ट',
  'reader.appearance.textSize': 'टेक्स्ट आकार',
  'reader.appearance.pixels': '{value} पिक्सेल',
  'reader.appearance.lineHeight': 'पंक्ति ऊंचाई',
  'reader.appearance.pageMargins': 'पृष्ठ हाशिया',
  'reader.appearance.bottomMargin': 'निचला हाशिया',
  'reader.appearance.paragraphSpacing': 'अनुच्छेद अंतराल',
  'reader.appearance.letterSpacing': 'अक्षरों के बीच अंतर',
  'reader.appearance.wordSpacing': 'शब्दों के बीच अंतर',
  'reader.appearance.textIndent': 'अनुच्छेद इंडेंट',
  'reader.appearance.em': '{value} em',
  'reader.appearance.alignment': 'संरेखण',
  'reader.appearance.alignmentNatural': 'स्वाभाविक',
  'reader.appearance.alignmentJustified': 'जस्टिफ़ाइड',
  'reader.appearance.publisherStyles': 'प्रकाशक स्वरूपण का सम्मान करें',
  'reader.appearance.hyphenation': 'हाइफ़नेशन',
  'reader.appearance.progressBar': 'प्रगति पट्टी',
  'reader.appearance.keepAwake': 'पढ़ते समय स्क्रीन चालू रखें',
  'reader.appearance.volumeButtons': 'वॉल्यूम बटन से पृष्ठ पलटें',

  // Reader contents (TOC) panel
  'reader.toc.title': 'विषय-सूची',
  'reader.toc.closeAriaLabel': 'विषय-सूची बंद करें',
  'reader.toc.empty': 'इस EPUB में विषय-सूची शामिल नहीं है।',

  // Reader jump panel
  'reader.jump.title': 'पृष्ठ या प्रतिशत पर जाएं',
  'reader.jump.closeAriaLabel': 'पृष्ठ या प्रतिशत पर जाएं बंद करें',
  'reader.jump.openWithLocationAriaLabel':
    'पृष्ठ या प्रतिशत पर जाएं, पृष्ठ {page} / {total}, {percent}% पूर्ण',
  'reader.jump.locationSummary': '{section} · पृष्ठ {page} / {total} · {percent}%',
  'reader.jump.bookProgressLabel': 'पुस्तक प्रगति:',
  'reader.jump.bookProgressAriaLabel': 'पुस्तक प्रगति प्रतिशत',
  'reader.jump.chapterPageLabel': 'अध्याय पृष्ठ (1–{max})',
  'reader.jump.goToPage': 'पृष्ठ पर जाएं',
  'reader.jump.bookPercentLabel': 'पुस्तक प्रतिशत (0–100%)',
  'reader.jump.goToPercent': '% पर जाएं',
  'reader.jump.error.positionUnavailable': 'पुस्तक की वह स्थिति खोली नहीं जा सकी।',
  'reader.jump.error.pageRange': '1 और {max} के बीच का पृष्ठ दर्ज करें।',
  'reader.jump.error.pageUnavailable': 'वह पृष्ठ खोला नहीं जा सका।',
  'reader.jump.error.percentRange': '0 और 100 के बीच का प्रतिशत दर्ज करें।',

  // Reader search panel
  'reader.search.title': 'इस पुस्तक में खोजें',
  'reader.search.closeAriaLabel': 'पुस्तक खोज बंद करें',
  'reader.search.placeholder': 'शब्द या वाक्यांश खोजें',
  'reader.search.searching': 'खोज हो रही है…',
  'reader.search.submit': 'खोजें',
  'reader.search.noMatches': 'कोई मिलान नहीं मिला।',
  'reader.search.matchesOne': '{count} मिलान दिखाया गया।',
  'reader.search.matchesOther': '{count} मिलान दिखाए गए।',
  'reader.search.resultsAriaLabel': 'खोज परिणाम',
  'reader.search.stillOpening': 'रीडर अभी खुल रहा है।',
  'reader.search.failed': 'खोज पूरी नहीं हो सकी।',
  'reader.search.resultUnavailable': 'यह खोज परिणाम वर्तमान EPUB में अब उपलब्ध नहीं है।',
  'reader.search.findAll': 'सभी परिणाम',
  'reader.search.continueResults': 'और परिणाम देखें',
  'reader.search.allResultsAriaLabel': 'सभी खोज परिणाम दिखाएं',
  'reader.search.scanningProgress': 'अध्याय {current} / {total} में खोज जारी है…',
  'reader.search.scanningProgressWithMatches':
    'अध्याय {current} / {total} में खोज जारी है ({count} मिले)…',
  'reader.search.limitWarning':
    'एक बार में अधिकतम {max} मिलान दिखाए जाते हैं। और परिणाम लोड करें या अपनी खोज सीमित करें।',
  'reader.search.matchBarAriaLabel': 'खोज मिलान नेविगेशन',
  'reader.search.previousMatch': 'पिछला',
  'reader.search.previousMatchAriaLabel': 'पिछला खोज मिलान',
  'reader.search.nextMatch': 'अगला',
  'reader.search.nextMatchAriaLabel': 'अगला खोज मिलान',
  'reader.search.returnBeforeSearch': 'वापस जाएं',
  'reader.search.returnBeforeSearchAriaLabel': 'खोज से पहले वाले पृष्ठ पर वापस जाएं',
  'reader.search.closeMatchBar': 'बंद करें',
  'reader.search.closeMatchBarAriaLabel': 'खोज मिलान पट्टी बंद करें',
  'reader.search.matchPositionInSection': '{section} · {total} में से {index}',
  'reader.search.matchWrappedStart': 'पुस्तक के आरंभ से फिर शुरू किया गया।',
  'reader.search.matchWrappedEnd': 'पुस्तक के अंत से फिर शुरू किया गया।',
  'reader.search.returnLocationUnavailable': 'इस खोज से पहले वाला पृष्ठ वर्तमान EPUB में अब उपलब्ध नहीं है।',

  // Reader bookmarks & history panel
  'reader.bookmarks.title': 'बुकमार्क और इतिहास',
  'reader.bookmarks.closeAriaLabel': 'बुकमार्क और इतिहास बंद करें',
  'reader.bookmarks.description':
    'EPUB स्थानों के साथ इस डिवाइस पर सहेजे गए। इन्हें Kavita पर नहीं भेजा जाता।',
  'reader.bookmarks.addCurrent': 'इस पृष्ठ को बुकमार्क करें',
  'reader.bookmarks.removeCurrent': 'इस पृष्ठ का बुकमार्क हटाएं',
  'reader.bookmarks.listTitle': 'बुकमार्क',
  'reader.bookmarks.empty': 'अभी कोई बुकमार्क नहीं है।',
  'reader.bookmarks.nameAriaLabel': 'बुकमार्क का नाम',
  'reader.bookmarks.renameAriaLabel': '{label} का नाम बदलें',
  'reader.bookmarks.deleteAriaLabel': '{label} हटाएं',
  'reader.bookmarks.deleteConfirmTitle': 'क्या बुकमार्क हटाएं?',
  'reader.bookmarks.deleteConfirmBody':
    'क्या इस डिवाइस से बुकमार्क “{label}” हटाएं? इसे पूर्ववत नहीं किया जा सकता।',
  'reader.bookmarks.deleteConfirmAction': 'बुकमार्क हटाएं',
  'reader.bookmarks.deleted': 'बुकमार्क “{label}” हटाया गया।',
  'reader.bookmarks.limitReached':
    'आप प्रति पुस्तक अधिकतम {max} बुकमार्क सहेज सकते हैं। नया जोड़ने के लिए कोई बुकमार्क हटाएं।',
  'reader.bookmarks.recentTitle': 'हाल के स्थान',
  'reader.bookmarks.recentEmpty': 'हाल के पृष्ठ परिवर्तन यहां दिखाई देंगे।',
  'reader.bookmarks.currentPage': 'वर्तमान पृष्ठ',
  'reader.bookmarks.exportedMarkdown': 'निर्यातित बुकमार्क Markdown',

  // Reader highlights & notes panel
  'reader.annotations.title': 'हाइलाइट और नोट्स',
  'reader.annotations.closeAriaLabel': 'हाइलाइट और नोट्स बंद करें',
  'reader.annotations.description':
    'इस डिवाइस पर सहेजे गए। हाइलाइट और वैकल्पिक नोट जोड़ने के लिए इस पृष्ठ का कोई अंश चुनें या पुस्तक में टेक्स्ट चुनें।',
  'reader.annotations.noteOptional': 'नोट (वैकल्पिक)',
  'reader.annotations.note': 'नोट',
  'reader.annotations.saveHighlight': 'हाइलाइट सहेजें',
  'reader.annotations.passageOnPage': 'इस पृष्ठ का अंश',
  'reader.annotations.passageOption': 'अंश {index}: {preview}',
  'reader.annotations.savedTitle': 'सहेजे गए हाइलाइट',
  'reader.annotations.searchLabel': 'हाइलाइट और नोट्स खोजें',
  'reader.annotations.searchPlaceholder': 'अंश, नोट्स या अध्याय खोजें',
  'reader.annotations.sortLabel': 'क्रम',
  'reader.annotations.sortReadingOrder': 'पठन क्रम',
  'reader.annotations.sortNewest': 'नवीनतम पहले',
  'reader.annotations.chapterFilterLabel': 'अध्याय',
  'reader.annotations.allChapters': 'सभी अध्याय',
  'reader.annotations.noteFilterLabel': 'फ़िल्टर',
  'reader.annotations.filterAll': 'सभी हाइलाइट',
  'reader.annotations.filterWithNotes': 'नोट्स सहित',
  'reader.annotations.filterWithoutNotes': 'केवल हाइलाइट',
  'reader.annotations.filteredCount': '{total} में से {visible} प्रदर्शित',
  'reader.annotations.noMatches': 'कोई हाइलाइट आपके फ़िल्टर से मेल नहीं खाता।',
  'reader.annotations.clearFilters': 'फ़िल्टर साफ़ करें',
  'reader.annotations.exportMarkdown': 'Markdown निर्यात करें',
  'reader.annotations.copyMarkdown': 'Markdown कॉपी करें',
  'reader.annotations.exportedMarkdown': 'निर्यातित Markdown',
  'reader.annotations.empty': 'अभी कोई हाइलाइट नहीं है।',
  'reader.annotations.editNote': 'नोट संपादित करें',
  'reader.annotations.editNoteAriaLabel': '{excerpt} का नोट संपादित करें',
  'reader.annotations.deleteHighlightAriaLabel': 'हाइलाइट {excerpt} हटाएं',
  'reader.annotations.deleteHighlightTitle': 'क्या हाइलाइट हटाएं?',
  'reader.annotations.deleteHighlightAndNoteTitle': 'क्या हाइलाइट और नोट हटाएं?',
  'reader.annotations.deleteHighlightBody':
    'इससे आपका सहेजा गया हाइलाइट इस डिवाइस से स्थायी रूप से हट जाएगा।',
  'reader.annotations.deleteHighlightAndNoteBody':
    'इससे आपके सहेजे गए हाइलाइट और नोट इस डिवाइस से स्थायी रूप से हट जाएंगे।',
  'reader.annotations.deleteHighlightConfirm': 'हाइलाइट हटाएं',
  'reader.annotations.previewExcerpt': '“{excerpt}”',
  'reader.annotations.previewNote': 'नोट: {note}',
  'reader.annotations.highlightDeleted': 'हाइलाइट हटाया गया।',
  'reader.annotations.highlightAndNoteDeleted': 'हाइलाइट और नोट हटाए गए।',
  'reader.annotations.highlightSaved': 'हाइलाइट सहेजा गया।',
  'reader.annotations.highlightAndNoteSaved': 'हाइलाइट और नोट सहेजे गए।',
  'reader.annotations.limitReached':
    'आप प्रति पुस्तक अधिकतम {max} हाइलाइट सहेज सकते हैं। नया जोड़ने के लिए कोई हाइलाइट हटाएं।',
  'reader.annotations.selectionCopied': 'चयनित टेक्स्ट कॉपी हो गया।',
  'reader.annotations.selectionCopyFailed': 'Turnleaf चयन कॉपी नहीं कर सका।',
  'reader.annotations.markdownCopied': 'Markdown कॉपी हो गया।',
  'reader.annotations.savedMarkdown': 'Markdown को {filename} के रूप में सहेजा गया।',
  'reader.annotations.savedToDocuments': 'दस्तावेज़ में {filename} के रूप में सहेजा गया।',
  'reader.annotations.copyFallback': 'नीचे दिए गए फ़ील्ड से Markdown कॉपी करें।',
  'reader.annotations.markdownHeading': '{title} के नोट्स',

  // Reader sync & errors
  'reader.sync.confirmTitle': 'Kavita की नवीनतम स्थिति पर जाएं?',
  'reader.sync.confirmDescription':
    'Kavita में एक अलग पठन स्थिति सहेजी गई है। क्या इस रीडर को वहां ले जाएं?',
  'reader.sync.stayHere': 'यहीं रहें',
  'reader.sync.goToLatest': 'नवीनतम स्थिति पर जाएं',
  'reader.sync.synced': 'पठन प्रगति सिंक हो गई।',
  'reader.sync.failed': 'पठन प्रगति सिंक नहीं हो सकी।',
  'reader.sync.latestOpenFailed': 'Kavita की नवीनतम पठन स्थिति नहीं खोली जा सकी।',
  'reader.error.unableToOpen': 'पुस्तक नहीं खोली जा सकी',
  'reader.error.readerProblem': 'रीडर समस्या',
  'reader.error.epubOpenFailed': 'यह EPUB नहीं खोला जा सका। डाउनलोड अधूरा या क्षतिग्रस्त हो सकता है।',
  'reader.error.epubRetryFailed': 'डाउनलोड पुनः प्रयास के बाद भी EPUB नहीं खोला जा सका।',
  'reader.error.retryingDownload': 'डाउनलोड पुनः प्रयास हो रहा है…',
  'reader.error.retryDownload': 'डाउनलोड पुनः प्रयास करें',
  'reader.error.savedLocationUnavailable': 'यह सहेजा गया स्थान वर्तमान EPUB में अब उपलब्ध नहीं है।',
  'reader.error.linkLocationUnavailable': 'इस लिंक से पहले का स्थान वर्तमान EPUB में अब उपलब्ध नहीं है।',
  'reader.error.previousLocationUnavailable': 'पिछली पठन स्थिति वर्तमान EPUB में अब उपलब्ध नहीं है।',
  'reader.error.pageDisplayFailed': 'यह पृष्ठ प्रदर्शित नहीं किया जा सका। पुस्तक फिर से खोलने का प्रयास करें।',
  'reader.error.savedNotesAvailable':
    'इस पुस्तक के सहेजे गए बुकमार्क या नोट्स अभी भी इस डिवाइस पर संग्रहीत हैं।',

  // Reading notes backup & export
  'notesBackup.exportJsonBackup': 'JSON बैकअप निर्यात करें',
  'notesBackup.exportJson': 'JSON निर्यात करें',
  'notesBackup.copyJson': 'JSON कॉपी करें',
  'notesBackup.restoreJsonBackup': 'JSON बैकअप पुनर्स्थापित करें',
  'notesBackup.pasteJsonBackup': 'JSON बैकअप पेस्ट करें',
  'notesBackup.hidePasteRestore': 'JSON पेस्ट पुनर्स्थापना छिपाएं',
  'notesBackup.pasteJsonLabel': 'Turnleaf पठन नोट्स JSON पेस्ट करें',
  'notesBackup.restorePastedJson': 'पेस्ट किया गया JSON पुनर्स्थापित करें',
  'notesBackup.exportedReadingNotes': 'निर्यातित पठन नोट्स',
  'notesBackup.copiedToClipboard': 'क्लिपबोर्ड पर कॉपी किया गया।',
  'notesBackup.copiedBackup': 'पठन नोट्स बैकअप क्लिपबोर्ड पर कॉपी किया गया।',
  'notesBackup.jsonCopied': 'JSON कॉपी किया गया।',
  'notesBackup.jsonBackupCopied': 'पठन नोट्स JSON क्लिपबोर्ड पर कॉपी किया गया।',
  'notesBackup.markdownBackupCopied': 'पठन नोट्स Markdown क्लिपबोर्ड पर कॉपी किया गया।',
  'notesBackup.clipboardUnavailable': 'क्लिपबोर्ड उपलब्ध नहीं है। नीचे दिए गए फ़ील्ड से टेक्स्ट चुनें और कॉपी करें।',
  'notesBackup.downloadedFile': '{filename} डाउनलोड किया गया।',
  'notesBackup.documentsFailedCopied':
    'दस्तावेज़ में लिखा नहीं जा सका; इसके बजाय क्लिपबोर्ड पर कॉपी किया गया। आप नीचे दिए गए फ़ील्ड से भी कॉपी कर सकते हैं।',
  'notesBackup.documentsFailedFallback':
    'दस्तावेज़ में लिखा नहीं जा सका। नीचे दिए गए फ़ील्ड से निर्यातित टेक्स्ट कॉपी करें।',
  'notesBackup.emptyForBook': 'इस पुस्तक के लिए कोई सहेजा गया बुकमार्क या हाइलाइट नहीं है।',
  'notesBackup.emptyLibrary': 'निर्यात करने के लिए अभी कोई सहेजा गया बुकमार्क या हाइलाइट नहीं है।',
  'notesBackup.backupEmpty': 'बैकअप फ़ाइल में कोई बुकमार्क या हाइलाइट नहीं था।',
  'notesBackup.restoredCountOne': '{count} पुस्तक के बुकमार्क और नोट्स पुनर्स्थापित किए गए।',
  'notesBackup.restoredCountOther': '{count} पुस्तकों के बुकमार्क और नोट्स पुनर्स्थापित किए गए।',
  'notesBackup.exportFailed': 'बुकमार्क और नोट्स निर्यात नहीं किए जा सके।',
  'notesBackup.readFailed': 'Turnleaf सहेजे गए बुकमार्क और नोट्स नहीं पढ़ सका।',
  'notesBackup.restoreFailed': 'Turnleaf पठन नोट्स बैकअप पुनर्स्थापित नहीं कर सका।',
  'notesBackup.fileReadFailed': 'चयनित बैकअप फ़ाइल पढ़ी नहीं जा सकी।',
  'notesBackup.error.invalidJson': 'बैकअप फ़ाइल मान्य JSON नहीं है।',
  'notesBackup.error.notObject': 'बैकअप फ़ाइल में मान्य Turnleaf नोट्स बैकअप ऑब्जेक्ट नहीं है।',
  'notesBackup.error.unsupportedFormat': 'असमर्थित बैकअप प्रारूप। कृपया Turnleaf पठन नोट्स JSON बैकअप चुनें।',
  'notesBackup.error.missingBooks': 'बैकअप फ़ाइल में पुस्तकों की सूची गायब है।',
  'notesBackup.error.invalidBookEntry': 'बैकअप फ़ाइल में अमान्य पुस्तक प्रविष्टि है।',
  'notesBackup.error.invalidBookId': 'बैकअप फ़ाइल में अमान्य पुस्तक पहचानकर्ता है।',
  'notesBackup.error.bookmarksNotArray': '"{bookId}" के बुकमार्क JSON सरणी होने चाहिए।',
  'notesBackup.error.annotationsNotArray': '"{bookId}" की टिप्पणियां JSON सरणी होनी चाहिए।',

  // Reader illustration viewer
  'reader.imageViewer.title': 'चित्र दर्शक',
  'reader.imageViewer.closeAriaLabel': 'चित्र दर्शक बंद करें',
  'reader.imageViewer.zoomOut': 'ज़ूम आउट करें',
  'reader.imageViewer.zoomIn': 'ज़ूम इन करें',
  'reader.imageViewer.fit': 'फ़िट',
  'reader.imageViewer.fitAriaLabel': 'चित्र को स्क्रीन के अनुसार फ़िट करें',
  'reader.imageViewer.actualSize': '100%',
  'reader.imageViewer.actualSizeAriaLabel': 'चित्र को 100% वास्तविक आकार में दिखाएं',
  'reader.imageViewer.zoomLevel': '{percent}%',
  'reader.imageViewer.canvasAriaLabel': 'इंटरैक्टिव चित्र क्षेत्र',
  'reader.imageViewer.keyboardHelp':
    'ज़ूम करने के लिए प्लस और माइनस या टूलबार बटन का उपयोग करें, ज़ूम होने पर खिसकाने के लिए तीर कुंजियों या ड्रैग का उपयोग करें, और बंद करने के लिए Escape दबाएं।',
  'reader.imageViewer.illustrationAlt': 'पुस्तक चित्र',

  // Book accessibility labels
  'bookLabels.byAuthor': 'लेखक {author}',
  'bookLabels.removedFromServer': 'सर्वर से हटाया गया',
  'bookLabels.updateAvailable': 'अपडेट उपलब्ध',
  'bookLabels.cancelDownloadFor': '{title} का डाउनलोड रद्द करें',
  'bookLabels.downloadProgressFor': '{title} की डाउनलोड प्रगति',
  'bookLabels.downloadInProgress': 'डाउनलोड प्रगति पर है',
  'bookLabels.percentDownloaded': '{percent}% डाउनलोड हुआ',
  'bookLabels.openBook': '{title} खोलें',
  'bookLabels.downloadedForOffline': 'ऑफ़लाइन पढ़ने के लिए डाउनलोड किया गया',
  'bookLabels.percentComplete': '{percent}% पूर्ण',
  'bookLabels.bookActionsFor': '{title} की पुस्तक क्रियाएं',

  // Server continuity confirmation dialogs
  'continuity.differentAccount.title': 'इस खाते के लिए स्थानीय लाइब्रेरी रीसेट करें?',
  'continuity.differentAccount.body':
    'ये क्रेडेंशियल किसी अलग Kavita खाते के हैं। रीसेट करने से इस डिवाइस से आपकी सहेजी गई किताबें, डाउनलोड, बुकमार्क, हाइलाइट, नोट्स और बिना सिंक की गई पढ़ने की प्रगति हट जाएगी।',
  'continuity.incompatibleLibraries.title': 'इस सर्वर के लिए स्थानीय लाइब्रेरी रीसेट करें?',
  'continuity.incompatibleLibraries.body':
    'इस सर्वर की पुस्तक लाइब्रेरी आपकी सहेजी गई लाइब्रेरी से मेल नहीं खाती हैं। रीसेट करने से इस डिवाइस से आपकी सहेजी गई किताबें, डाउनलोड, बुकमार्क, हाइलाइट, नोट्स और बिना सिंक की गई पढ़ने की प्रगति हट जाएगी।',
  'continuity.unverified.title': 'सहेजी गई लाइब्रेरी रखें या स्थानीय डेटा रीसेट करें?',
  'continuity.unverified.body':
    'Turnleaf स्वतः सत्यापित नहीं कर सका कि यह कनेक्शन उसी Kavita खाते का उपयोग करता है। यदि यह वही खाता है तो सहेजी गई लाइब्रेरी रखें, या यदि आप खाता बदल रहे हैं तो स्थानीय डेटा रीसेट करें।',
  'continuity.keepAction': 'सहेजी गई लाइब्रेरी रखें',
  'continuity.keepingAction': 'लाइब्रेरी रखी जा रही है…',
  'continuity.resetAction': 'स्थानीय डेटा रीसेट करें',
  'continuity.resettingAction': 'रीसेट हो रहा है…',
};
