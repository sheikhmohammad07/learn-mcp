import { useState } from "react";
import { useApp, useHostStyleVariables } from "@modelcontextprotocol/ext-apps/react";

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
