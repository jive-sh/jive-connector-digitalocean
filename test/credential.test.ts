import { describe, expect, test } from "bun:test";
import { credentialFor } from "../src/component/credential";
import { digitalOceanOAuth } from "../src/oauth";

/** `credentialFor` for every combination of the resource types this connector offers, against literal answers. */

const WORKER = { provider: "compute", resourceType: "worker" };
const FILESYSTEM = { provider: "compute", resourceType: "filesystem" };

const WORKER_SCOPES = [
  "account:read",
  "droplet:create", "droplet:read", "droplet:delete",
  "firewall:create", "firewall:read", "firewall:delete",
  "tag:create", "tag:read", "tag:delete",
  "regions:read", "sizes:read", "image:read", "snapshot:read", "actions:read", "vpc:read",
];
const FILESYSTEM_SCOPES = [
  "account:read",
  "droplet:read",
  "nfs:create", "nfs:read", "nfs:update", "nfs:delete",
  "regions:read", "sizes:read", "image:read", "snapshot:read", "actions:read", "vpc:read",
];
const BOTH_SCOPES = [
  "account:read",
  "droplet:create", "droplet:read", "droplet:delete",
  "firewall:create", "firewall:read", "firewall:delete",
  "tag:create", "tag:read", "tag:delete",
  "nfs:create", "nfs:read", "nfs:update", "nfs:delete",
  "regions:read", "sizes:read", "image:read", "snapshot:read", "actions:read", "vpc:read",
];
const SEEN = "It can also see your account, regions, droplet sizes, images, snapshots, recent actions and VPC networks; it can't see or change anything else, such as billing, DNS, Spaces or databases.";

describe("credentialFor", () => {
  test.each([
    {
      name: "worker",
      requested: [WORKER],
      scopes: WORKER_SCOPES,
      warning: `This credential can create, read and delete droplets, Cloud Firewalls and tags in your DigitalOcean team. ${SEEN}`,
    },
    {
      name: "filesystem",
      requested: [FILESYSTEM],
      scopes: FILESYSTEM_SCOPES,
      warning: "This credential can create, read, change and delete network file shares, their snapshots and access points in your DigitalOcean team. It can also see your account, droplets, regions, droplet sizes, images, snapshots, recent actions and VPC networks; it can't see or change anything else, such as billing, DNS, Spaces or databases.",
    },
    {
      name: "worker and filesystem",
      requested: [WORKER, FILESYSTEM],
      scopes: BOTH_SCOPES,
      warning: `This credential can create, read and delete droplets, Cloud Firewalls and tags, and create, read, change and delete network file shares, their snapshots and access points in your DigitalOcean team. ${SEEN}`,
    },
    {
      name: "filesystem and worker, in the other order",
      requested: [FILESYSTEM, WORKER],
      scopes: BOTH_SCOPES,
      warning: `This credential can create, read and delete droplets, Cloud Firewalls and tags, and create, read, change and delete network file shares, their snapshots and access points in your DigitalOcean team. ${SEEN}`,
    },
    {
      name: "worker twice",
      requested: [WORKER, WORKER],
      scopes: WORKER_SCOPES,
      warning: `This credential can create, read and delete droplets, Cloud Firewalls and tags in your DigitalOcean team. ${SEEN}`,
    },
  ])("asks for $name", ({ requested, scopes, warning }) => {
    expect(credentialFor({ requested })).toEqual({ request: { scopes }, warning });
  });

  test("asks for the scopes each type needs and no more: the union is exactly both, and neither type alone holds all of it", () => {
    const worker = new Set(credentialFor({ requested: [WORKER] }).request.scopes);
    const filesystem = new Set(credentialFor({ requested: [FILESYSTEM] }).request.scopes);
    expect(new Set(credentialFor({ requested: [WORKER, FILESYSTEM] }).request.scopes)).toEqual(new Set([...worker, ...filesystem]));
    expect(worker.has("nfs:read")).toBe(false);
    expect(filesystem.has("droplet:create")).toBe(false);
  });

  test.each([
    { name: "nothing requested", requested: [], message: "credentialFor needs at least one requested resource type" },
    { name: "a type it doesn't offer", requested: [{ provider: "compute", resourceType: "cluster" }], message: "the DigitalOcean connector doesn't offer compute cluster" },
    { name: "another provider's type", requested: [{ provider: "object-store", resourceType: "worker" }], message: "the DigitalOcean connector doesn't offer object-store worker" },
    { name: "an inherited property's name", requested: [{ provider: "compute", resourceType: "toString" }], message: "the DigitalOcean connector doesn't offer compute toString" },
  ])("throws for $name, which the abstract never passes", ({ requested, message }) => {
    expect(() => credentialFor({ requested })).toThrow(message);
  });
});

describe("digitalOceanOAuth", () => {
  test("today's sign-in asks for what credentialFor asks for every offered type, the one list of scopes", () => {
    expect(digitalOceanOAuth.scopes).toEqual(BOTH_SCOPES);
  });
});
