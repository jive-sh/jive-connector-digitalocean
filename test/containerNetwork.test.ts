import { $ } from "bun";
import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Array as Arr, Option, Schema } from "effect";
import { bootScript, type BootScriptInput } from "../src/component/bootScript";
import { dockerNetwork, type NetworkPolicy } from "../src/component/network";

const DROP = "iptables -I DOCKER-USER -d 169.254.0.0/16 -j DROP";
const IN_CI = Option.contains(Option.fromUndefinedOr(process.env["GITHUB_ACTIONS"]), "true");

const INPUT: BootScriptInput = {
  workerId: "jive-worker-abc",
  image: "ghcr.io/open-empires/gate-compile:1.0.0",
  command: ["compile"],
  environment: { STEP: "compile" },
  filesystems: [],
  network: { kind: "none" },
  maybeDeadline: Option.none(),
  reportUrl: "https://acme.convex.site/jive/worker-report",
  reportSecret: "a".repeat(64),
};

const KINDS: Array<{ name: string; policy: NetworkPolicy }> = [
  { name: "none", policy: { kind: "none" } },
  { name: "internet", policy: { kind: "internet" } },
  { name: "addresses on every port", policy: { kind: "addresses", addresses: ["203.0.113.0/24"] } },
  { name: "addresses on some ports", policy: { kind: "addresses", addresses: ["203.0.113.0/24", "198.51.100.7"], ports: [443, 80] } },
];

/** What the boot script posts to the report address. */
const decodeReport = Schema.decodeUnknownSync(
  Schema.fromJsonString(Schema.Struct({ exitCode: Schema.OptionFromNullOr(Schema.Number), timedOut: Schema.Boolean, outputBase64: Schema.String })),
);

const INSERT = "iptables -I DOCKER-USER ";

/** DOCKER-USER as the setup lines leave it, top first: each `iptables -I DOCKER-USER <rule>` puts its rule at the top. */
function chainAfter(setup: ReadonlyArray<string>): ReadonlyArray<string> {
  const inserted = setup.filter((line) => line.startsWith(INSERT));
  return inserted.map((line) => line.slice(INSERT.length)).reverse();
}

describe("every container is kept from link-local addresses", () => {
  test.each(KINDS)("$name: the drop is the setup's last line, so it is DOCKER-USER's first rule", ({ policy }) => {
    const { setup } = dockerNetwork(policy);
    expect(Arr.last(setup)).toEqual(Option.some(DROP));
    expect(setup.filter((line) => line === DROP)).toHaveLength(1);
    expect(Arr.head(chainAfter(setup))).toEqual(Option.some("-d 169.254.0.0/16 -j DROP"));
  });

  test("none and internet: the drop is their only setup", () => {
    expect(dockerNetwork({ kind: "none" }).setup).toEqual([DROP]);
    expect(dockerNetwork({ kind: "internet" }).setup).toEqual([DROP]);
  });

  test("addresses: the bridge, its drop, the accepts, the replies, then the link-local drop", () => {
    expect(dockerNetwork({ kind: "addresses", addresses: ["203.0.113.0/24"], ports: [443] }).setup).toEqual([
      "docker network create -o com.docker.network.bridge.name=jivetask jivetask > /dev/null",
      "iptables -I DOCKER-USER -i jivetask -j DROP",
      "iptables -I DOCKER-USER -i jivetask -d 203.0.113.0/24 -p tcp --dport 443 -j ACCEPT",
      "iptables -I DOCKER-USER -i jivetask -d 203.0.113.0/24 -p udp --dport 443 -j ACCEPT",
      "iptables -I DOCKER-USER -o jivetask -m conntrack --ctstate ESTABLISHED,RELATED -j ACCEPT",
      "iptables -I DOCKER-USER -i jivetask -m conntrack --ctstate ESTABLISHED,RELATED -j ACCEPT",
      DROP,
    ]);
  });

  test("addresses: the drop stays above an accept of a link-local address, should one get past the input check", () => {
    const chain = chainAfter(dockerNetwork({ kind: "addresses", addresses: ["169.254.169.254/32"] }).setup);
    expect(chain.indexOf("-d 169.254.0.0/16 -j DROP")).toBe(0);
    expect(chain.indexOf("-i jivetask -d 169.254.169.254/32 -j ACCEPT")).toBeGreaterThan(0);
  });

  test.each(KINDS.flatMap(({ name, policy }) => [true, false].map((timed) => ({ name, policy, timed }))))(
    "$name, timed=$timed: the boot script sets the drop, failing the machine if it can't, before docker run",
    ({ policy, timed }) => {
      const script = bootScript({ ...INPUT, network: policy, maybeDeadline: timed ? Option.some(Date.now() + 3_600_000) : Option.none() });
      const lines = script.split("\n");
      const drop = lines.indexOf(`${DROP} || fail 'the network could not be set up'`);
      expect(drop).toBeGreaterThan(0);
      expect(drop).toBeLessThan(lines.findIndex((line) => line.includes("docker run ")));
    },
  );
});

