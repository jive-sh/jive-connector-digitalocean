import { describe, expect, test } from "bun:test";
import { Option, Result } from "effect";
import {
  MAX_WORKER_ID_BYTES,
  decodeWorkerIdTag,
  deploymentTagOf,
  encodeWorkerIdTag,
  listDigitalOceanMachines,
  machineSecretsOf,
  machineTagOf,
  machineTagsFor,
  machineViewOf,
  summarizeDigitalOceanMachine,
  validateMachineReportConfig,
} from "../src/component/statelessMachines";

const expectSuccess = <A, E>(result: Result.Result<A, E>): A => {
  if (Result.isFailure(result)) throw new Error(`Expected success, got failure: ${String(result.failure)}`);
  return result.success;
};

describe("lossless DigitalOcean worker ID tag codec", () => {
  test.each([
    { name: "mixed-case launcher ID", worker: "k17AbC_9-XyZ" },
    { name: "pooled mixed-case ID", worker: "decomp/k17AbC_9-XyZ" },
    { name: "Unicode and symbols", worker: "build/job-αβγ-🚀_v1.2+sha" },
    { name: "120-byte ASCII boundary", worker: "a".repeat(MAX_WORKER_ID_BYTES) },
    { name: "120-byte multi-byte UTF-8 boundary", worker: "🚀".repeat(MAX_WORKER_ID_BYTES / 4) },
  ])("round-trips $name losslessly through lowercase and uppercase tags", ({ worker }) => {
    const tag = expectSuccess(encodeWorkerIdTag(worker));
    expect(tag).toMatch(/^jive-wid-[0-9a-f]+$/);
    expect(tag.length).toBeLessThanOrEqual(255);
    expect(decodeWorkerIdTag(["jive-worker", tag])).toEqual(Option.some(worker));
    expect(decodeWorkerIdTag([tag.toUpperCase()])).toEqual(Option.some(worker));
  });

  test.each([
    { name: "empty string", worker: "" },
    { name: "whitespace-only string", worker: "   " },
    { name: "121-byte ASCII overflow", worker: "a".repeat(MAX_WORKER_ID_BYTES + 1) },
    { name: "124-byte multi-byte UTF-8 overflow", worker: "🚀".repeat(MAX_WORKER_ID_BYTES / 4 + 1) },
    { name: "NUL control character", worker: "pool/run\u0000one" },
    { name: "newline control character", worker: "pool/run\none" },
    { name: "DEL control character", worker: "pool/run\u007fone" },
  ])("rejects $name on encode", ({ worker }) => {
    expect(Result.isFailure(encodeWorkerIdTag(worker))).toBe(true);
  });

  test.each([
    { name: "missing wid tag", tags: ["jive-worker", "jive-dep-0123456789abcdef01234567"] },
    { name: "empty payload", tags: ["jive-wid-"] },
    { name: "odd-length hex", tags: ["jive-wid-616"] },
    { name: "non-hex characters", tags: ["jive-wid-zzzz"] },
    { name: "invalid UTF-8 sequence", tags: ["jive-wid-fffe"] },
    { name: "oversized hex payload (> 120 bytes)", tags: [`jive-wid-${"61".repeat(MAX_WORKER_ID_BYTES + 1)}`] },
    { name: "encoded control character", tags: ["jive-wid-610a62"] },
    { name: "encoded whitespace only", tags: ["jive-wid-2020"] },
    { name: "conflicting wid tags", tags: ["jive-wid-6162", "jive-wid-6364"] },
  ])("returns none for $name on decode", ({ tags }) => {
    expect(decodeWorkerIdTag(tags)).toEqual(Option.none());
  });
});

