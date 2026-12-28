import { Array as Arr, Option, Schema, Struct, pipe } from "effect";
import type { compute } from "jive-resource-provider-compute";
import { NFS_REGIONS } from "../regions";

/**
 * What the Jive server brings once DigitalOcean has sent the code to its callback: the code, the PKCE verifier it kept,
 * the redirect the code was issued for, and the person's answers to the connector's inputs (the region workers with no
 * filesystem run in). The code is exchanged inside the component, so a token first exists there.
 */
export interface ConsentBlob {
  readonly code: string;
  readonly verifier: string;
  readonly redirectUri: string;
  readonly inputs: { readonly region: (typeof NFS_REGIONS)[number] };
}

/** What a connection seals: DigitalOcean's tokens, the client they were issued to, the team they act as, and the region. */
export interface DigitalOceanCredential {
  readonly accessToken: string;
  readonly refreshToken: string;
  readonly expiresAt: number;
  readonly clientId: string;
  /** The DigitalOcean team's id: the connection's account, which each worker records so it is only ever read and removed through it. */
  readonly account: string;
  readonly region: string;
}

/**
 * A credential as it is sealed. One sealed by 0.2.0 has no team id; `teamOf` (system.ts) learns it from DigitalOcean with
 * the credential's own token, and the next refresh seals it in.
 */
export type SealedCredential = Omit<DigitalOceanCredential, "account"> & { readonly maybeAccount: Option.Option<string> };

const Consent = Schema.Struct({
  code: Schema.NonEmptyString,
  verifier: Schema.NonEmptyString,
  redirectUri: Schema.NonEmptyString,
  inputs: Schema.Struct({ region: Schema.Literals(NFS_REGIONS) }),
});
const Stored = Schema.Struct({
  accessToken: Schema.NonEmptyString,
  refreshToken: Schema.NonEmptyString,
  expiresAt: Schema.Number,
  clientId: Schema.NonEmptyString,
  maybeAccount: Schema.OptionFromOptionalKey(Schema.NonEmptyString),
  region: Schema.NonEmptyString,
}).pipe(Schema.encodeKeys({ maybeAccount: "account" }));

const decodeConsent = Schema.decodeUnknownOption(Schema.fromJsonString(Consent));
const decodeStored = Schema.decodeUnknownOption(Schema.fromJsonString(Stored));

/** The consent a blob holds, or none. It says nothing more: a schema's error would quote the blob. */
export const consentOfBlob = (blob: string): Option.Option<ConsentBlob> => decodeConsent(blob);
export const credentialOfBlob = (blob: string): Option.Option<SealedCredential> => decodeStored(blob);
/** The text a connection seals, which `credentialOfBlob` reads back. */
export const blobOfCredential = ({ accessToken, refreshToken, expiresAt, clientId, maybeAccount, region }: SealedCredential): string =>
  JSON.stringify({
    accessToken,
    refreshToken,
    expiresAt,
    clientId,
    ...Option.match(maybeAccount, { onNone: () => ({}), onSome: (account) => ({ account }) }),
    region,
  });

/** One resource type of one provider a person checks on the connector's page. */
export interface RequestedResource {
  readonly provider: string;
  readonly resourceType: string;
}

/** What DigitalOcean's consent page is asked for, and what the person is told the new credential can do first. */
export interface CredentialRequest {
  readonly request: { readonly scopes: ReadonlyArray<string> };
  readonly warning: string;
}

/** Every DigitalOcean scope's resource, in the order the scopes are asked for, with what a person calls it. */
const SCOPE_RESOURCES = {
  account: "your account",
  droplet: "droplets",
  firewall: "Cloud Firewalls",
  tag: "tags",
  nfs: "network file shares, their snapshots and access points",
  regions: "regions",
  sizes: "droplet sizes",
  image: "images",
  snapshot: "snapshots",
  actions: "recent actions",
  vpc: "VPC networks",
} as const;
type ScopeResource = keyof typeof SCOPE_RESOURCES;
const RESOURCE_ORDER: ReadonlyArray<ScopeResource> = Struct.keys(SCOPE_RESOURCES);

