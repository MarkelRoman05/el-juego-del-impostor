import { computed, Injectable, signal } from "@angular/core";
import { io, Socket } from "socket.io-client";
import { Ack, Phase, RevealData, RolePayload, Room, RoundIntro, ToastItem, ToastOptions, ToastTone, WordOptionMeta } from "./game.models";
import type { IconName } from "./icon/icon.component";

const SESSION_KEY = "impostor_session";
const MAX_TOASTS = 3;
const TOAST_EXIT_MS = 220;
const ROUND_INTRO_MS = 2800;

interface ToastTimerState {
  timer?: ReturnType<typeof setTimeout>;
  remainingMs: number;
  startedAt: number;
}

const DEFAULT_TOAST_ICONS: Record<ToastTone, IconName> = {
  info: "info",
  success: "check",
  warning: "flag",
  error: "alert",
};

@Injectable({ providedIn: "root" })
export class GameService {
  readonly phase = signal<Phase>("home");
  readonly room = signal<Room | null>(null);
  readonly me = signal<string | null>(null);
  readonly role = signal<RolePayload | null>(null);
  readonly reveal = signal<RevealData | null>(null);
  readonly wordOptions = signal<string[]>([]);
  readonly wordOptionsMeta = signal<WordOptionMeta[]>([]);
  readonly selectedImpostorIds = signal<string[]>([]);
  readonly roundIntro = signal<RoundIntro | null>(null);
  readonly starter = signal<{ name: string; id: string } | null>(null);
  readonly roundStartedAt = signal<number | null>(null);
  readonly now = signal(Date.now());
  readonly elapsed = computed(() => {
    const start = this.roundStartedAt();
    return start == null ? null : Math.max(0, this.now() - start);
  });
  readonly connected = signal(false);
  readonly reconnecting = signal(false);
  readonly toasts = signal<ToastItem[]>([]);
  readonly toastAnnouncement = signal<{ text: string; urgent: boolean; seq: number } | null>(null);

  private readonly socket: Socket;
  private nextToastId = 1;
  private readonly toastTimers = new Map<number, ToastTimerState>();
  private rejoinInProgress = false;
  private rejoinTimeout: ReturnType<typeof setTimeout> | undefined;
  private rejoinRetry: ReturnType<typeof setTimeout> | undefined;
  private rejoinRequestId = 0;
  private ticker: ReturnType<typeof setInterval> | undefined;
  private roundIntroTimer: ReturnType<typeof setTimeout> | undefined;
  private everConnected = false;
  private restoringSession = false;
  private intentionalDisconnect = false;
  private lastWakeRecovery = 0;

