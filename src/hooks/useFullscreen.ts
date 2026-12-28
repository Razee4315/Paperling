import { useState, useRef, useCallback, useEffect } from "react";
import { Window } from "@tauri-apps/api/window";
import { formatShortcut } from "../config/keybindings";
import { MAC_WINDOW } from "../utils/platform";
import { t } from "../i18n";

// Fullscreen-transition timing. The cover fades IN over FS_FADE_IN_MS (kept in
// sync with the cover's Tailwind duration class) and we wait that long before
// resizing the window, so the resize is fully masked. After the resize calls
// resolve we hold FS_SETTLE_MS for the OS to finish painting, then fade out.
const FS_FADE_IN_MS = 150;
const FS_SETTLE_MS = 200;

/** CHROME-10. Native snapping, double-click and the title button can each
 * change maximization. Don't let an older IPC result overwrite a newer one. */
export function useWindowMaximized(enabled: boolean) {
  const [maximized, setMaximized] = useState(false);
  const sequence = useRef(0);
  const refresh = useCallback(() => {
    const ticket = ++sequence.current;
    if (!enabled) return;
    try {
      void Window.getCurrent().isMaximized().then((value) => {
        if (ticket === sequence.current) setMaximized(value);
      }).catch(() => { /* Window closing. */ });
    } catch { /* No native window in a browser. */ }
  }, [enabled]);
  useEffect(() => {
    if (!enabled) return;
    refresh();
    window.addEventListener("resize", refresh);
    return () => {
      ++sequence.current;
      window.removeEventListener("resize", refresh);
    };
  }, [enabled, refresh]);
  return { maximized, refresh };
}

export interface FullscreenControls {
  /** True when the window is in OS fullscreen. */
  isFullscreen: boolean;
  /** True while the masking cover is faded in over a resize transition. */
  fsTransition: boolean;
  /** Toggle OS fullscreen (F11), masking the resize behind a fade. */
  toggleFullscreen: () => Promise<void>;
}

/**
 * Toggle OS fullscreen (F11). The custom title bar deliberately stays visible so
 * there's always an obvious way back (its square button turns into "exit
 * fullscreen", plus F11 again); a one-time hint reinforces it.
 *
 * Two Windows-specific footguns, both worked around here. (1) On a frameless
 * (decorations:false) window, entering fullscreen while MAXIMIZED leaves a black
 * bar where the taskbar was / overflows the right edge — a known tao bug. So we
 * drop maximize first and restore it on exit. (2) isFullscreen() returns
 * unreliable values for frameless windows, so F11 "wouldn't exit"; we track the
 * state ourselves instead of querying it. FULLSCREEN-01.
 *
 * macOS is the opposite case (FULLSCREEN-02, #262). The window there is a
 * native one, so fullscreen is the system's own: a Space of its own, with the
 * menu bar and the Dock hidden. The user can enter and leave it without us
 * (the green button, the View menu, a Mission Control gesture), so the state
 * is not ours to track: we ask the window, on every resize, and follow it.
 * macOS animates the change itself, so there is no cover and no maximize
 * juggling, and no hint for a gesture every Mac user knows.
 *
 * @param notify shows the "press F11 to exit" hint when entering fullscreen.
 */
