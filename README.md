# jive-connector-digitalocean

The Jive connector for DigitalOcean. A person signs in once per DigitalOcean team, and Jive's workflows can then run
tasks on DigitalOcean machines and keep files between them, without anyone creating, copying or pasting a token.

It is a Convex component, `computeDigitalocean`, that implements the compute provider (`ComputeComponentApi` from
[jive-resource-provider-compute](https://github.com/jive-sh/jive-resource-provider-compute)), which has two resource
types:

- **worker**: a container image run on a droplet of its own, either persistently until removed (when `timeoutSeconds`
  is omitted) or as a bounded one-shot task (when `timeoutSeconds` is set). The droplet sits behind a Cloud Firewall,
  and Docker narrows the container further to the network policy its spec allows. `workers:update` rolls an active
  worker to a new `image`, `command` or `environment` in place. When the container exits, it reports its result once,
  and the connector cleans up the droplet and firewall.
- **filesystem**: a DigitalOcean network file share that the workers running at the same time mount.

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
| `WORKER_SCOPED_POOL` | Optional exact pool name. Restricts filesystem mounts and direct sweeps for that pool. Bound operations never sweep. |
| `DIGITALOCEAN_API_URL`, `DIGITALOCEAN_OAUTH_URL` | Unset, DigitalOcean's. Tests name fakes on 127.0.0.1; any other address must be HTTPS |

The app must route `WORKER_REPORT_URL` to the component. `example/convex/http.ts` does it in one route, and answers
the droplet only whether its report was taken.

## Signing in

A connection holds one DigitalOcean team's OAuth tokens, and a person connects it from the Jive app: Compute, then
DigitalOcean. Their whole part is picking the region and clicking Authorize on DigitalOcean's own page. No token is
created, copied or pasted by hand.

The package root exports three things the Jive server reads:

- `digitalOceanIdentity` (`src/identity.ts`): the system, its name, and how it connects: one input, `region` (the
  region workers with no filesystem run in, a choice of the regions with network file shares), then an `oauth-pkce` step.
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
for everything its permissions need (worker: `run` and `administer`; filesystem: `mount` and `administer`), and
`credentialFor({ requested })` turns the checked types into the narrowest set of DigitalOcean OAuth scopes and a
warning the person reads before signing in:

| Checked | Scopes | Warning |
| --- | --- | --- |
| worker | `account:read`, `droplet:create`, `droplet:read`, `droplet:delete`, `firewall:create`, `firewall:read`, `firewall:delete`, `tag:create`, `tag:read`, `tag:delete`, `regions:read`, `sizes:read`, `image:read`, `snapshot:read`, `actions:read`, `vpc:read` | This credential can create, read and delete droplets, Cloud Firewalls and tags in your DigitalOcean team. It can also see your account, regions, droplet sizes, images, snapshots, recent actions and VPC networks; it can't see or change anything else, such as billing, DNS, Spaces or databases. |
| filesystem | `account:read`, `droplet:read`, `nfs:create`, `nfs:read`, `nfs:update`, `nfs:delete`, `regions:read`, `sizes:read`, `image:read`, `snapshot:read`, `actions:read`, `vpc:read` | This credential can create, read, change and delete network file shares, their snapshots and access points in your DigitalOcean team. It can also see your account, droplets, regions, droplet sizes, images, snapshots, recent actions and VPC networks; it can't see or change anything else, such as billing, DNS, Spaces or databases. |
| worker and filesystem | every scope of both rows | This credential can create, read and delete droplets, Cloud Firewalls and tags, and create, read, change and delete network file shares, their snapshots and access points in your DigitalOcean team. It can also see your account, regions, droplet sizes, images, snapshots, recent actions and VPC networks; it can't see or change anything else, such as billing, DNS, Spaces or databases. |

Each type's scopes are the scope of every DigitalOcean endpoint its functions call, as DigitalOcean's
[OpenAPI spec](https://github.com/digitalocean/openapi) declares it, plus each of those scopes' "Required Scopes" from
its page under [DigitalOcean's scope reference](https://docs.digitalocean.com/reference/api/scopes/). The endpoints
behind each scope are listed beside `SCOPES_OF_TYPE` in `src/component/credential.ts`. The warning is built from the
scopes, so it never says less than they allow; `test/credential.test.ts` pins every row above.

A worker that mounts a filesystem lists the team's shares (`nfs:read`). Mounting is the filesystem type's `mount` permission,
so that scope comes with checking filesystem, not worker.

The installing app reads each connection’s enabled `resources` from `connection:forOrganization({ organization })`. It reads `connection:request({ requested, replacing })` to get the scopes and warning. It uses those scopes in the consent link. When replacing a connection, the warning names the enabled types that will lose access. The package still exports `digitalOceanOAuth.scopes`, the union for callers that explicitly request both types.

### Account status

`connection.forOrganization` answers each account's `status`: `Connected` or `SignInExpired`. A sign-in expires when DigitalOcean answers a call with HTTP 401 ([DigitalOcean's API](https://docs.digitalocean.com/reference/api/reference/security/)), or refuses a renewal with `invalid_grant` or with HTTP 401 `invalid_request`. DigitalOcean doesn't document how it refuses a renewal. The first is the OAuth standard's answer, and the second is [what others have seen](https://github.com/OpenHands/OpenHands/pull/18706). The person signs in again to clear it. A missing permission (403), a rate limit, an outage or a timeout changes nothing. The status changes when a call finds out: nothing asks DigitalOcean on a schedule.

### Connections and teams

`connection:forOrganization` lists each connection available to the organization. A direct connection and a shared
connection can refer to the same DigitalOcean team. When more than one connection is available, `connection:ofOrganization`
refuses to choose one. Pass the selected connection ID to `workers:create`. The connector uses that connection's
credential and checks the caller's `run` grant and every filesystem `mount` grant on that same connection.

Worker IDs are unique within an organization. Each record identifies the DigitalOcean team. Bound workers
also record the exact connection used to start them.

A connection makes no credential for a job (`issue` is `unavailable`). A task's droplet holds only its one-time report
secret.

## Run a workflow worker in a bound pool

The organization supplies the connection, the pool ID and the caller's organization and stable holder from the
installed binding. Give that holder one `run` grant naming the pool, for example `build`. Each call checks that
exact grant and the connection's reach. A wildcard or a grant on an individual worker cannot replace it.

1. Call `workers.createBound({ connection, caller, id: "build", spec })` with `spec.pool` set to `"build"`.
   For a worker named `compile-1`, the result contains the ID `build/compile-1`.
2. Call `workers.getBound({ connection, caller, id: "build", worker: "build/compile-1" })` to read the result.
3. To stop the worker early, call `workers.removeBound` with the same arguments as `workers.getBound`.

These operations return the same results as create, get and remove. A retry, read or removal must match the
original organization, holder, connection and pool. Revoking the grant or moving it to another connection stops
workflow access to the original worker. A new binding cannot adopt a worker created through a different connection,
even on the same team. The connector creates no per-worker grants.

Each bound mount requires a grant naming that filesystem on the bound connection. A wildcard grant cannot
override a bound mount pin. To pin a grant, set `immutableId` to the DigitalOcean share ID. Both `workers.create`
and `workers.createBound` check the share IDs returned by mount authorization and refuse a same-name replacement
before provisioning. Direct calls still accept unpinned grants.
The filesystem can be in another pool within reach unless `WORKER_SCOPED_POOL` names the worker's pool.
The mount modes below apply to both APIs.

Operators and CI can still call `workers.create` with `run` on the pool and `workers.get` and `workers.remove`
with `run` on the full worker ID. An authorized direct create can still return an existing direct or legacy
worker on the same team without changing its creator. For a bound worker, even a direct create retry must
match the original holder and connection.

## Mount filesystems on a worker

A filesystem is a DigitalOcean Network File Storage share. Use `filesystems:get` to check that the share is ready.
Pass its `<pool>/<name>` ID and an absolute container path in the `workers:create` spec. For example, a compiler can
read shared inputs and write its cache.

```ts
const filesystems = [
  { filesystem: "build/inputs", path: "/mnt/inputs", readOnly: true },
  { filesystem: "build/cache", path: "/mnt/cache" },
];
```

Use `filesystems: []` for a worker without mounts. A mount is writable by default, including when `readOnly` is
`false`. With `readOnly: true`, Docker's local driver mounts the NFS export with `ro` on the host. Docker mounts
the volume in the container with `readonly,volume-nocopy` so it skips copying image files into an empty share.
Other workers can still write through their own writable mounts.

Both modes require the same connection, the worker's `run` permission and a `mount` grant for each filesystem.
Read-only mode applies to that mount. A holder with `mount` can still request a writable mount.
DigitalOcean [offers writable access points only](https://docs.digitalocean.com/products/nfs/details/limits/).
The connector uses the existing [NFS API scopes](https://docs.digitalocean.com/reference/api/scopes/) in either mode.

Choose active shares in one region, all reachable from the first share's first VPC. The worker uses that VPC
and the host and export path DigitalOcean returns for each share. [NFS client support](https://docs.digitalocean.com/products/nfs/how-to/mount/)
and TCP port 2049 are required for NFSv4.1.

### A share the organization's deploy makes

An organization whose manifest declares a filesystem with `setup.args` (`sizeGib`, at least 50, and `region`) has its
deploy call `filesystems.setup({ connection, organization, id, sizeGib, region })`, which only the organization's
deploy runs (`jive-abstract-organization`'s `connectors:runDeploySetup`). It needs `administer` on the `<pool>/<name>`
in `id` and:

- answers `ready` with the share named `jive-<pool>-<name>` and its `immutableId`, the share's DigitalOcean id, which
  the organization pins each workflow's binding of the filesystem to;
- lists the team's shares before making one and again after, so a deploy repeated, retried or run after a lost answer
  finds the share it made and makes no second;
- refuses, making nothing, where several shares have that name or the listing fails, where the share is in another
  region or smaller than declared, or where `WORKER_SCOPED_POOL` names another pool;
- never resizes, moves or removes a share: a share stays, with its data, after the manifest stops declaring it.

It reads every page of the team's shares (`links.pages.next`) before it decides none has the name. [DigitalOcean's NFS
reference](https://docs.digitalocean.com/reference/api/reference/nfs/) documents no paging for `GET /v2/nfs`, but its
[collections page](https://docs.digitalocean.com/reference/api/reference/public-apis/) by default, 20 items at a time.
The same reference documents no rule that share names are unique, and no idempotency key for `POST /v2/nfs`, so two
deploys at one moment could each make a share of one name. Each lists the shares again after its POST, and both POSTs
are done before the later of those listings. So the deploy that looks later sees two shares and refuses, and so does
every deploy after it, until a person removes one. A second share is never rented without a deploy saying so.

### Scoped filesystem proof

Use these actions through the installed connection whose `WORKER_SCOPED_POOL` names the test pool. The
filesystem operator needs `administer` on the named filesystem. The test worker's creator needs `run` on
the pool and a `mount` grant pinned to the returned share ID.

1. Call `filesystems.createFresh({ connection, caller, id, region, sizeGib })` with an unused
   `<pool>/<name>` and at least 50 GiB. Only a DigitalOcean HTTP 201 response for that name and region
   records a creation and returns `{ status: "created", shareId, region }`. A conflict or an unanswered
   create yields no receipt. Resolve an unanswered create with the provider before starting another attempt.
2. Call `filesystems.getExact({ connection, caller, id, shareId })` using the creation receipt. Wait for
   `ready: true`, then start the bound worker with its pinned mount. Call
   `workers.getPlacement({ connection, caller: workerCreator, id: pool, worker })` while its Droplet exists.
   Compare the returned Droplet region with the share region and require its VPC ID in the share's `vpcIds`.
3. Stop the worker through its bound lifecycle. Call `filesystems.removeExact({ connection, caller, id, shareId })`
   with the original filesystem caller. The connector reads and removes only the recorded share ID.
   A final `getExact` must report `missing`.

## A worker's life

1. `workers:create` checks the spec first. It needs the image reference, environment names and values an env file can
   carry, an optional timeout of 1 second to 24 hours (omit `timeoutSeconds` for a persistent warm VM with no deadline),
   a network policy of addresses (never domains), and for each filesystem a `mount` grant and a ready share. These
   checks run before provisioning.
2. It seals the worker's environment with `CONNECTION_KEY` (so environment values are never stored in plaintext) and
   writes the worker's record: its tag (`jive-worker-<random>`), its creator, its saved launch config, its optional
   deadline and the sha256 of a one-time report secret. Only the hash is kept. When `timeoutSeconds` is set, the record
   schedules the worker's removal for 60 seconds past its deadline; when omitted, no deadline removal is scheduled.
3. It creates a Cloud Firewall bound to the worker's tag, so the droplet is covered from its first boot. Nothing comes
   in. Out go HTTPS and DNS for the host (to pull the image and report), NFS (TCP 2049) to each mounted share's
   host, and what the network policy allows.
4. It creates the droplet, in the cheapest size with the CPUs and memory asked for. The droplet goes in the filesystems'
   region and VPC, or the connection's region, and carries `jive-worker`, the organization's tag and its own tag.
5. The droplet's boot script (`src/component/bootScript.ts`) pulls the image, mounts each share as a Docker NFS volume
   with its requested read-only or read-write mode, sets the container's network (`--network none` for `none`; a bridge
   whose forwarded traffic `DOCKER-USER` drops except allowed blocks/ports for `addresses`; Docker's default for
   `internet`), and runs the container—persistently when `timeoutSeconds` is omitted, or under `timeout` at the deadline
   when set.
6. `workers:update` (requiring `administer` on the worker ID) rolls an active worker to a new `image`, `command` or
   `environment` in place. It validates the new container config, re-checks `mount` grants and pinned share IDs for any
   mounted filesystems, rotates the one-time report secret (invalidating the old droplet's secret), replaces the droplet
   behind the same Cloud Firewall and worker tag, and preserves the worker's ID, pool, region, size, network policy,
   mounts and any existing deadline.
7. When the container exits, the droplet posts its exit code and the last 64 KiB of its output to `WORKER_REPORT_URL`
   with its secret. `reports:report` takes it once (before the deadline when one was set), and only with that worker's
   current secret. The output is stored as a file, and the connector schedules removal as soon as provisioning finishes.
8. `workers:get` answers the worker's state, current `image`, exit code and output, before and after its machine is
   gone, and `machines`: how many droplets DigitalOcean shows carrying the worker's own tag at that moment, 0 once its
   machine is gone.

A container never runs privileged. The only Docker flags it gets are the ones this connector writes, each with only
the values it writes (`ALLOWED_FLAGS`). Anything else, such as `--privileged`, `--cap-add`, `--device`, `--pid host`,
`--network host` or a bind mount, is refused before the droplet is made or updated. The task's command comes after the
image, where Docker reads nothing of it.

### Cleanup

An accepted report triggers removal once provisioning finishes. For timed workers (`timeoutSeconds` set), a second
removal is scheduled at creation for 60 seconds after the deadline; persistent workers (`timeoutSeconds` omitted) have
no scheduled deadline removal and are never expired by sweeps—they run until their container exits or `workers:remove`
/ `workers:removeBound` is called. If startup fails, the connector tries to remove the resources it already created.

If removal overlaps a bound start, the connector records the stop and returns `refused` with a message that
removal is queued. It waits for the in-flight creation request before confirming removal. Recording the firewall
or droplet after a stop schedules cleanup in the same transaction. A failed start also schedules cleanup.
If creation is still unfinished one minute after insertion, the connector ends the task and schedules cleanup
using the worker's tag and any recorded IDs. An earlier report keeps its result.

If a droplet request may have reached DigitalOcean but returned no ID, an empty listing leaves cleanup
pending. The connector keeps the firewall and tag in place and retries after 1, 2 and 4 minutes.
An authorized `workers.removeBound` also checks immediately. Once the connector verifies a late droplet,
it records its ID and removes the droplet before deleting the firewall and tag. If no droplet appears,
only a successful empty check at least 60 seconds past the worker deadline allows removal of the firewall
and tag. A droplet that first appears after that last check needs operator cleanup.

For a bound worker, scheduled actions look up the worker by its random tag and open only the recorded
connection for its organization. Revoking a workflow grant still allows the connector to clean up that worker.
Before refreshing the credential or calling DigitalOcean, the connector checks that the current sign-in still
enables workers and reaches the recorded pool. If a replacement sign-in drops either permission, cleanup stays
pending for the original operator, even if the connection ID is unchanged. The connector never restores workflow
grants. Bound calls never sweep a pool or organization.

Before deletion, the connector checks the DigitalOcean team and the recorded worker's identity. It checks the
droplet ID when recorded, name, region, organization, pool and worker tags, and the firewall ID when recorded,
name, tag and attached droplets.

Each scheduled bound removal gives the DigitalOcean cleanup calls 15 seconds in total. If they time out,
the API is unreachable or it returns HTTP 408, 429 or 5xx, the connector retries up to three times, waiting
1, 2 and 4 minutes in turn. Each retry looks up the same worker, checks current consent on
the original connection and verifies the cloud resources again. A missing connection, lost consent or an identity
mismatch leaves cleanup pending without scheduling another retry. The separate deadline action still runs if
report cleanup failed. Check the component warning and the original DigitalOcean resources before intervening.
A machine can still incur charges while cleanup is pending.

For direct and legacy workers, scheduled removal still calls `workers:remove` as the creator through a connection
for the recorded team. Direct create, get and list also retry missed removals and clean up orphan droplets.
These sweeps skip bound workers.

### Drain existing workflow workers before switching to 0.3.0

1. Stop launches through the old workflow path. Keep the report route, original confirmed connection attachment
   and legacy lifecycle grants in place while those workers finish.
2. Check every old worker record against the original DigitalOcean resources. Confirm that all droplets and
   firewalls are gone. A completed task alone does not prove removal. If several connections serve the same
   team, use existing operator evidence linking the launch to the exact attachment. A team match or a new
   attachment cannot establish who created the worker. Leave ambiguous cases for operator review.
3. Only after all old machines are gone, remove the old workflow grants and switch launches to the named pool
   bindings. Keep the component mount and existing records. No connection IDs are backfilled.

### Limit direct worker cleanup to one pool

Set `WORKER_SCOPED_POOL: "jive-compute-test"` in the existing component's `app.use` environment. Use that exact
pool in the create spec and list parent, and use `jive-compute-test/<name>` for get and remove. The same connection
can serve other pools. Direct create, get and list for other pools still sweep the organization on that team,
as they do when the setting is absent. Keep test requests within the selected pool. The setting grants no permissions and
does not restrict separate filesystem operations.

For the selected pool, creation accepts only filesystem IDs in that pool and checks each mount grant. New droplets
carry a `jive-pool-` tag derived from the organization and pool. Cleanup checks the team, organization and worker ID
against the record, verifies the droplet's exact name and worker tag, and checks the firewall's name and selectors.
Reports, deadlines and failed starts use the same checks. A mismatch leaves the machine pending cleanup.

The sweep lists orphan candidates by pool tag and checks both organization and pool tags. It looks up the unique
worker tag again after listing so it cannot mistake a concurrent start for an orphan. Existing workers keep their
records and tags. An older droplet without a pool tag needs a matching record for scoped removal. Scoped cleanup
leaves untagged orphans alone. No worker migration or new OAuth scopes are needed.

## Upgrade from 0.1.2 to 0.2.0

Keep the component mount name, connection IDs and sealing key. The organization owns the installed component.
DigitalOcean stores the shares under the same names and export paths. The component stores the selected resource
types and grants. Its worker records contain no mount list.

1. Pause new launches and changes to sign-ins and grants during the cutover. Keep active workers and their
   report route running. Update callers, organization resource references and pending retry payloads from
   `volume` to `filesystem`, `volumes:*` to `filesystems:*` and `volumes: [{ volume, path }]` to
   `filesystems: [{ filesystem, path }]`. Keep existing worker IDs and filesystem IDs.
2. Install 0.2.0 on the same mount. From a trusted organization mutation, call this once per existing connection.
   Use the stored owner as `organization` (for a shared connection, `account:<owner>` from the original
   `connectShared` call). Substitute the actual installed mount for `computeDigitalOcean`.

   ```ts
   const changed = await ctx.runMutation(
     components.computeDigitalOcean.connection.migrateFilesystems,
     { connection, organization },
   );
   ```

   The mutation renames only the selected compute type and corresponding grant type in one transaction.
   It keeps implicit legacy selections implicit and leaves worker-only selections unchanged. It preserves
   each grant's ID, holder, organization, permission, instance and immutable ID across all shared uses.
   It never calls DigitalOcean. It returns counts of changed `resources` and `grants`, both zero on a retry.
   A wrong owner or mixed old and new records cause the mutation to fail without merging access.
3. Before resuming launches, compare the connection's enabled types from `connection:forOrganization` and
   the stored grants with the pre-upgrade records. Check each existing share with `filesystems:get` as its
   authorized holder, and check that unauthorized holders still get refused. Reuse existing IDs on retries.
   No new share, grant replacement or sign-in is needed.

## Moving from jive-connector-compute-digitalocean

This package was published as `jive-connector-compute-digitalocean` up to 0.4.0. `jive-connector-digitalocean` 0.1.0
is the same component with the same functions, under the name of the one connector Jive keeps for each kind of
account. The component's name (`computeDigitalocean`), its tables and the mount name an app gives it are unchanged, so
every connection, grant and worker record stays where it is, and nothing is migrated.

An organization server built on jive-abstract-organization's `installConnectors` changes three lines:

| File | Before | After |
| --- | --- | --- |
| `package.json` | `"jive-connector-compute-digitalocean": "0.4.0"` | `"jive-connector-digitalocean": "0.1.2"` |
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
- `bun run jive:cicd:audit` type-checks, tests, lints and format-checks the package, with
  [the settings every Jive package shares](https://github.com/jive-sh/jive-abstract-library#the-shared-lint-and-format-settings).
  They ban `null` and `undefined`: what may be absent is an `Option`. `src/component/workerRecord.ts` reads a stored worker's
  empty columns as one, and `src/component/records.ts` writes them.
- After changing the component's functions, run `bun run codegen`, which regenerates `src/component/_generated`
  against a local Convex backend. Commit the result.
- A push to `main` publishes the version in package.json to npm.

## What CI verifies

The GitHub Actions audit runs the tests. The component tests use Convex in memory and a fake DigitalOcean API.
They compare migrated records, retry active workers, and check bound access and provider cleanup after a grant
moves to another connection on the same team. They also cover removal during creation, interrupted starts,
stalled cleanup requests, scheduled retries after grant removal and both create APIs refusing a same-name
replacement for a pinned share. On the Ubuntu runner,
Docker registers the generated NFS driver options without connecting to the fake host. Two worker containers
then use one local Docker volume. The first writes a file with the default mount. The second reads it and
must get a read-only filesystem error on write.

Live verification still requires two workers on the same existing DigitalOcean share. Confirm the writer's
file reaches the reader, the reader cannot write, and the host NFS and container mount modes match the request.
Verify the actual connection and grant records separately after migration.

## Not checked against DigitalOcean yet

- The droplet image `docker-20-04` and the share resize action (`POST /v2/nfs/{id}/actions`, `type: resize`).
- Whether DigitalOcean accepts digits in a share's name, which its docs describe as lowercase letters and dashes.
- The scopes. They come from DigitalOcean's docs and OpenAPI spec, not from a sign-in: whether its consent page adds a
  scope's required scopes itself, and whether the resize, which the spec puts under `nfs:create`, also takes
  `nfs:update` (asked for anyway, since `nfs:delete` requires it).
