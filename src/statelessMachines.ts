import { Array as Arr, Option, Result } from "effect";
import { sha256Hex } from "./component/hashing";

export const DEPLOYMENT_TAG_PREFIX = "jive-dep-";
export const MACHINE_TAG_PREFIX = "jive-worker-";
export const WORKER_ID_TAG_PREFIX = "jive-wid-";

/** Fits DigitalOcean's 255-character tag limit as `jive-wid-<240-hex>` (9 + 240 = 249 chars). */
export const MAX_WORKER_ID_BYTES = 120;

const LOWERCASE_HEX = /^[0-9a-f]+$/;
const STOPPED_DROPLET_STATUSES = new Set(["off", "archive"]);

const hasControlChars = (value: string): boolean => {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || (code >= 0x7f && code <= 0x9f)) return true;
  }
  return false;
};

/** Stable per-(organization, deployment) tag used to list a deployment's live machines without state. */
export async function deploymentTagOf(organization: string, deployment: string): Promise<string> {
  const hash = await sha256Hex(JSON.stringify(["jive-deployment", organization, deployment]));
  return `${DEPLOYMENT_TAG_PREFIX}${hash.slice(0, 24)}`;
}

/** Stable per-(organization, deployment, worker) tag carried by a machine's droplet and firewall. */
export async function machineTagOf(organization: string, deployment: string, worker: string): Promise<string> {
  const hash = await sha256Hex(JSON.stringify(["jive-machine", organization, deployment, worker]));
  return `${MACHINE_TAG_PREFIX}${hash.slice(0, 24)}`;
}

/**
 * Losslessly encodes any UTF-8 / mixed-case worker ID into a lowercase DigitalOcean tag (`jive-wid-<hex>`) so it
 * survives DigitalOcean's case-insensitive tag normalization.
 */
export function encodeWorkerIdTag(worker: string): Result.Result<string, string> {
  if (worker.trim().length === 0) return Result.fail("worker ID must be non-empty");
  if (hasControlChars(worker)) return Result.fail("worker ID must not contain control characters");
  const bytes = new TextEncoder().encode(worker);
  if (bytes.length > MAX_WORKER_ID_BYTES) return Result.fail(`worker ID exceeds ${MAX_WORKER_ID_BYTES} UTF-8 bytes`);
  const hex = [...bytes].map((byte) => byte.toString(16).padStart(2, "0")).join("");
  return Result.succeed(`${WORKER_ID_TAG_PREFIX}${hex}`);
}

/**
 * Decodes the original worker ID from a resource's `jive-wid-<hex>` tag, ignoring tag case and returning none for
 * missing, conflicting, odd-length, non-hex, oversized, control-character, or invalid UTF-8 tags.
 */
export function decodeWorkerIdTag(tags: ReadonlyArray<string>): Option.Option<string> {
  const matching = new Set(tags.map((tag) => tag.toLowerCase()).filter((tag) => tag.startsWith(WORKER_ID_TAG_PREFIX)));
  if (matching.size !== 1) return Option.none();
  const maybeTag = Arr.head([...matching]);
  if (Option.isNone(maybeTag)) return Option.none();
  const payload = maybeTag.value.slice(WORKER_ID_TAG_PREFIX.length);
  if (payload.length === 0 || payload.length % 2 !== 0 || payload.length > MAX_WORKER_ID_BYTES * 2 || !LOWERCASE_HEX.test(payload)) {
    return Option.none();
  }
  const bytes = new Uint8Array(payload.length / 2);
  for (let i = 0; i < bytes.length; i += 1) {
    bytes[i] = Number.parseInt(payload.slice(i * 2, i * 2 + 2), 16);
  }
  let decoded: string;
  try {
    decoded = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return Option.none();
  }
  if (decoded.trim().length === 0 || hasControlChars(decoded)) return Option.none();
  return Option.some(decoded);
}

