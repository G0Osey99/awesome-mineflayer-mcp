/**
 * Tracks the single server-side open window/container session.
 *
 * mineflayer's `open*` helpers (openContainer, openFurnace, openVillager,
 * openEnchantmentTable, openAnvil) all return the window object itself, extended
 * with extra methods. Tools record which kind they opened so the per-window
 * action tools can use those methods.
 *
 * The server can also open windows on its own (plugin menus, NPC shops, a
 * command that opens an inventory) or replace one window with another without a
 * close. `bot.currentWindow` is the source of truth: anything we hold that is
 * not the current window is stale, and a current window we didn't open is
 * tracked as a generic "container" from source "server".
 */

import type { Bot } from "mineflayer";
import { errors, ToolError } from "../util/errors.js";
import { chatText } from "../util/format.js";

export type WindowKind = "container" | "furnace" | "villager" | "enchant" | "anvil";
export type WindowSource = "tool" | "server";

const KIND_LABEL: Record<WindowKind, string> = {
  container: "container",
  furnace: "furnace (open_furnace)",
  villager: "villager trade window (open_villager)",
  enchant: "enchanting table (open_enchantment_table)",
  anvil: "anvil (open_anvil)",
};

export interface WindowInfo {
  id: number | null;
  type: string | null;
  title: string | null;
  kind: WindowKind;
  source: WindowSource;
  slotCount: number | null;
  /** First slot index of the bot's own inventory section within this window. */
  inventoryStart: number | null;
}

/**
 * Copy a closing window's player-inventory section back into bot.inventory.
 * mineflayer only does this when the bot closes a window itself, not when the
 * server closes it (or swaps servers), which would leave bot.inventory stale.
 */
function syncInventoryFrom(bot: Bot, old: unknown): void {
  const w = old as { slots?: any[]; inventoryStart?: number; inventoryEnd?: number } | null;
  const inv = bot.inventory as any;
  if (!w || !Array.isArray(w.slots) || w === inv || typeof w.inventoryStart !== "number") return;
  if (typeof w.inventoryEnd !== "number" || typeof inv?.inventoryStart !== "number") return;
  const offset = w.inventoryStart - inv.inventoryStart;
  for (let i = w.inventoryStart; i < w.inventoryEnd; i++) {
    const item = w.slots[i] ?? null;
    const slot = i - offset;
    const cur = inv.slots[slot] ?? null;
    const same =
      (item === null && cur === null) ||
      (item && cur && item.type === cur.type && item.count === cur.count && item.metadata === cur.metadata);
    if (same) continue;
    if (item) item.slot = slot;
    inv.updateSlot(slot, item);
  }
}

/** Window types each specialised kind accepts (mirrors mineflayer's own checks). */
const KIND_TYPES: Record<Exclude<WindowKind, "container">, RegExp> = {
  furnace: /^minecraft:(furnace|blast_furnace|smoker)/,
  villager: /^minecraft:(villager|merchant)/,
  enchant: /^minecraft:enchant/,
  anvil: /^minecraft:(chipped_|damaged_)?anvil/,
};

/** Raw trade-list packet names across protocol versions. */
const TRADE_LIST_PACKETS = ["trade_list", "MC|TrList", "minecraft:trader_list"];

export class WindowManager {
  private bot: Bot | null = null;
  /** Last trade-list packet seen, so a server-opened merchant window can be adopted. */
  private lastTradeList: { name: string; packet: any } | null = null;
  /** auto-eat was switched off by us because a window opened; turn it back on at close. */
  private pausedAutoEat = false;
  private opened: any = null;
  private kind: WindowKind | null = null;
  private source: WindowSource | null = null;
  private detach: (() => void) | null = null;

