/**
 * URL boundary validation for configured Stellar RPC endpoints.
 *
 * Plain `http://` is only accepted for loopback hosts by default. Operators
 * running against a trusted private network can explicitly opt in with
 * `ALLOW_INSECURE_RPC=true` (surfaced as `allowInsecureHttp`). Error messages
 * report only the affected configuration key and never echo the raw URL or
 * any embedded credentials.
 */

export type RpcUrlProblem =
  | "invalid-url"
  | "unsupported-protocol"
  | "embedded-credentials"
  | "insecure-http";

export interface RpcEndpointUrlOptions {
  /** Permit plain http:// to non-loopback hosts (private-network opt-in). */
  allowInsecureHttp?: boolean | undefined;
  /**
   * Require https:// for non-loopback hosts. Defaults to true; pass false for
   * non-RPC http(s) settings (Horizon, explorer, webhooks) to preserve their
   * existing behavior.
   */
  requireHttps?: boolean | undefined;
}

/** Error thrown when a configured RPC or endpoint URL fails boundary validation. */
export class RpcEndpointUrlError extends Error {
  readonly problem: RpcUrlProblem;
  readonly configKey: string;

  constructor(problem: RpcUrlProblem, configKey: string, message: string) {
    super(message);
    this.name = "RpcEndpointUrlError";
    this.problem = problem;
    this.configKey = configKey;
  }
}

/** Matches an authority section containing userinfo (`@` before path/query/hash). */
const EMBEDDED_USERINFO_RE = /^[a-z][a-z0-9+.-]*:\/\/[^/?#]*@/i;

/** True for localhost, 127.0.0.0/8, and IPv6 ::1 hostnames. */
export function isLoopbackRpcHost(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/\.$/, "");
  return (
    host === "localhost" ||
    host.endsWith(".localhost") ||
    host === "::1" ||
    host === "[::1]" ||
    /^127(?:\.\d{1,3}){3}$/.test(host)
  );
}

/**
 * Validate a configured RPC endpoint URL before startup or client creation.
 *
 * Rejects malformed URLs, non-HTTP(S) protocols, URLs with embedded
 * credentials (`user:pass@host`, `user@host`, `:pass@host`, or `@host`), and
 * plain http:// URLs to non-loopback hosts unless `allowInsecureHttp` is true.
 *
 * @param url The configured URL string to validate.
 * @param configKey Configuration key name reported in errors (defaults to `"STELLAR_RPC_URL"`).
 * @param options Transport policy overrides.
 * @returns The validated URL string.
 */
export function assertRpcEndpointUrl(
  url: string,
  configKey = "STELLAR_RPC_URL",
  options: RpcEndpointUrlOptions = {},
): string {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new RpcEndpointUrlError(
      "invalid-url",
      configKey,
      `${configKey} is not a valid URL`,
    );
  }

  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new RpcEndpointUrlError(
      "unsupported-protocol",
      configKey,
      `${configKey} must be an http(s) URL`,
    );
  }

  if (
    parsed.username !== "" ||
    parsed.password !== "" ||
    EMBEDDED_USERINFO_RE.test(url.trim())
  ) {
    throw new RpcEndpointUrlError(
      "embedded-credentials",
      configKey,
      `${configKey} must not contain embedded credentials`,
    );
  }

  const requireHttps = options.requireHttps ?? true;
  if (
    requireHttps &&
    parsed.protocol === "http:" &&
    !isLoopbackRpcHost(parsed.hostname) &&
    options.allowInsecureHttp !== true
  ) {
    throw new RpcEndpointUrlError(
      "insecure-http",
      configKey,
      `${configKey} must use https for non-loopback hosts; ` +
        "set ALLOW_INSECURE_RPC=true only for a trusted private network",
    );
  }

  return url;
}