/** A scope's actions, in the order a warning names them, with the verb it uses. */
const SCOPE_ACTIONS = { create: "create", read: "read", update: "change", delete: "delete" } as const;
type ScopeAction = keyof typeof SCOPE_ACTIONS;
const ACTION_ORDER: ReadonlyArray<ScopeAction> = Struct.keys(SCOPE_ACTIONS);

/** A DigitalOcean OAuth scope, `<resource>:<action>`. */
interface Scope {
  readonly resource: ScopeResource;
  readonly action: ScopeAction;
}

const PROVIDER = "compute" satisfies (typeof compute)["kind"];
type ResourceType = keyof (typeof compute)["resourceTypes"];

/**
 * The narrowest scopes each resource type needs: the scope of every endpoint its functions call, as DigitalOcean's
 * OpenAPI spec declares it (https://github.com/digitalocean/openapi, `specification/resources/<resource>/*.yml`,
 * `security`, read at 11a2b8b), closed over each scope's "Required Scopes" on its own page under
 * https://docs.digitalocean.com/reference/api/scopes/ ("To add a scope to an API token, you must also add its required
 * scopes"). `account:read` is in both: the sign-in reads the team the token acts in (`GET /v2/account`), and a 0.2.0
 * credential learns its team the same way.
 *
 * - `worker` (create, get, list, remove; update calls nothing): `POST /v2/tags` (`tag:create`), `POST /v2/firewalls`
 *   (`firewall:create`), `GET /v2/sizes` (`sizes:read` and `regions:read`), `POST /v2/droplets` (`droplet:create`),
 *   `GET /v2/droplets/{id}` and `GET /v2/droplets?tag_name=` (`droplet:read`), `DELETE /v2/droplets/{id}`
 *   (`droplet:delete`), `GET /v2/firewalls` (`firewall:read`), `DELETE /v2/firewalls/{id}` (`firewall:delete`),
 *   `DELETE /v2/tags/{name}` (`tag:delete`). `droplet:create` requires `droplet:read`, `regions:read`, `sizes:read`,
 *   `actions:read`, `image:read`, `snapshot:read` and `vpc:read`; `tag:create` and `tag:delete` require `tag:read`.
 *   A worker that mounts a filesystem also lists shares (`GET /v2/nfs`, `nfs:read`): mounting is the filesystem type's `mount`
 *   permission, so that scope comes with `filesystem`.
 * - `filesystem` (create, get, list, update, remove): `GET /v2/nfs` (`nfs:read`), `GET /v2/vpcs` (`vpc:read`),
 *   `POST /v2/nfs` and the resize, `POST /v2/nfs/{id}/actions` (`nfs:create`), `DELETE /v2/nfs/{id}` (`nfs:delete`).
 *   `nfs:read` and `nfs:create` require `droplet:read`, `regions:read`, `sizes:read`, `actions:read`, `image:read` and
 *   `snapshot:read`; `nfs:delete` requires those and `nfs:update`.
 */
const SCOPES_OF_TYPE: Record<ResourceType, ReadonlyArray<Scope>> = {
  worker: [
    { resource: "account", action: "read" },
    { resource: "droplet", action: "create" },
    { resource: "droplet", action: "read" },
    { resource: "droplet", action: "delete" },
    { resource: "firewall", action: "create" },
    { resource: "firewall", action: "read" },
    { resource: "firewall", action: "delete" },
    { resource: "tag", action: "create" },
    { resource: "tag", action: "read" },
    { resource: "tag", action: "delete" },
    { resource: "regions", action: "read" },
    { resource: "sizes", action: "read" },
    { resource: "image", action: "read" },
    { resource: "snapshot", action: "read" },
    { resource: "actions", action: "read" },
    { resource: "vpc", action: "read" },
  ],
  filesystem: [
    { resource: "account", action: "read" },
    { resource: "nfs", action: "create" },
    { resource: "nfs", action: "read" },
    { resource: "nfs", action: "update" },
    { resource: "nfs", action: "delete" },
    { resource: "droplet", action: "read" },
    { resource: "regions", action: "read" },
    { resource: "sizes", action: "read" },
    { resource: "image", action: "read" },
    { resource: "snapshot", action: "read" },
    { resource: "actions", action: "read" },
    { resource: "vpc", action: "read" },
  ],
};

