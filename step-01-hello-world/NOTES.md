# Step 01 notes

Live MCP URL: https://learn-mcp-step-01.sheikhmohammad.workers.dev/mcp

Run these commands from this folder:

```sh
npm install
npm run dev
```

The local MCP endpoint is `http://localhost:8787/mcp`. Connect the MCP Inspector to that URL to try `greet` and `get_time`.

Run the Workers-runtime concurrency test with:

```sh
npm test
```

Sign in to Cloudflare with `npx wrangler login` if needed, then deploy with:

```sh
npm run deploy
```

Wrangler prints the deployed Worker URL; add `/mcp` to it for the MCP endpoint. This server has no authentication, so the deployed endpoint is publicly reachable.
