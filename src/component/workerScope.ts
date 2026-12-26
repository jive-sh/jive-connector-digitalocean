import { Effect, Option } from "effect";
import { compute } from "jive-resource-provider-compute";
import { DigitalOceanRequestFailed, type Droplet, type Firewall } from "./digitalOceanApi/interface";
import { sha256Hex } from "./hashing";
import type { WorkerRecord } from "./workerRecord";

export const DEADLINE_GRACE_MS = 60_000;
export const hasEnded = (state: WorkerRecord["state"]): boolean => state === "succeeded" || state === "failed" || state === "timedOut";

export interface WorkerScope {
  readonly pool: string;
  readonly organization: string;
  readonly organizationTag: string;
  readonly poolTag: string;
}

export const organizationTag = (organization: string): Effect.Effect<string> =>
  Effect.map(
    Effect.promise(() => sha256Hex(organization)),
    (hash) => `jive-org-${hash.slice(0, 16)}`,
  );

export const dropletName = (worker: string): string => `jive-${worker.replace("/", "-")}`;

/** The connector gate has already validated the requested pool. A malformed mount setting must never widen a sweep. */
export function* workerScope(input: {
  readonly maybeConfigured: Option.Option<string>;
  readonly organization: string;
  readonly pool: string;
}): Effect.fn.Return<Option.Option<WorkerScope>, DigitalOceanRequestFailed> {
  const { maybeConfigured, organization, pool } = input;
  if (Option.isNone(maybeConfigured)) return Option.none();
  if (Option.isNone(compute.resourceTypes.worker.createdIn.id.parseId(maybeConfigured.value))) {
    return yield* Effect.fail(
      new DigitalOceanRequestFailed({ purpose: "scope worker cleanup", detail: "WORKER_SCOPED_POOL must name one compute pool", kind: "final" }),
    );
  }
  if (maybeConfigured.value !== pool) return Option.none();
  return Option.some(yield* poolScope({ organization, pool }));
}

export function* poolScope({ organization, pool }: { readonly organization: string; readonly pool: string }): Effect.fn.Return<WorkerScope> {
  const hash = yield* Effect.promise(() => sha256Hex(JSON.stringify({ organization, pool })));
  return { organization, pool, organizationTag: yield* organizationTag(organization), poolTag: `jive-pool-${hash}` };
}

/** Whether `worker` is a worker's id, of that pool. */
export const isWorkerIn = (pool: string, worker: string): boolean =>
  Option.exists(compute.resourceTypes.worker.id.parseId(worker), ({ reach }) => reach === pool);

export function belongsToPool({ record, scope }: { readonly record: WorkerRecord; readonly scope: WorkerScope }): boolean {
  return record.organization === scope.organization && isWorkerIn(scope.pool, record.worker);
}

/** Conflicting ownership tags are ambiguous even when the listing matched the requested tag. */
export function hasScopeTags({
  tags,
  scope,
  allowLegacy,
}: {
  readonly tags: readonly string[];
  readonly scope: WorkerScope;
  readonly allowLegacy: boolean;
}): boolean {
  return (
    tags.includes(scope.organizationTag) &&
    (allowLegacy || tags.includes(scope.poolTag)) &&
    tags.every((tag) => (!tag.startsWith("jive-org-") || tag === scope.organizationTag) && (!tag.startsWith("jive-pool-") || tag === scope.poolTag))
  );
}

/** Validate the whole machine before the first write. Older droplets have no pool tag, so require the exact
 * recorded worker identity, including its random tag and full generated name. A name alone never proves a pool. */
export function matchesMachine(input: {
  readonly scope: WorkerScope;
  readonly record: WorkerRecord;
  readonly droplets: readonly Droplet[];
  readonly firewalls: readonly Firewall[];
}): boolean {
  const { scope, record, droplets, firewalls } = input;
  if (!belongsToPool({ scope, record }) || !/^jive-worker-[a-f0-9]{24}$/.test(record.tag)) return false;
  const bound = Option.isSome(record.maybeConnection);
  if (bound && (droplets.length > 1 || firewalls.length > 1)) return false;
  for (const droplet of droplets) {
    if (bound && droplet.region !== record.region) return false;
    if (Option.exists(record.maybeDropletId, (id) => droplet.id !== id)) return false;
    if (
      droplet.name !== dropletName(record.worker) ||
      !droplet.tags.includes(record.tag) ||
      droplet.tags.some((tag) => tag.startsWith("jive-worker-") && tag !== record.tag)
    )
      return false;
    if (!hasScopeTags({ tags: droplet.tags, scope, allowLegacy: !bound })) return false;
  }
  return firewalls.every(
    (firewall) =>
      !Option.exists(record.maybeFirewallId, (id) => firewall.id !== id) &&
      firewall.name === record.tag &&
      firewall.tags.length === 1 &&
      firewall.tags.includes(record.tag) &&
      firewall.dropletIds.every((id) => droplets.some((droplet) => droplet.id === id)),
  );
}
