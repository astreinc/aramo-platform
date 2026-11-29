// WEB-STALE-1 (LOCKED 2026-11-28) — a tab opened before a deploy still asks for the previous
// build's lazily loaded files; after the deploy they no longer exist (nginx answers 404). The
// page then reloads ONCE to pick up the current build. A short-lived session marker stops a
// reload loop: a second failure within the window is left to the screen's own error.

export const STALE_BUILD_RELOAD_KEY = 'aramo.stale-build-reload-at';
/** No second automatic reload within this window. */
export const STALE_BUILD_RELOAD_WINDOW_MS = 60_000;

const CHUNK_ERROR = /Failed to fetch dynamically imported module|error loading dynamically imported module|Importing a module script failed|Unable to preload CSS|Loading (CSS )?chunk [\w-]+ failed/i;

/** True for the errors a missing build file produces when a part of the app is loaded later. */
export function isStaleBuildError(reason: unknown): boolean {
  const message = reason instanceof Error ? reason.message : typeof reason === 'string' ? reason : '';
  return CHUNK_ERROR.test(message);
}

export interface StaleBuildEnv {
  readonly addEventListener: (type: string, listener: (event: Event) => void) => void;
  readonly reload: () => void;
  readonly storage: Pick<Storage, 'getItem' | 'setItem'> | null;
  readonly now: () => number;
}

/** Reload once; false when a reload already happened within the window (no loop). */
export function reloadOncePerWindow(env: Pick<StaleBuildEnv, 'reload' | 'storage' | 'now'>): boolean {
  try {
    const last = Number(env.storage?.getItem(STALE_BUILD_RELOAD_KEY) ?? 0);
    if (Number.isFinite(last) && last > 0 && env.now() - last < STALE_BUILD_RELOAD_WINDOW_MS) return false;
    env.storage?.setItem(STALE_BUILD_RELOAD_KEY, String(env.now()));
  } catch {
    // Storage blocked: still reload once (this page load will not repeat it).
  }
  env.reload();
  return true;
}

function browserEnv(): StaleBuildEnv | null {
  if (typeof window === 'undefined') return null;
  let storage: Pick<Storage, 'getItem' | 'setItem'> | null = null;
  try {
    storage = window.sessionStorage;
  } catch {
    storage = null;
  }
  return {
    addEventListener: (type, listener) => window.addEventListener(type, listener),
    reload: () => window.location.reload(),
    storage,
    now: () => Date.now(),
  };
}

/**
 * Install at start-up (each web app's main.tsx). Vite raises `vite:preloadError` when a lazily
 * loaded file or its dependencies fail to load, even when the caller catches the error; an
 * unhandled chunk-load error is the fallback.
 */
export function installStaleBuildReload(env: StaleBuildEnv | null = browserEnv()): void {
  if (env === null) return;
  env.addEventListener('vite:preloadError', (event) => {
    if (reloadOncePerWindow(env)) event.preventDefault();
  });
  env.addEventListener('unhandledrejection', (event) => {
    const reason = (event as Event & { reason?: unknown }).reason;
    if (isStaleBuildError(reason) && reloadOncePerWindow(env)) event.preventDefault();
  });
}