// The boot script as written, run by bash as root in a throwaway container, with docker, iptables and curl replaced
// by stand-ins that record what they are asked.
test.if(IN_CI).each(KINDS.flatMap(({ name, policy }) => [true, false].map((dropFails) => ({ name, policy, dropFails }))))(
  "$name, dropFails=$dropFails: the machine runs the container only once the drop is set, and otherwise reports a failure",
  async ({ policy, dropFails }) => {
    const folder = mkdtempSync(join(tmpdir(), "jive-boot-"));
    try {
      writeFileSync(join(folder, "boot.sh"), bootScript({ ...INPUT, network: policy }));
      writeFileSync(join(folder, "docker"), '#!/bin/sh\necho "docker $*" >> /work/calls\n', { mode: 0o755 });
      writeFileSync(
        join(folder, "iptables"),
        `#!/bin/sh\necho "iptables $*" >> /work/calls\n${dropFails ? 'case "$*" in *169.254.0.0/16*) exit 1;; esac\n' : ""}`,
        { mode: 0o755 },
      );
      writeFileSync(join(folder, "curl"), '#!/bin/sh\nfor a in "$@"; do case "$a" in @*) cp "${a#@}" /work/report.json;; esac; done\n', { mode: 0o755 });
      const asRootInContainer = ["docker", "run", "--rm", "-v", `${folder}:/work`, "-e", "PATH=/work:/usr/sbin:/usr/bin:/sbin:/bin", "ubuntu:24.04"];
      const run = await $`${asRootInContainer} bash /work/boot.sh`.nothrow().quiet();
      const calls = readFileSync(join(folder, "calls"), "utf8");
      const report = decodeReport(readFileSync(join(folder, "report.json"), "utf8"));
      expect(calls).toContain(`${DROP}\n`);
      expect(report.timedOut).toBe(false);
      if (dropFails) {
        expect(run.exitCode).toBe(1);
        expect(calls).not.toContain("docker run ");
        expect(report.exitCode).toEqual(Option.none());
        expect(atob(report.outputBase64)).toContain("jive: the network could not be set up");
      } else {
        expect(run.exitCode).toBe(0);
        expect(calls).toContain("docker run ");
        expect(report.exitCode).toEqual(Option.some(0));
      }
    } finally {
      await $`docker run --rm -v ${folder}:/work ubuntu:24.04 sh -c ${"rm -rf /work/*"}`.nothrow().quiet();
      rmSync(folder, { recursive: true, force: true });
    }
  },
  120_000,
);

const STAND_IN = "169.254.42.42";
const STAND_IN_URL = `http://${STAND_IN}:8080/`;
const STAND_IN_ANSWER = "stand-in metadata";
const NAMESPACE = "jive-link-local";

