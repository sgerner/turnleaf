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
  hasSelectedText: boolean;
  searchMatchBarVisible: boolean;
  controlsVisible: boolean;
  footerVisible: boolean;
  hasLinkReturnTarget: boolean;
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
  clearSelectedText: () => void;
  closeSearchMatchBar: () => void;
  hideChrome: () => void;
  pauseChromeHide: () => void;
  focusTopReveal: () => void;
  returnToLink: () => void;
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
    return true;
  }
  if (state.tocVisible) {
    actions.closeToc();
    return true;
  }
  if (state.bookmarksVisible) {
    actions.closeBookmarks();
    return true;
  }
  if (state.annotationsVisible) {
    actions.closeAnnotations();
    return true;
  }
  if (state.searchVisible) {
    actions.closeSearch();
    return true;
  }
  if (state.hasSelectedText) {
    actions.clearSelectedText();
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
  if (state.hasLinkReturnTarget) {
    actions.returnToLink();
    return true;
  }
  actions.onBack();
  return true;
}
