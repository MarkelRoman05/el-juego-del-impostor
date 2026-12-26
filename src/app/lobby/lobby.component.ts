import {
  afterNextRender,
  ChangeDetectionStrategy,
  Component,
  computed,
  ElementRef,
  inject,
  Injector,
  OnInit,
  signal,
  viewChild,
} from "@angular/core";
import { CommonModule } from "@angular/common";
import { FormsModule } from "@angular/forms";
import { RoomConfig, WordOptionMeta } from "../game.models";
import { GameService } from "../game.service";
import { ConfirmService } from "../confirm/confirm.service";
import { MoreMenuService } from "../more-menu/more-menu.service";
import { IconComponent } from "../icon/icon.component";

@Component({
  selector: "impostor-lobby",
  standalone: true,
  imports: [CommonModule, FormsModule, IconComponent],
  templateUrl: "./lobby.component.html",
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class LobbyComponent implements OnInit {
  readonly game = inject(GameService);
  readonly confirm = inject(ConfirmService);
  readonly menu = inject(MoreMenuService);
  private readonly injector = inject(Injector);
  private readonly wordPickerList = viewChild<ElementRef<HTMLUListElement>>("wordPickerList");
  readonly categories = signal<Array<{ key: string; label: string; wordCount: number }>>([]);
  readonly loadingCategories = signal(true);
  readonly selectedWord = signal("");
  readonly manualWord = signal("");
  readonly customPista = signal("");
  readonly customInfo = signal("");
  readonly exactWord = computed(() => this.selectedWord() || this.manualWord());
  readonly wordOptionItems = computed<WordOptionMeta[]>(() => {
    if (!this.hasSelectedCategory()) return [];
    const meta = this.game.wordOptionsMeta();
    if (meta.length > 0) return meta;
    return this.game.wordOptions().map((word) => ({ word, category: "", info: "" }));
  });

  readonly pickerOpen = signal(false);
  readonly pickerQuery = signal("");
  readonly filteredWords = computed<WordOptionMeta[]>(() => {
    const norm = (v: string) => v.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase();
    const q = norm(this.pickerQuery().trim());
    const items = this.wordOptionItems();
    return q
      ? items.filter((item) =>
          norm(item.word).includes(q) ||
          norm(item.category).includes(q) ||
          norm(item.info).includes(q),
        )
      : items;
  });

  readonly impostorPickerOpen = signal(false);
  readonly impostorPickerQuery = signal("");
  readonly hostPlaysHelpOpen = signal(false);
  readonly eligibleImpostorPlayers = computed(() => {
    const room = this.game.room();
    if (!room) return [];
    return room.players.filter((p) => p.connected && p.id !== room.hostId);
  });
  readonly selectedImpostorIds = computed(() => {
    const valid = new Set(this.eligibleImpostorPlayers().map((p) => p.id));
    return this.game.selectedImpostorIds().filter((id) => valid.has(id));
  });
  readonly selectedImpostorNames = computed(() => {
    const byId = new Map(this.eligibleImpostorPlayers().map((p) => [p.id, p.name]));
    return this.selectedImpostorIds()
      .map((id) => byId.get(id))
      .filter((name): name is string => Boolean(name));
  });
  readonly targetImpostorCount = computed(() => this.game.room()?.config.impostors ?? 1);
  readonly filteredImpostorPlayers = computed(() => {
    const norm = (v: string) => v.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase();
    const q = norm(this.impostorPickerQuery().trim());
    const players = this.eligibleImpostorPlayers();
    return q ? players.filter((p) => norm(p.name).includes(q)) : players;
  });

  openPicker(): void {
    if (!this.hasSelectedCategory()) return;
    this.pickerQuery.set("");
    this.pickerOpen.set(true);
    if (this.selectedWord()) {
      afterNextRender(() => this.scrollToSelectedWord(), { injector: this.injector });
    }
  }
  closePicker(): void {
    this.pickerOpen.set(false);
  }
  pickWord(word: string): void {
    this.setSelectedWord(word);
    this.closePicker();
  }
  private scrollToSelectedWord(): void {
    const list = this.wordPickerList()?.nativeElement;
    if (!list) return;
    const pickedEl = list.querySelector<HTMLElement>(".picker-item.picked");
    if (!pickedEl) return;
    const listRect = list.getBoundingClientRect();
    const itemRect = pickedEl.getBoundingClientRect();
    const targetTop =
      list.scrollTop + (itemRect.top - listRect.top) - (list.clientHeight - itemRect.height) / 2;
    list.scrollTop = Math.max(0, targetTop);
  }

  openImpostorPicker(): void {
    if (this.eligibleImpostorPlayers().length === 0) return;
    this.impostorPickerQuery.set("");
    this.impostorPickerOpen.set(true);
  }
  closeImpostorPicker(): void {
    this.impostorPickerOpen.set(false);
  }
  isImpostorSelected(playerId: string): boolean {
    return this.selectedImpostorIds().includes(playerId);
  }
  toggleImpostor(playerId: string): void {
    const limit = this.targetImpostorCount();
    const current = this.selectedImpostorIds();
    if (limit <= 1) {
      if (current.includes(playerId)) {
        this.game.setSelectedImpostors([]);
      } else {
        this.game.setSelectedImpostors([playerId]);
        this.closeImpostorPicker();
      }
      return;
    }
    if (current.includes(playerId)) {
      this.game.setSelectedImpostors(current.filter((id) => id !== playerId));
    } else if (current.length < limit) {
      this.game.setSelectedImpostors([...current, playerId]);
    }
  }
  clearSelectedImpostors(): void {
    this.game.setSelectedImpostors([]);
    this.closeImpostorPicker();
  }

  async ngOnInit(): Promise<void> {
    try {
      const res = await fetch("/api/categories");
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = await res.json();
      const entries = Object.entries(data.categories || {}) as Array<[string, { label: string; wordCount?: number }]>;
      this.categories.set(
        entries.map(([key, cat]) => ({
          key,
          label: cat.label,
          wordCount: typeof cat.wordCount === "number" ? cat.wordCount : 0,
        })),
      );
    } catch (err) {
      console.error("Failed to load categories:", err);
    } finally {
      this.loadingCategories.set(false);
    }
  }

  isHost(): boolean {
    return this.game.me() === this.game.room()?.hostId;
  }
  connectedPlayers(): number {
    return (
      this.game.room()?.players.filter((player) => player.connected && (player.id !== this.game.room()?.hostId || this.game.room()?.config.hostPlays !== false)).length ?? 0
    );
  }
  maxImpostors(): number {
    return Math.max(1, Math.min(3, this.connectedPlayers() - 1));
  }
  hasSelectedCategory(): boolean {
    return this.selectedCategories().length > 0;
  }
  canStart(): boolean {
    return this.hasSelectedCategory() || this.exactWord().trim().length > 0;
  }
  setConfig(key: keyof RoomConfig, value: string | number | boolean): void {
    this.game.configure({ [key]: value });
    if (key === "hostPlays" && value === true) {
      this.selectedWord.set("");
      this.manualWord.set("");
      this.customPista.set("");
      this.customInfo.set("");
      this.impostorPickerOpen.set(false);
      this.game.setSelectedImpostors([]);
      this.game.configure({ customWords: "", hostWordFromCatalog: false, customPista: "", customInfo: "" });
    }
  }
  setSelectedWord(word: string): void {
    this.selectedWord.set(word);
    this.manualWord.set("");
    this.customPista.set("");
    this.customInfo.set("");
    this.game.configure({ customWords: word, hostWordFromCatalog: Boolean(word), customPista: "", customInfo: "" });
  }
  setManualWord(value: string): void {
    const word = value.slice(0, 40);
    this.selectedWord.set("");
    this.manualWord.set(word);
    if (!word.trim()) {
      this.customPista.set("");
      this.customInfo.set("");
      this.game.configure({ customWords: word, hostWordFromCatalog: false, customPista: "", customInfo: "" });
      return;
    }
    this.game.configure({ customWords: word, hostWordFromCatalog: false });
  }
  setCustomPista(value: string): void {
    const text = value.slice(0, 120);
    this.customPista.set(text);
    this.game.configure({ customPista: text });
  }
  setCustomInfo(value: string): void {
    const text = value.slice(0, 240);
    this.customInfo.set(text);
    this.game.configure({ customInfo: text });
  }
  selectedCategories(): string[] {
    const value = this.game.room()?.config.category ?? "";
    if (value === "mezcla") {
      return this.categories().map((cat) => cat.key);
    }
    const available = new Set(this.categories().map((cat) => cat.key));
    return value.split(",").filter((key) => key.length > 0 && available.has(key));
  }
  isCategorySelected(key: string): boolean {
    return this.selectedCategories().includes(key);
  }
  setCategory(key: string, checked: boolean): void {
    const selected = new Set(this.selectedCategories());
    if (checked) selected.add(key);
    else selected.delete(key);
    this.setConfig("category", [...selected].join(","));
  }
  toggleCategory(key: string): void {
    if (!this.isHost()) return;
    this.setCategory(key, !this.isCategorySelected(key));
  }
  isAllCategoriesSelected(): boolean {
    const value = this.game.room()?.config.category ?? "";
    if (value === "mezcla") return true;
    const selected = this.selectedCategories();
    return this.categories().length > 0 && selected.length === this.categories().length;
  }
  setAllCategories(checked: boolean): void {
    if (checked) {
      this.setConfig("category", "mezcla");
    } else {
      this.setConfig("category", "");
    }
  }
  toggleAllCategories(): void {
    if (!this.isHost() || this.categories().length === 0) return;
    this.setAllCategories(!this.isAllCategoriesSelected());
  }
  openMenu(player: { id: string; name: string }): void {
    this.menu.show(player);
  }
  async leave(): Promise<void> {
    if (await this.confirm.ask("¿Seguro que quieres salir de la sala?")) {
      this.game.leave();
    }
  }
}