export interface MachineTags {
  readonly deploymentTag: string;
  readonly machineTag: string;
  readonly workerIdTag: string;
  readonly tags: readonly [string, string, string];
}

/** Derives the full set of stateless DigitalOcean tags for a machine. */
export async function machineTagsFor(input: {
  readonly organization: string;
  readonly deployment: string;
  readonly worker: string;
}): Promise<Result.Result<MachineTags, string>> {
  if (input.organization.trim().length === 0) return Result.fail("organization must be non-empty");
  if (input.deployment.trim().length === 0) return Result.fail("deployment must be non-empty");
  const encodedWorkerId = encodeWorkerIdTag(input.worker);
  if (Result.isFailure(encodedWorkerId)) return Result.fail(encodedWorkerId.failure);
  const [deploymentTag, machineTag] = await Promise.all([
    deploymentTagOf(input.organization, input.deployment),
    machineTagOf(input.organization, input.deployment, input.worker),
  ]);
  const workerIdTag = encodedWorkerId.success;
  return Result.succeed({ deploymentTag, machineTag, workerIdTag, tags: [deploymentTag, machineTag, workerIdTag] });
}

export interface MachineReportConfig {
  readonly url: string;
  readonly secret: string;
}

/** Validates a stateless machine's report callback config: strict HTTPS with no embedded credentials, plus a non-empty secret. */
export function validateMachineReportConfig(config: MachineReportConfig): Result.Result<MachineReportConfig, string> {
  const trimmedUrl = config.url.trim();
  if (trimmedUrl.length === 0) return Result.fail("machine report URL must be non-empty");
  if (hasControlChars(config.url)) return Result.fail("machine report URL must not contain control characters");
  let parsed: URL;
  try {
    parsed = new URL(trimmedUrl);
  } catch {
    return Result.fail("machine report URL is not a valid URL");
  }
  if (parsed.protocol !== "https:") return Result.fail("machine report URL must use https");
  if (parsed.username !== "" || parsed.password !== "") return Result.fail("machine report URL must not contain credentials");
  if (parsed.hostname.length === 0) return Result.fail("machine report URL must include a host");
  const trimmedSecret = config.secret.trim();
  if (trimmedSecret.length === 0) return Result.fail("machine report secret must be non-empty");
  if (hasControlChars(config.secret)) return Result.fail("machine report secret must not contain control characters");
  return Result.succeed({ url: parsed.href, secret: trimmedSecret });
}

/** Extracts secrets from a stateless machine spec so connector answers, errors, and logs always scrub them. */
export function machineSecretsOf(spec: { readonly report: { readonly secret: string } }): ReadonlyArray<string> {
  return spec.report.secret.length === 0 ? [] : [spec.report.secret];
}

export type MachineState = "starting" | "running" | "stopped";

export interface StatelessDropletView {
  readonly status: string;
  readonly tags: ReadonlyArray<string>;
  readonly maybeCreatedAt: Option.Option<number>;
}

export interface StatelessFirewallView {
  readonly tags: ReadonlyArray<string>;
  readonly maybeCreatedAt: Option.Option<number>;
}

export interface DigitalOceanMachineSnapshot {
  readonly id: string;
  readonly account: string;
  readonly state: MachineState;
  readonly stopped: boolean;
  readonly resources: number;
  readonly createdAt: number;
}

/** The `compute@0.8.0` `machineView` shape derived from live DigitalOcean resources alone. */
export interface MachineView {
  readonly id: string;
  readonly state: MachineState;
  readonly resources: number;
  readonly createdAt: number;
}

export function machineStateOf(droplets: ReadonlyArray<Pick<StatelessDropletView, "status">>): MachineState {
  if (droplets.length === 0) return "stopped";
  if (droplets.every(({ status }) => STOPPED_DROPLET_STATUSES.has(status))) return "stopped";
  if (droplets.some(({ status }) => status === "active")) return "running";
  return "starting";
}

