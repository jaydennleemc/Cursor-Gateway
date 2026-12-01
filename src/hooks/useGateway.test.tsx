// @vitest-environment jsdom
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AppConfig, AppStatus } from "../types";
import { redactSecrets, useGateway } from "./useGateway";

vi.mock("../api", () => ({
  getStatus: vi.fn(),
  getConfig: vi.fn(),
  saveConfig: vi.fn(),
  startPatch: vi.fn(),
  stopRestore: vi.fn(),
  openCursor: vi.fn(),
  quitCursor: vi.fn(),
  testConnection: vi.fn(),
}));

import * as api from "../api";

const config: AppConfig = {
  enabled: true,
  baseUrl: "https://api.deepseek.com/v1",
  apiKey: "sk-test",
  defaultModel: "deepseek-chat",
  modelMapping: { "*": "deepseek-chat" },
  interceptMethods: [],
  extraHeaders: {},
  blockUsageGate: true,
  agentTools: true,
  agentToolTimeoutMs: 120000,
  maxTokens: 32768,
  agentContext: {
    env: true,
    rules: true,
    repo: true,
    layout: true,
    layoutMaxDepth: 4,
    layoutMaxLines: 160,
    mcp: true,
    mcpToolSchemas: true,
  },
};

function statusWith(patched: number): AppStatus {
  return {
    cursorFound: true,
    cursorRoot: "/x",
    cursorRunning: false,
    cursorVersion: "3.21.18",
    patchedVersion: "3.21.18",
    targets: [0, 1, 2].map((i) => ({
      name: `f${i}.js`,
      path: `/x/f${i}.js`,
      exists: true,
      patched: i < patched,
      backup: patched > 0,
    })),
    productJson: "/x/product.json",
    configPath: "/cfg",
    proxyRunning: false,
    proxyPort: null,
    proxyUpstream: null,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(api.getStatus).mockResolvedValue(statusWith(0));
  vi.mocked(api.getConfig).mockResolvedValue(config);
  vi.mocked(api.saveConfig).mockResolvedValue("/cfg");
  vi.mocked(api.startPatch).mockResolvedValue({ ok: true, log: ["patched"] });
  vi.mocked(api.stopRestore).mockResolvedValue({ ok: true, log: ["restored"] });
});

afterEach(() => {
  // Unmount before restoring real timers so fake-clock intervals are cleared
  // on the clock that owns them (no leaked polls into later tests).
  cleanup();
  vi.useRealTimers();
});

