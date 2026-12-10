import { getStoredValue, setStoredValue } from "../services/storage";

export const DRAG_THRESHOLD_PX = 5;
export const HUD_TRIGGER_POS_KEY = "hud_trigger_pos";

const DEFAULT_MARGIN_PX = 8;
const FALLBACK_TRIGGER_SIZE = 36;
const FALLBACK_PANEL_WIDTH = 440;
const FALLBACK_PANEL_HEIGHT = 480;

export interface TriggerPosition {
  left: number;
  top: number;
}

export interface TriggerRectLike {
  left: number;
  top: number;
  width: number;
  height: number;
}

export interface BindHudTriggerDragOptions {
  trigger: HTMLElement;
  panel: HTMLElement;
  onToggle: () => void;
  onTriggerReposition?: () => void;
  onSyncPanel?: () => void;
}

export function clampTriggerPosition(
  x: number,
  y: number,
  triggerW: number,
  triggerH: number,
  viewportW: number,
  viewportH: number,
  margin = DEFAULT_MARGIN_PX,
): TriggerPosition {
  const safeW =
    Number.isFinite(triggerW) && triggerW > 0
      ? triggerW
      : FALLBACK_TRIGGER_SIZE;
  const safeH =
    Number.isFinite(triggerH) && triggerH > 0
      ? triggerH
      : FALLBACK_TRIGGER_SIZE;
  const safeVW = Number.isFinite(viewportW) && viewportW > 0 ? viewportW : 1280;
  const safeVH = Number.isFinite(viewportH) && viewportH > 0 ? viewportH : 800;
  const maxLeft = Math.max(margin, safeVW - safeW - margin);
  const maxTop = Math.max(margin, safeVH - safeH - margin);
  const safeX = Number.isFinite(x) ? x : margin;
  const safeY = Number.isFinite(y) ? y : margin;

  return {
    left: Math.min(Math.max(margin, Math.round(safeX)), maxLeft),
    top: Math.min(Math.max(margin, Math.round(safeY)), maxTop),
  };
}

export function computePanelPosition(
  triggerRect: TriggerRectLike,
  panelW: number,
  panelH: number,
  viewportW: number,
  viewportH: number,
  margin = DEFAULT_MARGIN_PX,
): TriggerPosition {
  const safeVW = Number.isFinite(viewportW) && viewportW > 0 ? viewportW : 1280;
  const safeVH = Number.isFinite(viewportH) && viewportH > 0 ? viewportH : 800;
  const safePanelW =
    Number.isFinite(panelW) && panelW > 0 ? panelW : FALLBACK_PANEL_WIDTH;
  const safePanelH =
    Number.isFinite(panelH) && panelH > 0 ? panelH : FALLBACK_PANEL_HEIGHT;

  const triggerCenterY = triggerRect.top + triggerRect.height / 2;
  const isUpperHalf = triggerCenterY <= safeVH / 2;
  const rawTop = isUpperHalf
    ? triggerRect.top
    : triggerRect.top + triggerRect.height - safePanelH;

  const triggerCenterX = triggerRect.left + triggerRect.width / 2;
  const isLeftHalf = triggerCenterX < safeVW / 2;
  const rawLeft = isLeftHalf
    ? triggerRect.left
    : triggerRect.left + triggerRect.width - safePanelW;

  const maxLeft = Math.max(margin, safeVW - safePanelW - margin);
  const maxTop = Math.max(margin, safeVH - safePanelH - margin);

  return {
    left: Math.min(Math.max(margin, Math.round(rawLeft)), maxLeft),
    top: Math.min(Math.max(margin, Math.round(rawTop)), maxTop),
  };
}

export function loadTriggerPosition(): TriggerPosition | null {
  const raw = getStoredValue(HUD_TRIGGER_POS_KEY, "");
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
    // Malformed JSON silently falls back to the default safe dock.
  }
  return null;
}

export function saveTriggerPosition(pos: TriggerPosition | null): void {
  if (!pos) {
    setStoredValue(HUD_TRIGGER_POS_KEY, "");
    return;
  }
  setStoredValue(
    HUD_TRIGGER_POS_KEY,
    JSON.stringify({ left: Math.round(pos.left), top: Math.round(pos.top) }),
  );
}

export function applyTriggerPosition(
  trigger: HTMLElement,
  pos: TriggerPosition | null,
): void {
  if (!pos) {
    trigger.style.left = "";
    trigger.style.top = "";
    trigger.style.right = "";
    trigger.style.bottom = "";
    return;
  }
  trigger.style.left = `${pos.left}px`;
  trigger.style.top = `${pos.top}px`;
  // Clear CSS right/bottom anchors so dynamic left/top coordinates never conflict.
  trigger.style.right = "auto";
  trigger.style.bottom = "auto";
}

