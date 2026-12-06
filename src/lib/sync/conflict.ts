import { kavitaXPathSteps, parseKavitaXPath, scopeKavitaXPath } from '../reader/kavita-xpath';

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
  if (totalPages === 1) {
    return percentage > 0 ? 1 : 0;
  }
  const hasSpine = Number.isInteger(spineIndex) && spineIndex !== undefined && spineIndex >= 0;
  const nearestPage = hasSpine
    ? downloadedPages && downloadedPages > 0 && downloadedPages !== totalPages
      ? Math.max(
          spineIndex > 0 || percentage > 0 ? 1 : 0,
          Math.round(((spineIndex + 1) / downloadedPages) * totalPages),
        )
      : spineIndex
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

function normalizeLocatorXPath(xpath: string | null | undefined): string | null {
  const trimmed = xpath?.trim().replace(/\/+$/, '');
  return trimmed ? trimmed : null;
}

function normalizeScopedLocatorXPath(
  xpath: string | null | undefined,
  pageNum: number | null | undefined,
  bookPages: number,
  incompatibleSpine: boolean,
): string | null {
  const scoped =
    !incompatibleSpine && bookPages > 0 ? scopeKavitaXPath(xpath, pageNum, bookPages) : xpath;
  return normalizeLocatorXPath(scoped);
}

function remoteMatchesServerBaseline(
  local: OpenLocalProgress,
  remote: OpenRemoteProgress,
  bookPages: number,
  incompatibleSpine: boolean,
): boolean {
  const baselinePageNum = local.serverPageNum ?? null;
  const rawBaselineXpath = normalizeLocatorXPath(local.serverXpath);
  if (baselinePageNum === null && rawBaselineXpath === null) {
    return false;
  }
  if (baselinePageNum !== null && remote.pageNum !== baselinePageNum) {
    return false;
  }
  const remoteXpath = normalizeScopedLocatorXPath(
    remote.bookScrollId,
    remote.pageNum,
    bookPages,
    incompatibleSpine,
  );
  if (baselinePageNum === 0 && remote.pageNum === 0 && remoteXpath === null) {
    return true;
  }
  const baselineXpath = normalizeScopedLocatorXPath(
    local.serverXpath,
    baselinePageNum,
    bookPages,
    incompatibleSpine,
  );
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
  if (!remote) return 'local';

  const incompatibleSpine = Boolean(
    downloadedPages && downloadedPages > 0 && bookPages > 0 && downloadedPages !== bookPages,
  );

  const hasBaseline =
    typeof local.serverPageNum === 'number' && Number.isFinite(local.serverPageNum);
  const remoteUnchanged = hasBaseline
    ? remoteMatchesServerBaseline(local, remote, bookPages, incompatibleSpine)
    : !hasRemoteLocation;

  const remoteCompleted =
    bookPages > 1
      ? remote.pageNum >= bookPages
      : bookPages === 1 && remote.pageNum >= 1 && !normalizeLocatorXPath(remote.bookScrollId);

  if (local.pendingSync) {
    if (remoteUnchanged) return 'local';
    if (
      !normalizeLocatorXPath(local.xpath) &&
      local.percentage >= 1 &&
      !normalizeLocatorXPath(remote.bookScrollId) &&
      remoteCompleted
    ) {
      return 'local';
    }
    return 'conflict';
  }

  if (hasBaseline && !incompatibleSpine) {
    return remoteUnchanged ? 'local' : 'remote';
  }

  if (!hasRemoteLocation || !preferFurthest) return 'local';

  if (preferFurthest && remote && remoteCompleted) {
    return local.percentage < 1 ? 'remote' : 'local';
  }

  if (preferFurthest && remote) {
    if (local.percentage >= 1) return 'local';
    if (!incompatibleSpine && local.xpath && remote.bookScrollId) {
      const parsedInitialLocal = parseKavitaXPath(local.xpath);
      const fallbackLocalPageNum =
        local.serverPageNum ??
        toKavitaPageNumber(
          local.percentage,
          bookPages,
          parsedInitialLocal?.spineIndex,
          downloadedPages,
        );
      const scopedLocal =
        (bookPages > 0
          ? scopeKavitaXPath(local.xpath, fallbackLocalPageNum, bookPages)
          : local.xpath) ?? local.xpath;
      const scopedRemote =
        (bookPages > 0
          ? scopeKavitaXPath(remote.bookScrollId, remote.pageNum, bookPages)
          : remote.bookScrollId) ?? remote.bookScrollId;
      if (normalizeLocatorXPath(scopedLocal) === normalizeLocatorXPath(scopedRemote)) {
        const parsedScopedLocal = parseKavitaXPath(scopedLocal);
        const spinePageNum =
          parsedScopedLocal !== null
            ? toKavitaPageNumber(
                local.percentage,
                bookPages,
                parsedScopedLocal.spineIndex,
                downloadedPages,
              )
            : null;
        const percentPageNum = toKavitaPageNumber(
          local.percentage,
          bookPages,
          undefined,
          downloadedPages,
        );
        if (spinePageNum === remote.pageNum || percentPageNum === remote.pageNum) {
          return 'local';
        }
        const remotePercentage = bookPages > 1 ? remote.pageNum / bookPages : 0;
        return chooseFurthestProgress(local.percentage, remotePercentage);
      }
      const location = compareKavitaLocations(scopedLocal, scopedRemote);
      return location === 'remote' ? 'remote' : 'local';
    }
    const remotePercentage =
      bookPages > 1
        ? remote.pageNum / bookPages
        : bookPages === 1
          ? normalizeLocatorXPath(remote.bookScrollId)
            ? Number.EPSILON
            : remote.pageNum
          : 0;
    return chooseFurthestProgress(local.percentage, remotePercentage);
  }

  return 'local';
}
