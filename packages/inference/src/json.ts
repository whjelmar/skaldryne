/** JSON types, and readers that check a backend's response shape before anything trusts it. */

export type JsonValue = null | boolean | number | string | readonly JsonValue[] | JsonObject;
export interface JsonObject {
  readonly [key: string]: JsonValue;
}

/** A response did not have the expected shape. `path` names where, never what was there. */
export class ShapeError extends Error {
  override readonly name = "ShapeError";
  readonly path: string;
  constructor(path: string, expected: string) {
    super(`expected ${expected} at ${path}`);
    this.path = path;
  }
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function record(value: unknown, path: string): Record<string, unknown> {
  if (!isRecord(value)) throw new ShapeError(path, "an object");
  return value;
}

export function array(value: unknown, path: string): readonly unknown[] {
  if (!Array.isArray(value)) throw new ShapeError(path, "an array");
  return value;
}

export function string(value: unknown, path: string): string {
  if (typeof value !== "string") throw new ShapeError(path, "a string");
  return value;
}

export function number(value: unknown, path: string): number {
  if (typeof value !== "number" || !Number.isFinite(value)) throw new ShapeError(path, "a number");
  return value;
}

export function boolean(value: unknown, path: string): boolean {
  if (typeof value !== "boolean") throw new ShapeError(path, "a boolean");
  return value;
}

export function optional<T>(value: unknown, read: (value: unknown, path: string) => T, path: string): T | undefined {
  return value === undefined || value === null ? undefined : read(value, path);
}

export function vector(value: unknown, path: string): Float32Array {
  const items = array(value, path);
  const out = new Float32Array(items.length);
  items.forEach((item, i) => {
    out[i] = number(item, `${path}[${i}]`);
  });
  return out;
}
