/** DigitalOcean's API and OAuth endpoints as these tests serve them, on this machine only: nothing here reaches DigitalOcean. */
import { Array as Arr, Option, Schema, pipe } from "effect";
import { HttpServerResponse } from "effect/http";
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
  tags: ReadonlyArray<string>;
  userData: string;
  maybeVpcId: Option.Option<string>;
  status: string;
}
export interface FakeFirewall {
  id: string;
  name: string;
  dropletIds: ReadonlyArray<number>;
  tags: ReadonlyArray<string>;
  /** The rules as they were asked for. */
  inbound: ReadonlyArray<Readonly<Record<string, unknown>>>;
  outbound: ReadonlyArray<Readonly<Record<string, unknown>>>;
}
export interface FakeShare {
  id: string;
  name: string;
  region: string;
  sizeGib: number;
  status: string;
  /** Where the share is, once it is active. */
  maybeHost: Option.Option<string>;
  mountPath: string;
  vpcIds: ReadonlyArray<string>;
}

interface Team {
  droplets: Array<FakeDroplet>;
  firewalls: Array<FakeFirewall>;
  shares: Array<FakeShare>;
  tags: Array<string>;
}
/** Called before or after the call it names, so a test can hold that call open. */
type Pause = () => Promise<void>;
export const NO_PAUSE: Pause = async () => {};

interface Cloud extends Team {
  /** The one refresh token DigitalOcean would take now. */
  refreshToken: string;
  /** The scopes a token answer names; none for an answer that names none. */
  maybeConsentScopes: Option.Option<string>;
  revoked: Array<string>;
  /** Part of a "METHOD path" whose calls are answered with an error. */
  maybeFailing: Option.Option<string>;
  /** What every call made with the sign-in's token is answered with, however good the token. */
  maybeEveryCall: Option.Option<() => Response>;
  /** What the token endpoint answers a renewal with, instead of tokens. */
  maybeRenewalAnswer: Option.Option<() => Response>;
  /** Appended to the failing call's message, to check it is cut from what the connector repeats. */
  failingSecret: string;
  /** Every call that would change something, as "METHOD path". */
  writes: Array<string>;
  requests: number;
  reportedTeamId: string;
  apiCredentials: Set<"direct" | "shared" | "other-team">;
  /** The tag each listing of droplets asked for. */
  dropletQueries: Array<string>;
  beforeDropletList: Pause;
  beforeTagCreate: Pause;
  beforeDropletCreate: Pause;
  afterDropletCreate: Pause;
  beforeShareCreate: () => void;
  existingShareReplyStatus: number;
  /** What reading any share answers, in place of the share. */
  maybeShareReadback: Option.Option<FakeShare>;
  /** Caps items per page in list responses to test multi-page `links.pages.next` traversal. */
  maybePageLimit: Option.Option<number>;
  /** Overrides `links.pages.next` on list responses to test off-origin or cyclic link rejection. */
  maybeOverrideNextLink: Option.Option<string>;
  nextId: number;
}

const emptyTeam = (): Team => ({ droplets: [], firewalls: [], shares: [], tags: [] });
const emptyCloud = (): Cloud => ({
  ...emptyTeam(),
  refreshToken: REFRESH_TOKEN,
  maybeConsentScopes: Option.some(digitalOceanOAuth.scopes.join(" ")),
  revoked: [],
  maybeFailing: Option.none(),
  maybeEveryCall: Option.none(),
  maybeRenewalAnswer: Option.none(),
  failingSecret: "",
  writes: [],
  requests: 0,
  reportedTeamId: "team-uuid",
  apiCredentials: new Set(),
  dropletQueries: [],
  beforeDropletList: NO_PAUSE,
  beforeTagCreate: NO_PAUSE,
  beforeDropletCreate: NO_PAUSE,
  afterDropletCreate: NO_PAUSE,
  beforeShareCreate: () => {},
  existingShareReplyStatus: 409,
  maybeShareReadback: Option.none(),
  maybePageLimit: Option.none(),
  maybeOverrideNextLink: Option.none(),
  nextId: 1000,
});

export const cloud: Cloud = emptyCloud();
/** The second team's own droplets, firewalls and shares, which the first team's token never sees. */
export const otherTeamCloud: Team = emptyTeam();

export function resetCloud(): void {
  Object.assign(otherTeamCloud, emptyTeam());
  Object.assign(cloud, emptyCloud());
}

const SIZES = [
  { slug: "s-4vcpu-8gb", vcpus: 4, memory: 8192, price_hourly: 0.07143, regions: ["atl1", "nyc2"], available: true },
  { slug: "c-4", vcpus: 4, memory: 8192, price_hourly: 0.125, regions: ["atl1", "nyc2"], available: true },
  { slug: "s-2vcpu-4gb", vcpus: 2, memory: 4096, price_hourly: 0.03571, regions: ["atl1", "nyc2"], available: true },
  { slug: "s-8vcpu-16gb", vcpus: 8, memory: 16384, price_hourly: 0.14286, regions: ["atl1"], available: true },
];
const VPCS = [
  { id: "vpc-atl1", region: "atl1", default: true },
  { id: "vpc-nyc2", region: "nyc2", default: true },
];

