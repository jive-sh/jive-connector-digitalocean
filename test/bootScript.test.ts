import { describe, expect, test } from "bun:test";
import { Option } from "effect";
import { bootScript, dockerRun, refusalOfContainer, refusalOfRunFlags, shellQuote, USER_DATA_LIMIT, type BootScriptInput } from "../src/component/bootScript";
import { dockerNetwork, firewallRules, refusalOfPolicy, type NetworkPolicy } from "../src/component/network";
import { cheapestSize } from "../src/component/sizes";

const INPUT: BootScriptInput = {
  workerId: "jive-worker-abc",
  image: "ghcr.io/open-empires/gate-compile:1.0.0",
  command: ["compile", "it's"],
  environment: { STEP: "compile" },
  filesystems: [],
  network: { kind: "none" },
  maybeDeadline: Option.some(Date.parse("2026-12-02T08:00:00Z")),
  reportUrl: "https://acme.convex.site/jive/worker-report",
  reportSecret: "a".repeat(64),
};
const PERSISTENT_INPUT: BootScriptInput = { ...INPUT, maybeDeadline: Option.none() };
const MOUNT = { host: "h", exportPath: "/e", containerPath: "/cache", readOnly: false };

describe("the container is never privileged", () => {
  test.each([
    { name: "--privileged", flags: ["--privileged"] },
    { name: "an added capability", flags: ["--cap-add", "SYS_ADMIN"] },
    { name: "a host device", flags: ["--device", "/dev/kvm"] },
    { name: "the host's process namespace", flags: ["--pid", "host"] },
    { name: "the host's network", flags: ["--network", "host"] },
    { name: "another container's network", flags: ["--network", "container:x"] },
    { name: "a bind mount of the host", flags: ["--mount", "type=bind,source=/,target=/host"] },
    { name: "an additional mount option", flags: ["--mount", "type=volume,source=jive-volume-0,target=/x,readonly,volume-nocopy,rw"] },
    { name: "disabling readonly", flags: ["--mount", "type=volume,source=jive-volume-0,target=/x,readonly=false"] },
    { name: "an unrecognized source", flags: ["--mount", "type=volume,source=other,target=/x,readonly,volume-nocopy"] },
    { name: "path traversal", flags: ["--mount", "type=volume,source=jive-volume-0,target=/x/../y,readonly,volume-nocopy"] },
    { name: "a -v bind mount", flags: ["-v", "/:/host"] },
    { name: "a seccomp opt-out", flags: ["--security-opt", "seccomp=unconfined"] },
    { name: "the docker socket", flags: ["--mount", "type=volume,source=jive-volume-0,target=/x", "-v", "/var/run/docker.sock:/s"] },
    { name: "an allowed flag with no value", flags: ["--name"] },
  ])("refuses $name", ({ flags }) => {
    expect(Option.isSome(refusalOfRunFlags(flags))).toBe(true);
  });

  test.each<NetworkPolicy>([{ kind: "none" }, { kind: "internet" }, { kind: "addresses", addresses: ["10.0.0.0/8"] }])(
    "writes only allowed flags for a network of $kind, with filesystems",
    (network) => {
      const run = dockerRun({ ...INPUT, network, filesystems: [{ ...MOUNT, host: "10.1.1.1", exportPath: "/t/s" }] });
      expect(refusalOfRunFlags(run.flags)).toEqual(Option.none());
    },
  );

  test("the task's own command comes after the image, where Docker reads nothing of it", () => {
    const script = bootScript({ ...INPUT, command: ["--privileged", "-v", "/:/host"] });
    expect(script).toContain("'ghcr.io/open-empires/gate-compile:1.0.0' '--privileged' '-v' '/:/host'");
  });

  test.each<{ name: string; input: BootScriptInput }>([
    { name: "an image that is a flag", input: { ...INPUT, image: "--privileged" } },
    { name: "an image with a second word", input: { ...INPUT, image: "alpine --privileged" } },
    { name: "an image with a quote", input: { ...INPUT, image: "alpine'" } },
    { name: "an environment name with a space", input: { ...INPUT, environment: { "A B": "x" } } },
    { name: "a value with a line break", input: { ...INPUT, environment: { A: "x\nB=y" } } },
    { name: "a filesystem at the root", input: { ...INPUT, filesystems: [{ ...MOUNT, containerPath: "/" }] } },
    { name: "a filesystem path climbing out", input: { ...INPUT, filesystems: [{ ...MOUNT, containerPath: "/a/../b" }] } },
    { name: "a read-only path injecting a mount option", input: { ...INPUT, filesystems: [{ ...MOUNT, containerPath: "/input,rw", readOnly: true }] } },
    { name: "a filesystem path Docker's mount syntax would split", input: { ...INPUT, filesystems: [{ ...MOUNT, containerPath: "/a,source=/" }] } },
  ])("refuses $name", ({ input }) => {
    const reason = Option.getOrThrow(refusalOfContainer(input));
    expect(() => bootScript(input)).toThrow(reason);
  });
});

