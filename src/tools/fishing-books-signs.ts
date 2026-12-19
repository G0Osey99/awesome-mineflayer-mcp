/** Fishing, book writing, and sign editing tools. */

import { z } from "zod";
import { Vec3 } from "vec3";
import type { Registrar } from "./registry.js";
import { coordsShape } from "../schemas/common.js";
import { ToolError } from "../util/errors.js";
import { withTimeout } from "../util/async.js";

/** Current text of one sign face, lines trimmed and joined with \n. */
function readSign(block: unknown, back: boolean): string | null {
  const b = block as { getSignText?: () => unknown; signText?: unknown } | null;
  if (!b) return null;
  let t: unknown;
  try {
    t = typeof b.getSignText === "function" ? b.getSignText() : b.signText;
  } catch {
    return null;
  }
  if (Array.isArray(t)) t = t[back ? 1 : 0];
  if (typeof t !== "string") return null;
  return t
    .split("\n")
    .map((l) => l.trim())
    .join("\n")
    .trim();
}

export function registerFishingBooksSigns(reg: Registrar): void {
  reg({
    name: "fish",
    group: "fishing",
    description:
      "Cast a fishing line and wait for a bite (requires a fishing rod held in hand). Resolves when a catch is reeled in. Long-running and cancellable (via cancel_task or cancel_fish); gives up after timeoutMs.",
    inputSchema: {
      timeoutMs: z
        .number()
        .int()
        .min(5_000)
        .optional()
        .describe("Give up (and reel in) if nothing bites within this many ms (default 120000)"),
    },
    annotations: { title: "Fish" },
    handler: async (args, ctx) => {
      const bot = ctx.manager.requireBot();
      if (bot.heldItem?.name !== "fishing_rod") {
        throw new ToolError(
          "MISSING_ITEM",
          `No fishing rod is held (holding ${bot.heldItem?.name ?? "nothing"}). Equip a fishing_rod to hand first.`,
          ["equip_item fishing_rod to hand"],
        );
      }
      const timeoutMs = args.timeoutMs ?? 120_000;
      const h = ctx.locks.begin("fish", () => {
        try {
          bot.activateItem();
        } catch {
          /* best-effort interrupt */
        }
      });
      try {
        // bot.fish() has no abort and no timeout of its own: race it.
        let timer: ReturnType<typeof setTimeout> | undefined;
        const stop = new Promise<never>((_, reject) => {
          const onAbort = (): void => reject(new ToolError("CANCELLED", "fish was cancelled"));
          if (h.signal.aborted) onAbort();
          h.signal.addEventListener("abort", onAbort, { once: true });
          timer = setTimeout(() => {
            try {
              bot.activateItem(); // reel in
            } catch {
              /* ignore */
            }
            reject(new ToolError("TIMEOUT", `Nothing bit within ${timeoutMs}ms.`));
          }, timeoutMs);
        });
        try {
          await Promise.race([bot.fish(), stop]);
        } finally {
          clearTimeout(timer);
        }
        return { ok: true };
      } catch (e) {
        if (e instanceof ToolError) throw e;
        if (h.signal.aborted) throw new ToolError("CANCELLED", "fish was cancelled");
        const msg = String((e as Error)?.message ?? e);
        if (/rod|held|hold|hand|item/i.test(msg)) {
          throw new ToolError("MISSING_ITEM", "No fishing rod is held. Equip a fishing_rod to hand first.", [
            "equip_item fishing_rod to hand",
          ]);
        }
        throw e instanceof ToolError ? e : new ToolError("INTERNAL", msg);
      } finally {
        h.release();
      }
    },
  });

  reg({
    name: "cancel_fish",
    group: "fishing",
    description:
      "Best-effort interrupt of an in-progress `fish` action. Mineflayer has no native fish abort, so this toggles item use and cancels the current task; the pending fish promise may still settle on its own.",
    inputSchema: {},
    annotations: { title: "Cancel fishing" },
    handler: (_args, ctx) => {
      const bot = ctx.manager.requireBot();
      try {
        bot.activateItem();
        bot.deactivateItem();
      } catch {
        /* best-effort */
      }
      ctx.locks.cancelAll("manual");
      return { ok: true, note: "best-effort interrupt" };
    },
  });

  reg({
    name: "write_book",
    group: "fishing",
    description:
      "Write text into a book-and-quill held/located at the given inventory slot. Each array element is one page.",
    inputSchema: {
      slot: z.number().int().describe("Inventory slot index of the writable book"),
      pages: z.array(z.string()).describe("Page contents; one string per page"),
    },
    annotations: { title: "Write book" },
    handler: async (args, ctx) => {
      const bot = ctx.manager.requireBot();
      ctx.windows.assertNoWindow("write_book");
      const item = bot.inventory.slots[args.slot];
      if (!item || item.name !== "writable_book") {
        throw new ToolError("MISSING_ITEM", `Slot ${args.slot} holds ${item?.name ?? "nothing"}, not a writable_book.`);
      }
      // mineflayer waits for the server to update the slot, with no timeout.
      await withTimeout(bot.writeBook(args.slot, args.pages), 10_000, "write_book");
      return { ok: true, pages: args.pages.length };
    },
  });

  reg({
    name: "update_sign",
    group: "fishing",
    description:
      "Edit the text on a sign block at (x,y,z): up to 4 lines (separated by \\n), 45 characters each. Use `back` to write the back face. Waits briefly and reports whether the server accepted the text (`verified`). On 1.20+ servers a sign can usually only be edited while its editor is open, i.e. right after placing it.",
    inputSchema: {
      ...coordsShape,
      text: z.string().describe("The text to write on the sign"),
      back: z.boolean().optional().describe("Write the back face instead of the front (default false)"),
    },
    annotations: { title: "Update sign" },
    handler: async (args, ctx) => {
      const bot = ctx.manager.requireBot();
      const pos = new Vec3(args.x, args.y, args.z);
      const block = bot.blockAt(pos);
      if (!block) throw new ToolError("NOT_FOUND", `No block at (${args.x}, ${args.y}, ${args.z}).`);
      if (!/sign/.test(block.name)) throw new ToolError("INVALID_ARGS", `The block at that position is ${block.name}, not a sign.`);
      const lines = args.text.split("\n");
      if (lines.length > 4) throw new ToolError("INVALID_ARGS", `Signs hold 4 lines; got ${lines.length}.`);
      const long = lines.findIndex((l) => l.length > 45);
      if (long >= 0) throw new ToolError("INVALID_ARGS", `Line ${long + 1} is ${lines[long]!.length} characters; the limit is 45.`);
      bot.updateSign(block, args.text, args.back);
      // Wait for the server to echo the new text back.
      const want = lines.map((l) => l.trim()).join("\n").trim();
      let verified = false;
      for (let i = 0; i < 10 && !verified; i++) {
        await new Promise((r) => setTimeout(r, 150));
        verified = readSign(bot.blockAt(pos), args.back ?? false) === want;
      }
      return verified
        ? { ok: true, verified }
        : {
            ok: false,
            verified,
            note: "The server did not confirm the new text. On 1.20+ servers signs can usually only be edited while the sign editor is open (right after placing the sign), or a plugin may block edits.",
          };
    },
  });
}
