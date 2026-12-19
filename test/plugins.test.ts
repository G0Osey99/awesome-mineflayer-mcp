import { EventEmitter } from "node:events";
import type { Bot, BotOptions } from "mineflayer";
import { describe, expect, it } from "vitest";
import { withEventRename } from "../src/bot/plugins.js";

describe("withEventRename", () => {
  it("attaches the plugin's deprecated-event listener to the new event name", () => {
    const bot = new EventEmitter() as unknown as Bot;
    let ticks = 0;
    const plugin = (b: Bot) => {
      (b as unknown as EventEmitter).on("physicTick", () => ticks++);
      (b as unknown as EventEmitter).on("entityGone", () => {});
    };
    withEventRename(plugin, "physicTick", "physicsTick")(bot, {} as BotOptions);

    const ee = bot as unknown as EventEmitter;
    expect(ee.listenerCount("physicTick")).toBe(0);
    expect(ee.listenerCount("physicsTick")).toBe(1);
    expect(ee.listenerCount("entityGone")).toBe(1);
    ee.emit("physicsTick");
    expect(ticks).toBe(1);
    // bot.on is restored to the prototype method afterwards
    expect(Object.prototype.hasOwnProperty.call(bot, "on")).toBe(false);
  });
});
