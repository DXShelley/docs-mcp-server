import {
  AccessPolicyError,
  CancellationError,
  ChallengeError,
  HttpStatusError,
  ScraperError,
} from "../utils/errors";
import type { LinkRejection } from "./types";

/** Sanitized, portable failure information; never contains a source body or credential. */
export interface CollectionFailure {
  code:
    | "DNS"
    | "CONNECTION"
    | "TIMEOUT"
    | "PUBLIC_FORBIDDEN"
    | "CHALLENGE"
    | "AUTH_REQUIRED"
    | "NOT_FOUND"
    | "RATE_LIMITED"
    | "PARSE"
    | "POLICY"
    | "GITHUB_CONFIG"
    | "GITHUB_PERMISSION"
    | "REMOTE_EXECUTION"
    | "DISPATCH_UNKNOWN"
    | "ARTIFACT_INVALID"
    | "ARTIFACT_EXPIRED"
    | "EMPTY_COLLECTION"
    | "SHRINKAGE"
    | "INCOMPLETE"
    | "RESOURCE_LIMIT"
    | "EMBEDDING"
    | "INDEX"
    | "UNKNOWN";
  message: string;
  stage: "source" | "github" | "delivery" | "import";
  retryable: boolean;
  statusCode?: number;
}

/** Completeness of the requested scope, independent of the abort-on-failure threshold. */
export interface ScrapeCompletion {
  rejections?: Array<{ rejection: LinkRejection; count: number }>;
  reason: "queue-exhausted" | "max-pages" | "failed" | "cancelled";
  outcomes: Record<string, number>;
  failures: CollectionFailure[];
}

/** An explicit login response, rather than a public bot block. */
export class AuthenticationRequiredError extends HttpStatusError {
  constructor(statusCode: number) {
    super("Source requires authentication", false, statusCode);
  }
}

/** A browser network failure with a structured Chromium error code. */
export class SourceNetworkError extends ScraperError {
  constructor(
    public readonly code: string,
    cause?: Error,
  ) {
    super("Source network request failed", true, cause);
  }
}

/** Carries all terminal page failures when the crawl exits before returning a summary. */
export class ScrapeCompletionError extends ScraperError {
  constructor(
    cause: Error,
    public readonly completion: ScrapeCompletion,
  ) {
    super(cause.message, false, cause);
  }
}

/**
 * Classifies typed responses and network cause codes without routing on error messages.
 * @param error The original boundary error.
 * @returns A safe failure; unknown causes conservatively prohibit fallback.
 */
export function classifySourceFailure(error: unknown): CollectionFailure {
  const source = (
    code: CollectionFailure["code"],
    message: string,
    retryable = false,
    statusCode?: number,
  ): CollectionFailure => ({
    code,
    message,
    stage: "source",
    retryable,
    ...(statusCode ? { statusCode } : {}),
  });
  const seen = new Set<unknown>();
  for (let current = error; current && !seen.has(current); ) {
    seen.add(current);
    if (current instanceof AuthenticationRequiredError) {
      return source(
        "AUTH_REQUIRED",
        "Source requires login; use an authenticated local source.",
        false,
        current.statusCode,
      );
    }
    if (current instanceof AccessPolicyError)
      return source("POLICY", "Source is blocked by the access policy.");
    if (current instanceof HttpStatusError || current instanceof ChallengeError) {
      const status = current.statusCode;
      if (status === 429)
        return source(
          "RATE_LIMITED",
          "Source rate limited collection; retry later.",
          true,
          status,
        );
      if (status === 401)
        return source("AUTH_REQUIRED", "Source requires login.", false, status);
      if (status === 404)
        return source("NOT_FOUND", "Source entry was not found.", false, status);
      if (current instanceof ChallengeError)
        return source("CHALLENGE", "Source returned a bot challenge.", false, status);
      if (status === 403)
        return source("PUBLIC_FORBIDDEN", "Public source denied access.", false, status);
      if (status >= 500)
        return source(
          "UNKNOWN",
          "Source returned a temporary server error.",
          true,
          status,
        );
    }
    if (typeof current !== "object") break;
    const code = "code" in current ? current.code : undefined;
    if (["ENOTFOUND", "EAI_AGAIN", "net::ERR_NAME_NOT_RESOLVED"].includes(String(code))) {
      return source("DNS", "Source DNS resolution failed.", true);
    }
    if (
      [
        "ECONNREFUSED",
        "ECONNRESET",
        "EPIPE",
        "ENETUNREACH",
        "EHOSTUNREACH",
        "net::ERR_CONNECTION_REFUSED",
        "net::ERR_CONNECTION_RESET",
        "net::ERR_CONNECTION_CLOSED",
        "net::ERR_ADDRESS_UNREACHABLE",
        "net::ERR_INTERNET_DISCONNECTED",
      ].includes(String(code))
    ) {
      return source("CONNECTION", "Source connection failed.", true);
    }
    if (
      [
        "ETIMEDOUT",
        "ECONNABORTED",
        "UND_ERR_CONNECT_TIMEOUT",
        "net::ERR_TIMED_OUT",
        "net::ERR_CONNECTION_TIMED_OUT",
      ].includes(String(code))
    ) {
      return source("TIMEOUT", "Source request timed out.", true);
    }
    current = "cause" in current ? current.cause : undefined;
  }
  return source("UNKNOWN", "Collection failed without a recognized source-access cause.");
}

/**
 * Allows fallback only when every terminal failure is a permitted access failure.
 * @param failures All failures in this attempt, including ignored child failures.
 * @returns Whether a complete remote crawl may replace the local attempt.
 */
export function allowsGitHubFallback(failures: CollectionFailure[]): boolean {
  return (
    failures.length > 0 &&
    failures.every(({ code }) =>
      ["DNS", "CONNECTION", "TIMEOUT", "PUBLIC_FORBIDDEN", "CHALLENGE"].includes(code),
    )
  );
}

/**
 * Recognizes a login form from explicit form controls, not from a mention of login in prose.
 * @param html Response HTML.
 * @returns Whether the response is an explicit password login form.
 */
export function isAuthenticationPage(html: string | Buffer): boolean {
  const head = (typeof html === "string" ? html : html.toString("utf8")).slice(0, 65536);
  return /<form\b[^>]*>[\s\S]*?<input\b[^>]*\btype\s*=\s*["']?password\b/i.test(head);
}

/**
 * Extracts a terminal summary without treating cancellation as a source failure.
 * @param error A crawl boundary error.
 * @returns The complete set of known failures for this attempt.
 */
export function completionFromError(error: unknown): ScrapeCompletion {
  if (error instanceof ScrapeCompletionError) return error.completion;
  return {
    reason: error instanceof CancellationError ? "cancelled" : "failed",
    outcomes: {},
    failures: error instanceof CancellationError ? [] : [classifySourceFailure(error)],
  };
}