/** Every resource type this connector provides, in the provider's order. */
export const EVERY_RESOURCE_TYPE: ReadonlyArray<RequestedResource> = Object.keys(SCOPES_OF_TYPE).map((resourceType) => ({ provider: PROVIDER, resourceType }));

/** Derive coverage from the provider's token response, independently of what the user requested. */
export const resourcesCoveredBy = (scopes: ReadonlySet<string>): ReadonlyArray<RequestedResource> =>
  EVERY_RESOURCE_TYPE.filter(
    ({ resourceType }) => isResourceType(resourceType) && SCOPES_OF_TYPE[resourceType].every(({ resource, action }) => scopes.has(`${resource}:${action}`)),
  );

const isResourceType = (resourceType: string): resourceType is ResourceType => Object.hasOwn(SCOPES_OF_TYPE, resourceType);

/** The words with `last` before the last one: "a", "a and b", "a, b and c". */
const joined = ({ words, last }: { readonly words: ReadonlyArray<string>; readonly last: string }): string =>
  Arr.matchRight(words, { onEmpty: () => "", onNonEmpty: (before, end) => (before.length === 0 ? end : `${before.join(", ")}${last}${end}`) });
const listed = (words: ReadonlyArray<string>): string => joined({ words, last: " and " });

/**
 * The warning, read off the scopes alone, so it can never claim less than they allow: the resources it may change,
 * grouped by what it may do to them, then those it may only see.
 */
const warningOf = (scopes: ReadonlyArray<Scope>): string => {
  const actionsOf = (resource: ScopeResource) =>
    ACTION_ORDER.filter((action) => scopes.some((scope) => scope.resource === resource && scope.action === action));
  const resources = RESOURCE_ORDER.filter((resource) => actionsOf(resource).length > 0);
  const changed = new Map<string, Array<string>>();
  for (const resource of resources.filter((one) => actionsOf(one).some((action) => action !== "read"))) {
    const verbs = listed(actionsOf(resource).map((action) => SCOPE_ACTIONS[action]));
    changed.set(verbs, [
      ...pipe(
        Option.fromUndefinedOr(changed.get(verbs)),
        Option.getOrElse(() => []),
      ),
      SCOPE_RESOURCES[resource],
    ]);
  }
  const seen = resources.filter((resource) => actionsOf(resource).every((action) => action === "read")).map((resource) => SCOPE_RESOURCES[resource]);
  const clauses = [...changed].map(([verbs, nouns]) => `${verbs} ${listed(nouns)}`);
  const changes = joined({ words: clauses, last: ", and " });
  return `This credential can ${changes} in your DigitalOcean team. It can also see ${listed(seen)}; it can't see or change anything else, such as billing, DNS, Spaces or databases.`;
};

/**
 * What to ask DigitalOcean for so a connection can do everything the requested resource types declare (checking a type
 * requests all its permissions), and nothing more: the union of each type's scopes (`SCOPES_OF_TYPE`), in
 * `SCOPE_RESOURCES` order, with the warning a person answers before the sign-in starts.
 *
 * The abstract checks `requested` against what the connector offers before calling, so an empty list, another
 * provider's type or one this connector doesn't offer is a defect and throws.
 */
export const credentialFor = ({ requested }: { readonly requested: ReadonlyArray<RequestedResource> }): CredentialRequest => {
  if (requested.length === 0) throw new Error("credentialFor needs at least one requested resource type");
  const types = requested.map(({ provider, resourceType }) => {
    if (provider !== PROVIDER || !isResourceType(resourceType)) throw new Error(`the DigitalOcean connector doesn't offer ${provider} ${resourceType}`);
    return resourceType;
  });
  const wanted = types.flatMap((type) => SCOPES_OF_TYPE[type]);
  const scopes = RESOURCE_ORDER.flatMap((resource) =>
    ACTION_ORDER.filter((action) => wanted.some((scope) => scope.resource === resource && scope.action === action)).map((action) => ({ resource, action })),
  );
  return { request: { scopes: scopes.map(({ resource, action }) => `${resource}:${action}`) }, warning: warningOf(scopes) };
};