  constructor() {
    const session = this.loadSession();
    this.restoringSession = Boolean(session.code && session.playerId && session.reconnectToken && session.name);
    this.reconnecting.set(this.restoringSession);
    this.socket = io();
    this.socket.on("connect", () => {
      this.connected.set(true);
      this.cancelRejoin();
      this.reconnecting.set(Boolean(this.loadSession().code));
      this.everConnected = true;
      this.rejoinOnce();
    });
    this.socket.on("disconnect", () => {
      this.cancelRejoin();
      if (this.everConnected) this.reconnecting.set(true);
      this.connected.set(false);
      if (this.intentionalDisconnect) {
        this.intentionalDisconnect = false;
        this.reconnecting.set(false);
      }
    });
    this.socket.on("connect_error", () => {
      if (this.everConnected) this.reconnecting.set(true);
      this.connected.set(false);
    });
    this.socket.on(
      "room:joined",
      ({ room, me, reconnectToken }: { room: Room; me: string; reconnectToken: string }) => {
        this.cancelRejoin();
        this.restoringSession = false;
        this.reconnecting.set(false);
        this.room.set(room);
        this.me.set(me);
        this.reveal.set(null);
        this.wordOptions.set([]);
        this.wordOptionsMeta.set([]);
        this.selectedImpostorIds.set([]);
        this.clearRoundIntro();
        this.starter.set(null);
        const waiting = room.players.some((player) => player.id === me && player.waiting);
        this.phase.set(waiting ? "waiting" : this.phaseFor(room.phase));
        this.saveSession({ name: this.name(), code: room.code, playerId: me, reconnectToken });
        history.replaceState(null, "", `/?c=${room.code}`);
      },
    );
    this.socket.on("lobby:update", (room: Room) => {
      const previous = this.room();
      if (previous?.code === room.code) this.notifyPlayerChanges(previous, room);
      this.room.set(room);
    });
    this.socket.on(
      "phase:changed",
      ({
        phase,
        starter,
        starterId,
        startedAt,
        impostorCount,
      }: {
        phase: string;
        starter?: string;
        starterId?: string;
        startedAt?: number;
        impostorCount?: number;
      }) => {
         const prevPhase = this.phase();
         if (phase === "round") {
           this.reveal.set(null);
           this.starter.set(starter && starterId ? { name: starter, id: starterId } : null);
           if (startedAt) this.startTimer(startedAt);
           if (prevPhase === "lobby") {
             this.triggerRoundIntro(impostorCount ?? this.room()?.config.impostors ?? 1);
           }
         } else {
           this.stopTimer();
           this.clearRoundIntro();
         }
        this.phase.set(this.phaseFor(phase));
        if (phase === "lobby") {
          this.role.set(null);
          this.reveal.set(null);
          this.wordOptions.set([]);
          this.wordOptionsMeta.set([]);
          this.selectedImpostorIds.set([]);
          this.starter.set(null);
        }
      },
    );
    this.socket.on("round:started", (role: RolePayload) => {
      if (this.phase() === "lobby" && !this.roundIntro()) {
        this.triggerRoundIntro(role.impostors?.length ?? this.room()?.config.impostors ?? 1);
      }
      this.role.set(role);
      if (role.starter && role.starterId) {
        this.starter.set({ name: role.starter, id: role.starterId });
      }
      if (role.startedAt) this.startTimer(role.startedAt);
      this.phase.set("round");
    });
    this.socket.on("round:clock", ({ startedAt }: { startedAt?: number }) => {
      if (startedAt) this.startTimer(startedAt);
    });
    this.socket.on("word:options", (words: string[]) => this.wordOptions.set(words));
    this.socket.on("word:optionsMeta", (items: WordOptionMeta[]) =>
      this.wordOptionsMeta.set(Array.isArray(items) ? items : []),
    );
    this.socket.on("impostor:selected", (ids: string[]) =>
      this.selectedImpostorIds.set(Array.isArray(ids) ? ids : []),
    );
    this.socket.on("game:over", (data: RevealData) => {
      this.stopTimer();
      this.clearRoundIntro();
      this.reveal.set(data);
      this.phase.set("gameover");
    });
    this.socket.on("kicked", () => {
      this.clearSession();
      this.reset();
      this.notify("Te han expulsado de la sala", { tone: "error", icon: "logout" });
    });
    this.socket.on("session:replaced", () => {
      this.cancelRejoin();
      this.clearSession();
      this.reset();
      this.reconnecting.set(false);
      this.intentionalDisconnect = true;
      this.socket.disconnect();
      this.notify("Esta sesión fue reemplazada desde otra pestaña", {
        tone: "warning",
        icon: "plug",
      });
    });
    this.socket.on("game:ended", () => {
      this.cancelRejoin();
      this.clearSession();
      this.reset();
      this.notify("La partida ha terminado", { tone: "info", icon: "flag" });
    });
    this.socket.on("host:changed", ({ name }: { name: string }) => {
      this.notify("es ahora el admin de la sala", {
        tone: "warning",
        lead: name,
        icon: "crown",
      });
    });
    window.addEventListener("online", this.recoverConnection);
    window.addEventListener("pageshow", this.recoverConnection);
    document.addEventListener("visibilitychange", this.recoverOnVisibility);
  }

  create(name: string): void {
    this.saveSession({ name });
    this.socket.emit(
      "room:create",
      { name },
      (res: Ack) => {
        if (res?.error) this.notify(res.error, { tone: "error" });
      },
    );
  }

  join(code: string, name: string): void {
    const session = this.loadSession();
    this.saveSession({ name });
    this.socket.emit(
      "room:join",
      { code, name, playerId: null },
      (res: Ack) => {
        if (res?.error) this.notify(res.error, { tone: "error" });
      },
    );
  }

