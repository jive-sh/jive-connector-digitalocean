import { Array as Arr, Effect, Layer, Option, Schema, flow, pipe } from "effect";
import { HttpClient, HttpClientRequest } from "effect/http";
import {
  DigitalOceanApi,
  DigitalOceanRequestFailed,
  type Droplet,
  type Firewall,
  type FirewallRule,
  type IDigitalOceanApi,
  type RequestFailureKind,
  type Share,
} from "./interface";

export const DIGITALOCEAN_API_URL = "https://api.digitalocean.com/v2";

/** DigitalOcean answers at most this many items a page; a longer list is paged. */
const PER_PAGE = 200;
/** The most pages of shares read, 20,000 shares: far past what a team rents. */
const MAX_SHARE_PAGES = 100;

const AccountReply = Schema.Struct({ account: Schema.Struct({ team: Schema.Struct({ uuid: Schema.String, name: Schema.String }) }) });
const SizesReply = Schema.Struct({
  sizes: Schema.Array(
    Schema.Struct({
      slug: Schema.String,
      vcpus: Schema.Number,
      memory: Schema.Number,
      price_hourly: Schema.Number,
      regions: Schema.Array(Schema.String),
      available: Schema.Boolean,
    }),
  ),
});
const VpcsReply = Schema.Struct({ vpcs: Schema.Array(Schema.Struct({ id: Schema.String, region: Schema.String, default: Schema.Boolean })) });
const DropletShape = Schema.Struct({
  id: Schema.Number,
  name: Schema.String,
  status: Schema.String,
  tags: Schema.Array(Schema.String),
  region: Schema.Struct({ slug: Schema.String }),
  vpc_uuid: Schema.OptionFromOptionalNullOr(Schema.String),
});
const DropletReply = Schema.Struct({ droplet: DropletShape });
const DropletsReply = Schema.Struct({ droplets: Schema.Array(DropletShape) });
const FirewallShape = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  droplet_ids: Schema.OptionFromNullOr(Schema.Array(Schema.Number)),
  tags: Schema.OptionFromOptionalNullOr(Schema.Array(Schema.String)),
});
const firewallOf = (firewall: typeof FirewallShape.Type): Firewall => ({
  id: firewall.id,
  name: firewall.name,
  tags: Option.getOrElse(firewall.tags, () => []),
  dropletIds: Option.getOrElse(firewall.droplet_ids, () => []),
});
const FirewallReply = Schema.Struct({ firewall: FirewallShape });
const FirewallsReply = Schema.Struct({ firewalls: Schema.Array(FirewallShape) });
const ShareShape = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  region: Schema.String,
  size_gib: Schema.Number,
  status: Schema.String,
  host: Schema.OptionFromOptionalKey(Schema.String),
  mount_path: Schema.OptionFromOptionalKey(Schema.String),
  vpc_ids: Schema.OptionFromOptionalKey(Schema.Array(Schema.String)),
});
const ShareReply = Schema.Struct({ share: ShareShape });
/** A page of shares, and where the next one is, where DigitalOcean pages the list. */
const SharesReply = Schema.Struct({
  shares: Schema.Array(ShareShape),
  links: Schema.OptionFromOptionalKey(
    Schema.Struct({ pages: Schema.OptionFromOptionalKey(Schema.Struct({ next: Schema.OptionFromOptionalKey(Schema.String) })) }),
  ),
});
const Ignored = Schema.Unknown;

const dropletOf = (d: typeof DropletShape.Type): Droplet => ({
  id: d.id,
  name: d.name,
  status: d.status,
  tags: d.tags,
  region: d.region.slug,
  maybeVpcId: d.vpc_uuid,
});
const shareOf = (s: typeof ShareShape.Type): Share => ({
  id: s.id,
  name: s.name,
  region: s.region,
  sizeGib: s.size_gib,
  status: s.status,
  maybeHost: s.host,
  maybeMountPath: s.mount_path,
  vpcIds: Option.getOrElse(s.vpc_ids, () => []),
});
const ruleOf =
  (direction: "sources" | "destinations") =>
  ({ protocol, maybePorts, addresses }: FirewallRule) => ({
    protocol,
    ...Option.match(maybePorts, { onNone: () => ({}), onSome: (ports) => ({ ports }) }),
    [direction]: { addresses },
  });

