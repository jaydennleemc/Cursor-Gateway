// ============================================================
// 集成测试 v1.6.11: 模拟 Cursor transport + protobuf-es v2 消息类型 + Mock SSE
// 覆盖: 消息提取 / 模型映射 / SSE解析 / oneof包装响应构造 /
//       CmdK编辑协议 / Agent包装响应 / streamStart / BiDi合并 / 透传 / 错误处理 /
//       agent.v1.AgentService/Run 协议(Agents 界面: 心跳/textDelta/thinkingDelta/
//       turnEnded 单次/多轮记忆/空回复兜底/8工具+MCP动态工具循环) /
//       Chat 界面 clientSideToolV2Call 工具循环(BTe 直发 / VEi 三层包装 / MCP)
// ============================================================
"use strict";
const http = require("http");
const fs = require("fs");
const path = require("path");
const { spawnSync } = require("child_process");
const SLOW_ONLY = !!process.env.CM_SLOW_ONLY; // 子进程模式: 只跑 T18/T19(隔离 Node24/Win libuv abort 断言)

const PORT = SLOW_ONLY ? 3998 : 3999; // 子进程用独立端口, 避免与父进程 EADDRINUSE
let lastRequestBody = null;
let lastRequestAuth = null; // 记录上游 Authorization 头 (T59: 旧 inject 保留 baked key)
let sseScript = null; // 可切换的 SSE 输出脚本
let sseQueue = []; // 多轮脚本队列(工具循环测试): 每次上游请求弹出一个
const requestBodies = []; // 记录每次上游请求体
let slowMode = false; // 慢速滴流模式(每块间隔80ms)
let sseHeaderDelay = 0; // 延迟写出响应头(测 Agent 等待上游时的心跳)
let sseErrorStatus = 0; // 非 0 时返回该 HTTP 状态, 不写 SSE

// ---------- protobuf-es v2 消息类型 mock ----------
function camel(s) {
  return s.replace(/_([a-zA-Z])/g, (m, c) => c.toUpperCase());
}

function applyPartial(target, src, T) {
  if (src === undefined || src === null) return target;
  const members = T.fields.byMember();
  for (const m of members) {
    if (m.kind === "oneof") {
      const v = src[m.localName];
      if (v && v.case) {
        let val = v.value;
        const f = m.findField(v.case); // 忠实模拟 v2 initPartial: message 值包装为实例
        if (
          f &&
          f.kind === "message" &&
          val !== null &&
          val !== undefined &&
          !(val instanceof f.T)
        )
          val = new f.T(val);
        target[m.localName] = { case: v.case, value: val };
      }
    } else if (src[m.localName] !== undefined && src[m.localName] !== null) {
      const v = src[m.localName];
      if (m.kind === "message" && !m.repeated) {
        target[m.localName] = v instanceof m.T ? v : new m.T(v);
      } else if (m.kind === "message" && m.repeated) {
        target[m.localName] = v.map((x) => (x instanceof m.T ? x : new m.T(x)));
      } else {
        target[m.localName] = v;
      }
    }
  }
  return target;
}

function makeType(typeName, fieldDefs) {
  const oneofs = {};
  const members = [];
  for (const f of fieldDefs) {
    const info = {
      no: f.no,
      name: f.name,
      localName: camel(f.name),
      kind: f.kind,
      T: f.T,
      V: f.V,
      repeated: !!f.repeated,
      opt: !!f.opt,
    };
    if (f.oneof) {
      if (!oneofs[f.oneof]) {
        const oi = {
          localName: f.oneof,
          kind: "oneof",
          fields: [],
          findField: (n) => oi.fields.find((x) => x.localName === n),
        };
        oneofs[f.oneof] = oi;
        members.push(oi);
      }
      info.oneof = oneofs[f.oneof];
      oneofs[f.oneof].fields.push(info);
    } else {
      members.push(info);
    }
  }
  class T {
    constructor(partial) {
      applyPartial(this, partial, T);
    }
  }
  T.typeName = typeName;
  T.fields = { byMember: (n) => (n ? members.filter((m) => m.localName === n) : members) };
  return T;
}

// 真实 Cursor proto 结构复刻
const ThinkingT = makeType("aiserver.v1.ConversationMessage.Thinking", [
  { no: 1, name: "text", kind: "scalar" },
]);
const SFt = makeType("aiserver.v1.StreamUnifiedChatResponse", [
  { no: 1, name: "text", kind: "scalar" },
  { no: 25, name: "thinking", kind: "message", T: ThinkingT, opt: true },
  { no: 13, name: "tool_call", kind: "scalar", opt: true },
]);
const StreamStartT = makeType("aiserver.v1.StreamStart", [
  { no: 1, name: "padding", kind: "scalar" },
]);

// ---------- google.protobuf well-known 类型手写 mock ----------
// protobuf-es v2 的 Value/Struct 是手写类(非生成): static wrap(json) + typeName 前缀
// runtime 的 isWellKnownJsonT 靠 "google.protobuf." 前缀识别
class ValueT {
  constructor(init) {
    if (init) for (const k of Object.keys(init)) this[k] = init[k];
  }
  static wrap(v) {
    return new ValueT({ jsonValue: v });
  }
  static fromJson(v) {
    return ValueT.wrap(v);
  }
}
ValueT.typeName = "google.protobuf.Value";
class StructT {
  constructor(init) {
    if (init) for (const k of Object.keys(init)) this[k] = init[k];
  }
  static wrap(v) {
    return new StructT({ fields: v });
  }
  static fromJson(v) {
    return StructT.wrap(v);
  }
}
StructT.typeName = "google.protobuf.Struct";

// ---------- Chat 界面 clientSideToolV2 工具通道类型 (v1.6.0) ----------
const St = {
  // aiserver.v1.ClientSideToolV2 枚举(真实值: 逆向 workbench 实证)
  RIPGREP_SEARCH: 3,
  DELETE_FILE: 11,
  RUN_TERMINAL_COMMAND_V2: 15,
  LIST_DIR_V2: 39,
  READ_FILE_V2: 40,
  GLOB_FILE_SEARCH: 42,
  CALL_MCP_TOOL: 49,
  WEB_FETCH: 57,
};
const PatternInfoT = makeType("aiserver.v1.PatternInfo", [
  { no: 1, name: "pattern", kind: "scalar" },
  { no: 2, name: "is_reg_exp", kind: "scalar", opt: true },
  { no: 3, name: "is_case_sensitive", kind: "scalar", opt: true },
]);
const RipgrepSearchParamsT = makeType("aiserver.v1.RipgrepSearchParams", [
  { no: 1, name: "pattern_info", kind: "message", T: PatternInfoT },
]);
const ReadFileV2ParamsT = makeType("aiserver.v1.ReadFileV2Params", [
  { no: 1, name: "target_file", kind: "scalar" },
  { no: 2, name: "offset", kind: "scalar", opt: true },
  { no: 3, name: "limit", kind: "scalar", opt: true },
]);
const ListDirV2ParamsT = makeType("aiserver.v1.ListDirV2Params", [
  { no: 1, name: "target_directory", kind: "scalar" },
]);
const RunTerminalCommandV2ParamsT = makeType(
  "aiserver.v1.RunTerminalCommandV2Params",
  [
    { no: 1, name: "command", kind: "scalar" },
    { no: 2, name: "cwd", kind: "scalar", opt: true },
    { no: 3, name: "require_user_approval", kind: "scalar", opt: true },
  ],
);
const CallMcpToolParamsT = makeType("aiserver.v1.CallMcpToolParams", [
  { no: 1, name: "server", kind: "scalar" },
  { no: 2, name: "tool_name", kind: "scalar" },
  { no: 3, name: "tool_args", kind: "message", T: StructT },
]);
const ClientSideToolV2CallT = makeType("aiserver.v1.ClientSideToolV2Call", [
  { no: 1, name: "tool", kind: "enum", T: St },
  { no: 2, name: "tool_call_id", kind: "scalar" },
  { no: 9, name: "name", kind: "scalar" },
  { no: 10, name: "raw_args", kind: "scalar" },
  {
    no: 4,
    name: "ripgrep_search_params",
    kind: "message",
    T: RipgrepSearchParamsT,
    oneof: "params",
  },
  {
    no: 5,
    name: "read_file_v2_params",
    kind: "message",
    T: ReadFileV2ParamsT,
    oneof: "params",
  },
  {
    no: 6,
    name: "list_dir_v2_params",
    kind: "message",
    T: ListDirV2ParamsT,
    oneof: "params",
  },
  {
    no: 7,
    name: "run_terminal_command_v2_params",
    kind: "message",
    T: RunTerminalCommandV2ParamsT,
    oneof: "params",
  },
  {
    no: 8,
    name: "call_mcp_tool_params",
    kind: "message",
    T: CallMcpToolParamsT,
    oneof: "params",
  },
]);
const ErrorT = makeType("aiserver.v1.ClientSideToolV2Result.Error", [
  { no: 1, name: "message", kind: "scalar" },
]);
const ReadFileV2ResultT = makeType("aiserver.v1.ReadFileV2Result", [
  { no: 1, name: "target_file", kind: "scalar", opt: true },
  { no: 2, name: "content", kind: "scalar" },
]);
const ClientSideToolV2ResultT = makeType("aiserver.v1.ClientSideToolV2Result", [
  { no: 1, name: "tool_call_id", kind: "scalar" },
  { no: 2, name: "error", kind: "message", T: ErrorT, opt: true },
  {
    no: 3,
    name: "read_file_v2_result",
    kind: "message",
    T: ReadFileV2ResultT,
    oneof: "result",
  },
]);

const BTe = makeType("aiserver.v1.StreamUnifiedChatResponseWithTools", [
  {
    no: 1,
    name: "client_side_tool_v2_call",
    kind: "message",
    T: ClientSideToolV2CallT,
    oneof: "response",
  },
  {
    no: 2,
    name: "stream_unified_chat_response",
    kind: "message",
    T: SFt,
    oneof: "response",
  },
  {
    no: 5,
    name: "stream_start",
    kind: "message",
    T: StreamStartT,
    oneof: "response",
  },
]);
const WelcomeT = makeType("aiserver.v1.WelcomeMessage", [
  { no: 1, name: "message", kind: "scalar" },
]);
const VEi = makeType(
  "aiserver.v1.StreamUnifiedChatResponseWithToolsIdempotent",
  [
    { no: 1, name: "server_chunk", kind: "message", T: BTe, oneof: "response" },
    {
      no: 3,
      name: "welcome_message",
      kind: "message",
      T: WelcomeT,
      oneof: "response",
    },
    { no: 4, name: "seqno_ack", kind: "scalar", oneof: "response" },
  ],
);
const EditStartT = makeType("aiserver.v1.StreamCmdKResponse.EditStart", [
  { no: 1, name: "start_line_number", kind: "scalar" },
  { no: 2, name: "edit_id", kind: "scalar" },
  { no: 3, name: "max_end_line_number_exclusive", kind: "scalar", opt: true },
]);
const EditStreamT = makeType("aiserver.v1.StreamCmdKResponse.EditStream", [
  { no: 1, name: "text", kind: "scalar" },
  { no: 2, name: "edit_id", kind: "scalar" },
]);
const EditEndT = makeType("aiserver.v1.StreamCmdKResponse.EditEnd", [
  { no: 1, name: "end_line_number_exclusive", kind: "scalar" },
  { no: 2, name: "edit_id", kind: "scalar" },
]);
const CmdKChatT = makeType("aiserver.v1.StreamCmdKResponse.Chat", [
  { no: 1, name: "text", kind: "scalar" },
]);
const Zyn = makeType("aiserver.v1.StreamCmdKResponse", [
  {
    no: 1,
    name: "edit_start",
    kind: "message",
    T: EditStartT,
    oneof: "response",
  },
  {
    no: 2,
    name: "edit_stream",
    kind: "message",
    T: EditStreamT,
    oneof: "response",
  },
  { no: 3, name: "edit_end", kind: "message", T: EditEndT, oneof: "response" },
  { no: 4, name: "chat", kind: "message", T: CmdKChatT, oneof: "response" },
]);
const Yxs = makeType("aiserver.v1.StreamCmdKResponseContextWrapped", [
  { no: 1, name: "real_response", kind: "message", T: Zyn, oneof: "response" },
  { no: 2, name: "context_status_update", kind: "scalar", oneof: "response" },
]);

