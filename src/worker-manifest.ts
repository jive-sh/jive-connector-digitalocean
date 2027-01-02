import { Array as Arr, Option } from "effect";
import { digitalOceanIdentity } from "./identity";

/** DigitalOcean v2 API upstream hostname (`https://api.digitalocean.com/v2`). */
export const DIGITALOCEAN_API_HOST = "api.digitalocean.com";

/** DigitalOcean OAuth token and revocation upstream hostname (`https://cloud.digitalocean.com/v1/oauth`). */
export const DIGITALOCEAN_OAUTH_HOST = "cloud.digitalocean.com";

/** Cloudflare Workers runtime compatibility date targeted by the DigitalOcean Dynamic Worker bundle. */
export const DIGITALOCEAN_WORKER_COMPATIBILITY_DATE = "2026-04-01";

/** Maximum number of entries permitted in `jive.connector.worker.allowedHosts`. */
export const MAX_WORKER_ALLOWED_HOSTS = 64;

/**
 * Static upstream egress allowlist for the DigitalOcean Dynamic Worker (`globalOutbound`).
 *
 * Strictly zero `convex/*` imports and zero bindings:
 * - `api.digitalocean.com`: DigitalOcean v2 API (`/account`, `/sizes`, `/vpcs`, `/droplets`, `/firewalls`, `/tags`, `/nfs`).
 * - `cloud.digitalocean.com`: DigitalOcean OAuth token exchange, refresh, and revocation (`/v1/oauth/token`, `/v1/oauth/revoke`).
 *
 * Droplet report callbacks post inbound from droplets to the caller-supplied report URL, and private NFS share hosts are
 * written only into droplet boot scripts and Cloud Firewall egress rules; neither is fetched outbound by the connector, so
 * `allowDynamicConnectionHost` is strictly `false`.
 */
export const DIGITALOCEAN_ALLOWED_HOSTS = [DIGITALOCEAN_API_HOST, DIGITALOCEAN_OAUTH_HOST] as const;

/**
 * Zero-binding Cloudflare Dynamic Worker (`env.LOADER`) bundle manifest matching `jive-abstract-connector`'s
 * `WorkerBundleManifestSchema` (`jive.connector.worker`).
 */
export interface DigitalOceanWorkerManifest {
  readonly connector: "digitalocean";
  readonly mainModule: "dist/worker.mjs";
  readonly compatibilityDate: string;
  readonly allowedHosts: readonly [string, string];
  readonly allowDynamicConnectionHost: false;
}

/** Declarative Cloudflare Dynamic Worker manifest for `jive-connector-digitalocean`. */
export const DIGITALOCEAN_WORKER_MANIFEST = {
  connector: digitalOceanIdentity.system,
  mainModule: "dist/worker.mjs",
  compatibilityDate: DIGITALOCEAN_WORKER_COMPATIBILITY_DATE,
  allowedHosts: DIGITALOCEAN_ALLOWED_HOSTS,
  allowDynamicConnectionHost: false,
} as const satisfies DigitalOceanWorkerManifest;

const MAX_HOSTNAME_LENGTH = 253;
const HOST_LABEL_PATTERN = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const HOST_TLD_PATTERN = /^(?:[a-z]{2,}|xn--[a-z0-9-]{1,59}[a-z0-9])$/;
const NUMERIC_LABEL_PATTERN = /^[0-9]+$/;
const HEX_NUMERIC_LABEL_PATTERN = /^0x[0-9a-f]+$/;
const CONTROL_OR_WHITESPACE_PATTERN = /[\s\p{Cc}]/u;

const FORBIDDEN_HOST_SUFFIXES = [".localhost", ".local", ".internal", ".home.arpa", ".localdomain", ".invalid", ".intranet", ".lan", ".corp", ".arpa"] as const;

function hasForbiddenHostSuffix(hostname: string): boolean {
  return FORBIDDEN_HOST_SUFFIXES.some((suffix) => hostname.endsWith(suffix));
}

function rawAuthorityHasUserinfo(rawUrl: string): boolean {
  const schemeSeparatorIndex = rawUrl.indexOf("://");
  if (schemeSeparatorIndex < 0) return false;
  const afterScheme = rawUrl.slice(schemeSeparatorIndex + 3);
  let authorityEnd = afterScheme.length;
  for (let index = 0; index < afterScheme.length; index += 1) {
    const ch = afterScheme.charAt(index);
    if (ch === "/" || ch === "?" || ch === "#" || ch === "\\") {
      authorityEnd = index;
      break;
    }
  }
  return afterScheme.slice(0, authorityEnd).includes("@");
}

