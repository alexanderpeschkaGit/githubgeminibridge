import { getStoredValue, setStoredValue } from "../services/storage";
import {
  DRAG_THRESHOLD_PX,
  clampTriggerPosition,
  positionPanelRelativeToTrigger,
  type TriggerPosition,
} from "./hudTriggerDrag";

export const HUD_PANEL_POS_KEY = "hud_panel_pos";

const DEFAULT_MARGIN_PX = 8;
const FALLBACK_PANEL_WIDTH = 440;
const FALLBACK_PANEL_HEIGHT = 480;

export interface BindHudPanelDragOptions {
  header: HTMLElement;
  trigger: HTMLElement;
  panel: HTMLElement;
  onMinimize?: () => void;
}

function getViewportSize() {
  return {
    width:
      typeof window !== "undefined" && window.innerWidth > 0
        ? window.innerWidth
        : 1280,
    height:
      typeof window !== "undefined" && window.innerHeight > 0
        ? window.innerHeight
        : 800,
  };
}

function getPanelDimensions(
  panel: HTMLElement,
  viewportW: number,
  viewportH: number,
  margin = DEFAULT_MARGIN_PX,
) {
  const rect = panel.getBoundingClientRect();
  const rawWidth =
    Number.isFinite(panel.offsetWidth) && panel.offsetWidth > 0
      ? panel.offsetWidth
      : rect.width;
  const rawHeight =
    Number.isFinite(panel.offsetHeight) && panel.offsetHeight > 0
      ? panel.offsetHeight
      : rect.height;
  return {
    width:
      Number.isFinite(rawWidth) && rawWidth > 0
        ? rawWidth
        : Math.min(FALLBACK_PANEL_WIDTH, Math.max(200, viewportW - margin * 2)),
    height:
      Number.isFinite(rawHeight) && rawHeight > 0
        ? rawHeight
        : Math.min(
            FALLBACK_PANEL_HEIGHT,
            Math.max(160, viewportH - margin * 2),
          ),
  };
}

export function clampPanelPosition(
  x: number,
  y: number,
  panelW: number,
  panelH: number,
  viewportW: number,
  viewportH: number,
  margin = DEFAULT_MARGIN_PX,
): TriggerPosition {
  const safeW =
    Number.isFinite(panelW) && panelW > 0 ? panelW : FALLBACK_PANEL_WIDTH;
  const safeH =
    Number.isFinite(panelH) && panelH > 0 ? panelH : FALLBACK_PANEL_HEIGHT;
  return clampTriggerPosition(x, y, safeW, safeH, viewportW, viewportH, margin);
}

export function loadPanelPosition(): TriggerPosition | null {
  const raw = getStoredValue(HUD_PANEL_POS_KEY, "");
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as Partial<TriggerPosition> | null;
    if (
      parsed &&
      typeof parsed === "object" &&
      typeof parsed.left === "number" &&
      typeof parsed.top === "number" &&
      Number.isFinite(parsed.left) &&
      Number.isFinite(parsed.top)
    ) {
      return { left: parsed.left, top: parsed.top };
    }
  } catch {
    // Malformed JSON silently falls back to trigger-relative anchoring.
  }
  return null;
}

export function savePanelPosition(pos: TriggerPosition | null): void {
  if (!pos) {
    setStoredValue(HUD_PANEL_POS_KEY, "");
    return;
  }
  setStoredValue(
    HUD_PANEL_POS_KEY,
    JSON.stringify({ left: Math.round(pos.left), top: Math.round(pos.top) }),
  );
}

export function applyPanelPosition(
  panel: HTMLElement,
  pos: TriggerPosition | null,
): void {
  if (!pos) {
    panel.style.left = "";
    panel.style.top = "";
    panel.style.right = "";
    panel.style.bottom = "";
    return;
  }
  panel.style.left = `${pos.left}px`;
  panel.style.top = `${pos.top}px`;
  // Clear CSS right/bottom from .hud-panel so dynamic coordinates remain conflict-free.
  panel.style.right = "auto";
  panel.style.bottom = "auto";
}

export function syncPanelPosition(
  trigger: HTMLElement,
  panel: HTMLElement,
  margin = DEFAULT_MARGIN_PX,
): void {
  const savedPos = loadPanelPosition();
  if (!savedPos) {
    positionPanelRelativeToTrigger(trigger, panel, margin);
    return;
  }
  const vp = getViewportSize();
  const size = getPanelDimensions(panel, vp.width, vp.height, margin);
  const clamped = clampPanelPosition(
    savedPos.left,
    savedPos.top,
    size.width,
    size.height,
    vp.width,
    vp.height,
    margin,
  );
  applyPanelPosition(panel, clamped);
  if (
    clamped.left !== Math.round(savedPos.left) ||
    clamped.top !== Math.round(savedPos.top)
  ) {
    savePanelPosition(clamped);
  }
}

export function isInteractiveHeaderTarget(
  target: EventTarget | null,
  header: HTMLElement,
): boolean {
  let node = target as
    | (Node & { tagName?: string; getAttribute?: (k: string) => string | null })
    | null;
  while (node && node !== header) {
    const tag =
      typeof node.tagName === "string" ? node.tagName.toUpperCase() : "";
    if (
      tag === "BUTTON" ||
      tag === "A" ||
      tag === "INPUT" ||
      tag === "SELECT" ||
      tag === "TEXTAREA"
    ) {
      return true;
    }
    if (
      typeof node.getAttribute === "function" &&
      node.getAttribute("role") === "button"
    ) {
      return true;
    }
    node = node.parentNode as typeof node;
  }
  return false;
}

