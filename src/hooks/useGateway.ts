import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type Dispatch,
  type RefObject,
  type SetStateAction,
} from "react";
import * as api from "../api";
import { clock, fromPairs, parseHeaders, probeRoute, toPairs, type Pair } from "../form";
import { createT, readLocale, writeLocale, type Locale, type TFn } from "../i18n";
import { matchProvider } from "../providers";
import type { AppConfig, AppStatus } from "../types";

export type BusyKind = "start" | "stop" | "test" | "save" | "openCursor" | "quitCursor" | null;

export type Banner = { kind: "ok" | "bad"; text: string };

export type Gateway = {
  status: AppStatus | null;
  config: AppConfig | null;
  setConfig: (config: AppConfig) => void;
  providerId: string;
  setProviderId: (id: string) => void;
  modelCustom: boolean;
  setModelCustom: (value: boolean) => void;
  mapping: Pair[];
  setMapping: Dispatch<SetStateAction<Pair[]>>;
  headersText: string;
  setHeadersText: (text: string) => void;
  busy: BusyKind;
  force: boolean;
  setForce: (value: boolean) => void;
  locale: Locale;
  setLocale: (locale: Locale) => void;
  showProfileSave: boolean;
  setShowProfileSave: (show: boolean) => void;
  t: TFn;
  banner: Banner | null;
  log: string;
  logRef: RefObject<HTMLPreElement | null>;
  patchedCount: number;
  /** True when UI values differ from the last persisted config. */
  isDirty: boolean;
  applyModel: (model: string) => void;
  /** Immediately persist a pending debounced model edit (blur / select / unmount). */
  flushModelSave: () => void;
  syncConfig: (config: AppConfig) => void;
  commitConfig: (config: AppConfig) => void;
  onSave: () => Promise<void>;
  onTestConnection: () => Promise<void>;
  onTogglePatch: () => Promise<void>;
  onOpenCursor: () => Promise<void>;
  onQuitCursor: () => Promise<void>;
};

export type ReadyGateway = Gateway & {
  status: AppStatus;
  config: AppConfig;
};

/**
 * Strip credential-looking material from upstream error text BEFORE it
 * enters UI state (banner / log). Some gateways echo auth headers back in
 * error bodies; the redacted form is what gets displayed and logged.
 */
export function redactSecrets(text: string): string {
  return text
    .replace(/\bBearer\s+[A-Za-z0-9._~+/=-]+/gi, "Bearer [redacted]")
    .replace(/\bsk-[A-Za-z0-9_-]{6,}/g, "sk-[redacted]")
    .replace(
      /\b(api[_-]?key|apikey|access[_-]?token|auth[_-]?token|token|secret|password|authorization)(["']?\s*[:=]\s*["']?)(?![Bb]earer\b)[^\s"',;&}]+/gi,
      "$1$2[redacted]",
    )
    // Bare JWTs: three dot-segmented base64url parts, each possibly <32
    // chars, so the long-token rule below would only catch the signature.
    .replace(/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g, "[redacted]")
    // GLM-style id.secret keys (two alphanumeric segments). Conservative:
    // both segments must be >=12 chars and no third segment may follow,
    // so ordinary prose, filenames and multi-label hostnames survive.
    .replace(/\b[A-Za-z0-9]{12,}\.[A-Za-z0-9]{12,}\b(?!\.)/g, "[redacted]")
    .replace(/\b[A-Za-z0-9+/_-]{32,}\b/g, "[redacted]");
}

/** Error → display-safe text (redacted before it reaches banner / log). */
function errText(err: unknown): string {
  return redactSecrets(err instanceof Error ? err.message : String(err));
}