describe("the boot script", () => {
  test.each([{ readOnly: true }, { readOnly: false }])("keeps a trailing slash for readOnly=$readOnly", ({ readOnly }) => {
    const script = bootScript({ ...INPUT, filesystems: [{ host: "10.1.0.2", exportPath: "/t/s", containerPath: "/mnt/cache/", readOnly }] });
    expect(script).toContain(`'type=volume,source=jive-volume-0,target=/mnt/cache/${readOnly ? ",readonly,volume-nocopy" : ""}'`);
  });

  test("each mount has its own access mode in the NFS driver and the container", () => {
    const script = bootScript({
      ...INPUT,
      filesystems: [
        { host: "10.1.0.2", exportPath: "/team/input", containerPath: "/input", readOnly: true },
        { host: "10.1.0.3", exportPath: "/team/cache", containerPath: "/cache", readOnly: false },
        { host: "10.1.0.4", exportPath: "/team/out", containerPath: "/out", readOnly: false },
      ],
    });
    expect(script).toContain("--opt 'o=addr=10.1.0.2,nfsvers=4.1,ro' --opt 'device=:/team/input' jive-volume-0 ");
    expect(script).toContain("--opt 'o=addr=10.1.0.3,nfsvers=4.1,rw' --opt 'device=:/team/cache' jive-volume-1 ");
    expect(script).toContain("--opt 'o=addr=10.1.0.4,nfsvers=4.1,rw' --opt 'device=:/team/out' jive-volume-2 ");
    expect(script).toContain("'--mount' 'type=volume,source=jive-volume-0,target=/input,readonly,volume-nocopy'");
    expect(script).toContain("'--mount' 'type=volume,source=jive-volume-1,target=/cache'");
    expect(script).toContain("'--mount' 'type=volume,source=jive-volume-2,target=/out'");
  });

  test("is a script bash reads, for each kind of network, both persistent and timed", async () => {
    for (const base of [INPUT, PERSISTENT_INPUT]) {
      for (const network of [
        { kind: "none" },
        { kind: "internet" },
        { kind: "addresses", addresses: ["10.0.0.0/8"], ports: [443] },
      ] satisfies Array<NetworkPolicy>) {
        const checked = Bun.spawnSync(["bash", "-n"], { stdin: new TextEncoder().encode(bootScript({ ...base, network })) });
        expect(checked.exitCode).toBe(0);
      }
    }
  });

  test("quotes every word the shell gets back as itself", () => {
    for (const word of ["it's", "a b", "$(rm -rf /)", "`x`", "\\", "'"]) {
      const echoed = Bun.spawnSync(["bash", "-c", `printf %s ${shellQuote(word)}`]);
      expect(echoed.stdout.toString()).toBe(word);
    }
  });

  test("reports with the worker's tag and its secret, and stops a timed task at its deadline", () => {
    const script = bootScript(INPUT);
    expect(script).toContain("WORKER='jive-worker-abc'");
    expect(script).toContain(`DEADLINE=${Math.floor(Option.getOrThrow(INPUT.maybeDeadline) / 1000)}`);
    expect(script).toContain("REPORT_URL='https://acme.convex.site/jive/worker-report'");
    expect(script).toMatch(/timeout --kill-after=10 "\$remaining" docker run/);
  });

  test("omits DEADLINE and timeout wrappers for persistent workers while keeping mounts and network isolation", () => {
    const script = bootScript({
      ...PERSISTENT_INPUT,
      filesystems: [
        { host: "10.1.0.2", exportPath: "/team/src", containerPath: "/src", readOnly: true },
        { host: "10.1.0.3", exportPath: "/team/cache", containerPath: "/cache", readOnly: false },
      ],
    });
    expect(script).toContain("WORKER='jive-worker-abc'");
    expect(script).not.toContain("DEADLINE=");
    expect(script).not.toContain("timeout ");
    expect(script).toContain("docker pull 'ghcr.io/open-empires/gate-compile:1.0.0'");
    expect(script).toContain("docker run '--rm' '--name' 'jive-task'");
    expect(script).toContain("--opt 'o=addr=10.1.0.2,nfsvers=4.1,ro' --opt 'device=:/team/src' jive-volume-0 ");
    expect(script).toContain("--opt 'o=addr=10.1.0.3,nfsvers=4.1,rw' --opt 'device=:/team/cache' jive-volume-1 ");
    expect(script).toContain("'--mount' 'type=volume,source=jive-volume-0,target=/src,readonly,volume-nocopy'");
    expect(script).toContain("'--mount' 'type=volume,source=jive-volume-1,target=/cache'");
    expect(script).toContain('report "$code" false');
  });

  test("refuses user data DigitalOcean wouldn't take", () => {
    expect(() => bootScript({ ...INPUT, environment: { BIG: "x".repeat(USER_DATA_LIMIT) } })).toThrow();
  });
});

