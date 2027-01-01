import { Context, Data, type Effect, type Option } from "effect";

/**
 * What a failed call says about the next one. `transientRequest`: the same call may work later. `signInExpired`:
 * DigitalOcean no longer takes the token, HTTP 401 (https://docs.digitalocean.com/reference/api/reference/security/); a
 * missing permission is 403. `final`: neither.
 */
export type RequestFailureKind = "transientRequest" | "signInExpired" | "final";

/**
 * DigitalOcean's API failed or answered something else. `detail` names the status or the shape, never DigitalOcean's
 * reply or the token: a workflow's log may show it.
 */
export class DigitalOceanRequestFailed extends Data.TaggedError("DigitalOceanRequestFailed")<{
  readonly purpose: string;
  readonly detail: string;
  readonly kind: RequestFailureKind;
}> {
  override get message(): string {
    return `DigitalOcean could not ${this.purpose}: ${this.detail}`;
  }
}

/** The account a token acts in: its team, which is what a connection records as whose it is. */
export interface DigitalOceanAccount {
  readonly teamId: string;
  readonly teamName: string;
}

/** A droplet plan as DigitalOcean lists it. */
export interface DropletSize {
  readonly slug: string;
  readonly vcpus: number;
  readonly memoryMib: number;
  readonly priceHourly: number;
  readonly regions: ReadonlyArray<string>;
  readonly available: boolean;
}

export interface Droplet {
  readonly id: number;
  readonly name: string;
  /** `new`, `active`, `off` or `archive`. */
  readonly status: string;
  readonly tags: ReadonlyArray<string>;
  readonly region: string;
  readonly maybeVpcId: Option.Option<string>;
  readonly maybeCreatedAt: Option.Option<number>;
}

/** One rule of a Cloud Firewall, in DigitalOcean's own shape. */
export interface FirewallRule {
  readonly protocol: "tcp" | "udp" | "icmp";
  /** A port, a range ("8000-9000"), or "0" for every port; none for ICMP. */
  readonly maybePorts: Option.Option<string>;
  readonly addresses: ReadonlyArray<string>;
}

export interface Firewall {
  readonly id: string;
  readonly name: string;
  readonly tags: ReadonlyArray<string>;
  readonly dropletIds: ReadonlyArray<number>;
  readonly maybeCreatedAt: Option.Option<number>;
}

/** A network file share. Its host and mount path are there once it is active. */
export interface Share {
  readonly id: string;
  readonly name: string;
  readonly region: string;
  readonly sizeGib: number;
  /** `CREATING`, `ACTIVE`, `INACTIVE`, `FAILED` or `DELETED`. */
  readonly status: string;
  readonly maybeHost: Option.Option<string>;
  readonly maybeMountPath: Option.Option<string>;
  readonly vpcIds: ReadonlyArray<string>;
}

/** DigitalOcean's v2 API (https://docs.digitalocean.com/reference/api/), as an OAuth access token reaches it. */
export interface IDigitalOceanApi {
  account(token: string): Effect.fn.Return<DigitalOceanAccount, DigitalOceanRequestFailed>;
  sizes(token: string): Effect.fn.Return<ReadonlyArray<DropletSize>, DigitalOceanRequestFailed>;
  /** The region's default VPC, which DigitalOcean puts a droplet in when none is named; none before the region has one. */
  defaultVpc(input: { readonly token: string; readonly region: string }): Effect.fn.Return<Option.Option<string>, DigitalOceanRequestFailed>;
  createDroplet(input: {
    readonly token: string;
    readonly name: string;
    readonly region: string;
    readonly size: string;
    readonly image: string;
    readonly tags: ReadonlyArray<string>;
    readonly userData: string;
    readonly maybeVpcId: Option.Option<string>;
  }): Effect.fn.Return<Droplet, DigitalOceanRequestFailed>;
  getDroplet(input: { readonly token: string; readonly id: number }): Effect.fn.Return<Option.Option<Droplet>, DigitalOceanRequestFailed>;
  /** The droplets carrying the tag: every one, or those on the first page. */
  dropletsTagged(input: {
    readonly token: string;
    readonly tag: string;
    readonly allPages: boolean;
  }): Effect.fn.Return<ReadonlyArray<Droplet>, DigitalOceanRequestFailed>;
  /** Succeeds when the droplet is gone, already gone included. */
  deleteDroplet(input: { readonly token: string; readonly id: number }): Effect.fn.Return<void, DigitalOceanRequestFailed>;
  createFirewall(input: {
    readonly token: string;
    readonly name: string;
    /** The firewall covers every droplet carrying one of these tags, from the moment it boots. */
    readonly tags: ReadonlyArray<string>;
    readonly inbound: ReadonlyArray<FirewallRule>;
    readonly outbound: ReadonlyArray<FirewallRule>;
  }): Effect.fn.Return<Firewall, DigitalOceanRequestFailed>;
  firewalls(input: { readonly token: string; readonly allPages: boolean }): Effect.fn.Return<ReadonlyArray<Firewall>, DigitalOceanRequestFailed>;
  /** Succeeds when the firewall is gone, already gone included. */
  deleteFirewall(input: { readonly token: string; readonly id: string }): Effect.fn.Return<void, DigitalOceanRequestFailed>;
  /** Makes a tag. A firewall can only name a tag that exists, and a worker's own tag is new. */
  createTag(input: { readonly token: string; readonly name: string }): Effect.fn.Return<void, DigitalOceanRequestFailed>;
  /** Deletes a tag; one already gone counts as done. */
  deleteTag(input: { readonly token: string; readonly name: string }): Effect.fn.Return<void, DigitalOceanRequestFailed>;
  /** `fresh`: only an answer that says DigitalOcean made the share now, HTTP 201, succeeds. */
  createShare(input: {
    readonly token: string;
    readonly name: string;
    readonly region: string;
    readonly sizeGib: number;
    readonly vpcIds: ReadonlyArray<string>;
    readonly fresh: boolean;
  }): Effect.fn.Return<Share, DigitalOceanRequestFailed>;
  getShare(input: { readonly token: string; readonly id: string; readonly region: string }): Effect.fn.Return<Option.Option<Share>, DigitalOceanRequestFailed>;
  shares(input: { readonly token: string; readonly maybeRegion: Option.Option<string> }): Effect.fn.Return<ReadonlyArray<Share>, DigitalOceanRequestFailed>;
  resizeShare(input: {
    readonly token: string;
    readonly id: string;
    readonly region: string;
    readonly sizeGib: number;
  }): Effect.fn.Return<void, DigitalOceanRequestFailed>;
  /** Succeeds when the share is gone, already gone included. */
  deleteShare(input: { readonly token: string; readonly id: string; readonly region: string }): Effect.fn.Return<void, DigitalOceanRequestFailed>;
}
export class DigitalOceanApi extends Context.Service<DigitalOceanApi, IDigitalOceanApi>()("DigitalOceanApi") {}