  /** Follow windowOpen/windowClose so server-opened windows are tracked too. */
  attach(bot: Bot): void {
    this.detachFromBot();
    this.bot = bot;
    // Fires for every window, including ones our open_* tools are about to
    // claim via set(); set() runs afterwards and overrides kind/source.
    // auto-eat equips food by clicking inventory slots, which would hit the
    // open window instead: pause it while any window is open.
    this.pausedAutoEat = false;
    const onOpen = (window: unknown): void => {
      this.track("container", window, "server");
      const ae = (bot as any).autoEat;
      if (ae?.enabled && typeof ae.disableAuto === "function") {
        ae.disableAuto();
        this.pausedAutoEat = true;
      }
    };
    const onClose = (old: unknown): void => {
      syncInventoryFrom(bot, old);
      this.clear();
      if (this.pausedAutoEat) {
        this.pausedAutoEat = false;
        (bot as any).autoEat?.enableAuto?.();
      }
    };
    const client = (bot as any)._client;
    const tradeListeners = TRADE_LIST_PACKETS.map((name) => {
      const fn = (packet: any): void => {
        this.lastTradeList = { name, packet };
      };
      client?.on?.(name, fn);
      return () => client?.removeListener?.(name, fn);
    });
    bot.on("windowOpen", onOpen);
    bot.on("windowClose", onClose);
    this.detach = () => {
      bot.removeListener("windowOpen", onOpen);
      bot.removeListener("windowClose", onClose);
      for (const off of tradeListeners) off();
    };
  }

  detachFromBot(): void {
    this.detach?.();
    this.detach = null;
    this.bot = null;
    this.clear();
  }

  /**
   * Close `w` only if it is still the bot's current window. If the server has
   * since replaced it, closing it would send a close for the wrong window id
   * and leave the client and server out of sync.
   */
  closeIfCurrent(w: unknown): void {
    if (!w) return;
    const current = this.bot ? (this.bot as { currentWindow?: unknown }).currentWindow : w;
    if (current === w) {
      try {
        (w as { close?: () => void }).close?.();
      } catch {
        /* ignore close failures */
      }
    }
    this.live();
  }

  /** The user changed auto-eat explicitly: don't override it when the window closes. */
  forgetAutoEatPause(): void {
    this.pausedAutoEat = false;
  }

  /** Record a window opened by one of our tools. */
  set(kind: WindowKind, obj: unknown): void {
    this.track(kind, obj, "tool");
  }

  clear(): void {
    this.kind = null;
    this.opened = null;
    this.source = null;
  }

  private track(kind: WindowKind, obj: unknown, source: WindowSource): void {
    this.kind = kind;
    this.opened = obj;
    this.source = source;
  }

  /** Reconcile with bot.currentWindow and return the live window, or null. */
  private live(): any {
    if (!this.bot) return this.opened;
    const current = (this.bot as { currentWindow?: unknown }).currentWindow ?? null;
    if (!current) {
      this.clear();
      return null;
    }
    if (current !== this.opened) this.track("container", current, "server");
    return this.opened;
  }

  get currentKind(): WindowKind | null {
    return this.live() ? this.kind : null;
  }

  /** Summary of the open window (any kind, any source), or null. */
  info(): WindowInfo | null {
    const w = this.live();
    if (!w) return null;
    return {
      id: typeof w.id === "number" ? w.id : null,
      type: typeof w.type === "string" ? w.type : null,
      title: chatText(w.title),
      kind: this.kind ?? "container",
      source: this.source ?? "server",
      slotCount: Array.isArray(w.slots) ? w.slots.length : null,
      inventoryStart: typeof w.inventoryStart === "number" ? w.inventoryStart : null,
    };
  }

  /** The open window (chest, server menu, or any other kind), or throw NO_WINDOW. */
  requireContainer(): any {
    const w = this.live();
    if (!w) throw errors.noWindow();
    return w;
  }

  /**
   * Run an open_* call; if it fails after a window appeared (e.g. the block
   * was not the expected type), close that window instead of leaving it open.
   */
  async openWith<T>(fn: () => Promise<T>): Promise<T> {
    const before = this.bot ? (this.bot as { currentWindow?: unknown }).currentWindow : null;
    try {
      return await fn();
    } catch (e) {
      const now = this.bot ? (this.bot as { currentWindow?: any }).currentWindow : null;
      if (now && now !== before) this.closeIfCurrent(now);
      throw e;
    }
  }