/** Projects a `DigitalOceanMachineSnapshot` to the `compute@0.8.0` `machineView` contract shape. */
export const machineViewOf = (snapshot: DigitalOceanMachineSnapshot): MachineView => ({
  id: snapshot.id,
  state: snapshot.state,
  resources: snapshot.resources,
  createdAt: snapshot.createdAt,
});

/** Summarizes the live DigitalOcean droplets and firewalls carrying one machine's tags. */
export function summarizeDigitalOceanMachine(input: {
  readonly worker: string;
  readonly account: string;
  readonly droplets: ReadonlyArray<StatelessDropletView>;
  readonly firewalls: ReadonlyArray<StatelessFirewallView>;
}): DigitalOceanMachineSnapshot {
  const state = machineStateOf(input.droplets);
  const dropletTimes = input.droplets.map((droplet) => droplet.maybeCreatedAt);
  const firewallTimes = input.firewalls.map((firewall) => firewall.maybeCreatedAt);
  const timestamps = Arr.getSomes([...dropletTimes, ...firewallTimes]);
  const createdAt = timestamps.length === 0 ? 0 : Math.min(...timestamps);
  return {
    id: input.worker,
    account: input.account,
    state,
    stopped: state === "stopped",
    resources: input.droplets.length + input.firewalls.length,
    createdAt,
  };
}

const matchesDeploymentTag = (tags: ReadonlyArray<string>, deploymentTag: string): boolean => {
  const expected = deploymentTag.toLowerCase();
  const deploymentTags = new Set(tags.map((tag) => tag.toLowerCase()).filter((tag) => tag.startsWith(DEPLOYMENT_TAG_PREFIX)));
  return deploymentTags.size === 1 && deploymentTags.has(expected);
};

/**
 * Groups paginated droplets and firewalls for a deployment by their decoded `jive-wid-*` worker ID so orphaned
 * firewalls whose droplet is already gone still surface for cleanup, while foreign or untagged resources are ignored.
 */
export function listDigitalOceanMachines(input: {
  readonly account: string;
  readonly deploymentTag: string;
  readonly maybePool: Option.Option<string>;
  readonly droplets: ReadonlyArray<StatelessDropletView>;
  readonly firewalls: ReadonlyArray<StatelessFirewallView>;
}): ReadonlyArray<DigitalOceanMachineSnapshot> {
  const grouped = new Map<string, { readonly droplets: Array<StatelessDropletView>; readonly firewalls: Array<StatelessFirewallView> }>();
  const matchesPool = (worker: string): boolean =>
    Option.match(input.maybePool, {
      onNone: () => true,
      onSome: (pool) => worker.startsWith(`${pool}/`) && worker.length > pool.length + 1,
    });
  const entryFor = (worker: string) => {
    const maybeExisting = Option.fromUndefinedOr(grouped.get(worker));
    if (Option.isSome(maybeExisting)) return maybeExisting.value;
    const created: { readonly droplets: Array<StatelessDropletView>; readonly firewalls: Array<StatelessFirewallView> } = {
      droplets: [],
      firewalls: [],
    };
    grouped.set(worker, created);
    return created;
  };
  for (const droplet of input.droplets) {
    if (!matchesDeploymentTag(droplet.tags, input.deploymentTag)) continue;
    const maybeWorker = decodeWorkerIdTag(droplet.tags);
    if (Option.isNone(maybeWorker) || !matchesPool(maybeWorker.value)) continue;
    entryFor(maybeWorker.value).droplets.push(droplet);
  }
  for (const firewall of input.firewalls) {
    if (!matchesDeploymentTag(firewall.tags, input.deploymentTag)) continue;
    const maybeWorker = decodeWorkerIdTag(firewall.tags);
    if (Option.isNone(maybeWorker) || !matchesPool(maybeWorker.value)) continue;
    entryFor(maybeWorker.value).firewalls.push(firewall);
  }
  return [...grouped.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([worker, { droplets, firewalls }]) => summarizeDigitalOceanMachine({ worker, account: input.account, droplets, firewalls }));
}
