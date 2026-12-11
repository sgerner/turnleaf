<script lang="ts">
  import { onMount } from 'svelte';
  import { observeScrollableRegion, trapModalKeydown } from '../a11y/modal-focus';
  import { motionFade } from '../a11y/motion';
  import { scrollElementByPage } from '../a11y/stage-scroll';
  import { t } from '../i18n/index.svelte';
  import type { ReaderIllustration } from '../reader/session';

  const ZOOM_STEP = 1.35;
  const KEYBOARD_PAN_STEP_PX = 64;
  const KEYBOARD_PAN_FAST_STEP_PX = 160;
  const CAPTION_LINE_SCROLL_PX = 40;
  const CAPTION_PAGE_SCROLL_RATIO = 0.875;
  const MIN_STAGE_HEIGHT_PX = 120;
  const FALLBACK_STAGE_WIDTH = 390;
  const FALLBACK_STAGE_HEIGHT = 700;
  const TAP_SLOP_PX = 10;
  const DOUBLE_TAP_MAX_DELAY_MS = 320;
  const DOUBLE_TAP_MAX_DISTANCE_PX = 32;
  const TOUCH_DBLCLICK_SUPPRESS_MS = 400;

  type ActivePointer = {
    id: number;
    x: number;
    y: number;
  };

  type PinchGesture = {
    startDistance: number;
    startMidX: number;
    startMidY: number;
    startScale: number;
    startPanX: number;
    startPanY: number;
  };

  type SingleTapCandidate = {
    pointerId: number;
    pointerType: string;
    startX: number;
    startY: number;
    startedInsideImage: boolean;
    maxTravel: number;
    invalidated: boolean;
  };

  let {
    illustration,
    inert = false,
    onClose,
    onOutroEnd,
    dialogElement = $bindable<HTMLElement | null>(null),
  }: {
    illustration: ReaderIllustration;
    inert?: boolean;
    onClose: () => void;
    onOutroEnd?: () => void;
    dialogElement?: HTMLElement | null;
  } = $props();

  let stageElement = $state<HTMLDivElement | null>(null);
  let captionElement = $state<HTMLElement | null>(null);
  let imageElement = $state<HTMLImageElement | null>(null);
  let zoomOutButton = $state<HTMLButtonElement | null>(null);
  let zoomInButton = $state<HTMLButtonElement | null>(null);
  let stageWidth = $state(
    typeof window !== 'undefined' && window.innerWidth > 0
      ? window.innerWidth
      : FALLBACK_STAGE_WIDTH,
  );
  let stageHeight = $state(
    typeof window !== 'undefined' && window.innerHeight > 0
      ? Math.max(MIN_STAGE_HEIGHT_PX, window.innerHeight - 140)
      : FALLBACK_STAGE_HEIGHT,
  );
  let loadedDimensions = $state<{ src: string; width: number; height: number } | null>(null);
  let userScale = $state<{ src: string; value: number } | null>(null);
  let userPan = $state<{ src: string; x: number; y: number }>({ src: '', x: 0, y: 0 });
  let surfaceOverride = $state<{ src: string; initial: boolean; value: boolean } | null>(null);
  let isDragging = $state(false);

  let activePointers: ActivePointer[] = [];
  let dragLastPoint: { x: number; y: number } | null = null;
  let pinchGesture: PinchGesture | null = null;
  let singleTapCandidate: SingleTapCandidate | null = null;
  let lastTouchTap: { time: number; x: number; y: number } | null = null;
  let lastTouchDoubleTapAt = 0;
  let lastPointerDragAt = 0;
  let backdropClosedByPointerAt = 0;

  const naturalWidth = $derived(
    loadedDimensions?.src === illustration.src && loadedDimensions.width > 0
      ? loadedDimensions.width
      : Math.max(1, illustration.naturalWidth),
  );

  const naturalHeight = $derived(
    loadedDimensions?.src === illustration.src && loadedDimensions.height > 0
      ? loadedDimensions.height
      : Math.max(1, illustration.naturalHeight),
  );

  const fitScale = $derived.by(() => {
    const widthRatio = Math.max(1, stageWidth) / naturalWidth;
    const heightRatio = Math.max(1, stageHeight) / naturalHeight;
    const nextFit = Math.min(widthRatio, heightRatio);
    return Number.isFinite(nextFit) && nextFit > 0 ? nextFit : 1;
  });

  const minScale = $derived(Math.min(fitScale, 1));
  const maxScale = $derived(Math.max(4, fitScale * 6));

  function clampScaleValue(value: number): number {
    if (!Number.isFinite(value) || value <= 0) return fitScale;
    return Math.min(maxScale, Math.max(minScale, value));
  }

  function maxPanFor(renderedSize: number, containerSize: number): number {
    return Math.max(0, (renderedSize - containerSize) / 2);
  }

  function clampPanValue(value: number, maxOffset: number): number {
    if (!Number.isFinite(value) || maxOffset <= 0) return 0;
    return Math.min(maxOffset, Math.max(-maxOffset, value));
  }

  const scale = $derived(
    userScale?.src === illustration.src ? clampScaleValue(userScale.value) : fitScale,
  );

  const renderedWidth = $derived(naturalWidth * scale);
  const renderedHeight = $derived(naturalHeight * scale);
  const maxPanX = $derived(maxPanFor(renderedWidth, stageWidth));
  const maxPanY = $derived(maxPanFor(renderedHeight, stageHeight));

  const panX = $derived(userPan.src === illustration.src ? clampPanValue(userPan.x, maxPanX) : 0);
  const panY = $derived(userPan.src === illustration.src ? clampPanValue(userPan.y, maxPanY) : 0);

  const canPan = $derived(maxPanX > 0.5 || maxPanY > 0.5);
  const canPanLeft = $derived(maxPanX > 0.5 && panX < maxPanX - 0.5);
  const canPanUp = $derived(maxPanY > 0.5 && panY < maxPanY - 0.5);
  const canPanDown = $derived(maxPanY > 0.5 && panY > -maxPanY + 0.5);
  const canPanRight = $derived(maxPanX > 0.5 && panX > -maxPanX + 0.5);
  const isFit = $derived(Math.abs(scale - fitScale) < 0.005);
  const isActualSize = $derived(Math.abs(scale - 1) < 0.005);
  const canZoomOut = $derived(scale > minScale + 0.002);
  const canZoomIn = $derived(scale < maxScale - 0.002);
  const zoomPercent = $derived(Math.max(1, Math.round(scale * 100)));
  const defaultLightSurface = $derived(Boolean(illustration.preferLightSurface));
  const lightSurface = $derived(
    surfaceOverride?.src === illustration.src && surfaceOverride.initial === defaultLightSurface
      ? surfaceOverride.value
      : defaultLightSurface,
  );

  const primaryCaption = $derived(illustration.caption || illustration.alt);
  const secondaryDescription = $derived(
    illustration.caption &&
      illustration.alt &&
      illustration.caption.toLowerCase() !== illustration.alt.toLowerCase()
      ? illustration.alt
      : '',
  );
  const hasMetadataFooter = $derived(Boolean(primaryCaption));
  const imageTextSource = $derived<'alt' | 'caption' | 'fallback'>(
    illustration.alt ? 'alt' : illustration.caption ? 'caption' : 'fallback',
  );
  const imageLang = $derived(
    imageTextSource === 'alt'
      ? illustration.altLang || undefined
      : imageTextSource === 'caption'
        ? illustration.captionLang || undefined
        : undefined,
  );
  const imageDir = $derived(
    imageTextSource === 'alt'
      ? illustration.altDir || undefined
      : imageTextSource === 'caption'
        ? illustration.captionDir || undefined
        : undefined,
  );
  const primaryCaptionLang = $derived(
    illustration.caption
      ? illustration.captionLang || undefined
      : illustration.alt
        ? illustration.altLang || undefined
        : undefined,
  );
  const primaryCaptionDir = $derived(
    illustration.caption
      ? illustration.captionDir || undefined
      : illustration.alt
        ? illustration.altDir || undefined
        : undefined,
  );
  const secondaryDescriptionLang = $derived(
    secondaryDescription ? illustration.altLang || undefined : undefined,
  );
  const secondaryDescriptionDir = $derived(
    secondaryDescription ? illustration.altDir || undefined : undefined,
  );

  function buildLocaleAttrs(
    lang: string | undefined,
    dir: ReaderIllustration['altDir'],
  ): { lang?: string; dir?: 'ltr' | 'rtl' | 'auto' } {
    return {
      ...(lang ? { lang } : {}),
      ...(dir ? { dir } : {}),
    };
  }

  const imageTextAttrs = $derived(buildLocaleAttrs(imageLang, imageDir));
  const primaryCaptionAttrs = $derived(buildLocaleAttrs(primaryCaptionLang, primaryCaptionDir));
  const secondaryDescriptionAttrs = $derived(
    buildLocaleAttrs(secondaryDescriptionLang, secondaryDescriptionDir),
  );

  function measureStage(): void {
    const el = stageElement;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    const measuredWidth = rect.width || el.clientWidth;
    const measuredHeight = rect.height || el.clientHeight;
    if (measuredWidth > 0 && measuredHeight > 0) {
      stageWidth = measuredWidth;
      stageHeight = measuredHeight;
      return;
    }
    if (typeof window !== 'undefined') {
      stageWidth = Math.max(240, window.innerWidth || FALLBACK_STAGE_WIDTH);
      stageHeight = Math.max(MIN_STAGE_HEIGHT_PX, (window.innerHeight || 844) - 140);
    }
  }

  $effect(() => {
    void primaryCaption;
    void secondaryDescription;
    if (!captionElement) {
      return;
    }
    queueMicrotask(() => {
      measureStage();
    });
  });

  onMount(() => {
    const syncMeasurements = () => {
      measureStage();
    };
    syncMeasurements();
    const el = stageElement;
    el?.addEventListener('click', handleStageClick);
    const observer =
      typeof ResizeObserver !== 'undefined' ? new ResizeObserver(syncMeasurements) : null;
    if (observer) {
      if (dialogElement) observer.observe(dialogElement);
      if (el) observer.observe(el);
      if (captionElement) observer.observe(captionElement);
    }
    window.addEventListener('resize', syncMeasurements);
    return () => {
      el?.removeEventListener('click', handleStageClick);
      observer?.disconnect();
      window.removeEventListener('resize', syncMeasurements);
    };
  });

  function handleImageLoad(event: Event): void {
    const img = event.currentTarget as HTMLImageElement | null;
    if (!img) return;
    if (img.naturalWidth > 0 && img.naturalHeight > 0 && !illustration.revokeOnClose) {
      loadedDimensions = {
        src: illustration.src,
        width: img.naturalWidth,
        height: img.naturalHeight,
      };
    }
    measureStage();
  }

  function captureZoomButtonFocus(): { outFocused: boolean; inFocused: boolean } {
    const focused = typeof document !== 'undefined' ? document.activeElement : null;
    return {
      outFocused: Boolean(zoomOutButton && focused === zoomOutButton),
      inFocused: Boolean(zoomInButton && focused === zoomInButton),
    };
  }

  function syncDisabledZoomFocus(focusState: { outFocused: boolean; inFocused: boolean }): void {
    if ((focusState.outFocused && !canZoomOut) || (focusState.inFocused && !canZoomIn)) {
      stageElement?.focus({ preventScroll: true });
    }
  }

  function applyScaleAtOffset(
    targetScale: number,
    focusOffsetX = 0,
    focusOffsetY = 0,
    baseScale = scale,
    basePanX = panX,
    basePanY = panY,
  ): void {
    const focusState = captureZoomButtonFocus();
    const nextScale = clampScaleValue(targetScale);
    const nextMaxPanX = maxPanFor(naturalWidth * nextScale, stageWidth);
    const nextMaxPanY = maxPanFor(naturalHeight * nextScale, stageHeight);
    const ratio = baseScale > 0 ? nextScale / baseScale : 1;
    const rawNextPanX = focusOffsetX - (focusOffsetX - basePanX) * ratio;
    const rawNextPanY = focusOffsetY - (focusOffsetY - basePanY) * ratio;
    userScale = { src: illustration.src, value: nextScale };
    userPan = {
      src: illustration.src,
      x: clampPanValue(rawNextPanX, nextMaxPanX),
      y: clampPanValue(rawNextPanY, nextMaxPanY),
    };
    syncDisabledZoomFocus(focusState);
  }

  function zoomIn(): void {
    if (!canZoomIn) return;
    applyScaleAtOffset(scale * ZOOM_STEP);
  }

  function zoomOut(): void {
    if (!canZoomOut) return;
    applyScaleAtOffset(scale / ZOOM_STEP);
  }

  function resetToFit(): void {
    const focusState = captureZoomButtonFocus();
    userScale = null;
    userPan = { src: illustration.src, x: 0, y: 0 };
    syncDisabledZoomFocus(focusState);
  }

  function resetToActualSize(): void {
    const focusState = captureZoomButtonFocus();
    userScale = { src: illustration.src, value: 1 };
    userPan = { src: illustration.src, x: 0, y: 0 };
    syncDisabledZoomFocus(focusState);
  }

  function toggleLightSurface(): void {
    surfaceOverride = {
      src: illustration.src,
      initial: defaultLightSurface,
      value: !lightSurface,
    };
  }

  function panBy(deltaX: number, deltaY: number): void {
    if (!canPan) return;
    userPan = {
      src: illustration.src,
      x: clampPanValue(panX + deltaX, maxPanX),
      y: clampPanValue(panY + deltaY, maxPanY),
    };
  }

  function panLeft(): void {
    if (!canPanLeft) return;
    panBy(KEYBOARD_PAN_STEP_PX, 0);
  }

  function panUp(): void {
    if (!canPanUp) return;
    panBy(0, KEYBOARD_PAN_STEP_PX);
  }

  function panDown(): void {
    if (!canPanDown) return;
    panBy(0, -KEYBOARD_PAN_STEP_PX);
  }

  function panRight(): void {
    if (!canPanRight) return;
    panBy(-KEYBOARD_PAN_STEP_PX, 0);
  }

  function stageFocusOffset(clientX: number, clientY: number): { x: number; y: number } {
    if (!stageElement) return { x: 0, y: 0 };
    const rect = stageElement.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return { x: 0, y: 0 };
    return {
      x: clientX - (rect.left + rect.width / 2),
      y: clientY - (rect.top + rect.height / 2),
    };
  }

  function pointerPairMetrics(
    first: ActivePointer,
    second: ActivePointer,
  ): { distance: number; midX: number; midY: number } {
    return {
      distance: Math.max(1, Math.hypot(second.x - first.x, second.y - first.y)),
      midX: (first.x + second.x) / 2,
      midY: (first.y + second.y) / 2,
    };
  }

  function resolveStageBounds(): { left: number; top: number; width: number; height: number } {
    const rect = stageElement?.getBoundingClientRect();
    if (rect && rect.width > 0 && rect.height > 0) {
      return { left: rect.left, top: rect.top, width: rect.width, height: rect.height };
    }
    return { left: 0, top: 0, width: Math.max(1, stageWidth), height: Math.max(1, stageHeight) };
  }

  function isPointInsideStage(clientX: number, clientY: number): boolean {
    const stage = resolveStageBounds();
    return (
      clientX >= stage.left &&
      clientX <= stage.left + stage.width &&
      clientY >= stage.top &&
      clientY <= stage.top + stage.height
    );
  }

  function isPointInsideImage(
    clientX: number,
    clientY: number,
    target: EventTarget | null,
  ): boolean {
    if (target instanceof Node && imageElement && imageElement.contains(target)) {
      return true;
    }
    const imgRect = imageElement?.getBoundingClientRect();
    if (imgRect && imgRect.width > 0 && imgRect.height > 0) {
      return (
        clientX >= imgRect.left &&
        clientX <= imgRect.right &&
        clientY >= imgRect.top &&
        clientY <= imgRect.bottom
      );
    }
    const stage = resolveStageBounds();
    const centerX = stage.left + stage.width / 2 + panX;
    const centerY = stage.top + stage.height / 2 + panY;
    const halfWidth = renderedWidth / 2;
    const halfHeight = renderedHeight / 2;
    return (
      clientX >= centerX - halfWidth &&
      clientX <= centerX + halfWidth &&
      clientY >= centerY - halfHeight &&
      clientY <= centerY + halfHeight
    );
  }

  function toggleStageZoomAt(clientX: number, clientY: number): void {
    measureStage();
    if (!isFit) {
      resetToFit();
      return;
    }
    const offset = isPointInsideStage(clientX, clientY)
      ? stageFocusOffset(clientX, clientY)
      : { x: 0, y: 0 };
    applyScaleAtOffset(clampScaleValue(Math.max(1, fitScale * 2)), offset.x, offset.y);
  }

  function handleStagePointerDown(event: PointerEvent): void {
    if (event.pointerType === 'mouse' && event.button !== 0) return;
    measureStage();
    stageElement?.setPointerCapture?.(event.pointerId);
    const existingIndex = activePointers.findIndex((entry) => entry.id === event.pointerId);
    const nextPoint: ActivePointer = {
      id: event.pointerId,
      x: event.clientX,
      y: event.clientY,
    };
    if (existingIndex >= 0) activePointers[existingIndex] = nextPoint;
    else activePointers.push(nextPoint);

    if (activePointers.length === 1) {
      dragLastPoint = { x: event.clientX, y: event.clientY };
      pinchGesture = null;
      isDragging = canPan;
      singleTapCandidate = {
        pointerId: event.pointerId,
        pointerType: event.pointerType,
        startX: event.clientX,
        startY: event.clientY,
        startedInsideImage: isPointInsideImage(event.clientX, event.clientY, event.target),
        maxTravel: 0,
        invalidated: false,
      };
    } else if (activePointers.length >= 2) {
      if (singleTapCandidate) {
        singleTapCandidate.invalidated = true;
      }
      lastTouchTap = null;
      const metrics = pointerPairMetrics(activePointers[0]!, activePointers[1]!);
      pinchGesture = {
        startDistance: metrics.distance,
        startMidX: metrics.midX,
        startMidY: metrics.midY,
        startScale: scale,
        startPanX: panX,
        startPanY: panY,
      };
      dragLastPoint = null;
      isDragging = false;
    }
  }

  function handleStagePointerMove(event: PointerEvent): void {
    const index = activePointers.findIndex((entry) => entry.id === event.pointerId);
    if (index < 0) return;
    activePointers[index] = {
      id: event.pointerId,
      x: event.clientX,
      y: event.clientY,
    };

    if (singleTapCandidate && singleTapCandidate.pointerId === event.pointerId) {
      const travel = Math.hypot(
        event.clientX - singleTapCandidate.startX,
        event.clientY - singleTapCandidate.startY,
      );
      if (travel > singleTapCandidate.maxTravel) {
        singleTapCandidate.maxTravel = travel;
      }
      if (travel > TAP_SLOP_PX) {
        singleTapCandidate.invalidated = true;
        lastPointerDragAt = Date.now();
      }
    }

    if (activePointers.length >= 2 && pinchGesture) {
      const focusState = captureZoomButtonFocus();
      const metrics = pointerPairMetrics(activePointers[0]!, activePointers[1]!);
      const targetScale = pinchGesture.startScale * (metrics.distance / pinchGesture.startDistance);
      const startOffset = stageFocusOffset(pinchGesture.startMidX, pinchGesture.startMidY);
      const midDeltaX = metrics.midX - pinchGesture.startMidX;
      const midDeltaY = metrics.midY - pinchGesture.startMidY;
      const nextScale = clampScaleValue(targetScale);
      const ratio = pinchGesture.startScale > 0 ? nextScale / pinchGesture.startScale : 1;
      const rawPanX = startOffset.x + midDeltaX - (startOffset.x - pinchGesture.startPanX) * ratio;
      const rawPanY = startOffset.y + midDeltaY - (startOffset.y - pinchGesture.startPanY) * ratio;
      const nextMaxPanX = maxPanFor(naturalWidth * nextScale, stageWidth);
      const nextMaxPanY = maxPanFor(naturalHeight * nextScale, stageHeight);
      userScale = { src: illustration.src, value: nextScale };
      userPan = {
        src: illustration.src,
        x: clampPanValue(rawPanX, nextMaxPanX),
        y: clampPanValue(rawPanY, nextMaxPanY),
      };
      syncDisabledZoomFocus(focusState);
      return;
    }

    if (activePointers.length === 1 && dragLastPoint) {
      const deltaX = event.clientX - dragLastPoint.x;
      const deltaY = event.clientY - dragLastPoint.y;
      dragLastPoint = { x: event.clientX, y: event.clientY };
      if (canPan) {
        isDragging = true;
        panBy(deltaX, deltaY);
      }
    }
  }

  function handleStagePointerEnd(event: PointerEvent): void {
    const candidate =
      singleTapCandidate && singleTapCandidate.pointerId === event.pointerId
        ? singleTapCandidate
        : null;
    if (candidate) {
      singleTapCandidate = null;
    }

    activePointers = activePointers.filter((entry) => entry.id !== event.pointerId);
    if (stageElement?.hasPointerCapture?.(event.pointerId)) {
      stageElement.releasePointerCapture(event.pointerId);
    }
    if (activePointers.length === 1) {
      const remaining = activePointers[0]!;
      dragLastPoint = { x: remaining.x, y: remaining.y };
      pinchGesture = null;
      isDragging = false;
    } else if (activePointers.length === 0) {
      dragLastPoint = null;
      pinchGesture = null;
      isDragging = false;
    }

    if (event.type === 'pointercancel') {
      lastTouchTap = null;
      return;
    }
    if (
      event.type !== 'pointerup' ||
      !candidate ||
      candidate.invalidated ||
      activePointers.length > 0
    ) {
      return;
    }

    const totalTravel = Math.max(
      candidate.maxTravel,
      Math.hypot(event.clientX - candidate.startX, event.clientY - candidate.startY),
    );
    if (totalTravel > TAP_SLOP_PX) return;

    const endedInsideImage = isPointInsideImage(event.clientX, event.clientY, event.target);
    if (
      !candidate.startedInsideImage &&
      !endedInsideImage &&
      isPointInsideStage(event.clientX, event.clientY)
    ) {
      lastTouchTap = null;
      backdropClosedByPointerAt = Date.now();
      onClose();
      return;
    }

    if (candidate.startedInsideImage && endedInsideImage && candidate.pointerType !== 'mouse') {
      const now = Date.now();
      if (
        lastTouchTap &&
        now - lastTouchTap.time <= DOUBLE_TAP_MAX_DELAY_MS &&
        Math.hypot(event.clientX - lastTouchTap.x, event.clientY - lastTouchTap.y) <=
          DOUBLE_TAP_MAX_DISTANCE_PX
      ) {
        lastTouchTap = null;
        lastTouchDoubleTapAt = now;
        toggleStageZoomAt(event.clientX, event.clientY);
      } else {
        lastTouchTap = { time: now, x: event.clientX, y: event.clientY };
      }
    }
  }

  function handleStageClick(event: MouseEvent): void {
    const now = Date.now();
    if (
      now - backdropClosedByPointerAt < TOUCH_DBLCLICK_SUPPRESS_MS ||
      now - lastPointerDragAt < TOUCH_DBLCLICK_SUPPRESS_MS
    ) {
      return;
    }
    measureStage();
    if (
      isPointInsideStage(event.clientX, event.clientY) &&
      !isPointInsideImage(event.clientX, event.clientY, event.target)
    ) {
      onClose();
    }
  }

  function handleStageWheel(event: WheelEvent): void {
    event.preventDefault();
    measureStage();
    const factor = event.deltaY < 0 ? 1.18 : 1 / 1.18;
    const offset = stageFocusOffset(event.clientX, event.clientY);
    applyScaleAtOffset(scale * factor, offset.x, offset.y);
  }

  function handleStageDoubleClick(event: MouseEvent): void {
    if (Date.now() - lastTouchDoubleTapAt < TOUCH_DBLCLICK_SUPPRESS_MS) return;
    measureStage();
    if (
      isPointInsideStage(event.clientX, event.clientY) &&
      !isPointInsideImage(event.clientX, event.clientY, event.target)
    ) {
      return;
    }
    toggleStageZoomAt(event.clientX, event.clientY);
  }

  function isCaptionEventOrFocus(event: KeyboardEvent): boolean {
    if (!captionElement) return false;
    if (event.target instanceof Node && captionElement.contains(event.target)) {
      return true;
    }
    return (
      typeof document !== 'undefined' &&
      document.activeElement instanceof Node &&
      captionElement.contains(document.activeElement)
    );
  }

  function isStageEventOrFocus(event: KeyboardEvent): boolean {
    if (!stageElement) return false;
    const targetInStage = event.target instanceof Node && stageElement.contains(event.target);
    const focusInStage =
      typeof document !== 'undefined' &&
      document.activeElement instanceof Node &&
      stageElement.contains(document.activeElement);
    return targetInStage && focusInStage;
  }

  function handleCaptionKeydown(event: KeyboardEvent): void {
    if (event.defaultPrevented || event.ctrlKey || event.metaKey || event.altKey) {
      return;
    }
    if (event.shiftKey && event.key !== ' ') {
      return;
    }
    const el = captionElement;
    if (!el) return;
    const overflowDelta = el.scrollHeight - el.clientHeight;
    if (el.clientHeight <= 0 || overflowDelta <= 1) return;
    const maxScrollTop = Math.max(0, overflowDelta);

    const pageStep = Math.max(
      CAPTION_LINE_SCROLL_PX,
      Math.round(el.clientHeight * CAPTION_PAGE_SCROLL_RATIO),
    );
    let nextScrollTop: number | null = null;
    if (event.key === 'ArrowDown') {
      nextScrollTop = Math.min(maxScrollTop, el.scrollTop + CAPTION_LINE_SCROLL_PX);
    } else if (event.key === 'ArrowUp') {
      nextScrollTop = Math.max(0, el.scrollTop - CAPTION_LINE_SCROLL_PX);
    } else if (event.key === 'PageDown') {
      nextScrollTop = Math.min(maxScrollTop, el.scrollTop + pageStep);
    } else if (event.key === 'PageUp') {
      nextScrollTop = Math.max(0, el.scrollTop - pageStep);
    } else if (event.key === ' ') {
      nextScrollTop = event.shiftKey
        ? Math.max(0, el.scrollTop - pageStep)
        : Math.min(maxScrollTop, el.scrollTop + pageStep);
    } else if (event.key === 'Home') {
      nextScrollTop = 0;
    } else if (event.key === 'End') {
      nextScrollTop = maxScrollTop;
    }
    if (nextScrollTop === null) return;
    event.preventDefault();
    if (el.scrollTop !== nextScrollTop) {
      el.scrollTop = nextScrollTop;
      el.dispatchEvent(new Event('scroll'));
    }
  }

  function handleDialogKeydown(event: KeyboardEvent): void {
    if (dialogElement) {
      trapModalKeydown(event, dialogElement, onClose);
    }
    if (event.defaultPrevented) return;
    if (event.ctrlKey || event.metaKey || event.altKey) return;

    const inCaption = isCaptionEventOrFocus(event);
    const inStage = isStageEventOrFocus(event);
    const step = event.shiftKey ? KEYBOARD_PAN_FAST_STEP_PX : KEYBOARD_PAN_STEP_PX;
    if (inStage && (event.key === '+' || event.key === '=')) {
      event.preventDefault();
      zoomIn();
    } else if (inStage && (event.key === '-' || event.key === '_')) {
      event.preventDefault();
      zoomOut();
    } else if (inStage && event.key === '0') {
      event.preventDefault();
      resetToFit();
    } else if (inStage && event.key === '1') {
      event.preventDefault();
      resetToActualSize();
    } else if (!inCaption && canPan && event.key === 'ArrowLeft') {
      event.preventDefault();
      panBy(step, 0);
    } else if (!inCaption && canPan && event.key === 'ArrowRight') {
      event.preventDefault();
      panBy(-step, 0);
    } else if (!inCaption && canPan && event.key === 'ArrowUp') {
      event.preventDefault();
      panBy(0, step);
    } else if (!inCaption && canPan && event.key === 'ArrowDown') {
      event.preventDefault();
      panBy(0, -step);
    } else if (!event.shiftKey && (event.key === 'PageDown' || event.key === 'PageUp')) {
      if (captionElement) {
        const overflowDelta = captionElement.scrollHeight - captionElement.clientHeight;
        if (captionElement.clientHeight > 0 && overflowDelta > 1) {
          event.preventDefault();
          scrollElementByPage(captionElement, event.key === 'PageDown' ? 'next' : 'previous', {
            clientHeight: captionElement.clientHeight,
            maxScrollTop: Math.max(0, overflowDelta),
          });
        }
      }
    }
  }