describe("deterministic deployment and machine tags", () => {
  test("produces stable jive-dep-<24-hex> and jive-worker-<24-hex> tags isolated across org, deployment, and worker", async () => {
    const depA = await deploymentTagOf("org-acme", "prod");
    const depAAgain = await deploymentTagOf("org-acme", "prod");
    const depOtherDeployment = await deploymentTagOf("org-acme", "preview");
    const depOtherOrg = await deploymentTagOf("org-beta", "prod");

    expect(depA).toBe(depAAgain);
    expect(depA).toMatch(/^jive-dep-[0-9a-f]{24}$/);
    expect(depA).not.toBe(depOtherDeployment);
    expect(depA).not.toBe(depOtherOrg);

    const machineA = await machineTagOf("org-acme", "prod", "decomp/run-1");
    const machineAAgain = await machineTagOf("org-acme", "prod", "decomp/run-1");
    const machineOtherWorker = await machineTagOf("org-acme", "prod", "decomp/run-2");
    const machineOtherDeployment = await machineTagOf("org-acme", "preview", "decomp/run-1");
    const machineOtherOrg = await machineTagOf("org-beta", "prod", "decomp/run-1");

    expect(machineA).toBe(machineAAgain);
    expect(machineA).toMatch(/^jive-worker-[0-9a-f]{24}$/);
    expect(machineA).not.toBe(machineOtherWorker);
    expect(machineA).not.toBe(machineOtherDeployment);
    expect(machineA).not.toBe(machineOtherOrg);
  });

  test("machineTagsFor bundles deploymentTag, machineTag, and workerIdTag and rejects invalid inputs", async () => {
    const bundle = expectSuccess(await machineTagsFor({ organization: "org-acme", deployment: "prod", worker: "decomp/k17AbC_9-XyZ" }));
    expect(bundle.deploymentTag).toBe(await deploymentTagOf("org-acme", "prod"));
    expect(bundle.machineTag).toBe(await machineTagOf("org-acme", "prod", "decomp/k17AbC_9-XyZ"));
    expect(bundle.workerIdTag).toBe(expectSuccess(encodeWorkerIdTag("decomp/k17AbC_9-XyZ")));
    expect(bundle.tags).toEqual([bundle.deploymentTag, bundle.machineTag, bundle.workerIdTag]);
    expect(decodeWorkerIdTag(bundle.tags)).toEqual(Option.some("decomp/k17AbC_9-XyZ"));

    expect(Result.isFailure(await machineTagsFor({ organization: "", deployment: "prod", worker: "decomp/a" }))).toBe(true);
    expect(Result.isFailure(await machineTagsFor({ organization: "org-acme", deployment: "   ", worker: "decomp/a" }))).toBe(true);
    expect(Result.isFailure(await machineTagsFor({ organization: "org-acme", deployment: "prod", worker: "" }))).toBe(true);
  });
});

describe("report URL validation and secret extraction", () => {
  test("accepts strict HTTPS URLs and trims valid secrets", () => {
    const validated = expectSuccess(validateMachineReportConfig({ url: "https://acme.convex.site/jive/machine-report", secret: "  secret-token-123  " }));
    expect(validated).toEqual({ url: "https://acme.convex.site/jive/machine-report", secret: "secret-token-123" });
  });

  test.each([
    { name: "HTTP URL", url: "http://acme.convex.site/report", secret: "secret" },
    { name: "loopback HTTP URL", url: "http://127.0.0.1:8080/report", secret: "secret" },
    { name: "embedded username and password", url: "https://user:pass@acme.convex.site/report", secret: "secret" },
    { name: "embedded username only", url: "https://user@acme.convex.site/report", secret: "secret" },
    { name: "non-HTTPS scheme", url: "file:///etc/passwd", secret: "secret" },
    { name: "malformed URL", url: "not a url", secret: "secret" },
    { name: "blank URL", url: "   ", secret: "secret" },
    { name: "control char in URL", url: "https://acme.convex.site/report\n", secret: "secret" },
    { name: "blank secret", url: "https://acme.convex.site/report", secret: "   " },
    { name: "control char in secret", url: "https://acme.convex.site/report", secret: "abc\ndef" },
  ])("rejects $name", ({ url, secret }) => {
    expect(Result.isFailure(validateMachineReportConfig({ url, secret }))).toBe(true);
  });

  test("machineSecretsOf extracts report.secret for scrubbing", () => {
    expect(machineSecretsOf({ report: { secret: "top-secret-report-key" } })).toEqual(["top-secret-report-key"]);
    expect(machineSecretsOf({ report: { secret: "" } })).toEqual([]);
  });
});

