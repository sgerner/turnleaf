// @vitest-environment jsdom

import { mount, tick, unmount } from 'svelte';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { setLocalePreference } from '../i18n/index.svelte';
import ConfirmDialog from './ConfirmDialog.svelte';

describe('ConfirmDialog', () => {
  let host: HTMLDivElement;
  let trigger: HTMLButtonElement;
  let mounted: ReturnType<typeof mount> | null = null;

  beforeEach(() => {
    Element.prototype.animate ??= (() => {
      const animation = {
        onfinish: null as (() => void) | null,
        cancel: () => {},
        finish: () => {},
      };
      queueMicrotask(() => animation.onfinish?.());
      return animation as unknown as Animation;
    }) as typeof Element.prototype.animate;
    document.body.innerHTML = '';
    trigger = document.createElement('button');
    trigger.type = 'button';
    trigger.textContent = 'Delete item';
    host = document.createElement('div');
    document.body.append(trigger, host);
    trigger.focus();
  });

  afterEach(async () => {
    if (mounted) {
      await unmount(mounted);
      mounted = null;
    }
    await setLocalePreference('system');
    document.body.innerHTML = '';
  });

  it('renders an alertdialog with ARIA labelling and focuses Cancel first', async () => {
    const onConfirm = vi.fn();
    const onCancel = vi.fn();
    mounted = mount(ConfirmDialog, {
      target: host,
      props: {
        title: 'Delete highlight?',
        description: 'This permanently deletes your highlight.',
        confirmLabel: 'Delete highlight',
        onConfirm,
        onCancel,
      },
    });
    await tick();

    const dialog = host.querySelector<HTMLElement>('[role="alertdialog"]');
    expect(dialog).not.toBeNull();
    expect(dialog?.getAttribute('aria-modal')).toBe('true');

    const labelledBy = dialog?.getAttribute('aria-labelledby');
    const describedBy = dialog?.getAttribute('aria-describedby');
    expect(labelledBy).toBeTruthy();
    expect(describedBy).toBeTruthy();
    expect(document.getElementById(labelledBy!)?.textContent?.trim()).toBe('Delete highlight?');
    expect(document.getElementById(describedBy!)?.textContent).toContain(
      'This permanently deletes your highlight.',
    );

    const buttons = Array.from(dialog!.querySelectorAll('button'));
    expect(buttons.map((button) => button.textContent?.trim())).toEqual([
      'Cancel',
      'Delete highlight',
    ]);
    expect(document.activeElement).toBe(buttons[0]);
  });

  it('traps Tab navigation and restores focus to opener on Escape', async () => {
    const onCancel = vi.fn();
    mounted = mount(ConfirmDialog, {
      target: host,
      props: {
        title: 'Delete bookmark?',
        description: 'Remove custom bookmark?',
        confirmLabel: 'Delete bookmark',
        onConfirm: vi.fn(),
        onCancel,
      },
    });
    await tick();

    const dialog = host.querySelector<HTMLElement>('[role="alertdialog"]')!;
    const [cancelButton, confirmButton] = Array.from(dialog.querySelectorAll('button'));

    confirmButton!.focus();
    const forwardTab = new KeyboardEvent('keydown', {
      key: 'Tab',
      bubbles: true,
      cancelable: true,
    });
    dialog.dispatchEvent(forwardTab);
    expect(forwardTab.defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(cancelButton);

    const backwardTab = new KeyboardEvent('keydown', {
      key: 'Tab',
      shiftKey: true,
      bubbles: true,
      cancelable: true,
    });
    dialog.dispatchEvent(backwardTab);
    expect(backwardTab.defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(confirmButton);

    const escape = new KeyboardEvent('keydown', {
      key: 'Escape',
      bubbles: true,
      cancelable: true,
    });
    dialog.dispatchEvent(escape);
    expect(escape.defaultPrevented).toBe(true);
    expect(onCancel).toHaveBeenCalledOnce();

    await unmount(mounted);
    mounted = null;
    await tick();
    expect(document.activeElement).toBe(trigger);
  });

  it('blocks duplicate submission and Escape dismissal while busy', async () => {
    let resolveConfirm: (() => void) | null = null;
    const onConfirm = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          resolveConfirm = resolve;
        }),
    );
    const onCancel = vi.fn();
    mounted = mount(ConfirmDialog, {
      target: host,
      props: {
        title: 'Delete this server?',
        description: 'Removes the server connection.',
        confirmLabel: 'Delete now',
        busyLabel: 'Deleting...',
        onConfirm,
        onCancel,
      },
    });
    await tick();

    const dialog = host.querySelector<HTMLElement>('[role="alertdialog"]')!;
    const [, confirmButton] = Array.from(dialog.querySelectorAll('button'));

    confirmButton!.click();
    await tick();

    expect(onConfirm).toHaveBeenCalledOnce();
    expect(confirmButton!.disabled).toBe(true);
    expect(confirmButton!.textContent?.trim()).toBe('Deleting...');

    dialog.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }),
    );
    expect(onCancel).not.toHaveBeenCalled();

    resolveConfirm!();
    await tick();
  });

  it('keeps the dialog usable and restores focus if confirming fails', async () => {
    const onConfirm = vi.fn(async () => {
      throw new Error('storage failed');
    });
    const onCancel = vi.fn();
    mounted = mount(ConfirmDialog, {
      target: host,
      props: {
        title: 'Mark as read?',
        description: 'This updates the saved reading position.',
        confirmLabel: 'Mark as read',
        onConfirm,
        onCancel,
      },
    });
    await tick();

    const dialog = host.querySelector<HTMLElement>('[role="alertdialog"]')!;
    const [cancelButton, confirmButton] = Array.from(dialog.querySelectorAll('button'));
    confirmButton!.click();
    await vi.waitFor(() => expect(dialog.querySelector('[role="alert"]')).not.toBeNull());

    expect(onConfirm).toHaveBeenCalledOnce();
    expect(confirmButton!.disabled).toBe(false);
    expect(dialog.querySelector('[role="alert"]')?.textContent).toContain(
      'The action could not be completed. Try again.',
    );

    cancelButton!.click();
    expect(onCancel).toHaveBeenCalledOnce();
    await unmount(mounted);
    mounted = null;
    await tick();
    expect(document.activeElement).toBe(trigger);
  });

  it('supports z-40 backdrop layering and restores focus to fallbackFocus when opener disconnects', async () => {
    const fallback = document.createElement('button');
    fallback.type = 'button';
    fallback.textContent = 'Show reading controls';
    document.body.append(fallback);

    mounted = mount(ConfirmDialog, {
      target: host,
      props: {
        title: 'Move to Kavita’s latest position?',
        description: 'Kavita has a different reading position saved.',
        cancelLabel: 'Stay here',
        confirmLabel: 'Go to latest position',
        tone: 'primary',
        zIndexClass: 'z-40',
        opener: trigger,
        fallbackFocus: () => fallback,
        onConfirm: vi.fn(),
        onCancel: vi.fn(),
      },
    });
    await tick();

    const dialog = host.querySelector<HTMLElement>('[role="alertdialog"]')!;
    const buttons = dialog.querySelectorAll<HTMLButtonElement>('button');
    expect(document.activeElement).toBe(buttons[1]);
    expect(dialog.closest('.z-40')).not.toBeNull();
    expect(dialog.closest('.z-60')).toBeNull();

    trigger.remove();
    await unmount(mounted);
    mounted = null;
    await tick();
    expect(document.activeElement).toBe(fallback);
  });

  it('localizes default Cancel button and retry error message in zh-Hans', async () => {
    await setLocalePreference('zh-Hans');
    const onConfirm = vi.fn(async () => {
      throw new Error('failed');
    });
    mounted = mount(ConfirmDialog, {
      target: host,
      props: {
        title: '删除书签？',
        description: '此操作无法撤销。',
        confirmLabel: '删除书签',
        onConfirm,
        onCancel: vi.fn(),
      },
    });
    await tick();

    const dialog = host.querySelector<HTMLElement>('[role="alertdialog"]')!;
    const [cancelButton, confirmButton] = Array.from(dialog.querySelectorAll('button'));
    expect(cancelButton?.textContent?.trim()).toBe('取消');

    confirmButton!.click();
    await vi.waitFor(() => expect(dialog.querySelector('[role="alert"]')).not.toBeNull());
    expect(dialog.querySelector('[role="alert"]')?.textContent?.trim()).toBe(
      '无法完成该操作，请重试。',
    );
  });

  it('disables only the confirm button when confirmDisabled is true while keeping Cancel active', async () => {
    const onConfirm = vi.fn();
    const onCancel = vi.fn();
    mounted = mount(ConfirmDialog, {
      target: host,
      props: {
        title: 'Delete this server?',
        description: 'This clears downloaded books and saved credentials.',
        confirmLabel: 'Delete now',
        confirmDisabled: true,
        onConfirm,
        onCancel,
      },
    });
    await tick();

    const dialog = host.querySelector<HTMLElement>('[role="alertdialog"]')!;
    const [cancelButton, confirmButton] = Array.from(dialog.querySelectorAll('button'));
    expect(cancelButton?.disabled).toBe(false);
    expect(confirmButton?.disabled).toBe(true);

    confirmButton!.click();
    expect(onConfirm).not.toHaveBeenCalled();

    cancelButton!.click();
    expect(onCancel).toHaveBeenCalledOnce();
  });

  it('renders custom errorMessage, hides it while submitting, and restores opener focus if canceled after onConfirm returns false', async () => {
    let resolveAttempt: ((value: boolean) => void) | null = null;
    const onConfirm = vi.fn(
      () =>
        new Promise<boolean>((resolve) => {
          resolveAttempt = resolve;
        }),
    );
    const onCancel = vi.fn(() => {
      if (mounted) {
        void unmount(mounted);
        mounted = null;
      }
    });

    mounted = mount(ConfirmDialog, {
      target: host,
      props: {
        title: 'Remove Out of Print Edition permanently?',
        description: 'This book is no longer on Kavita.',
        confirmLabel: 'Remove permanently',
        errorMessage: 'Could not remove Out of Print Edition: Storage locked.',
        opener: trigger,
        onConfirm,
        onCancel,
      },
    });
    await tick();

    const dialog = host.querySelector<HTMLElement>('[role="alertdialog"]')!;
    expect(dialog.querySelector('[role="alert"]')?.textContent?.trim()).toBe(
      'Could not remove Out of Print Edition: Storage locked.',
    );
    const describedById = dialog.getAttribute('aria-describedby')!;
    expect(document.getElementById(describedById)?.textContent).toContain(
      'Could not remove Out of Print Edition: Storage locked.',
    );

    const [cancelButton, confirmButton] = Array.from(dialog.querySelectorAll('button'));
    confirmButton!.click();
    await tick();

    // Error alert hides while retry is in flight and both buttons + external requestCancel() lock
    expect(dialog.querySelector('[role="alert"]')).toBeNull();
    expect(cancelButton?.disabled).toBe(true);
    expect(confirmButton?.disabled).toBe(true);
    (mounted as { requestCancel: () => void }).requestCancel();
    expect(onCancel).not.toHaveBeenCalled();

    resolveAttempt!(false);
    await vi.waitFor(() => expect(cancelButton?.disabled).toBe(false));
    expect(dialog.querySelector('[role="alert"]')?.textContent?.trim()).toBe(
      'Could not remove Out of Print Edition: Storage locked.',
    );

    // Canceling after a soft-failed confirmation still restores focus to opener
    (mounted as { requestCancel: () => void }).requestCancel();
    await vi.waitFor(() => expect(document.activeElement).toBe(trigger));
    expect(onCancel).toHaveBeenCalledOnce();
  });

  it('splits header and scrollable body, exposes keyboard scroll region on overflow, and forwards scroll keys', async () => {
    mounted = mount(ConfirmDialog, {
      target: host,
      props: {
        title: 'Reset local library for this server?',
        description: 'Long warning copy that overflows on compact screens at 200% text.',
        confirmLabel: 'Reset local data',
        onConfirm: vi.fn(),
        onCancel: vi.fn(),
      },
    });
    await tick();

    const dialog = host.querySelector<HTMLElement>('[role="alertdialog"]')!;
    const header = dialog.querySelector<HTMLElement>(':scope > .confirm-dialog-header')!;
    const body = dialog.querySelector<HTMLElement>(':scope > .confirm-dialog-body')!;
    const footer = body.querySelector<HTMLElement>('.confirm-dialog-footer')!;
    expect(header).not.toBeNull();
    expect(body).not.toBeNull();
    expect(footer).not.toBeNull();
    expect(header.classList.contains('shrink-0')).toBe(true);
    expect(body.hasAttribute('data-scrollable-region')).toBe(true);
    expect(body.scrollTop).toBe(0);

    // Simulate vertical overflow on body
    Object.defineProperty(body, 'clientHeight', { configurable: true, value: 120 });
    Object.defineProperty(body, 'scrollHeight', { configurable: true, value: 400 });
    body.scrollTop = 0;
    window.dispatchEvent(new Event('resize'));
    await vi.waitFor(() => expect(body.getAttribute('tabindex')).toBe('0'));
    expect(body.getAttribute('role')).toBe('region');
    expect(body.getAttribute('aria-labelledby')).toBe(dialog.getAttribute('aria-labelledby'));
    expect(body.getAttribute('data-scroll-fade-bottom')).toBe('true');

    // ArrowDown from focused Cancel button forwards scroll to body
    const cancelButton = footer.querySelector<HTMLButtonElement>('button')!;
    cancelButton.focus();
    const arrowDown = new KeyboardEvent('keydown', {
      key: 'ArrowDown',
      bubbles: true,
      cancelable: true,
    });
    cancelButton.dispatchEvent(arrowDown);
    expect(arrowDown.defaultPrevented).toBe(true);
    expect(body.scrollTop).toBeGreaterThan(0);

    // End and Home scroll to bottom and top
    const endEvent = new KeyboardEvent('keydown', { key: 'End', bubbles: true, cancelable: true });
    cancelButton.dispatchEvent(endEvent);
    expect(endEvent.defaultPrevented).toBe(true);
    expect(body.scrollTop).toBe(280);

    const homeEvent = new KeyboardEvent('keydown', {
      key: 'Home',
      bubbles: true,
      cancelable: true,
    });
    cancelButton.dispatchEvent(homeEvent);
    expect(homeEvent.defaultPrevented).toBe(true);
    expect(body.scrollTop).toBe(0);
  });
});
