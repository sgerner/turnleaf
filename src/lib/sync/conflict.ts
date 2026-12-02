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
  serverXPath?: string | null;
}

export interface OpenRemoteProgress {
  pageNum: number;
  bookScrollId?: string | null;
}

export type OpenProgressDecision = 'local' | 'remote' | 'conflict' | 'none';

function normalizeXPath(xpath?: string | null): string | null {
  return xpath?.trim() || null;
}

function remoteMatchesBaseline(local: OpenLocalProgress, remote: OpenRemoteProgress): boolean {
  return (
    typeof local.serverPageNum === 'number' &&
    Number.isFinite(local.serverPageNum) &&
    remote.pageNum === local.serverPageNum &&
    normalizeXPath(local.serverXPath) === normalizeXPath(remote.bookScrollId)
  );
}

export function chooseOpenProgress(
  local: OpenLocalProgress | null,
  remote: OpenRemoteProgress | null,
  bookPages: number,
  preferFurthest: boolean,
): OpenProgressDecision {
  const hasRemoteLocation = Boolean(
    normalizeXPath(remote?.bookScrollId) || (remote && remote.pageNum > 0),
  );
  if (!local && hasRemoteLocation) return 'remote';
  if (!local) return 'none';
  if (!remote) return 'local';

  const hasBaseline =
    typeof local.serverPageNum === 'number' && Number.isFinite(local.serverPageNum);
  const remoteUnchanged = hasBaseline ? remoteMatchesBaseline(local, remote) : !hasRemoteLocation;

  if (local.pendingSync) {
    if (remoteUnchanged) return 'local';
    if (
      !normalizeXPath(local.xpath) &&
      local.percentage >= 1 &&
      !normalizeXPath(remote.bookScrollId) &&
      bookPages > 0 &&
      remote.pageNum >= bookPages
    ) {
      return 'local';
    }
    return 'conflict';
  }

  if (hasBaseline) {
    return remoteUnchanged ? 'local' : 'remote';
  }

  if (!hasRemoteLocation || !preferFurthest) return 'local';

  if (bookPages > 0 && remote.pageNum >= bookPages) {
    return local.percentage < 1 ? 'remote' : 'local';
  }
  if (local.percentage >= 1) return 'local';

  const normalizedLocalXPath = normalizeXPath(local.xpath);
  const normalizedRemoteXPath = normalizeXPath(remote.bookScrollId);
  if (normalizedLocalXPath && normalizedRemoteXPath) {
    if (normalizedLocalXPath === normalizedRemoteXPath) {
      if (bookPages > 0 && toKavitaPageNumber(local.percentage, bookPages) === remote.pageNum) {
        return 'local';
      }
      const remotePercentage = bookPages > 0 ? remote.pageNum / bookPages : 0;
      return chooseFurthestProgress(local.percentage, remotePercentage);
    }
    const location = compareKavitaLocations(normalizedLocalXPath, normalizedRemoteXPath);
    return location === 'remote' ? 'remote' : 'local';
  }

  const remotePercentage = bookPages > 0 ? remote.pageNum / bookPages : 0;
  return chooseFurthestProgress(local.percentage, remotePercentage);
}
