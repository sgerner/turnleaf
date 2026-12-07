export class EpubTransferError extends Error {
  constructor(
    readonly status: number | undefined,
    readonly connectionFailed: boolean,
    readonly transportDenied = false,
    readonly invalidUrl = false,
    readonly storageFull = false,
  ) {
    super('The EPUB transfer failed.');
  }
}

export class CoverTransferError extends Error {
  constructor(
    readonly status: number | undefined,
    readonly connectionFailed = false,
    readonly transportDenied = false,
    readonly invalidUrl = false,
    readonly storageFull = false,
  ) {
    super(
      status === undefined
        ? 'The cover transfer failed.'
        : `The cover transfer failed (${status}).`,
    );
    this.name = 'CoverTransferError';
  }
}