  configure(config: Record<string, string | number | boolean>): void {
    this.room.update((room) => room
      ? { ...room, config: { ...room.config, ...config } }
      : room);
    this.socket.emit("config:set", config);
  }
  setSelectedImpostors(ids: string[]): void {
    this.selectedImpostorIds.set(ids);
    this.socket.emit("config:set", { selectedImpostorIds: ids });
  }
  start(): void {
    this.socket.emit("round:start", (res: Ack) => {
      if (res?.error) this.notify(res.error, { tone: "error" });
    });
  }
  leaveRound(): void {
    this.socket.emit("round:leave", (res: Ack) => {
      if (res?.error) this.notify(res.error, { tone: "error" });
    });
  }
  endGame(): void {
    this.socket.emit("game:end", (res: Ack) => {
      if (res?.error) this.notify(res.error, { tone: "error" });
    });
  }
  nextRound(): void {
    this.socket.emit("round:next");
  }
  markImpostor(): void {
    this.socket.emit("impostor:mark", (res: Ack) => {
      if (res?.error) this.notify(res.error, { tone: "error" });
    });
  }
  kick(playerId: string): void {
    this.socket.emit("lobby:kick", { playerId });
  }
  setHost(playerId: string): void {
    this.socket.emit("lobby:setHost", { playerId }, (res: Ack) => {
      if (res?.error) this.notify(res.error, { tone: "error" });
    });
  }
  leave(): void {
    this.socket.emit("lobby:leave");
    this.clearSession();
    this.reset();
  }
  shareLink(): void {
    const url = `${location.origin}/?c=${this.room()?.code ?? ""}`;
    const fallback = () =>
      navigator.clipboard
        ?.writeText(url)
        .then(() => this.notify("Enlace copiado", { tone: "success", icon: "check" }))
        .catch(() => window.prompt("Copia el enlace:", url));
    if (typeof navigator.share === "function") {
      navigator.share({ title: "El Impostor", text: "Únete a mi partida", url }).catch((err) => {
        if (err instanceof DOMException && err.name === "AbortError") return;
        fallback();
      });
    } else {
      fallback();
    }
  }
  copyCode(): void {
    const code = this.room()?.code ?? "";
    navigator.clipboard
      ?.writeText(code)
      .then(() => this.notify("Código de sala copiado", { tone: "success", icon: "clipboard" }))
      .catch(() => window.prompt("Copia el código:", code));
  }
  notify(message: string, options: ToastOptions = {}): void {
    const hasErrorPrefix = /^ERROR:\s*/i.test(message);
    const cleanText = hasErrorPrefix ? message.replace(/^ERROR:\s*/i, "").trim() : message.trim();
    const lead = options.lead?.trim() || undefined;
    if (!cleanText && !lead) return;

    const tone: ToastTone = options.tone ?? (hasErrorPrefix ? "error" : "info");
    const icon: IconName = options.icon ?? DEFAULT_TOAST_ICONS[tone];
    const durationMs = options.durationMs ?? (tone === "error" ? 5400 : 4600);

    // Deduplicate identical visible toast by refreshing it instead of stacking
    const existing = this.toasts().find(
      (t) => !t.closing && t.tone === tone && t.text === cleanText && t.lead === lead,
    );
    if (existing) {
      this.clearToastTimer(existing.id);
      this.scheduleToastDismiss(existing.id, durationMs);
      this.announceToast(lead ? `${lead} ${cleanText}` : cleanText, tone === "error");
      return;
    }

    const id = this.nextToastId++;
    const item: ToastItem = { id, tone, text: cleanText, lead, icon, durationMs };

    this.toasts.update((list) => {
      const next = [...list, item];
      if (next.length > MAX_TOASTS) {
        const overflow = next.slice(0, next.length - MAX_TOASTS);
        for (const old of overflow) this.clearToastTimer(old.id);
        return next.slice(-MAX_TOASTS);
      }
      return next;
    });

    this.scheduleToastDismiss(id, durationMs);
    this.announceToast(lead ? `${lead} ${cleanText}` : cleanText, tone === "error");
  }