interface Request {
  readonly token: string;
  readonly purpose: string;
  readonly request: HttpClientRequest.HttpClientRequest;
  /** The one status of success that will do; none where any will. */
  readonly maybeExpectedStatus: Option.Option<number>;
}
/** What most calls say of the status they expect. */
const ANY_SUCCESS = { maybeExpectedStatus: Option.none<number>() };

/** What a 204 is read as, since it has no body: JSON's null, which only `Ignored` takes. */
const NO_BODY = "null";

const decodeRefusal = Schema.decodeUnknownOption(Schema.Struct({ message: Schema.String }));
/** DigitalOcean's words, at most 300 characters, with any run of 32 or more hex digits cut out. */
const redacted = (message: string): string => message.replace(/[0-9a-f]{32,}/gi, "…").slice(0, 300);

const failureKindOf = (status: number): RequestFailureKind => {
  if (status === 401) return "signInExpired";
  return status === 408 || status === 429 || (status >= 500 && status < 600) ? "transientRequest" : "final";
};

class DigitalOceanApiImpl implements IDigitalOceanApi {
  constructor(
    private readonly url: string,
    private readonly client: HttpClient.HttpClient,
  ) {}

  /**
   * The answer in `schema`'s shape, or none for a 404. A refusal names the call and carries DigitalOcean's own message,
   * so its cause is kept with the worker that failed; long hex runs (a token, a report secret) are cut from it first.
   */
  private *ask<A>(input: Request & { readonly schema: Schema.Codec<A, unknown> }): Effect.fn.Return<Option.Option<A>, DigitalOceanRequestFailed> {
    const failed = (detail: string, kind: RequestFailureKind = "final") => new DigitalOceanRequestFailed({ purpose: input.purpose, detail, kind });
    const response = yield* pipe(
      this.client.execute(pipe(input.request, HttpClientRequest.bearerToken(input.token))),
      Effect.mapError(({ reason }) => failed("it could not be reached", reason._tag === "TransportError" ? "transientRequest" : "final")),
    );
    if (response.status === 404) return Option.none();
    if (response.status < 200 || response.status >= 300) {
      const maybeRefusal = yield* pipe(response.json, Effect.option, Effect.map(Option.flatMap(decodeRefusal)));
      const said = Option.match(maybeRefusal, { onNone: () => "", onSome: ({ message }) => `: ${redacted(message)}` });
      return yield* Effect.fail(failed(`it answered HTTP ${response.status}${said}`, failureKindOf(response.status)));
    }
    const maybeMissed = Option.filter(input.maybeExpectedStatus, (expected) => response.status !== expected);
    if (Option.isSome(maybeMissed)) return yield* Effect.fail(failed(`it answered HTTP ${response.status} where HTTP ${maybeMissed.value} was required`));
    if (response.status === 204) {
      return Option.some(
        yield* pipe(
          Schema.decodeEffect(Schema.fromJsonString(input.schema))(NO_BODY),
          Effect.mapError(() => failed("it answered nothing where an answer was expected")),
        ),
      );
    }
    return Option.some(
      yield* pipe(
        response.json,
        Effect.mapError(() => failed("its answer is not JSON")),
        Effect.flatMap(
          flow(
            Schema.decodeUnknownEffect(input.schema),
            Effect.mapError(() => failed("its answer is not in the shape Jive reads")),
          ),
        ),
      ),
    );
  }

  private *required<A>(input: Request & { readonly schema: Schema.Codec<A, unknown> }): Effect.fn.Return<A, DigitalOceanRequestFailed> {
    const maybeAnswer = yield* this.ask(input);
    if (Option.isNone(maybeAnswer))
      return yield* Effect.fail(new DigitalOceanRequestFailed({ purpose: input.purpose, detail: "it answered HTTP 404", kind: "final" }));
    return maybeAnswer.value;
  }

  /** A delete that is done when the resource is gone, whether this call or an earlier one removed it. */
  private *deleted(input: Request): Effect.fn.Return<void, DigitalOceanRequestFailed> {
    yield* this.ask({ ...input, schema: Ignored });
  }

  private get(path: string) {
    return HttpClientRequest.get(`${this.url}${path}`);
  }

  private post(path: string, body: unknown) {
    return pipe(HttpClientRequest.post(`${this.url}${path}`), HttpClientRequest.bodyJsonUnsafe(body));
  }

