/** Output formatting + truncation helpers shared by every tool. */

import { CHARACTER_LIMIT } from "../config.js";

/** Clamp text to the character limit with a clear, actionable marker. */
export function truncate(text: string, limit = CHARACTER_LIMIT): string {
  if (text.length <= limit) return text;
  const omitted = text.length - limit;
  return (
    text.slice(0, limit) +
    `\n…[truncated ${omitted} of ${text.length} characters — narrow your query, lower a count/limit, or use format:"concise"]`
  );
}

/** Round to a fixed number of decimal places (entity positions are fractional). */
export function round(n: number, dp = 2): number {
  if (!Number.isFinite(n)) return n;
  const f = 10 ** dp;
  return Math.round(n * f) / f;
}

/** Stringify arbitrary tool output for the text content block. */
export function toStringText(data: unknown): string {
  if (data === undefined) return "ok";
  if (typeof data === "string") return data;
  return JSON.stringify(data, jsonReplacer, 2);
}

/** Drop function/bigint noise that occasionally leaks from game objects. (Cycles are NOT handled here — JSON.stringify still throws on them; safeClone catches that.) */
function jsonReplacer(_key: string, value: unknown): unknown {
  if (typeof value === "function") return undefined;
  if (typeof value === "bigint") return value.toString();
  return value;
}

/**
 * JSON-safe deep clone (drops functions, stringifies bigint). Returns undefined
 * if the value can't be serialized (e.g. a circular reference) — callers use
 * this to populate `structuredContent` without ever risking a serialization
 * throw turning a successful tool call into an error.
 */
export function safeClone(data: unknown): unknown {
  try {
    return JSON.parse(JSON.stringify(data, jsonReplacer));
  } catch {
    return undefined;
  }
}

/** Unwrap a prismarine-nbt tagged value ({type, value}) into plain JS. */
function simplifyNbt(v: any): unknown {
  if (v == null || typeof v !== "object" || !("type" in v) || !("value" in v)) return v;
  const { type, value } = v as { type: string; value: any };
  if (type === "compound") {
    const out: Record<string, unknown> = {};
    for (const [k, child] of Object.entries(value ?? {})) out[k] = simplifyNbt(child);
    return out;
  }
  if (type === "list")
    return Array.isArray(value?.value)
      ? value.value.map((x: any) => simplifyNbt({ type: value.type, value: x }))
      : [];
  return value;
}

/**
 * Plain text from a chat component in any shape the protocol hands us: a plain
 * or JSON string, a component object, an NBT-tagged component, or a
 * prismarine-chat ChatMessage. Used for window titles and similar labels.
 */
export function chatText(v: unknown, depth = 0): string | null {
  if (v == null || depth > 20) return null;
  if (typeof v === "string") {
    const s = v.trim();
    if (s.startsWith("{") || s.startsWith("[") || s.startsWith('"')) {
      try {
        return chatText(JSON.parse(s), depth + 1);
      } catch {
        /* not JSON: use as-is */
      }
    }
    return v;
  }
  if (typeof v === "number" || typeof v === "boolean") return String(v);
  if (Array.isArray(v)) return v.map((x) => chatText(x, depth + 1) ?? "").join("");
  if (typeof v !== "object") return null;
  const o = v as Record<string, any>;
  if ("type" in o && "value" in o) return chatText(simplifyNbt(o), depth + 1);
  // prismarine-chat ChatMessage: has its own plain-text toString.
  if (typeof o.toString === "function" && o.toString !== Object.prototype.toString && "json" in o) {
    try {
      return String(o.toString());
    } catch {
      /* fall through to manual flattening */
    }
  }
  let out = "";
  if (typeof o.text === "string" || typeof o.text === "number") out += String(o.text);
  else if (typeof o[""] === "string") out += o[""];
  if (typeof o.translate === "string") {
    const withArgs = Array.isArray(o.with) ? o.with.map((x: unknown) => chatText(x, depth + 1) ?? "") : [];
    out += withArgs.length ? `${o.translate}(${withArgs.join(", ")})` : o.translate;
  }
  if (Array.isArray(o.extra)) out += o.extra.map((x: unknown) => chatText(x, depth + 1) ?? "").join("");
  return out;
}
