import type { BackButtonListener } from '@capacitor/app';
import type { PluginListenerHandle } from '@capacitor/core';

export interface EscapeKeyEventLike {
  key: string;
  defaultPrevented: boolean;
  ctrlKey: boolean;
  metaKey: boolean;
  altKey: boolean;
  shiftKey: boolean;
  preventDefault: () => void;
}

export interface BackButtonRegistrar {
  addListener(
    eventName: 'backButton',
    listenerFunc: BackButtonListener,
  ): Promise<PluginListenerHandle>;
}

export function hasSavedOnboardingApiKey(savedApiKey?: string | null | undefined): boolean {
  return Boolean(savedApiKey?.trim());
}

export function resolveOnboardingApiKey(
  typedApiKey: string,
  savedApiKey?: string | null | undefined,
): string {
  return typedApiKey.trim() || savedApiKey?.trim() || '';
}

export function handleOnboardingEscapeKeydown(
  event: EscapeKeyEventLike,
  options: {
    busy: boolean;
    onCancel?: (() => void) | undefined;
  },
): boolean {
  if (
    !options.onCancel ||
    options.busy ||
    event.defaultPrevented ||
    event.ctrlKey ||
    event.metaKey ||
    event.altKey ||
    event.shiftKey ||
    event.key !== 'Escape'
  ) {
    return false;
  }
  event.preventDefault();
  options.onCancel();
  return true;
}

export function registerOnboardingBackListener(
  app: BackButtonRegistrar,
  options: {
    isBusy: () => boolean;
    getOnCancel: () => (() => void) | undefined;
  },
): () => void {
  const onCancel = options.getOnCancel();
  if (!onCancel) {
    return () => {};
  }

  let disposed = false;
  let activeHandle: PluginListenerHandle | null = null;

  void app
    .addListener('backButton', () => {
      if (disposed || options.isBusy()) return;
      options.getOnCancel()?.();
    })
    .then((handle) => {
      if (disposed) {
        void handle.remove();
        return;
      }
      activeHandle = handle;
    })
    .catch(() => {
      // Native listener registration is best-effort on non-native runtimes.
    });

  return () => {
    if (disposed) return;
    disposed = true;
    if (activeHandle) {
      const handle = activeHandle;
      activeHandle = null;
      void handle.remove();
    }
  };
}
