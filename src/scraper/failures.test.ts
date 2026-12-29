import { describe, expect, it } from "vitest";
import {
  AccessPolicyError,
  ChallengeError,
  HttpStatusError,
  RenderError,
  ScraperError,
  TlsCertificateError,
} from "../utils/errors";
import {
  AuthenticationRequiredError,
  allowsGitHubFallback,
  classifySourceFailure,
  isAuthenticationPage,
  SourceNetworkError,
} from "./failures";

describe("source failure classification", () => {
  it.each([
    [new HttpStatusError("raw secret", false, 403), "PUBLIC_FORBIDDEN", true],
    [new AuthenticationRequiredError(403), "AUTH_REQUIRED", false],
    [new AuthenticationRequiredError(200), "AUTH_REQUIRED", false],
    [new ChallengeError("https://secret", 429, "cloudflare"), "RATE_LIMITED", false],
    [new ChallengeError("https://secret", 200, "fastly"), "CHALLENGE", true],
    [new HttpStatusError("raw", false, 404), "NOT_FOUND", false],
    [new AccessPolicyError("private path"), "POLICY", false],
    [
      new ScraperError(
        "wrapped",
        true,
        Object.assign(new Error("secret"), { code: "ENOTFOUND" }),
      ),
      "DNS",
      true,
    ],
    [new SourceNetworkError("net::ERR_CONNECTION_RESET"), "CONNECTION", true],
    [new SourceNetworkError("ETIMEDOUT"), "TIMEOUT", true],
    [new TlsCertificateError("https://secret", "CERT_HAS_EXPIRED"), "UNKNOWN", false],
    [new RenderError("https://secret", new Error("runtime")), "UNKNOWN", false],
    [new Error("403 ENOTFOUND login timeout secret"), "UNKNOWN", false],
  ])("routes typed error %s to %s", (error, code, fallback) => {
    const failure = classifySourceFailure(error);
    expect(failure.code).toBe(code);
    expect(allowsGitHubFallback([failure])).toBe(fallback);
    expect(failure.message).not.toContain("secret");
  });
  it("prohibits fallback for mixed access/parse failures and absent evidence", () => {
    expect(allowsGitHubFallback([])).toBe(false);
    expect(
      allowsGitHubFallback([
        classifySourceFailure(new SourceNetworkError("ETIMEDOUT")),
        { code: "PARSE", stage: "source", retryable: false, message: "Parse failed" },
      ]),
    ).toBe(false);
  });
  it.each([429, 500, 502, 503, 504])(
    "retries temporary HTTP %s without enabling GitHub fallback",
    (status) => {
      const failure = classifySourceFailure(
        new HttpStatusError("secret response", true, status),
      );
      expect(failure.retryable).toBe(true);
      expect(failure.statusCode).toBe(status);
      expect(allowsGitHubFallback([failure])).toBe(false);
      expect(failure.message).not.toContain("secret");
    },
  );
  it("recognizes a password form but not documentation mentioning login", () => {
    expect(
      isAuthenticationPage('<form action="/login"><input type="password"></form>'),
    ).toBe(true);
    expect(isAuthenticationPage('<p>How to login</p><code>type="password"</code>')).toBe(
      false,
    );
  });
});
