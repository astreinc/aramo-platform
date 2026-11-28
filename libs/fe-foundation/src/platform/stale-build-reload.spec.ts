import { describe, expect, it, vi } from 'vitest';

import {
  STALE_BUILD_RELOAD_KEY,
  STALE_BUILD_RELOAD_WINDOW_MS,
  installStaleBuildReload,
  isStaleBuildError,
  reloadOncePerWindow,
  type StaleBuildEnv,
} from './stale-build-reload';

// WEB-STALE-1 — after a deploy, a tab asking for the previous build's files reloads once.
function env(now = 1_000_000) {
  const listeners = new Map<string, (e: Event) => void>();
  const store = new Map<string, string>();
  const e: StaleBuildEnv & { listeners: typeof listeners; reload: ReturnType<typeof vi.fn>; clock: { t: number } } = {
    listeners,
    clock: { t: now },
    addEventListener: (type, l) => listeners.set(type, l),
    reload: vi.fn(),
    storage: { getItem: (k) => store.get(k) ?? null, setItem: (k, v) => void store.set(k, v) },
    now: () => e.clock.t,
  };
  return e;
}

describe('stale build reload', () => {
  it('recognises the chunk-load errors of the browsers', () => {
    expect(isStaleBuildError(new TypeError('Failed to fetch dynamically imported module: https://admin.aramo.ai/assets/pdf-CsGkF-mj.js'))).toBe(true);
    expect(isStaleBuildError(new TypeError('Importing a module script failed.'))).toBe(true);
    expect(isStaleBuildError(new Error('error loading dynamically imported module'))).toBe(true);
    expect(isStaleBuildError(new Error('Unable to preload CSS for /assets/x.css'))).toBe(true);
    expect(isStaleBuildError(new Error('Network request failed'))).toBe(false);
    expect(isStaleBuildError(undefined)).toBe(false);
  });

  it('vite:preloadError reloads once and marks the time; a second failure in the window does not loop', () => {
    const e = env();
    installStaleBuildReload(e);
    const first = new Event('vite:preloadError', { cancelable: true });
    e.listeners.get('vite:preloadError')!(first);
    expect(e.reload).toHaveBeenCalledTimes(1);
    expect(first.defaultPrevented).toBe(true);
    expect(e.storage!.getItem(STALE_BUILD_RELOAD_KEY)).toBe(String(e.clock.t));
    const second = new Event('vite:preloadError', { cancelable: true });
    e.listeners.get('vite:preloadError')!(second);
    expect(e.reload).toHaveBeenCalledTimes(1);
    expect(second.defaultPrevented).toBe(false);
  });

  it('after the window a new deploy can reload again', () => {
    const e = env();
    expect(reloadOncePerWindow(e)).toBe(true);
    e.clock.t += STALE_BUILD_RELOAD_WINDOW_MS + 1;
    expect(reloadOncePerWindow(e)).toBe(true);
    expect(e.reload).toHaveBeenCalledTimes(2);
  });

  it('an unhandled chunk-load error reloads; other unhandled errors do not', () => {
    const e = env();
    installStaleBuildReload(e);
    const other = Object.assign(new Event('unhandledrejection', { cancelable: true }), { reason: new Error('boom') });
    e.listeners.get('unhandledrejection')!(other);
    expect(e.reload).not.toHaveBeenCalled();
    const chunk = Object.assign(new Event('unhandledrejection', { cancelable: true }), { reason: new TypeError('Failed to fetch dynamically imported module: x') });
    e.listeners.get('unhandledrejection')!(chunk);
    expect(e.reload).toHaveBeenCalledTimes(1);
  });

  it('blocked storage still reloads once', () => {
    const e = { ...env(), storage: { getItem: () => { throw new Error('blocked'); }, setItem: () => { throw new Error('blocked'); } } };
    expect(reloadOncePerWindow(e)).toBe(true);
    expect(e.reload).toHaveBeenCalledTimes(1);
  });

  it('no window (tests / SSR): nothing installed', () => {
    expect(() => installStaleBuildReload(null)).not.toThrow();
  });
});
