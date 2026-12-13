/**
 * The app-window side of the reader's native controls, kept apart from
 * `reader-native-features` so startup code (themes) can queue window actions
 * without pulling the reader's control logic into the entry bundle.
 *
 * Native controls belong to the app window, so an old reader's teardown must
 * finish before a newly opened reader enables them, while delayed teardown from
 * a superseded reader must not override a replacement reader's window settings.
 */
export const nativeWindow: {
  nextReaderOrder: number;
  nextClaimToken: number;
  latestClaim: { id: symbol; readerOrder: number; token: number } | null;
  windowOwner: symbol | null;
} = {
  nextReaderOrder: 0,
  nextClaimToken: 0,
  latestClaim: null,
  windowOwner: null,
};

let queue = Promise.resolve();

export function enqueueNativeWindowAction(operation: () => Promise<void>): Promise<void> {
  const next = queue.then(operation, operation);
  queue = next.catch(() => undefined);
  return next;
}

/** Settles once every queued window action has finished. */
export function nativeWindowIdle(): Promise<void> {
  return queue;
}

export function hasActiveReaderWindow(): boolean {
  return nativeWindow.windowOwner !== null;
}
