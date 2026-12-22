import { useEffect, useState } from "react";
import { useApp, useHostStyleVariables } from "@modelcontextprotocol/ext-apps/react";
import type { McpUiHostContext } from "@modelcontextprotocol/ext-apps";

export type WidgetToolResult = {
  isError?: boolean;
  structuredContent?: unknown;
  content?: Array<{ type?: string; text?: string }>;
};

export type WidgetToolInput = Record<string, unknown>;

export function useMcpWidget(name: string) {
  const [toolResult, setToolResult] = useState<WidgetToolResult | null>(null);
  const [toolInput, setToolInput] = useState<WidgetToolInput>({});
  const [hostError, setHostError] = useState<string | null>(null);
  const state = useApp({
    appInfo: { name, version: "1.0.0" },
    capabilities: {},
    autoResize: true,
    onAppCreated: (app) => {
      app.ontoolinput = ({ arguments: input }) => setToolInput(input ?? {});
      app.ontoolresult = (result) => setToolResult(result as WidgetToolResult);
      app.onerror = (error) => setHostError(error.message);
    },
  });
  useHostStyleVariables(state.app, state.app?.getHostContext());
  useEffect(() => {
    const app = state.app;
    if (!app) return;
    const applyInsets = (context: McpUiHostContext | undefined) => {
      const insets = context?.safeAreaInsets;
      const root = document.documentElement;
      root.style.setProperty("--host-safe-area-top", `${insets?.top ?? 0}px`);
      root.style.setProperty("--host-safe-area-right", `${insets?.right ?? 0}px`);
      root.style.setProperty("--host-safe-area-bottom", `${insets?.bottom ?? 0}px`);
      root.style.setProperty("--host-safe-area-left", `${insets?.left ?? 0}px`);
    };
    applyInsets(app.getHostContext());
    const onHostContextChanged = (context: Parameters<NonNullable<typeof app.onhostcontextchanged>>[0]) => {
      applyInsets({ ...app.getHostContext(), ...context });
    };
    app.addEventListener("hostcontextchanged", onHostContextChanged);
    return () => app.removeEventListener("hostcontextchanged", onHostContextChanged);
  }, [state.app]);

  return {
    ...state,
    toolResult,
    toolInput,
    hostError,
    clearHostError: () => setHostError(null),
  };
}

export function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

export function resultText(result: WidgetToolResult | null): string {
  return result?.content?.map((block) => block.text ?? "").filter(Boolean).join("\n") ?? "";
}

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : "The request could not be completed. Try again.";
}
