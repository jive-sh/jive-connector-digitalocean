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

  test("prepares every read-write NFS share root after registering each mount and before docker run, while skipping read-only shares", () => {
    const filesystems = [
      { host: "10.1.0.2", exportPath: "/team/input", containerPath: "/input", readOnly: true },
      { host: "10.1.0.3", exportPath: "/team/cache", containerPath: "/cache", readOnly: false },
      { host: "10.1.0.4", exportPath: "/team/out", containerPath: "/out", readOnly: false },
    ];
    for (const base of [INPUT, PERSISTENT_INPUT]) {
      const script = bootScript({ ...base, filesystems });
      const checked = Bun.spawnSync(["bash", "-n"], { stdin: new TextEncoder().encode(script) });
      expect(checked.exitCode).toBe(0);
      expect(script).toContain("prepare_rw_filesystem() {");
      expect(script).toContain('mount -i -t nfs4 -o "$mount_opts" -- "$device" "$mount_dir"');
      expect(script).toContain('chmod 0777 -- "$mount_dir"');
      expect(script).not.toContain("chmod -R");
      expect(script).not.toContain("/run/jive/mounts/0");
      const createCache = script.indexOf("jive-volume-1 > /dev/null");
      const prepareCache = script.indexOf("prepare_rw_filesystem '/run/jive/mounts/1' 'addr=10.1.0.3,nfsvers=4.1,rw' '10.1.0.3:/team/cache'");
      const createOut = script.indexOf("jive-volume-2 > /dev/null");
      const prepareOut = script.indexOf("prepare_rw_filesystem '/run/jive/mounts/2' 'addr=10.1.0.4,nfsvers=4.1,rw' '10.1.0.4:/team/out'");
      const dockerRunStart = script.indexOf("docker run '--rm' '--name' 'jive-task'");
      expect(createCache).toBeGreaterThan(-1);
      expect(prepareCache).toBeGreaterThan(createCache);
      expect(createOut).toBeGreaterThan(prepareCache);
      expect(prepareOut).toBeGreaterThan(createOut);
      expect(dockerRunStart).toBeGreaterThan(prepareOut);
    }
  });

  test("omits mount permission preparation when there are zero mounts or only read-only mounts", () => {
    for (const filesystems of [[], [{ host: "10.1.0.2", exportPath: "/team/input", containerPath: "/input", readOnly: true }]]) {
      const script = bootScript({ ...INPUT, filesystems });
      const checked = Bun.spawnSync(["bash", "-n"], { stdin: new TextEncoder().encode(script) });
      expect(checked.exitCode).toBe(0);
      expect(script).not.toContain("prepare_rw_filesystem");
      expect(script).not.toContain("mount -i -t nfs4");
      expect(script).not.toContain("chmod 0777");
    }
  });

  test("preserves safe shell quoting of mount paths and IPv6 hosts during share preparation", () => {
    const trickyPath = "/team/cache's dir/$(rm -rf /)`id`";
    const script = bootScript({
      ...INPUT,
      filesystems: [
        { host: "10.1.0.3", exportPath: trickyPath, containerPath: "/cache", readOnly: false },
        { host: "fd00::1", exportPath: "/team/out", containerPath: "/out", readOnly: false },
      ],
    });
    const checked = Bun.spawnSync(["bash", "-n"], { stdin: new TextEncoder().encode(script) });
    expect(checked.exitCode).toBe(0);
    const prepareCalls = script.split("\n").filter((line) => line.startsWith("prepare_rw_filesystem "));
    expect(prepareCalls).toHaveLength(2);
    const evaluated = Bun.spawnSync(["bash", "-c", ['prepare_rw_filesystem() { printf \'%s|%s|%s\\n\' "$1" "$2" "$3"; }', ...prepareCalls].join("\n")]);
    expect(evaluated.exitCode).toBe(0);
    expect(evaluated.stdout.toString()).toBe(
      [
        `/run/jive/mounts/0|addr=10.1.0.3,nfsvers=4.1,rw|10.1.0.3:${trickyPath}`,
        "/run/jive/mounts/1|addr=fd00::1,nfsvers=4.1,rw|[fd00::1]:/team/out",
        "",
      ].join("\n"),
    );
  });

  test.if(process.platform === "linux")(
    "prepare_rw_filesystem makes non-writable roots 0777 non-recursively, skips chmod when already 0777, and fails loudly on mount or chmod errors",
    () => {
      const lines = bootScript({ ...INPUT, filesystems: [MOUNT] }).split("\n");
      const start = lines.indexOf("prepare_rw_filesystem() {");
      const end = lines.indexOf("}", start);
      expect(start).toBeGreaterThan(-1);
      expect(end).toBeGreaterThan(start);
      const prepareFn = lines.slice(start, end + 1).join("\n");
      const runHarness = (body: ReadonlyArray<string>) => {
        const script = ["set -eu", "tmp=$(mktemp -d)", "trap 'rm -rf \"$tmp\"' EXIT", 'LOG="$tmp/task.log"', ': > "$LOG"', ...body].join("\n");
        return Bun.spawnSync(["bash", "-c", script]);
      };

      const prepared = runHarness([
        'fail() { echo "FAIL:$1"; exit 1; }',
        "mounted=0",
        "unmounted=0",
        "modes=''",
        "mount() {",
        '  [ "$1" = "-i" ] && [ "$2" = "-t" ] && [ "$3" = "nfs4" ] && [ "$4" = "-o" ] && [ "$6" = "--" ] || return 1',
        "  mounted=$((mounted + 1))",
        '  chmod 0755 "$8"',
        '  mkdir "$8/sub"',
        '  chmod 0700 "$8/sub"',
        '  : > "$8/secret"',
        '  chmod 0600 "$8/secret"',
        "}",
        "umount() {",
        '  [ "$1" = "-i" ] && [ "$2" = "--" ] || return 1',
        "  unmounted=$((unmounted + 1))",
        '  modes="$(stat -c %a "$3") $(stat -c %a "$3/sub") $(stat -c %a "$3/secret")"',
        '  rm -rf "$3/sub" "$3/secret"',
        "}",
        prepareFn,
        "prepare_rw_filesystem \"$tmp/mnt\" 'addr=10.1.0.3,nfsvers=4.1,rw' '10.1.0.3:/team/cache'",
        'printf \'%s mounted=%s unmounted=%s exists=%s\\n\' "$modes" "$mounted" "$unmounted" "$([ -e "$tmp/mnt" ] && echo yes || echo no)"',
      ]);
      expect(prepared.exitCode).toBe(0);
      expect(prepared.stdout.toString()).toBe("777 700 600 mounted=1 unmounted=1 exists=no\n");

      const alreadyWritable = runHarness([
        'fail() { echo "FAIL:$1"; exit 1; }',
        "chmod_called=0",
        "unmounted=0",
        'mount() { command chmod 0777 "$8"; }',
        "chmod() { chmod_called=$((chmod_called + 1)); return 1; }",
        "umount() { unmounted=$((unmounted + 1)); }",
        prepareFn,
        "prepare_rw_filesystem \"$tmp/mnt\" 'addr=10.1.0.3,nfsvers=4.1,rw' '10.1.0.3:/team/cache'",
        'printf \'chmod=%s unmounted=%s\\n\' "$chmod_called" "$unmounted"',
      ]);
      expect(alreadyWritable.exitCode).toBe(0);
      expect(alreadyWritable.stdout.toString()).toBe("chmod=0 unmounted=1\n");

      const mountFailed = runHarness([
        "chmod_called=0",
        "unmounted=0",
        'fail() { printf \'FAIL:%s chmod=%s umount=%s exists=%s\\n\' "$1" "$chmod_called" "$unmounted" "$([ -e "$tmp/mnt" ] && echo yes || echo no)"; exit 1; }',
        "mount() { echo 'mount failed' >&2; return 32; }",
        "chmod() { chmod_called=$((chmod_called + 1)); }",
        "umount() { unmounted=$((unmounted + 1)); }",
        prepareFn,
        "prepare_rw_filesystem \"$tmp/mnt\" 'addr=10.1.0.3,nfsvers=4.1,rw' '10.1.0.3:/team/cache'",
      ]);
      expect(mountFailed.exitCode).toBe(1);
      expect(mountFailed.stdout.toString()).toBe("FAIL:a filesystem could not be mounted chmod=0 umount=0 exists=no\n");

      const chmodFailed = runHarness([
        "unmounted=0",
        'fail() { printf \'FAIL:%s umount=%s exists=%s\\n\' "$1" "$unmounted" "$([ -e "$tmp/mnt" ] && echo yes || echo no)"; exit 1; }',
        'mount() { command chmod 0755 "$8"; }',
        "chmod() { echo 'Operation not permitted' >&2; return 1; }",
        "umount() { unmounted=$((unmounted + 1)); }",
        prepareFn,
        "prepare_rw_filesystem \"$tmp/mnt\" 'addr=10.1.0.3,nfsvers=4.1,rw' '10.1.0.3:/team/cache'",
      ]);
      expect(chmodFailed.exitCode).toBe(1);
      expect(chmodFailed.stdout.toString()).toBe("FAIL:a filesystem could not be prepared umount=1 exists=no\n");
    },
  );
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
    expect(dockerNetwork({ kind: "none" })).toEqual({ setup: [], runArguments: ["--network", "none"] });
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
  ])("refuses $name", ({ policy }) => {
    expect(Option.isSome(refusalOfPolicy(policy))).toBe(true);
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
