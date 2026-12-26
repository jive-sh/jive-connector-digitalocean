/** DigitalOcean's API and OAuth endpoints as these tests serve them, on this machine only: nothing here reaches DigitalOcean. */
import { digitalOceanOAuth } from "../src/oauth";

export const ACCESS_TOKEN = "do-access-token-test";
export const REFRESH_TOKEN = "do-refresh-token-test";
/** The client DigitalOcean registered for Jive, and the one redirect it allows: the Jive server's callback. */
export const CLIENT_ID = digitalOceanOAuth.clientId;
export const REDIRECT_URI = "https://adventurous-viper-740.convex.site/connectors/oauth/callback";
export const CODE = "consent-code";
/** A separate sign-in to the same team, shared with the organization. */
export const SHARED_CODE = "consent-code-shared";
const SHARED_ACCESS_TOKEN = "do-access-token-shared";
/** A second DigitalOcean team the same organization connects: its own consent code and token. */
export const OTHER_CODE = "consent-code-other-team";
export const OTHER_ACCESS_TOKEN = "do-access-token-other-team";
export const VERIFIER = "pkce-verifier";
/** What the fake's failures say, which no answer of the connector's may repeat. */
export const LEAK = "internal detail of DigitalOcean's";

export interface FakeDroplet {
  id: number;
  name: string;
  region: string;
  size: string;
  image: string;
  tags: Array<string>;
  userData: string;
  vpcId: string | null;
  status: string;
}
export interface FakeFirewall {
  id: string;
  name: string;
  dropletIds: number[];
  tags: Array<string>;
  inbound: Array<any>;
  outbound: Array<any>;
}
export interface FakeShare {
  id: string;
  name: string;
  region: string;
  sizeGib: number;
  status: string;
  host: string;
  mountPath: string;
  vpcIds: Array<string>;
}

export const cloud = {
  droplets: [] as Array<FakeDroplet>,
  firewalls: [] as Array<FakeFirewall>,
  tags: [] as Array<string>,
  /** The one refresh token DigitalOcean would take now. */
  refreshToken: REFRESH_TOKEN,
  consentScopes: digitalOceanOAuth.scopes.join(" ") as string | undefined,
  shares: [] as Array<FakeShare>,
  revoked: [] as Array<string>,
  /** Part of a "METHOD path" whose calls are answered with an error. */
  failing: undefined as string | undefined,
  /** What every call made with the sign-in's token is answered with, however good the token. */
  everyCall: undefined as (() => Response) | undefined,
  /** What the token endpoint answers a renewal with, instead of tokens. */
  renewalAnswer: undefined as (() => Response) | undefined,
  /** Appended to the failing call's message, to check it is cut from what the connector repeats. */
  failingSecret: undefined as string | undefined,
  /** Every call that would change something, as "METHOD path". */
  writes: [] as Array<string>,
  requests: 0,
  reportedTeamId: "team-uuid",
  apiCredentials: new Set<"direct" | "shared" | "other-team">(),
  dropletQueries: [] as Array<string | null>,
  beforeDropletList: undefined as (() => Promise<void>) | undefined,
  beforeTagCreate: undefined as (() => Promise<void>) | undefined,
  beforeDropletCreate: undefined as (() => Promise<void>) | undefined,
  afterDropletCreate: undefined as (() => Promise<void>) | undefined,
  beforeShareCreate: undefined as (() => void) | undefined,
  existingShareReplyStatus: 409,
  shareReadback: undefined as FakeShare | undefined,
  nextId: 1000,
};

/** The second team's own droplets, firewalls and shares, which the first team's token never sees. */
export const otherTeamCloud = { droplets: [] as Array<FakeDroplet>, firewalls: [] as Array<FakeFirewall>, shares: [] as Array<FakeShare>, tags: [] as Array<string> };

export function resetCloud(): void {
  cloud.requests = 0;
  cloud.reportedTeamId = "team-uuid";
  cloud.apiCredentials.clear();
  cloud.dropletQueries = [];
  cloud.beforeDropletList = undefined;
  cloud.beforeTagCreate = undefined;
  cloud.beforeDropletCreate = undefined;
  cloud.afterDropletCreate = undefined;
  cloud.beforeShareCreate = undefined;
  cloud.existingShareReplyStatus = 409;
  cloud.shareReadback = undefined;
  cloud.everyCall = undefined;
  cloud.renewalAnswer = undefined;
  Object.assign(otherTeamCloud, { droplets: [], firewalls: [], shares: [], tags: [] });
  Object.assign(cloud, { droplets: [], firewalls: [], tags: [], refreshToken: REFRESH_TOKEN, consentScopes: digitalOceanOAuth.scopes.join(" "), shares: [], revoked: [], failing: undefined, failingSecret: undefined, writes: [], nextId: 1000 });
}

