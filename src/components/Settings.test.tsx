// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AppConfig, AppStatus } from "../types";
import { useGateway, type ReadyGateway } from "../hooks/useGateway";
import { Settings } from "./Settings";

vi.mock("../api", () => ({
  getStatus: vi.fn(),
  getConfig: vi.fn(),
  saveConfig: vi.fn(),
  startPatch: vi.fn(),
  stopRestore: vi.fn(),
  openCursor: vi.fn(),
  quitCursor: vi.fn(),
  testConnection: vi.fn(),
  openConfigDir: vi.fn(),
  openLogFile: vi.fn(),
  listProfiles: vi.fn(),
  saveProfile: vi.fn(),
  loadProfile: vi.fn(),
  deleteProfile: vi.fn(),
  setActiveProfile: vi.fn(),
  renameProfile: vi.fn(),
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

const status: AppStatus = {
  cursorFound: true,
  cursorRoot: "/x",
  cursorRunning: false,
  cursorVersion: "3.21.18",
  patchedVersion: "3.21.18",
  targets: [],
  productJson: "/x/product.json",
  configPath: "/cfg",
  proxyRunning: false,
  proxyPort: null,
  proxyUpstream: null,
};

function Harness() {
  const gw = useGateway();
  if (!gw.config || !gw.status) return null;
  return <Settings gw={gw as ReadyGateway} />;
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(api.getStatus).mockResolvedValue(status);
  vi.mocked(api.getConfig).mockResolvedValue(config);
  vi.mocked(api.saveConfig).mockResolvedValue("/cfg");
  vi.mocked(api.listProfiles).mockResolvedValue({ profiles: {}, activeProfile: null });
});

afterEach(() => {
  cleanup();
});

/** The provider <select> is the first combobox in the form. */
function providerSelect(): HTMLSelectElement {
  return screen.getAllByRole("combobox")[0] as HTMLSelectElement;
}

describe("Settings provider switch", () => {
  it("clears the API key when a manual switch changes the baseUrl hostname", async () => {
    render(<Harness />);
    await screen.findByLabelText("API Key");
    const select = providerSelect();
    expect((screen.getByLabelText("API Key") as HTMLInputElement).value).toBe("sk-test");
    fireEvent.change(select, { target: { value: "openai" } });
    await waitFor(() =>
      expect(api.saveConfig).toHaveBeenCalledWith(
        expect.objectContaining({
          baseUrl: "https://api.openai.com/v1",
          apiKey: "",
        }),
      ),
    );
    await waitFor(() =>
      expect((screen.getByLabelText("API Key") as HTMLInputElement).value).toBe(""),
    );
  });

  it("lets the user re-enter a key for the new provider and save it", async () => {
    render(<Harness />);
    await screen.findByLabelText("API Key");
    const select = providerSelect();
    fireEvent.change(select, { target: { value: "openai" } });
    await waitFor(() =>
      expect((screen.getByLabelText("API Key") as HTMLInputElement).value).toBe(""),
    );
    fireEvent.change(screen.getByLabelText("API Key"), {
      target: { value: "sk-new-provider-key" },
    });
    fireEvent.click(screen.getByLabelText("Save"));
    await waitFor(() =>
      expect(api.saveConfig).toHaveBeenCalledWith(
        expect.objectContaining({
          baseUrl: "https://api.openai.com/v1",
          apiKey: "sk-new-provider-key",
        }),
      ),
    );
  });

  it("selecting Custom does not commit or clear the key", async () => {
    render(<Harness />);
    await screen.findByLabelText("API Key");
    const select = providerSelect();
    fireEvent.change(select, { target: { value: "custom" } });
    expect(api.saveConfig).not.toHaveBeenCalled();
    expect((screen.getByLabelText("API Key") as HTMLInputElement).value).toBe("sk-test");
    expect((screen.getByLabelText("Base URL") as HTMLInputElement).value).toBe(
      "https://api.deepseek.com/v1",
    );
  });
});