// agent.v1 (Cursor Agents 界面) 协议类型复刻 — 与 glass 包实测 dump 的结构一致
const AgentUserMessageT = makeType("agent.v1.UserMessage", [
  { no: 1, name: "text", kind: "scalar" },
]);
const AgentRuleT = makeType("agent.v1.CursorRule", [
  { no: 1, name: "full_path", kind: "scalar" },
  { no: 2, name: "content", kind: "scalar" },
]);
const AgentEnvT = makeType("agent.v1.RequestContextEnv", [
  { no: 1, name: "os_version", kind: "scalar" },
  { no: 2, name: "workspace_paths", kind: "scalar", repeated: true },
  { no: 3, name: "shell", kind: "scalar" },
  { no: 10, name: "time_zone", kind: "scalar" },
  { no: 11, name: "project_folder", kind: "scalar" },
  { no: 12, name: "terminals_folder", kind: "scalar" },
]);
const AgentRepoInfoT = makeType("agent.v1.RepositoryIndexingInfo", [
  { no: 1, name: "relative_workspace_path", kind: "scalar" },
  { no: 2, name: "remote_urls", kind: "scalar", repeated: true },
  { no: 4, name: "repo_name", kind: "scalar" },
  { no: 5, name: "repo_owner", kind: "scalar" },
]);
const AgentLayoutFileT = makeType("agent.v1.LsFileTreeNode", [
  { no: 1, name: "abs_path", kind: "scalar" },
]);
const AgentLayoutNodeT = makeType("agent.v1.LsDirectoryTreeNode", [
  { no: 1, name: "abs_path", kind: "scalar" },
  {
    no: 3,
    name: "children_files",
    kind: "message",
    T: AgentLayoutFileT,
    repeated: true,
  },
  { no: 6, name: "num_files", kind: "scalar" },
]);
const AgentMcpInstructionT = makeType("agent.v1.McpInstructions", [
  { no: 1, name: "server_name", kind: "scalar" },
  { no: 2, name: "instructions", kind: "scalar" },
]);
const AgentToolT = makeType("agent.v1.Tool", [
  { no: 1, name: "name", kind: "scalar" },
  { no: 2, name: "description", kind: "scalar" },
  { no: 3, name: "provider_identifier", kind: "scalar" },
  { no: 4, name: "tool_name", kind: "scalar" },
  { no: 5, name: "input_schema_json", kind: "scalar" },
]);
const AgentRequestContextT = makeType("agent.v1.RequestContext", [
  { no: 2, name: "rules", kind: "message", T: AgentRuleT, repeated: true },
  { no: 4, name: "env", kind: "message", T: AgentEnvT },
  {
    no: 6,
    name: "repository_info",
    kind: "message",
    T: AgentRepoInfoT,
    repeated: true,
  },
  {
    no: 8,
    name: "mcp_instructions",
    kind: "message",
    T: AgentMcpInstructionT,
    repeated: true,
  },
  { no: 9, name: "tools", kind: "message", T: AgentToolT, repeated: true },
  {
    no: 13,
    name: "project_layouts",
    kind: "message",
    T: AgentLayoutNodeT,
    repeated: true,
  },
]);
// 真实结构(3.16.17 E2E dump 实证): requestContext 嵌在 UserMessageAction 层
// (action.userMessageAction.requestContext), 而非顶层 runRequest.requestContext;
// RunRequest.action 是 message 字段(Action 类型), Action 内部才有 "action" oneof
const AgentUserMessageActionT = makeType("agent.v1.UserMessageAction", [
  { no: 1, name: "user_message", kind: "message", T: AgentUserMessageT },
  { no: 2, name: "request_context", kind: "message", T: AgentRequestContextT },
]);
const AgentActionT = makeType("agent.v1.Action", [
  {
    no: 1,
    name: "user_message_action",
    kind: "message",
    T: AgentUserMessageActionT,
    oneof: "action",
  },
]);
const AgentRunRequestT = makeType("agent.v1.RunRequest", [
  { no: 1, name: "conversation_id", kind: "scalar" },
  { no: 2, name: "action", kind: "message", T: AgentActionT },
  { no: 3, name: "custom_system_prompt", kind: "scalar" },
  { no: 4, name: "request_context", kind: "message", T: AgentRequestContextT },
]);
// 工具调用往返类型 (v1.5)
const ReadToolArgsT = makeType("agent.v1.ReadToolArgs", [
  { no: 1, name: "path", kind: "scalar" },
  { no: 2, name: "offset", kind: "scalar", opt: true },
  { no: 3, name: "limit", kind: "scalar", opt: true },
]);
const ReadFileResultT = makeType("agent.v1.ReadFileResult", [
  { no: 1, name: "content", kind: "scalar" },
]);
const ReadToolCallT = makeType("agent.v1.ReadToolCall", [
  { no: 1, name: "args", kind: "message", T: ReadToolArgsT },
  { no: 2, name: "result", kind: "message", T: ReadFileResultT },
]);
// write_file / MCP 工具往返类型 (v1.6.0; UI 层与 exec 通道字段名不同:
// EditToolCall.args 用 stream_content, WriteArgs 用 file_text)
const WriteArgsT = makeType("agent.v1.WriteArgs", [
  { no: 1, name: "path", kind: "scalar" },
  { no: 2, name: "file_text", kind: "scalar" },
  { no: 3, name: "tool_call_id", kind: "scalar" },
]);
const EditArgsT = makeType("agent.v1.EditArgs", [
  { no: 1, name: "path", kind: "scalar" },
  { no: 2, name: "stream_content", kind: "scalar" },
]);
const WriteResultT = makeType("agent.v1.WriteResult", [
  { no: 1, name: "message", kind: "scalar" },
]);
// 真实 Cursor: EditToolCall.result 是 EditResult(success oneof), 不是 exec 的 WriteResult
const EditSuccessT = makeType("agent.v1.EditSuccess", [
  { no: 1, name: "path", kind: "scalar" },
  { no: 7, name: "after_full_file_content", kind: "scalar" },
  { no: 8, name: "message", kind: "scalar", opt: true },
]);
const EditResultT = makeType("agent.v1.EditResult", [
  { no: 1, name: "success", kind: "message", T: EditSuccessT, oneof: "result" },
]);
const EditToolCallT = makeType("agent.v1.EditToolCall", [
  { no: 1, name: "args", kind: "message", T: EditArgsT },
  { no: 2, name: "result", kind: "message", T: EditResultT },
]);
const McpArgsT = makeType("agent.v1.McpArgs", [
  { no: 1, name: "name", kind: "scalar" },
  { no: 2, name: "args", kind: "map", V: { T: ValueT } }, // map<string, google.protobuf.Value>
  { no: 3, name: "tool_call_id", kind: "scalar" },
  { no: 4, name: "provider_identifier", kind: "scalar" },
  { no: 5, name: "tool_name", kind: "scalar" },
]);
const McpResultT = makeType("agent.v1.McpResult", [
  { no: 1, name: "content", kind: "scalar" },
]);
const McpToolCallT = makeType("agent.v1.McpToolCall", [
  { no: 1, name: "args", kind: "message", T: McpArgsT },
  { no: 2, name: "result", kind: "message", T: McpResultT },
]);
// shell 工具往返类型 (v1.6.17: ShellArgs.parsing_result 是 Cursor 3.24
// LocalShellExecutor 的硬性前置条件, 缺失时直接返回 spawnError)
const ShellCommandT = makeType("agent.v1.ShellCommand", [
  { no: 1, name: "full_text", kind: "scalar" },
  { no: 2, name: "args", kind: "scalar", repeated: true },
]);
const ShellCommandParsingResultT = makeType(
  "agent.v1.ShellCommandParsingResult",
  [
    { no: 1, name: "command", kind: "message", T: ShellCommandT },
    { no: 2, name: "has_redirects", kind: "scalar" },
    { no: 3, name: "has_command_substitution", kind: "scalar" },
  ],
);
const ShellArgsT = makeType("agent.v1.ShellArgs", [
  { no: 1, name: "command", kind: "scalar" },
  { no: 2, name: "working_directory", kind: "scalar", opt: true },
  { no: 3, name: "timeout", kind: "scalar", opt: true },
  { no: 4, name: "tool_call_id", kind: "scalar" },
  {
    no: 8,
    name: "parsing_result",
    kind: "message",
    T: ShellCommandParsingResultT,
  },
  { no: 12, name: "skip_approval", kind: "scalar", opt: true },
  { no: 21, name: "conversation_id", kind: "scalar", opt: true },
]);
const ShellSuccessT = makeType("agent.v1.ShellSuccess", [
  { no: 1, name: "command", kind: "scalar" },
  { no: 2, name: "working_directory", kind: "scalar" },
  { no: 3, name: "exit_code", kind: "scalar" },
  { no: 4, name: "signal", kind: "scalar" },
  { no: 5, name: "stdout", kind: "scalar" },
  { no: 6, name: "stderr", kind: "scalar" },
]);
const ShellFailureT = makeType("agent.v1.ShellFailure", [
  { no: 1, name: "command", kind: "scalar" },
  { no: 2, name: "working_directory", kind: "scalar" },
  { no: 3, name: "exit_code", kind: "scalar" },
  { no: 4, name: "signal", kind: "scalar" },
  { no: 5, name: "stdout", kind: "scalar" },
  { no: 6, name: "stderr", kind: "scalar" },
  { no: 7, name: "error", kind: "scalar" },
]);
const ShellResultT = makeType("agent.v1.ShellResult", [
  {
    no: 1,
    name: "shell_success",
    kind: "message",
    T: ShellSuccessT,
    oneof: "result",
  },
  {
    no: 2,
    name: "shell_failure",
    kind: "message",
    T: ShellFailureT,
    oneof: "result",
  },
]);
const ShellToolCallT = makeType("agent.v1.ShellToolCall", [
  { no: 1, name: "args", kind: "message", T: ShellArgsT },
  { no: 2, name: "result", kind: "message", T: ShellResultT },
]);
const AgentToolCallT = makeType("agent.v1.ToolCall", [
  {
    no: 8,
    name: "read_tool_call",
    kind: "message",
    T: ReadToolCallT,
    oneof: "tool",
  },
  {
    no: 12,
    name: "edit_tool_call",
    kind: "message",
    T: EditToolCallT,
    oneof: "tool",
  },
  {
    no: 15,
    name: "mcp_tool_call",
    kind: "message",
    T: McpToolCallT,
    oneof: "tool",
  },
  {
    no: 14,
    name: "shell_tool_call",
    kind: "message",
    T: ShellToolCallT,
    oneof: "tool",
  },
]);
const ToolCallStartedT = makeType("agent.v1.ToolCallStartedUpdate", [
  { no: 1, name: "call_id", kind: "scalar" },
  { no: 2, name: "tool_call", kind: "message", T: AgentToolCallT },
]);
const ToolCallCompletedT = makeType("agent.v1.ToolCallCompletedUpdate", [
  { no: 1, name: "call_id", kind: "scalar" },
  { no: 2, name: "tool_call", kind: "message", T: AgentToolCallT },
]);
const ExecClientMessageT = makeType("agent.v1.ExecClientMessage", [
  { no: 1, name: "id", kind: "scalar" },
  { no: 15, name: "exec_id", kind: "scalar" },
  {
    no: 7,
    name: "read_result",
    kind: "message",
    T: ReadFileResultT,
    oneof: "message",
  },
  {
    no: 3,
    name: "write_result",
    kind: "message",
    T: WriteResultT,
    oneof: "message",
  },
  {
    no: 11,
    name: "mcp_result",
    kind: "message",
    T: McpResultT,
    oneof: "message",
  },
  {
    no: 2,
    name: "shell_result",
    kind: "message",
    T: ShellResultT,
    oneof: "message",
  },
]);
// ExecServerMessage — 真正驱动客户端执行工具的指令通道(v1.5.1 三段式协议)
const ReadArgsT = makeType("agent.v1.ReadArgs", [
  { no: 1, name: "path", kind: "scalar" },
  { no: 2, name: "tool_call_id", kind: "scalar" },
  { no: 4, name: "offset", kind: "scalar", opt: true },
  { no: 5, name: "limit", kind: "scalar", opt: true },
]);
const GrepArgsT = makeType("agent.v1.GrepArgs", [
  { no: 1, name: "pattern", kind: "scalar" },
  { no: 2, name: "path", kind: "scalar", opt: true },
  { no: 3, name: "glob", kind: "scalar", opt: true },
  { no: 4, name: "output_mode", kind: "scalar", opt: true },
  { no: 5, name: "context_before", kind: "scalar", opt: true },
  { no: 6, name: "context_after", kind: "scalar", opt: true },
]);
const LsArgsT = makeType("agent.v1.LsArgs", [
  { no: 1, name: "path", kind: "scalar" },
  { no: 3, name: "tool_call_id", kind: "scalar" },
]);
const ExecServerMessageT = makeType("agent.v1.ExecServerMessage", [
  { no: 1, name: "id", kind: "scalar" },
  { no: 15, name: "exec_id", kind: "scalar" },
  { no: 7, name: "read_args", kind: "message", T: ReadArgsT, oneof: "message" },
  { no: 5, name: "grep_args", kind: "message", T: GrepArgsT, oneof: "message" },
  { no: 8, name: "ls_args", kind: "message", T: LsArgsT, oneof: "message" },
  {
    no: 3,
    name: "write_args",
    kind: "message",
    T: WriteArgsT,
    oneof: "message",
  },
  { no: 11, name: "mcp_args", kind: "message", T: McpArgsT, oneof: "message" },
  {
    no: 2,
    name: "shell_args",
    kind: "message",
    T: ShellArgsT,
    oneof: "message",
  },
]);
const AgentClientMsgT = makeType("agent.v1.AgentClientMessage", [
  {
    no: 1,
    name: "run_request",
    kind: "message",
    T: AgentRunRequestT,
    oneof: "message",
  },
  {
    no: 2,
    name: "exec_client_message",
    kind: "message",
    T: ExecClientMessageT,
    oneof: "message",
  },
]);
const AgentHeartbeatT = makeType("agent.v1.Heartbeat", [
  { no: 1, name: "padding", kind: "scalar" },
]);
const AgentThinkingDeltaT = makeType("agent.v1.ThinkingDeltaUpdate", [
  { no: 1, name: "text", kind: "scalar" },
]);
const AgentTextDeltaT = makeType("agent.v1.TextDeltaUpdate", [
  { no: 1, name: "text", kind: "scalar" },
]);
const AgentTurnEndedT = makeType("agent.v1.TurnEndedUpdate", [
  { no: 1, name: "reason", kind: "scalar" },
]);
const AgentInteractionT = makeType("agent.v1.Interaction", [
  {
    no: 1,
    name: "heartbeat",
    kind: "message",
    T: AgentHeartbeatT,
    oneof: "message",
  },
  {
    no: 2,
    name: "thinking_delta",
    kind: "message",
    T: AgentThinkingDeltaT,
    oneof: "message",
  },
  {
    no: 3,
    name: "text_delta",
    kind: "message",
    T: AgentTextDeltaT,
    oneof: "message",
  },
  {
    no: 4,
    name: "turn_ended",
    kind: "message",
    T: AgentTurnEndedT,
    oneof: "message",
  },
  {
    no: 5,
    name: "tool_call_started",
    kind: "message",
    T: ToolCallStartedT,
    oneof: "message",
  },
  {
    no: 6,
    name: "tool_call_completed",
    kind: "message",
    T: ToolCallCompletedT,
    oneof: "message",
  },
]);
const AgentServerMsgT = makeType("agent.v1.AgentServerMessage", [
  {
    no: 1,
    name: "interaction_update",
    kind: "message",
    T: AgentInteractionT,
    oneof: "message",
  },
  {
    no: 2,
    name: "exec_server_message",
    kind: "message",
    T: ExecServerMessageT,
    oneof: "message",
  },
]);

function sseDataLine(s) {
  if (s && s.response) return `data: ${JSON.stringify(s.response)}\n\n`;
  const ch = {};
  if (Object.prototype.hasOwnProperty.call(s, "delta")) ch.delta = s.delta;
  if (s.message) ch.message = s.message;
  if (s.finish) ch.finish_reason = s.finish;
  return `data: ${JSON.stringify({ choices: [ch] })}\n\n`;
}

let responsesOnly = false;
// ---------- Cursor 3.32.24 实证形状 (renderer bundle 逆向, 2026-12 审计) ----------
// 证据来源: /Applications/Cursor.app/Contents/Resources/app/out/vs/workbench/
//   workbench.desktop.main.js 与 workbench.glass.main.js (两者 proto 一致)。
// 与上方旧 mock 的关键差异 (旧 mock 保留, 向后兼容测试仍用旧形状):
//   1. InteractionUpdate 真实字段号: text_delta=1 / tool_call_started=2 /
//      tool_call_completed=3 / thinking_delta=4 / heartbeat=13 / turn_ended=14;
//      新增 tool_call_delta=15、shell_output_delta=12 等 runtime 不认识的 case。
//   2. "shell-tool-call-delta" 不是 interactionUpdate 的直接 case:
//      toolCallDelta(ToolCallDeltaUpdate{call_id,tool_call_delta,model_call_id})
//      → ToolCallDelta.oneof delta{shell_tool_call_delta=1,task=2,edit=3,replace_env=4}
//      → ShellToolCallDelta.oneof delta{stdout=1{content},stderr=2{content}}。
//   3. ShellCommandParsingResult 重塑: parsing_failed=1, executable_commands=2,
//      has_redirects=3, has_command_substitution=4, all_redirects_are_dev_null=5,
//      redirects=6 —— 没有 command 字段 (3.24 旧形状 command=1, 见上方旧 mock)。
//      原生 shellCommandAction 路径直接发空 new ShellCommandParsingResult;
//      消费方只查 !parsingFailed, executableCommands 为空时回退 command 字符串。
//   4. ShellArgs 扩到 26 字段 (sandbox/is_background/skip_approval/description/...),
//      parsing_result 仍为 no:8。下方只编码已抽取的标量字段; message 字段
//      9/16/18/19/20 (sandbox/classifier/output_notification/smart_mode/hook) 形状未抽取。
//   5. ExecServerMessage: shell_args=2 / write_args=3 / read_args=7 / mcp_args=11 不变,
//      新增 shell_stream_args=14 (同 ShellArgs 类型)、redacted_read_args=29、
//      background_shell_spawn_args=16 等。exec 消费 case 未改名 → 映射不动。
//   6. ToolCall oneof: shell_tool_call=1 (旧 mock 为 14), read=8/edit=12/mcp=15 不变。
//   7. ShellResult oneof case 名为 success/failure (旧 mock 为 shell_success/shell_failure);
//      timeout/rejected/spawn_error/permission_denied 等新 case 形状未抽取, 不编码。
//   8. AgentClientMessage 新增 interaction_response=6 / exec_client_control_message=5
//      等 case (内层形状未抽取, 用空类型占位) —— 供 unknown-case 容忍测试。
// 注意: 3.32 extensionHostProcess.js 已移除 agent.v1 Run/exec proto 全集
// (改为 $localAgentSendInteractionUpdate 代理), 完整 proto 只在 renderer;
// runtime 按 localName 内省而非字段号, 两种进程序列均适用 (T60/T61/T62 证明)。
const ShellExecCommandArg332T = makeType(
  "agent.v1.ShellCommandParsingResult.ExecutableCommandArg",
  [
    { no: 1, name: "type", kind: "scalar" },
    { no: 2, name: "value", kind: "scalar" },
  ],
);
const ShellExecCommand332T = makeType(
  "agent.v1.ShellCommandParsingResult.ExecutableCommand",
  [
    { no: 1, name: "name", kind: "scalar" },
    {
      no: 2,
      name: "args",
      kind: "message",
      T: ShellExecCommandArg332T,
      repeated: true,
    },
    { no: 3, name: "full_text", kind: "scalar" },
  ],
);
const ShellRedirect332T = makeType(
  "agent.v1.ShellCommandParsingResult.Redirect",
  [
    { no: 1, name: "operator", kind: "scalar" },
    { no: 2, name: "destination_fds", kind: "scalar", repeated: true },
    { no: 3, name: "target_node_type", kind: "scalar" },
    { no: 4, name: "target_text", kind: "scalar", opt: true },
  ],
);
const ShellCommandParsingResult332T = makeType(
  "agent.v1.ShellCommandParsingResult",
  [
    { no: 1, name: "parsing_failed", kind: "scalar" },
    {
      no: 2,
      name: "executable_commands",
      kind: "message",
      T: ShellExecCommand332T,
      repeated: true,
    },
    { no: 3, name: "has_redirects", kind: "scalar" },
    { no: 4, name: "has_command_substitution", kind: "scalar" },
    { no: 5, name: "all_redirects_are_dev_null", kind: "scalar", opt: true },
    {
      no: 6,
      name: "redirects",
      kind: "message",
      T: ShellRedirect332T,
      repeated: true,
    },
  ],
);
const ShellArgs332T = makeType("agent.v1.ShellArgs", [
  { no: 1, name: "command", kind: "scalar" },
  { no: 2, name: "working_directory", kind: "scalar" },
  { no: 3, name: "timeout", kind: "scalar" },
  { no: 4, name: "tool_call_id", kind: "scalar" },
  { no: 5, name: "simple_commands", kind: "scalar", repeated: true },
  { no: 6, name: "has_input_redirect", kind: "scalar" },
  { no: 7, name: "has_output_redirect", kind: "scalar" },
  {
    no: 8,
    name: "parsing_result",
    kind: "message",
    T: ShellCommandParsingResult332T,
  },
  { no: 10, name: "file_output_threshold_bytes", kind: "scalar", opt: true },
  { no: 11, name: "is_background", kind: "scalar" },
  { no: 12, name: "skip_approval", kind: "scalar" },
  { no: 14, name: "hard_timeout", kind: "scalar", opt: true },
  { no: 15, name: "description", kind: "scalar", opt: true },
  { no: 17, name: "close_stdin", kind: "scalar" },
  { no: 21, name: "conversation_id", kind: "scalar", opt: true },
  { no: 22, name: "admin_command_denylist", kind: "scalar", repeated: true },
  { no: 23, name: "request_id", kind: "scalar", opt: true },
  { no: 24, name: "secret_scope_id", kind: "scalar", opt: true },
  { no: 25, name: "smart_mode_classifier_allowed", kind: "scalar" },
  { no: 26, name: "desktop_lease_actor_id", kind: "scalar", opt: true },
]);
const ShellResult332T = makeType("agent.v1.ShellResult", [
  { no: 1, name: "success", kind: "message", T: ShellSuccessT, oneof: "result" },
  { no: 2, name: "failure", kind: "message", T: ShellFailureT, oneof: "result" },
]);
const ShellToolCall332T = makeType("agent.v1.ShellToolCall", [
  { no: 1, name: "args", kind: "message", T: ShellArgs332T },
  { no: 2, name: "result", kind: "message", T: ShellResult332T },
]);
const AgentToolCall332T = makeType("agent.v1.ToolCall", [
  {
    no: 1,
    name: "shell_tool_call",
    kind: "message",
    T: ShellToolCall332T,
    oneof: "tool",
  },
  {
    no: 8,
    name: "read_tool_call",
    kind: "message",
    T: ReadToolCallT,
    oneof: "tool",
  },
  {
    no: 12,
    name: "edit_tool_call",
    kind: "message",
    T: EditToolCallT,
    oneof: "tool",
  },
  {
    no: 15,
    name: "mcp_tool_call",
    kind: "message",
    T: McpToolCallT,
    oneof: "tool",
  },
]);
const ToolCallStarted332T = makeType("agent.v1.ToolCallStartedUpdate", [
  { no: 1, name: "call_id", kind: "scalar" },
  { no: 2, name: "tool_call", kind: "message", T: AgentToolCall332T },
  { no: 3, name: "model_call_id", kind: "scalar" },
]);
const ToolCallCompleted332T = makeType("agent.v1.ToolCallCompletedUpdate", [
  { no: 1, name: "call_id", kind: "scalar" },
  { no: 2, name: "tool_call", kind: "message", T: AgentToolCall332T },
  { no: 3, name: "model_call_id", kind: "scalar" },
]);
const ShellStdoutDelta332T = makeType("agent.v1.ShellToolCallStdoutDelta", [
  { no: 1, name: "content", kind: "scalar" },
]);
const ShellStderrDelta332T = makeType("agent.v1.ShellToolCallStderrDelta", [
  { no: 1, name: "content", kind: "scalar" },
]);
const ShellToolCallDelta332T = makeType("agent.v1.ShellToolCallDelta", [
  {
    no: 1,
    name: "stdout",
    kind: "message",
    T: ShellStdoutDelta332T,
    oneof: "delta",
  },
  {
    no: 2,
    name: "stderr",
    kind: "message",
    T: ShellStderrDelta332T,
    oneof: "delta",
  },
]);
// ToolCallDelta.oneof delta 还有 task=2 / edit=3 / replace_env=4, 内层形状未抽取
const ToolCallDelta332T = makeType("agent.v1.ToolCallDelta", [
  {
    no: 1,
    name: "shell_tool_call_delta",
    kind: "message",
    T: ShellToolCallDelta332T,
    oneof: "delta",
  },
]);
const ToolCallDeltaUpdate332T = makeType("agent.v1.ToolCallDeltaUpdate", [
  { no: 1, name: "call_id", kind: "scalar" },
  { no: 2, name: "tool_call_delta", kind: "message", T: ToolCallDelta332T },
  { no: 3, name: "model_call_id", kind: "scalar" },
]);
// ShellOutputDeltaUpdate.oneof event{stdout,stderr,exit,start}; 内层 chunk 形状近似
const ShellOutputDeltaUpdate332T = makeType("agent.v1.ShellOutputDeltaUpdate", [
  {
    no: 1,
    name: "stdout",
    kind: "message",
    T: ShellStdoutDelta332T,
    oneof: "event",
  },
  {
    no: 2,
    name: "stderr",
    kind: "message",
    T: ShellStderrDelta332T,
    oneof: "event",
  },
]);
const AgentInteraction332T = makeType("agent.v1.InteractionUpdate", [
  {
    no: 1,
    name: "text_delta",
    kind: "message",
    T: AgentTextDeltaT,
    oneof: "message",
  },
  {
    no: 2,
    name: "tool_call_started",
    kind: "message",
    T: ToolCallStarted332T,
    oneof: "message",
  },
  {
    no: 3,
    name: "tool_call_completed",
    kind: "message",
    T: ToolCallCompleted332T,
    oneof: "message",
  },
  {
    no: 4,
    name: "thinking_delta",
    kind: "message",
    T: AgentThinkingDeltaT,
    oneof: "message",
  },
  {
    no: 12,
    name: "shell_output_delta",
    kind: "message",
    T: ShellOutputDeltaUpdate332T,
    oneof: "message",
  },
  {
    no: 13,
    name: "heartbeat",
    kind: "message",
    T: AgentHeartbeatT,
    oneof: "message",
  },
  {
    no: 14,
    name: "turn_ended",
    kind: "message",
    T: AgentTurnEndedT,
    oneof: "message",
  },
  {
    no: 15,
    name: "tool_call_delta",
    kind: "message",
    T: ToolCallDeltaUpdate332T,
    oneof: "message",
  },
]);
const ExecServerMessage332T = makeType("agent.v1.ExecServerMessage", [
  { no: 1, name: "id", kind: "scalar" },
  { no: 15, name: "exec_id", kind: "scalar" },
  { no: 2, name: "shell_args", kind: "message", T: ShellArgs332T, oneof: "message" },
  {
    no: 3,
    name: "write_args",
    kind: "message",
    T: WriteArgsT,
    oneof: "message",
  },
  { no: 7, name: "read_args", kind: "message", T: ReadArgsT, oneof: "message" },
  { no: 11, name: "mcp_args", kind: "message", T: McpArgsT, oneof: "message" },
  {
    no: 14,
    name: "shell_stream_args",
    kind: "message",
    T: ShellArgs332T,
    oneof: "message",
  },
  {
    no: 29,
    name: "redacted_read_args",
    kind: "message",
    T: ReadArgsT,
    oneof: "message",
  },
]);
const AgentServerMsg332T = makeType("agent.v1.AgentServerMessage", [
  {
    no: 1,
    name: "interaction_update",
    kind: "message",
    T: AgentInteraction332T,
    oneof: "message",
  },
  {
    no: 2,
    name: "exec_server_message",
    kind: "message",
    T: ExecServerMessage332T,
    oneof: "message",
  },
]);
const ExecClientMessage332T = makeType("agent.v1.ExecClientMessage", [
  { no: 1, name: "id", kind: "scalar" },
  { no: 15, name: "exec_id", kind: "scalar" },
  {
    no: 2,
    name: "shell_result",
    kind: "message",
    T: ShellResult332T,
    oneof: "message",
  },
  {
    no: 3,
    name: "write_result",
    kind: "message",
    T: WriteResultT,
    oneof: "message",
  },
  {
    no: 7,
    name: "read_result",
    kind: "message",
    T: ReadFileResultT,
    oneof: "message",
  },
  {
    no: 11,
    name: "mcp_result",
    kind: "message",
    T: McpResultT,
    oneof: "message",
  },
]);
// interaction_response / exec_client_control_message 内层形状未抽取, 空类型占位
const InteractionResponse332T = makeType("agent.v1.InteractionResponse", []);
const ExecClientControl332T = makeType("agent.v1.ExecClientControlMessage", []);
const AgentClientMsg332T = makeType("agent.v1.AgentClientMessage", [
  {
    no: 1,
    name: "run_request",
    kind: "message",
    T: AgentRunRequestT,
    oneof: "message",
  },
  {
    no: 2,
    name: "exec_client_message",
    kind: "message",
    T: ExecClientMessage332T,
    oneof: "message",
  },
  {
    no: 5,
    name: "exec_client_control_message",
    kind: "message",
    T: ExecClientControl332T,
    oneof: "message",
  },
  {
    no: 6,
    name: "interaction_response",
    kind: "message",
    T: InteractionResponse332T,
    oneof: "message",
  },
]);