  /**
   * Turn a server-opened furnace / merchant / enchanting / anvil window into
   * the same wrapper the open_* tools produce, by running mineflayer's own
   * open helper with block/entity activation short-circuited to the window
   * that is already open.
   */
  private async adopt(kind: Exclude<WindowKind, "container">): Promise<any> {
    const bot = this.bot as any;
    const w = bot.currentWindow;
    const origBlock = bot.openBlock;
    const origEntity = bot.openEntity;
    const already = async (): Promise<unknown> => w;
    bot.openBlock = already;
    bot.openEntity = already;
    let p: Promise<any>;
    try {
      if (kind === "furnace") p = bot.openFurnace({});
      else if (kind === "anvil") p = bot.openAnvil({});
      else if (kind === "enchant") p = bot.openEnchantmentTable({ name: "enchanting_table" });
      else {
        const reg = bot.registry?.entitiesByName ?? {};
        const villagerType = (reg.villager ?? reg.Villager)?.id;
        p = bot.openVillager({ entityType: villagerType });
        // The trade list already arrived with the window: replay it.
        const t = this.lastTradeList;
        if (t && t.packet?.windowId === w.id) bot._client.emit(t.name, t.packet);
        else
          throw new ToolError(
            "NO_WINDOW",
            "The merchant window's trade list was not received; close it and open it again.",
          );
      }
    } finally {
      bot.openBlock = origBlock;
      bot.openEntity = origEntity;
    }
    const wrapped = await Promise.race([
      p,
      new Promise((_, reject) =>
        setTimeout(
          () => reject(new ToolError("TIMEOUT", `Could not take over the open ${KIND_LABEL[kind]}.`)),
          5_000,
        ),
      ),
    ]);
    this.track(kind, wrapped, "server");
    return wrapped;
  }

  private async requireKind(kind: Exclude<WindowKind, "container">): Promise<any> {
    const w = this.live();
    if (!w) throw errors.noWindow();
    if (
      this.kind !== kind &&
      this.kind === "container" &&
      this.bot &&
      KIND_TYPES[kind].test(String(w.type ?? ""))
    ) {
      return this.adopt(kind);
    }
    if (this.kind !== kind) {
      const info = this.info();
      const what = info?.title
        ? `"${info.title}" (${info.type ?? "unknown type"})`
        : (info?.type ?? "window");
      throw new ToolError(
        "NO_WINDOW",
        `The open window is ${what}, not a ${KIND_LABEL[kind]}. Close it and open the right one first.`,
      );
    }
    return w;
  }

  /** The open furnace (adopting a server-opened one), or throw. */
  requireFurnace(): Promise<any> {
    return this.requireKind("furnace");
  }

  requireVillager(): Promise<any> {
    return this.requireKind("villager");
  }

  requireEnchant(): Promise<any> {
    return this.requireKind("enchant");
  }

  requireAnvil(): Promise<any> {
    return this.requireKind("anvil");
  }

  /**
   * Throw if any window is open. Inventory actions (equip, toss, craft, move
   * slots) click player-inventory slot numbers, and mineflayer sends those
   * clicks to the open window instead, pressing menu buttons or moving the
   * wrong items.
   */
  assertNoWindow(action: string): void {
    const info = this.info();
    if (!info) return;
    const what = info.title ? `"${info.title}" (${info.type ?? "window"})` : (info.type ?? "a window");
    throw new ToolError(
      "WINDOW_OPEN",
      `${action} clicks inventory slots, but ${what} is open, so the clicks would land in that window. Close it first.`,
      ["close_window"],
    );
  }

  /** The live open window of any kind, or null. */
  anyOrNull(): unknown {
    return this.live();
  }
}
