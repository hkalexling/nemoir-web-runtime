/**
 * NemoIR Web Runtime — JSON argument values for `browser.js.run`.
 *
 * The `input` argument of a `browser.js.run` stage is a JSON value. The IR
 * encodes it with four expression kinds:
 *
 * - `literal` with type `json` for a static JSON value of any shape,
 *   including a bare string or `null`. The value is used as-is; a string is
 *   never parsed as JSON.
 * - `ref` for a workflow input or a prior stage output.
 * - `json_object` (`fields`: key -> expression) and `json_array`
 *   (`items`: expressions) for a container that embeds at least one ref.
 *   Containers nest to any depth.
 *
 * Ordinary JSON data is never interpreted as an expression: only these
 * explicit expression kinds are evaluated. The containers are rejected
 * anywhere else (other capabilities, other arguments, guards and policies).
 */

import { isJsonSafeValue } from "./runtime.js";

/** The single capability/argument pair that accepts dynamic JSON containers. */
export const JSON_ARG_CAPABILITY = "browser.js.run";
export const JSON_ARG_NAME = "input";

export function isDynamicJsonArg(capability: string, argName: string): boolean {
  return capability === JSON_ARG_CAPABILITY && argName === JSON_ARG_NAME;
}

/** Expression kinds that build JSON containers. */
export function isJsonContainerKind(kind: string): kind is "json_object" | "json_array" {
  return kind === "json_object" || kind === "json_array";
}

/**
 * Check a literal used as (part of) a JSON argument value.
 *
 * Returns an error message or `null`. The canonical encoding is type `json`
 * with any JSON value. Scalar literal tags (`string`, `number`, `bool`) are
 * accepted when the value has that type, so a string literal emitted by an
 * earlier compiler still reaches the worker as the same string.
 */
export function jsonLiteralIssue(type: string, value: unknown): string | null {
  switch (type) {
    case "json":
      return isJsonSafeValue(value)
        ? null
        : "literal of type 'json' must carry a JSON value (plain objects, arrays, strings, finite numbers, booleans, null)";
    case "string":
      return typeof value === "string" && isJsonSafeValue(value)
        ? null
        : "literal of type 'string' must carry a string value";
    case "number":
      return typeof value === "number" && Number.isFinite(value)
        ? null
        : "literal of type 'number' must carry a finite number";
    case "bool":
      return typeof value === "boolean" ? null : "literal of type 'bool' must carry a boolean";
    default:
      return `literal of type '${type}' is not a JSON value`;
  }
}

/**
 * Deep-copy a JSON-safe value.
 *
 * Object keys are defined with `Object.fromEntries`, so an ordinary data key
 * such as `__proto__` stays an own property instead of changing the copy's
 * prototype. Callers check `isJsonSafeValue` first.
 */
export function cloneJsonValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(cloneJsonValue);
  if (value !== null && typeof value === "object") {
    const record = value as Record<string, unknown>;
    return Object.fromEntries(Object.keys(record).map((k) => [k, cloneJsonValue(record[k])]));
  }
  return value;
}

/** Render a location inside a JSON argument for error messages. */
export function jsonArgPath(base: string, segments: readonly (string | number)[]): string {
  let out = base;
  for (const seg of segments) {
    out += typeof seg === "number" ? `[${seg}]` : `[${JSON.stringify(seg)}]`;
  }
  return out;
}
