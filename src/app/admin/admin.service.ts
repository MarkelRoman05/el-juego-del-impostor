import { Injectable, signal } from "@angular/core";

interface RoomInfo {
  code: string;
  phase: string;
  players: number;
  connected: number;
  category: string;
  impostors: number;
  customWordsCount: number;
  createdAt: number;
}

export interface AdminCategory {
  label: string;
  words: string[];
  pistas?: string[];
  infos?: string[];
  custom: boolean;
}

const SSO_LOGOUT_URL = "https://sso.markel05.me/logout";

@Injectable({ providedIn: "root" })
export class AdminService {
  private readonly API_BASE = "/api/admin";
  private csrfToken = "";

  readonly checked = signal(false);
  readonly isAuthenticated = signal(false);
  readonly username = signal("");
  readonly rooms = signal<RoomInfo[]>([]);
  readonly categories = signal<Record<string, AdminCategory>>({});
  readonly loading = signal(false);
  readonly error = signal<string | null>(null);

  private redirectToSso(): void {
    this.isAuthenticated.set(false);
    this.csrfToken = "";
    window.location.href = `${this.API_BASE}/sso`;
  }

  private async adminFetch(url: string, options: RequestInit = {}): Promise<Response> {
    const method = (options.method || "GET").toUpperCase();
    const headers: Record<string, string> = {
      Accept: "application/json",
      ...((options.headers as Record<string, string>) || {}),
    };
    if (method !== "GET" && method !== "HEAD" && this.csrfToken) {
      headers["X-CSRF-Token"] = this.csrfToken;
    }
    const res = await fetch(url, {
      credentials: "same-origin",
      redirect: "manual",
      ...options,
      headers,
    });
    if (res.type === "opaqueredirect" || res.status === 401) {
      this.redirectToSso();
      throw new Error("SSO requerido");
    }
    return res;
  }

  async checkSession(redirect = true): Promise<boolean> {
    this.loading.set(true);
    this.error.set(null);
    try {
      const res = await fetch(`${this.API_BASE}/me`, {
        credentials: "same-origin",
        headers: { Accept: "application/json" },
        redirect: "manual",
        cache: "no-store",
      });
      if (res.type === "opaqueredirect" || res.status === 401 || res.status === 403) {
        this.checked.set(true);
        this.isAuthenticated.set(false);
        this.csrfToken = "";
        if (redirect) this.redirectToSso();
        return false;
      }
      if (!res.ok) {
        this.checked.set(true);
        this.isAuthenticated.set(false);
        return false;
      }
      const data = await res.json();
      if (data.authenticated) {
        this.checked.set(true);
        this.isAuthenticated.set(true);
        this.username.set(data.username || "");
        this.csrfToken = data.csrfToken || "";
        return true;
      }
      this.checked.set(true);
      this.isAuthenticated.set(false);
      if (redirect) this.redirectToSso();
      return false;
    } catch {
      this.checked.set(true);
      this.isAuthenticated.set(false);
      this.error.set("Error de conexión con SSO");
      return false;
    } finally {
      this.loading.set(false);
    }
  }

  startSsoLogin(): void {
    this.redirectToSso();
  }

  async logout(): Promise<void> {
    let logoutUrl = `${SSO_LOGOUT_URL}?rd=${encodeURIComponent(window.location.origin + "/")}`;
    try {
      const res = await fetch(`${this.API_BASE}/logout`, {
        method: "POST",
        credentials: "same-origin",
        headers: {
          Accept: "application/json",
          "Content-Type": "application/json",
          ...(this.csrfToken ? { "X-CSRF-Token": this.csrfToken } : {}),
        },
        body: "{}",
      });
      if (res.ok) {
        const data = await res.json().catch(() => ({}));
        if (typeof data.logoutUrl === "string" && data.logoutUrl.startsWith("https://sso.markel05.me/")) {
          logoutUrl = data.logoutUrl;
        }
      }
    } catch {
      // ignore and still clear client state + redirect
    }
    this.checked.set(false);
    this.isAuthenticated.set(false);
    this.username.set("");
    this.csrfToken = "";
    this.rooms.set([]);
    this.categories.set({});
    window.location.href = logoutUrl;
  }

