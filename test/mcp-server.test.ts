/**
 * MCP stdio 入口测试：用 PassThrough 流模拟 Claude Code 客户端，不实际开窗。
 */

import { describe, it } from "node:test";
import * as assert from "node:assert";
import { PassThrough } from "node:stream";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import * as path from "node:path";
import { ControllerManager } from "../dist/controller.js";
import { createMcpWorkerServer, CHANNEL_NOTIFICATION_METHOD } from "../dist/mcp-server.js";
import { validateToolArguments } from "../dist/schema-validate.js";

const TOOL_NAMES = [
  "worker_start",
  "worker_send",
  "worker_wait",
  "worker_status",
  "worker_list",
  "worker_stop",
  "worker_close",
];

interface Client {
  frames: any[];
  send(msg: unknown): void;
  sendRaw(text: string): void;
  request(method: string, params?: unknown): Promise<any>;
  waitFor(pred: (f: any) => boolean, timeoutMs?: number): Promise<any>;
  close(): void;
}

function connect(output: PassThrough, input: PassThrough): Client {
  const frames: any[] = [];
  let buf = "";
  output.on("data", (chunk: Buffer) => {
    buf += chunk.toString("utf8");
    let idx: number;
    while ((idx = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, idx);
      buf = buf.slice(idx + 1);
      if (line.trim()) frames.push(JSON.parse(line));
    }
  });
  let nextId = 1;
  const waitFor = async (pred: (f: any) => boolean, timeoutMs = 2000) => {
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
      const hit = frames.find(pred);
      if (hit) return hit;
      await new Promise((r) => setTimeout(r, 5));
    }
    throw new Error("等待 MCP 帧超时");
  };
  return {
    frames,
    send: (msg) => input.write(JSON.stringify(msg) + "\n"),
    sendRaw: (text) => input.write(text),
    async request(method, params) {
      const id = nextId++;
      input.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
      return waitFor((f) => f.id === id);
    },
    waitFor,
    close: () => input.end(),
  };
}

async function setup(opts: { channel?: boolean; controllerFactory?: (pi: any) => ControllerManager } = {}) {
  const input = new PassThrough();
  const output = new PassThrough();
  const logs: string[] = [];
  const server = await createMcpWorkerServer({
    input,
    output,
    channel: opts.channel ?? false,
    controllerFactory: opts.controllerFactory,
    log: (m) => logs.push(m),
  });
  const client = connect(output, input);
  return { server, client, logs };
}

/** 返回伪造启动/发送结果的真实 ControllerManager，不开窗 */
function fakeStartController(pi: any): ControllerManager {
  const ctrl = new ControllerManager(pi, true);
  (ctrl as any).handleWorkerStart = async () => ({
    ok: true,
    revision: 1,
    message: "后续关键事件会自动唤醒本会话",
  });
  (ctrl as any).handleWorkerSend = async (p: any) => ({
    ok: true,
    workerId: p.workerId,
    taskId: p.taskId,
    revision: 1,
    message: "后续关键事件会自动唤醒本会话",
  });
  return ctrl;
}

