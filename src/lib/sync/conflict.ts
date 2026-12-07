import {
  deriveLocatorSpineIndex,
  kavitaXPathSteps,
  parseKavitaXPath,
  scopeKavitaXPath,
} from '../reader/kavita-xpath';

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
  completed?: boolean,
): number {
  if (!Number.isFinite(percentage) || totalPages <= 0) return 0;
  const incompatibleSpine = Boolean(
    downloadedPages && downloadedPages > 0 && downloadedPages !== totalPages,
  );
  if (completed === true && !incompatibleSpine) {
    return totalPages;
  }
  if (totalPages === 1) {
    return percentage > 0 ? 1 : 0;
  }
  const hasSpine = Number.isInteger(spineIndex) && spineIndex !== undefined && spineIndex >= 0;
  const nearestPage = hasSpine
    ? incompatibleSpine
      ? Math.max(
          spineIndex > 0 || percentage > 0 ? 1 : 0,
          Math.round(((spineIndex + 1) / downloadedPages!) * totalPages),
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

function localMatchesLegacyRemotePage(
  local: OpenLocalProgress,
  remotePageNum: number,
  bookPages: number,
  downloadedPages?: number | null,
): boolean {
  const derivedSpineIndex = deriveLocatorSpineIndex(local.xpath, local.cfi);
  if (
    derivedSpineIndex !== undefined &&
    toKavitaPageNumber(local.percentage, bookPages, derivedSpineIndex, downloadedPages) ===
      remotePageNum
  ) {
    return true;
  }
  if (derivedSpineIndex !== undefined && bookPages > 1) {
    const legacyPageNum =
      downloadedPages && downloadedPages > 0 && downloadedPages !== bookPages
        ? Math.max(
            derivedSpineIndex > 0 || local.percentage > 0 ? 1 : 0,
            Math.round(((derivedSpineIndex + 1) / downloadedPages) * bookPages),
          )
        : derivedSpineIndex + 1;
    if (Math.min(Math.max(0, bookPages - 1), legacyPageNum) === remotePageNum) return true;
  }
  return (
    toKavitaPageNumber(local.percentage, bookPages, undefined, downloadedPages) === remotePageNum
  );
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
  const hasRemoteLocation =
    normalizeLocatorXPath(remote?.bookScrollId) !== null || Boolean(remote && remote.pageNum > 0);
  if (!local && hasRemoteLocation) return 'remote';
  if (!local) return 'none';
  if (!remote) return 'local';

  const incompatibleSpine = Boolean(
    downloadedPages && downloadedPages > 0 && bookPages > 0 && downloadedPages !== bookPages,
  );

  const hasBaseline =
    typeof local.serverPageNum === 'number' && Number.isFinite(local.serverPageNum);
  const remoteUnchanged =
    !hasRemoteLocation ||
    (hasBaseline && remoteMatchesServerBaseline(local, remote, bookPages, incompatibleSpine));

  const remoteCompleted =
    bookPages > 1
      ? remote.pageNum >= bookPages
      : bookPages === 1 && remote.pageNum >= 1 && !normalizeLocatorXPath(remote.bookScrollId);

  if (local.pendingSync) {
    if (remoteUnchanged) return 'local';
    if (
      local.percentage >= 1 &&
      bookPages > 0 &&
      remote.pageNum >= bookPages &&
      (!incompatibleSpine ||
        (!normalizeLocatorXPath(local.xpath) && !normalizeLocatorXPath(remote.bookScrollId)))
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
    const normalizedLocalXPath = normalizeLocatorXPath(local.xpath);
    const normalizedRemoteXPath = normalizeLocatorXPath(remote.bookScrollId);
    if (!incompatibleSpine && normalizedLocalXPath && normalizedRemoteXPath) {
      const parsedInitialLocal = parseKavitaXPath(normalizedLocalXPath);
      const fallbackLocalPageNum =
        local.serverPageNum ??
        toKavitaPageNumber(
          local.percentage,
          bookPages,
          parsedInitialLocal?.spineIndex ?? deriveLocatorSpineIndex(local.xpath, local.cfi),
          downloadedPages,
          local.percentage >= 1,
        );
      const scopedLocal =
        (bookPages > 0
          ? scopeKavitaXPath(normalizedLocalXPath, fallbackLocalPageNum, bookPages)
          : normalizedLocalXPath) ?? normalizedLocalXPath;
      const scopedRemote =
        (bookPages > 0
          ? scopeKavitaXPath(normalizedRemoteXPath, remote.pageNum, bookPages)
          : normalizedRemoteXPath) ?? normalizedRemoteXPath;
      if (normalizeLocatorXPath(scopedLocal) === normalizeLocatorXPath(scopedRemote)) {
        if (
          localMatchesLegacyRemotePage(
            { ...local, xpath: scopedLocal },
            remote.pageNum,
            bookPages,
            downloadedPages,
          )
        ) {
          return 'local';
        }
        const remotePercentage = bookPages > 1 ? remote.pageNum / bookPages : 0;
        return chooseFurthestProgress(local.percentage, remotePercentage);
      }
      const location = compareKavitaLocations(scopedLocal, scopedRemote);
      return location === 'remote' ? 'remote' : 'local';
    }
    if (
      !incompatibleSpine &&
      !normalizedLocalXPath &&
      !normalizedRemoteXPath &&
      localMatchesLegacyRemotePage(local, remote.pageNum, bookPages, downloadedPages)
    ) {
      return 'local';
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