describe("the network a step's kind allows", () => {
  test("nothing comes in, for every kind", () => {
    for (const policy of [{ kind: "none" }, { kind: "internet" }, { kind: "addresses", addresses: ["10.0.0.0/8"] }] satisfies Array<NetworkPolicy>) {
      expect(firewallRules({ policy, filesystemHosts: [] }).inbound).toEqual([]);
    }
  });

  test("none: the host may use HTTPS and DNS and reach its filesystems' NFS, and the container gets no network", () => {
    const { outbound } = firewallRules({ policy: { kind: "none" }, filesystemHosts: ["10.1.1.1"] });
    expect(outbound.map(({ protocol, maybePorts, addresses }) => `${protocol}:${Option.getOrThrow(maybePorts)}:${addresses.join(",")}`)).toEqual([
      "tcp:443:0.0.0.0/0,::/0",
      "udp:53:0.0.0.0/0,::/0",
      "tcp:53:0.0.0.0/0,::/0",
      "tcp:2049:10.1.1.1/32",
    ]);
    expect(dockerNetwork({ kind: "none" })).toEqual({ setup: ["iptables -I DOCKER-USER -d 169.254.0.0/16 -j DROP"], runArguments: ["--network", "none"] });
  });

  test("addresses: the container's own bridge drops everything but those blocks on those ports, and replies", () => {
    const { setup, runArguments } = dockerNetwork({ kind: "addresses", addresses: ["203.0.113.0/24"], ports: [443] });
    expect(runArguments).toEqual(["--network", "jivetask"]);
    expect(setup).toContain("iptables -I DOCKER-USER -i jivetask -j DROP");
    expect(setup).toContain("iptables -I DOCKER-USER -i jivetask -d 203.0.113.0/24 -p tcp --dport 443 -j ACCEPT");
    // -I puts each rule first, so the drop, written before the accepts, ends below them.
    expect(setup.indexOf("iptables -I DOCKER-USER -i jivetask -j DROP")).toBeLessThan(setup.findIndex((line) => line.includes("--dport 443")));
  });

  test.each<{ name: string; policy: NetworkPolicy }>([
    { name: "a domain", policy: { kind: "addresses", addresses: ["api.anthropic.com"] } },
    { name: "an option", policy: { kind: "addresses", addresses: ["-j ACCEPT"] } },
    { name: "no addresses", policy: { kind: "addresses", addresses: [] } },
    { name: "port 0", policy: { kind: "addresses", addresses: ["10.0.0.0/8"], ports: [0] } },
    { name: "the metadata address", policy: { kind: "addresses", addresses: ["10.0.0.0/8", "169.254.169.254"] } },
    { name: "a link-local block", policy: { kind: "addresses", addresses: ["169.254.169.0/24"] } },
    { name: "all of link-local", policy: { kind: "addresses", addresses: ["169.254.0.0/16"] } },
    { name: "an IPv6 link-local address", policy: { kind: "addresses", addresses: ["FE80::1"] } },
    { name: "an IPv6 link-local block", policy: { kind: "addresses", addresses: ["febf::/64"] } },
  ])("refuses $name", ({ policy }) => {
    expect(Option.isSome(refusalOfPolicy(policy))).toBe(true);
  });

  test("names the link-local address it refuses", () => {
    expect(refusalOfPolicy({ kind: "addresses", addresses: ["169.254.169.254/32"] })).toEqual(
      Option.some('"169.254.169.254/32" is link-local, which no container may reach'),
    );
  });

  test.each<{ name: string; addresses: Array<string> }>([
    { name: "a wider block that holds link-local", addresses: ["0.0.0.0/0", "::/0"] },
    { name: "a block beside link-local", addresses: ["169.255.0.0/16", "169.253.255.255"] },
    { name: "a /15 that starts at link-local", addresses: ["169.254.0.0/15"] },
    { name: "an IPv6 address beside link-local", addresses: ["fec0::1", "fe8::1"] },
  ])("accepts $name, since not all of it is link-local", ({ addresses }) => {
    expect(refusalOfPolicy({ kind: "addresses", addresses })).toEqual(Option.none());
  });
});

describe("the droplet's size", () => {
  const sizes = [
    { slug: "c-4", vcpus: 4, memoryMib: 8192, priceHourly: 0.125, regions: ["atl1"], available: true },
    { slug: "s-4vcpu-8gb", vcpus: 4, memoryMib: 8192, priceHourly: 0.07143, regions: ["atl1"], available: true },
    { slug: "s-2vcpu-4gb", vcpus: 2, memoryMib: 4096, priceHourly: 0.03571, regions: ["atl1"], available: true },
    { slug: "s-4vcpu-8gb-gone", vcpus: 4, memoryMib: 8192, priceHourly: 0.01, regions: ["atl1"], available: false },
  ];
  test("is the cheapest available one in the region with enough CPUs and memory", () => {
    expect(Option.map(cheapestSize({ sizes, region: "atl1", cpus: 4, memoryGib: 8 }), ({ slug }) => slug)).toEqual(Option.some("s-4vcpu-8gb"));
    expect(cheapestSize({ sizes, region: "nyc2", cpus: 1, memoryGib: 1 })).toEqual(Option.none());
  });
});