/**
 * Whether `hostname` is a strict lowercase public DNS hostname eligible for `globalOutbound` allowlisting.
 * Rejects wildcards, schemes, paths, ports, userinfo, IPv4/IPv6/numeric/hex literals, single-label hosts, `localhost`,
 * private/link-local/internal suffixes, uppercase, whitespace/control characters, and invalid DNS labels.
 */
export function isSafePublicHostname(hostname: string): boolean {
  if (hostname.length === 0 || hostname.length > MAX_HOSTNAME_LENGTH) return false;
  if (hostname !== hostname.trim() || hostname !== hostname.toLowerCase()) return false;
  if (CONTROL_OR_WHITESPACE_PATTERN.test(hostname)) return false;
  if (hostname.includes(":") || hostname.includes("[") || hostname.includes("]")) return false;
  if (hostname === "localhost" || hasForbiddenHostSuffix(hostname)) return false;
  const labels = hostname.split(".");
  if (labels.length < 2) return false;
  let allNumericLike = true;
  for (const label of labels) {
    if (!HOST_LABEL_PATTERN.test(label)) return false;
    if (!NUMERIC_LABEL_PATTERN.test(label) && !HEX_NUMERIC_LABEL_PATTERN.test(label)) {
      allNumericLike = false;
    }
  }
  if (allNumericLike) return false;
  const maybeTld = Arr.last(labels);
  if (Option.isNone(maybeTld) || !HOST_TLD_PATTERN.test(maybeTld.value)) return false;
  if (!URL.canParse(`https://${hostname}`)) return false;
  const parsed = new URL(`https://${hostname}`);
  return parsed.hostname === hostname && parsed.host === hostname;
}

/**
 * Whether `pattern` is a valid `allowedHosts` entry under the Dynamic Workers contract: either a strict lowercase
 * public DNS hostname (`api.digitalocean.com`) or a single-level wildcard (`*.example.com`). Rejects bare `*`, `*.tld`,
 * multi-level or inline wildcards, IPs, `localhost`, private suffixes, schemes, paths, ports, uppercase, and control chars.
 */
export function isValidAllowedHost(pattern: string): boolean {
  if (pattern.length === 0 || pattern.length > MAX_HOSTNAME_LENGTH) return false;
  if (pattern.startsWith("*.")) {
    return isSafePublicHostname(pattern.slice(2));
  }
  return isSafePublicHostname(pattern);
}

/**
 * Whether a concrete lowercase public `hostname` matches a validated `allowedHosts` `pattern` (exact match or
 * single-level `*.example.com` wildcard matching exactly one DNS label).
 */
export function matchesAllowedHost(pattern: string, hostname: string): boolean {
  if (!isValidAllowedHost(pattern) || !isSafePublicHostname(hostname)) return false;
  if (!pattern.startsWith("*.")) return pattern === hostname;
  const suffix = pattern.slice(1);
  if (!hostname.endsWith(suffix)) return false;
  const prefix = hostname.slice(0, hostname.length - suffix.length);
  return prefix.length > 0 && !prefix.includes(".");
}

/** Whether `hostname` is permitted by DigitalOcean's declarative Dynamic Worker egress allowlist. */
export function isAllowedDigitalOceanHost(hostname: string): boolean {
  return isSafePublicHostname(hostname) && DIGITALOCEAN_WORKER_MANIFEST.allowedHosts.some((pattern) => matchesAllowedHost(pattern, hostname));
}

/**
 * Whether `rawUrl` is a strict HTTPS URL targeting one of DigitalOcean's allowlisted public upstream hosts
 * (no whitespace/control chars, no embedded userinfo, no non-default ports, and an allowlisted lowercase hostname).
 */
export function isAllowedDigitalOceanUrl(rawUrl: string): boolean {
  if (rawUrl.length === 0 || rawUrl !== rawUrl.trim() || CONTROL_OR_WHITESPACE_PATTERN.test(rawUrl)) return false;
  if (rawAuthorityHasUserinfo(rawUrl) || !URL.canParse(rawUrl)) return false;
  const parsed = new URL(rawUrl);
  if (parsed.protocol !== "https:" || parsed.port !== "" || parsed.username !== "" || parsed.password !== "") return false;
  return isAllowedDigitalOceanHost(parsed.hostname);
}
