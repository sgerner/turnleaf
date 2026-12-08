import {
  fade,
  fly,
  type FadeParams,
  type FlyParams,
  type TransitionConfig,
} from 'svelte/transition';

export function prefersReducedMotion(): boolean {
  return (
    typeof window !== 'undefined' &&
    typeof window.matchMedia === 'function' &&
    window.matchMedia('(prefers-reduced-motion: reduce)').matches
  );
}

export function isEinkTheme(): boolean {
  return typeof document !== 'undefined' && document.documentElement?.dataset.theme === 'eink';
}

export function isReducedMotionActive(): boolean {
  return prefersReducedMotion() || isEinkTheme();
}

export function motionFade(node: Element, params?: FadeParams): TransitionConfig {
  if (isReducedMotionActive()) {
    return fade(node, { ...params, duration: 0, delay: 0 });
  }
  return fade(node, params);
}

export function motionFly(node: Element, params?: FlyParams): TransitionConfig {
  if (isReducedMotionActive()) {
    return fly(node, { ...params, duration: 0, delay: 0, x: 0, y: 0 });
  }
  return fly(node, params);
}
