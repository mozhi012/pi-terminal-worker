/**
 * 针对本包工具 schema 子集的参数校验器（object/required/properties/string/number/boolean/array.items/anyOf+const）。
 *
 * pi 在调用 execute 之前会按 schema 校验参数；MCP 客户端不保证这一点，所以 MCP 入口在分发前自行校验。
 * 未声明的字段与 pi 一致不报错，但会被剥离，不传给协调器。
 */

import type { JsonSchema } from "./json-schema.js";

export type ValidationResult =
  | { ok: true; value: Record<string, unknown> }
  | { ok: false; error: string };

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function typeName(value: unknown): string {
  if (value === null) return "null";
  if (Array.isArray(value)) return "array";
  return typeof value;
}

function check(schema: JsonSchema, value: unknown, path: string): { ok: true; value: unknown } | { ok: false; error: string } {
  if (Array.isArray(schema.anyOf)) {
    for (const option of schema.anyOf as JsonSchema[]) {
      const res = check(option, value, path);
      if (res.ok) return res;
    }
    const allowed = (schema.anyOf as JsonSchema[])
      .map((option) => ("const" in option ? JSON.stringify(option.const) : String(option.type)))
      .join(" | ");
    return { ok: false, error: `${path} 取值无效：${JSON.stringify(value)}，允许 ${allowed}` };
  }

  switch (schema.type) {
    case "string":
      if (typeof value !== "string") return { ok: false, error: `${path} 应为 string，实际为 ${typeName(value)}` };
      break;
    case "number":
      if (typeof value !== "number" || !Number.isFinite(value)) {
        return { ok: false, error: `${path} 应为有限 number，实际为 ${typeName(value)}` };
      }
      break;
    case "boolean":
      if (typeof value !== "boolean") return { ok: false, error: `${path} 应为 boolean，实际为 ${typeName(value)}` };
      break;
    case "array": {
      if (!Array.isArray(value)) return { ok: false, error: `${path} 应为 array，实际为 ${typeName(value)}` };
      const items = schema.items as JsonSchema | undefined;
      const out: unknown[] = [];
      for (let i = 0; i < value.length; i++) {
        if (!items) {
          out.push(value[i]);
          continue;
        }
        const res = check(items, value[i], `${path}[${i}]`);
        if (!res.ok) return res;
        out.push(res.value);
      }
      return { ok: true, value: out };
    }
    case "object":
      return checkObject(schema, value, path);
    default:
      break;
  }

  if ("const" in schema && value !== schema.const) {
    return { ok: false, error: `${path} 应为 ${JSON.stringify(schema.const)}，实际为 ${JSON.stringify(value)}` };
  }
  return { ok: true, value };
}

function checkObject(schema: JsonSchema, value: unknown, path: string): { ok: true; value: Record<string, unknown> } | { ok: false; error: string } {
  if (!isPlainObject(value)) return { ok: false, error: `${path} 应为 object，实际为 ${typeName(value)}` };
  const properties = (schema.properties ?? {}) as Record<string, JsonSchema>;
  const required = (schema.required ?? []) as string[];
  for (const key of required) {
    if (value[key] === undefined) return { ok: false, error: `缺少必填参数 ${path === "参数" ? key : `${path}.${key}`}` };
  }
  const out: Record<string, unknown> = {};
  for (const [key, propSchema] of Object.entries(properties)) {
    const v = value[key];
    // 与 pi 一致：可选字段为 null 时视为未提供
    if (v === undefined || (v === null && !required.includes(key))) continue;
    const res = check(propSchema, v, path === "参数" ? key : `${path}.${key}`);
    if (!res.ok) return res;
    out[key] = res.value;
  }
  return { ok: true, value: out };
}

/** 校验工具参数；undefined 视为空对象（MCP tools/call 的 arguments 可省略） */
export function validateToolArguments(schema: JsonSchema, args: unknown): ValidationResult {
  const res = checkObject(schema, args === undefined ? {} : args, "参数");
  return res.ok ? { ok: true, value: res.value } : res;
}