// ---------- Mock OpenAI 兼容 SSE 服务器 ----------
const liveRes = new Set(); // 跟踪活跃响应, 退出前销毁避免 libuv 断言
const server = http.createServer((req, res) => {
  liveRes.add(res);
  res.on("close", () => liveRes.delete(res));
  if (
    req.method === "POST" &&
    req.url.endsWith("/chat/completions") &&
    responsesOnly
  ) {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      try {
        lastRequestBody = JSON.parse(body);
        requestBodies.push(lastRequestBody);
      } catch (e) {
        /* noop */
      }
      res.writeHead(404, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          error: {
            message:
              "This model is only supported in v1/responses and not in v1/chat/completions.",
          },
        }),
      );
    });
    return;
  }
  if (
    req.method === "POST" &&
    (req.url.endsWith("/chat/completions") || req.url.endsWith("/responses"))
  ) {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", async () => {
      lastRequestBody = JSON.parse(body);
      lastRequestAuth = req.headers.authorization || null;
      requestBodies.push(lastRequestBody);
      const script = sseQueue.length
        ? sseQueue.shift()
        : sseScript || [
            { delta: { content: "你好" } },
            { delta: { content: "，我是" } },
            { delta: { content: "DeepSeek" } },
          ];
      if (sseHeaderDelay) {
        const d = sseHeaderDelay;
        sseHeaderDelay = 0;
        await new Promise((rs) => setTimeout(rs, d));
      }
      if (sseErrorStatus) {
        const st = sseErrorStatus;
        sseErrorStatus = 0;
        res.writeHead(st, { "content-type": "application/json" });
        res.end('{"error":{"message":"upstream-500"}}');
        return;
      }
      res.writeHead(200, { "content-type": "text/event-stream" });
      if (slowMode) {
        (async () => {
          for (const s of script) {
            if (res.destroyed || res.writableEnded) return; // 客户端abort后停止写入, 避免write-after-abort
            try {
              res.write(sseDataLine(s));
            } catch (e) {
              return;
            }
            await new Promise((r2) => setTimeout(r2, 80));
          }
          if (res.destroyed || res.writableEnded) return;
          try {
            res.write("data: [DONE]\n\n");
            res.end();
          } catch (e) {
            /* noop */
          }
        })();
        return;
      }
      for (const s of script) res.write(sseDataLine(s));
      res.write("data: [DONE]\n\n");
      res.end();
    });
    return;
  }
  res.writeHead(404);
  res.end("not found");
});

server.listen(PORT, "127.0.0.1", async () => {
  console.log(`[mock] listening on ${PORT}`);
  let pass = 0,
    fail = 0;
  function T(name, ok, extra) {
    if (ok) {
      pass++;
      console.log(`[PASS] ${name}`);
    } else {
      fail++;
      console.log(`[FAIL] ${name}${extra ? " | " + extra : ""}`);
    }
  }
  try {
    await runTests(T);
  } catch (e) {
    console.error("[ERROR]", e);
    process.exitCode = 1;
  } finally {
    if (SLOW_ONLY) {
      // 子进程: 打印完立即硬退, 规避 libuv 拆除断言(父进程按 stdout 判定, 不看退出码)
      console.log(`\n===== slow-child: ${pass} passed, ${fail} failed =====`);
      process.exit(fail > 0 ? 1 : 0);
    }
    console.log(`\n===== ${pass} passed, ${fail} failed =====`);
    try {
      server.close();
    } catch (e) {
      /* noop */
    } // 父进程无 aborted 连接, close 安全且必要(否则挂起)
    process.exitCode = fail > 0 ? 1 : 0;
  }
});

async function collect(stream) {
  const out = [];
  for await (const m of stream) out.push(m);
  return out;
}