  private delete(path: string) {
    return HttpClientRequest.delete(`${this.url}${path}`);
  }

  *account(token: string) {
    const { account } = yield* this.required({
      ...ANY_SUCCESS,
      token,
      purpose: "read the account the token acts in",
      request: this.get("/account"),
      schema: AccountReply,
    });
    return { teamId: account.team.uuid, teamName: account.team.name };
  }

  *sizes(token: string) {
    const { sizes } = yield* this.required({
      ...ANY_SUCCESS,
      token,
      purpose: "list droplet sizes",
      request: this.get(`/sizes?per_page=${PER_PAGE}`),
      schema: SizesReply,
    });
    return sizes.map((s) => ({ slug: s.slug, vcpus: s.vcpus, memoryMib: s.memory, priceHourly: s.price_hourly, regions: s.regions, available: s.available }));
  }

  *defaultVpc({ token, region }: { readonly token: string; readonly region: string }) {
    const { vpcs } = yield* this.required({
      ...ANY_SUCCESS,
      token,
      purpose: "list VPC networks",
      request: this.get(`/vpcs?per_page=${PER_PAGE}`),
      schema: VpcsReply,
    });
    return Option.map(
      Arr.findFirst(vpcs, (vpc) => vpc.default && vpc.region === region),
      ({ id }) => id,
    );
  }

  *createDroplet(input: Parameters<IDigitalOceanApi["createDroplet"]>[0]) {
    const { token, name, region, size, image, tags, userData, maybeVpcId } = input;
    const body = {
      name,
      region,
      size,
      image,
      tags,
      user_data: userData,
      monitoring: false,
      ipv6: false,
      ...Option.match(maybeVpcId, { onNone: () => ({}), onSome: (vpcId) => ({ vpc_uuid: vpcId }) }),
    };
    const { droplet } = yield* this.required({
      ...ANY_SUCCESS,
      token,
      purpose: `create the droplet "${name}"`,
      request: this.post("/droplets", body),
      schema: DropletReply,
    });
    return dropletOf(droplet);
  }

  *getDroplet({ token, id }: { readonly token: string; readonly id: number }) {
    const maybeFound = yield* this.ask({ ...ANY_SUCCESS, token, purpose: `read droplet ${id}`, request: this.get(`/droplets/${id}`), schema: DropletReply });
    return Option.map(maybeFound, ({ droplet }) => dropletOf(droplet));
  }

  *dropletsTagged({ token, tag, allPages }: Parameters<IDigitalOceanApi["dropletsTagged"]>[0]) {
    const result: Droplet[] = [];
    for (let page = 1; ; page++) {
      const { droplets } = yield* this.required({
        ...ANY_SUCCESS,
        token,
        purpose: `list the droplets tagged "${tag}"`,
        request: this.get(`/droplets?tag_name=${encodeURIComponent(tag)}&per_page=${PER_PAGE}&page=${page}`),
        schema: DropletsReply,
      });
      result.push(...droplets.map(dropletOf));
      if (!allPages || droplets.length < PER_PAGE) return result;
    }
  }

  *deleteDroplet({ token, id }: { readonly token: string; readonly id: number }) {
    yield* this.deleted({ ...ANY_SUCCESS, token, purpose: `delete droplet ${id}`, request: this.delete(`/droplets/${id}`) });
  }

  *createFirewall(input: Parameters<IDigitalOceanApi["createFirewall"]>[0]) {
    const { token, name, tags, inbound, outbound } = input;
    const body = { name, tags, inbound_rules: inbound.map(ruleOf("sources")), outbound_rules: outbound.map(ruleOf("destinations")) };
    const { firewall } = yield* this.required({
      ...ANY_SUCCESS,
      token,
      purpose: `create the firewall "${name}"`,
      request: this.post("/firewalls", body),
      schema: FirewallReply,
    });
    return firewallOf(firewall);
  }

  *createTag({ token, name }: { readonly token: string; readonly name: string }) {
    yield* this.required({ ...ANY_SUCCESS, token, purpose: `create the tag "${name}"`, request: this.post("/tags", { name }), schema: Ignored });
  }