describe("MCP server 协议", () => {
  it("initialize 协商版本，tools/list 恰好 7 个工具", async () => {
    const { server, client } = await setup();
    const init = await client.request("initialize", { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "t", version: "1" } });
    assert.strictEqual(init.result.protocolVersion, "2025-03-26");
    assert.deepStrictEqual(init.result.capabilities, { tools: {} });
    assert.match(init.result.instructions, /worker_wait/);

    const fallback = await client.request("initialize", { protocolVersion: "1999-01-01" });
    assert.strictEqual(fallback.result.protocolVersion, "2025-06-18");

    client.send({ jsonrpc: "2.0", method: "notifications/initialized" });
    const list = await client.request("tools/list");
    const names = list.result.tools.map((t: any) => t.name).sort();
    assert.deepStrictEqual(names, [...TOOL_NAMES].sort());
    const start = list.result.tools.find((t: any) => t.name === "worker_start");
    assert.deepStrictEqual(start.inputSchema.required, ["cwd", "title", "task"]);
    assert.ok(start.inputSchema.properties.team);
    assert.doesNotMatch(start.description, /自动唤醒本会话/);
    const close = list.result.tools.find((t: any) => t.name === "worker_close");
    assert.deepStrictEqual(close.inputSchema.required, ["workerId", "disposition"]);

    const ping = await client.request("ping");
    assert.deepStrictEqual(ping.result, {});
    client.close();
    await server.dispose();
  });

  it("错误帧：未知方法 -32601、解析失败 -32700、通知不回包、兼容 CRLF 与 id=0", async () => {
    const { server, client } = await setup();
    const unknown = await client.request("foo/bar");
    assert.strictEqual(unknown.error.code, -32601);

    client.sendRaw("{not json\n");
    const parse = await client.waitFor((f) => f.error?.code === -32700);
    assert.strictEqual(parse.id, null);

    client.sendRaw(JSON.stringify({ jsonrpc: "2.0", id: 0, method: "ping" }) + "\r\n");
    const zero = await client.waitFor((f) => f.id === 0);
    assert.deepStrictEqual(zero.result, {});

    const before = client.frames.length;
    client.send({ jsonrpc: "2.0", method: "notifications/initialized" });
    client.send({ jsonrpc: "2.0", method: "notifications/whatever" });
    await client.request("ping");
    assert.strictEqual(client.frames.length, before + 1, "通知不应回包");
    client.close();
    await server.dispose();
  });

  it("worker_list 省略 arguments 返回空列表；未知 workerId 返回 isError", async () => {
    const { server, client } = await setup();
    const list = await client.request("tools/call", { name: "worker_list" });
    const body = JSON.parse(list.result.content[0].text);
    assert.strictEqual(body.total, 0);
    assert.ok(!list.result.isError);

    const status = await client.request("tools/call", { name: "worker_status", arguments: { workerId: "worker-nope" } });
    assert.strictEqual(status.result.isError, true);
    assert.match(status.result.content[0].text, /NOT_FOUND/);

    const unknownTool = await client.request("tools/call", { name: "nope", arguments: {} });
    assert.strictEqual(unknownTool.result.isError, true);
    client.close();
    await server.dispose();
  });

  it("参数校验在进入协调器前拒绝非法入参", async () => {
    let created = 0;
    const { server, client } = await setup({
      controllerFactory: (pi) => {
        created++;
        return fakeStartController(pi);
      },
    });
    const cases: Array<[string, unknown, RegExp]> = [
      ["worker_close", { workerId: "w" }, /disposition/],
      ["worker_close", { workerId: "w", disposition: "accept" }, /disposition/],
      ["worker_send", { workerId: "w", taskId: "t", message: "m", kind: "revise" }, /kind/],
      ["worker_send", { workerId: "w", taskId: "t", kind: "reply" }, /message/],
      ["worker_start", { cwd: "C:/", task: "x" }, /title/],
      ["worker_start", { cwd: "C:/", title: "T", task: "x", thinkingLevel: "huge" }, /thinkingLevel/],
      ["worker_start", { cwd: "C:/", title: "T", task: "x", allowedPaths: "a" }, /allowedPaths/],
      ["worker_wait", { workerId: "w", timeoutMs: "10" }, /timeoutMs/],
      ["worker_list", [], /object/],
      ["worker_list", null, /object/],
    ];
    for (const [name, args, pattern] of cases) {
      const res = await client.request("tools/call", { name, arguments: args });
      assert.strictEqual(res.result.isError, true, `${name} ${JSON.stringify(args)} 应被拒绝`);
      assert.match(res.result.content[0].text, pattern);
    }
    assert.strictEqual(created, 0, "非法参数不得进入协调器");

    const force = await client.request("tools/call", { name: "worker_close", arguments: { workerId: "w", disposition: "accepted", force: true } });
    assert.strictEqual(force.result.isError, true);
    assert.match(force.result.content[0].text, /不允许强制/);
    client.close();
    await server.dispose();
  });

  it("channel 关闭时覆写 worker_start / worker_send 的唤醒文案", async () => {
    const { server, client } = await setup({ controllerFactory: fakeStartController });
    const start = await client.request("tools/call", {
      name: "worker_start",
      arguments: { cwd: "C:/", title: "T", task: "x", unknownField: 1 },
    });
    const body = JSON.parse(start.result.content[0].text);
    assert.strictEqual(body.ok, true);
    assert.doesNotMatch(body.message, /自动唤醒本会话/);
    assert.match(body.message, /worker_wait/);

    const send = await client.request("tools/call", {
      name: "worker_send",
      arguments: { workerId: body.workerId, taskId: body.taskId, message: "hi", kind: "supplement" },
    });
    const sendBody = JSON.parse(send.result.content[0].text);
    assert.doesNotMatch(sendBody.message, /自动唤醒本会话/);
    client.close();
    await server.dispose();
  });

  it("notifications/cancelled 中止 worker_wait 且不再回包", async () => {
    const { server, client } = await setup({ controllerFactory: fakeStartController });
    const start = await client.request("tools/call", { name: "worker_start", arguments: { cwd: "C:/", title: "T", task: "x" } });
    const { workerId } = JSON.parse(start.result.content[0].text);
    let seenSignal: AbortSignal | undefined;
    const entry = (server.coordinator as any).entries.get(workerId);
    entry.controller.handleWorkerWait = (_p: any, o: { signal?: AbortSignal }) =>
      new Promise((_resolve, reject) => {
        seenSignal = o.signal;
        o.signal?.addEventListener("abort", () => reject(new Error("aborted")));
      });
    client.send({ jsonrpc: "2.0", id: "wait-1", method: "tools/call", params: { name: "worker_wait", arguments: { workerId } } });
    // 等待期间 ping 不被阻塞
    await client.request("ping");
    assert.ok(seenSignal && !seenSignal.aborted);
    client.send({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: "wait-1" } });
    await new Promise((r) => setTimeout(r, 50));
    assert.ok(seenSignal!.aborted);
    assert.ok(!client.frames.some((f) => f.id === "wait-1"), "已取消的请求不应回包");
    client.close();
    await server.dispose();
  });
  it("取消已消费事件的 worker_wait 后，下一次默认等待补发该事件", async () => {
    const { server, client } = await setup({ controllerFactory: fakeStartController });
    const start = await client.request("tools/call", { name: "worker_start", arguments: { cwd: "C:/", title: "T", task: "x" } });
    const { workerId } = JSON.parse(start.result.content[0].text);
    const entry = (server.coordinator as any).entries.get(workerId);
    let consumed = 0;
    entry.controller.handleWorkerWait = async (p: any) => {
      if (p.afterCursor === undefined && consumed === 0) {
        consumed++;
        // 模拟控制器命中已有事件并推进默认游标
        await new Promise((r) => setTimeout(r, 20));
        return { event: { type: "report_committed", cursor: 7, eventId: "ev-7", summary: "PONG" }, currentTaskState: "ready_for_review", currentLifecycleState: "connected" };
      }
      return { event: { type: "wait_timeout", cursor: 8, eventId: "t", summary: "{}" }, currentTaskState: "ready_for_review", currentLifecycleState: "connected" };
    };
    // 等待与取消在同一个数据块到达
    client.sendRaw(
      JSON.stringify({ jsonrpc: "2.0", id: "w1", method: "tools/call", params: { name: "worker_wait", arguments: { workerId } } }) + "\n" +
      JSON.stringify({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: "w1" } }) + "\n",
    );
    await new Promise((r) => setTimeout(r, 60));
    assert.ok(!client.frames.some((f) => f.id === "w1"));
    const next = await client.request("tools/call", { name: "worker_wait", arguments: { workerId } });
    const body = JSON.parse(next.result.content[0].text);
    assert.strictEqual(body.event.type, "report_committed");
    assert.strictEqual(body.event.eventId, "ev-7");
    const after = await client.request("tools/call", { name: "worker_wait", arguments: { workerId } });
    assert.strictEqual(JSON.parse(after.result.content[0].text).event.type, "wait_timeout", "补发只发一次");
    client.close();
    await server.dispose();
  });

  it("jsonrpc 版本不是 2.0 的请求不执行工具", async () => {
    let created = 0;
    const { server, client } = await setup({ controllerFactory: (pi) => { created++; return fakeStartController(pi); } });
    client.send({ jsonrpc: "1.0", id: 5, method: "tools/call", params: { name: "worker_start", arguments: { cwd: "C:/", title: "T", task: "x" } } });
    const res = await client.waitFor((f) => f.id === 5);
    assert.strictEqual(res.error.code, -32600);
    client.send({ id: 6, method: "tools/call", params: { name: "worker_list" } });
    const res2 = await client.waitFor((f) => f.id === 6);
    assert.strictEqual(res2.error.code, -32600);
    assert.strictEqual(created, 0);
    client.close();
    await server.dispose();
  });
});

