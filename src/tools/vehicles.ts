/** Vehicle tools: mount, dismount, and steer rideable entities (boats, minecarts, horses). */

import { z } from "zod";
import type { Registrar } from "./registry.js";
import { entityId } from "../schemas/common.js";
import { ToolError } from "../util/errors.js";

/** Resolve when `event` fires (true) or after `ms` (false). */
function waitEvent(bot: any, event: string, ms: number): Promise<boolean> {
  return new Promise((resolve) => {
    const done = (v: boolean): void => {
      clearTimeout(timer);
      bot.removeListener(event, onEvent);
      resolve(v);
    };
    const onEvent = (): void => done(true);
    const timer = setTimeout(() => done(false), ms);
    bot.once(event, onEvent);
  });
}

export function registerVehicles(reg: Registrar): void {
  reg({
    name: "mount_entity",
    group: "vehicles",
    description:
      "Mount a rideable entity (boat, minecart, horse, etc.) identified by its network id. Waits up to 3s for the server to confirm.",
    inputSchema: { entityId },
    annotations: { title: "Mount entity" },
    handler: async (args, ctx) => {
      const bot = ctx.manager.requireBot();
      const e = bot.entities[args.entityId];
      if (!e) throw new ToolError("NOT_FOUND", `No entity with id ${args.entityId} is currently tracked.`);
      const confirmed = waitEvent(bot, "mount", 3_000);
      bot.mount(e);
      await confirmed;
      const vehicle = (bot as any).vehicle;
      if (vehicle?.id !== args.entityId) {
        throw new ToolError(
          "UNSUPPORTED",
          `The server did not mount the bot on entity ${args.entityId}${vehicle ? ` (riding ${vehicle.id} instead)` : ""}. It may be out of reach, occupied, or not rideable.`,
        );
      }
      return { ok: true, entityId: args.entityId };
    },
  });

  reg({
    name: "dismount",
    group: "vehicles",
    description: "Dismount from the vehicle the bot is currently riding. Waits up to 3s for the server to confirm.",
    inputSchema: {},
    annotations: { title: "Dismount" },
    handler: async (_args, ctx) => {
      const bot = ctx.manager.requireBot();
      if (!(bot as any).vehicle) throw new ToolError("NOT_FOUND", "The bot is not riding anything.");
      const confirmed = waitEvent(bot, "dismount", 3_000);
      bot.dismount();
      await confirmed;
      if ((bot as any).vehicle) {
        throw new ToolError("UNSUPPORTED", "The server kept the bot in its vehicle (some servers block dismounting).");
      }
      return { ok: true };
    },
  });

  reg({
    name: "steer_vehicle",
    group: "vehicles",
    description:
      "Steer the currently-mounted vehicle. `left` and `forward` range from -1 to 1 (e.g. forward=1 to go ahead, left=-1 to turn right).",
    inputSchema: {
      left: z.number().min(-1).max(1).describe("Sideways steering input, -1 (right) to 1 (left)"),
      forward: z.number().min(-1).max(1).describe("Forward/backward steering input, -1 (back) to 1 (forward)"),
    },
    annotations: { title: "Steer vehicle" },
    handler: (args, ctx) => {
      const bot = ctx.manager.requireBot();
      if (!(bot as any).vehicle) throw new ToolError("NOT_FOUND", "The bot is not riding anything. Use mount_entity first.");
      bot.moveVehicle(args.left, args.forward);
      return { ok: true, left: args.left, forward: args.forward };
    },
  });
}
