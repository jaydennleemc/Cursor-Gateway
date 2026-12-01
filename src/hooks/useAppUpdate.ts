import { useCallback, useEffect, useRef, useState } from "react";
import { isTauri } from "@tauri-apps/api/core";
import { check, type Update } from "@tauri-apps/plugin-updater";
import { relaunch } from "@tauri-apps/plugin-process";

export type UpdatePhase =
  | { kind: "idle" }
  | { kind: "checking" }
  | { kind: "none" }
  | { kind: "available"; version: string }
  | { kind: "downloading"; version: string; percent: number | null }
  | { kind: "installing"; version: string }
  | { kind: "error"; version: string; message: string };

export type AppUpdate = {
  phase: UpdatePhase;
  install: () => Promise<void>;
};

export function useAppUpdate(): AppUpdate {
  const [phase, setPhase] = useState<UpdatePhase>({ kind: "idle" });
  const updateRef = useRef<Update | null>(null);
  const busyRef = useRef(false);

  // Shared by the launch check and the retry path. A failed check is NOT
  // "no update": log it and surface the existing error line; the offer
  // button then acts as a retry (install() re-runs the check).
  const runCheck = useCallback(async (isCancelled: () => boolean = () => false) => {
    setPhase({ kind: "checking" });
    try {
      const update = await check({ timeout: 15000 });
      if (isCancelled()) return;
      if (!update) {
        setPhase({ kind: "none" });
        return;
      }
      updateRef.current = update;
      setPhase({ kind: "available", version: update.version });
    } catch (error) {
      console.error("[updater] update check failed:", error);
      if (isCancelled()) return;
      updateRef.current = null;
      setPhase({
        kind: "error",
        version: "",
        message: error instanceof Error ? error.message : String(error),
      });
    }
  }, []);

  useEffect(() => {
    if (!isTauri()) return;
    let cancelled = false;
    void runCheck(() => cancelled);
    return () => {
      cancelled = true;
    };
  }, [runCheck]);

  const install = useCallback(async () => {
    if (busyRef.current) return;
    const update = updateRef.current;
    if (!update) {
      // No downloaded update: the button is a retry for a failed check.
      busyRef.current = true;
      try {
        await runCheck();
      } finally {
        busyRef.current = false;
      }
      return;
    }
    busyRef.current = true;
    const version = update.version;
    try {
      let total = 0;
      let got = 0;
      setPhase({ kind: "downloading", version, percent: null });
      await update.downloadAndInstall((event) => {
        if (event.event === "Started") {
          total = event.data.contentLength ?? 0;
          got = 0;
        } else if (event.event === "Progress") {
          got += event.data.chunkLength;
          const percent = total > 0 ? Math.min(100, Math.round((got / total) * 100)) : null;
          setPhase({ kind: "downloading", version, percent });
        } else if (event.event === "Finished") {
          setPhase({ kind: "installing", version });
        }
      });
      setPhase({ kind: "installing", version });
      await relaunch();
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      setPhase({ kind: "error", version, message });
    } finally {
      busyRef.current = false;
    }
  }, [runCheck]);

  return { phase, install };
}
