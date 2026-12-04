import {
  ChangeDetectionStrategy,
  Component,
  ElementRef,
  effect,
  inject,
  viewChild,
} from "@angular/core";
import { GameService } from "../game.service";
import { IconComponent } from "../icon/icon.component";

let supportsDisplayTransitionCache: boolean | undefined;

function canTransitionDisplay(): boolean {
  if (supportsDisplayTransitionCache !== undefined) return supportsDisplayTransitionCache;
  if (
    typeof window === "undefined" ||
    !window.CSS?.supports?.("transition-behavior", "allow-discrete") ||
    !document.body
  ) {
    return false;
  }
  const probe = document.createElement("div");
  probe.style.cssText = "transition: display 1s allow-discrete !important; display: block;";
  document.body.appendChild(probe);
  getComputedStyle(probe).display;
  probe.style.display = "none";
  supportsDisplayTransitionCache = getComputedStyle(probe).display === "block";
  probe.remove();
  return supportsDisplayTransitionCache;
}

function supportsTopLayerExit(): boolean {
  return (
    typeof window !== "undefined" &&
    Boolean(window.CSS?.supports?.("overlay", "auto")) &&
    canTransitionDisplay()
  );
}

@Component({
  selector: "impostor-toast-container",
  standalone: true,
  imports: [IconComponent],
  templateUrl: "./toast-container.component.html",
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class ToastContainerComponent {
  readonly game = inject(GameService);
  private readonly hostRef = viewChild<ElementRef<HTMLElement>>("toastHost");

  readonly supportsPopover =
    typeof HTMLElement !== "undefined" && Object.hasOwn(HTMLElement.prototype, "popover");
  readonly hasAriaNotify =
    typeof document !== "undefined" &&
    typeof (document as Document & { ariaNotify?: unknown }).ariaNotify === "function";

  private priorFocus: HTMLElement | null = null;
  private isClosingPopover = false;

  constructor() {
    effect(() => {
      const count = this.game.toasts().length;
      const host = this.hostRef()?.nativeElement;
      if (!host || !this.supportsPopover) return;

      if (count > 0) {
        this.isClosingPopover = false;
        host.removeAttribute("data-closing");
        if (!host.matches(":popover-open")) {
          try {
            host.showPopover();
          } catch {
            // Ignore if already open or detached
          }
        }
      } else if (host.matches(":popover-open")) {
        void this.closePopoverHost(host);
      }
    });
  }

  onRegionFocusIn(event: FocusEvent): void {
    const related = event.relatedTarget as HTMLElement | null;
    const host = this.hostRef()?.nativeElement;
    if (related && host && !host.contains(related)) {
      this.priorFocus = related;
    }
  }

  onMouseEnter(id: number): void {
    this.game.pauseToast(id);
  }

  onMouseLeave(event: MouseEvent, id: number): void {
    const card = event.currentTarget as HTMLElement | null;
    if (card?.matches(":focus-within")) return;
    this.game.resumeToast(id);
  }

  onFocusIn(id: number): void {
    this.game.pauseToast(id);
  }

  onFocusOut(event: FocusEvent, id: number): void {
    const card = event.currentTarget as HTMLElement | null;
    const next = event.relatedTarget as Node | null;
    if (card && next && card.contains(next)) return;
    if (card?.matches(":hover")) return;
    this.game.resumeToast(id);
  }

  dismiss(id: number, event: Event): void {
    const button = event.currentTarget as HTMLElement | null;
    const wasFocused = Boolean(button && document.activeElement === button);
    const current = this.game.toasts().filter((t) => !t.closing);
    const index = current.findIndex((t) => t.id === id);

    this.game.dismissToast(id);

    if (!wasFocused) return;
    const remaining = current.filter((t) => t.id !== id);
    if (remaining.length > 0) {
      const nextTarget = remaining[Math.min(index, remaining.length - 1)];
      queueMicrotask(() => {
        const host = this.hostRef()?.nativeElement;
        const nextBtn = host?.querySelector<HTMLButtonElement>(
          `[data-toast-close="${nextTarget.id}"]`,
        );
        nextBtn?.focus();
      });
    } else if (this.priorFocus?.isConnected) {
      const restore = this.priorFocus;
      this.priorFocus = null;
      queueMicrotask(() => restore.focus());
    }
  }

  private async closePopoverHost(host: HTMLElement): Promise<void> {
    if (this.isClosingPopover) return;
    this.isClosingPopover = true;

    if (!supportsTopLayerExit()) {
      host.setAttribute("data-closing", "");
      const animations = host.getAnimations({ subtree: true });
      if (animations.length > 0) {
        await Promise.race([
          Promise.allSettled(animations.map((a) => a.finished)),
          new Promise((resolve) => setTimeout(resolve, 400)),
        ]);
      }
      if (!host.hasAttribute("data-closing") || this.game.toasts().length > 0) {
        this.isClosingPopover = false;
        return;
      }
      host.removeAttribute("data-closing");
    }

    this.isClosingPopover = false;
    if (this.game.toasts().length === 0 && host.matches(":popover-open")) {
      try {
        host.hidePopover();
      } catch {
        // Ignore if already closed
      }
    }
  }
}
