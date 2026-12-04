#!/usr/bin/env node
/**
 * pi-terminal-worker 的 MCP stdio 入口：让 Claude Code 等 MCP 客户端担任主控（L0），
 * 派发并监督交互式 Worker Pi。Worker / lead 侧仍是加载本扩展的完整 pi，管道协议不变。
 *
 * 实现要点：
 * - 零运行时依赖：手写换行分隔的 JSON-RPC 2.0，stdout 只写协议帧，诊断信息走 stderr；
 * - 复用 MultiWorkerCoordinator：用一个最小 pi 适配对象收集它注册的 7 个工具，
 *   tools/call 先按 schema 校验参数，再调用原工具的 execute；
 * - 默认没有主动唤醒，客户端用 worker_wait 阻塞等待；
 *   PI_TERMINAL_WORKER_MCP_CHANNEL=1 时把关键事件转发为 Claude Code channel 通知（研究预览功能）。
 */

import * as fs from "node:fs";
import { fileURLToPath } from "node:url";
import type { Readable, Writable } from "node:stream";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { ControllerManager } from "./controller.js";
import { MultiWorkerCoordinator, type MultiWorkerCoordinatorOptions } from "./multi-worker.js";
import { validateToolArguments } from "./schema-validate.js";
import type { JsonSchema } from "./json-schema.js";

export const MCP_SERVER_NAME = "pi-terminal-worker";
export const MCP_SERVER_VERSION = readPackageVersion();

function readPackageVersion(): string {
  try {
    const pkgPath = fileURLToPath(new URL("../package.json", import.meta.url));
    const version = JSON.parse(fs.readFileSync(pkgPath, "utf8")).version;
    return typeof version === "string" ? version : "0.0.0";
  } catch {
    return "0.0.0";
  }
}
export const SUPPORTED_PROTOCOL_VERSIONS = ["2025-06-18", "2025-03-26", "2024-11-05"] as const;
export const CHANNEL_ENV = "PI_TERMINAL_WORKER_MCP_CHANNEL";
export const CHANNEL_NOTIFICATION_METHOD = "notifications/claude/channel";

const WAIT_HINT =
  "Claude Code 不会被 Worker 事件自动唤醒：请调用 worker_wait 阻塞等待回执（单次最长 600000ms），" +
  "返回 wait_timeout 且 Worker 仍在运行时可再次调用。";

const CHANNEL_HINT =
  "关键事件会以 <channel source=\"pi-terminal-worker\"> 消息推送到本会话；推送不可用时用 worker_wait 阻塞等待。";

/** MCP 侧的工具描述：去掉 pi 专属的"自动唤醒"说法 */
function mcpDescriptions(channel: boolean): Record<string, string> {
  const wake = channel ? CHANNEL_HINT : WAIT_HINT;
  return {
    worker_start:
      "在独立终端（Windows Terminal/PowerShell/CMD、herdr pane 或 tmux）中启动一个交互式 Worker Pi，派发初始任务并建立监督通信。" +
      "返回 workerId/taskId，后续操作都按 workerId 定位。" + wake,
    worker_send:
      "向存活的 Worker 发送补充说明 (supplement)、回复提问 (reply) 或发起返修 (revision，要求 ready_for_review 状态)。" + wake,
    worker_wait:
      "阻塞等待指定 Worker 的关键事件（交付/提问/阻塞/停止/断连/退出等）。默认从上次已消费游标之后匹配，不重复返回同一事件；" +
      "显式传 afterCursor 可重放。timeoutMs 默认 300000，最小 1000，最大 600000。",
    worker_status: "查询 Worker 状态、模型、生命周期及回执详情；传 eventId 可分页读取长事件内容。",
    worker_list: "无参数列出当前活跃或未确认退出的 Worker 有界摘要；明细请按 workerId 用 worker_status。",
    worker_stop: "请求 Worker 合作式中止当前任务，不关闭窗口。",
    worker_close: "完成任务验收 (accepted) 或放弃任务 (abandoned)，关闭指定 Worker 并释放名额。不允许 force。",
  };
}

interface RegisteredTool {
  name: string;
  description: string;
  parameters: JsonSchema;
  execute: (toolCallId: string, params: any, signal?: AbortSignal) => Promise<{ content: unknown; details?: unknown }>;
}

