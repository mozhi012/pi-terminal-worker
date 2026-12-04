/**
 * 零依赖 JSON Schema 构造器。
 *
 * API 与本包用到的 TypeBox 子集一致（Object/String/Number/Boolean/Array/Literal/Union/Optional），
 * 输出与 TypeBox 序列化结果相同的纯 JSON Schema 对象。这样 controller / multi-worker 在 pi 之外
 * （如 Claude Code 的 MCP server）运行时不需要 typebox：typebox 是 pi 宿主提供的包，不能放进 dependencies。
 *
 * 与 TypeBox 一样，额外写入不可枚举的 `~kind` / `~optional` 标记：JSON 序列化结果不变，
 * 旧版 pi（pi-ai 用 TypeBox Value.Convert 做参数转换）仍按 TypeBox schema 处理，行为与原来一致。
 */

export type JsonSchema = Record<string, unknown>;

type Options = { description?: string };

function mark(schema: JsonSchema, kind: string): JsonSchema {
  Object.defineProperty(schema, "~kind", { value: kind, enumerable: false, writable: true, configurable: true });
  return schema;
}

function withOptions(schema: JsonSchema, options?: Options): JsonSchema {
  return options ? { ...schema, ...options } : schema;
}

export function isOptionalSchema(schema: unknown): boolean {
  return typeof schema === "object" && schema !== null && (schema as JsonSchema)["~optional"] === true;
}

export const Type = {
  String(options?: Options): JsonSchema {
    return mark(withOptions({ type: "string" }, options), "String");
  },
  Number(options?: Options): JsonSchema {
    return mark(withOptions({ type: "number" }, options), "Number");
  },
  Boolean(options?: Options): JsonSchema {
    return mark(withOptions({ type: "boolean" }, options), "Boolean");
  },
  Literal(value: string, options?: Options): JsonSchema {
    return mark(withOptions({ type: "string", const: value }, options), "Literal");
  },
  Array(items: JsonSchema, options?: Options): JsonSchema {
    return mark(withOptions({ type: "array", items }, options), "Array");
  },
  Union(anyOf: JsonSchema[], options?: Options): JsonSchema {
    return mark(withOptions({ anyOf }, options), "Union");
  },
  /** 仅作为 Object 的属性使用：标记为非必填，输出不带额外的可枚举字段 */
  Optional(schema: JsonSchema): JsonSchema {
    const copy = mark({ ...schema }, String(schema["~kind"] ?? ""));
    Object.defineProperty(copy, "~optional", { value: true, enumerable: false, writable: true, configurable: true });
    return copy;
  },
  Object(properties: Record<string, JsonSchema>, options?: Options): JsonSchema {
    const required = Object.keys(properties).filter((key) => !isOptionalSchema(properties[key]));
    const schema: JsonSchema = required.length > 0
      ? { type: "object", required, properties }
      : { type: "object", properties };
    return mark(withOptions(schema, options), "Object");
  },
};