const encodeVpc = Schema.encodeSync(Schema.Struct({ vpc_uuid: Schema.OptionFromNullOr(Schema.String) }));
const dropletJson = (d: FakeDroplet) => ({
  id: d.id,
  name: d.name,
  status: d.status,
  tags: d.tags,
  region: { slug: d.region },
  ...encodeVpc({ vpc_uuid: d.maybeVpcId }),
});
const shareJson = (s: FakeShare) => ({
  id: s.id,
  name: s.name,
  region: s.region,
  size_gib: s.sizeGib,
  status: s.status,
  ...Option.match(s.maybeHost, { onNone: () => ({}), onSome: (host) => ({ host, mount_path: s.mountPath }) }),
  vpc_ids: s.vpcIds,
});
/** DigitalOcean answers null, and no empty list, for a firewall that names no droplet. */
const encodeDroplets = Schema.encodeSync(Schema.Struct({ droplet_ids: Schema.OptionFromNullOr(Schema.Array(Schema.Number)) }));
const firewallJson = ({ id, name, tags, dropletIds }: FakeFirewall) => ({
  id,
  name,
  tags,
  ...encodeDroplets({ droplet_ids: dropletIds.length === 0 ? Option.none() : Option.some(dropletIds) }),
});

const Rules = Schema.Array(Schema.Record(Schema.String, Schema.Unknown));
const readDroplet = Schema.decodeUnknownSync(
  Schema.Struct({
    name: Schema.String,
    region: Schema.String,
    size: Schema.String,
    image: Schema.String,
    tags: Schema.Array(Schema.String),
    user_data: Schema.String,
    vpc_uuid: Schema.OptionFromOptionalKey(Schema.String),
  }),
);
const readTag = Schema.decodeUnknownSync(Schema.Struct({ name: Schema.String }));
const readFirewall = Schema.decodeUnknownSync(
  Schema.Struct({ name: Schema.String, tags: Schema.Array(Schema.String), inbound_rules: Rules, outbound_rules: Rules }),
);
const readShare = Schema.decodeUnknownSync(
  Schema.Struct({ name: Schema.String, region: Schema.String, size_gib: Schema.Number, vpc_ids: Schema.Array(Schema.String) }),
);
const readResize = Schema.decodeUnknownSync(Schema.Struct({ params: Schema.Struct({ size_gib: Schema.Number }) }));

const empty = (status: number): Response => HttpServerResponse.toWeb(HttpServerResponse.empty({ status }));
const notFound = (): Response => Response.json({ message: "not found" }, { status: 404 });
const queried = (url: URL, name: string): Option.Option<string> => Option.fromNullOr(url.searchParams.get(name));
const isFailing = (call: string): boolean => Option.exists(cloud.maybeFailing, (failing) => call.includes(failing));
/** What the path has where `pattern` has its one group. */
const partOf = (path: string, pattern: RegExp): Option.Option<string> => pipe(Option.fromNullOr(pattern.exec(path)), Option.flatMap(Arr.get(1)));