const SIZES = [
  { slug: "s-4vcpu-8gb", vcpus: 4, memory: 8192, price_hourly: 0.07143, regions: ["atl1", "nyc2"], available: true },
  { slug: "c-4", vcpus: 4, memory: 8192, price_hourly: 0.125, regions: ["atl1", "nyc2"], available: true },
  { slug: "s-2vcpu-4gb", vcpus: 2, memory: 4096, price_hourly: 0.03571, regions: ["atl1", "nyc2"], available: true },
  { slug: "s-8vcpu-16gb", vcpus: 8, memory: 16384, price_hourly: 0.14286, regions: ["atl1"], available: true },
];
const VPCS = [{ id: "vpc-atl1", region: "atl1", default: true }, { id: "vpc-nyc2", region: "nyc2", default: true }];

const dropletJson = (d: FakeDroplet) => ({ id: d.id, name: d.name, status: d.status, tags: d.tags, region: { slug: d.region }, vpc_uuid: d.vpcId });
const shareJson = (s: FakeShare) => ({ id: s.id, name: s.name, region: s.region, size_gib: s.sizeGib, status: s.status, host: s.host, mount_path: s.mountPath, vpc_ids: s.vpcIds });

async function api(request: Request, path: string): Promise<Response> {
  if (cloud.everyCall !== undefined) return cloud.everyCall();
  const authorization = request.headers.get("authorization");
  const otherTeam = authorization === `Bearer ${OTHER_ACCESS_TOKEN}`;
  const shared = authorization === `Bearer ${SHARED_ACCESS_TOKEN}`;
  if (authorization !== `Bearer ${ACCESS_TOKEN}` && !otherTeam && !shared) return Response.json({ message: LEAK }, { status: 401 });
  cloud.apiCredentials.add(shared ? "shared" : otherTeam ? "other-team" : "direct");
  // Every call that would change something is recorded in `cloud.writes`, whichever team made it.
  const team = otherTeam ? otherTeamCloud : cloud;
  const method = request.method;
  const call = `${method} ${path}`;
  if (method !== "GET") cloud.writes.push(call);
  if (cloud.failing !== undefined && call.includes(cloud.failing)) return Response.json({ message: `${LEAK}${cloud.failingSecret ?? ""}` }, { status: 500 });
  const url = new URL(request.url);
  const perPage = Number(url.searchParams.get("per_page") ?? "200");
  const offset = (Number(url.searchParams.get("page") ?? "1") - 1) * perPage;
  if (call === "GET /v2/account") return Response.json({ account: { team: otherTeam ? { uuid: "team-other-uuid", name: "Acme Labs" } : { uuid: cloud.reportedTeamId, name: "Acme" } } });
  if (call === "GET /v2/sizes") return Response.json({ sizes: SIZES });
  if (call === "GET /v2/vpcs") return Response.json({ vpcs: VPCS });
  if (call === "POST /v2/droplets") {
    const body: any = await request.json();
    await cloud.beforeDropletCreate?.();
    const droplet: FakeDroplet = { id: cloud.nextId++, name: body.name, region: body.region, size: body.size, image: body.image, tags: body.tags, userData: body.user_data, vpcId: body.vpc_uuid ?? null, status: "new" };
    team.droplets.push(droplet);
    await cloud.afterDropletCreate?.();
    return Response.json({ droplet: dropletJson(droplet) }, { status: 202 });
  }
  if (call === "GET /v2/droplets") {
    const tag = url.searchParams.get("tag_name");
    cloud.dropletQueries.push(tag);
    await cloud.beforeDropletList?.();
    const matching = team.droplets.filter(({ tags }) => tag === null || tags.includes(tag));
    return Response.json({ droplets: matching.slice(offset, offset + perPage).map(dropletJson) });
  }
  const droplet = path.match(/^\/v2\/droplets\/(\d+)$/);
  if (droplet !== null) {
    const found = team.droplets.find(({ id }) => String(id) === droplet[1]);
    if (found === undefined) return Response.json({ message: "not found" }, { status: 404 });
    if (method === "DELETE") { team.droplets = team.droplets.filter((d) => d !== found); return new Response(null, { status: 204 }); }
    return Response.json({ droplet: dropletJson(found) });
  }
  if (call === "POST /v2/tags") {
    const body: any = await request.json();
    await cloud.beforeTagCreate?.();
    team.tags.push(body.name);
    return Response.json({ tag: { name: body.name } }, { status: 201 });
  }
  const tagPath = path.match(/^\/v2\/tags\/([^/]+)$/);
  if (tagPath !== null && method === "DELETE") {
    const name = decodeURIComponent(tagPath[1]!);
    if (!team.tags.includes(name)) return Response.json({ message: "not found" }, { status: 404 });
    team.tags = team.tags.filter((tag) => tag !== name);
    return new Response(null, { status: 204 });
  }
  if (call === "POST /v2/firewalls") {
    const body: any = await request.json();
    // Like DigitalOcean (as the connector reads it): a firewall may only name tags that exist.
    const missing = (body.tags ?? []).find((tag: string) => !team.tags.includes(tag));
    if (missing !== undefined) return Response.json({ id: "unprocessable_entity", message: `tag ${missing} not found` }, { status: 422 });
    const firewall: FakeFirewall = { id: `fw-${cloud.nextId++}`, name: body.name, tags: body.tags ?? [], dropletIds: [], inbound: body.inbound_rules, outbound: body.outbound_rules };
    team.firewalls.push(firewall);
    return Response.json({ firewall: { id: firewall.id, name: firewall.name, droplet_ids: [] } }, { status: 202 });
  }
  if (call === "GET /v2/firewalls") {
    const page = team.firewalls.slice(offset, offset + perPage);
    return Response.json({ firewalls: page.map(({ id, name, tags, dropletIds }) => ({ id, name, tags, droplet_ids: dropletIds })) });
  }
  const firewall = path.match(/^\/v2\/firewalls\/([^/]+)$/);
  if (firewall !== null && method === "DELETE") {
    const before = team.firewalls.length;
    team.firewalls = team.firewalls.filter(({ id }) => id !== firewall[1]);
    return new Response(null, { status: before === team.firewalls.length ? 404 : 204 });
  }
  if (call === "POST /v2/nfs") {
    const body: any = await request.json();
    cloud.beforeShareCreate?.();
    const existing = team.shares.find(({ name }) => name === body.name);
    if (existing !== undefined) return Response.json({ share: shareJson(existing) }, { status: cloud.existingShareReplyStatus });
    const id = `40000000-0000-4000-8000-${String(cloud.nextId++).padStart(12, "0")}`;
    const share: FakeShare = { id, name: body.name, region: body.region, sizeGib: body.size_gib, status: "CREATING", host: "10.10.0.5", mountPath: `/team/${body.name}`, vpcIds: body.vpc_ids };
    team.shares.push(share);
    return Response.json({ share: shareJson(share) }, { status: 201 });
  }
  if (call === "GET /v2/nfs") {
    const region = url.searchParams.get("region");
    return Response.json({ shares: team.shares.filter((s) => region === null || s.region === region).map(shareJson) });
  }
  const resize = path.match(/^\/v2\/nfs\/([^/]+)\/actions$/);
  if (resize !== null && method === "POST") {
    const body: any = await request.json();
    const share = team.shares.find(({ id }) => id === resize[1]);
    if (share === undefined) return Response.json({ message: "not found" }, { status: 404 });
    share.sizeGib = body.params.size_gib;
    return Response.json({ action: { status: "IN_PROGRESS" } }, { status: 201 });
  }
  const share = path.match(/^\/v2\/nfs\/([^/]+)$/);
  if (share !== null) {
    const region = url.searchParams.get("region");
    const found = team.shares.find((candidate) => candidate.id === share[1] && (region === null || candidate.region === region));
    if (found === undefined) return Response.json({ message: "not found" }, { status: 404 });
    if (method === "DELETE") { team.shares = team.shares.filter((s) => s !== found); return new Response(null, { status: 204 }); }
    return Response.json({ share: shareJson(cloud.shareReadback ?? found) });
  }
  return Response.json({ message: `no fake for ${call}` }, { status: 418 });
}