export function bindHudPanelDrag({
  header,
  trigger,
  panel,
  onMinimize,
}: BindHudPanelDragOptions): () => void {
  const applyClamped = (x: number, y: number): TriggerPosition => {
    const vp = getViewportSize();
    const size = getPanelDimensions(panel, vp.width, vp.height);
    const clamped = clampPanelPosition(
      x,
      y,
      size.width,
      size.height,
      vp.width,
      vp.height,
    );
    applyPanelPosition(panel, clamped);
    return clamped;
  };

  const resetToTriggerAnchor = () => {
    savePanelPosition(null);
    positionPanelRelativeToTrigger(trigger, panel);
  };

  let activePointerId: number | null = null;
  let startX = 0;
  let startY = 0;
  let originLeft = 0;
  let originTop = 0;
  let hasDragged = false;
  let pointerMovedBeyondThreshold = false;
  let lastPos: TriggerPosition | null = null;
  let suppressNextClick = false;
  let suppressTimer: ReturnType<typeof setTimeout> | null = null;

  const clearClickSuppression = () => {
    suppressNextClick = false;
    if (suppressTimer !== null) {
      clearTimeout(suppressTimer);
      suppressTimer = null;
    }
  };

  const scheduleClickSuppression = () => {
    clearClickSuppression();
    suppressNextClick = true;
    suppressTimer = setTimeout(() => {
      suppressNextClick = false;
      suppressTimer = null;
    }, 300);
  };

  const onPointerDown = (e: PointerEvent) => {
    clearClickSuppression();
    if (e.pointerType === "mouse" && e.button !== 0) return;
    if (isInteractiveHeaderTarget(e.target, header)) return;
    const rect = panel.getBoundingClientRect();
    activePointerId = e.pointerId;
    startX = e.clientX;
    startY = e.clientY;
    originLeft = rect.left;
    originTop = rect.top;
    hasDragged = false;
    pointerMovedBeyondThreshold = false;
    lastPos = null;
    try {
      header.setPointerCapture?.(e.pointerId);
    } catch {
      // Ignore environments without pointer capture support.
    }
  };

  const onPointerMove = (e: PointerEvent) => {
    if (activePointerId === null || e.pointerId !== activePointerId) return;
    const dx = e.clientX - startX;
    const dy = e.clientY - startY;
    if (Math.hypot(dx, dy) > DRAG_THRESHOLD_PX) {
      pointerMovedBeyondThreshold = true;
    }
    if (e.altKey) return;
    if (!hasDragged && !pointerMovedBeyondThreshold) return;
    if (!hasDragged) {
      hasDragged = true;
      panel.classList.add("dragging");
    }
    lastPos = applyClamped(originLeft + dx, originTop + dy);
  };

  const finishPointer = (e: PointerEvent, isCancel: boolean) => {
    if (activePointerId === null || e.pointerId !== activePointerId) return;
    activePointerId = null;
    const movedBeyondThreshold =
      pointerMovedBeyondThreshold ||
      Math.hypot(e.clientX - startX, e.clientY - startY) > DRAG_THRESHOLD_PX;
    pointerMovedBeyondThreshold = false;
    try {
      header.releasePointerCapture?.(e.pointerId);
    } catch {
      // Ignore environments without pointer capture support.
    }
    panel.classList.remove("dragging");

    if (hasDragged) {
      hasDragged = false;
      scheduleClickSuppression();
      const dx = e.clientX - startX;
      const dy = e.clientY - startY;
      const finalPos =
        isCancel && lastPos
          ? lastPos
          : applyClamped(originLeft + dx, originTop + dy);
      savePanelPosition(finalPos);
      return;
    }

    if (movedBeyondThreshold) {
      scheduleClickSuppression();
      return;
    }

    if (!isCancel && !isInteractiveHeaderTarget(e.target, header)) {
      if (e.altKey) {
        scheduleClickSuppression();
        resetToTriggerAnchor();
      } else if (onMinimize) {
        scheduleClickSuppression();
        onMinimize();
      }
    }
  };

  const onPointerUp = (e: PointerEvent) => finishPointer(e, false);
  const onPointerCancel = (e: PointerEvent) => finishPointer(e, true);

  const onClick = (e: MouseEvent) => {
    if (suppressNextClick) {
      clearClickSuppression();
      e.preventDefault();
      e.stopPropagation();
      return;
    }
    if (isInteractiveHeaderTarget(e.target, header)) return;
    if (e.altKey) {
      e.preventDefault();
      resetToTriggerAnchor();
      return;
    }
    if (onMinimize) {
      e.preventDefault();
      onMinimize();
    }
  };

  const onResize = () => {
    if (panel.classList.contains("open") && loadPanelPosition() !== null) {
      syncPanelPosition(trigger, panel);
    }
  };

  header.addEventListener("pointerdown", onPointerDown);
  header.addEventListener("pointermove", onPointerMove);
  header.addEventListener("pointerup", onPointerUp);
  header.addEventListener("pointercancel", onPointerCancel);
  header.addEventListener("click", onClick);
  if (typeof window !== "undefined") {
    window.addEventListener("resize", onResize);
  }

  return () => {
    clearClickSuppression();
    header.removeEventListener("pointerdown", onPointerDown);
    header.removeEventListener("pointermove", onPointerMove);
    header.removeEventListener("pointerup", onPointerUp);
    header.removeEventListener("pointercancel", onPointerCancel);
    header.removeEventListener("click", onClick);
    if (typeof window !== "undefined") {
      window.removeEventListener("resize", onResize);
    }
  };
}