  pauseToast(id: number): void {
    const state = this.toastTimers.get(id);
    if (!state || !state.timer) return;
    clearTimeout(state.timer);
    state.timer = undefined;
    state.remainingMs = Math.max(0, state.remainingMs - (Date.now() - state.startedAt));
    this.toasts.update((list) =>
      list.map((t) => (t.id === id ? { ...t, paused: true } : t)),
    );
  }

  resumeToast(id: number): void {
    const state = this.toastTimers.get(id);
    if (!state || state.timer) return;
    const target = this.toasts().find((t) => t.id === id && !t.closing);
    if (!target) return;
    const remaining = Math.max(1200, state.remainingMs);
    this.toasts.update((list) =>
      list.map((t) => (t.id === id ? { ...t, paused: false } : t)),
    );
    this.scheduleToastDismiss(id, remaining);
  }

  dismissToast(id: number): void {
    this.clearToastTimer(id);
    const exists = this.toasts().some((t) => t.id === id && !t.closing);
    if (!exists) return;

    const reduceMotion =
      typeof window !== "undefined" &&
      window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
    if (reduceMotion) {
      this.toasts.update((list) => list.filter((t) => t.id !== id));
      return;
    }

    this.toasts.update((list) =>
      list.map((t) => (t.id === id ? { ...t, closing: true } : t)),
    );
    setTimeout(() => {
      this.toasts.update((list) => list.filter((t) => t.id !== id));
    }, TOAST_EXIT_MS);
  }

  private scheduleToastDismiss(id: number, durationMs: number): void {
    this.clearToastTimer(id);
    const timer = setTimeout(() => this.dismissToast(id), durationMs);
    this.toastTimers.set(id, { timer, remainingMs: durationMs, startedAt: Date.now() });
  }

  private clearToastTimer(id: number): void {
    const state = this.toastTimers.get(id);
    if (state?.timer) clearTimeout(state.timer);
    this.toastTimers.delete(id);
  }

  private announceToast(text: string, urgent: boolean): void {
    const doc = document as Document & {
      ariaNotify?: (message: string, options?: { priority?: "normal" | "high" }) => void;
    };
    if (typeof doc.ariaNotify === "function") {
      doc.ariaNotify(text, { priority: urgent ? "high" : "normal" });
      return;
    }
    this.toastAnnouncement.update((prev) => ({
      text,
      urgent,
      seq: (prev?.seq ?? 0) + 1,
    }));
  }
  name(): string {
    return this.loadSession().name ?? "";
  }
  isEliminated(): boolean {
    const me = this.me();
    return Boolean(me && this.room()?.players.find((player) => player.id === me)?.eliminated);
  }
  isObserver(): boolean {
    return this.isEliminated() || Boolean(this.role()?.observe);
  }