export function positionPanelRelativeToTrigger(
  trigger: HTMLElement,
  panel: HTMLElement,
  margin = DEFAULT_MARGIN_PX,
): void {
  const viewportW =
    typeof window !== "undefined" && window.innerWidth > 0
      ? window.innerWidth
      : 1280;
  const viewportH =
    typeof window !== "undefined" && window.innerHeight > 0
      ? window.innerHeight
      : 800;
  const triggerRect = trigger.getBoundingClientRect();
  const panelRect = panel.getBoundingClientRect();
  const rawPanelW =
    Number.isFinite(panel.offsetWidth) && panel.offsetWidth > 0
      ? panel.offsetWidth
      : panelRect.width;
  const rawPanelH =
    Number.isFinite(panel.offsetHeight) && panel.offsetHeight > 0
      ? panel.offsetHeight
      : panelRect.height;

  const panelW =
    Number.isFinite(rawPanelW) && rawPanelW > 0
      ? rawPanelW
      : Math.min(FALLBACK_PANEL_WIDTH, Math.max(200, viewportW - margin * 2));
  const panelH =
    Number.isFinite(rawPanelH) && rawPanelH > 0
      ? rawPanelH
      : Math.min(FALLBACK_PANEL_HEIGHT, Math.max(160, viewportH - margin * 2));

  const pos = computePanelPosition(
    {
      left: triggerRect.left,
      top: triggerRect.top,
      width: triggerRect.width || FALLBACK_TRIGGER_SIZE,
      height: triggerRect.height || FALLBACK_TRIGGER_SIZE,
    },
    panelW,
    panelH,
    viewportW,
    viewportH,
    margin,
  );

  panel.style.left = `${pos.left}px`;
  panel.style.top = `${pos.top}px`;
  // Clear CSS bottom/right from .hud-panel so dynamic coordinates remain conflict-free.
  panel.style.right = "auto";
  panel.style.bottom = "auto";
}