async function oauth(request: Request, path: string): Promise<Response> {
  if (cloud.failing !== undefined && `${request.method} ${path}`.includes(cloud.failing)) return Response.json({ error: LEAK }, { status: 500 });
  const form = new URLSearchParams(await request.text());
  if (path === "/oauth/token") {
    const tokens = { access_token: ACCESS_TOKEN, refresh_token: REFRESH_TOKEN, expires_in: 3600, token_type: "bearer", scope: cloud.consentScopes };
    if (form.get("grant_type") === "authorization_code") {
      const ok = form.get("client_id") === CLIENT_ID && form.get("redirect_uri") === REDIRECT_URI && form.get("code_verifier") === VERIFIER;
      if (ok && form.get("code") === CODE) return Response.json(tokens);
      if (ok && form.get("code") === SHARED_CODE) return Response.json({ ...tokens, access_token: SHARED_ACCESS_TOKEN, refresh_token: "do-refresh-token-shared" });
      if (ok && form.get("code") === OTHER_CODE) return Response.json({ ...tokens, access_token: OTHER_ACCESS_TOKEN, refresh_token: "do-refresh-token-other-team" });
      return Response.json({ error: "invalid_grant", error_description: LEAK }, { status: 400 });
    }
    if (form.get("grant_type") === "refresh_token") {
      if (cloud.renewalAnswer !== undefined) return cloud.renewalAnswer();
      // DigitalOcean takes a refresh token once: each refresh answers a new one, and only the newest works.
      if (form.get("refresh_token") !== cloud.refreshToken) return Response.json({ error: "invalid_grant" }, { status: 400 });
      cloud.refreshToken = `${REFRESH_TOKEN}-${cloud.nextId++}`;
      return Response.json({ ...tokens, refresh_token: cloud.refreshToken });
    }
  }
  if (path === "/oauth/revoke") { cloud.revoked.push(form.get("token") ?? ""); return new Response(null, { status: 200 }); }
  return Response.json({ error: "no fake" }, { status: 418 });
}

export const serveDigitalOcean = () => Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  fetch(request) {
    cloud.requests += 1;
    const path = new URL(request.url).pathname;
    return path.startsWith("/oauth/") ? oauth(request, path) : api(request, path);
  },
});
