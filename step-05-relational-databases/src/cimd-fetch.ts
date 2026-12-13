const trustedCimdHosts = new Set(["claude.ai", "chatgpt.com"]);
const redirectStatuses = new Set([301, 302, 303, 307, 308]);

type MetadataFetcher = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;

function forbidden(message: string): Response {
  return new Response(message, { status: 403 });
}

export async function fetchClientMetadataResource(
  input: RequestInfo | URL,
  init?: RequestInit,
  fetchResource: MetadataFetcher = fetch,
): Promise<Response> {
  let url: URL;
  try {
    url = new URL(input instanceof Request ? input.url : input.toString());
  } catch {
    return forbidden("Client metadata URL is invalid.");
  }

  if (
    url.protocol !== "https:" ||
    url.username !== "" ||
    url.password !== "" ||
    url.port !== "" ||
    !trustedCimdHosts.has(url.hostname)
  ) {
    return forbidden("Client metadata host is not approved.");
  }

  // Do not follow a client-controlled redirect. 304 is intentionally returned
  // unchanged so Better Auth can reuse its ETag-cached metadata document.
  const requestInit = { ...init, redirect: "error" as const };
  let response: Response;
  try {
    response = input instanceof Request
      ? await fetchResource(new Request(input, requestInit))
      : await fetchResource(url, requestInit);
  } catch (error) {
    // With fetch_redirect_error, a redirect rejects the fetch with a TypeError
    // before the response is returned. Turn that into a plain 403 so the
    // plugin reports an invalid client instead of a server error.
    if (error instanceof TypeError) {
      return forbidden("Client metadata redirects are not allowed.");
    }
    throw error;
  }
  if (redirectStatuses.has(response.status)) {
    return forbidden("Client metadata redirects are not allowed.");
  }
  return response;
}