  private phaseFor(value: string): Phase {
    return ["lobby", "round", "gameover"].includes(value)
      ? (value as Phase)
      : "waiting";
  }
  private startTimer(startedAt: number): void {
    this.roundStartedAt.set(startedAt);
    this.now.set(Date.now());
    if (!this.ticker) {
      this.ticker = setInterval(() => this.now.set(Date.now()), 1000);
    }
  }
  private stopTimer(): void {
    this.roundStartedAt.set(null);
    if (this.ticker) {
      clearInterval(this.ticker);
      this.ticker = undefined;
    }
  }
  private triggerRoundIntro(impostorCount: number): void {
    this.clearRoundIntro();
    const count = Math.max(1, Number(impostorCount) || 1);
    this.roundIntro.set({ impostorCount: count, durationMs: ROUND_INTRO_MS });
    this.roundIntroTimer = setTimeout(() => {
      this.roundIntroTimer = undefined;
      this.roundIntro.set(null);
    }, ROUND_INTRO_MS);
  }
  private clearRoundIntro(): void {
    if (this.roundIntroTimer) {
      clearTimeout(this.roundIntroTimer);
      this.roundIntroTimer = undefined;
    }
    this.roundIntro.set(null);
  }
  private notifyPlayerChanges(previous: Room, current: Room): void {
    const previousPlayers = new Map(previous.players.map((player) => [player.name, player]));
    const currentPlayers = new Map(current.players.map((player) => [player.name, player]));

    for (const [name, player] of currentPlayers) {
      const oldPlayer = previousPlayers.get(name);
      if (!oldPlayer) {
        this.notify("se ha unido a la sala", { tone: "success", lead: name, icon: "player" });
      } else if (!oldPlayer.connected && player.connected) {
        this.notify("se ha reconectado", { tone: "info", lead: name, icon: "plug" });
      }
    }
    for (const [name, player] of previousPlayers) {
      const currentPlayer = currentPlayers.get(name);
      if (player.connected && (!currentPlayer || !currentPlayer.connected)) {
        this.notify("ha dejado la sala", { tone: "warning", lead: name, icon: "logout" });
      }
    }
  }
  private rejoinOnce(attempt = 0): void {
    if (this.rejoinInProgress || !this.connected()) return;
    const session = this.loadSession();
    if (!session.code || !session.playerId || !session.reconnectToken || !session.name) return;
    this.rejoinInProgress = true;
    const requestId = ++this.rejoinRequestId;
    this.rejoinTimeout = setTimeout(() => {
      if (requestId !== this.rejoinRequestId) return;
      this.rejoinInProgress = false;
      if (this.connected()) this.scheduleRejoin(attempt + 1);
    }, 10000);
    this.socket.emit(
      "room:join",
      {
        code: session.code,
        name: session.name,
        playerId: session.playerId,
        reconnectToken: session.reconnectToken,
      },
      (res: Ack) => {
        if (requestId !== this.rejoinRequestId) return;
        clearTimeout(this.rejoinTimeout);
        this.rejoinInProgress = false;
        if (!res) {
          if (this.connected()) this.scheduleRejoin(attempt + 1);
          return;
        }
        if (res.error && /otra pestaña/.test(res.error)) {
          this.scheduleRejoin(attempt + 1);
          return;
        }
        if (res.error) {
          this.cancelRejoin();
          this.restoringSession = false;
          this.reconnecting.set(false);
          if (!/otra pestaña/.test(res.error)) {
            this.clearSession();
            this.reset();
          }
        }
      },
    );
  }
  private cancelRejoin(): void {
    clearTimeout(this.rejoinTimeout);
    clearTimeout(this.rejoinRetry);
    this.rejoinTimeout = undefined;
    this.rejoinRetry = undefined;
    this.rejoinInProgress = false;
    this.rejoinRequestId += 1;
  }
  private recoverConnection = (): void => {
    const session = this.loadSession();
    if (!session.code || !session.playerId || !session.reconnectToken || !session.name) return;
    const now = Date.now();
    if (now - this.lastWakeRecovery < 3000) return;
    this.lastWakeRecovery = now;
    if (this.socket.connected) {
      this.rejoinOnce();
    } else {
      this.socket.connect();
    }
  };
  private recoverOnVisibility = (): void => {
    if (document.visibilityState === "visible") this.recoverConnection();
  };
  private scheduleRejoin(attempt: number): void {
    clearTimeout(this.rejoinRetry);
    this.rejoinRetry = setTimeout(
      () => this.rejoinOnce(attempt),
      Math.min(3000, 400 + attempt * 300),
    );
  }
  private loadSession(): { name?: string; code?: string; playerId?: string; reconnectToken?: string } {
    try {
      return JSON.parse(localStorage.getItem(SESSION_KEY) ?? "{}") as {
        name?: string;
        code?: string;
        playerId?: string;
        reconnectToken?: string;
      };
    } catch {
      return {};
    }
  }
  private saveSession(session: {
    name: string;
    code?: string;
    playerId?: string;
    reconnectToken?: string;
  }): void {
    localStorage.setItem(SESSION_KEY, JSON.stringify(session));
  }
  private clearSession(): void {
    const session = this.loadSession();
    delete session.code;
    delete session.playerId;
    delete session.reconnectToken;
    localStorage.setItem(SESSION_KEY, JSON.stringify(session));
  }
  private reset(): void {
    this.stopTimer();
    this.clearRoundIntro();
    this.phase.set("home");
    if (location.search) history.replaceState(null, "", "/");
    this.room.set(null);
    this.me.set(null);
    this.role.set(null);
    this.reveal.set(null);
    this.wordOptions.set([]);
    this.wordOptionsMeta.set([]);
    this.selectedImpostorIds.set([]);
    this.starter.set(null);
  }
}