async function api(request: Request, path: string): Promise<Response> {
  if (Option.isSome(cloud.maybeEveryCall)) return cloud.maybeEveryCall.value();
  const maybeAuthorization = Option.fromNullOr(request.headers.get("authorization"));
  const otherTeam = Option.contains(maybeAuthorization, `Bearer ${OTHER_ACCESS_TOKEN}`);
  const shared = Option.contains(maybeAuthorization, `Bearer ${SHARED_ACCESS_TOKEN}`);
  if (!Option.contains(maybeAuthorization, `Bearer ${ACCESS_TOKEN}`) && !otherTeam && !shared) return Response.json({ message: LEAK }, { status: 401 });
  cloud.apiCredentials.add(shared ? "shared" : otherTeam ? "other-team" : "direct");
  // Every call that would change something is recorded in `cloud.writes`, whichever team made it.
  const team = otherTeam ? otherTeamCloud : cloud;
  const method = request.method;
  const call = `${method} ${path}`;
  if (method !== "GET") cloud.writes.push(call);
  if (isFailing(call)) return Response.json({ message: `${LEAK}${cloud.failingSecret}` }, { status: 500 });
  const url = new URL(request.url);
  const counted = (name: string, otherwise: number): number => Option.match(queried(url, name), { onNone: () => otherwise, onSome: Number });
  const pageNumber = counted("page", 1);
  const requestedPerPage = counted("per_page", 200);
  const perPage = Option.match(cloud.maybePageLimit, { onNone: () => requestedPerPage, onSome: (limit) => Math.min(requestedPerPage, limit) });
  const offset = (pageNumber - 1) * perPage;
  const pagedLinks = (total: number) => {
    if (Option.isSome(cloud.maybeOverrideNextLink)) return { pages: { next: cloud.maybeOverrideNextLink.value } };
    if (offset + perPage < total) {
      const next = new URL(url.href);
      next.searchParams.set("page", String(pageNumber + 1));
      return { pages: { next: next.href } };
    }
    return {};
  };
  if (call === "GET /v2/account")
    return Response.json({ account: { team: otherTeam ? { uuid: "team-other-uuid", name: "Acme Labs" } : { uuid: cloud.reportedTeamId, name: "Acme" } } });
  if (call === "GET /v2/sizes") return Response.json({ sizes: SIZES.slice(offset, offset + perPage), links: pagedLinks(SIZES.length) });
  if (call === "GET /v2/vpcs") return Response.json({ vpcs: VPCS.slice(offset, offset + perPage), links: pagedLinks(VPCS.length) });
  if (call === "POST /v2/droplets") {
    const body = readDroplet(await request.json());
    await cloud.beforeDropletCreate();
    const droplet: FakeDroplet = {
      id: cloud.nextId++,
      name: body.name,
      region: body.region,
      size: body.size,
      image: body.image,
      tags: body.tags,
      userData: body.user_data,
      maybeVpcId: body.vpc_uuid,
      status: "new",
    };
    team.droplets.push(droplet);
    await cloud.afterDropletCreate();
    return Response.json({ droplet: dropletJson(droplet) }, { status: 202 });
  }
  if (call === "GET /v2/droplets") {
    const maybeTag = queried(url, "tag_name");
    if (Option.isSome(maybeTag)) cloud.dropletQueries.push(maybeTag.value);
    await cloud.beforeDropletList();
    const matching = team.droplets.filter(({ tags }) => !Option.exists(maybeTag, (tag) => !tags.includes(tag)));
    return Response.json({ droplets: matching.slice(offset, offset + perPage).map(dropletJson), links: pagedLinks(matching.length) });
  }
  const maybeDropletId = partOf(path, /^\/v2\/droplets\/(\d+)$/);
  if (Option.isSome(maybeDropletId)) {
    const maybeDroplet = Arr.findFirst(team.droplets, ({ id }) => String(id) === maybeDropletId.value);
    if (Option.isNone(maybeDroplet)) return notFound();
    if (method === "DELETE") {
      team.droplets = team.droplets.filter((d) => d !== maybeDroplet.value);
      return empty(204);
    }
    return Response.json({ droplet: dropletJson(maybeDroplet.value) });
  }
  if (call === "POST /v2/tags") {
    const { name } = readTag(await request.json());
    await cloud.beforeTagCreate();
    team.tags.push(name);
    return Response.json({ tag: { name } }, { status: 201 });
  }
  const maybeTagName = partOf(path, /^\/v2\/tags\/([^/]+)$/);
  if (Option.isSome(maybeTagName) && method === "DELETE") {
    const name = decodeURIComponent(maybeTagName.value);
    if (!team.tags.includes(name)) return notFound();
    team.tags = team.tags.filter((tag) => tag !== name);
    return empty(204);
  }
  if (call === "POST /v2/firewalls") {
    const body = readFirewall(await request.json());
    // Like DigitalOcean (as the connector reads it): a firewall may only name tags that exist.
    const maybeMissing = Arr.findFirst(body.tags, (tag) => !team.tags.includes(tag));
    if (Option.isSome(maybeMissing)) return Response.json({ id: "unprocessable_entity", message: `tag ${maybeMissing.value} not found` }, { status: 422 });
    const firewall: FakeFirewall = {
      id: `fw-${cloud.nextId++}`,
      name: body.name,
      tags: body.tags,
      dropletIds: [],
      inbound: body.inbound_rules,
      outbound: body.outbound_rules,
    };
    team.firewalls.push(firewall);
    return Response.json({ firewall: { id: firewall.id, name: firewall.name, droplet_ids: [] } }, { status: 202 });
  }
  if (call === "GET /v2/firewalls") {
    const page = team.firewalls.slice(offset, offset + perPage);
    return Response.json({ firewalls: page.map(firewallJson), links: pagedLinks(team.firewalls.length) });
  }
  const maybeFirewallId = partOf(path, /^\/v2\/firewalls\/([^/]+)$/);
  if (Option.isSome(maybeFirewallId) && method === "DELETE") {
    const before = team.firewalls.length;
    team.firewalls = team.firewalls.filter(({ id }) => id !== maybeFirewallId.value);
    return empty(before === team.firewalls.length ? 404 : 204);
  }
  if (call === "POST /v2/nfs") {
    const body = readShare(await request.json());
    cloud.beforeShareCreate();
    const maybeExisting = Arr.findFirst(team.shares, ({ name }) => name === body.name);
    if (Option.isSome(maybeExisting)) return Response.json({ share: shareJson(maybeExisting.value) }, { status: cloud.existingShareReplyStatus });
    const id = `40000000-0000-4000-8000-${String(cloud.nextId++).padStart(12, "0")}`;
    const share: FakeShare = {
      id,
      name: body.name,
      region: body.region,
      sizeGib: body.size_gib,
      status: "CREATING",
      maybeHost: Option.some("10.10.0.5"),
      mountPath: `/team/${body.name}`,
      vpcIds: body.vpc_ids,
    };
    team.shares.push(share);
    return Response.json({ share: shareJson(share) }, { status: 201 });
  }
  const maybeRegion = queried(url, "region");
  const isInRegion = (share: FakeShare): boolean => !Option.exists(maybeRegion, (region) => share.region !== region);
  if (call === "GET /v2/nfs") {
    const matching = team.shares.filter(isInRegion);
    return Response.json({ shares: matching.slice(offset, offset + perPage).map(shareJson), links: pagedLinks(matching.length) });
  }
  const maybeResized = partOf(path, /^\/v2\/nfs\/([^/]+)\/actions$/);
  if (Option.isSome(maybeResized) && method === "POST") {
    const { params } = readResize(await request.json());
    const maybeShare = Arr.findFirst(team.shares, ({ id }) => id === maybeResized.value);
    if (Option.isNone(maybeShare)) return notFound();
    maybeShare.value.sizeGib = params.size_gib;
    return Response.json({ action: { status: "IN_PROGRESS" } }, { status: 201 });
  }
  const maybeShareId = partOf(path, /^\/v2\/nfs\/([^/]+)$/);
  if (Option.isSome(maybeShareId)) {
    const maybeShare = Arr.findFirst(team.shares, (share) => share.id === maybeShareId.value && isInRegion(share));
    if (Option.isNone(maybeShare)) return notFound();
    if (method === "DELETE") {
      team.shares = team.shares.filter((s) => s !== maybeShare.value);
      return empty(204);
    }
    return Response.json({ share: shareJson(Option.getOrElse(cloud.maybeShareReadback, () => maybeShare.value)) });
  }
  return Response.json({ message: `no fake for ${call}` }, { status: 418 });
}

