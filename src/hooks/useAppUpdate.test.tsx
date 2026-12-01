// @vitest-environment jsdom
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@tauri-apps/api/core", () => ({ isTauri: () => true }));
vi.mock("@tauri-apps/plugin-updater", () => ({ check: vi.fn() }));
vi.mock("@tauri-apps/plugin-process", () => ({ relaunch: vi.fn() }));

import { check, type Update } from "@tauri-apps/plugin-updater";
import { useAppUpdate } from "./useAppUpdate";

beforeEach(() => {
  vi.clearAllMocks();
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("useAppUpdate", () => {
  it("reports no update when the check succeeds with null", async () => {
    vi.mocked(check).mockResolvedValue(null);
    const { result } = renderHook(() => useAppUpdate());
    await waitFor(() => expect(result.current.phase.kind).toBe("none"));
  });

  it("surfaces an available update", async () => {
    vi.mocked(check).mockResolvedValue({ version: "9.9.9" } as unknown as Update);
    const { result } = renderHook(() => useAppUpdate());
    await waitFor(() => expect(result.current.phase.kind).toBe("available"));
    expect(result.current.phase).toEqual({ kind: "available", version: "9.9.9" });
  });

  it("a failed check logs the error and surfaces it instead of 'no update'", async () => {
    const logSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    vi.mocked(check).mockRejectedValue(new Error("network unreachable"));
    const { result } = renderHook(() => useAppUpdate());
    await waitFor(() => expect(result.current.phase.kind).toBe("error"));
    expect(result.current.phase).toEqual({
      kind: "error",
      version: "",
      message: "network unreachable",
    });
    expect(logSpy).toHaveBeenCalled();
  });

  it("install() acts as a retry after a failed check", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.mocked(check).mockRejectedValueOnce(new Error("offline"));
    const { result } = renderHook(() => useAppUpdate());
    await waitFor(() => expect(result.current.phase.kind).toBe("error"));
    vi.mocked(check).mockResolvedValue(null);
    await act(async () => {
      await result.current.install();
    });
    expect(result.current.phase.kind).toBe("none");
    expect(check).toHaveBeenCalledTimes(2);
  });

  it("a failed retry keeps the error visible", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.mocked(check).mockRejectedValue(new Error("still offline"));
    const { result } = renderHook(() => useAppUpdate());
    await waitFor(() => expect(result.current.phase.kind).toBe("error"));
    await act(async () => {
      await result.current.install();
    });
    expect(result.current.phase.kind).toBe("error");
    expect(check).toHaveBeenCalledTimes(2);
  });
});