describe("useGateway", () => {
  it("loads status and config on mount", async () => {
    const { result } = renderHook(() => useGateway());
    await waitFor(() => expect(result.current.config).not.toBeNull());
    expect(result.current.status?.cursorFound).toBe(true);
    expect(result.current.patchedCount).toBe(0);
    expect(result.current.mapping).toEqual([{ k: "*", v: "deepseek-chat" }]);
  });

  it("Start calls startPatch with the assembled config and reports success", async () => {
    const { result } = renderHook(() => useGateway());
    await waitFor(() => expect(result.current.config).not.toBeNull());
    await act(async () => {
      await result.current.onTogglePatch();
    });
    expect(api.startPatch).toHaveBeenCalledWith(
      expect.objectContaining({ modelMapping: { "*": "deepseek-chat" } }),
    );
    expect(result.current.banner?.kind).toBe("ok");
  });

  it("Stop calls stopRestore with the force flag when patched", async () => {
    vi.mocked(api.getStatus).mockResolvedValue(statusWith(3));
    const { result } = renderHook(() => useGateway());
    await waitFor(() => expect(result.current.patchedCount).toBe(3));
    act(() => result.current.setForce(true));
    await act(async () => {
      await result.current.onTogglePatch();
    });
    expect(api.stopRestore).toHaveBeenCalledWith(true);
    expect(api.startPatch).not.toHaveBeenCalled();
  });

  it("a failed Start surfaces a bad banner and stays unpatched", async () => {
    vi.mocked(api.startPatch).mockResolvedValue({
      ok: false,
      log: ["Cursor install mixes files from different versions"],
    });
    const { result } = renderHook(() => useGateway());
    await waitFor(() => expect(result.current.config).not.toBeNull());
    await act(async () => {
      await result.current.onTogglePatch();
    });
    expect(result.current.banner?.kind).toBe("bad");
    expect(result.current.busy).toBeNull();
  });

  it("isDirty is false right after load and true after an edit", async () => {
    const { result } = renderHook(() => useGateway());
    await waitFor(() => expect(result.current.config).not.toBeNull());
    expect(result.current.isDirty).toBe(false);
    act(() => result.current.setMapping([{ k: "*", v: "other-model" }]));
    await waitFor(() => expect(result.current.isDirty).toBe(true));
  });

  it("applyModel debounces saves: rapid keystrokes persist once with the final value", async () => {
    const { result } = renderHook(() => useGateway());
    await waitFor(() => expect(result.current.config).not.toBeNull());
    vi.useFakeTimers();
    act(() => result.current.applyModel("m"));
    act(() => result.current.applyModel("mo"));
    act(() => result.current.applyModel("mod"));
    // Local state updates immediately; nothing is persisted per keystroke.
    expect(result.current.config?.defaultModel).toBe("mod");
    expect(api.saveConfig).not.toHaveBeenCalled();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(400);
    });
    expect(api.saveConfig).toHaveBeenCalledTimes(1);
    expect(api.saveConfig).toHaveBeenCalledWith(
      expect.objectContaining({ defaultModel: "mod", modelMapping: { "*": "mod" } }),
    );
  });

  it("flushModelSave persists immediately and cancels the pending timer", async () => {
    const { result } = renderHook(() => useGateway());
    await waitFor(() => expect(result.current.config).not.toBeNull());
    vi.useFakeTimers();
    act(() => result.current.applyModel("final-model"));
    act(() => result.current.flushModelSave());
    expect(api.saveConfig).toHaveBeenCalledTimes(1);
    expect(api.saveConfig).toHaveBeenCalledWith(
      expect.objectContaining({ defaultModel: "final-model" }),
    );
    await act(async () => {
      await vi.advanceTimersByTimeAsync(800);
    });
    expect(api.saveConfig).toHaveBeenCalledTimes(1);
  });

  it("flushModelSave in the SAME event as applyModel rewrites the wildcard to the flushed model", async () => {
    const { result } = renderHook(() => useGateway());
    await waitFor(() => expect(result.current.config).not.toBeNull());
    vi.useFakeTimers();
    // The model <select> handler calls both in one React event, before any
    // re-render refreshes liveRef — the persisted "*" must still be the new
    // model, not the pre-selection one.
    act(() => {
      result.current.applyModel("new-model");
      result.current.flushModelSave();
    });
    expect(api.saveConfig).toHaveBeenCalledTimes(1);
    expect(api.saveConfig).toHaveBeenCalledWith(
      expect.objectContaining({
        defaultModel: "new-model",
        modelMapping: { "*": "new-model" },
      }),
    );
    await act(async () => {
      await vi.advanceTimersByTimeAsync(800);
    });
    expect(api.saveConfig).toHaveBeenCalledTimes(1);
  });

  it("same-event flush rewrites only the wildcard row and keeps explicit mappings", async () => {
    const { result } = renderHook(() => useGateway());
    await waitFor(() => expect(result.current.config).not.toBeNull());
    act(() =>
      result.current.setMapping([
        { k: "*", v: "old-wildcard" },
        { k: "gpt-4", v: "explicit-target" },
      ]),
    );
    vi.useFakeTimers();
    act(() => {
      result.current.applyModel("new-model");
      result.current.flushModelSave();
    });
    expect(api.saveConfig).toHaveBeenCalledTimes(1);
    expect(api.saveConfig).toHaveBeenCalledWith(
      expect.objectContaining({
        defaultModel: "new-model",
        modelMapping: { "*": "new-model", "gpt-4": "explicit-target" },
      }),
    );
  });

  it("unmount flushes a pending model save so the final value is not lost", async () => {
    const { result, unmount } = renderHook(() => useGateway());
    await waitFor(() => expect(result.current.config).not.toBeNull());
    vi.useFakeTimers();
    act(() => result.current.applyModel("last-typed"));
    expect(api.saveConfig).not.toHaveBeenCalled();
    unmount();
    expect(api.saveConfig).toHaveBeenCalledTimes(1);
    expect(api.saveConfig).toHaveBeenCalledWith(
      expect.objectContaining({ defaultModel: "last-typed" }),
    );
  });

  it("a single-shot commitConfig supersedes a pending keystroke save", async () => {
    const { result } = renderHook(() => useGateway());
    await waitFor(() => expect(result.current.config).not.toBeNull());
    vi.useFakeTimers();
    act(() => result.current.applyModel("half-typed"));
    await act(async () => {
      await result.current.commitConfig({ ...config, defaultModel: "deepseek-flash" });
    });
    expect(api.saveConfig).toHaveBeenCalledTimes(1);
    expect(api.saveConfig).toHaveBeenCalledWith(
      expect.objectContaining({ defaultModel: "deepseek-flash" }),
    );
    await act(async () => {
      await vi.advanceTimersByTimeAsync(800);
    });
    expect(api.saveConfig).toHaveBeenCalledTimes(1);
  });

  it("invalid headers JSON counts as dirty so refresh keeps the editor", async () => {
    vi.mocked(api.getStatus).mockResolvedValue(statusWith(3));
    const { result } = renderHook(() => useGateway());
    await waitFor(() => expect(result.current.config).not.toBeNull());
    act(() => result.current.setHeadersText('{"X-Title": "ccm"'));
    await waitFor(() => expect(result.current.isDirty).toBe(true));
    // Stop runs a post-action refresh(); the broken JSON must survive it.
    await act(async () => {
      await result.current.onTogglePatch();
    });
    expect(result.current.headersText).toBe('{"X-Title": "ccm"');
    expect(result.current.isDirty).toBe(true);
  });

  it("profile application (syncConfig) restores its stored key wholesale", async () => {
    const { result } = renderHook(() => useGateway());
    await waitFor(() => expect(result.current.config).not.toBeNull());
    act(() =>
      result.current.syncConfig({
        ...config,
        baseUrl: "https://api.openai.com/v1",
        apiKey: "sk-profile-stored",
        defaultModel: "gpt-6.2-sol",
        modelMapping: { "*": "gpt-6.2-sol" },
      }),
    );
    await waitFor(() =>
      expect(api.saveConfig).toHaveBeenCalledWith(
        expect.objectContaining({
          baseUrl: "https://api.openai.com/v1",
          apiKey: "sk-profile-stored",
        }),
      ),
    );
  });

  it("status poll skips a tick while a previous request is still pending", async () => {
    vi.useFakeTimers();
    const { result } = renderHook(() => useGateway());
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(result.current.config).not.toBeNull();
    expect(api.getStatus).toHaveBeenCalledTimes(1); // mount refresh

    let resolvePending: (s: AppStatus) => void = () => {};
    vi.mocked(api.getStatus).mockImplementation(
      () => new Promise<AppStatus>((resolve) => {
        resolvePending = resolve;
      }),
    );
    await act(async () => {
      await vi.advanceTimersByTimeAsync(5000);
    });
    expect(api.getStatus).toHaveBeenCalledTimes(2); // first poll, still pending
    await act(async () => {
      await vi.advanceTimersByTimeAsync(5000);
    });
    expect(api.getStatus).toHaveBeenCalledTimes(2); // skipped: in flight
    await act(async () => {
      resolvePending(statusWith(1));
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(result.current.patchedCount).toBe(1);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(5000);
    });
    expect(api.getStatus).toHaveBeenCalledTimes(3); // resumes after completion
  });

  it("status poll skips while hidden and resumes on visibilitychange", async () => {
    vi.useFakeTimers();
    const hiddenSpy = vi.spyOn(document, "hidden", "get").mockReturnValue(true);
    try {
      renderHook(() => useGateway());
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });
      expect(api.getStatus).toHaveBeenCalledTimes(1); // mount refresh only
      await act(async () => {
        await vi.advanceTimersByTimeAsync(10000);
      });
      expect(api.getStatus).toHaveBeenCalledTimes(1); // hidden: no polls
      hiddenSpy.mockReturnValue(false);
      await act(async () => {
        document.dispatchEvent(new Event("visibilitychange"));
        await vi.advanceTimersByTimeAsync(0);
      });
      expect(api.getStatus).toHaveBeenCalledTimes(2); // resumed immediately
    } finally {
      hiddenSpy.mockRestore();
    }
  });

  it("redacts credentials from upstream error bodies before banner and log", async () => {
    vi.mocked(api.testConnection).mockResolvedValue({
      ok: false,
      latencyMs: 12,
      status: 401,
      model: "deepseek-chat",
      message: 'invalid auth: Bearer sk-abc123XYZdef456ghi789 (apiKey=sk-secretsecret123)',
    });
    const { result } = renderHook(() => useGateway());
    await waitFor(() => expect(result.current.config).not.toBeNull());
    await act(async () => {
      await result.current.onTestConnection();
    });
    expect(result.current.banner?.kind).toBe("bad");
    expect(result.current.banner?.text).toContain("[redacted]");
    expect(result.current.banner?.text).not.toContain("sk-abc123");
    expect(result.current.banner?.text).not.toContain("sk-secretsecret123");
    expect(result.current.log).toContain("[redacted]");
    expect(result.current.log).not.toContain("sk-abc123");
    expect(result.current.log).not.toContain("sk-secretsecret123");
  });

  it("redacts credentials from thrown errors before banner and log", async () => {
    vi.mocked(api.startPatch).mockRejectedValue(
      new Error('upstream echoed Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U'),
    );
    const { result } = renderHook(() => useGateway());
    await waitFor(() => expect(result.current.config).not.toBeNull());
    await act(async () => {
      await result.current.onTogglePatch();
    });
    expect(result.current.banner?.text).toContain("Bearer [redacted]");
    expect(result.current.banner?.text).not.toContain("eyJhbGciOiJIUzI1NiJ9");
    expect(result.current.log).not.toContain("eyJzdWIiOiIxMjM0NTY3ODkwIn0");
  });
});