  *deleteTag({ token, name }: { readonly token: string; readonly name: string }) {
    yield* this.deleted({ ...ANY_SUCCESS, token, purpose: `delete the tag "${name}"`, request: this.delete(`/tags/${encodeURIComponent(name)}`) });
  }

  *firewalls({ token, allPages }: Parameters<IDigitalOceanApi["firewalls"]>[0]) {
    const result: Firewall[] = [];
    for (let page = 1; ; page++) {
      const { firewalls } = yield* this.required({
        ...ANY_SUCCESS,
        token,
        purpose: "list firewalls",
        request: this.get(`/firewalls?per_page=${PER_PAGE}&page=${page}`),
        schema: FirewallsReply,
      });
      result.push(...firewalls.map(firewallOf));
      if (!allPages || firewalls.length < PER_PAGE) return result;
    }
  }

  *deleteFirewall({ token, id }: { readonly token: string; readonly id: string }) {
    yield* this.deleted({ ...ANY_SUCCESS, token, purpose: `delete firewall ${id}`, request: this.delete(`/firewalls/${id}`) });
  }

  *createShare(input: Parameters<IDigitalOceanApi["createShare"]>[0]) {
    const { token, name, region, sizeGib, vpcIds, fresh } = input;
    const body = { name, region, size_gib: sizeGib, vpc_ids: vpcIds };
    const { share } = yield* this.required({
      token,
      purpose: `create the share "${name}"`,
      request: this.post("/nfs", body),
      schema: ShareReply,
      maybeExpectedStatus: fresh ? Option.some(201) : Option.none(),
    });
    return shareOf(share);
  }

  *getShare({ token, id, region }: { readonly token: string; readonly id: string; readonly region: string }) {
    const maybeFound = yield* this.ask({
      ...ANY_SUCCESS,
      token,
      purpose: `read share ${id}`,
      request: this.get(`/nfs/${encodeURIComponent(id)}?region=${encodeURIComponent(region)}`),
      schema: ShareReply,
    });
    return Option.map(maybeFound, ({ share }) => shareOf(share));
  }

  /**
   * Every share, page by page: DigitalOcean's NFS reference documents no paging for this list, but its collections page
   * by default, so each `links.pages.next` is followed. A list longer than it can read fails, since a share on a page
   * not read would look missing.
   */
  *shares({ token, maybeRegion }: Parameters<IDigitalOceanApi["shares"]>[0]) {
    const inRegion = Option.match(maybeRegion, { onNone: () => "", onSome: (region) => `&region=${encodeURIComponent(region)}` });
    const result: Share[] = [];
    for (let page = 1; page <= MAX_SHARE_PAGES; page++) {
      const { shares, links } = yield* this.required({
        ...ANY_SUCCESS,
        token,
        purpose: "list shares",
        request: this.get(`/nfs?per_page=${PER_PAGE}&page=${page}${inRegion}`),
        schema: SharesReply,
      });
      result.push(...shares.map(shareOf));
      const maybeNext = pipe(links, Option.flatMap(({ pages }) => pages), Option.flatMap(({ next }) => next));
      if (Option.isNone(maybeNext)) return result;
    }
    return yield* Effect.fail(
      new DigitalOceanRequestFailed({ purpose: "list shares", detail: `the list is longer than ${MAX_SHARE_PAGES} pages`, kind: "final" }),
    );
  }

  *resizeShare({ token, id, region, sizeGib }: { readonly token: string; readonly id: string; readonly region: string; readonly sizeGib: number }) {
    const request = this.post(`/nfs/${id}/actions`, { type: "resize", region, params: { size_gib: sizeGib } });
    yield* this.required({ ...ANY_SUCCESS, token, purpose: `resize share ${id}`, request, schema: Ignored });
  }

  *deleteShare({ token, id, region }: { readonly token: string; readonly id: string; readonly region: string }) {
    yield* this.deleted({
      ...ANY_SUCCESS,
      token,
      purpose: `delete share ${id}`,
      request: this.delete(`/nfs/${encodeURIComponent(id)}?region=${encodeURIComponent(region)}`),
    });
  }
}

/** DigitalOcean's API at `url`: its own, or a test's fake. */
export const digitalOceanApiLayer = (url: string) =>
  Layer.effect(
    DigitalOceanApi,
    Effect.gen(function* () {
      return new DigitalOceanApiImpl(url, yield* HttpClient.HttpClient);
    }),
  );
