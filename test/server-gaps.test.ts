import { EventEmitter } from "node:events";
import type { Bot, BotOptions, Plugin } from "mineflayer";
import { describe, expect, it, vi } from "vitest";
import { WindowManager } from "../src/bot/windows.js";
import { withListenerMap } from "../src/bot/plugins.js";
import { raceConnectionEnd } from "../src/tools/registry.js";
import { ActionLocks } from "../src/bot/action-locks.js";

function fakeBot(): any {
  const bot: any = new EventEmitter();
  bot.currentWindow = null;
  bot._client = new EventEmitter();
  return bot;
}

function win(id: number, type: string): any {
  const w: any = new EventEmitter();
  Object.assign(w, {
    id,
    type,
    title: "T",
    slots: new Array(40).fill(null),
    inventoryStart: 3,
    inventoryEnd: 39,
  });
  w.close = vi.fn(() => {
    bot0.currentWindow = null;
  });
  return w;
}
let bot0: any;

describe("raceConnectionEnd", () => {
  it("rejects with NOT_CONNECTED when the bot disconnects mid-call", async () => {
    const bot = fakeBot();
    const never = new Promise(() => {});
    const p = raceConnectionEnd(never, bot as Bot, "fish");
    bot.emit("end", "socketClosed");
    await expect(p).rejects.toMatchObject({ code: "NOT_CONNECTED" });
    expect(bot.listenerCount("end")).toBe(0);
  });

  it("passes results through and removes its listener", async () => {
    const bot = fakeBot();
    await expect(raceConnectionEnd(Promise.resolve(5), bot as Bot, "x")).resolves.toBe(5);
    expect(bot.listenerCount("end")).toBe(0);
  });
});

describe("ActionLocks", () => {
  it("aborts the running action with the given reason", () => {
    const locks = new ActionLocks();
    const onCancel = vi.fn();
    const h = locks.begin("fish", onCancel);
    locks.cancelAll("disconnected");
    expect(onCancel).toHaveBeenCalledWith("disconnected");
    expect(h.signal.aborted).toBe(true);
  });
});

describe("withListenerMap", () => {
  it("lets a wrapper skip a plugin's listener while a window is open", () => {
    const bot = fakeBot();
    const seen: string[] = [];
    const plugin: Plugin = (b) => {
      (b as unknown as EventEmitter).on("playerCollect", () => seen.push("equip"));
    };
    const safe = withListenerMap(plugin, (event, listener) =>
      event === "playerCollect"
        ? [
            event,
            function (this: any, ...args: any[]) {
              if (this.currentWindow) return;
              listener.apply(this, args);
            },
          ]
        : [event, listener],
    );
    safe(bot as Bot, {} as BotOptions);
    bot.currentWindow = { id: 1 };
    bot.emit("playerCollect");
    bot.currentWindow = null;
    bot.emit("playerCollect");
    expect(seen).toEqual(["equip"]);
  });
});

describe("WindowManager extras", () => {
  it("refuses inventory clicks while any window is open", () => {
    const bot = fakeBot();
    bot0 = bot;
    const wm = new WindowManager();
    wm.attach(bot as Bot);
    expect(() => wm.assertNoWindow("equip_item")).not.toThrow();
    const menu = win(4, "minecraft:generic_9x3");
    bot.currentWindow = menu;
    bot.emit("windowOpen", menu);
    expect(() => wm.assertNoWindow("equip_item")).toThrow(/equip_item clicks inventory slots/);
  });

  it("pauses auto-eat while a window is open and restores it after", () => {
    const bot = fakeBot();
    bot0 = bot;
    bot.autoEat = {
      enabled: true,
      disableAuto: vi.fn(function (this: any) {
        this.enabled = false;
      }),
      enableAuto: vi.fn(function (this: any) {
        this.enabled = true;
      }),
    };
    const wm = new WindowManager();
    wm.attach(bot as Bot);
    const w = win(5, "minecraft:generic_9x1");
    bot.currentWindow = w;
    bot.emit("windowOpen", w);
    expect(bot.autoEat.enabled).toBe(false);
    bot.currentWindow = null;
    bot.emit("windowClose", w);
    expect(bot.autoEat.enabled).toBe(true);
  });

  it("adopts a server-opened furnace using mineflayer's own wrapper", async () => {
    const bot = fakeBot();
    bot0 = bot;
    const realOpenBlock = vi.fn();
    bot.openBlock = realOpenBlock;
    bot.openFurnace = async (blk: unknown) => {
      const w = await bot.openBlock(blk);
      w.inputItem = () => null;
      return w;
    };
    const wm = new WindowManager();
    wm.attach(bot as Bot);
    const f = win(6, "minecraft:furnace");
    bot.currentWindow = f;
    bot.emit("windowOpen", f);
    const got = await wm.requireFurnace();
    expect(got).toBe(f);
    expect(typeof got.inputItem).toBe("function");
    expect(realOpenBlock).not.toHaveBeenCalled(); // no block was activated
    expect(bot.openBlock).toBe(realOpenBlock); // restored
    expect(wm.info()).toMatchObject({ kind: "furnace", source: "server" });
  });

  it("adopts a server-opened merchant window by replaying its trade list", async () => {
    const bot = fakeBot();
    bot0 = bot;
    bot.registry = { entitiesByName: { villager: { id: 99 } } };
    bot.openEntity = vi.fn();
    bot.openVillager = async (entity: { entityType: number }) => {
      expect(entity.entityType).toBe(99);
      const p = bot.openEntity(entity);
      let ready = false;
      bot._client.on("trade_list", async (packet: any) => {
        const v = await p;
        v.trades = packet.trades;
        ready = true;
        v.emit("ready");
      });
      const v = await p;
      if (!ready) await new Promise((r) => v.once("ready", r));
      return v;
    };
    const wm = new WindowManager();
    wm.attach(bot as Bot);
    const m = win(8, "minecraft:merchant");
    bot.currentWindow = m;
    bot.emit("windowOpen", m);
    bot._client.emit("trade_list", { windowId: 8, trades: [{ a: 1 }] });
    const v = await wm.requireVillager();
    expect(v.trades).toEqual([{ a: 1 }]);
    expect(bot.openEntity).not.toHaveBeenCalled();
  });

  it("openWith closes a window left open by a failed open", async () => {
    const bot = fakeBot();
    bot0 = bot;
    const wm = new WindowManager();
    wm.attach(bot as Bot);
    const stray = win(9, "minecraft:generic_9x3");
    await expect(
      wm.openWith(async () => {
        bot.currentWindow = stray;
        throw new Error("This is not a furnace-like window");
      }),
    ).rejects.toThrow(/furnace-like/);
    expect(stray.close).toHaveBeenCalled();
  });
});
