import { describe, expect, test } from "bun:test";
import { Array as Arr, Option } from "effect";
import * as clientExports from "../src/client/index";
import { DIGITALOCEAN_API_URL } from "../src/component/digitalOceanApi/impl";
import { DIGITALOCEAN_OAUTH_URL } from "../src/component/signIn/impl";
import { digitalOceanIdentity } from "../src/identity";
import { digitalOceanOAuth } from "../src/oauth";
import {
  DIGITALOCEAN_ALLOWED_HOSTS,
  DIGITALOCEAN_API_HOST,
  DIGITALOCEAN_OAUTH_HOST,
  DIGITALOCEAN_WORKER_COMPATIBILITY_DATE,
  DIGITALOCEAN_WORKER_MANIFEST,
  MAX_WORKER_ALLOWED_HOSTS,
  isAllowedDigitalOceanHost,
  isAllowedDigitalOceanUrl,
  isSafePublicHostname,
  isValidAllowedHost,
  matchesAllowedHost,
} from "../src/worker-manifest";

const FORBIDDEN_MANIFEST_KEYS = ["bindings", "scriptName", "entrypoint", "readinessPath", "additionalModules"] as const;
const IMPORT_SPECIFIER_PATTERN = /(?:from\s+|import\s*\(\s*|import\s+)["']([^"']+)["']/g;
const COMMENT_PATTERN = /\/\*[\s\S]*?\*\/|\/\/[^\n]*/g;

const stripComments = (source: string): string => source.replaceAll(COMMENT_PATTERN, "");

const importSpecifiersOf = (source: string): ReadonlyArray<string> => {
  const specifiers: Array<string> = [];
  for (const match of stripComments(source).matchAll(IMPORT_SPECIFIER_PATTERN)) {
    const maybeSpecifier = Arr.get(match, 1);
    if (Option.isSome(maybeSpecifier)) specifiers.push(maybeSpecifier.value);
  }
  return specifiers;
};

describe("DIGITALOCEAN_WORKER_MANIFEST", () => {
  test("declares the zero-binding Dynamic Worker manifest with exact DigitalOcean upstream hosts and no forbidden keys", () => {
    expect(DIGITALOCEAN_API_HOST).toBe("api.digitalocean.com");
    expect(DIGITALOCEAN_OAUTH_HOST).toBe("cloud.digitalocean.com");
    expect(DIGITALOCEAN_WORKER_COMPATIBILITY_DATE).toBe("2026-04-01");
    expect(DIGITALOCEAN_ALLOWED_HOSTS).toEqual(["api.digitalocean.com", "cloud.digitalocean.com"]);
    expect(DIGITALOCEAN_WORKER_MANIFEST).toEqual({
      connector: digitalOceanIdentity.system,
      mainModule: "dist/worker.mjs",
      compatibilityDate: "2026-04-01",
      allowedHosts: ["api.digitalocean.com", "cloud.digitalocean.com"],
      allowDynamicConnectionHost: false,
    });
    expect(DIGITALOCEAN_WORKER_MANIFEST.compatibilityDate).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(Object.keys(DIGITALOCEAN_WORKER_MANIFEST).sort()).toEqual([
      "allowDynamicConnectionHost",
      "allowedHosts",
      "compatibilityDate",
      "connector",
      "mainModule",
    ]);
    for (const forbidden of FORBIDDEN_MANIFEST_KEYS) {
      expect(Object.hasOwn(DIGITALOCEAN_WORKER_MANIFEST, forbidden)).toBe(false);
    }

    // Re-exported cleanly from src/client/index.ts.
    expect(clientExports.DIGITALOCEAN_WORKER_MANIFEST).toEqual(DIGITALOCEAN_WORKER_MANIFEST);
    expect(clientExports.DIGITALOCEAN_ALLOWED_HOSTS).toEqual(DIGITALOCEAN_ALLOWED_HOSTS);
    expect(clientExports.isAllowedDigitalOceanHost).toBe(isAllowedDigitalOceanHost);
    expect(clientExports.isAllowedDigitalOceanUrl).toBe(isAllowedDigitalOceanUrl);
  });

  test("covers every upstream DigitalOcean host called by the connector and rejects non-allowlisted or unsafe hosts", () => {
    const hosts = DIGITALOCEAN_WORKER_MANIFEST.allowedHosts;
    expect(hosts.length).toBe(2);
    expect(hosts.length).toBeLessThanOrEqual(MAX_WORKER_ALLOWED_HOSTS);
    expect(new Set(hosts).size).toBe(hosts.length);
    for (const host of hosts) {
      expect(isSafePublicHostname(host)).toBe(true);
      expect(isValidAllowedHost(host)).toBe(true);
      expect(host.includes("*")).toBe(false);
      expect(isAllowedDigitalOceanHost(host)).toBe(true);
    }

    // Exact parity with every production DigitalOcean endpoint referenced across src/ and src/component/.
    const upstreamUrls = [DIGITALOCEAN_API_URL, DIGITALOCEAN_OAUTH_URL, digitalOceanOAuth.authorizationEndpoint] as const;
    for (const url of upstreamUrls) {
      expect(isAllowedDigitalOceanHost(new URL(url).hostname)).toBe(true);
      expect(isAllowedDigitalOceanUrl(url)).toBe(true);
    }
    expect(isAllowedDigitalOceanHost(digitalOceanIdentity.signIn.declaration.signInHost)).toBe(true);
    expect(isAllowedDigitalOceanUrl(`${DIGITALOCEAN_API_URL}/droplets`)).toBe(true);
    expect(isAllowedDigitalOceanUrl(`${DIGITALOCEAN_OAUTH_URL}/token`)).toBe(true);
    expect(isAllowedDigitalOceanUrl(`${DIGITALOCEAN_OAUTH_URL}/revoke`)).toBe(true);

    // Public non-allowlisted hosts pass DNS syntax checks but are rejected by DigitalOcean's egress allowlist.
    for (const nonAllowedPublic of [
      "digitalocean.com",
      "docs.digitalocean.com",
      "sub.api.digitalocean.com",
      "sub.cloud.digitalocean.com",
      "spaces.digitaloceanspaces.com",
      "evil.example.com",
    ]) {
      expect(isSafePublicHostname(nonAllowedPublic)).toBe(true);
      expect(isAllowedDigitalOceanHost(nonAllowedPublic)).toBe(false);
      expect(isAllowedDigitalOceanUrl(`https://${nonAllowedPublic}/v2/account`)).toBe(false);
    }

    // Malformed, wildcard, uppercase, IP, loopback, private-suffix, and authority-smuggling inputs are rejected.
    for (const invalidHost of [
      "",
      " ",
      "API.DIGITALOCEAN.COM",
      "CLOUD.DIGITALOCEAN.COM",
      "*",
      "*.digitalocean.com",
      "*.com",
      "localhost",
      "api.localhost",
      "do.internal",
      "do.local",
      "do.home.arpa",
      "do.localdomain",
      "127.0.0.1",
      "169.254.169.254",
      "10.0.0.1",
      "0x7f000001",
      "2130706433",
      "::1",
      "[::1]",
      "https://api.digitalocean.com",
      "api.digitalocean.com:443",
      "api.digitalocean.com/v2",
      "user@api.digitalocean.com",
      "api.digitalocean.com\r\n",
      "-api.digitalocean.com",
      "api..digitalocean.com",
    ]) {
      expect(isSafePublicHostname(invalidHost)).toBe(false);
      expect(isAllowedDigitalOceanHost(invalidHost)).toBe(false);
    }

    for (const rejectedUrl of [
      "",
      "not-a-url",
      "http://api.digitalocean.com/v2/account",
      "http://127.0.0.1:8080/v2/account",
      "https://api.digitalocean.com:8443/v2/account",
      "https://user@api.digitalocean.com/v2/account",
      "https://user:pass@api.digitalocean.com/v2/account",
      "https://@api.digitalocean.com/v2/account",
      " https://api.digitalocean.com/v2/account",
      "https://api.digitalocean.com/v2/account\n",
    ]) {
      expect(isAllowedDigitalOceanUrl(rejectedUrl)).toBe(false);
    }
  });

  test("validates single-level wildcard matching rules consistently with globalOutbound", () => {
    expect(isValidAllowedHost("*.digitalocean.com")).toBe(true);
    expect(matchesAllowedHost("*.digitalocean.com", "api.digitalocean.com")).toBe(true);
    expect(matchesAllowedHost("*.digitalocean.com", "sub.api.digitalocean.com")).toBe(false);
    expect(matchesAllowedHost("*.digitalocean.com", "digitalocean.com")).toBe(false);

    for (const badPattern of ["*", "*.com", "*.*.digitalocean.com", "a.*.digitalocean.com", "*.localhost", "*.127.0.0.1", "https://api.digitalocean.com"]) {
      expect(isValidAllowedHost(badPattern)).toBe(false);
      expect(matchesAllowedHost(badPattern, "api.digitalocean.com")).toBe(false);
    }
  });

  test("keeps src/worker-manifest.ts and its transitive runtime-neutral imports free of convex/*, _generated/*, and process.env", async () => {
    for (const pureModulePath of ["../src/worker-manifest.ts", "../src/identity.ts", "../src/regions.ts"] as const) {
      const source = await Bun.file(new URL(pureModulePath, import.meta.url)).text();
      const specifiers = importSpecifiersOf(source);
      for (const specifier of specifiers) {
        expect(specifier === "convex" || specifier.startsWith("convex/")).toBe(false);
        expect(specifier.includes("_generated")).toBe(false);
      }
      expect(stripComments(source).includes("process.env")).toBe(false);
    }
  });
});