const asRoot = (script: string) => $`sudo bash -ec ${script}`.quiet();
/** The rule a setup line inserted, taken out again. */
const undo = (line: string) => line.replace("iptables -I ", "iptables -D ");

const containerReaches = async (runArguments: ReadonlyArray<string>) => {
  const answer = await $`docker run --rm ${[...runArguments]} busybox:1.37.0 wget -q -O - -T 3 ${STAND_IN_URL}`.nothrow().quiet();
  return answer.exitCode === 0 && answer.stdout.toString() === STAND_IN_ANSWER;
};
const hostReaches = async () => {
  const answer = await $`curl -s -m 3 ${STAND_IN_URL}`.nothrow().quiet();
  return answer.exitCode === 0 && answer.stdout.toString() === STAND_IN_ANSWER;
};

// A stand-in server at a link-local address in a network namespace the host routes to, as a droplet routes to its
// metadata service: a container's requests reach it only when the host forwards them, and the host's own directly.
test.if(IN_CI)(
  "on a real Docker host, a container reaches a link-local server without the drop and can't with it, while the host still can",
  async () => {
    await asRoot(
      [
        `ip netns add ${NAMESPACE}`,
        `ip link add jive-ll0 type veth peer name jive-ll1 netns ${NAMESPACE}`,
        "ip addr add 192.0.2.1/32 dev jive-ll0",
        "ip link set jive-ll0 up",
        `ip route add ${STAND_IN}/32 dev jive-ll0`,
        `ip netns exec ${NAMESPACE} ip link set lo up`,
        `ip netns exec ${NAMESPACE} ip addr add ${STAND_IN}/32 dev jive-ll1`,
        `ip netns exec ${NAMESPACE} ip link set jive-ll1 up`,
        `ip netns exec ${NAMESPACE} ip route add default dev jive-ll1`,
      ].join("\n"),
    );
    const server = Bun.spawn(
      [
        "sudo",
        "ip",
        "netns",
        "exec",
        NAMESPACE,
        "timeout",
        "300",
        process.execPath,
        "-e",
        `Bun.serve({ hostname: "${STAND_IN}", port: 8080, fetch: () => new Response("${STAND_IN_ANSWER}") })`,
      ],
      { stdout: "ignore", stderr: "inherit" },
    );
    try {
      for (let attempt = 0; attempt < 40 && !(await hostReaches()); attempt += 1) await Bun.sleep(250);
      expect(await hostReaches()).toBe(true);

      const internet = dockerNetwork({ kind: "internet" });
      expect(await containerReaches(internet.runArguments)).toBe(true);
      try {
        for (const line of internet.setup) await asRoot(line);
        expect(await containerReaches(internet.runArguments)).toBe(false);
        expect(await hostReaches()).toBe(true);
      } finally {
        for (const line of internet.setup) await asRoot(undo(line)).nothrow();
      }

      // Built without the input check, which refuses this list: the accept alone lets the container through, and the
      // drop above it still keeps it out.
      const addresses = dockerNetwork({ kind: "addresses", addresses: [`${STAND_IN}/32`], ports: [8080] });
      try {
        for (const line of addresses.setup.filter((rule) => rule !== DROP)) await asRoot(line);
        expect(await containerReaches(addresses.runArguments)).toBe(true);
        await asRoot(DROP);
        expect(await containerReaches(addresses.runArguments)).toBe(false);
        expect(await hostReaches()).toBe(true);
      } finally {
        for (const line of addresses.setup.filter((rule) => rule.startsWith("iptables "))) await asRoot(undo(line)).nothrow();
        await $`docker network rm jivetask`.nothrow().quiet();
      }
    } finally {
      server.kill();
      await asRoot(`ip netns pids ${NAMESPACE} | xargs -r kill; ip netns del ${NAMESPACE}`).nothrow();
    }
  },
  180_000,
);