async function runTests(T) {
  if (SLOW_ONLY) {
    // ---- 子进程模式: 仅 T18/T19 ----
    const cfgSlow = {
      enabled: true,
      baseUrl: `http://127.0.0.1:${PORT}/v1`,
      apiKey: "sk-test-key",
      defaultModel: "deepseek-v4-flash",
      modelMapping: { "*": "deepseek-v4-flash" },
      interceptMethods: ["aiserver.v1.ChatService/StreamUnifiedChat"],
      extraHeaders: {},
    };
    const srcSlow = fs
      .readFileSync(path.join(__dirname, "cm-runtime.js"), "utf8")
      .replace("__CM_CONFIG_PLACEHOLDER__", JSON.stringify(cfgSlow));
    new Function(srcSlow)();
    const cmS = globalThis.__CURSOR_CM__;
    const svcChatS = { typeName: "aiserver.v1.ChatService" };
    const mUnifiedS = { name: "StreamUnifiedChat", O: SFt, kind: 1 };
    const origS = {
      unary: async () => ({ stream: false, message: {} }),
      stream: async () => {
        async function* o() {
          yield "ORIG";
        }
        return {
          stream: true,
          message: o(),
          header: new Headers(),
          trailer: new Headers(),
        };
      },
    };
    const wS = cmS.wrap(origS);
    const chatReqS = {
      conversation: [{ type: 1, text: "hi" }],
      modelDetails: { modelName: "gpt-4" },
    };
    const one = (m) =>
      (async function* () {
        yield m;
      })();

    sseScript = [
      { delta: { content: "a1" } },
      { delta: { content: "a2" } },
      { delta: { content: "a3" } },
    ];
    slowMode = true;
    try {
      const er = await wS.stream(
        svcChatS,
        mUnifiedS,
        null,
        null,
        {},
        one(chatReqS),
      );
      const iter = er.message[Symbol.asyncIterator]();
      await iter.next();
      const t0 = Date.now();
      await iter.return();
      T("T18 提前return清理(及时终止)", Date.now() - t0 < 2000);
    } catch (e) {
      T("T18 提前return清理(及时终止)", false, e.message);
    }

    sseScript = [
      { delta: { content: "b1" } },
      { delta: { content: "b2" } },
      { delta: { content: "b3" } },
    ];
    try {
      const ac = new AbortController();
      const ar = await wS.stream(
        svcChatS,
        mUnifiedS,
        ac.signal,
        null,
        {},
        one(chatReqS),
      );
      const it19 = ar.message[Symbol.asyncIterator]();
      await it19.next();
      ac.abort();
      let abortErr = null;
      try {
        while (!(await it19.next()).done) {
          /* drain */
        }
      } catch (e) {
        abortErr = e;
      }
      T(
        "T19 abort→AbortError传播",
        abortErr !== null && /abort/i.test(abortErr.name + abortErr.message),
      );
    } catch (e) {
      T("T19 abort→AbortError传播", false, e.message);
    }
    slowMode = false;
    return;
  }

  const cfg = {
    enabled: true,
    baseUrl: `http://127.0.0.1:${PORT}/v1`,
    apiKey: "sk-test-key",
    defaultModel: "deepseek-v4-flash",
    modelMapping: { "*": "deepseek-v4-flash", "gpt-4": "deepseek-v4-pro" },
    interceptMethods: [
      "aiserver.v1.ChatService/StreamUnifiedChat",
      "aiserver.v1.ChatService/StreamUnifiedChatWithTools",
      "aiserver.v1.ChatService/StreamUnifiedChatWithToolsIdempotent",
      "aiserver.v1.CmdKService/StreamCmdK",
      "agent.v1.AgentService/Run",
    ],
    extraHeaders: {},
  };

  const runtimeSrc = fs
    .readFileSync(path.join(__dirname, "cm-runtime.js"), "utf8")
    .replace("__CM_CONFIG_PLACEHOLDER__", JSON.stringify(cfg));
  new Function(runtimeSrc)();
  const cm = globalThis.__CURSOR_CM__;
  const bannerVer = (runtimeSrc.match(
    /Cursor Custom Models Runtime v([0-9.]+)/,
  ) || [])[1];
  T(
    "T1 runtime active",
    cm.active === true &&
      /^\d+\.\d+\.\d+$/.test(String(cm.version)) &&
      bannerVer === String(cm.version),
    "version=" + cm.version + " banner=" + bannerVer,
  );

  const svcChat = { typeName: "aiserver.v1.ChatService" };
  const svcCmdK = { typeName: "aiserver.v1.CmdKService" };
  const svcOther = { typeName: "aiserver.v1.AuthService" };
  const mUnified = { name: "StreamUnifiedChat", O: SFt, kind: 1 };
  const mWithTools = { name: "StreamUnifiedChatWithTools", O: BTe, kind: 3 };
  const mSSE = { name: "StreamUnifiedChatWithToolsSSE", O: BTe, kind: 1 }; // 轮询通道, 不拦截
  const mIdem = {
    name: "StreamUnifiedChatWithToolsIdempotent",
    O: VEi,
    kind: 3,
  };
  const mCmdK = { name: "StreamCmdK", O: Yxs, kind: 1 };
  const mOther = { name: "SomeAuthMethod" };

  const origCalls = [];
  const origTransport = {
    unary: async (...a) => {
      origCalls.push(["unary", a[0].typeName, a[1].name]);
      return { stream: false, message: {} };
    },
    stream: async (...a) => {
      origCalls.push(["stream", a[0].typeName, a[1].name]);
      async function* out() {
        yield "ORIG";
      }
      // 与真实 Cursor transport 一致: 字段名是 message (源码 callSharedConnectStream 消费 _.message)
      return {
        stream: true,
        message: out(),
        header: new Headers(),
        trailer: new Headers(),
      };
    },
    close() {
      origCalls.push(["close"]);
    },
    customProp: 42,
  };
  const wrapped = cm.wrap(origTransport);
  const oneMsg = (m) =>
    (async function* () {
      yield m;
    })();

  // T2/T3: 透传
  sseScript = null;
  let r = await wrapped.stream(svcOther, mOther, null, null, {}, oneMsg({}));
  T("T2 非目标 stream 透传", (await collect(r.message))[0] === "ORIG");
  await wrapped.unary(svcOther, mOther, null, null, {}, {});
  T(
    "T3 非目标 unary 透传",
    origCalls.some((c) => c[0] === "unary" && c[2] === "SomeAuthMethod"),
  );

  // T4/T5: StreamUnifiedChat 直接 text 响应 + 提取与映射
  sseScript = [{ delta: { content: "A" } }, { delta: { content: "B" } }];
  const chatReq = {
    conversation: [
      {
        type: 1,
        text: "写hello world",
        attachedCodeChunks: [
          { relativeWorkspacePath: "main.py", lines: ["print(1)"] },
        ],
      },
      { type: 2, text: "好的" },
      { type: 1, text: "继续" },
    ],
    modelDetails: { modelName: "gpt-4" },
  };
  r = await wrapped.stream(svcChat, mUnified, null, null, {}, oneMsg(chatReq));
  const chatMsgs = await collect(r.message);
  const chatText = chatMsgs.map((m) => m.text).join("");
  T("T4 Chat直接text响应", chatText === "AB" && chatMsgs[0] instanceof SFt);
  const msgs = lastRequestBody.messages;
  T(
    "T5 消息提取+模型映射",
    msgs.length === 3 &&
      msgs[0].role === "user" &&
      msgs[0].content.includes("print(1)") &&
      msgs[1].role === "assistant" &&
      lastRequestBody.model === "deepseek-v4-pro" &&
      lastRequestBody.stream === true,
  );

  // T6: Agent 包装响应 (BTe): 先 streamStart, 再 streamUnifiedChatResponse.text
  sseScript = [{ delta: { content: "X" } }, { delta: { content: "Y" } }];
  r = await wrapped.stream(
    svcChat,
    mWithTools,
    null,
    null,
    {},
    oneMsg({
      request: {
        case: "streamUnifiedChatRequest",
        value: {
          conversation: [{ type: 1, text: "hi" }],
          modelDetails: { modelName: "gpt-4" },
        },
      },
    }),
  );
  const bidiMsgs = await collect(r.message);
  const okBidi =
    bidiMsgs[0] instanceof BTe &&
    bidiMsgs[0].response &&
    bidiMsgs[0].response.case === "streamStart" &&
    bidiMsgs
      .slice(1)
      .every(
        (m) =>
          m.response.case === "streamUnifiedChatResponse" &&
          m.response.value instanceof SFt,
      ) &&
    bidiMsgs
      .slice(1)
      .map((m) => m.response.value.text)
      .join("") === "XY";
  T(
    "T6 Agent包装响应(BTe)含streamStart",
    okBidi,
    JSON.stringify(bidiMsgs.map((m) => m.response && m.response.case)),
  );

  // T7: SSE 变体是轮询通道(BidiRequestId), 默认不拦截 → 透传
  r = await wrapped.stream(
    svcChat,
    mSSE,
    null,
    null,
    {},
    oneMsg({ requestId: "abc" }),
  );
  T("T7 SSE轮询通道不拦截(透传)", (await collect(r.message))[0] === "ORIG");

  // T8: CmdK 编辑协议（有选区）
  sseScript = [
    { delta: { content: "line1\n" } },
    { delta: { content: "line2" } },
  ];
  const cmdkReq = {
    contextItems: [
      {
        contextItem: {
          item: { case: "cmdKQuery", value: { query: "加注释" } },
        },
      },
      {
        contextItem: {
          item: {
            case: "cmdKSelection",
            value: { lines: ["a", "b"], startLineNumber: 10 },
          },
        },
      },
      {
        contextItem: {
          item: {
            case: "cmdKImmediateContext",
            value: {
              relativeWorkspacePath: "x.py",
              lines: [
                { line: "ctx1", lineNumber: 8 },
                { line: "ctx2", lineNumber: 9 },
              ],
            },
          },
        },
      },
    ],
    cmdKOptions: { modelDetails: { modelName: "auto" } },
  };
  r = await wrapped.stream(svcCmdK, mCmdK, null, null, {}, oneMsg(cmdkReq));
  const cmdkMsgs = await collect(r.message);
  const unwrap = (m) =>
    m.response && m.response.case === "realResponse"
      ? m.response.value.response
      : null;
  const startM = cmdkMsgs.map(unwrap).find((x) => x && x.case === "editStart");
  const streamMs = cmdkMsgs
    .map(unwrap)
    .filter((x) => x && x.case === "editStream");
  const endM = cmdkMsgs.map(unwrap).find((x) => x && x.case === "editEnd");
  T(
    "T8 CmdK编辑协议(二级oneof)",
    !!startM &&
      startM.value.startLineNumber === 10 &&
      startM.value.editId === 1 &&
      streamMs.length === 2 &&
      streamMs.map((m) => m.value.text).join("") === "line1\nline2" &&
      !!endM &&
      endM.value.endLineNumberExclusive === 12 && // 10 + 2行
      cmdkMsgs[0] instanceof Yxs,
  );

  // T9: 上游提示词含 query+选区+文件上下文
  const c = lastRequestBody.messages[0].content;
  T(
    "T9 CmdK提示词组装",
    c.includes("加注释") &&
      c.includes("a\nb") &&
      c.includes("ctx1") &&
      c.includes("x.py") &&
      lastRequestBody.model === "deepseek-v4-flash",
  );

  // T10: CmdK 无选区 → chat 流
  sseScript = [{ delta: { content: "回答" } }];
  r = await wrapped.stream(
    svcCmdK,
    mCmdK,
    null,
    null,
    {},
    oneMsg({
      contextItems: [
        {
          contextItem: {
            item: { case: "cmdKQuery", value: { query: "解释" } },
          },
        },
      ],
    }),
  );
  const chat2 = await collect(r.message);
  const chatUnwrapped = chat2.map(unwrap).filter((x) => x && x.case === "chat");
  T(
    "T10 CmdK无选区→chat流",
    chatUnwrapped.length === 1 && chatUnwrapped[0].value.text === "回答",
  );

  // T11: thinking 映射
  sseScript = [
    { delta: { reasoning_content: "想一下" } },
    { delta: { content: "答" } },
  ];
  r = await wrapped.stream(svcChat, mUnified, null, null, {}, oneMsg(chatReq));
  const thinkMsgs = await collect(r.message);
  T(
    "T11 thinking→SFt.thinking",
    thinkMsgs[0].thinking instanceof ThinkingT &&
      thinkMsgs[0].thinking.text === "想一下" &&
      thinkMsgs[1].text === "答",
  );

  // T12: 上游不可达 → 抛错
  const cmBad = new Function(
    runtimeSrc.replace(
      JSON.stringify(cfg),
      JSON.stringify({ ...cfg, baseUrl: "http://127.0.0.1:1/v1" }),
    ) + "\n;return globalThis.__CURSOR_CM__.wrap;",
  )();
  const wBad = cmBad(origTransport);
  let threw = false;
  try {
    await collect(
      (await wBad.stream(svcChat, mUnified, null, null, {}, oneMsg(chatReq)))
        .message,
    );
  } catch (e) {
    threw = true;
  }
  T("T12 上游错误抛出", threw);

  // T13: 配置禁用 → 原通道
  const cmOff = new Function(
    runtimeSrc.replace('"enabled":true', '"enabled":false') +
      "\n;return globalThis.__CURSOR_CM__;",
  )();
  const wOff = cmOff.wrap(origTransport);
  const offR = await wOff.stream(
    svcChat,
    mUnified,
    null,
    null,
    {},
    oneMsg(chatReq),
  );
  T("T13 禁用→原通道", (await collect(offR.message))[0] === "ORIG");

  // T14: close/属性透传
  wrapped.close();
  T(
    "T14 close/属性透传",
    origCalls.some((x) => x[0] === "close") && wrapped.customProp === 42,
  );

  // T15: BiDi 多条合并
  sseScript = [{ delta: { content: "ok" } }];
  r = await wrapped.stream(
    svcChat,
    mWithTools,
    null,
    null,
    {},
    (async function* () {
      yield {
        request: {
          case: "streamUnifiedChatRequest",
          value: {
            conversation: [{ type: 1, text: "第一条" }],
            modelDetails: { modelName: "gpt-4" },
          },
        },
      };
      yield {
        request: {
          case: "streamUnifiedChatRequest",
          value: {
            conversation: [{ type: 1, text: "第二条" }],
            modelDetails: { modelName: "gpt-4" },
          },
        },
      };
    })(),
  );
  await collect(r.message);
  T(
    "T15 BiDi多包合并",
    lastRequestBody.messages.length === 2 &&
      lastRequestBody.messages[1].content === "第二条",
  );

  // T16: Idempotent 通道: request.clientChunk → zEi.request.streamUnifiedChatRequest 两层递归解包
  //      响应 VEi.response.serverChunk(BTe).response.streamUnifiedChatResponse.text 三层包装
  sseScript = [{ delta: { content: "P" } }, { delta: { content: "Q" } }];
  r = await wrapped.stream(
    svcChat,
    mIdem,
    null,
    null,
    {},
    (async function* () {
      yield {
        request: {
          case: "clientChunk",
          value: {
            request: {
              case: "streamUnifiedChatRequest",
              value: {
                conversation: [{ type: 1, text: "幂等请求" }],
                modelDetails: { modelName: "gpt-4" },
              },
            },
          },
        },
      };
      yield { request: { case: "abort", value: {} } }; // 控制包应被跳过
    })(),
  );
  const idemMsgs = await collect(r.message);
  const okIdem =
    idemMsgs.length >= 2 &&
    idemMsgs.every(
      (m) => m instanceof VEi && m.response.case === "serverChunk",
    ) &&
    idemMsgs
      .map((m) => {
        const b = m.response.value;
        return b && b.response.case === "streamUnifiedChatResponse"
          ? b.response.value.text
          : "";
      })
      .join("") === "PQ";
  T(
    "T16 Idempotent两层解包+三层响应包装",
    okIdem &&
      lastRequestBody.messages.length === 1 &&
      lastRequestBody.messages[0].content === "幂等请求",
    JSON.stringify(idemMsgs.map((m) => m.response && m.response.case)),
  );

  // T17: 返回结构契约(对齐真实 Cursor callSharedConnectStream 消费方式:
  //     for await(_.message) / _.header.entries() / _.trailer.entries())
  sseScript = [{ delta: { content: "契约" } }];
  const rr = await wrapped.stream(
    svcChat,
    mUnified,
    null,
    null,
    {},
    oneMsg(chatReq),
  );
  const contractOk =
    rr.stream === true &&
    rr.service === svcChat &&
    rr.method === mUnified &&
    typeof rr.message[Symbol.asyncIterator] === "function" &&
    typeof rr.header.entries === "function" &&
    typeof rr.trailer.entries === "function" &&
    [...rr.header.entries()].length === 0; // entries() 是 Iterator, 与 Cursor 源码 [..._.header.entries()] 一致
  T("T17 stream返回结构契约(message/header/trailer)", contractOk);

  // T18/T19(abort/return 慢速流)在子进程运行: Node24/Win 的 http 栈对 localhost
  // abort 连接存在 libuv 断言 bug(async.c:76), 崩溃隔离在子进程, 父进程按 stdout 判定
  const slow = spawnSync(process.execPath, [__filename], {
    env: { ...process.env, CM_SLOW_ONLY: "1" },
    encoding: "utf8",
    timeout: 30000,
  });
  const slowOut = (slow.stdout || "") + (slow.stderr || "");
  const slowPass = (slowOut.match(/\[PASS\]/g) || []).length;
  const slowFail = (slowOut.match(/\[FAIL\]/g) || []).length;
  const slowSummary = slowOut.match(/slow-child: (\d+) passed, (\d+) failed/);
  const okSlow = slowSummary
    ? +slowSummary[1] === 2 && +slowSummary[2] === 0
    : false;
  T(
    "T18+T19 abort/return清理(子进程隔离)",
    okSlow,
    `pass=${slowPass} fail=${slowFail} ${okSlow ? "" : slowOut.slice(-300)}`,
  );

  // T20: Usage 门禁拦截 — DashboardService 两个 unary 返回空响应(无 HARD_BLOCK)
  const svcDash = { typeName: "aiserver.v1.DashboardService" };
  const RespGate = makeType(
    "aiserver.v1.GetUsageLimitStatusAndActiveGrantsResponse",
    [
      {
        no: 1,
        name: "usage_limit_policy_status",
        kind: "message",
        T: makeType(".UsageLimitPolicyStatus", [
          { no: 1, name: "is_in_slow_pool", kind: "scalar" },
        ]),
        opt: true,
      },
    ],
  );
  const mGate1 = {
    name: "GetUsageLimitStatusAndActiveGrants",
    I: {},
    O: RespGate,
    kind: 0,
  };
  const mGate2 = {
    name: "GetUsageLimitPolicyStatus",
    I: {},
    O: RespGate,
    kind: 0,
  };
  const g1 = await wrapped.unary(svcDash, mGate1, null, null, {}, {});
  const g2 = await wrapped.unary(svcDash, mGate2, null, null, {}, {});
  const gateOk =
    g1.stream === false &&
    g1.message instanceof RespGate &&
    g1.message.usageLimitPolicyStatus === undefined &&
    g2.message instanceof RespGate &&
    typeof g1.header.entries === "function";
  T("T20 usage门禁拦截(空响应)", gateOk);
  // T20b: 其它 DashboardService unary 透传(不误伤)
  const mOtherDash = {
    name: "GetCreditGrantsBalance",
    I: {},
    O: RespGate,
    kind: 0,
  };
  await wrapped.unary(svcDash, mOtherDash, null, null, {}, {});
  T(
    "T20b 非门禁unary透传",
    origCalls.some(
      (x) =>
        x[0] === "unary" &&
        x[1] === "aiserver.v1.DashboardService" &&
        x[2] === "GetCreditGrantsBalance",
    ),
  );
  // T20c: 3.21+ GetCurrentPeriodUsage — enabled=false + dummy planUsage (not 100%)
  const PlanUsageT = makeType("aiserver.v1.GetCurrentPeriodUsageResponse.PlanUsage", [
    { no: 1, name: "total_spend", kind: "scalar" },
    { no: 2, name: "included_spend", kind: "scalar" },
    { no: 3, name: "bonus_spend", kind: "scalar" },
    { no: 4, name: "limit", kind: "scalar" },
    { no: 12, name: "total_percent_used", kind: "scalar" },
  ]);
  const RespUsage = makeType("aiserver.v1.GetCurrentPeriodUsageResponse", [
    { no: 3, name: "plan_usage", kind: "message", T: PlanUsageT },
    { no: 6, name: "enabled", kind: "scalar" },
    { no: 7, name: "display_message", kind: "scalar", opt: true },
  ]);
  const mUsage = {
    name: "GetCurrentPeriodUsage",
    I: {},
    O: RespUsage,
    kind: 0,
  };
  const gUsage = await wrapped.unary(svcDash, mUsage, null, null, {}, {});
  const usageMsgOk =
    gUsage.stream === false &&
    gUsage.message instanceof RespUsage &&
    gUsage.message.enabled === false &&
    gUsage.message.displayMessage === "" &&
    gUsage.message.planUsage instanceof PlanUsageT &&
    gUsage.message.planUsage.includedSpend === 0 &&
    gUsage.message.planUsage.limit > 0 &&
    !origCalls.some(
      (x) =>
        x[0] === "unary" &&
        x[1] === "aiserver.v1.DashboardService" &&
        x[2] === "GetCurrentPeriodUsage",
    );
  T("T20c GetCurrentPeriodUsage门禁(enabled=false+未用完额度)", usageMsgOk);
  const PlanInfoT = makeType("aiserver.v1.GetPlanInfoResponse.PlanInfo", [
    { no: 1, name: "plan_name", kind: "scalar" },
    { no: 2, name: "included_amount_cents", kind: "scalar" },
  ]);
  const NextUpgradeT = makeType("aiserver.v1.GetPlanInfoResponse.NextUpgrade", [
    { no: 5, name: "description", kind: "scalar" },
  ]);
  const RespPlan = makeType("aiserver.v1.GetPlanInfoResponse", [
    { no: 1, name: "plan_info", kind: "message", T: PlanInfoT, opt: true },
    { no: 2, name: "next_upgrade", kind: "message", T: NextUpgradeT, opt: true },
  ]);
  const mPlan = { name: "GetPlanInfo", I: {}, O: RespPlan, kind: 0 };
  const gPlan = await wrapped.unary(svcDash, mPlan, null, null, {}, {});
  const planOk =
    gPlan.message instanceof RespPlan &&
    gPlan.message.planInfo instanceof PlanInfoT &&
    gPlan.message.planInfo.planName === "pro" &&
    gPlan.message.nextUpgrade === undefined &&
    !origCalls.some(
      (x) =>
        x[0] === "unary" &&
        x[1] === "aiserver.v1.DashboardService" &&
        x[2] === "GetPlanInfo",
    );
  T("T20d GetPlanInfo门禁(pro stub,无 nextUpgrade)", planOk);

  // ================= agent.v1.AgentService/Run (Cursor Agents 界面) =================
  const svcAgent = { typeName: "agent.v1.AgentService" };
  const mAgentRun = { name: "Run", O: AgentServerMsgT, kind: 3 };
  const agentInner = (m) =>
    m.message && m.message.case === "interactionUpdate"
      ? m.message.value.message
      : null;
  const mkAgentReq = (convId, text, extra) =>
    new AgentClientMsgT({
      message: {
        case: "runRequest",
        value: Object.assign(
          {
            conversationId: convId,
            action: new AgentActionT({
              action: {
                case: "userMessageAction",
                value: new AgentUserMessageActionT({
                  userMessage: new AgentUserMessageT({ text }),
                }),
              },
            }),
          },
          extra || {},
        ),
      },
    });

  // T21: agent 基础流 — 心跳预发 + textDelta 流 + turnEnded 恰好一次
  sseScript = [{ delta: { content: "你" } }, { delta: { content: "好" } }];
  r = await wrapped.stream(
    svcAgent,
    mAgentRun,
    null,
    null,
    {},
    oneMsg(mkAgentReq("conv-t21", "打个招呼")),
  );
  const agentMsgs = await collect(r.message);
  const inners21 = agentMsgs.map(agentInner);
  const turnEndedCount = inners21.filter(
    (x) => x && x.case === "turnEnded",
  ).length;
  const textJoined = inners21
    .filter((x) => x && x.case === "textDelta")
    .map((x) => x.value.text)
    .join("");
  T(
    "T21 agent基础流(心跳+textDelta+turnEnded单次)",
    agentMsgs.every((m) => m instanceof AgentServerMsgT) &&
      inners21[0] &&
      inners21[0].case === "heartbeat" &&
      textJoined === "你好" &&
      turnEndedCount === 1 &&
      // 纯透传(v1.6.1): 无 requestContext/customSystemPrompt 时不发 system 消息
      lastRequestBody.messages.length === 1 &&
      lastRequestBody.messages[0].role === "user" &&
      lastRequestBody.messages[0].content === "打个招呼" &&
      lastRequestBody.model === "deepseek-v4-flash",
    JSON.stringify(inners21.map((x) => x && x.case)),
  );

  // T22: agent thinking → thinkingDelta
  sseScript = [
    { delta: { reasoning_content: "想一下" } },
    { delta: { content: "答案" } },
  ];
  r = await wrapped.stream(
    svcAgent,
    mAgentRun,
    null,
    null,
    {},
    oneMsg(mkAgentReq("conv-t22", "问")),
  );
  const thinkInners = (await collect(r.message)).map(agentInner);
  const thinkJoined22 = thinkInners
    .filter((x) => x && x.case === "thinkingDelta")
    .map((x) => x.value.text)
    .join("");
  const textJoined22 = thinkInners
    .filter((x) => x && x.case === "textDelta")
    .map((x) => x.value.text)
    .join("");
  T(
    "T22 agent thinking→thinkingDelta",
    thinkJoined22.indexOf("想一下") >= 0 && textJoined22 === "答案",
    JSON.stringify(thinkInners.map((x) => x && x.case)),
  );

  // T23: agent 多轮记忆 — 同 conversationId 第二轮携带历史(含 system 规则)
  sseScript = [{ delta: { content: "二答" } }];
  r = await wrapped.stream(
    svcAgent,
    mAgentRun,
    null,
    null,
    {},
    oneMsg(
      mkAgentReq("conv-t21", "第二问", {
        customSystemPrompt: "你是测试助手",
        requestContext: new AgentRequestContextT({
          rules: [new AgentRuleT({ content: "规则甲" })],
        }),
      }),
    ),
  );
  await collect(r.message);
  const histMsgs = lastRequestBody.messages;
  T(
    "T23 agent多轮记忆+system组装",
    histMsgs.length === 4 &&
      histMsgs[0].role === "system" &&
      histMsgs[0].content.includes("你是测试助手") &&
      histMsgs[0].content.includes("规则甲") &&
      histMsgs[1].role === "user" &&
      histMsgs[1].content === "打个招呼" &&
      histMsgs[2].role === "assistant" &&
      histMsgs[2].content === "你好" &&
      histMsgs[3].role === "user" &&
      histMsgs[3].content === "第二问",
    JSON.stringify(histMsgs.map((m) => m.role + ":" + m.content)),
  );

  // T24: agent 空回复兜底 — 占位 textDelta + turnEnded 仍恰好一次
  sseScript = [];
  r = await wrapped.stream(
    svcAgent,
    mAgentRun,
    null,
    null,
    {},
    oneMsg(mkAgentReq("conv-t24", "空")),
  );
  const emptyInners = (await collect(r.message)).map(agentInner);
  const emptyText = emptyInners
    .filter((x) => x && x.case === "textDelta")
    .map((x) => x.value.text)
    .join("");
  const emptyTurns = emptyInners.filter(
    (x) => x && x.case === "turnEnded",
  ).length;
  T(
    "T24 agent空回复兜底(turnEnded单次)",
    emptyText === "(model returned empty response)" && emptyTurns === 1,
    JSON.stringify(emptyInners.map((x) => x && x.case)),
  );

  // T25: agent 工具调用循环 — 模型发 read_file → toolCallStarted/Completed →
  //      客户端回传 ExecClientMessage 结果 → 第二轮上游含 role:tool → 最终文本
  sseQueue = [
    [
      {
        delta: {
          tool_calls: [
            {
              index: 0,
              id: "call_1",
              type: "function",
              function: {
                name: "read_file",
                arguments: '{"path":"src/a.txt"}',
              },
            },
          ],
        },
      },
    ],
    [{ delta: { content: "文件内容是X" } }],
  ];
  const reqBodiesBefore = requestBodies.length;
  r = await wrapped.stream(
    svcAgent,
    mAgentRun,
    null,
    null,
    {},
    (async function* () {
      yield mkAgentReq("conv-t25", "读一下src/a.txt");
      await new Promise((rs) => setTimeout(rs, 300)); // 等 runtime 进入等待窗口
      yield new AgentClientMsgT({
        message: {
          case: "execClientMessage",
          value: new ExecClientMessageT({
            id: 1,
            execId: "call_1",
            message: {
              case: "readResult",
              value: new ReadFileResultT({ content: "FILE-CONTENT-X" }),
            },
          }),
        },
      });
    })(),
  );
  const toolInners = (await collect(r.message)).map(agentInner);
  const started25 = toolInners.find((x) => x && x.case === "toolCallStarted");
  const completed25 = toolInners.find(
    (x) => x && x.case === "toolCallCompleted",
  );
  const text25 = toolInners
    .filter((x) => x && x.case === "textDelta")
    .map((x) => x.value.text)
    .join("");
  const turns25 = toolInners.filter((x) => x && x.case === "turnEnded").length;
  const body1 = requestBodies[reqBodiesBefore] || {};
  const body2 = requestBodies[reqBodiesBefore + 1] || {};
  const toolMsg =
    body2.messages && body2.messages.find((m) => m.role === "tool");
  const asstMsg =
    body2.messages &&
    body2.messages.find((m) => m.role === "assistant" && m.tool_calls);
  T(
    "T25 agent工具调用循环(Started/Exec指令/结果回传/二轮)",
    !!started25 &&
      started25.value.callId === "call_1" &&
      started25.value.toolCall.tool.case === "readToolCall" &&
      started25.value.toolCall.tool.value.args.path === "src/a.txt" &&
      !started25.value.toolCall.tool.value.result &&
      !!completed25 &&
      completed25.value.callId === "call_1" &&
      completed25.value.toolCall.tool.case === "readToolCall" &&
      completed25.value.toolCall.tool.value.result instanceof ReadFileResultT &&
      completed25.value.toolCall.tool.value.result.content ===
        "FILE-CONTENT-X" &&
      text25 === "文件内容是X" &&
      turns25 === 1 &&
      Array.isArray(body1.tools) &&
      body1.tools.length === 9 &&
      !!asstMsg &&
      asstMsg.tool_calls[0].function.name === "read_file" &&
      !!toolMsg &&
      toolMsg.tool_call_id === "call_1" &&
      toolMsg.content.includes("FILE-CONTENT-X"),
    JSON.stringify(toolInners.map((x) => x && x.case)),
  );

  // T26: agent 工具超时降级 — 客户端不回传结果 → 注入超时占位文本, 流程不中断
  const wTO = new Function(
    runtimeSrc.replace(
      JSON.stringify(cfg),
      JSON.stringify({ ...cfg, agentToolTimeoutMs: 250 }),
    ) + "\n;return globalThis.__CURSOR_CM__.wrap;",
  )()(origTransport);
  sseQueue = [
    [
      {
        delta: {
          tool_calls: [
            {
              index: 0,
              id: "call_t",
              type: "function",
              function: { name: "read_file", arguments: '{"path":"x"}' },
            },
          ],
        },
      },
    ],
    [{ delta: { content: "降级完成" } }],
  ];
  const t0 = Date.now();
  r = await wTO.stream(
    svcAgent,
    mAgentRun,
    null,
    null,
    {},
    oneMsg(mkAgentReq("conv-t26", "读x")),
  );
  const toInners = (await collect(r.message)).map(agentInner);
  const toText = toInners
    .filter((x) => x && x.case === "textDelta")
    .map((x) => x.value.text)
    .join("");
  const toToolMsg = lastRequestBody.messages.find((m) => m.role === "tool");
  const completed26 = toInners.find((x) => x && x.case === "toolCallCompleted");
  T(
    "T26 agent工具超时降级(不中断)",
    toText === "降级完成" &&
      !!toToolMsg &&
      /timed out/.test(toToolMsg.content) &&
      !!completed26 &&
      completed26.value.toolCall.tool.case === "readToolCall" &&
      !!completed26.value.toolCall.tool.value.result &&
      Date.now() - t0 >= 200 &&
      Date.now() - t0 < 5000,
    JSON.stringify(toInners.map((x) => x && x.case)),
  );

  // T27: requestContext 全量注入 — env/rules/仓库/目录树进入系统提示词
  sseScript = [{ delta: { content: "ok" } }];
  r = await wrapped.stream(
    svcAgent,
    mAgentRun,
    null,
    null,
    {},
    oneMsg(
      mkAgentReq("conv-t27", "项目是什么结构", {
        requestContext: new AgentRequestContextT({
          env: new AgentEnvT({
            osVersion: "Windows 11 Pro",
            shell: "powershell.exe",
            timeZone: "Asia/Shanghai",
            projectFolder: "D:/demo",
            workspacePaths: ["D:/demo"],
          }),
          rules: [
            new AgentRuleT({
              fullPath: "D:/demo/.cursor/rules/core.mdc",
              content: "永远使用 TypeScript",
            }),
          ],
          repositoryInfo: [
            new AgentRepoInfoT({
              repoName: "demo-app",
              repoOwner: "demo-owner",
              remoteUrls: ["https://github.com/demo-owner/demo-app"],
              relativeWorkspacePath: ".",
            }),
          ],
          projectLayouts: [
            new AgentLayoutNodeT({
              absPath: "D:/demo/cursor",
              numFiles: 3,
              childrenFiles: [
                new AgentLayoutFileT({ absPath: "D:/demo/cursor/main.ts" }),
              ],
            }),
          ],
        }),
      }),
    ),
  );
  await collect(r.message);
  const sys27 = lastRequestBody.messages[0];
  T(
    "T27 requestContext全量注入系统提示词",
    sys27.role === "system" &&
      sys27.content.includes("OS: Windows 11 Pro") &&
      sys27.content.includes("Shell: powershell.exe") &&
      sys27.content.includes("Project folder: D:/demo") &&
      sys27.content.includes("Project rules") &&
      sys27.content.includes("永远使用 TypeScript") &&
      sys27.content.includes("core.mdc") &&
      sys27.content.includes("demo-owner/demo-app") &&
      sys27.content.includes("cursor/") &&
      sys27.content.includes("main.ts"),
    sys27.content.slice(0, 300),
  );

  // T28: 嵌套 requestContext (3.16.17 实证: 位于 action.userMessageAction 层, 顶层不填充)
  //     - 系统提示词纯透传(v1.6.1): 仅 Cursor 收集的原文数据(env/MCP 指令/工具描述),
  //       无自写角色提示词、无工具可调用 Note 声明; MCP 工具默认不带 schema;
  //     - stats.agentDebug.rcFrom 诊断为 "userMessageAction"
  sseScript = [{ delta: { content: "ok" } }];
  r = await wrapped.stream(
    svcAgent,
    mAgentRun,
    null,
    null,
    {},
    oneMsg(
      new AgentClientMsgT({
        message: {
          case: "runRequest",
          value: {
            conversationId: "conv-t28",
            action: new AgentActionT({
              action: {
                case: "userMessageAction",
                value: new AgentUserMessageActionT({
                  userMessage: new AgentUserMessageT({ text: "hi" }),
                  requestContext: new AgentRequestContextT({
                    env: new AgentEnvT({
                      osVersion: "win32 10.0.28000",
                      shell: "powershell",
                      timeZone: "Asia/Shanghai",
                      projectFolder: "C:/demo",
                      terminalsFolder: "C:/demo/terminals",
                    }),
                    tools: [
                      new AgentToolT({
                        name: "cursor-ide-browser-browser_navigate",
                        providerIdentifier: "cursor-ide-browser",
                        toolName: "browser_navigate",
                        description: "Navigate to URL",
                        inputSchemaJson: '{"type":"object"}',
                      }),
                    ],
                    mcpInstructions: [
                      new AgentMcpInstructionT({
                        serverName: "cursor-ide-browser",
                        instructions: "Use browser tools carefully.",
                      }),
                    ],
                  }),
                }),
              },
            }),
          },
        },
      }),
    ),
  );
  await collect(r.message);
  const sys28 = lastRequestBody.messages[0];
  T(
    "T28 嵌套requestContext(uma层)+纯透传系统提示词",
    sys28.role === "system" &&
      sys28.content.includes("OS: win32 10.0.28000") &&
      sys28.content.includes("Shell: powershell") &&
      sys28.content.includes("Terminals folder: C:/demo/terminals") &&
      sys28.content.includes("cursor-ide-browser/browser_navigate") &&
      sys28.content.includes("Use browser tools carefully.") &&
      !sys28.content.includes("schema:") &&
      !sys28.content.includes("You are an AI coding agent") &&
      !sys28.content.includes("Note: tools you can actually invoke") &&
      cm.stats.agentDebug &&
      cm.stats.agentDebug.rcFrom === "userMessageAction" &&
      cm.stats.agentDebug.sysLen > 200,
    JSON.stringify(cm.stats.agentDebug),
  );

  // ================= Chat 界面 clientSideToolV2 工具循环 (v1.6.0) =================
  // BiDi 在首个有效请求后 50ms 放行; 工具结果须在 watermark 之后到达, 否则会被跳过
  const chatBidiInput = (reqPayload, delayMs, afterMsg) =>
    (async function* () {
      yield {
        request: { case: "streamUnifiedChatRequest", value: reqPayload },
      };
      await new Promise((rs) => setTimeout(rs, delayMs));
      yield afterMsg;
    })();

  // T29: BTe 直发 - 模型发 read_file -> clientSideToolV2Call(枚举+params oneof) ->
  //     客户端回传 clientSideToolV2Result -> 二轮上游含 role:tool -> 最终文本
  sseQueue = [
    [
      {
        delta: {
          tool_calls: [
            {
              index: 0,
              id: "cc_1",
              type: "function",
              function: {
                name: "read_file",
                arguments: '{"path":"src/b.txt"}',
              },
            },
          ],
        },
      },
    ],
    [{ delta: { content: "聊天读到了" } }],
  ];
  const b29 = requestBodies.length;
  r = await wrapped.stream(
    svcChat,
    mWithTools,
    null,
    null,
    {},
    chatBidiInput(
      {
        conversation: [{ type: 1, text: "读b" }],
        modelDetails: { modelName: "gpt-4" },
      },
      1200,
      {
        request: {
          case: "clientSideToolV2Result",
          value: new ClientSideToolV2ResultT({
            toolCallId: "cc_1",
            result: {
              case: "readFileV2Result",
              value: new ReadFileV2ResultT({
                targetFile: "src/b.txt",
                content: "CHAT-FILE-CONTENT",
              }),
            },
          }),
        },
      },
    ),
  );
  const chat29 = await collect(r.message);
  const call29 = chat29.find(
    (m) => m instanceof BTe && m.response.case === "clientSideToolV2Call",
  );
  const c29 = call29 && call29.response.value;
  const text29 = chat29
    .filter(
      (m) => m.response && m.response.case === "streamUnifiedChatResponse",
    )
    .map((m) => m.response.value.text)
    .join("");
  const body29a = requestBodies[b29] || {};
  const body29b = requestBodies[b29 + 1] || {};
  const tool29 =
    body29b.messages && body29b.messages.find((m) => m.role === "tool");
  T(
    "T29 Chat工具循环(BTe clientSideToolV2Call往返)",
    chat29[0] instanceof BTe &&
      chat29[0].response.case === "streamStart" &&
      !!c29 &&
      c29 instanceof ClientSideToolV2CallT &&
      c29.tool === St.READ_FILE_V2 &&
      c29.toolCallId === "cc_1" &&
      c29.name === "read_file" &&
      String(c29.rawArgs).includes("src/b.txt") &&
      !!c29.params &&
      c29.params.case === "readFileV2Params" &&
      c29.params.value instanceof ReadFileV2ParamsT &&
      c29.params.value.targetFile === "src/b.txt" &&
      text29 === "聊天读到了" &&
      Array.isArray(body29a.tools) &&
      body29a.tools.length === 7 &&
      !!tool29 &&
      tool29.tool_call_id === "cc_1" &&
      tool29.content.includes("CHAT-FILE-CONTENT"),
    JSON.stringify(chat29.map((m) => m.response && m.response.case)),
  );

  // T30: VEi(Idempotent) 三层包装 - serverChunk(BTe) 包 clientSideToolV2Call;
  //     结果经 clientChunk 两层深入解包; build(cfg) 型参数映射(command/cwd/审批)
  sseQueue = [
    [
      {
        delta: {
          tool_calls: [
            {
              index: 0,
              id: "cc_2",
              type: "function",
              function: {
                name: "run_terminal_cmd",
                arguments:
                  '{"command":"git status","working_directory":"D:/demo"}',
              },
            },
          ],
        },
      },
    ],
    [{ delta: { content: "终端OK" } }],
  ];
  const b30 = requestBodies.length;
  r = await wrapped.stream(
    svcChat,
    mIdem,
    null,
    null,
    {},
    (async function* () {
      yield {
        request: {
          case: "clientChunk",
          value: {
            request: {
              case: "streamUnifiedChatRequest",
              value: {
                conversation: [{ type: 1, text: "跑命令" }],
                modelDetails: { modelName: "gpt-4" },
              },
            },
          },
        },
      };
      await new Promise((rs) => setTimeout(rs, 1200));
      yield {
        request: {
          case: "clientChunk",
          value: {
            request: {
              case: "clientSideToolV2Result",
              value: new ClientSideToolV2ResultT({ toolCallId: "cc_2" }),
            },
          },
        },
      };
    })(),
  );
  const idem30 = await collect(r.message);
  const call30 = idem30.find(
    (m) =>
      m instanceof VEi &&
      m.response.case === "serverChunk" &&
      m.response.value.response.case === "clientSideToolV2Call",
  );
  const p30 = call30 && call30.response.value.response.value;
  const text30 = idem30
    .filter(
      (m) =>
        m instanceof VEi &&
        m.response.case === "serverChunk" &&
        m.response.value.response.case === "streamUnifiedChatResponse",
    )
    .map((m) => m.response.value.response.value.text)
    .join("");
  const body30b = requestBodies[b30 + 1] || {};
  const tool30 =
    body30b.messages && body30b.messages.find((m) => m.role === "tool");
  T(
    "T30 Idempotent三层包装工具调用",
    !!call30 &&
      call30 instanceof VEi &&
      call30.response.value instanceof BTe &&
      !!p30 &&
      p30 instanceof ClientSideToolV2CallT &&
      p30.tool === St.RUN_TERMINAL_COMMAND_V2 &&
      p30.toolCallId === "cc_2" &&
      !!p30.params &&
      p30.params.case === "runTerminalCommandV2Params" &&
      p30.params.value instanceof RunTerminalCommandV2ParamsT &&
      p30.params.value.command === "git status" &&
      p30.params.value.cwd === "D:/demo" &&
      p30.params.value.requireUserApproval === true &&
      text30 === "终端OK" &&
      !!tool30 &&
      tool30.tool_call_id === "cc_2",
    JSON.stringify(idem30.map((m) => m.response && m.response.case)),
  );

  // T31: agent write_file - UI 层 editToolCall(EditArgs.streamContent) 与
  //     exec 通道 writeArgs(WriteArgs.fileText) 字段名差异 + 结果回传
  sseQueue = [
    [
      {
        delta: {
          tool_calls: [
            {
              index: 0,
              id: "call_w",
              type: "function",
              function: {
                name: "write_file",
                arguments: '{"path":"out/new.txt","content":"HELLO"}',
              },
            },
          ],
        },
      },
    ],
    [{ delta: { content: "写入完成" } }],
  ];
  const b31 = requestBodies.length;
  r = await wrapped.stream(
    svcAgent,
    mAgentRun,
    null,
    null,
    {},
    (async function* () {
      yield mkAgentReq("conv-t31", "写文件");
      await new Promise((rs) => setTimeout(rs, 300));
      yield new AgentClientMsgT({
        message: {
          case: "execClientMessage",
          value: new ExecClientMessageT({
            id: 1,
            execId: "call_w",
            message: {
              case: "writeResult",
              value: new WriteResultT({ message: "WROTE-OK" }),
            },
          }),
        },
      });
    })(),
  );
  const srv31 = await collect(r.message);
  const inners31 = srv31.map(agentInner);
  const started31 = inners31.find((x) => x && x.case === "toolCallStarted");
  const completed31 = inners31.find((x) => x && x.case === "toolCallCompleted");
  const execMsg31 = srv31.find(
    (m) => m.message && m.message.case === "execServerMessage",
  );
  const ex31 = execMsg31 && execMsg31.message.value.message;
  const stArgs31 = started31 && started31.value.toolCall.tool;
  const cpTool31 = completed31 && completed31.value.toolCall.tool;
  const text31 = inners31
    .filter((x) => x && x.case === "textDelta")
    .map((x) => x.value.text)
    .join("");
  const body31b = requestBodies[b31 + 1] || {};
  const tool31 =
    body31b.messages && body31b.messages.find((m) => m.role === "tool");
  T(
    "T31 agent write_file(editToolCall+writeArgs双字段名)",
    !!stArgs31 &&
      stArgs31.case === "editToolCall" &&
      stArgs31.value.args instanceof EditArgsT &&
      stArgs31.value.args.path === "out/new.txt" &&
      stArgs31.value.args.streamContent === "HELLO" &&
      !stArgs31.value.result &&
      !!ex31 &&
      ex31.case === "writeArgs" &&
      ex31.value instanceof WriteArgsT &&
      ex31.value.path === "out/new.txt" &&
      ex31.value.fileText === "HELLO" &&
      ex31.value.toolCallId === "call_w" &&
      !!cpTool31 &&
      cpTool31.case === "editToolCall" &&
      cpTool31.value.result instanceof EditResultT &&
      !(cpTool31.value.result instanceof WriteResultT) &&
      cpTool31.value.result.result &&
      cpTool31.value.result.result.case === "success" &&
      cpTool31.value.result.result.value instanceof EditSuccessT &&
      cpTool31.value.result.result.value.path === "out/new.txt" &&
      cpTool31.value.result.result.value.afterFullFileContent === "HELLO" &&
      text31 === "写入完成" &&
      !!tool31 &&
      tool31.tool_call_id === "call_w" &&
      tool31.content.includes("WROTE-OK"),
    JSON.stringify(inners31.map((x) => x && x.case)) +
      "|" +
      String(ex31 && ex31.case),
  );

  // T32: agent MCP 动态工具 - requestContext.tools -> schema 下发 + mcpArgs
  //     (map<string,Value> 值经 Value.wrap) + MCP 结果回传
  sseQueue = [
    [
      {
        delta: {
          tool_calls: [
            {
              index: 0,
              id: "call_m",
              type: "function",
              function: {
                name: "cursor-ide-browser-browser_navigate",
                arguments: '{"url":"https://example.com"}',
              },
            },
          ],
        },
      },
    ],
    [{ delta: { content: "导航完成" } }],
  ];
  const b32 = requestBodies.length;
  r = await wrapped.stream(
    svcAgent,
    mAgentRun,
    null,
    null,
    {},
    (async function* () {
      yield mkAgentReq("conv-t32", "打开网页", {
        requestContext: new AgentRequestContextT({
          tools: [
            new AgentToolT({
              name: "cursor-ide-browser-browser_navigate",
              providerIdentifier: "cursor-ide-browser",
              toolName: "browser_navigate",
              description: "Navigate to URL",
              inputSchemaJson:
                '{"type":"object","properties":{"url":{"type":"string"}},"required":["url"]}',
            }),
          ],
        }),
      });
      await new Promise((rs) => setTimeout(rs, 300));
      yield new AgentClientMsgT({
        message: {
          case: "execClientMessage",
          value: new ExecClientMessageT({
            id: 1,
            execId: "call_m",
            message: {
              case: "mcpResult",
              value: new McpResultT({ content: "NAV-OK" }),
            },
          }),
        },
      });
    })(),
  );
  const srv32 = await collect(r.message);
  const inners32 = srv32.map(agentInner);
  const started32 = inners32.find((x) => x && x.case === "toolCallStarted");
  const completed32 = inners32.find((x) => x && x.case === "toolCallCompleted");
  const tc32 = started32 && started32.value.toolCall.tool;
  const cp32 = completed32 && completed32.value.toolCall.tool;
  const mcpArgs32 =
    tc32 && tc32.case === "mcpToolCall" ? tc32.value.args : null;
  const execMsg32 = srv32.find(
    (m) => m.message && m.message.case === "execServerMessage",
  );
  const ex32 = execMsg32 && execMsg32.message.value.message;
  const body32a = requestBodies[b32] || {};
  const mcpSchema32 =
    body32a.tools &&
    body32a.tools.find(
      (t) =>
        t.function && t.function.name === "cursor-ide-browser-browser_navigate",
    );
  const body32b = requestBodies[b32 + 1] || {};
  const tool32 =
    body32b.messages && body32b.messages.find((m) => m.role === "tool");
  const text32 = inners32
    .filter((x) => x && x.case === "textDelta")
    .map((x) => x.value.text)
    .join("");
  T(
    "T32 agent MCP工具(mcpArgs map Value.wrap)",
    Array.isArray(body32a.tools) &&
      body32a.tools.length === 10 &&
      !!mcpSchema32 &&
      mcpSchema32.function.parameters.required[0] === "url" &&
      !!mcpArgs32 &&
      mcpArgs32 instanceof McpArgsT &&
      mcpArgs32.name === "cursor-ide-browser-browser_navigate" &&
      mcpArgs32.providerIdentifier === "cursor-ide-browser" &&
      mcpArgs32.toolName === "browser_navigate" &&
      mcpArgs32.toolCallId === "call_m" &&
      !!mcpArgs32.args &&
      mcpArgs32.args.url instanceof ValueT &&
      mcpArgs32.args.url.jsonValue === "https://example.com" &&
      !!ex32 &&
      ex32.case === "mcpArgs" &&
      ex32.value instanceof McpArgsT &&
      ex32.value.args.url instanceof ValueT &&
      !!cp32 &&
      cp32.case === "mcpToolCall" &&
      cp32.value.result instanceof McpResultT &&
      cp32.value.result.content === "NAV-OK" &&
      text32 === "导航完成" &&
      !!tool32 &&
      tool32.tool_call_id === "call_m" &&
      tool32.content.includes("NAV-OK"),
    JSON.stringify(inners32.map((x) => x && x.case)) +
      "|" +
      String(ex32 && ex32.case),
  );

  // T33: Chat MCP 工具 - CALL_MCP_TOOL 枚举 + callMcpToolParams(toolArgs 为
  //     google.protobuf.Struct wrap) + 错误结果(Error.message)文本回填
  sseQueue = [
    [
      {
        delta: {
          tool_calls: [
            {
              index: 0,
              id: "cc_3",
              type: "function",
              function: {
                name: "cursor-ide-browser-browser_navigate",
                arguments: '{"url":"https://example.com"}',
              },
            },
          ],
        },
      },
    ],
    [{ delta: { content: "MCP完成" } }],
  ];
  const b33 = requestBodies.length;
  r = await wrapped.stream(
    svcChat,
    mWithTools,
    null,
    null,
    {},
    chatBidiInput(
      {
        conversation: [{ type: 1, text: "导航" }],
        modelDetails: { modelName: "gpt-4" },
        requestContext: {
          tools: [
            {
              name: "cursor-ide-browser-browser_navigate",
              providerIdentifier: "cursor-ide-browser",
              toolName: "browser_navigate",
              description: "Navigate to URL",
              inputSchemaJson: '{"type":"object"}',
            },
          ],
        },
      },
      1200,
      {
        request: {
          case: "clientSideToolV2Result",
          value: new ClientSideToolV2ResultT({
            toolCallId: "cc_3",
            error: new ErrorT({ message: "boom-expected" }),
          }),
        },
      },
    ),
  );
  const chat33 = await collect(r.message);
  const call33 = chat33.find(
    (m) => m instanceof BTe && m.response.case === "clientSideToolV2Call",
  );
  const c33 = call33 && call33.response.value;
  const body33a = requestBodies[b33] || {};
  const body33b = requestBodies[b33 + 1] || {};
  const tool33 =
    body33b.messages && body33b.messages.find((m) => m.role === "tool");
  T(
    "T33 Chat MCP工具(CALL_MCP_TOOL+Struct)",
    Array.isArray(body33a.tools) &&
      body33a.tools.length === 8 &&
      body33a.tools.some(
        (t) =>
          t.function &&
          t.function.name === "cursor-ide-browser-browser_navigate",
      ) &&
      !!c33 &&
      c33.tool === St.CALL_MCP_TOOL &&
      c33.toolCallId === "cc_3" &&
      c33.name === "browser_navigate" && // MCP 调用 name 字段用 toolName
      !!c33.params &&
      c33.params.case === "callMcpToolParams" &&
      c33.params.value instanceof CallMcpToolParamsT &&
      c33.params.value.server === "cursor-ide-browser" &&
      c33.params.value.toolName === "browser_navigate" &&
      c33.params.value.toolArgs instanceof StructT &&
      c33.params.value.toolArgs.fields.url === "https://example.com" &&
      !!tool33 &&
      tool33.tool_call_id === "cc_3" &&
      tool33.content.includes("boom-expected"),
    JSON.stringify(chat33.map((m) => m.response && m.response.case)),
  );

  // T35: 真实 Cursor 会把 BiDi 流一直开着等工具结果。以前固定等 800ms 才打上游。
  sseScript = [{ delta: { content: "FAST" } }];
  let releaseHang;
  const hang = new Promise((rs) => {
    releaseHang = rs;
  });
  const hangingBidi = (async function* () {
    yield {
      request: {
        case: "streamUnifiedChatRequest",
        value: {
          conversation: [{ type: 1, text: "hi" }],
          modelDetails: { modelName: "gpt-4" },
        },
      },
    };
    await hang;
  })();
  const t35 = Date.now();
  r = await wrapped.stream(svcChat, mWithTools, null, null, {}, hangingBidi);
  const hangMsgs = await collect(r.message);
  const dt35 = Date.now() - t35;
  releaseHang();
  const hangText = hangMsgs
    .slice(1)
    .map((m) => m.response && m.response.value && m.response.value.text)
    .join("");
  T(
    "T35 BiDi 开流不等待800ms窗口",
    dt35 < 400 && hangText === "FAST",
    dt35 + "ms " + hangText,
  );

  // T36: Cursor Agent 在 ~30s 无包时会 Connection failed。上游首包慢时必须继续心跳。
  const wHB = new Function(
    runtimeSrc.replace(
      JSON.stringify(cfg),
      JSON.stringify({ ...cfg, agentHeartbeatMs: 120 }),
    ) + "\n;return globalThis.__CURSOR_CM__.wrap;",
  )()(origTransport);
  sseScript = [{ delta: { content: "慢回复" } }];
  sseHeaderDelay = 400;
  r = await wHB.stream(
    svcAgent,
    mAgentRun,
    null,
    null,
    {},
    oneMsg(mkAgentReq("conv-t36", "慢测")),
  );
  const hb36 = (await collect(r.message)).map(agentInner);
  const hbCount36 = hb36.filter((x) => x && x.case === "heartbeat").length;
  const text36 = hb36
    .filter((x) => x && x.case === "textDelta")
    .map((x) => x.value.text)
    .join("");
  const turns36 = hb36.filter((x) => x && x.case === "turnEnded").length;
  T(
    "T36 agent上游慢首包持续心跳",
    hbCount36 >= 3 && text36 === "慢回复" && turns36 === 1,
    JSON.stringify(hb36.map((x) => x && x.case)) + " hb=" + hbCount36,
  );

  // T37: 上游 500 不能 throw(否则 Cursor 报 Connection failed / stream ended without turnEnded)
  sseErrorStatus = 500;
  r = await wrapped.stream(
    svcAgent,
    mAgentRun,
    null,
    null,
    {},
    oneMsg(mkAgentReq("conv-t37", "炸了")),
  );
  const err37 = (await collect(r.message)).map(agentInner);
  const text37 = err37
    .filter((x) => x && x.case === "textDelta")
    .map((x) => x.value.text)
    .join("");
  const turns37 = err37.filter((x) => x && x.case === "turnEnded").length;
  T(
    "T37 agent上游错误收成text+turnEnded(不抛)",
    turns37 === 1 && /upstream API 500/.test(text37),
    JSON.stringify(err37.map((x) => x && x.case)) + " " + text37.slice(0, 80),
  );

  // T38: heartbeatWhile 必须 race 上游 Promise。若对每个 SSE chunk 先 sleep 200ms
  //     再看 settled, 10 个 token 会空等 ~2s —— 1.6.5 引入的体感卡死。
  sseScript = [];
  for (let i = 0; i < 10; i++)
    sseScript.push({ delta: { content: String(i) } });
  const t38 = Date.now();
  r = await wrapped.stream(
    svcAgent,
    mAgentRun,
    null,
    null,
    {},
    oneMsg(mkAgentReq("conv-t38", "快流")),
  );
  const inners38 = (await collect(r.message)).map(agentInner);
  const dt38 = Date.now() - t38;
  const text38 = inners38
    .filter((x) => x && x.case === "textDelta")
    .map((x) => x.value.text)
    .join("");
  T(
    "T38 agent SSE 多 chunk 不按块空等200ms",
    dt38 < 600 && text38 === "0123456789",
    dt38 +
      "ms " +
      text38 +
      " " +
      JSON.stringify(inners38.map((x) => x && x.case)),
  );

  // T39: 同一轮既有计划正文又有 tool_calls 时, 计划进 thinkingDelta 而不是
  //     textDelta。否则 UI 会堆 "Let me write…" 然后工具失败再堆一遍。
  sseQueue = [
    [
      { delta: { content: "Let me write AGENTS.md" } },
      {
        delta: {
          tool_calls: [
            {
              index: 0,
              id: "call_w2",
              type: "function",
              function: {
                name: "write_file",
                arguments: '{"path":"AGENTS.md","content":"# hi"}',
              },
            },
          ],
        },
      },
    ],
    [{ delta: { content: "写好了" } }],
  ];
  r = await wrapped.stream(
    svcAgent,
    mAgentRun,
    null,
    null,
    {},
    (async function* () {
      yield mkAgentReq("conv-t39", "写 AGENTS.md");
      await new Promise((rs) => setTimeout(rs, 300));
      yield new AgentClientMsgT({
        message: {
          case: "execClientMessage",
          value: new ExecClientMessageT({
            id: 1,
            execId: "call_w2",
            message: {
              case: "writeResult",
              value: new WriteResultT({ message: "WROTE-OK" }),
            },
          }),
        },
      });
    })(),
  );
  const inners39 = (await collect(r.message)).map(agentInner);
  const text39 = inners39
    .filter((x) => x && x.case === "textDelta")
    .map((x) => x.value.text)
    .join("");
  const think39 = inners39
    .filter((x) => x && x.case === "thinkingDelta")
    .map((x) => x.value.text)
    .join("");
  const started39 = inners39.find((x) => x && x.case === "toolCallStarted");
  T(
    "T39 工具轮次计划文案进thinking不进回复",
    text39 === "写好了" &&
      think39.indexOf("Let me write AGENTS.md") >= 0 &&
      !!started39 &&
      !started39.value.toolCall.tool.value.result,
    JSON.stringify(inners39.map((x) => x && x.case)) +
      " text=" +
      text39 +
      " think=" +
      think39,
  );

  // T40: Agent 可见回复必须边收边发 textDelta。旧逻辑把整段 SSE 攒成 thinking
  //     再在流结束后回放 textDelta，体感就是“不在流”（与上游快慢无关）。
  slowMode = true;
  sseScript = [
    { delta: { content: "A" } },
    { delta: { content: "B" } },
    { delta: { content: "C" } },
  ];
  const t40 = Date.now();
  r = await wrapped.stream(
    svcAgent,
    mAgentRun,
    null,
    null,
    {},
    oneMsg(mkAgentReq("conv-t40", "流")),
  );
  let firstTextAt = -1;
  const t40text = [];
  for await (const m of r.message) {
    const inner = agentInner(m);
    if (inner && inner.case === "textDelta") {
      if (firstTextAt < 0) firstTextAt = Date.now() - t40;
      t40text.push(inner.value.text);
    }
  }
  slowMode = false;
  T(
    "T40 agent textDelta 边收边发",
    t40text.join("") === "ABC" && firstTextAt >= 0 && firstTextAt < 120,
    "firstText=" + firstTextAt + "ms text=" + t40text.join(""),
  );

  // T41: reasoning_content + content in the SAME delta — both must survive.
  sseScript = [{ delta: { reasoning_content: "想", content: "答" } }];
  r = await wrapped.stream(
    svcAgent,
    mAgentRun,
    null,
    null,
    {},
    oneMsg(mkAgentReq("conv-t41", "问")),
  );
  const t41 = (await collect(r.message)).map(agentInner);
  const t41Think = t41
    .filter((x) => x && x.case === "thinkingDelta")
    .map((x) => x.value.text)
    .join("");
  const t41Text = t41
    .filter((x) => x && x.case === "textDelta")
    .map((x) => x.value.text)
    .join("");
  T(
    "T41 reasoning+content同delta两者都保留",
    t41Think.indexOf("想") >= 0 && t41Text.indexOf("答") >= 0,
    "think=" + t41Think + " text=" + t41Text,
  );

  // T42: same delta for Chat path — reasoning + content both survive.
  sseScript = [{ delta: { reasoning_content: "想", content: "答" } }];
  r = await wrapped.stream(svcChat, mUnified, null, null, {}, oneMsg(chatReq));
  const t42 = await collect(r.message);
  T(
    "T42 Chat reasoning+content同delta两者都保留",
    t42[0] &&
      t42[0].thinking instanceof ThinkingT &&
      t42[0].thinking.text === "想" &&
      t42[1] &&
      t42[1].text === "答",
    JSON.stringify(
      t42.map((m) =>
        m && m.thinking && m.thinking.text
          ? "think:" + m.thinking.text
          : (m && m.text) || "?",
      ),
    ),
  );

  // T43: baked CFG is stale; live GET /config must win before the upstream call.
  // T58/T59 (v1.6.18): /config is token-gated. Mock mirrors Gateway policy:
  //   valid x-cm-token → full config; tokenless → redacted (apiKey/extraHeaders/
  //   logToken omitted, NOT emptied); wrong token → 403.
  const SESSION_TOKEN = "t58-session-token-0123456789abcdef";
  const cfgSrvSeenTokens = [];
  const cfgSrv = http.createServer((req, res) => {
    if (req.method === "GET" && String(req.url || "").startsWith("/config")) {
      const tok = req.headers["x-cm-token"];
      cfgSrvSeenTokens.push(tok === undefined ? null : String(tok));
      if (tok !== undefined && tok !== SESSION_TOKEN) {
        res.writeHead(403);
        res.end();
        return;
      }
      const liveCfg = {
        enabled: true,
        baseUrl: `http://127.0.0.1:${PORT}/v1`,
        apiKey: "sk-test-key",
        defaultModel: "hot-swap-model",
        modelMapping: { "*": "hot-swap-model" },
        logToken: SESSION_TOKEN,
      };
      if (tok === undefined) {
        delete liveCfg.apiKey;
        delete liveCfg.logToken;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(liveCfg));
      return;
    }
    res.writeHead(204);
    res.end();
  });
  await new Promise((rs) => cfgSrv.listen(0, "127.0.0.1", rs));
  const livePort = cfgSrv.address().port;
  const wrapLive = new Function(
    runtimeSrc.replace(
      JSON.stringify(cfg),
      JSON.stringify({
        ...cfg,
        logPort: livePort,
        logToken: SESSION_TOKEN,
        defaultModel: "stale-model",
        modelMapping: { "*": "stale-model" },
      }),
    ) + "\n;return globalThis.__CURSOR_CM__.wrap;",
  )()(origTransport);
  sseScript = [{ delta: { content: "ok" } }];
  r = await wrapLive.stream(svcChat, mUnified, null, null, {}, oneMsg(chatReq));
  await collect(r.message);
  T(
    "T43 热切换从 Gateway 拉模型",
    lastRequestBody.model === "hot-swap-model",
    String(lastRequestBody.model),
  );

  // T58: runtime /config fetch must carry the baked session token; the mock
  //      rejects wrong tokens (403) and redacts secrets for tokenless callers.
  const tokenlessRes = await fetch(`http://127.0.0.1:${livePort}/config`);
  const tokenlessCfg = await tokenlessRes.json();
  const wrongRes = await fetch(`http://127.0.0.1:${livePort}/config`, {
    headers: { "x-cm-token": "wrong-token" },
  });
  T(
    "T58 /config带token+无token脱敏/错token403",
    cfgSrvSeenTokens.includes(SESSION_TOKEN) &&
      tokenlessRes.status === 200 &&
      tokenlessCfg.apiKey === undefined &&
      tokenlessCfg.logToken === undefined &&
      tokenlessCfg.defaultModel === "hot-swap-model" &&
      wrongRes.status === 403,
    JSON.stringify({
      seen: cfgSrvSeenTokens,
      tokenlessKeys: Object.keys(tokenlessCfg),
      wrong: wrongRes.status,
    }),
  );

  // T59: old inject (no logToken baked) degrades gracefully — redacted live
  //      config must not wipe the baked apiKey; model hot-swap still works.
  const wrapOld = new Function(
    runtimeSrc.replace(
      JSON.stringify(cfg),
      JSON.stringify({
        ...cfg,
        logPort: livePort,
        defaultModel: "stale-model",
        modelMapping: { "*": "stale-model" },
      }),
    ) + "\n;return globalThis.__CURSOR_CM__.wrap;",
  )()(origTransport);
  sseScript = [{ delta: { content: "ok" } }];
  r = await wrapOld.stream(svcChat, mUnified, null, null, {}, oneMsg(chatReq));
  await collect(r.message);
  await new Promise((rs) => cfgSrv.close(rs));
  T(
    "T59 旧inject(无token)保留baked apiKey+热切换仍生效",
    lastRequestBody.model === "hot-swap-model" &&
      lastRequestAuth === "Bearer sk-test-key" &&
      cfgSrvSeenTokens.includes(null),
    JSON.stringify({
      model: lastRequestBody.model,
      auth: lastRequestAuth,
      seen: cfgSrvSeenTokens,
    }),
  );

  // T44: agent edit_file 本地搜索替换 — 注入环境无 require(ESM extension host
  //     场景: new Function 作用域拿不到 require, globalThis.require 不存在,
  //     process.mainModule 在 Node 26 已移除), 必须经 process.getBuiltinModule
  //     拿到 fs。全程不走 exec 通道, Completed 用 UI 层 EditResult.success。
  const t44Path = "/tmp/cm-edit-t44-" + process.pid + ".txt";
  fs.writeFileSync(t44Path, "line1\nOLD\nline3\n", "utf8");
  sseQueue = [
    [
      {
        delta: {
          tool_calls: [
            {
              index: 0,
              id: "call_e",
              type: "function",
              function: {
                name: "edit_file",
                arguments: JSON.stringify({
                  path: t44Path,
                  old_string: "OLD",
                  new_string: "NEW",
                }),
              },
            },
          ],
        },
      },
    ],
    [{ delta: { content: "改好了" } }],
  ];
  const b44 = requestBodies.length;
  r = await wrapped.stream(
    svcAgent,
    mAgentRun,
    null,
    null,
    {},
    oneMsg(mkAgentReq("conv-t44", "改文件")),
  );
  const srv44 = await collect(r.message);
  const inners44 = srv44.map(agentInner);
  const started44 = inners44.find((x) => x && x.case === "toolCallStarted");
  const completed44 = inners44.find(
    (x) => x && x.case === "toolCallCompleted",
  );
  const text44 = inners44
    .filter((x) => x && x.case === "textDelta")
    .map((x) => x.value.text)
    .join("");
  const body44b = requestBodies[b44 + 1] || {};
  const tool44 =
    body44b.messages && body44b.messages.find((m) => m.role === "tool");
  let disk44 = null;
  try {
    disk44 = fs.readFileSync(t44Path, "utf8");
  } catch (e) {
    /* noop */
  }
  try {
    fs.unlinkSync(t44Path);
  } catch (e) {
    /* noop */
  }
  const cpRes44 =
    completed44 &&
    completed44.value.toolCall.tool &&
    completed44.value.toolCall.tool.value.result;
  T(
    "T44 agent edit_file 本地执行(无 require 环境)",
    !!started44 &&
      started44.value.toolCall.tool.case === "editToolCall" &&
      started44.value.toolCall.tool.value.args instanceof EditArgsT &&
      started44.value.toolCall.tool.value.args.path === t44Path &&
      !started44.value.toolCall.tool.value.result &&
      srv44.every(
        (m) => !(m.message && m.message.case === "execServerMessage"),
      ) &&
      disk44 === "line1\nNEW\nline3\n" &&
      !!cpRes44 &&
      cpRes44 instanceof EditResultT &&
      cpRes44.result &&
      cpRes44.result.case === "success" &&
      cpRes44.result.value.path === t44Path &&
      cpRes44.result.value.afterFullFileContent === "line1\nNEW\nline3\n" &&
      cpRes44.result.value.message === "File edited successfully" &&
      text44 === "改好了" &&
      inners44.filter((x) => x && x.case === "turnEnded").length === 1 &&
      !!tool44 &&
      tool44.tool_call_id === "call_e" &&
      tool44.content.includes("File edited successfully") &&
      !tool44.content.includes("filesystem not available"),
    "disk=" +
      JSON.stringify(disk44) +
      " toolMsg=" +
      (tool44 && tool44.content.slice(0, 120)) +
      " cases=" +
      JSON.stringify(inners44.map((x) => x && x.case)),
  );

  // T45: edit_file old_string 未命中 — 错误回传模型, 文件不动, turn 正常收尾
  const t45Path = "/tmp/cm-edit-t45-" + process.pid + ".txt";
  fs.writeFileSync(t45Path, "AAAA", "utf8");
  sseQueue = [
    [
      {
        delta: {
          tool_calls: [
            {
              index: 0,
              id: "call_e2",
              type: "function",
              function: {
                name: "edit_file",
                arguments: JSON.stringify({
                  path: t45Path,
                  old_string: "NOPE",
                  new_string: "B",
                }),
              },
            },
          ],
        },
      },
    ],
    [{ delta: { content: "没改成" } }],
  ];
  const b45 = requestBodies.length;
  r = await wrapped.stream(
    svcAgent,
    mAgentRun,
    null,
    null,
    {},
    oneMsg(mkAgentReq("conv-t45", "改不到")),
  );
  const srv45 = await collect(r.message);
  const inners45 = srv45.map(agentInner);
  const completed45 = inners45.find(
    (x) => x && x.case === "toolCallCompleted",
  );
  const body45b = requestBodies[b45 + 1] || {};
  const tool45 =
    body45b.messages && body45b.messages.find((m) => m.role === "tool");
  let disk45 = null;
  try {
    disk45 = fs.readFileSync(t45Path, "utf8");
  } catch (e) {
    /* noop */
  }
  try {
    fs.unlinkSync(t45Path);
  } catch (e) {
    /* noop */
  }
  const cpRes45 =
    completed45 &&
    completed45.value.toolCall.tool &&
    completed45.value.toolCall.tool.value.result;
  T(
    "T45 edit_file old_string 未命中(错误回传+收尾)",
    disk45 === "AAAA" &&
      !!tool45 &&
      tool45.content.includes("old_string not found") &&
      inners45.filter((x) => x && x.case === "turnEnded").length === 1 &&
      !!cpRes45 &&
      cpRes45 instanceof EditResultT &&
      cpRes45.result &&
      cpRes45.result.case === "success" &&
      typeof cpRes45.result.value.message === "string" &&
      cpRes45.result.value.message.includes("old_string not found"),
    "disk=" +
      JSON.stringify(disk45) +
      " toolMsg=" +
      (tool45 && tool45.content.slice(0, 120)),
  );

  // T46: 不限制工具回合。旧配置 agentMaxToolRounds=1 也必须两轮都执行。
  const t46Path = "/tmp/cm-rounds-t46-" + process.pid + ".txt";
  fs.writeFileSync(t46Path, "orig", "utf8");
  sseQueue = [
    [
      {
        delta: {
          tool_calls: [
            {
              index: 0,
              id: "call_r1",
              type: "function",
              function: {
                name: "edit_file",
                arguments: JSON.stringify({
                  path: t46Path,
                  old_string: "orig",
                  new_string: "one",
                }),
              },
            },
          ],
        },
      },
    ],
    [
      {
        delta: {
          tool_calls: [
            {
              index: 0,
              id: "call_r2",
              type: "function",
              function: {
                name: "edit_file",
                arguments: JSON.stringify({
                  path: t46Path,
                  old_string: "one",
                  new_string: "two",
                }),
              },
            },
          ],
        },
      },
    ],
    [{ delta: { content: "done" } }],
  ];
  const wrap46 = new Function(
    runtimeSrc.replace(
      JSON.stringify(cfg),
      JSON.stringify({ ...cfg, agentMaxToolRounds: 1 }),
    ) + "\n;return globalThis.__CURSOR_CM__.wrap;",
  )()(origTransport);
  const b46 = requestBodies.length;
  r = await wrap46.stream(
    svcAgent,
    mAgentRun,
    null,
    null,
    {},
    oneMsg(mkAgentReq("conv-t46", "不限制回合")),
  );
  const srv46 = await collect(r.message);
  const inners46 = srv46.map(agentInner);
  const completed46 = inners46.filter(
    (x) => x && x.case === "toolCallCompleted",
  );
  const turn46 = inners46.filter((x) => x && x.case === "turnEnded");
  const text46 = inners46
    .filter((x) => x && x.case === "textDelta")
    .map((x) => x.value.text)
    .join("");
  const toolsSent46 = requestBodies
    .slice(b46)
    .every((b) => Array.isArray(b.tools) && b.tools.length > 0);
  let disk46 = null;
  try {
    disk46 = fs.readFileSync(t46Path, "utf8");
  } catch (e) {
    /* noop */
  }
  try {
    fs.unlinkSync(t46Path);
  } catch (e) {
    /* noop */
  }
  T(
    "T46 工具回合不设上限",
    completed46.length === 2 &&
      turn46.length === 1 &&
      disk46 === "two" &&
      text46 === "done" &&
      toolsSent46 &&
      requestBodies.length - b46 === 3,
    "completed=" +
      completed46.length +
      " turn=" +
      turn46.length +
      " disk=" +
      JSON.stringify(disk46) +
      " text=" +
      JSON.stringify(text46) +
      " tools=" +
      toolsSent46 +
      " upstream=" +
      (requestBodies.length - b46),
  );

  // T47: finish_reason=length + tool 参数被截断 — 禁止以空参执行工具。
  //     必须: ① 发截断警告 ② 不执行工具(无 Started/Completed, 文件不动)
  //     ③ 截断错误回传模型 ④ 正常 turnEnded 收尾
  const t47Path = "/tmp/cm-trunc-t47-" + process.pid + ".txt";
  fs.writeFileSync(t47Path, "KEEP", "utf8");
  sseQueue = [
    [
      {
        delta: {
          tool_calls: [
            {
              index: 0,
              id: "call_t",
              type: "function",
              function: {
                name: "edit_file",
                arguments: '{"path":"' + t47Path + '","old_st',
              },
            },
          ],
        },
        finish: "length",
      },
    ],
    [{ delta: { content: "ok" } }],
  ];
  const b47 = requestBodies.length;
  r = await wrapped.stream(
    svcAgent,
    mAgentRun,
    null,
    null,
    {},
    oneMsg(mkAgentReq("conv-t47", "截断参数")),
  );
  const srv47 = await collect(r.message);
  const inners47 = srv47.map(agentInner);
  const started47 = inners47.find((x) => x && x.case === "toolCallStarted");
  const completed47 = inners47.find(
    (x) => x && x.case === "toolCallCompleted",
  );
  const text47 = inners47
    .filter((x) => x && x.case === "textDelta")
    .map((x) => x.value.text)
    .join("");
  const turn47 = inners47.filter((x) => x && x.case === "turnEnded");
  const body47b = requestBodies[b47 + 1] || {};
  const tool47 =
    body47b.messages && body47b.messages.find((m) => m.role === "tool");
  let disk47 = null;
  try {
    disk47 = fs.readFileSync(t47Path, "utf8");
  } catch (e) {
    /* noop */
  }
  try {
    fs.unlinkSync(t47Path);
  } catch (e) {
    /* noop */
  }
  T(
    "T47 截断工具参数不执行+警告",
    !started47 &&
      !completed47 &&
      disk47 === "KEEP" &&
      /truncated/i.test(text47) &&
      turn47.length === 1 &&
      requestBodies.length - b47 === 2 &&
      !!tool47 &&
      /invalid tool arguments|truncated/i.test(tool47.content) &&
      !/path is required/.test(tool47.content),
    "text=" +
      JSON.stringify(text47.slice(0, 160)) +
      " disk=" +
      JSON.stringify(disk47) +
      " started=" +
      !!started47 +
      " toolMsg=" +
      (tool47 && tool47.content.slice(0, 120)),
  );

  // T48: 只有 reasoning_content、没有 content — 可见回复用推理文本，不是空回复占位。
  sseScript = [{ delta: { reasoning_content: "最终答案在思考里" } }];
  r = await wrapped.stream(
    svcAgent,
    mAgentRun,
    null,
    null,
    {},
    oneMsg(mkAgentReq("conv-t48", "只思考")),
  );
  const inners48 = (await collect(r.message)).map(agentInner);
  const text48 = inners48
    .filter((x) => x && x.case === "textDelta")
    .map((x) => x.value.text)
    .join("");
  const think48 = inners48
    .filter((x) => x && x.case === "thinkingDelta")
    .map((x) => x.value.text)
    .join("");
  T(
    "T48 reasoning-only 作为可见回复",
    text48 === "最终答案在思考里" &&
      think48.indexOf("最终答案在思考里") >= 0 &&
      text48.indexOf("empty response") < 0 &&
      inners48.filter((x) => x && x.case === "turnEnded").length === 1,
    JSON.stringify(text48),
  );

  // T49: content parts 数组不能被 String() 成 [object Object]。
  sseScript = [
    {
      delta: {
        content: [
          { type: "text", text: "段落" },
          { type: "text", text: "甲" },
        ],
      },
    },
  ];
  r = await wrapped.stream(
    svcAgent,
    mAgentRun,
    null,
    null,
    {},
    oneMsg(mkAgentReq("conv-t49", "parts")),
  );
  const text49 = (await collect(r.message))
    .map(agentInner)
    .filter((x) => x && x.case === "textDelta")
    .map((x) => x.value.text)
    .join("");
  T(
    "T49 content parts 拼成文本",
    text49 === "段落甲",
    JSON.stringify(text49),
  );

  // T50: 没有 delta，正文在 message.content（部分网关的非流式块）。
  sseScript = [{ message: { role: "assistant", content: "来自message" } }];
  r = await wrapped.stream(
    svcAgent,
    mAgentRun,
    null,
    null,
    {},
    oneMsg(mkAgentReq("conv-t50", "message")),
  );
  const text50 = (await collect(r.message))
    .map(agentInner)
    .filter((x) => x && x.case === "textDelta")
    .map((x) => x.value.text)
    .join("");
  T(
    "T50 message.content 可见",
    text50 === "来自message",
    JSON.stringify(text50),
  );

  // T51: 未知工具名不结束回合。错误回传模型，下一轮文本成为回复。
  sseQueue = [
    [
      {
        delta: {
          tool_calls: [
            {
              index: 0,
              id: "call_unknown",
              type: "function",
              function: { name: "not_a_tool", arguments: "{}" },
            },
          ],
        },
      },
    ],
    [{ delta: { content: "改用文本" } }],
  ];
  const b51 = requestBodies.length;
  r = await wrapped.stream(
    svcAgent,
    mAgentRun,
    null,
    null,
    {},
    oneMsg(mkAgentReq("conv-t51", "未知工具")),
  );
  const inners51 = (await collect(r.message)).map(agentInner);
  const text51 = inners51
    .filter((x) => x && x.case === "textDelta")
    .map((x) => x.value.text)
    .join("");
  const body51 = requestBodies[b51 + 1] || {};
  const tool51 =
    body51.messages && body51.messages.find((m) => m.role === "tool");
  T(
    "T51 未知工具回错后继续",
    text51 === "改用文本" &&
      text51.indexOf("empty response") < 0 &&
      !inners51.find((x) => x && x.case === "toolCallStarted") &&
      requestBodies.length - b51 === 2 &&
      !!tool51 &&
      /unknown tool/.test(tool51.content) &&
      inners51.filter((x) => x && x.case === "turnEnded").length === 1,
    "text=" +
      JSON.stringify(text51) +
      " upstream=" +
      (requestBodies.length - b51) +
      " tool=" +
      (tool51 && tool51.content),
  );

  // T52: Chat 通道只有 reasoning 时，可见文本是推理内容。
  sseScript = [{ delta: { reasoning_content: "只有思考" } }];
  r = await wrapped.stream(svcChat, mUnified, null, null, {}, oneMsg(chatReq));
  const msgs52 = await collect(r.message);
  const think52 = msgs52.find((m) => m && m.thinking instanceof ThinkingT);
  const textMsg52 = msgs52.find((m) => m && m.text);
  T(
    "T52 Chat reasoning-only 作为可见回复",
    !!think52 &&
      think52.thinking.text === "只有思考" &&
      !!textMsg52 &&
      textMsg52.text === "只有思考" &&
      textMsg52.text.indexOf("empty response") < 0,
    JSON.stringify(msgs52.map((m) => (m && (m.text || (m.thinking && m.thinking.text))) || "")),
  );

  function wrapCfg(extra) {
    return new Function(
      runtimeSrc.replace(
        JSON.stringify(cfg),
        JSON.stringify({ ...cfg, ...(extra || {}) }),
      ) + "\n;return globalThis.__CURSOR_CM__.wrap;",
    )()(origTransport);
  }

  // T53: /chat/completions 404 且错误指向 Responses API → 同一回合改走 /responses，并记住协议。
  responsesOnly = true;
  try {
    sseQueue = [
      [{ response: { type: "response.output_text.delta", delta: "来自responses" } }],
      [{ response: { type: "response.output_text.delta", delta: "第二次" } }],
    ];
    const wrap53 = wrapCfg();
    const b53 = requestBodies.length;
    r = await wrap53.stream(
      svcAgent,
      mAgentRun,
      null,
      null,
      {},
      oneMsg(mkAgentReq("conv-t53", "探测协议")),
    );
    const text53 = (await collect(r.message))
      .map(agentInner)
      .filter((x) => x && x.case === "textDelta")
      .map((x) => x.value.text)
      .join("");
    r = await wrap53.stream(
      svcAgent,
      mAgentRun,
      null,
      null,
      {},
      oneMsg(mkAgentReq("conv-t53b", "记住协议")),
    );
    await collect(r.message);
    const bodies53 = requestBodies.slice(b53);
    T(
      "T53 Chat 404 后改走 Responses 并记住",
      text53 === "来自responses" &&
        bodies53.length === 3 &&
        Array.isArray(bodies53[0].messages) &&
        !bodies53[0].input &&
        Array.isArray(bodies53[1].input) &&
        !bodies53[1].messages &&
        bodies53[1].input.some((item) => item.content === "探测协议") &&
        typeof bodies53[1].max_output_tokens === "number" &&
        Array.isArray(bodies53[2].input) &&
        !bodies53[2].messages,
      "text=" +
        JSON.stringify(text53) +
        " n=" +
        bodies53.length +
        " kinds=" +
        bodies53
          .map((b) => (b.input ? "responses" : b.messages ? "chat" : "?"))
          .join(","),
    );
  } finally {
    responsesOnly = false;
  }

  // T54: Base URL 以 /responses 结尾时直接走 Responses，工具参数不重复拼接。
  const t54Path = "/tmp/cm-responses-t54-" + process.pid + ".txt";
  fs.writeFileSync(t54Path, "orig", "utf8");
  const t54Args = JSON.stringify({
    path: t54Path,
    old_string: "orig",
    new_string: "next",
  });
  sseQueue = [
    [
      {
        response: {
          type: "response.output_item.added",
          output_index: 0,
          item: {
            type: "function_call",
            call_id: "call_r54",
            name: "edit_file",
            arguments: "",
          },
        },
      },
      {
        response: {
          type: "response.function_call_arguments.delta",
          output_index: 0,
          delta: t54Args,
        },
      },
      {
        response: {
          type: "response.output_item.done",
          output_index: 0,
          item: {
            type: "function_call",
            call_id: "call_r54",
            name: "edit_file",
            arguments: t54Args,
          },
        },
      },
    ],
    [
      { response: { type: "response.reasoning_summary_text.delta", delta: "想" } },
      { response: { type: "response.output_text.delta", delta: "改好了" } },
    ],
  ];
  const wrap54 = wrapCfg({
    baseUrl: `http://127.0.0.1:${PORT}/v1/responses`,
  });
  const b54 = requestBodies.length;
  r = await wrap54.stream(
    svcAgent,
    mAgentRun,
    null,
    null,
    {},
    oneMsg(mkAgentReq("conv-t54", "改文件")),
  );
  const inners54 = (await collect(r.message)).map(agentInner);
  const text54 = inners54
    .filter((x) => x && x.case === "textDelta")
    .map((x) => x.value.text)
    .join("");
  const think54 = inners54
    .filter((x) => x && x.case === "thinkingDelta")
    .map((x) => x.value.text)
    .join("");
  const bodies54 = requestBodies.slice(b54);
  const follow54 = bodies54[1] || {};
  const calls54 = (follow54.input || []).filter((item) => item.type === "function_call");
  const outs54 = (follow54.input || []).filter(
    (item) => item.type === "function_call_output",
  );
  let disk54 = null;
  try {
    disk54 = fs.readFileSync(t54Path, "utf8");
  } catch (e) {
    /* noop */
  }
  try {
    fs.unlinkSync(t54Path);
  } catch (e) {
    /* noop */
  }
  T(
    "T54 Responses 工具回合",
    disk54 === "next" &&
      text54 === "改好了" &&
      think54.indexOf("想") >= 0 &&
      bodies54.length === 2 &&
      !bodies54[0].messages &&
      Array.isArray(bodies54[0].tools) &&
      bodies54[0].tools.some((t) => t.name === "edit_file" && !t.function) &&
      calls54.length === 1 &&
      calls54[0].call_id === "call_r54" &&
      calls54[0].arguments === t54Args &&
      outs54.length === 1,
    "disk=" +
      JSON.stringify(disk54) +
      " text=" +
      JSON.stringify(text54) +
      " n=" +
      bodies54.length +
      " calls=" +
      calls54.length,
  );

  // T55: Base URL 以 /chat/completions 结尾时不重复拼接路径。
  sseScript = [{ delta: { content: "仍走chat" } }];
  const wrap55 = wrapCfg({
    baseUrl: `http://127.0.0.1:${PORT}/v1/chat/completions`,
  });
  const b55 = requestBodies.length;
  r = await wrap55.stream(
    svcAgent,
    mAgentRun,
    null,
    null,
    {},
    oneMsg(mkAgentReq("conv-t55", "chat路径")),
  );
  const text55 = (await collect(r.message))
    .map(agentInner)
    .filter((x) => x && x.case === "textDelta")
    .map((x) => x.value.text)
    .join("");
  const body55 = requestBodies[b55] || {};
  T(
    "T55 显式 /chat/completions 路径",
    text55 === "仍走chat" &&
      Array.isArray(body55.messages) &&
      !body55.input &&
      requestBodies.length - b55 === 1,
    "text=" + JSON.stringify(text55) + " keys=" + Object.keys(body55).join(","),
  );

  // T56: 只有 response.completed、没有 delta 时，正文从 output 里取出。
  sseScript = [
    {
      response: {
        type: "response.completed",
        response: {
          output: [
            {
              type: "message",
              content: [{ type: "output_text", text: "整段" }],
            },
          ],
        },
      },
    },
  ];
  const wrap56 = wrapCfg({
    baseUrl: `http://127.0.0.1:${PORT}/v1/responses`,
  });
  r = await wrap56.stream(
    svcAgent,
    mAgentRun,
    null,
    null,
    {},
    oneMsg(mkAgentReq("conv-t56", "completed")),
  );
  const text56 = (await collect(r.message))
    .map(agentInner)
    .filter((x) => x && x.case === "textDelta")
    .map((x) => x.value.text)
    .join("");
  T("T56 Responses completed 正文", text56 === "整段", JSON.stringify(text56));

  // T57: agent run_terminal_cmd — ShellArgs 必须携带 parsing_result
  //     (Cursor 3.24 LocalShellExecutor: 缺失时直接返回 spawnError
  //      "Parsing result is required", 模型会因此判定终端损坏转投 web_fetch)
  sseQueue = [
    [
      {
        delta: {
          tool_calls: [
            {
              index: 0,
              id: "call_shell",
              type: "function",
              function: {
                name: "run_terminal_cmd",
                arguments: '{"command":"echo SHELL-OK","working_directory":"/tmp"}',
              },
            },
          ],
        },
      },
    ],
    [{ delta: { content: "命令已执行" } }],
  ];
  const b57 = requestBodies.length;
  r = await wrapped.stream(
    svcAgent,
    mAgentRun,
    null,
    null,
    {},
    (async function* () {
      yield mkAgentReq("conv-t57", "跑个命令");
      await new Promise((rs) => setTimeout(rs, 300));
      yield new AgentClientMsgT({
        message: {
          case: "execClientMessage",
          value: new ExecClientMessageT({
            id: 1,
            execId: "call_shell",
            message: {
              case: "shellResult",
              value: new ShellResultT({
                result: {
                  case: "shellSuccess",
                  value: new ShellSuccessT({
                    command: "echo SHELL-OK",
                    exitCode: 0,
                    stdout: "SHELL-OK\n",
                  }),
                },
              }),
            },
          }),
        },
      });
    })(),
  );
  const srv57 = await collect(r.message);
  const inners57 = srv57.map(agentInner);
  const started57 = inners57.find((x) => x && x.case === "toolCallStarted");
  const completed57 = inners57.find(
    (x) => x && x.case === "toolCallCompleted",
  );
  const execMsg57 = srv57.find(
    (m) => m.message && m.message.case === "execServerMessage",
  );
  const ex57 = execMsg57 && execMsg57.message.value.message;
  const text57 = inners57
    .filter((x) => x && x.case === "textDelta")
    .map((x) => x.value.text)
    .join("");
  const body57 = requestBodies[b57 + 1] || {};
  const tool57 =
    body57.messages && body57.messages.find((m) => m.role === "tool");
  T(
    "T57 agent shell(exec 带 parsing_result+完整往返)",
    !!started57 &&
      started57.value.toolCall.tool.case === "shellToolCall" &&
      !started57.value.toolCall.tool.value.result &&
      !!ex57 &&
      ex57.case === "shellArgs" &&
      ex57.value instanceof ShellArgsT &&
      ex57.value.command === "echo SHELL-OK" &&
      ex57.value.workingDirectory === "/tmp" &&
      ex57.value.toolCallId === "call_shell" &&
      !!ex57.value.parsingResult &&
      ex57.value.parsingResult instanceof ShellCommandParsingResultT &&
      !!ex57.value.parsingResult.command &&
      ex57.value.parsingResult.command.fullText === "echo SHELL-OK" &&
      ex57.value.parsingResult.hasRedirects === false &&
      ex57.value.parsingResult.hasCommandSubstitution === false &&
      !!completed57 &&
      completed57.value.toolCall.tool.case === "shellToolCall" &&
      completed57.value.toolCall.tool.value.result instanceof ShellResultT &&
      text57 === "命令已执行" &&
      !!tool57 &&
      tool57.content.includes("SHELL-OK"),
    JSON.stringify({
      inners: inners57.map((x) => x && x.case),
      exec: ex57 && ex57.case,
      parsing: !!(ex57 && ex57.value && ex57.value.parsingResult),
      tool: tool57 && tool57.content.slice(0, 120),
    }),
  );

  // ================= Cursor 3.32.24 形状兼容 (T60-T62) =================
  // 3.32 renderer 的 InteractionUpdate/ExecServerMessage/ShellArgs 字段号与
  // case 集合都和旧 mock 不同; runtime 按 localName 内省, 必须无感兼容。
  const mAgentRun332 = { name: "Run", O: AgentServerMsg332T, kind: 3 };
  const mkAgentReq332 = (convId, text) =>
    new AgentClientMsg332T({
      message: {
        case: "runRequest",
        value: {
          conversationId: convId,
          action: new AgentActionT({
            action: {
              case: "userMessageAction",
              value: new AgentUserMessageActionT({
                userMessage: new AgentUserMessageT({ text }),
              }),
            },
          }),
        },
      },
    });

  // T60: 3.32 InteractionUpdate 含 runtime 不认识的 oneof case
  //     (tool_call_delta=15 内嵌 shellToolCallDelta / shell_output_delta=12),
  //     且字段号与旧 mock 完全不同 —— 纯文本往返必须正常:
  //     心跳预发 + textDelta 边收边发 + turnEnded 恰好一次,
  //     且 runtime 绝不发射未知 case (内省合成只走已知字段)。
  sseScript = [{ delta: { content: "你好" } }, { delta: { content: "332" } }];
  r = await wrapped.stream(
    svcAgent,
    mAgentRun332,
    null,
    null,
    {},
    oneMsg(mkAgentReq332("conv-t60", "打个招呼")),
  );
  const srv60 = await collect(r.message);
  const inners60 = srv60.map(agentInner);
  const known60 = ["heartbeat", "thinkingDelta", "textDelta", "turnEnded"];
  T(
    "T60 3.32 InteractionUpdate未知case容忍(toolCallDelta/shellOutputDelta)",
    srv60.every((m) => m instanceof AgentServerMsg332T) &&
      inners60[0] &&
      inners60[0].case === "heartbeat" &&
      inners60
        .filter((x) => x && x.case === "textDelta")
        .map((x) => x.value.text)
        .join("") === "你好332" &&
      inners60.filter((x) => x && x.case === "turnEnded").length === 1 &&
      inners60.every((x) => x && known60.indexOf(x.case) >= 0),
    JSON.stringify(inners60.map((x) => x && x.case)),
  );

  // T61: 3.32 ShellArgs 执行往返 —— T57 不变量在新 parsing_result 形状下仍成立:
  //     parsing_result 永远被设置 (parsingFailed=false/hasRedirects=false/
  //     hasCommandSubstitution=false); 3.32 形状没有 command 字段,
  //     runtime 不得虚构; exec case 仍是 shellArgs (不是新 shellStreamArgs);
  //     Started 无 result, Completed 合成 UI ShellResult(success oneof)。
  sseQueue = [
    [
      {
        delta: {
          tool_calls: [
            {
              index: 0,
              id: "call_shell332",
              type: "function",
              function: {
                name: "run_terminal_cmd",
                arguments:
                  '{"command":"echo SHELL-OK-332","working_directory":"/tmp"}',
              },
            },
          ],
        },
      },
    ],
    [{ delta: { content: "命令已执行332" } }],
  ];
  const b61 = requestBodies.length;
  r = await wrapped.stream(
    svcAgent,
    mAgentRun332,
    null,
    null,
    {},
    (async function* () {
      yield mkAgentReq332("conv-t61", "跑个命令");
      await new Promise((rs) => setTimeout(rs, 300));
      yield new AgentClientMsg332T({
        message: {
          case: "execClientMessage",
          value: new ExecClientMessage332T({
            id: 1,
            execId: "call_shell332",
            message: {
              case: "shellResult",
              value: new ShellResult332T({
                result: {
                  case: "success",
                  value: new ShellSuccessT({
                    command: "echo SHELL-OK-332",
                    exitCode: 0,
                    stdout: "SHELL-OK-332\n",
                  }),
                },
              }),
            },
          }),
        },
      });
    })(),
  );
  const srv61 = await collect(r.message);
  const inners61 = srv61.map(agentInner);
  const started61 = inners61.find((x) => x && x.case === "toolCallStarted");
  const completed61 = inners61.find(
    (x) => x && x.case === "toolCallCompleted",
  );
  const execMsg61 = srv61.find(
    (m) => m.message && m.message.case === "execServerMessage",
  );
  const ex61 = execMsg61 && execMsg61.message.value.message;
  const pr61 = ex61 && ex61.value && ex61.value.parsingResult;
  const text61 = inners61
    .filter((x) => x && x.case === "textDelta")
    .map((x) => x.value.text)
    .join("");
  const body61b = requestBodies[b61 + 1] || {};
  const tool61 =
    body61b.messages && body61b.messages.find((m) => m.role === "tool");
  T(
    "T61 3.32 shell往返(parsing_result新形状仍恒设置+无command字段)",
    !!started61 &&
      started61.value.toolCall.tool.case === "shellToolCall" &&
      !started61.value.toolCall.tool.value.result &&
      !!ex61 &&
      ex61.case === "shellArgs" &&
      ex61.value instanceof ShellArgs332T &&
      ex61.value.command === "echo SHELL-OK-332" &&
      ex61.value.workingDirectory === "/tmp" &&
      ex61.value.toolCallId === "call_shell332" &&
      !!pr61 &&
      pr61 instanceof ShellCommandParsingResult332T &&
      !pr61.parsingFailed &&
      pr61.hasRedirects === false &&
      pr61.hasCommandSubstitution === false &&
      pr61.command === undefined &&
      (!pr61.executableCommands || pr61.executableCommands.length === 0) &&
      !!completed61 &&
      completed61.value.toolCall.tool.case === "shellToolCall" &&
      completed61.value.toolCall.tool.value.result instanceof ShellResult332T &&
      completed61.value.toolCall.tool.value.result.result.case === "success" &&
      text61 === "命令已执行332" &&
      !!tool61 &&
      tool61.content.includes("SHELL-OK-332"),
    JSON.stringify({
      inners: inners61.map((x) => x && x.case),
      exec: ex61 && ex61.case,
      parsing: !!pr61,
      parsingType: pr61 && pr61.constructor.typeName,
      tool: tool61 && tool61.content.slice(0, 120),
    }),
  );

  // T62: 3.32 客户端新增的未知 case (interaction_response=6 /
  //     exec_client_control_message=5) 夹在工具结果之前 ——
  //     收集/结果匹配必须忽略它们, read_file 往返仍完整。
  sseQueue = [
    [
      {
        delta: {
          tool_calls: [
            {
              index: 0,
              id: "call_read332",
              type: "function",
              function: {
                name: "read_file",
                arguments: '{"path":"src/a.txt"}',
              },
            },
          ],
        },
      },
    ],
    [{ delta: { content: "读完了332" } }],
  ];
  const b62 = requestBodies.length;
  r = await wrapped.stream(
    svcAgent,
    mAgentRun332,
    null,
    null,
    {},
    (async function* () {
      yield mkAgentReq332("conv-t62", "读一下");
      await new Promise((rs) => setTimeout(rs, 250));
      yield new AgentClientMsg332T({
        message: {
          case: "interactionResponse",
          value: new InteractionResponse332T({}),
        },
      });
      yield new AgentClientMsg332T({
        message: {
          case: "execClientControlMessage",
          value: new ExecClientControl332T({}),
        },
      });
      yield new AgentClientMsg332T({
        message: {
          case: "execClientMessage",
          value: new ExecClientMessage332T({
            id: 1,
            execId: "call_read332",
            message: {
              case: "readResult",
              value: new ReadFileResultT({ content: "READ-332-CONTENT" }),
            },
          }),
        },
      });
    })(),
  );
  const srv62 = await collect(r.message);
  const inners62 = srv62.map(agentInner);
  const started62 = inners62.find((x) => x && x.case === "toolCallStarted");
  const completed62 = inners62.find(
    (x) => x && x.case === "toolCallCompleted",
  );
  const execMsg62 = srv62.find(
    (m) => m.message && m.message.case === "execServerMessage",
  );
  const ex62 = execMsg62 && execMsg62.message.value.message;
  const body62b = requestBodies[b62 + 1] || {};
  const tool62 =
    body62b.messages && body62b.messages.find((m) => m.role === "tool");
  T(
    "T62 3.32未知客户端case容忍(interactionResponse不破坏工具往返)",
    !!started62 &&
      started62.value.toolCall.tool.case === "readToolCall" &&
      !started62.value.toolCall.tool.value.result &&
      !!ex62 &&
      ex62.case === "readArgs" &&
      ex62.value.path === "src/a.txt" &&
      !!completed62 &&
      completed62.value.toolCall.tool.value.result instanceof ReadFileResultT &&
      inners62.filter((x) => x && x.case === "turnEnded").length === 1 &&
      inners62
        .filter((x) => x && x.case === "textDelta")
        .map((x) => x.value.text)
        .join("") === "读完了332" &&
      !!tool62 &&
      tool62.content.includes("READ-332-CONTENT"),
    JSON.stringify({
      inners: inners62.map((x) => x && x.case),
      exec: ex62 && ex62.case,
      tool: tool62 && tool62.content.slice(0, 120),
    }),
  );
}