</script>

<div
  bind:this={dialogElement}
  id="reader-image-viewer"
  {inert}
  class="reader-image-viewer"
  role="dialog"
  aria-modal="true"
  aria-labelledby="reader-image-viewer-title"
  aria-describedby={hasMetadataFooter
    ? 'reader-image-viewer-caption reader-image-viewer-help'
    : 'reader-image-viewer-help'}
  tabindex="-1"
  onkeydown={handleDialogKeydown}
  onoutroend={onOutroEnd}
  transition:motionFade={{ duration: 120 }}
>
  <h2 id="reader-image-viewer-title" class="sr-only">
    {t('reader.imageViewer.title')}
  </h2>
  <p id="reader-image-viewer-help" class="sr-only">
    {t('reader.imageViewer.keyboardHelp')}
  </p>

  <header class="viewer-toolbar">
    <div class="viewer-controls">
      <button
        data-viewer-action="zoom-out"
        bind:this={zoomOutButton}
        class="btn preset-tonal-surface preset-outlined-surface-300-700 viewer-btn"
        type="button"
        disabled={!canZoomOut}
        aria-label={t('reader.imageViewer.zoomOut')}
        title={t('reader.imageViewer.zoomOut')}
        onclick={zoomOut}
      >
        <svg class="viewer-icon" aria-hidden="true" viewBox="0 0 24 24">
          <path fill="currentColor" d="M5 11h14v2H5v-2Z" />
        </svg>
      </button>

      <span class="viewer-zoom-readout tabular-nums" role="status" aria-live="polite">
        {t('reader.imageViewer.zoomLevel', { percent: zoomPercent })}
      </span>

      <button
        data-viewer-action="zoom-in"
        bind:this={zoomInButton}
        class="btn preset-tonal-surface preset-outlined-surface-300-700 viewer-btn"
        type="button"
        disabled={!canZoomIn}
        aria-label={t('reader.imageViewer.zoomIn')}
        title={t('reader.imageViewer.zoomIn')}
        onclick={zoomIn}
      >
        <svg class="viewer-icon" aria-hidden="true" viewBox="0 0 24 24">
          <path fill="currentColor" d="M11 5h2v6h6v2h-6v6h-2v-6H5v-2h6V5Z" />
        </svg>
      </button>

      <button
        class="btn viewer-btn viewer-text-btn {isFit
          ? 'preset-filled-primary-700-300'
          : 'preset-tonal-surface preset-outlined-surface-300-700'}"
        type="button"
        data-pressed-indicator
        aria-label={t('reader.imageViewer.fitAriaLabel')}
        aria-pressed={isFit}
        title={t('reader.imageViewer.fitAriaLabel')}
        onclick={resetToFit}
      >
        {t('reader.imageViewer.fit')}
      </button>

      <button
        class="btn viewer-btn viewer-text-btn {isActualSize
          ? 'preset-filled-primary-700-300'
          : 'preset-tonal-surface preset-outlined-surface-300-700'}"
        type="button"
        data-pressed-indicator
        aria-label={t('reader.imageViewer.actualSizeAriaLabel')}
        aria-pressed={isActualSize}
        title={t('reader.imageViewer.actualSizeAriaLabel')}
        onclick={resetToActualSize}
      >
        {t('reader.imageViewer.actualSize')}
      </button>

      <button
        class="btn viewer-btn viewer-text-btn {lightSurface
          ? 'preset-filled-primary-700-300'
          : 'preset-tonal-surface preset-outlined-surface-300-700'}"
        type="button"
        data-pressed-indicator
        aria-label={t('reader.imageViewer.paperAriaLabel')}
        aria-pressed={lightSurface}
        title={t('reader.imageViewer.paperAriaLabel')}
        onclick={toggleLightSurface}
      >
        {t('reader.imageViewer.paper')}
      </button>

      <button
        class="btn preset-tonal-surface preset-outlined-surface-300-700 viewer-btn"
        class:viewer-btn-limit={!canPanLeft}
        type="button"
        aria-label={t('reader.imageViewer.panLeft')}
        aria-disabled={!canPanLeft}
        title={t('reader.imageViewer.panLeft')}
        onclick={panLeft}
      >
        <svg class="viewer-icon" aria-hidden="true" viewBox="0 0 24 24">
          <path
            fill="currentColor"
            d="M20 11H7.83l5.59-5.59L12 4l-8 8 8 8 1.41-1.41L7.83 13H20v-2Z"
          />
        </svg>
      </button>

      <button
        class="btn preset-tonal-surface preset-outlined-surface-300-700 viewer-btn"
        class:viewer-btn-limit={!canPanUp}
        type="button"
        aria-label={t('reader.imageViewer.panUp')}
        aria-disabled={!canPanUp}
        title={t('reader.imageViewer.panUp')}
        onclick={panUp}
      >
        <svg class="viewer-icon" aria-hidden="true" viewBox="0 0 24 24">
          <path
            fill="currentColor"
            d="M4 12l1.41 1.41L11 7.83V20h2V7.83l5.58 5.59L20 12l-8-8-8 8Z"
          />
        </svg>
      </button>

      <button
        class="btn preset-tonal-surface preset-outlined-surface-300-700 viewer-btn"
        class:viewer-btn-limit={!canPanDown}
        type="button"
        aria-label={t('reader.imageViewer.panDown')}
        aria-disabled={!canPanDown}
        title={t('reader.imageViewer.panDown')}
        onclick={panDown}
      >
        <svg class="viewer-icon" aria-hidden="true" viewBox="0 0 24 24">
          <path
            fill="currentColor"
            d="M20 12l-1.41-1.41L13 16.17V4h-2v12.17l-5.58-5.59L4 12l8 8 8-8Z"
          />
        </svg>
      </button>

      <button
        class="btn preset-tonal-surface preset-outlined-surface-300-700 viewer-btn"
        class:viewer-btn-limit={!canPanRight}
        type="button"
        aria-label={t('reader.imageViewer.panRight')}
        aria-disabled={!canPanRight}
        title={t('reader.imageViewer.panRight')}
        onclick={panRight}
      >
        <svg class="viewer-icon" aria-hidden="true" viewBox="0 0 24 24">
          <path
            fill="currentColor"
            d="M12 4l-1.41 1.41L16.17 11H4v2h12.17l-5.58 5.59L12 20l8-8-8-8Z"
          />
        </svg>
      </button>
    </div>

    <button
      data-viewer-action="close"
      class="btn preset-tonal-surface preset-outlined-surface-300-700 viewer-btn viewer-close-btn"
      type="button"
      aria-label={t('reader.imageViewer.closeAriaLabel')}
      title={t('common.close')}
      onclick={onClose}
    >
      <svg class="viewer-icon" aria-hidden="true" viewBox="0 0 24 24">
        <path
          fill="currentColor"
          d="M18.3 5.71 12 12l6.3 6.29-1.41 1.42L10.59 13.4 4.29 19.71 2.88 18.29 9.17 12 2.88 5.71 4.29 4.29l6.3 6.3 6.29-6.3 1.42 1.42Z"
        />
      </svg>
    </button>
  </header>

  <!-- svelte-ignore a11y_no_noninteractive_tabindex -->
  <div
    bind:this={stageElement}
    class="viewer-stage"
    class:viewer-stage-pannable={canPan}
    class:viewer-stage-dragging={isDragging}
    role="region"
    aria-label={t('reader.imageViewer.canvasAriaLabel')}
    tabindex="0"
    onpointerdown={handleStagePointerDown}
    onpointermove={handleStagePointerMove}
    onpointerup={handleStagePointerEnd}
    onpointercancel={handleStagePointerEnd}
    onlostpointercapture={handleStagePointerEnd}
    onwheel={handleStageWheel}
    ondblclick={handleStageDoubleClick}
  >
    <img
      bind:this={imageElement}
      class="viewer-image"
      class:viewer-image-light-surface={lightSurface}
      src={illustration.src}
      alt={illustration.alt || illustration.caption || t('reader.imageViewer.illustrationAlt')}
      {...imageTextAttrs}
      draggable="false"
      onload={handleImageLoad}
      style:width={`${renderedWidth}px`}
      style:height={`${renderedHeight}px`}
      style:background-color={lightSurface
        ? 'color-mix(in oklab, var(--color-surface-50, #ffffff) 35%, #ffffff)'
        : undefined}
      style:transform={`translate3d(calc(-50% + ${panX}px), calc(-50% + ${panY}px), 0)`}
    />
  </div>

  {#if hasMetadataFooter}
    <!-- svelte-ignore a11y_no_noninteractive_element_interactions -->
    <footer
      bind:this={captionElement}
      id="reader-image-viewer-caption"
      class="viewer-caption"
      use:observeScrollableRegion={{ ariaLabel: t('reader.imageViewer.captionAriaLabel') }}
      onkeydown={handleCaptionKeydown}
    >
      <p class="viewer-caption-primary" {...primaryCaptionAttrs}>
        {primaryCaption}
      </p>
      {#if secondaryDescription}
        <p class="viewer-caption-secondary" {...secondaryDescriptionAttrs}>
          {secondaryDescription}
        </p>
      {/if}
    </footer>
  {/if}
</div>

<style>
  .reader-image-viewer {
    box-sizing: border-box;
    position: fixed;
    inset: 0;
    z-index: 40;
    display: flex;
    flex-direction: column;
    overflow: hidden;
    background: var(--reader-background, var(--color-surface-50-950));
    color: var(--reader-text, var(--turnleaf-text-strong));
    color-scheme: inherit;
    user-select: none;
    touch-action: none;
  }

  .viewer-toolbar {
    box-sizing: border-box;
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 6px;
    padding-top: max(8px, env(safe-area-inset-top, 0px), var(--safe-area-inset-top, 0px));
    padding-bottom: 8px;
    padding-left: max(12px, env(safe-area-inset-left, 0px), var(--safe-area-inset-left, 0px));
    padding-right: max(12px, env(safe-area-inset-right, 0px), var(--safe-area-inset-right, 0px));
    border-bottom: 1px solid color-mix(in oklab, currentColor 18%, transparent);
    background: var(--reader-background, var(--color-surface-50-950));
    flex-shrink: 0;
  }

  .viewer-controls {
    display: contents;
  }

  .viewer-btn {
    box-sizing: border-box;
    min-width: 48px;
    min-height: 48px;
    padding: 6px 10px;
    gap: 4px;
    border-radius: 8px;
    font-size: clamp(13px, 0.875rem, 15px);
    line-height: 1.2;
    white-space: nowrap;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    flex: 0 0 auto;
  }

  .viewer-close-btn {
    margin-inline-start: auto;
  }

  .viewer-text-btn {
    font-weight: 600;
  }

  .viewer-btn:disabled,
  .viewer-btn-limit {
    opacity: 0.45;
    cursor: default;
  }

  .viewer-icon {
    width: clamp(18px, 1.25rem, 20px);
    height: clamp(18px, 1.25rem, 20px);
    flex: 0 0 auto;
  }

  .viewer-zoom-readout {
    min-width: 42px;
    padding-inline: 2px;
    text-align: center;
    font-size: clamp(12px, 0.875rem, 14px);
    line-height: 1.2;
    font-weight: 600;
    white-space: nowrap;
    flex: 0 0 auto;
  }

  .viewer-stage {
    position: relative;
    flex: 1 1 120px;
    min-height: 120px;
    width: 100%;
    overflow: hidden;
    touch-action: none;
    cursor: zoom-in;
    outline-offset: -2px;
  }

  .viewer-stage-pannable {
    cursor: grab;
  }

  .viewer-stage-dragging {
    cursor: grabbing;
  }

  .viewer-image {
    position: absolute;
    left: 50%;
    top: 50%;
    max-width: none !important;
    max-height: none !important;
    pointer-events: none;
    user-select: none;
    -webkit-user-drag: none;
  }

  .viewer-image-light-surface {
    background-color: #f8fafc;
    background-color: color-mix(in oklab, var(--color-surface-50, #ffffff) 35%, #ffffff);
  }

  .viewer-caption {
    box-sizing: border-box;
    flex: 0 1 auto;
    min-height: 0;
    max-height: clamp(64px, 24vh, 180px);
    max-height: clamp(64px, 24dvh, 180px);
    overflow-y: auto;
    overscroll-behavior: contain;
    -webkit-overflow-scrolling: touch;
    touch-action: pan-y;
    user-select: text;
    border-top: 1px solid color-mix(in oklab, currentColor 18%, transparent);
    background: var(--reader-background, var(--color-surface-50-950));
    padding-top: 8px;
    padding-bottom: max(10px, env(safe-area-inset-bottom, 0px), var(--safe-area-inset-bottom, 0px));
    padding-left: max(12px, env(safe-area-inset-left, 0px), var(--safe-area-inset-left, 0px));
    padding-right: max(12px, env(safe-area-inset-right, 0px), var(--safe-area-inset-right, 0px));
  }

  .viewer-caption-primary {
    font-size: clamp(14px, 0.875rem, 18px);
    line-height: 1.4;
  }

  .viewer-caption-secondary {
    margin-top: 4px;
    font-size: clamp(13px, 0.8125rem, 16px);
    line-height: 1.35;
    opacity: 0.85;
  }

  @media (max-width: 380px), (max-height: 440px) {
    .viewer-toolbar {
      gap: 4px;
      padding-top: max(6px, env(safe-area-inset-top, 0px), var(--safe-area-inset-top, 0px));
      padding-bottom: 6px;
      padding-left: max(6px, env(safe-area-inset-left, 0px), var(--safe-area-inset-left, 0px));
      padding-right: max(6px, env(safe-area-inset-right, 0px), var(--safe-area-inset-right, 0px));
    }

    .viewer-btn {
      min-width: 44px;
      min-height: 44px;
      padding: 4px 6px;
      font-size: clamp(12px, 0.8125rem, 13px);
    }

    .viewer-zoom-readout {
      min-width: 34px;
      font-size: clamp(12px, 0.8125rem, 13px);
    }

    .viewer-caption {
      padding-top: 6px;
      padding-bottom: max(
        8px,
        env(safe-area-inset-bottom, 0px),
        var(--safe-area-inset-bottom, 0px)
      );
      padding-left: max(10px, env(safe-area-inset-left, 0px), var(--safe-area-inset-left, 0px));
      padding-right: max(10px, env(safe-area-inset-right, 0px), var(--safe-area-inset-right, 0px));
    }
  }
</style>
