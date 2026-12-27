const clientOrigins = new Set(["claude.ai", "chatgpt.com", "localhost", "127.0.0.1", "[::1]"]);

const corsHeaders = {
  "access-control-allow-headers": "Content-Type, Accept, Authorization, mcp-session-id, MCP-Protocol-Version, Mcp-Method, Mcp-Name",
  "access-control-allow-methods": "GET, POST, DELETE, OPTIONS",
  "access-control-expose-headers": "mcp-session-id, WWW-Authenticate",
  "access-control-max-age": "86400",
  vary: "Origin",
};

function allowedOrigin(request: Request, authHostname: string): boolean {
  const origin = request.headers.get("origin");
  if (!origin) return true;

  try {
    const url = new URL(origin);
    if (url.origin !== origin || url.username || url.password) return false;
    const loopback = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
    if (url.protocol !== "https:" && !(url.protocol === "http:" && loopback)) return false;
    if (!loopback && url.port) return false;
    return url.hostname === authHostname || clientOrigins.has(url.hostname);
  } catch {
    return false;
  }
}

function addCorsHeaders(request: Request, response: Response): Response {
  const headers = new Headers(response.headers);
  for (const [name, value] of Object.entries(corsHeaders)) headers.set(name, value);
  headers.set("access-control-allow-origin", request.headers.get("origin") ?? "*");
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

/** CORS for the bearer-token MCP resource; it never enables cookie credentials. */
export async function handleMcpCors(
  request: Request,
  authHostname: string,
  next: (request: Request) => Promise<Response>,
): Promise<Response> {
  if (!allowedOrigin(request, authHostname)) {
    return new Response("Origin is not allowed.", { status: 403 });
  }
  if (request.method === "OPTIONS") {
    const headers = new Headers(corsHeaders);
    headers.set("access-control-allow-origin", request.headers.get("origin") ?? "*");
    return new Response(null, { status: 204, headers });
  }
  return addCorsHeaders(request, await next(request));
}