export function bindHudTriggerDrag({
  trigger,
  panel,
  onToggle,
  onTriggerReposition,
  onSyncPanel,
}: BindHudTriggerDragOptions): () => void {
  const getViewport = () => ({
    width:
      typeof window !== "undefined" && window.innerWidth > 0
        ? window.innerWidth
        : 1280,
    height:
      typeof window !== "undefined" && window.innerHeight > 0
        ? window.innerHeight
        : 800,
  });

  const getTriggerSize = () => {
    const rect = trigger.getBoundingClientRect();
    return {
      width: rect.width || FALLBACK_TRIGGER_SIZE,
      height: rect.height || FALLBACK_TRIGGER_SIZE,
    };
  };

  const applyClamped = (x: number, y: number): TriggerPosition => {
    const vp = getViewport();
    const size = getTriggerSize();
    const clamped = clampTriggerPosition(
      x,
      y,
      size.width,
      size.height,
      vp.width,
      vp.height,
    );
    applyTriggerPosition(trigger, clamped);
    return clamped;
  };

  const clearCustomPanelPos = () => {
    if (onTriggerReposition) {
      onTriggerReposition();
    } else {
      setStoredValue("hud_panel_pos", "");
    }
  };

  const resetToDefaultDock = () => {
    applyTriggerPosition(trigger, null);
    saveTriggerPosition(null);
    clearCustomPanelPos();
    if (panel.classList.contains("open")) {
      positionPanelRelativeToTrigger(trigger, panel);
    }
  };

  const savedPos = loadTriggerPosition();
  if (savedPos) {
    applyClamped(savedPos.left, savedPos.top);
  }

  let activePointerId: number | null = null;
  let startX = 0;
  let startY = 0;
  let originLeft = 0;
  let originTop = 0;
  let hasDragged = false;
  let lastPos: TriggerPosition | null = null;
  let suppressNextClick = false;
  let suppressTimer: ReturnType<typeof setTimeout> | null = null;

  const scheduleClickSuppression = () => {
    suppressNextClick = true;
    if (suppressTimer !== null) {
      clearTimeout(suppressTimer);
    }
    suppressTimer = setTimeout(() => {
      suppressNextClick = false;
      suppressTimer = null;
    }, 50);
  };

  const onPointerDown = (e: PointerEvent) => {
    if (e.pointerType === "mouse" && e.button !== 0) return;
    const rect = trigger.getBoundingClientRect();
    activePointerId = e.pointerId;
    startX = e.clientX;
    startY = e.clientY;
    originLeft = rect.left;
    originTop = rect.top;
    hasDragged = false;
    lastPos = null;
    try {
      trigger.setPointerCapture?.(e.pointerId);
    } catch {
      // Ignore environments without pointer capture support.
    }
  };

  const onPointerMove = (e: PointerEvent) => {
    if (activePointerId === null || e.pointerId !== activePointerId) return;
    if (e.altKey) return;
    const dx = e.clientX - startX;
    const dy = e.clientY - startY;
    if (!hasDragged && Math.hypot(dx, dy) <= DRAG_THRESHOLD_PX) return;
    if (!hasDragged) {
      hasDragged = true;
      trigger.classList.add("dragging");
      clearCustomPanelPos();
    }
    lastPos = applyClamped(originLeft + dx, originTop + dy);
    if (panel.classList.contains("open")) {
      positionPanelRelativeToTrigger(trigger, panel);
    }
  };

  const finishPointer = (e: PointerEvent, isCancel: boolean) => {
    if (activePointerId === null || e.pointerId !== activePointerId) return;
    activePointerId = null;
    try {
      trigger.releasePointerCapture?.(e.pointerId);
    } catch {
      // Ignore environments without pointer capture support.
    }
    trigger.classList.remove("dragging");

    if (hasDragged) {
      hasDragged = false;
      scheduleClickSuppression();
      const dx = e.clientX - startX;
      const dy = e.clientY - startY;
      const finalPos =
        isCancel && lastPos
          ? lastPos
          : applyClamped(originLeft + dx, originTop + dy);
      saveTriggerPosition(finalPos);
      clearCustomPanelPos();
      if (panel.classList.contains("open")) {
        positionPanelRelativeToTrigger(trigger, panel);
      }
      return;
    }

    if (!isCancel) {
      scheduleClickSuppression();
      if (e.altKey) {
        resetToDefaultDock();
      } else {
        onToggle();
      }
    }
  };

  const onPointerUp = (e: PointerEvent) => finishPointer(e, false);
  const onPointerCancel = (e: PointerEvent) => finishPointer(e, true);

  const onClick = (e: MouseEvent) => {
    if (suppressNextClick) {
      suppressNextClick = false;
      if (suppressTimer !== null) {
        clearTimeout(suppressTimer);
        suppressTimer = null;
      }
      e.preventDefault();
      e.stopPropagation();
      return;
    }
    if (e.altKey) {
      e.preventDefault();
      resetToDefaultDock();
      return;
    }
    onToggle();
  };

  const onDblClick = (e: MouseEvent) => {
    e.preventDefault();
    resetToDefaultDock();
  };

  const onKeyDown = (e: KeyboardEvent) => {
    if (e.key === "Enter" || e.key === " ") {
      e.preventDefault();
      onToggle();
    }
  };

  const onResize = () => {
    if (trigger.style.left && trigger.style.top) {
      const parsedLeft = parseFloat(trigger.style.left);
      const parsedTop = parseFloat(trigger.style.top);
      const rect = trigger.getBoundingClientRect();
      const pos = applyClamped(
        Number.isFinite(parsedLeft) ? parsedLeft : rect.left,
        Number.isFinite(parsedTop) ? parsedTop : rect.top,
      );
      saveTriggerPosition(pos);
    }
    if (panel.classList.contains("open")) {
      if (onSyncPanel) {
        onSyncPanel();
      } else if (!getStoredValue("hud_panel_pos", "")) {
        positionPanelRelativeToTrigger(trigger, panel);
      }
    }
  };

  trigger.addEventListener("pointerdown", onPointerDown);
  trigger.addEventListener("pointermove", onPointerMove);
  trigger.addEventListener("pointerup", onPointerUp);
  trigger.addEventListener("pointercancel", onPointerCancel);
  trigger.addEventListener("click", onClick);
  trigger.addEventListener("dblclick", onDblClick);
  trigger.addEventListener("keydown", onKeyDown);
  if (typeof window !== "undefined") {
    window.addEventListener("resize", onResize);
  }

  return () => {
    if (suppressTimer !== null) {
      clearTimeout(suppressTimer);
      suppressTimer = null;
    }
    trigger.removeEventListener("pointerdown", onPointerDown);
    trigger.removeEventListener("pointermove", onPointerMove);
    trigger.removeEventListener("pointerup", onPointerUp);
    trigger.removeEventListener("pointercancel", onPointerCancel);
    trigger.removeEventListener("click", onClick);
    trigger.removeEventListener("dblclick", onDblClick);
    trigger.removeEventListener("keydown", onKeyDown);
    if (typeof window !== "undefined") {
      window.removeEventListener("resize", onResize);
    }
  };
}
