import { useEffect, useRef, type RefObject } from "react";

/**
 * Shared modal keyboard/focus behavior: Escape closes, focus moves into the
 * dialog on open, and returns to the previously focused element on close.
 */
export function useModalA11y<T extends HTMLElement>(isOpen: boolean, onClose: () => void): RefObject<T | null> {
  const cardRef = useRef<T | null>(null);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  useEffect(() => {
    if (!isOpen) return;
    const previous = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const card = cardRef.current;
    if (card) {
      if (!card.hasAttribute("tabindex")) card.setAttribute("tabindex", "-1");
      card.focus({ preventScroll: true });
    }
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.stopPropagation();
        onCloseRef.current();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("keydown", onKey);
      previous?.focus?.({ preventScroll: true });
    };
  }, [isOpen]);

  return cardRef;
}
