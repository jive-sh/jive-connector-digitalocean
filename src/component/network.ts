import type { Infer } from "convex/values";
import { Array as Arr, Option, pipe } from "effect";
import type { network } from "jive-resource-provider-compute";
import type { FirewallRule } from "./digitalOceanApi/interface";

export type NetworkPolicy = Infer<typeof network>;

const EVERYWHERE = ["0.0.0.0/0", "::/0"];

/** An IPv4 or IPv6 CIDR block, or a single address; nothing a firewall or iptables would read as more. */
const CIDR =
  /^(?:(?:25[0-5]|2[0-4]\d|1?\d?\d)(?:\.(?:25[0-5]|2[0-4]\d|1?\d?\d)){3}(?:\/(?:3[0-2]|[12]?\d))?|[0-9a-fA-F:]{2,39}(?:\/(?:12[0-8]|1[01]\d|\d?\d))?)$/;

/** The ports a policy names; none of them means every port. */
const portsOf = (policy: Extract<NetworkPolicy, { readonly kind: "addresses" }>): ReadonlyArray<number> =>
  Option.getOrElse(Option.fromUndefinedOr(policy.ports), () => []);

/** Why the policy can't be applied, or none when it can. */
export function refusalOfPolicy(policy: NetworkPolicy): Option.Option<string> {
  if (policy.kind !== "addresses") return Option.none();
  if (policy.addresses.length === 0) return Option.some("a network of addresses names none; use kind none for no network");
  return pipe(
    Arr.findFirst(policy.addresses, (address) => !CIDR.test(address)),
    Option.map((address) => `"${address}" is no IP address or CIDR block`),
    Option.orElse(() =>
      pipe(
        Arr.findFirst(portsOf(policy), (port) => !Number.isInteger(port) || port < 1 || port > 65535),
        Option.map((port) => `${port} is no port`),
      ),
    ),
  );
}

const allowing = (input: { readonly protocol: "tcp" | "udp"; readonly ports: string; readonly addresses: ReadonlyArray<string> }): FirewallRule => ({
  protocol: input.protocol,
  maybePorts: Option.some(input.ports),
  addresses: input.addresses,
});

/**
 * The droplet's Cloud Firewall. Nothing comes in. Out go the host's own needs (HTTPS to pull the image and report the
 * result, and DNS), NFS to each mounted filesystem's host, and what the step's kind allows the container: Docker narrows
 * the container further on the droplet itself (`dockerNetwork`), so a kind of `none` still lets the host pull.
 */
export function firewallRules(input: { readonly policy: NetworkPolicy; readonly filesystemHosts: ReadonlyArray<string> }): {
  readonly inbound: ReadonlyArray<FirewallRule>;
  readonly outbound: ReadonlyArray<FirewallRule>;
} {
  const { policy, filesystemHosts } = input;
  const host: Array<FirewallRule> = [
    allowing({ protocol: "tcp", ports: "443", addresses: EVERYWHERE }),
    allowing({ protocol: "udp", ports: "53", addresses: EVERYWHERE }),
    allowing({ protocol: "tcp", ports: "53", addresses: EVERYWHERE }),
  ];
  const filesystems: Array<FirewallRule> =
    filesystemHosts.length === 0 ? [] : [allowing({ protocol: "tcp", ports: "2049", addresses: filesystemHosts.map((address) => `${address}/32`) })];
  const container: Array<FirewallRule> =
    policy.kind === "internet"
      ? [
          allowing({ protocol: "tcp", ports: "0", addresses: EVERYWHERE }),
          allowing({ protocol: "udp", ports: "0", addresses: EVERYWHERE }),
          { protocol: "icmp", maybePorts: Option.none(), addresses: EVERYWHERE },
        ]
      : policy.kind === "addresses"
        ? (portsOf(policy).length === 0 ? [0] : portsOf(policy)).flatMap((port) => [
            allowing({ protocol: "tcp", ports: String(port), addresses: policy.addresses }),
            allowing({ protocol: "udp", ports: String(port), addresses: policy.addresses }),
          ])
        : [];
  return { inbound: [], outbound: [...host, ...filesystems, ...container] };
}

/** The bridge a worker's container is on when its kind is `addresses`, so the host's rules can name it. */
export const TASK_BRIDGE = "jivetask";

/**
 * How the container is put on the network, as the boot script's shell lines. `none`: Docker's `--network none`, no
 * interface but loopback. `addresses`: a bridge of its own whose forwarded traffic the host's DOCKER-USER chain drops
 * except to those blocks (and replies). `internet`: Docker's default bridge.
 */
export function dockerNetwork(policy: NetworkPolicy): { readonly setup: ReadonlyArray<string>; readonly runArguments: ReadonlyArray<string> } {
  if (policy.kind === "none") return { setup: [], runArguments: ["--network", "none"] };
  if (policy.kind === "internet") return { setup: [], runArguments: [] };
  const accepts = policy.addresses.flatMap((address) =>
    portsOf(policy).length === 0
      ? [`iptables -I DOCKER-USER -i ${TASK_BRIDGE} -d ${address} -j ACCEPT`]
      : portsOf(policy).flatMap((port) => [
          `iptables -I DOCKER-USER -i ${TASK_BRIDGE} -d ${address} -p tcp --dport ${port} -j ACCEPT`,
          `iptables -I DOCKER-USER -i ${TASK_BRIDGE} -d ${address} -p udp --dport ${port} -j ACCEPT`,
        ]),
  );
  return {
    setup: [
      `docker network create -o com.docker.network.bridge.name=${TASK_BRIDGE} ${TASK_BRIDGE} > /dev/null`,
      // Inserted in reverse: each -I goes to the top, so the drop ends last and the accepts above it.
      `iptables -I DOCKER-USER -i ${TASK_BRIDGE} -j DROP`,
      ...accepts,
      `iptables -I DOCKER-USER -o ${TASK_BRIDGE} -m conntrack --ctstate ESTABLISHED,RELATED -j ACCEPT`,
      `iptables -I DOCKER-USER -i ${TASK_BRIDGE} -m conntrack --ctstate ESTABLISHED,RELATED -j ACCEPT`,
    ],
    runArguments: ["--network", TASK_BRIDGE],
  };
}
