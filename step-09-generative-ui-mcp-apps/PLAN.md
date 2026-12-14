# Step 09: Portable React MCP Apps widgets

## Summary

Add an orders table, sales chart, and order form to the existing stateless Worker. Use React and the standard `@modelcontextprotocol/ext-apps` APIs so the same `ui://` resources work in Claude and ChatGPT. Keep meaningful text and structured results for clients that don’t render widgets.

## Implementation changes

- **Register the UI with MCP Apps.** Add `registerAppTool` and `registerAppResource` registrations for `list_orders`, `get_sales_summary`, and a new no-write `open_order_form` tool. Give each tool a matching `ui://` resource URI and serve the resource with the MCP Apps HTML MIME type. Preserve the existing auth, tenant resolution, handlers, and database access. These helpers provide the standard UI metadata and resource MIME behavior ([tool helper](https://apps.extensions.modelcontextprotocol.io/api/functions/server-helpers.registerAppTool.html), [resource helper](https://apps.extensions.modelcontextprotocol.io/api/functions/server-helpers.registerAppResource.html)).

- **Add an app lookup API for the form.** Introduce an app-only, tenant-scoped `search_order_options` tool. Its strict Zod input is `{ kind: "customer" | "product", query, pageSize?, cursor? }`; it returns matching IDs, names, and—where applicable—product SKU and current list price, plus `hasMore` and `nextCursor`. Bind every query to the verified tenant; accept no company or user ID from the widget. Keep `create_order` model-visible. The form calls it through standard `callServerTool`, lets the user review the order, and calls `create_order` only after explicit submission.

- **Build three self-contained widgets.** Use the React `useApp` API for host communication, including search, pagination, and order submission ([React API](https://apps.extensions.modelcontextprotocol.io/api/modules/_modelcontextprotocol_ext-apps_react.html)). Render the order table from `list_orders` results and use its cursor for “Load more”; render a responsive SVG chart from `get_sales_summary`; provide searchable customer/product selection, quantities, and an optional date in the order form. Use host theme variables, accessible controls, and visible loading, empty, and error states. Make no host-specific calls, CDN imports, or external resource requests.

- **Bundle widgets separately from the Worker.** Keep the Cloudflare Worker’s existing `vite.config.ts`. Add a widget-only Vite config with `@vitejs/plugin-react` and `vite-plugin-singlefile`, with separate HTML entries for the three widgets. A `build:widgets` script will build each entry into one HTML file and generate a TypeScript module containing those HTML strings. Store generated files in an ignored step 09 directory and import the generated module into the Worker at build time—no filesystem reads at runtime. Run the widget build before `dev`, `test`, `typecheck`, and `deploy`. Add the ext-apps, React, React types, and Vite plugin dependencies, pinned in the step lockfile. The official React example uses this Vite single-file approach ([example](https://github.com/modelcontextprotocol/ext-apps/blob/main/examples/basic-server-react/README.md)).

## Tests and acceptance

- Typecheck the Worker and widgets separately; build all three single-file outputs from a clean checkout.
- Test that each tool points to a registered resource with the MCP Apps MIME type, and that the generated HTML has no external script or stylesheet dependencies.
- Test table data and pagination, chart data and empty results, form option searches, submission success and errors, and the existing tenant-isolation boundary. Confirm all tools still return useful text and structured content.
- Manually check rendering, theme changes, and tool callbacks in claude.ai, Claude Desktop, and ChatGPT connected as a custom MCP server. Deploy for that check only when deployment is requested.

## Assumptions

- Keep the three widgets already described in the Step 09 README.
- Opening the order form must not write data; the user submits it explicitly. Direct model calls to `create_order` remain available.
