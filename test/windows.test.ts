import { EventEmitter } from "node:events";
import type { Bot } from "mineflayer";
import { describe, expect, it } from "vitest";
import { WindowManager } from "../src/bot/windows.js";
import { chatText } from "../src/util/format.js";

function fakeBot(): EventEmitter & { currentWindow: any } {
  const bot = new EventEmitter() as EventEmitter & { currentWindow: any };
  bot.currentWindow = null;
  return bot;
}

function fakeWindow(id: number, type: string, title: unknown): any {
  return { id, type, title, slots: new Array(63).fill(null), inventoryStart: 27 };
}

/** Mimic mineflayer: set currentWindow, then emit windowOpen. */
function serverOpens(bot: ReturnType<typeof fakeBot>, win: any): void {
  bot.currentWindow = win;
  bot.emit("windowOpen", win);
}

describe("WindowManager", () => {
  it("tracks a window the server opened on its own", () => {
    const bot = fakeBot();
    const wm = new WindowManager();
    wm.attach(bot as unknown as Bot);
    const menu = fakeWindow(3, "minecraft:generic_9x3", '{"text":"Server ","extra":[{"text":"Menu"}]}');
    serverOpens(bot, menu);

    expect(wm.requireContainer()).toBe(menu);
    expect(wm.info()).toMatchObject({ id: 3, title: "Server Menu", kind: "container", source: "server" });
  });

  it("follows bot.currentWindow even if windowOpen was missed", () => {
    const bot = fakeBot();
    const wm = new WindowManager();
    wm.attach(bot as unknown as Bot);
    const menu = fakeWindow(4, "minecraft:generic_9x6", "Shop");
    bot.currentWindow = menu; // no event
    expect(wm.requireContainer()).toBe(menu);
    expect(wm.info()?.source).toBe("server");
  });

  it("drops a tool-opened furnace when the server replaces the window", async () => {
    const bot = fakeBot();
    const wm = new WindowManager();
    wm.attach(bot as unknown as Bot);
    const furnace = fakeWindow(1, "minecraft:furnace", "Furnace");
    serverOpens(bot, furnace);
    wm.set("furnace", furnace);
    await expect(wm.requireFurnace()).resolves.toBe(furnace);
    expect(wm.info()?.source).toBe("tool");

    const menu = fakeWindow(2, "minecraft:generic_9x3", "Menu");
    serverOpens(bot, menu); // no windowClose in between, as mineflayer does
    await expect(wm.requireFurnace()).rejects.toThrow(/not a furnace/);
    expect(wm.requireContainer()).toBe(menu);
  });

  it("clears on close and when currentWindow goes away", () => {
    const bot = fakeBot();
    const wm = new WindowManager();
    wm.attach(bot as unknown as Bot);
    serverOpens(bot, fakeWindow(5, "minecraft:generic_9x1", "X"));
    bot.currentWindow = null;
    bot.emit("windowClose");
    expect(wm.anyOrNull()).toBeNull();
    expect(() => wm.requireContainer()).toThrow(/No container\/window is open/);

    serverOpens(bot, fakeWindow(6, "minecraft:generic_9x1", "Y"));
    bot.currentWindow = null; // close without event
    expect(wm.info()).toBeNull();
  });
});

describe("WindowManager close/sync", () => {
  it("closeIfCurrent skips a window the server already replaced", () => {
    const bot = fakeBot();
    const wm = new WindowManager();
    wm.attach(bot as unknown as Bot);
    const furnace = {
      ...fakeWindow(1, "minecraft:furnace", "Furnace"),
      closed: 0,
      close() {
        this.closed++;
      },
    };
    serverOpens(bot, furnace);
    const menu = fakeWindow(2, "minecraft:generic_9x3", "Menu");
    serverOpens(bot, menu);
    wm.closeIfCurrent(furnace);
    expect(furnace.closed).toBe(0);
    expect(wm.requireContainer()).toBe(menu);
  });

  it("copies the inventory section back when the server closes a window", () => {
    const bot = fakeBot() as any;
    const updates: Array<[number, any]> = [];
    bot.inventory = {
      inventoryStart: 9,
      slots: new Array(46).fill(null),
      updateSlot(slot: number, item: any) {
        this.slots[slot] = item;
        updates.push([slot, item]);
      },
    };
    const wm = new WindowManager();
    wm.attach(bot as Bot);
    const chest = { ...fakeWindow(7, "minecraft:generic_9x3", "Chest"), inventoryEnd: 63 };
    const stone = { type: 1, count: 5, metadata: 0, slot: 27 };
    chest.slots[27] = stone; // first slot of the player section -> inventory slot 9
    serverOpens(bot, chest);
    bot.currentWindow = null;
    bot.emit("windowClose", chest);
    expect(updates).toEqual([[9, stone]]);
    expect(stone.slot).toBe(9);
  });
});

describe("chatText", () => {
  it("flattens strings, JSON, components, and NBT-tagged components", () => {
    expect(chatText(null)).toBeNull();
    expect(chatText("Plain")).toBe("Plain");
    expect(chatText('"Quoted"')).toBe("Quoted");
    expect(chatText({ text: "A", extra: [{ text: "B" }, "C"] })).toBe("ABC");
    expect(chatText({ type: "compound", value: { text: { type: "string", value: "Nbt Title" } } })).toBe(
      "Nbt Title",
    );
    expect(chatText({ translate: "container.chest" })).toBe("container.chest");
  });
});