describe("redactSecrets", () => {
  it("redacts Bearer tokens", () => {
    expect(redactSecrets("Authorization: Bearer abcDEF123._~-+/=xyz")).toBe(
      "Authorization: Bearer [redacted]",
    );
  });

  it("redacts sk- style keys", () => {
    expect(redactSecrets("bad key sk-ant-api03-abcdef1234567890")).toBe(
      "bad key sk-[redacted]",
    );
  });

  it("redacts key=value and JSON key assignments", () => {
    expect(redactSecrets("api_key=supersecretvalue123")).toBe("api_key=[redacted]");
    expect(redactSecrets('"apiKey": "supersecretvalue123"')).toBe('"apiKey": "[redacted]"');
    expect(redactSecrets("password: hunter2secret")).toBe("password: [redacted]");
  });

  it("redacts long key-like tokens (hex / base64)", () => {
    const hex = "a1b2c3d4e5f60718293a4b5c6d7e8f90";
    expect(redactSecrets(`upstream rejected ${hex}`)).toBe("upstream rejected [redacted]");
  });

  it("leaves ordinary error text and URLs intact", () => {
    const text = "HTTP 401 · model deepseek-chat · https://api.deepseek.com/v1/chat/completions";
    expect(redactSecrets(text)).toBe(text);
  });

  it("redacts bare JWTs even when every segment is under 32 chars", () => {
    const jwt = "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0In0.abc123def456ghi789jkl012";
    expect(redactSecrets(`upstream rejected token ${jwt}`)).toBe(
      "upstream rejected token [redacted]",
    );
  });

  it("redacts bare JWTs with a long signature without leaving header fragments", () => {
    const jwt =
      "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U";
    const out = redactSecrets(`401 invalid token: ${jwt}`);
    expect(out).toBe("401 invalid token: [redacted]");
    expect(out).not.toContain("eyJ");
  });

  it("redacts GLM-style id.secret keys without Bearer or key= context", () => {
    expect(
      redactSecrets("invalid key 7d68a1b2c3d4e5f60718293a4b5c6d7e.aB3dEf6hIj9lMn2p"),
    ).toBe("invalid key [redacted]");
    expect(redactSecrets("rejected abcdef1234567890.xyz9876543210abc")).toBe(
      "rejected [redacted]",
    );
  });

  it("does not over-redact dotted prose, filenames or multi-label hostnames", () => {
    const text =
      "model gpt-4.1 missing · patched workbench.desktop.main.js · see https://open.bigmodel.cn/api/paas/v4 and aaaaaaaaaaaa.bbbbbbbbbbbb.com";
    expect(redactSecrets(text)).toBe(text);
  });
});