describe("json-schema 与 TypeBox 兼容", () => {
  it("序列化结果与 TypeBox 一致，并带不可枚举的 ~kind / ~optional 标记", async () => {
    const { Type: Tb } = await import("typebox");
    const { Type: Js } = await import("../dist/json-schema.js");
    const build = (T: any) => T.Object({
      a: T.String({ description: "d" }),
      b: T.Optional(T.Union([T.Literal("x"), T.Literal("y")], { description: "u" })),
      c: T.Optional(T.Array(T.String())),
      n: T.Optional(T.Number()),
      f: T.Optional(T.Boolean()),
    });
    const tb = build(Tb);
    const js = build(Js);
    assert.strictEqual(JSON.stringify(js), JSON.stringify(tb));
    assert.strictEqual(js["~kind"], "Object");
    assert.strictEqual(js.properties.c["~kind"], "Array");
    assert.strictEqual(js.properties.c["~optional"], true);
    assert.ok(!Object.keys(js.properties.c).includes("~optional"));
  });
});

describe("MCP server channel", () => {
  const event = { cursor: 1, eventId: "ev-1", timestamp: 0, type: "report_committed", workerId: "worker-x", taskId: "task-x", revision: 2, runId: 1, payload: { kind: "result" } };

  async function makeNotifier(channel: boolean) {
    let piRef: any;
    const ctx = await setup({ channel, controllerFactory: (pi) => { piRef = pi; return fakeStartController(pi); } });
    await ctx.client.request("tools/call", { name: "worker_start", arguments: { cwd: "C:/", title: "T", task: "x" } });
    const ctrl = new ControllerManager(piRef, true);
    await ctrl.handleSessionStart();
    return { ...ctx, ctrl };
  }

  it("开启时声明能力并转发 notifications/claude/channel", async () => {
    const { server, client, ctrl } = await makeNotifier(true);
    const init = await client.request("initialize", { protocolVersion: "2025-06-18" });
    assert.deepStrictEqual(init.result.capabilities.experimental, { "claude/channel": {} });
    client.send({ jsonrpc: "2.0", method: "notifications/initialized" });
    await client.request("ping");
    (ctrl as any).notifyProactive(event);
    const note = await client.waitFor((f) => f.method === CHANNEL_NOTIFICATION_METHOD);
    assert.match(note.params.content, /report_committed/);
    assert.deepStrictEqual(note.params.meta, { workerId: "worker-x", taskId: "task-x", type: "report_committed", eventId: "ev-1", revision: "2" });
    await ctrl.dispose();
    client.close();
    await server.dispose();
  });

  it("关闭时不发送通知", async () => {
    const { server, client, ctrl } = await makeNotifier(false);
    client.send({ jsonrpc: "2.0", method: "notifications/initialized" });
    await client.request("ping");
    (ctrl as any).notifyProactive(event);
    await new Promise((r) => setTimeout(r, 30));
    assert.ok(!client.frames.some((f) => f.method === CHANNEL_NOTIFICATION_METHOD));
    await ctrl.dispose();
    client.close();
    await server.dispose();
  });

  it("输出流写入失败不会产生未处理异常", async () => {
    let piRef: any;
    const input = new PassThrough();
    const output = new PassThrough();
    const logs: string[] = [];
    const server = await createMcpWorkerServer({
      input,
      output,
      channel: true,
      controllerFactory: (pi) => { piRef = pi; return fakeStartController(pi); },
      log: (m) => logs.push(m),
    });
    input.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n");
    input.write(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "worker_start", arguments: { cwd: "C:/", title: "T", task: "x" } } }) + "\n");
    await new Promise((r) => setTimeout(r, 50));
    const unhandled: unknown[] = [];
    const onUnhandled = (e: unknown) => unhandled.push(e);
    process.on("unhandledRejection", onUnhandled);
    process.on("uncaughtException", onUnhandled);
    (output as any).write = () => { throw new Error("EPIPE"); };
    const ctrl = new ControllerManager(piRef, true);
    await ctrl.handleSessionStart();
    (ctrl as any).notifyProactive(event);
    output.emit("error", new Error("EPIPE async"));
    await new Promise((r) => setTimeout(r, 30));
    process.off("unhandledRejection", onUnhandled);
    process.off("uncaughtException", onUnhandled);
    assert.deepStrictEqual(unhandled, []);
    assert.ok(logs.some((l) => /EPIPE/.test(l)));
    await ctrl.dispose();
    input.end();
    await server.dispose();
  });
});

