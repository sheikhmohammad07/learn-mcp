# Add portable React MCP Apps widgets

## Summary

Extend Step 08’s remote Worker with three focused widgets: an orders table, a sales chart, and an order form. Use only the standard `@modelcontextprotocol/ext-apps` server and React APIs. Keep each tool useful as text and structured data when a host does not render MCP Apps.

## Implementation changes

- Add `@modelcontextprotocol/ext-apps`, React, React DOM, and their types. Add Vite, the React plugin, and `vite-plugin-singlefile` for the widget build. Follow the official [React example](https://github.com/modelcontextprotocol/ext-apps/blob/main/examples/basic-server-react/README.md) and [quickstart](https://github.com/modelcontextprotocol/ext-apps/blob/main/docs/quickstart.md).
- Build each widget as a self-contained HTML file with React, its code, and CSS bundled inline. Use the standard `@modelcontextprotocol/ext-apps/react` bindings to connect to the host; make no external script or stylesheet requests.
- Add a Node build script that runs the Vite widget builds, reads their HTML outputs, and generates a TypeScript module exporting the HTML strings. Have `build:widgets` run this script; run it before both `dev` and `deploy`. Wrangler then bundles the generated module with the Worker, avoiding filesystem access at runtime.
- Register each HTML string as a `ui://` resource with the MCP Apps resource MIME type, and point its corresponding tool to that URI using the standard `registerAppTool` metadata. Preserve the existing stateless MCP handler, auth, and tenant resolution.
- Keep result data and visible text summaries in the tool responses. Scope all data through the verified tenant context. The order form should submit through the standard host-mediated `callServerTool` API, so the existing server-side authorization and validation still apply.
- Use host-provided theme styles, accessible controls, and safe React text rendering. Keep the UI self-contained and use no Claude-only or ChatGPT-only APIs.

## Test plan

- Build from a clean checkout and confirm the generated TypeScript module is available before Wrangler starts or deploys.
- Check the registered tool metadata and matching `ui://` resources; verify each resource returns self-contained HTML with the MCP Apps MIME type.
- Exercise table and chart results, empty and error states, theme changes, and order-form success and failure paths in claude.ai, Claude Desktop, and ChatGPT.
- Confirm the form’s tool callback rechecks tenant membership and that text results remain useful when a host does not display the widget.

## Assumptions

- Step 09 starts from Step 08, as its README specifies; the UI additions stay within Step 09’s folder.
- Build outputs are generated locally and are not committed as learner solution code.
- The skill’s Claude-specific notes are excluded; the implementation uses the standard `ext-apps` APIs and MCP Apps protocol.
