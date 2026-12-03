import { kavitaXPathSteps } from '../reader/kavita-xpath';

export function chooseFurthestProgress(
  localPercentage: number,
  remotePercentage: number,
): 'local' | 'remote' {
  return remotePercentage > localPercentage ? 'remote' : 'local';
}

export function compareKavitaLocations(
  local: string,
  remote: string,
): 'local' | 'remote' | 'same' | 'unknown' {
  const localPath = kavitaXPathSteps(local);
  const remotePath = kavitaXPathSteps(remote);
  if (!localPath || !remotePath) return 'unknown';
  const length = Math.max(localPath.length, remotePath.length);
  for (let index = 0; index < length; index += 1) {
    const localStep = localPath[index];
    const remoteStep = remotePath[index];
    if (!localStep) return 'remote';
    if (!remoteStep) return 'local';
    // XPath indices count siblings of the same tag, so mixed tags have no
    // intrinsic order without inspecting the chapter document.
    if (localStep.tag !== remoteStep.tag) return 'unknown';
    if (remoteStep.index > localStep.index) return 'remote';
    if (localStep.index > remoteStep.index) return 'local';
  }
  return 'same';
}

export function shouldPreferFurthest(autoSync: boolean, manualRequest?: boolean): boolean {
  return autoSync || manualRequest === true;
}

export function toKavitaPageNumber(
  percentage: number,
  totalPages: number,
  spineIndex?: number,
  downloadedPages?: number | null,
): number {
  if (!Number.isFinite(percentage) || totalPages <= 0) return 0;
  const hasSpine = Number.isInteger(spineIndex) && spineIndex !== undefined && spineIndex >= 0;
  const nearestPage = hasSpine
    ? downloadedPages && downloadedPages > 0 && downloadedPages !== totalPages
      ? Math.max(
          spineIndex > 0 || percentage > 0 ? 1 : 0,
          Math.round(((spineIndex + 1) / downloadedPages) * totalPages),
        )
      : spineIndex + 1
    : Math.round(Math.max(0, percentage) * totalPages);
  return Math.min(Math.max(0, totalPages - 1), nearestPage);
}

export interface OpenLocalProgress {
  cfi?: string;
  percentage: number;
  pendingSync: boolean;
  xpath: string | null;
  serverPageNum?: number | null;
  serverXpath?: string | null;
}

export interface OpenRemoteProgress {
  pageNum: number;
  bookScrollId?: string | null;
}

export type OpenProgressDecision = 'local' | 'remote' | 'conflict' | 'none';

export interface OpenReaderLocators {
  cfi: string | null;
  xpath: string | null;
  percentage: number | null;
}

function boundedPagePercentage(pageNum: number, totalPages: number): number | null {
  if (!totalPages || pageNum <= 0) return null;
  return Math.max(0, Math.min(0.999, pageNum / totalPages));
}

export function resolveOpenReaderLocators(
  decision: OpenProgressDecision,
  local: Pick<OpenLocalProgress, 'cfi' | 'percentage' | 'xpath'> | null,
  remote: OpenRemoteProgress | null,
  bookPages: number,
  pagesRead = 0,
  suppressRemoteXpath = false,
): OpenReaderLocators {
  if (decision === 'remote' && remote) {
    return {
      cfi: null,
      xpath: suppressRemoteXpath ? null : (remote.bookScrollId ?? null),
      percentage: boundedPagePercentage(remote.pageNum, bookPages),
    };
  }
  if (local) {
    return {
      cfi: local.cfi || null,
      xpath: local.xpath ?? null,
      percentage: Number.isFinite(local.percentage) ? local.percentage : null,
    };
  }
  return {
    cfi: null,
    xpath: suppressRemoteXpath ? null : (remote?.bookScrollId ?? null),
    percentage: remote
      ? boundedPagePercentage(remote.pageNum, bookPages)
      : boundedPagePercentage(pagesRead, bookPages),
  };
}

function normalizeLocatorXPath(xpath: string | null | undefined): string | null {
  const trimmed = xpath?.trim().replace(/\/+$/, '');
  return trimmed ? trimmed : null;
}

function remoteMatchesServerBaseline(
  local: OpenLocalProgress,
  remote: OpenRemoteProgress,
): boolean {
  const baselinePageNum = local.serverPageNum ?? null;
  const baselineXpath = normalizeLocatorXPath(local.serverXpath);
  if (baselinePageNum === null && baselineXpath === null) {
    return false;
  }
  const remoteXpath = normalizeLocatorXPath(remote.bookScrollId);
  if (baselinePageNum !== null && remote.pageNum !== baselinePageNum) {
    return false;
  }
  return remoteXpath === baselineXpath;
}

export function chooseOpenProgress(
  local: OpenLocalProgress | null,
  remote: OpenRemoteProgress | null,
  bookPages: number,
  preferFurthest: boolean,
  downloadedPages?: number | null,
): OpenProgressDecision {
  const hasRemoteLocation = Boolean(remote?.bookScrollId || (remote && remote.pageNum > 0));
  if (!local && hasRemoteLocation) return 'remote';
  if (!local) return 'none';
  if (!hasRemoteLocation) return 'local';

  const incompatibleSpine = Boolean(
    downloadedPages && downloadedPages > 0 && bookPages > 0 && downloadedPages !== bookPages,
  );

  if (local.pendingSync) {
    const localXpath = normalizeLocatorXPath(local.xpath);
    const remoteXpath = normalizeLocatorXPath(remote?.bookScrollId);
    if (!incompatibleSpine && localXpath && remoteXpath === localXpath) return 'local';
    if (
      !localXpath &&
      local.percentage >= 1 &&
      !remoteXpath &&
      remote !== null &&
      bookPages > 0 &&
      remote.pageNum >= bookPages
    ) {
      return 'local';
    }
    if (remote !== null && remoteMatchesServerBaseline(local, remote)) {
      return 'local';
    }
    return 'conflict';
  }

  if (preferFurthest && remote && bookPages > 0 && remote.pageNum >= bookPages) {
    return local.percentage < 1 ? 'remote' : 'local';
  }

  // Kavita's XPath does not retain EPUB.js's exact CFI. When both snapshots
  // point at the same element, keep the finer local locator even with
  // automatic furthest selection turned off.
  if (!incompatibleSpine && local.xpath && remote?.bookScrollId === local.xpath) return 'local';

  if (preferFurthest && remote) {
    if (local.percentage >= 1) return 'local';
    if (!incompatibleSpine && local.xpath && remote.bookScrollId) {
      const location = compareKavitaLocations(local.xpath, remote.bookScrollId);
      return location === 'remote' ? 'remote' : 'local';
    }
    const remotePercentage = bookPages > 0 ? remote.pageNum / bookPages : 0;
    return chooseFurthestProgress(local.percentage, remotePercentage);
  }

  return 'local';
}
