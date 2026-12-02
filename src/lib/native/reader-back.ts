export interface ReaderBackState {
  hasError: boolean;
  pendingSyncLocation: boolean;
  hasReaderConfirm: boolean;
  hasActiveIllustration: boolean;
  settingsVisible: boolean;
  tocVisible: boolean;
  bookmarksVisible: boolean;
  annotationsVisible: boolean;
  searchVisible: boolean;
  hasLinkReturnTarget: boolean;
  searchMatchBarVisible: boolean;
  controlsVisible: boolean;
  footerVisible: boolean;
}

export interface ReaderBackActions {
  closeError: () => void;
  closeSyncConfirmation: () => void;
  cancelReaderConfirm: () => void;
  closeImageViewer: () => void;
  closeSettings: () => void;
  closeToc: () => void;
  closeBookmarks: () => void;
  closeAnnotations: () => void;
  closeSearch: () => void;
  returnToLink: () => void;
  closeSearchMatchBar: () => void;
  hideChrome: () => void;
  pauseChromeHide: () => void;
  focusTopReveal: () => void;
  showControls: () => void;
  onBack: () => void;
}

export function handleReaderBack(state: ReaderBackState, actions: ReaderBackActions): boolean {
  if (state.hasError) {
    actions.closeError();
    return true;
  }
  if (state.pendingSyncLocation) {
    actions.closeSyncConfirmation();
    return true;
  }
  if (state.hasReaderConfirm) {
    actions.cancelReaderConfirm();
    return true;
  }
  if (state.hasActiveIllustration) {
    actions.closeImageViewer();
    return true;
  }
  if (state.settingsVisible) {
    actions.closeSettings();
    actions.showControls();
    return true;
  }
  if (state.tocVisible) {
    actions.closeToc();
    actions.showControls();
    return true;
  }
  if (state.bookmarksVisible) {
    actions.closeBookmarks();
    actions.showControls();
    return true;
  }
  if (state.annotationsVisible) {
    actions.closeAnnotations();
    actions.showControls();
    return true;
  }
  if (state.searchVisible) {
    actions.closeSearch();
    actions.showControls();
    return true;
  }
  if (state.hasLinkReturnTarget) {
    actions.returnToLink();
    return true;
  }
  if (state.searchMatchBarVisible) {
    actions.closeSearchMatchBar();
    return true;
  }
  if (state.controlsVisible || state.footerVisible) {
    actions.hideChrome();
    actions.pauseChromeHide();
    actions.focusTopReveal();
    return true;
  }
  actions.onBack();
  return true;
}