export function useGateway(): Gateway {
  const [status, setStatus] = useState<AppStatus | null>(null);
  const [config, setConfig] = useState<AppConfig | null>(null);
  const [providerId, setProviderId] = useState("custom");
  const [modelCustom, setModelCustom] = useState(false);
  const [mapping, setMapping] = useState<Pair[]>([{ k: "*", v: "hy3-free" }]);
  const [headersText, setHeadersText] = useState("{}");
  const [busy, setBusy] = useState<BusyKind>(null);
  const [force, setForce] = useState(false);
  const [locale, setLocale] = useState<Locale>(() => readLocale());
  const [showProfileSave, setShowProfileSave] = useState(false);
  const t = useMemo(() => createT(locale), [locale]);
  const [banner, setBanner] = useState<Banner | null>(null);
  const [log, setLog] = useState("");
  const logRef = useRef<HTMLPreElement>(null);
  // Track the last persisted config snapshot so we can compute isDirty
  const [persistedConfig, setPersistedConfig] = useState<AppConfig | null>(null);
  // Live mirror of isDirty for use inside callbacks (refresh must not clobber
  // in-progress edits when it re-reads persisted config).
  const isDirtyRef = useRef(false);
  // Debounced custom-model saves: typing only updates local state; a single
  // save fires ~400ms after the last keystroke (or immediately on blur).
  const modelTimerRef = useRef<number | null>(null);
  const pendingModelRef = useRef<string | null>(null);
  // Latest UI state mirror so the debounced save always persists the final
  // value, never a stale per-keystroke snapshot.
  const liveRef = useRef<{ config: AppConfig | null; mapping: Pair[] }>({
    config: null,
    mapping: [],
  });
  liveRef.current = { config, mapping };

  useEffect(() => {
    const el = logRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [log]);

  useEffect(() => {
    writeLocale(locale);
  }, [locale]);

  const refresh = useCallback(async () => {
    const [nextStatus, nextConfig] = await Promise.all([api.getStatus(), api.getConfig()]);
    setStatus(nextStatus);
    setPersistedConfig(nextConfig);
    // 有未存的編輯時保留表單, 只更新 status / persisted 基準
    if (isDirtyRef.current) return;
    setConfig(nextConfig);
    const matched = matchProvider(nextConfig.baseUrl);
    setProviderId(matched.id);
    setModelCustom(!matched.models.includes(nextConfig.defaultModel));
    setMapping(toPairs(nextConfig.modelMapping));
    setHeadersText(JSON.stringify(nextConfig.extraHeaders ?? {}, null, 2));
  }, []);

  useEffect(() => {
    refresh().catch((err: unknown) => {
      setBanner({ kind: "bad", text: errText(err) });
    });
  }, [refresh]);

  const patchedCount = useMemo(
    () => status?.targets.filter((item) => item.patched).length ?? 0,
    [status],
  );

  /** True when the current UI-edited config differs from the last persisted one. */
  const isDirty = useMemo(() => {
    if (!persistedConfig || !config) return false;
    try {
      const assembled = assembleConfig();
      return JSON.stringify(assembled) !== JSON.stringify(persistedConfig);
    } catch {
      // Unparseable headers JSON is an in-progress edit: report dirty so a
      // post-action refresh() does not clobber the editor.
      return true;
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [config, mapping, headersText, persistedConfig]);

  useEffect(() => {
    isDirtyRef.current = isDirty;
  }, [isDirty]);

  // 狀態輪詢: 外部重開/關閉 Cursor 後側欄也要跟著更新 (只讀 status,
  // 不碰 config 表單)
  useEffect(() => {
    let cancelled = false;
    let inFlight = false;
    const tick = async () => {
      // Skip while a previous poll is still pending or the window is hidden;
      // visibilitychange (or the next visible tick) resumes.
      if (inFlight || document.hidden) return;
      inFlight = true;
      try {
        const s = await api.getStatus();
        if (!cancelled) setStatus(s);
      } catch {
        /* 短暫失敗忽略, 下輪再試 */
      } finally {
        inFlight = false;
      }
    };
    const id = window.setInterval(() => void tick(), 5000);
    const onVisible = () => {
      if (!document.hidden) void tick();
    };
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      cancelled = true;
      window.clearInterval(id);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, []);

  function writeLog(title: string, lines: string[]) {
    const block = redactSecrets(
      [`${clock(locale)}  ${title}`, ...lines.filter((line) => line.trim())].join("\n"),
    );
    setLog((prev) => {
      const next = prev.trim() ? `${prev}\n${block}` : block;
      if (next.length <= 12000) return next;
      const cut = next.slice(next.length - 12000);
      const nl = cut.indexOf("\n");
      return nl >= 0 ? cut.slice(nl + 1) : cut;
    });
  }

  async function run(kind: Exclude<BusyKind, null>, action: () => Promise<void>) {
    setBusy(kind);
    setBanner(null);
    await new Promise<void>((resolve) => {
      window.setTimeout(resolve, 0);
    });
    try {
      await action();
      await refresh();
    } catch (err: unknown) {
      const text = errText(err);
      writeLog(text, []);
      setBanner({ kind: "bad", text });
    } finally {
      setBusy(null);
    }
  }

  function hydrateConfig(cfg: AppConfig) {
    setConfig(cfg);
    const matched = matchProvider(cfg.baseUrl);
    setProviderId(matched.id);
    setModelCustom(!matched.models.includes(cfg.defaultModel));
    setMapping(toPairs(cfg.modelMapping));
    setHeadersText(JSON.stringify(cfg.extraHeaders ?? {}, null, 2));
  }

  async function commitConfig(cfg: AppConfig) {
    // A single-shot commit (provider select / profile sync) supersedes any
    // pending keystroke save so the two can never race out of order.
    cancelModelSave();
    hydrateConfig(cfg);
    await persistConfig(cfg);
  }

  async function persistConfig(cfg: AppConfig) {
    try {
      await api.saveConfig(cfg);
      setPersistedConfig(cfg);
    } catch (err) {
      // 存檔失敗必須讓使用者看到, 否則會以為設定已生效
      setBanner({ kind: "bad", text: errText(err) });
    }
  }

  /** Returns an error message when baseUrl is not a usable http(s) URL. */
  function baseUrlError(cfg: AppConfig): string | null {
    try {
      const u = new URL(cfg.baseUrl);
      if (u.protocol !== "http:" && u.protocol !== "https:") return t("baseUrlInvalid");
    } catch {
      return t("baseUrlInvalid");
    }
    return null;
  }

  function syncConfig(cfg: AppConfig) {
    void commitConfig(cfg);
  }

  function applyModel(model: string) {
    if (!config) return;
    const rows = mapping.map((row) => (row.k === "*" ? { ...row, v: model } : row));
    const nextRows = rows.some((row) => row.k === "*") ? rows : [{ k: "*", v: model }, ...rows];
    setMapping(nextRows);
    setConfig({ ...config, defaultModel: model });
    // Debounce the persist: coalesce rapid keystrokes into one save so
    // out-of-order responses can never overwrite a newer value.
    pendingModelRef.current = model;
    if (modelTimerRef.current !== null) window.clearTimeout(modelTimerRef.current);
    modelTimerRef.current = window.setTimeout(() => {
      modelTimerRef.current = null;
      flushModelSave();
    }, 400);
  }

  function cancelModelSave() {
    if (modelTimerRef.current !== null) {
      window.clearTimeout(modelTimerRef.current);
      modelTimerRef.current = null;
    }
    pendingModelRef.current = null;
  }

  /** Persist the pending model edit now (blur / select / unmount). No-op when idle. */
  function flushModelSave() {
    if (modelTimerRef.current !== null) {
      window.clearTimeout(modelTimerRef.current);
      modelTimerRef.current = null;
    }
    const model = pendingModelRef.current;
    pendingModelRef.current = null;
    if (model === null) return;
    const live = liveRef.current;
    if (!live.config) return;
    // liveRef only refreshes during render, so a same-event applyModel +
    // flush (the model <select> handler) still sees the PRE-selection
    // mapping here. Rewrite the wildcard row to the flushed model itself
    // instead of trusting live.mapping, or the runtime keeps resolving the
    // old upstream model via "*".
    const mapped = live.mapping.map((row) => (row.k === "*" ? { ...row, v: model } : row));
    const rows = mapped.some((row) => row.k === "*")
      ? mapped
      : [{ k: "*", v: model }, ...mapped];
    void persistConfig({
      ...live.config,
      defaultModel: model,
      modelMapping: fromPairs(rows),
    });
  }

  // Never lose the final typed value: flush on unmount and make sure the
  // timer can never fire afterwards.
  useEffect(() => {
    return () => {
      flushModelSave();
      if (modelTimerRef.current !== null) {
        window.clearTimeout(modelTimerRef.current);
        modelTimerRef.current = null;
      }
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  function assembleConfig(): AppConfig {
    if (!config) throw new Error(t("configNotReady"));
    return {
      ...config,
      modelMapping: fromPairs(mapping),
      extraHeaders: parseHeaders(headersText, t("extraHeadersInvalid")),
    };
  }

  async function onSave() {
    await run("save", async () => {
      // The explicit save already includes any typed model value; drop the
      // pending debounce so it cannot double-write afterwards.
      cancelModelSave();
      const next = assembleConfig();
      const badUrl = baseUrlError(next);
      if (badUrl) throw new Error(badUrl);
      const path = await api.saveConfig(next);
      setConfig(next);
      setPersistedConfig(next);
      setBanner({ kind: "ok", text: t("saved", { path }) });
    });
  }

  async function onTestConnection() {
    setBusy("test");
    setBanner(null);
    try {
      const next = assembleConfig();
      const badUrl = baseUrlError(next);
      if (badUrl) {
        writeLog(t("testFail"), [badUrl]);
        setBanner({ kind: "bad", text: badUrl });
        return;
      }
      const result = await api.testConnection(next);
      const http = result.status || "—";
      if (result.ok) {
        writeLog(t("testOk"), [
          `${result.latencyMs}ms · HTTP ${http} · ${result.model}`,
          probeRoute(result.message),
        ]);
      } else {
        const message = redactSecrets(result.message);
        writeLog(t("testFail"), [
          `${result.latencyMs}ms · HTTP ${http} · ${result.model}`,
          message,
        ]);
        setBanner({ kind: "bad", text: message || t("testFail") });
        return;
      }
      setBanner({ kind: "ok", text: t("testOk") });
    } catch (err: unknown) {
      const text = errText(err);
      writeLog(t("testFail"), [text]);
      setBanner({ kind: "bad", text });
    } finally {
      setBusy(null);
    }
  }

  async function onTogglePatch() {
    const stopping = patchedCount > 0;
    writeLog(stopping ? t("stopping") : t("starting"), []);
    await run(stopping ? "stop" : "start", async () => {
      if (stopping) {
        const result = await api.stopRestore(force);
        writeLog(t("stop"), result.log);
        setBanner({
          kind: result.ok ? "ok" : "bad",
          text: result.ok ? t("stopped") : t("stopPartial"),
        });
        return;
      }
      const next = assembleConfig();
      const badUrl = baseUrlError(next);
      if (badUrl) throw new Error(badUrl);
      const result = await api.startPatch(next);
      writeLog(t("start"), result.log);
      setBanner({
        kind: result.ok ? "ok" : "bad",
        text: result.ok ? t("started") : t("startPartial"),
      });
    });
  }

  async function onOpenCursor() {
    writeLog(t("openingCursor"), []);
    await run("openCursor", async () => {
      const detail = await api.openCursor();
      writeLog(t("cursorOpened"), [detail]);
      setBanner({ kind: "ok", text: t("cursorOpened") });
    });
  }

  async function onQuitCursor() {
    writeLog(t("quittingCursor"), []);
    await run("quitCursor", async () => {
      const detail = await api.quitCursor();
      writeLog(t("cursorQuit"), [detail]);
      setBanner({ kind: "ok", text: t("cursorQuit") });
    });
  }

  return {
    status,
    config,
    setConfig,
    providerId,
    setProviderId,
    modelCustom,
    setModelCustom,
    mapping,
    setMapping,
    headersText,
    setHeadersText,
    busy,
    force,
    setForce,
    locale,
    setLocale,
    showProfileSave,
    setShowProfileSave,
    t,
    banner,
    log,
    logRef,
    patchedCount,
    isDirty,
    applyModel,
    flushModelSave,
    syncConfig,
    commitConfig,
    onSave,
    onTestConnection,
    onTogglePatch,
    onOpenCursor,
    onQuitCursor,
  };
}