export function useFullscreen(notify: (message: string) => void): FullscreenControls {
  const [isFullscreen, setIsFullscreen] = useState(false);
  const isFullscreenRef = useRef(false);
  const wasMaximizedRef = useRef(false);
  // Drops an opaque cover over the webview while the window resizes. The
  // unmaximize→fullscreen step (and its reverse) physically resizes the window
  // twice, so the content visibly reflows mid-transition — a jarring "snap".
  // We fade the cover IN to full opacity, hold while the OS settles behind it,
  // then fade it OUT, so the change reads as a smooth dip rather than a hard
  // cut. Crucially we wait for the fade-in to finish before touching the window,
  // so the resize is masked from its very first frame (a single rAF wasn't
  // reliably enough — early reflow frames leaked through). FULLSCREEN-01.
  const [fsTransition, setFsTransition] = useState(false);
  const inFlightRef = useRef(false);
  const fadeTimerRef = useRef<number | undefined>(undefined);
  const finishFadeRef = useRef<(() => void) | null>(null);
  const settleTimerRef = useRef<number | undefined>(undefined);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (fadeTimerRef.current !== undefined) {
        window.clearTimeout(fadeTimerRef.current);
        fadeTimerRef.current = undefined;
        finishFadeRef.current?.();
        finishFadeRef.current = null;
      }
      if (settleTimerRef.current !== undefined) {
        window.clearTimeout(settleTimerRef.current);
        settleTimerRef.current = undefined;
      }
    };
  }, []);

  useEffect(() => {
    if (!MAC_WINDOW) return;
    let alive = true;
    let unlisten = () => {};
    try {
      const w = Window.getCurrent();
      let sequence = 0;
      const follow = () => {
        const ticket = ++sequence;
        return w.isFullscreen().then((full) => {
          if (!alive || ticket !== sequence) return;
          isFullscreenRef.current = full;
          setIsFullscreen(full);
        }).catch(() => { /* window on its way out */ });
      };
      void follow();
      // Entering and leaving fullscreen both end in a resize, whoever asked.
      w.onResized(follow).then((stop) => {
        if (alive) unlisten = stop;
        else stop();
      }).catch(() => { /* no Tauri window */ });
    } catch {
      /* browser dev mode — no Tauri window */
    }
    return () => {
      alive = false;
      unlisten();
    };
  }, []);

  const toggleFullscreen = useCallback(async () => {
    if (inFlightRef.current) return;
    inFlightRef.current = true;
    if (MAC_WINDOW) {
      try {
        await Window.getCurrent().setFullscreen(!isFullscreenRef.current);
      } catch {
        if (mountedRef.current) notify(t("toast.fullscreenFailed"));
      } finally {
        inFlightRef.current = false;
      }
      return;
    }
    if (settleTimerRef.current !== undefined) {
      window.clearTimeout(settleTimerRef.current);
      settleTimerRef.current = undefined;
    }
    try {
      const w = Window.getCurrent();
      const next = !isFullscreenRef.current;
      // Fade the cover in, then wait for it to reach full opacity before the
      // window starts resizing underneath it. FS_FADE_IN_MS must stay in sync
      // with the cover's fade-in duration class.
      setFsTransition(true);
      await new Promise<void>((resolve) => {
        finishFadeRef.current = resolve;
        fadeTimerRef.current = window.setTimeout(() => {
          finishFadeRef.current = null;
          fadeTimerRef.current = undefined;
          resolve();
        }, FS_FADE_IN_MS);
      });
      if (!mountedRef.current) return;
      const restore = next ? await w.isMaximized() : wasMaximizedRef.current;
      if (next && restore) await w.unmaximize();
      try {
        await w.setFullscreen(next);
      } catch (error) {
        // Roll back a successful unmaximize if the OS refused fullscreen.
        if (next && restore) await w.maximize().catch(() => {});
        throw error;
      }
      // A rejected secondary maximize must not leave the toolbar saying
      // "Exit fullscreen" after the OS has already exited. FULLSCREEN-03.
      isFullscreenRef.current = next;
      wasMaximizedRef.current = next && restore;
      if (mountedRef.current) setIsFullscreen(next);
      if (!next && restore) await w.maximize().catch(() => {});
      const shortcut = formatShortcut("fullscreen");
      if (next && shortcut && mountedRef.current) notify(t("toast.fullscreenOn", { shortcut }));
    } catch {
      if (mountedRef.current) notify(t("toast.fullscreenFailed"));
    } finally {
      // Let the resize settle behind the fully-opaque cover, then fade out.
      if (mountedRef.current) {
        settleTimerRef.current = window.setTimeout(() => {
          settleTimerRef.current = undefined;
          inFlightRef.current = false;
          if (mountedRef.current) setFsTransition(false);
        }, FS_SETTLE_MS);
      } else {
        inFlightRef.current = false;
      }
    }
  }, [notify]);

  return { isFullscreen, fsTransition, toggleFullscreen };
}