  async loadRooms(): Promise<void> {
    if (!this.isAuthenticated()) return;
    try {
      const res = await this.adminFetch(`${this.API_BASE}/rooms`);
      if (!res.ok) throw new Error("rooms");
      const data = await res.json();
      this.rooms.set(Array.isArray(data.rooms) ? data.rooms : []);
    } catch {
      if (this.isAuthenticated()) this.error.set("Error al cargar salas");
    }
  }

  async deleteRoom(code: string): Promise<boolean> {
    if (!this.isAuthenticated()) return false;
    try {
      const res = await this.adminFetch(`${this.API_BASE}/rooms/${encodeURIComponent(code)}`, {
        method: "DELETE",
      });
      if (res.ok) {
        await this.loadRooms();
        return true;
      }
      return false;
    } catch {
      if (this.isAuthenticated()) this.error.set("Error al eliminar sala");
      return false;
    }
  }

  async loadCategories(): Promise<void> {
    if (!this.isAuthenticated()) return;
    try {
      const res = await this.adminFetch(`${this.API_BASE}/categories`);
      const data = await res.json();
      this.categories.set(data.categories || {});
    } catch {
      if (this.isAuthenticated()) this.error.set("Error al cargar categorías");
    }
  }

  async createCategory(key: string, label: string, words: string[], pistas?: string[], infos?: string[]): Promise<boolean> {
    if (!this.isAuthenticated()) return false;
    this.loading.set(true);
    this.error.set(null);
    try {
      const res = await this.adminFetch(`${this.API_BASE}/categories`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ key, label, words, pistas, infos }),
      });
      const data = await res.json();
      if (res.ok) {
        this.categories.set(data.categories || {});
        return true;
      }
      this.error.set(data.error || "Error al crear categoría");
      return false;
    } catch {
      if (this.isAuthenticated()) this.error.set("Error de conexión");
      return false;
    } finally {
      this.loading.set(false);
    }
  }

  async updateCategory(key: string, updates: { label?: string; words?: string[]; pistas?: string[]; infos?: string[] }): Promise<boolean> {
    if (!this.isAuthenticated()) return false;
    this.loading.set(true);
    this.error.set(null);
    try {
      const res = await this.adminFetch(`${this.API_BASE}/categories/${encodeURIComponent(key)}`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(updates),
      });
      const data = await res.json();
      if (res.ok) {
        this.categories.set(data.categories || {});
        return true;
      }
      this.error.set(data.error || "Error al actualizar categoría");
      return false;
    } catch {
      if (this.isAuthenticated()) this.error.set("Error de conexión");
      return false;
    } finally {
      this.loading.set(false);
    }
  }

  async deleteCategory(key: string): Promise<boolean> {
    if (!this.isAuthenticated()) return false;
    this.loading.set(true);
    this.error.set(null);
    try {
      const res = await this.adminFetch(`${this.API_BASE}/categories/${encodeURIComponent(key)}`, {
        method: "DELETE",
      });
      const data = await res.json();
      if (res.ok) {
        this.categories.set(data.categories || {});
        return true;
      }
      this.error.set(data.error || "Error al eliminar categoría");
      return false;
    } catch {
      if (this.isAuthenticated()) this.error.set("Error de conexión");
      return false;
    } finally {
      this.loading.set(false);
    }
  }

  async reorderCategories(order: string[]): Promise<boolean> {
    if (!this.isAuthenticated()) return false;
    try {
      const res = await this.adminFetch(`${this.API_BASE}/categories/order`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ order }),
      });
      const data = await res.json();
      if (res.ok) {
        this.categories.set(data.categories || {});
        return true;
      }
      this.error.set(data.error || "Error al reordenar categorías");
      return false;
    } catch {
      if (this.isAuthenticated()) this.error.set("Error de conexión");
      return false;
    }
  }
}
