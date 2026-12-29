import { useEffect, type RefObject } from "react";

const FOCUSABLE = "a[href], button:not(:disabled), input:not(:disabled), select:not(:disabled), textarea:not(:disabled), [tabindex]:not([tabindex='-1'])";

/** What Tab can reach inside `root`, in order. */
export function focusables(root: HTMLElement): HTMLElement[] {
  return [...root.querySelectorAll<HTMLElement>(FOCUSABLE)].filter((element) => element.getClientRects().length > 0);
}

/**
 * One key while a trap is on `root`: Escape calls `onEscape`; Tab and Shift+Tab go round inside `root` (focus
 * outside it comes back in). `focused` is what has the focus now.
 */
export function trapKey(event: Pick<KeyboardEvent, "key" | "shiftKey" | "preventDefault">, root: HTMLElement, focused: Element | null, onEscape: () => void): void {
  if (event.key === "Escape") {
    event.preventDefault();
    onEscape();
    return;
  }
  if (event.key !== "Tab") return;
  const inside = focusables(root);
  if (inside.length === 0) return;
  const first = inside[0]!;
  const last = inside[inside.length - 1]!;
  if (!root.contains(focused)) {
    event.preventDefault();
    first.focus();
  } else if (event.shiftKey && focused === first) {
    event.preventDefault();
    last.focus();
  } else if (!event.shiftKey && focused === last) {
    event.preventDefault();
    first.focus();
  }
}

/** While `active`: `trapKey` for every key pressed. For modal things: dialogs, the nav drawer. */
export function useFocusTrap(ref: RefObject<HTMLElement | null>, active: boolean, onEscape: () => void): void {
  useEffect(() => {
    if (!active) return;
    const keydown = (event: KeyboardEvent) => {
      const root = ref.current;
      if (root) trapKey(event, root, document.activeElement, onEscape);
    };
    document.addEventListener("keydown", keydown);
    return () => document.removeEventListener("keydown", keydown);
  }, [ref, active, onEscape]);
}