async function oauth(request: Request, path: string): Promise<Response> {
  if (isFailing(`${request.method} ${path}`)) return Response.json({ error: LEAK }, { status: 500 });
  const form = new URLSearchParams(await request.text());
  const has = (name: string, value: string): boolean => form.getAll(name).includes(value);
  if (path === "/oauth/token") {
    const scope = Option.match(cloud.maybeConsentScopes, { onNone: () => ({}), onSome: (scopes) => ({ scope: scopes }) });
    const tokens = { access_token: ACCESS_TOKEN, refresh_token: REFRESH_TOKEN, expires_in: 3600, token_type: "bearer", ...scope };
    if (has("grant_type", "authorization_code")) {
      const ok = has("client_id", CLIENT_ID) && has("redirect_uri", REDIRECT_URI) && has("code_verifier", VERIFIER);
      if (ok && has("code", CODE)) return Response.json(tokens);
      if (ok && has("code", SHARED_CODE)) return Response.json({ ...tokens, access_token: SHARED_ACCESS_TOKEN, refresh_token: "do-refresh-token-shared" });
      if (ok && has("code", OTHER_CODE)) return Response.json({ ...tokens, access_token: OTHER_ACCESS_TOKEN, refresh_token: "do-refresh-token-other-team" });
      return Response.json({ error: "invalid_grant", error_description: LEAK }, { status: 400 });
    }
    if (has("grant_type", "refresh_token")) {
      if (Option.isSome(cloud.maybeRenewalAnswer)) return cloud.maybeRenewalAnswer.value();
      // DigitalOcean takes a refresh token once: each refresh answers a new one, and only the newest works.
      if (!has("refresh_token", cloud.refreshToken)) return Response.json({ error: "invalid_grant" }, { status: 400 });
      cloud.refreshToken = `${REFRESH_TOKEN}-${cloud.nextId++}`;
      return Response.json({ ...tokens, refresh_token: cloud.refreshToken });
    }
  }
  if (path === "/oauth/revoke") {
    cloud.revoked.push(...form.getAll("token"));
    return empty(200);
  }
  return Response.json({ error: "no fake" }, { status: 418 });
}

export const serveDigitalOcean = () =>
  Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request) {
      cloud.requests += 1;
      const path = new URL(request.url).pathname;
      return path.startsWith("/oauth/") ? oauth(request, path) : api(request, path);
    },
  });
