# jive-connector-digitalocean

The Jive connector for DigitalOcean. A person signs in once per DigitalOcean team, and Jive's workflows can then run
tasks on DigitalOcean machines and keep files between them, without anyone creating, copying or pasting a token.

It is a Convex component, `computeDigitalocean`, that implements the compute provider (`ComputeComponentApi` from
[jive-abstract-resource-provider-compute](https://github.com/jive-sh/jive-abstract-resource-provider-compute)), which has two resource
types:

- **worker**: one task, run once from its container image on a droplet of its own. The droplet sits behind a Cloud
  Firewall, and Docker narrows the container further to the network its step's kind allows. A worker reports its
  result once, and its droplet is always removed: when it reports, when it fails to start, and at its deadline.
- **volume**: a DigitalOcean network file share that the workers running at the same time mount.

## Install it in a Convex app

```ts
// convex/convex.config.ts
import computeDigitalocean from "jive-connector-digitalocean/convex.config.js";

app.use(computeDigitalocean, { env: { CONNECTION_KEY: app.env.CONNECTION_KEY, WORKER_REPORT_URL: app.env.WORKER_REPORT_URL } });
```

The component mounts as `computeDigitalocean` unless the app names it (`app.use(component, { name })`). Its tables
belong to that mount name, so an app keeps the name it already uses. The tables are `accountAdmission`, `connections`,
`connectionUses` and `grants`, which every connector keeps (`connectionTables` from jive-abstract-connector), and
`workers`, the record of every worker it started (`src/component/schema.ts`).

| Setting | Is |
| --- | --- |
| `CONNECTION_KEY` | Seals each connection's DigitalOcean tokens. Unset, nothing connects |
| `WORKER_REPORT_URL` | The HTTPS address of the app's route to `reports:report`, which every worker's droplet posts its result to. Unset, no worker starts |
| `DIGITALOCEAN_API_URL`, `DIGITALOCEAN_OAUTH_URL` | Unset, DigitalOcean's. Tests name fakes on 127.0.0.1; any other address must be HTTPS |

The app must route `WORKER_REPORT_URL` to the component. `example/convex/http.ts` does it in one route, and answers
the droplet only whether its report was taken.

## Signing in

A connection holds one DigitalOcean team's OAuth tokens, and a person connects it from the Jive app: Compute, then
DigitalOcean. Their whole part is picking the region and clicking Authorize on DigitalOcean's own page. No token is
created, copied or pasted by hand.

The package root exports three things the Jive server reads:

- `digitalOceanIdentity` (`src/identity.ts`): the system, its name, and how it connects: one input, `region` (the
  region workers with no volume run in, a choice of the regions with network file shares), then an `oauth-pkce` step.
- `digitalOceanOAuth` (`src/oauth.ts`): DigitalOcean's authorization endpoint, Jive's client id and the scopes. The
  client is public: DigitalOcean registered it by [dynamic client registration](https://docs.digitalocean.com/reference/api/oauth/)
  with no secret, and its one redirect is the server's `/connectors/oauth/callback`.
- `credentialFor({ requested })` (`src/component/credential.ts`): the scopes and the warning for the resource types a
  person checks (below).

The server builds the consent link with its own state, its callback and the S256 challenge of a verifier it keeps. When
the code comes back, it passes the same `requested` selection to `connection:connect` alongside a blob with `{ code, verifier, redirectUri, inputs }`. The component
exchanges the code (`DigitalOceanSignIn`, `src/component/signIn/interface.ts`), so a token first exists inside it, and
checks the scopes DigitalOcean reports in the token response against the request before sealing the tokens behind the gate. A public client's access token lasts an hour; the gate refreshes it, and DigitalOcean
takes each refresh token once. Disconnecting revokes the access token.

### What a sign-in asks DigitalOcean for

On the connector's page in the Jive app, every resource type starts unchecked. Checking a type asks
for everything its permissions need (worker: `run` and `administer`; volume: `mount` and `administer`), and
`credentialFor({ requested })` turns the checked types into the narrowest set of DigitalOcean OAuth scopes and a
warning the person reads before signing in:

| Checked | Scopes | Warning |
| --- | --- | --- |
| worker | `account:read`, `droplet:create`, `droplet:read`, `droplet:delete`, `firewall:create`, `firewall:read`, `firewall:delete`, `tag:create`, `tag:read`, `tag:delete`, `regions:read`, `sizes:read`, `image:read`, `snapshot:read`, `actions:read`, `vpc:read` | This credential can create, read and delete droplets, Cloud Firewalls and tags in your DigitalOcean team. It can also see your account, regions, droplet sizes, images, snapshots, recent actions and VPC networks; it can't see or change anything else, such as billing, DNS, Spaces or databases. |
| volume | `account:read`, `droplet:read`, `nfs:create`, `nfs:read`, `nfs:update`, `nfs:delete`, `regions:read`, `sizes:read`, `image:read`, `snapshot:read`, `actions:read`, `vpc:read` | This credential can create, read, change and delete network file shares, their snapshots and access points in your DigitalOcean team. It can also see your account, droplets, regions, droplet sizes, images, snapshots, recent actions and VPC networks; it can't see or change anything else, such as billing, DNS, Spaces or databases. |
| worker and volume | every scope of both rows | This credential can create, read and delete droplets, Cloud Firewalls and tags, and create, read, change and delete network file shares, their snapshots and access points in your DigitalOcean team. It can also see your account, regions, droplet sizes, images, snapshots, recent actions and VPC networks; it can't see or change anything else, such as billing, DNS, Spaces or databases. |

Each type's scopes are the scope of every DigitalOcean endpoint its functions call, as DigitalOcean's
[OpenAPI spec](https://github.com/digitalocean/openapi) declares it, plus each of those scopes' "Required Scopes" from
its page under [DigitalOcean's scope reference](https://docs.digitalocean.com/reference/api/scopes/). The endpoints
behind each scope are listed beside `SCOPES_OF_TYPE` in `src/component/credential.ts`. The warning is built from the
scopes, so it never says less than they allow; `test/credential.test.ts` pins every row above.

A worker that mounts a volume lists the team's shares (`nfs:read`). Mounting is the volume type's `mount` permission,
so that scope comes with checking volume, not worker.

The installing app reads each connection’s enabled `resources` from `connection:forOrganization({ organization })`. It reads `connection:request({ requested, replacing })` to get the scopes and warning. It uses those scopes in the consent link. When replacing a connection, the warning names the enabled types that will lose access. The package still exports `digitalOceanOAuth.scopes`, the union for callers that explicitly request both types.

### Connections and teams

An organization may connect several DigitalOcean teams. `connection:forOrganization` lists one entry per team (its
account is the team's id and name), and `connection:ofOrganization` refuses when there is more than one, so callers name
the connection. Each worker records the team whose connection started it. It is read, listed and removed only through that
connection, and the sweep of one team's connection never touches another team's workers. The removal at a worker's
deadline and the check of a volume's `mount` grant find the connection by that team's id. A worker id is unique per
organization: starting one already started through another team's connection is refused.

A connection makes no credential for a job (`issue` is `unavailable`). A task's droplet holds only its one-time report
secret.

## A worker's life

1. `workers:create` checks the spec first. It needs the image reference, environment names and values an env file can
   carry, a timeout of 1 second to 24 hours, a network policy of addresses (never domains), and for each volume a
   `mount` grant and a ready share. Any refusal comes before anything is made.
2. It writes the worker's record: its tag (`jive-worker-<random>`), its creator, its deadline and the sha256 of a
   one-time report secret. Only the hash is kept. The record also schedules the worker's removal for 60 seconds past
   its deadline.
3. It creates a Cloud Firewall bound to the worker's tag, so the droplet is covered from its first boot. Nothing comes
   in. Out go HTTPS and DNS for the host (to pull the image and report), NFS (TCP 2049) to each mounted share's
   host, and what the step's kind allows.
4. It creates the droplet, in the cheapest size with the CPUs and memory asked for. The droplet goes in the volumes'
   region and VPC, or the connection's region, and carries `jive-worker`, the organization's tag and its own tag.
5. The droplet's boot script (`src/component/bootScript.ts`) does four things. It pulls the image, and mounts each
   share as a Docker NFS volume. It sets the container's network: `--network none` for kind `none`; for `addresses`, a
   bridge of its own whose forwarded traffic the host's DOCKER-USER chain drops except to those blocks and ports; for
   `internet`, Docker's default. It then runs the task once, under `timeout` at the deadline.
6. When the container exits, the droplet posts its exit code and the last 64 KiB of its output to `WORKER_REPORT_URL`
   with its secret. `reports:report` takes it once, before the deadline, and only with that worker's secret. The output
   is stored as a file, and the worker's machine is removed at once.
7. `workers:get` answers the worker's state, exit code and output, before and after its machine is gone, and `machines`:
   how many droplets DigitalOcean shows carrying the worker's own tag at that moment (0.4.0), 0 once its machine is gone.

A container never runs privileged. The only Docker flags it gets are the ones this connector writes, each with only
the values it writes (`ALLOWED_FLAGS`). Anything else, such as `--privileged`, `--cap-add`, `--device`, `--pid host`,
`--network host` or a bind mount, is refused before the droplet is made. The task's command comes after the image,
where Docker reads nothing of it.

### Cleanup

A worker's machine (its droplets and its firewall) is removed by any of these, whichever comes first:

- the report;
- the removal scheduled at the deadline, which acts through `workers:remove` as the worker's creator, so the grant is
  checked again;
- the sweep, which every `workers:create`, `get` and `list` call runs first. It removes the machine of each of the
  organization's workers that has ended or is past its deadline. It also removes every droplet carrying the
  organization's tag that no live worker owns.

A machine is found by its recorded ids and by its own tag, so a droplet created just before its id could be recorded is
removed too. A create that fails at DigitalOcean removes what it made and ends the worker `failed`. If every grant of
the worker's creator is taken away, the scheduled removal is refused, and the machine waits for the organization's next
worker call. Give workflows `run` on every worker (`*`) of their pools, so they can read and remove what they start.


## Moving from jive-connector-compute-digitalocean

This package was published as `jive-connector-compute-digitalocean` up to 0.4.0. `jive-connector-digitalocean` 0.1.0
is the same component with the same functions, under the name of the one connector Jive keeps for each kind of
account. The component's name (`computeDigitalocean`), its tables and the mount name an app gives it are unchanged, so
every connection, grant and worker record stays where it is, and nothing is migrated.

An organization server built on jive-abstract-organization's `installConnectors` changes three lines:

| File | Before | After |
| --- | --- | --- |
| `package.json` | `"jive-connector-compute-digitalocean": "0.4.0"` | `"jive-connector-digitalocean": "0.1.1"` |
| `convex/convex.config.ts` | `import computeDigitalOcean from "jive-connector-compute-digitalocean/convex.config.js"` | `import computeDigitalOcean from "jive-connector-digitalocean/convex.config.js"` |
| `convex/installed.ts` | `import { digitalOceanIdentity } from "jive-connector-compute-digitalocean"` | `import { digitalOceanIdentity } from "jive-connector-digitalocean"` |

It keeps its mount, the `computeDigitalOcean` key in `installConnectors`' `components` and `{ mount: "computeDigitalOcean" }`
in `installed.ts`. In `jive-sh-organization`, update the package and repository names for this connector in
`src/convex/npmTrustTargets.json` when provisioning trusted publishing for the renamed package.

@jive-sh/server changes the same dependency and import in `package.json` and `convex/convex.config.ts`, and the import
of `digitalOceanIdentity` in `convex/model/connectorIdentity.ts` and `digitalOceanOAuth` in `convex/model/connectorSignInDrivers.ts`.
Its previous dependency is 0.3.3. An in-place swap keeps `app.use(computeDigitalOcean, { name: "computeDigitalOcean", ... })`.
The organization-owned cutover removes that mount from `@jive-sh/server` after moving its connections and grants.

Coming from 0.3.3, a consumer also gets 0.4.0's `machines` on a worker. A new sign-in asks for `snapshot:read`, which
DigitalOcean lists as required by `droplet:create`, and no longer for `firewall:update`, which no function used. Existing rows keep their tokens. The historical request included both types' API endpoint permissions and omitted `snapshot:read`. The old connector saved no record of scopes actually granted.

## Work on it

- `bun test` runs the component on an in-memory Convex (convex-test) against a fake DigitalOcean API and OAuth server
  on 127.0.0.1 (`test/fakeDigitalOcean.ts`). The boot script, the firewall rules and Docker's flags have tests of their
  own (`test/bootScript.test.ts`). Every cleanup path, the single-use report and the refusal of every flag but the
  allowed ones fail a test when broken: a mutation check broke each in turn: all 13 broken versions failed, as did 6 more that each let one team's connection reach another team's workers.
- After changing the component's functions, run `bun run codegen`, which regenerates `src/component/_generated`
  against a local Convex backend. Commit the result.
- A push to `main` publishes the version in package.json to npm.

## Not checked against DigitalOcean yet

- The droplet image `docker-20-04` and the share resize action (`POST /v2/nfs/{id}/actions`, `type: resize`).
- Whether DigitalOcean accepts digits in a share's name, which its docs describe as lowercase letters and dashes.
- The scopes. They come from DigitalOcean's docs and OpenAPI spec, not from a sign-in: whether its consent page adds a
  scope's required scopes itself, and whether the resize, which the spec puts under `nfs:create`, also takes
  `nfs:update` (asked for anyway, since `nfs:delete` requires it).