describe("schema-validate", () => {
  const schema = {
    type: "object",
    required: ["a"],
    properties: { a: { type: "string" }, b: { type: "array", items: { type: "string" } }, c: { anyOf: [{ type: "string", const: "x" }] } },
  };
  it("剥离未声明字段，可选 null 视为未提供", () => {
    const res = validateToolArguments(schema, { a: "1", b: ["q"], extra: 1, c: null });
    assert.deepStrictEqual(res, { ok: true, value: { a: "1", b: ["q"] } });
  });
  it("数组元素类型错误被拒绝", () => {
    const res = validateToolArguments(schema, { a: "1", b: [1] });
    assert.strictEqual(res.ok, false);
  });
});

describe("MCP server 子进程", () => {
  it("node dist/mcp-server.js 可启动，stdout 只有协议帧，stdin 关闭后退出", async () => {
    const entry = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../dist/mcp-server.js");
    const child = spawn(process.execPath, [entry], { stdio: ["pipe", "pipe", "pipe"] });
    let stdout = "";
    child.stdout.on("data", (d) => (stdout += d.toString("utf8")));
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18" } }) + "\n");
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n");
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" }) + "\n");
    const start = Date.now();
    while (!stdout.includes('"id":2') && Date.now() - start < 10000) await new Promise((r) => setTimeout(r, 20));
    child.stdin.end();
    const code = await new Promise<number | null>((resolve) => child.on("exit", (c) => resolve(c)));
    const lines = stdout.split("\n").filter((l) => l.trim());
    const frames = lines.map((l) => JSON.parse(l));
    assert.strictEqual(frames.length, 2);
    assert.strictEqual(frames[1].result.tools.length, 7);
    assert.strictEqual(code, 0);
  });
});
