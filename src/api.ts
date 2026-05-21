/**
 * Thin HTTP client for the KingsPlaybook Developer API (the public /v1
 * REST surface). Every MCP tool in index.ts is a wrapper over `apiGet`.
 *
 * The client never holds state — it reads the customer's key from the
 * environment on each call and attaches it as a bearer token.
 */

/**
 * Customer-facing API base URL. Defaults to the stable public domain;
 * override with KINGSPLAYBOOK_API_URL (useful for testing against the
 * Railway URL before the custom domain is in front).
 */
export const API_URL =
  process.env.KINGSPLAYBOOK_API_URL?.replace(/\/+$/, "") ||
  "https://api.kingsplaybook.org";

/** Max characters in a tool response before we ask the agent to narrow. */
export const CHARACTER_LIMIT = 25000;

/** Per-request timeout. The API is a simple read surface — 30s is ample. */
const REQUEST_TIMEOUT_MS = 30000;

/**
 * Raised for any non-2xx API response or transport failure. The message
 * is already agent-facing — actionable, with no internal detail leaked.
 */
export class ApiError extends Error {
  readonly status?: number;
  constructor(message: string, status?: number) {
    super(message);
    this.name = "ApiError";
    this.status = status;
  }
}

/** Read the customer's API key from the environment, or throw clearly. */
export function getApiKey(): string {
  const key = process.env.KINGSPLAYBOOK_API_KEY?.trim();
  if (!key) {
    throw new ApiError(
      "KINGSPLAYBOOK_API_KEY is not set. Add your kp_live_ key to the " +
        "MCP server's environment — see https://kingsplaybook.org/devs.",
    );
  }
  return key;
}

/** Map an HTTP status to an actionable, agent-readable message. */
function statusMessage(status: number, body: string): string {
  switch (status) {
    case 401:
      return (
        "Authentication failed (401). Check that KINGSPLAYBOOK_API_KEY is " +
        "a valid, non-revoked kp_live_ key."
      );
    case 403:
      return (
        "Your plan tier does not include this endpoint (403). See the " +
        "tier breakdown and upgrade at https://kingsplaybook.org/devs."
      );
    case 404:
      return "Not found (404). Check the endpoint path and parameters.";
    case 429:
      return "Rate limit exceeded (429). Slow the request rate and retry shortly.";
    default:
      if (status >= 500) {
        return `The KingsPlaybook API had a server error (${status}). Retry shortly.`;
      }
      return `Request failed (${status}): ${body.slice(0, 200)}`;
  }
}

/**
 * GET a /v1 endpoint with the customer's bearer key. `params` become the
 * query string (undefined / empty values are dropped). Returns the
 * parsed JSON body, or throws ApiError with an agent-facing message.
 */
export async function apiGet(
  path: string,
  params: Record<string, string | undefined> = {},
): Promise<unknown> {
  const key = getApiKey();
  const url = new URL(`${API_URL}${path}`);
  for (const [k, v] of Object.entries(params)) {
    if (v !== undefined && v !== "") url.searchParams.set(k, v);
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  let res: Response;
  try {
    res = await fetch(url, {
      method: "GET",
      headers: {
        Authorization: `Bearer ${key}`,
        Accept: "application/json",
      },
      signal: controller.signal,
    });
  } catch (err) {
    if (err instanceof Error && err.name === "AbortError") {
      throw new ApiError("Request timed out. Retry shortly.");
    }
    throw new ApiError(
      `Could not reach the KingsPlaybook API at ${API_URL}. Check your ` +
        "network connection, or set KINGSPLAYBOOK_API_URL if the API moved.",
    );
  } finally {
    clearTimeout(timer);
  }

  const text = await res.text();
  if (!res.ok) {
    throw new ApiError(statusMessage(res.status, text), res.status);
  }
  try {
    return JSON.parse(text);
  } catch {
    throw new ApiError("The API returned a malformed (non-JSON) response.");
  }
}