describe("stateless MachineSnapshot summarization and listMachines grouping", () => {
  test("summarizes running, starting, powered-off, archived, and orphaned-firewall machines accurately", () => {
    const running = summarizeDigitalOceanMachine({
      worker: "decomp/run-1",
      account: "team-uuid",
      droplets: [{ status: "active", tags: [], maybeCreatedAt: Option.some(2000) }],
      firewalls: [{ tags: [], maybeCreatedAt: Option.some(1500) }],
    });
    expect(running).toEqual({ id: "decomp/run-1", account: "team-uuid", state: "running", stopped: false, resources: 2, createdAt: 1500 });
    expect(machineViewOf(running)).toEqual({ id: "decomp/run-1", state: "running", resources: 2, createdAt: 1500 });

    const starting = summarizeDigitalOceanMachine({
      worker: "decomp/run-2",
      account: "team-uuid",
      droplets: [{ status: "new", tags: [], maybeCreatedAt: Option.some(3000) }],
      firewalls: [{ tags: [], maybeCreatedAt: Option.none() }],
    });
    expect(starting).toEqual({ id: "decomp/run-2", account: "team-uuid", state: "starting", stopped: false, resources: 2, createdAt: 3000 });

    const poweredOff = summarizeDigitalOceanMachine({
      worker: "decomp/run-3",
      account: "team-uuid",
      droplets: [{ status: "off", tags: [], maybeCreatedAt: Option.some(4000) }],
      firewalls: [{ tags: [], maybeCreatedAt: Option.some(3900) }],
    });
    expect(poweredOff).toEqual({ id: "decomp/run-3", account: "team-uuid", state: "stopped", stopped: true, resources: 2, createdAt: 3900 });

    const archived = summarizeDigitalOceanMachine({
      worker: "decomp/run-4",
      account: "team-uuid",
      droplets: [{ status: "archive", tags: [], maybeCreatedAt: Option.none() }],
      firewalls: [],
    });
    expect(archived).toEqual({ id: "decomp/run-4", account: "team-uuid", state: "stopped", stopped: true, resources: 1, createdAt: 0 });

    const orphanedFirewall = summarizeDigitalOceanMachine({
      worker: "decomp/run-5",
      account: "team-uuid",
      droplets: [],
      firewalls: [{ tags: [], maybeCreatedAt: Option.some(5000) }],
    });
    expect(orphanedFirewall).toEqual({ id: "decomp/run-5", account: "team-uuid", state: "stopped", stopped: true, resources: 1, createdAt: 5000 });
  });

  test("groups paginated droplets and firewalls by worker ID, surfaces orphaned firewalls, and ignores foreign resources", async () => {
    const runningTags = expectSuccess(await machineTagsFor({ organization: "org-acme", deployment: "prod", worker: "decomp/k17AbC_1" }));
    const orphanTags = expectSuccess(await machineTagsFor({ organization: "org-acme", deployment: "prod", worker: "decomp/k17AbC_2" }));
    const otherPoolTags = expectSuccess(await machineTagsFor({ organization: "org-acme", deployment: "prod", worker: "build/k17AbC_3" }));
    const otherDeploymentTags = expectSuccess(await machineTagsFor({ organization: "org-acme", deployment: "preview", worker: "decomp/k17AbC_4" }));

    const droplets = [
      { status: "active", tags: ["jive-worker", ...runningTags.tags], maybeCreatedAt: Option.some(2000) },
      { status: "active", tags: ["jive-worker", ...otherPoolTags.tags], maybeCreatedAt: Option.some(2100) },
      { status: "active", tags: ["jive-worker", ...otherDeploymentTags.tags], maybeCreatedAt: Option.some(2200) },
      // Foreign / unowned droplets without a valid jive-wid-* tag or with conflicting deployment tags.
      { status: "active", tags: ["jive-worker", runningTags.deploymentTag], maybeCreatedAt: Option.some(2300) },
      { status: "active", tags: ["jive-worker", runningTags.deploymentTag, "jive-wid-zzzz"], maybeCreatedAt: Option.some(2400) },
      {
        status: "active",
        tags: [runningTags.deploymentTag, otherDeploymentTags.deploymentTag, runningTags.workerIdTag],
        maybeCreatedAt: Option.some(2500),
      },
      { status: "active", tags: [], maybeCreatedAt: Option.some(2600) },
    ];
    const firewalls = [
      { tags: [...runningTags.tags], maybeCreatedAt: Option.some(1800) },
      // Orphaned firewall whose droplet is already gone must still surface for cleanup.
      { tags: [...orphanTags.tags], maybeCreatedAt: Option.some(1900) },
      { tags: [...otherPoolTags.tags], maybeCreatedAt: Option.some(1950) },
      { tags: [...otherDeploymentTags.tags], maybeCreatedAt: Option.some(1960) },
      { tags: ["unrelated-firewall"], maybeCreatedAt: Option.some(1970) },
    ];

    const decompMachines = listDigitalOceanMachines({
      account: "team-uuid",
      deploymentTag: runningTags.deploymentTag,
      maybePool: Option.some("decomp"),
      droplets,
      firewalls,
    });
    expect(decompMachines).toEqual([
      { id: "decomp/k17AbC_1", account: "team-uuid", state: "running", stopped: false, resources: 2, createdAt: 1800 },
      { id: "decomp/k17AbC_2", account: "team-uuid", state: "stopped", stopped: true, resources: 1, createdAt: 1900 },
    ]);

    const allDeploymentMachines = listDigitalOceanMachines({
      account: "team-uuid",
      deploymentTag: runningTags.deploymentTag,
      maybePool: Option.none(),
      droplets,
      firewalls,
    });
    expect(allDeploymentMachines.map(({ id, resources, stopped }) => ({ id, resources, stopped }))).toEqual([
      { id: "build/k17AbC_3", resources: 2, stopped: false },
      { id: "decomp/k17AbC_1", resources: 2, stopped: false },
      { id: "decomp/k17AbC_2", resources: 1, stopped: true },
    ]);
  });
});
