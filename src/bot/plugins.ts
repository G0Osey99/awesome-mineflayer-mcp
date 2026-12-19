/** Loads and exposes the six mineflayer ecosystem plugins. */

import type { Bot, Plugin } from "mineflayer";
// These plugin packages are CommonJS: under Node ESM their named exports are
// not statically detectable, so we default-import the module object and
// destructure. esModuleInterop keeps this fully typed.
import pathfinderPkg from "mineflayer-pathfinder";
import pvpPkg from "mineflayer-pvp";
import collectblockPkg from "mineflayer-collectblock";
import toolPkg from "mineflayer-tool";
// mineflayer-auto-eat is ESM (named export `loader`, no default) — import it directly.
import { loader as autoEat } from "mineflayer-auto-eat";
import armorManager from "mineflayer-armor-manager";

const { pathfinder } = pathfinderPkg;
const { plugin: rawPvp } = pvpPkg;
const { plugin: collectBlock } = collectblockPkg;
const { plugin: toolPlugin } = toolPkg;

/**
 * Wrap a plugin so listeners it registers during setup go through `map`,
 * which may rename the event or wrap the listener. `bot.on` is only
 * redirected while the plugin's own setup runs.
 */
export function withListenerMap(
  plugin: Plugin,
  map: (event: string | symbol, listener: (...args: any[]) => void) => [string | symbol, (...args: any[]) => void],
): Plugin {
  return (bot, options) => {
    const hadOwn = Object.prototype.hasOwnProperty.call(bot, "on");
    const originalOn = bot.on as (event: string | symbol, listener: (...args: any[]) => void) => Bot;
    bot.on = function (this: Bot, event: string | symbol, listener: (...args: any[]) => void) {
      return originalOn.call(this, ...map(event, listener));
    } as Bot["on"];
    try {
      plugin(bot, options);
    } finally {
      if (hadOwn) bot.on = originalOn as Bot["on"];
      else delete (bot as Partial<Bot>).on;
    }
  };
}

/** Wrap a plugin so any listener it registers for `from` is attached to `to` instead. */
export function withEventRename(plugin: Plugin, from: string, to: string): Plugin {
  return withListenerMap(plugin, (event, listener) => [event === from ? to : event, listener]);
}

// mineflayer-pvp@1.3.2 (latest, unmaintained) listens on the deprecated
// `physicTick` event, which makes mineflayer print a deprecation warning.
// Both events fire on the same tick, so point it at `physicsTick`.
const pvp = withEventRename(rawPvp as Plugin, "physicTick", "physicsTick");

// armor-manager auto-equips picked-up armor by clicking inventory slots; with a
// window open those clicks would land in that window instead. Skip then.
const armorManagerSafe = withListenerMap(armorManager as unknown as Plugin, (event, listener) => {
  if (event !== "playerCollect") return [event, listener];
  return [
    event,
    function (this: Bot, ...args: any[]) {
      if ((this as { currentWindow?: unknown })?.currentWindow) return;
      listener.apply(this, args);
    },
  ];
});

/** Plugin presence flags reported by `get_loaded_plugins`. */
export const PLUGIN_NAMES = [
  "pathfinder",
  "pvp",
  "collectBlock",
  "tool",
  "autoEat",
  "armorManager",
] as const;

export type PluginName = (typeof PLUGIN_NAMES)[number];

export function loadPlugins(bot: Bot): void {
  bot.loadPlugin(pathfinder);
  bot.loadPlugin(pvp);
  bot.loadPlugin(collectBlock);
  bot.loadPlugin(toolPlugin);
  bot.loadPlugin(autoEat);
  bot.loadPlugin(armorManagerSafe);
}

/** Report which plugin namespaces are actually attached to the bot. */
export function loadedPlugins(bot: Bot): Record<PluginName, boolean> {
  const b = bot as unknown as Record<string, unknown>;
  return {
    pathfinder: b.pathfinder != null,
    pvp: b.pvp != null,
    collectBlock: b.collectBlock != null,
    tool: b.tool != null,
    autoEat: b.autoEat != null,
    armorManager: b.armorManager != null,
  };
}
