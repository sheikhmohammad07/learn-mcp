import { describe, expect, it } from "vitest";
import { fetchClientMetadataResource } from "../src/cimd-fetch";

describe("Client ID Metadata Document transport", () => {
  it.each([301, 302, 303, 307, 308])("rejects redirect response %i", async (status) => {
    let receivedRedirectMode: RequestRedirect | undefined;
    const response = await fetchClientMetadataResource(
      "https://chatgpt.com/oauth/client.json",
      { headers: { "If-None-Match": '"cached-version"' } },
      async (_input, init) => {
        receivedRedirectMode = init?.redirect;
        return new Response(null, {
          status,
          headers: { location: "https://attacker.example/metadata" },
        });
      },
    );

    expect(receivedRedirectMode).toBe("error");
    expect(response.status).toBe(403);
    expect(await response.text()).toContain("redirects are not allowed");
  });

  it("turns a redirect-rejecting fetch into a 403", async () => {
    const response = await fetchClientMetadataResource(
      "https://claude.ai/oauth/client.json",
      undefined,
      async (_input, init) => {
        expect(init?.redirect).toBe("error");
        throw new TypeError('Received a redirect response with redirect mode set to "error".');
      },
    );

    expect(response.status).toBe(403);
    expect(await response.text()).toContain("redirects are not allowed");
  });

  it("passes 304 Not Modified through for ETag revalidation", async () => {
    let receivedIfNoneMatch: string | null = null;
    let receivedRedirectMode: RequestRedirect | undefined;
    const response = await fetchClientMetadataResource(
      "https://chatgpt.com/oauth/client.json",
      { headers: { "If-None-Match": '"cached-version"' } },
      async (_input, init) => {
        receivedIfNoneMatch = new Headers(init?.headers).get("If-None-Match");
        receivedRedirectMode = init?.redirect;
        return new Response(null, { status: 304, headers: { etag: '"cached-version"' } });
      },
    );

    expect(receivedIfNoneMatch).toBe('"cached-version"');
    expect(receivedRedirectMode).toBe("error");
    expect(response.status).toBe(304);
    expect(response.headers.get("etag")).toBe('"cached-version"');
  });

  it("refuses unapproved hosts before making a network request", async () => {
    let fetched = false;
    const response = await fetchClientMetadataResource(
      "https://attacker.example/client.json",
      undefined,
      async () => {
        fetched = true;
        return new Response("unexpected");
      },
    );

    expect(response.status).toBe(403);
    expect(fetched).toBe(false);
  });
});
