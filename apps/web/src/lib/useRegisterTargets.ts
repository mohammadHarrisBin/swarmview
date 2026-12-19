import { useCallback, useEffect, useLayoutEffect, useRef, type RefObject } from "react";
import {
  TARGET_KINDS,
  clamp01,
  type TargetBox,
  type TargetKind,
  type TargetSource,
} from "@swarmview/protocol";

function round5(value: number): number {
  return Math.round(value * 100000) / 100000;
}

function readKind(element: HTMLElement): TargetKind {
  const raw = element.dataset.agentKind;
  return raw && (TARGET_KINDS as readonly string[]).includes(raw) ? (raw as TargetKind) : "other";
}

function readChecked(element: HTMLElement): boolean | undefined {
  const data = element.dataset.agentChecked;
  if (data === "true") return true;
  if (data === "false") return false;
  const aria = element.getAttribute("aria-checked");
  if (aria === "true") return true;
  if (aria === "false") return false;
  return undefined;
}

function readLabel(element: HTMLElement): string {
  return (
    element.dataset.agentLabel?.trim() ||
    element.getAttribute("aria-label")?.trim() ||
    element.textContent?.trim().replace(/\s+/g, " ").slice(0, 120) ||
    element.dataset.agentTarget ||
    "target"
  );
}

/**
 * Computes normalized (0..1) bounding boxes of every [data-agent-target]
 * element relative to the 9:16 stage frame, on mount, on resize, whenever
 * `screenKey` changes, and whenever the socket reconnects. Sends one
 * REGISTER_TARGETS message per distinct result.
 */
export function useRegisterTargets(options: {
  frameRef: RefObject<HTMLElement | null>;
  enabled: boolean;
  connected: boolean;
  /** Stable screen name reported with REGISTER_TARGETS. */
  screenKey: string;
  /** Any change to this string forces a fresh DOM measurement (e.g. toggle state). */
  layoutKey?: string;
  source?: TargetSource;
  sendRegisterTargets: (targets: TargetBox[], source?: TargetSource, screen?: string) => boolean;
  onTargets?: (targets: TargetBox[]) => void;
}): { measureNow: () => void } {
  const { frameRef, enabled, connected, screenKey, layoutKey = screenKey, source = "web", sendRegisterTargets } = options;
  const signatureRef = useRef<string>("");
  const onTargetsRef = useRef(options.onTargets);
  onTargetsRef.current = options.onTargets;
  const sendRef = useRef(sendRegisterTargets);
  sendRef.current = sendRegisterTargets;

  const measure = useCallback(() => {
    const frame = frameRef.current;
    if (!frame) return;
    const frameRect = frame.getBoundingClientRect();
    if (frameRect.width <= 0 || frameRect.height <= 0) return;

    const elements = Array.from(frame.querySelectorAll<HTMLElement>("[data-agent-target]"));
    const targets: TargetBox[] = [];
    const seen = new Set<string>();
    for (const element of elements) {
      const targetId = element.dataset.agentTarget?.trim();
      if (!targetId || seen.has(targetId)) continue;
      if (element.getClientRects().length === 0) continue;
      const rect = element.getBoundingClientRect();
      if (rect.width < 2 || rect.height < 2) continue;

      const x = round5(clamp01((rect.left - frameRect.left) / frameRect.width));
      const y = round5(clamp01((rect.top - frameRect.top) / frameRect.height));
      const w = round5(clamp01(Math.min(rect.width / frameRect.width, 1 - x)));
      const h = round5(clamp01(Math.min(rect.height / frameRect.height, 1 - y)));
      seen.add(targetId);

      const checked = readChecked(element);
      const text = element.textContent?.trim().replace(/\s+/g, " ").slice(0, 240);
      targets.push({
        targetId,
        label: readLabel(element),
        x,
        y,
        w,
        h,
        kind: readKind(element),
        clickable: element.dataset.agentClickable !== "false",
        source,
        screen: screenKey,
        ...(checked !== undefined ? { checked } : {}),
        ...(text ? { text } : {}),
      });
      if (targets.length >= 80) break;
    }

    const signature = `${layoutKey}|${JSON.stringify(targets)}`;
    onTargetsRef.current?.(targets);
    if (!enabled || !connected) return;
    if (signature === signatureRef.current) return;
    signatureRef.current = signature;
    sendRef.current(targets, source, screenKey);
  }, [enabled, connected, frameRef, layoutKey, screenKey, source]);

  useLayoutEffect(() => {
    if (!enabled) {
      signatureRef.current = "";
      return;
    }
    // Measure right after layout so a background tab (where rAF is paused)
    // still registers its targets, then measure once more after paint.
    measure();
    const timer = window.setTimeout(measure, 60);
    return () => window.clearTimeout(timer);
  }, [enabled, layoutKey, screenKey, measure]);

  useEffect(() => {
    if (!enabled) {
      signatureRef.current = "";
      return;
    }
    const frame = frameRef.current;
    if (!frame) return;

    let raf = 0;
    let timer = 0;
    const schedule = () => {
      if (raf) cancelAnimationFrame(raf);
      if (timer) window.clearTimeout(timer);
      raf = requestAnimationFrame(measure);
      // rAF is paused in hidden tabs; a timer keeps target registration fresh.
      timer = window.setTimeout(measure, 120);
    };

    const observer = new ResizeObserver(schedule);
    observer.observe(frame);
    window.addEventListener("resize", schedule);
    window.addEventListener("orientationchange", schedule);
    void document.fonts?.ready.then(schedule).catch(() => undefined);

    return () => {
      if (raf) cancelAnimationFrame(raf);
      if (timer) window.clearTimeout(timer);
      observer.disconnect();
      window.removeEventListener("resize", schedule);
      window.removeEventListener("orientationchange", schedule);
    };
  }, [enabled, frameRef, measure]);

  // When a disabled/offline target surface comes back online, force a resend.
  useEffect(() => {
    if (!enabled || !connected) signatureRef.current = "";
  }, [enabled, connected]);

  return { measureNow: measure };
}