interface JsonRpcMessage {
  jsonrpc?: unknown;
  id?: unknown;
  method?: unknown;
  params?: unknown;
}

export interface McpWorkerServerOptions {
  input: Readable;
  output: Writable;
  /** 是否声明 claude/channel 能力并推送关键事件；默认读取 PI_TERMINAL_WORKER_MCP_CHANNEL */
  channel?: boolean;
  /** 测试注入：用内部 pi 适配对象构造 ControllerManager */
  controllerFactory?: (pi: ExtensionAPI) => ControllerManager;
  coordinatorOptions?: Omit<MultiWorkerCoordinatorOptions, "controllerFactory">;
  /** 诊断输出，默认 stderr */
  log?: (message: string) => void;
}

export interface McpWorkerServer {
  coordinator: MultiWorkerCoordinator;
  /** 输入结束（客户端退出）时 resolve */
  closed: Promise<void>;
  dispose(): Promise<void>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** channel meta 键只允许字母、数字和下划线，值必须是字符串 */
function channelMeta(details: unknown): Record<string, string> {
  const meta: Record<string, string> = {};
  if (!isRecord(details)) return meta;
  for (const key of ["workerId", "taskId", "type", "eventId", "revision"]) {
    const value = details[key];
    if (value === undefined || value === null) continue;
    meta[key.replace(/[^A-Za-z0-9_]/g, "_")] = String(value);
  }
  return meta;
}

export async function createMcpWorkerServer(options: McpWorkerServerOptions): Promise<McpWorkerServer> {
  const { input, output } = options;
  const channel = options.channel ?? process.env[CHANNEL_ENV] === "1";
  const log = options.log ?? ((message: string) => console.error(`[pi-terminal-worker:mcp] ${message}`));
  const tools = new Map<string, RegisteredTool>();
  let outputBroken = false;
  let initialized = false;

  const writeFrame = (frame: unknown): void => {
    if (outputBroken) return;
    try {
      output.write(JSON.stringify(frame) + "\n");
    } catch (err) {
      outputBroken = true;
      log(`写出失败，停止输出: ${errorMessage(err)}`);
    }
  };
  output.on("error", (err) => {
    outputBroken = true;
    log(`输出流错误: ${errorMessage(err)}`);
  });

  // 最小 pi 适配对象：只实现协调器/控制器实际使用的方法
  const piAdapter = {
    registerTool(tool: RegisteredTool) {
      tools.set(tool.name, tool);
    },
    registerCommand() {
      // MCP 没有斜杠命令
    },
    on() {
      return () => {};
    },
    sendMessage(message: { content?: Array<{ type: string; text?: string }>; details?: unknown }) {
      if (!channel || !initialized) return;
      try {
        const text = (message.content ?? [])
          .map((part) => (part.type === "text" ? part.text ?? "" : ""))
          .join("\n")
          .replace("无需立即处理时可结束当前轮，后续关键事件会自动唤醒，不必循环调用 worker_wait。", "推送不可靠时用 worker_wait 兜底。");
        writeFrame({
          jsonrpc: "2.0",
          method: CHANNEL_NOTIFICATION_METHOD,
          params: { content: text, meta: channelMeta(message.details) },
        });
      } catch (err) {
        log(`channel 通知发送失败（已忽略，worker_wait 仍可用）: ${errorMessage(err)}`);
      }
    },
  } as unknown as ExtensionAPI;

  const factory = options.controllerFactory;
  const coordinator = new MultiWorkerCoordinator(piAdapter, {
    strictProtocol: true,
    ...options.coordinatorOptions,
    ...(factory ? { controllerFactory: () => factory(piAdapter) } : {}),
  });
  coordinator.registerToolsAndCommands();
  await coordinator.handleSessionStart();

  const descriptions = mcpDescriptions(channel);
  const inFlight = new Map<string, AbortController>();
  /** 已消费默认游标但因客户端取消而未送达的 worker_wait 结果，按 workerId 暂存 */
  const undeliveredWaits = new Map<string, unknown>();
  let toolCallSeq = 0;

  const listTools = () => ({
    tools: [...tools.values()].map((tool) => ({
      name: tool.name,
      description: descriptions[tool.name] ?? tool.description,
      inputSchema: tool.parameters,
    })),
  });

  const callTool = async (params: unknown, signal: AbortSignal) => {
    if (!isRecord(params) || typeof params.name !== "string") {
      throw Object.assign(new Error("tools/call 缺少 name"), { rpcCode: -32602 });
    }
    const tool = tools.get(params.name);
    if (!tool) {
      return { content: [{ type: "text", text: `未知工具: ${params.name}` }], isError: true };
    }
    const validated = validateToolArguments(tool.parameters, params.arguments);
    if (!validated.ok) {
      return { content: [{ type: "text", text: `参数无效: ${validated.error}` }], isError: true };
    }
    const args = validated.value;
    const workerId = typeof args.workerId === "string" ? args.workerId : undefined;
    // 上一次默认游标的 worker_wait 已消费事件却因取消没能回包：本次默认等待先补发它
    if (tool.name === "worker_wait" && workerId && args.afterCursor === undefined && undeliveredWaits.has(workerId)) {
      const pending = undeliveredWaits.get(workerId);
      undeliveredWaits.delete(workerId);
      return { content: [{ type: "text", text: JSON.stringify(pending, null, 2) }] };
    }
    try {
      const res = await tool.execute(`mcp-${++toolCallSeq}`, args, signal);
      let details = res.details;
      if (tool.name === "worker_wait" && signal.aborted && workerId && args.afterCursor === undefined) {
        const event = isRecord(details) && isRecord(details.event) ? details.event : undefined;
        if (event && event.type !== "wait_timeout") undeliveredWaits.set(workerId, details);
      }
      if (tool.name === "worker_close" && workerId && isRecord(details) && details.ok) undeliveredWaits.delete(workerId);
      if (!channel && (tool.name === "worker_start" || tool.name === "worker_send") && isRecord(details) && details.ok) {
        details = { ...details, message: `${tool.name === "worker_start" ? "Worker 已启动并接收初始任务。" : "消息已送达 Worker。"}${WAIT_HINT}` };
      }
      return {
        content: [{ type: "text", text: JSON.stringify(details ?? null, null, 2) }],
        isError: isRecord(details) && details.ok === false ? true : undefined,
      };
    } catch (err) {
      return { content: [{ type: "text", text: errorMessage(err) }], isError: true };
    }
  };

  const respond = (id: unknown, result: unknown) => writeFrame({ jsonrpc: "2.0", id, result });
  const respondError = (id: unknown, code: number, message: string) =>
    writeFrame({ jsonrpc: "2.0", id, error: { code, message } });

  const handleRequest = async (id: string | number, method: string, params: unknown): Promise<void> => {
    const key = JSON.stringify(id);
    const controller = new AbortController();
    inFlight.set(key, controller);
    try {
      let result: unknown;
      switch (method) {
        case "initialize": {
          const requested = isRecord(params) ? params.protocolVersion : undefined;
          const protocolVersion =
            typeof requested === "string" && (SUPPORTED_PROTOCOL_VERSIONS as readonly string[]).includes(requested)
              ? requested
              : SUPPORTED_PROTOCOL_VERSIONS[0];
          result = {
            protocolVersion,
            capabilities: channel ? { tools: {}, experimental: { "claude/channel": {} } } : { tools: {} },
            serverInfo: { name: MCP_SERVER_NAME, version: MCP_SERVER_VERSION },
            instructions:
              "pi-terminal-worker：派发并监督独立终端中的 Worker Pi。worker_start 后" +
              (channel ? CHANNEL_HINT : WAIT_HINT) +
              "收到 ready_for_review 后核对交付，再用 worker_send(kind=\"revision\") 返修或 worker_close 验收。",
          };
          break;
        }
        case "ping":
          result = {};
          break;
        case "tools/list":
          result = listTools();
          break;
        case "tools/call":
          result = await callTool(params, controller.signal);
          break;
        default:
          if (!controller.signal.aborted) respondError(id, -32601, `Method not found: ${method}`);
          return;
      }
      if (!controller.signal.aborted) respond(id, result);
    } catch (err) {
      if (!controller.signal.aborted) {
        const code = isRecord(err) && typeof err.rpcCode === "number" ? err.rpcCode : -32603;
        respondError(id, code, errorMessage(err));
      }
    } finally {
      if (inFlight.get(key) === controller) inFlight.delete(key);
    }
  };

  const handleNotification = (method: string, params: unknown): void => {
    if (method === "notifications/initialized") {
      initialized = true;
    } else if (method === "notifications/cancelled" && isRecord(params) && params.requestId !== undefined) {
      inFlight.get(JSON.stringify(params.requestId))?.abort();
    }
  };

  const handleLine = (line: string): void => {
    const trimmed = line.trim();
    if (!trimmed) return;
    let msg: JsonRpcMessage;
    try {
      msg = JSON.parse(trimmed);
    } catch {
      respondError(null, -32700, "Parse error");
      return;
    }
    if (!isRecord(msg)) {
      respondError(null, -32600, "Invalid Request");
      return;
    }
    const hasId = "id" in msg && msg.id !== undefined && msg.id !== null;
    const validId = hasId && (typeof msg.id === "string" || typeof msg.id === "number");
    if (msg.jsonrpc !== "2.0") {
      // 只接受 JSON-RPC 2.0：版本不符的请求一律不执行，通知直接丢弃
      if (hasId) respondError(validId ? msg.id : null, -32600, "Invalid Request: jsonrpc 必须为 \"2.0\"");
      return;
    }
    if (typeof msg.method !== "string") {
      // 客户端发来的响应（本服务不发请求）直接忽略
      if (!hasId || !("result" in msg || "error" in msg)) respondError(hasId ? msg.id : null, -32600, "Invalid Request");
      return;
    }
    if (!hasId) {
      handleNotification(msg.method, msg.params);
      return;
    }
    if (!validId) {
      respondError(null, -32600, "Invalid Request: id 必须是 string 或 number");
      return;
    }
    // 异步派发：长时间的 worker_wait 不阻塞后续 ping / cancelled / 并发调用
    void handleRequest(msg.id as string | number, msg.method, msg.params);
  };

  let buffer = "";
  let resolveClosed!: () => void;
  const closed = new Promise<void>((resolve) => {
    resolveClosed = resolve;
  });
  input.setEncoding?.("utf8");
  input.on("data", (chunk: string | Buffer) => {
    buffer += typeof chunk === "string" ? chunk : chunk.toString("utf8");
    let idx: number;
    while ((idx = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, idx).replace(/\r$/, "");
      buffer = buffer.slice(idx + 1);
      handleLine(line);
    }
  });
  const onEnd = () => {
    if (buffer.trim()) handleLine(buffer);
    buffer = "";
    resolveClosed();
  };
  input.on("end", onEnd);
  input.on("close", onEnd);
  input.on("error", (err) => {
    log(`输入流错误: ${errorMessage(err)}`);
    onEnd();
  });

  let disposing: Promise<void> | null = null;
  const dispose = (): Promise<void> => {
    if (!disposing) {
      for (const controller of inFlight.values()) controller.abort();
      disposing = coordinator.dispose();
    }
    return disposing;
  };

  return { coordinator, closed, dispose };
}

/** 判断当前模块是否为进程入口（两侧都 realpath，Windows 忽略大小写） */
function isMainModule(): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    const self = fs.realpathSync(fileURLToPath(import.meta.url));
    const main = fs.realpathSync(entry);
    return process.platform === "win32" ? self.toLowerCase() === main.toLowerCase() : self === main;
  } catch {
    return false;
  }
}

const DISPOSE_TIMEOUT_MS = 10_000;

async function main(): Promise<void> {
  const server = await createMcpWorkerServer({ input: process.stdin, output: process.stdout });
  let exiting = false;
  const shutdown = async (code: number) => {
    if (exiting) return;
    exiting = true;
    const timer = setTimeout(() => process.exit(code), DISPOSE_TIMEOUT_MS);
    timer.unref();
    try {
      await server.dispose();
    } catch (err) {
      console.error(`[pi-terminal-worker:mcp] 清理失败: ${errorMessage(err)}`);
    }
    process.exit(code);
  };
  server.closed.then(() => shutdown(0));
  process.on("SIGINT", () => void shutdown(0));
  process.on("SIGTERM", () => void shutdown(0));
}

if (isMainModule()) {
  main().catch((err) => {
    console.error(`[pi-terminal-worker:mcp] 启动失败: ${errorMessage(err)}`);
    process.exit(1);
  });
}
