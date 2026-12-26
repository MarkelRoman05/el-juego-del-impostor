import type { IconName } from "./icon/icon.component";

export type Phase =
  | "home"
  | "lobby"
  | "round"
  | "gameover"
  | "waiting";
export type Role = "player" | "impostor";

export interface Player {
  id: string;
  name: string;
  connected: boolean;
  eliminated?: boolean;
  waiting?: boolean;
}
export interface RoomConfig {
  impostors: number;
  category: string;
  customWordsCount: number;
  impostorHint: boolean;
  hostPlays: boolean;
}
export interface Room {
  code: string;
  hostId: string | null;
  phase: string;
  players: Player[];
  config: RoomConfig;
}
export interface RolePayload {
  role: Role;
  word?: string;
  category: string;
  pista?: string;
  info?: string;
  starter?: string;
  starterId?: string;
  impostors?: string[];
  startedAt?: number;
  observe?: boolean;
}
export interface RevealData {
  gameOver: boolean;
  word?: string;
  category?: string;
  info?: string;
  reason?: string;
  durationMs?: number;
  impostors?: Array<{ id: string; name: string }>;
}
export interface Ack {
  ok?: boolean;
  error?: string;
}

export type ToastTone = "info" | "success" | "warning" | "error";

export interface ToastItem {
  id: number;
  tone: ToastTone;
  text: string;
  lead?: string;
  icon: IconName;
  durationMs: number;
  closing?: boolean;
  paused?: boolean;
}

export interface WordOptionMeta {
  word: string;
  category: string;
  info: string;
}

export interface RoundIntro {
  impostorCount: number;
  durationMs: number;
}

export interface ToastOptions {
  tone?: ToastTone;
  lead?: string;
  icon?: IconName;
  durationMs?: number;
}
