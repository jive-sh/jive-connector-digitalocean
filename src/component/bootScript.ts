import { Array as Arr, Option, Record } from "effect";
import { dockerNetwork, type NetworkPolicy } from "./network";

/** DigitalOcean refuses user data over 64 KiB. */
export const USER_DATA_LIMIT = 64 * 1024;
/** The most of a task's output the report carries: its end. */
export const OUTPUT_LIMIT = 64 * 1024;

/** A filesystem as the boot script mounts it: the share's NFS address and the container path. */
export interface MountedFilesystem {
  readonly host: string;
  readonly exportPath: string;
  readonly containerPath: string;
  readonly readOnly: boolean;
}

export interface BootScriptInput {
  readonly workerId: string;
  readonly image: string;
  readonly command: ReadonlyArray<string>;
  readonly environment: Readonly<Record<string, string>>;
  readonly filesystems: ReadonlyArray<MountedFilesystem>;
  readonly network: NetworkPolicy;
  /** Milliseconds since the epoch: past it the container is killed and the worker reported timed out. None for persistent workers. */
  readonly maybeDeadline: Option.Option<number>;
  readonly reportUrl: string;
  readonly reportSecret: string;
}

/**
 * THE ONLY DOCKER FLAGS A TASK'S CONTAINER RUNS WITH, each with the values it may take. Anything else, such as
 * `--privileged`, `--cap-add`, `--device`, `--pid host` or a bind mount, is refused (`refusalOfRunFlags`), so no spec
 * and no change to this module can hand a container the host.
 */
const ALLOWED_FLAGS: Readonly<Record<string, (value: string) => boolean>> = {
  "--rm": () => true,
  "--name": (value) => value === "jive-task",
  "--env-file": (value) => value === "/run/jive/task.env",
  "--cap-drop": (value) => value === "NET_RAW",
  "--security-opt": (value) => value === "no-new-privileges",
  "--network": (value) => value === "none" || value === "jivetask",
  "--mount": (value) => {
    const maybeMount = Option.fromNullOr(/^type=volume,source=jive-volume-\d+,target=([^,]+)(?:,readonly,volume-nocopy)?$/.exec(value));
    return Option.exists(Option.flatMap(maybeMount, Arr.get(1)), validPath);
  },
};
const FLAGS_WITHOUT_VALUE = new Set(["--rm"]);

/**
 * An image reference: an optional registry host and port, lowercase path components, and a tag and/or digest. Nothing
 * that starts with "-", holds a space, or could be read as a flag or a second word.
 */
const IMAGE =
  /^(?:[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?(?::\d+)?\/)?[a-z0-9]+(?:(?:[._]|__|-+)[a-z0-9]+)*(?:\/[a-z0-9]+(?:(?:[._]|__|-+)[a-z0-9]+)*)*(?::[\w][\w.-]{0,127})?(?:@sha256:[a-f0-9]{64})?$/;
const ENVIRONMENT_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
/** A container path: absolute, plain, not the root, and with nothing Docker's `--mount` syntax would read. */
const CONTAINER_PATH = /^\/[A-Za-z0-9._/-]+$/;
const validPath = (path: string) => CONTAINER_PATH.test(path) && !path.split("/").includes("..") && path.replace(/\/+$/, "") !== "";

/** Why a worker's container can't be described safely, or none. */
export function refusalOfContainer(
  input: Pick<BootScriptInput, "image" | "environment"> & {
    readonly filesystems: ReadonlyArray<Pick<MountedFilesystem, "containerPath">>;
  },
): Option.Option<string> {
  if (!IMAGE.test(input.image)) return Option.some(`"${input.image}" is no image reference`);
  for (const [name, value] of Object.entries(input.environment)) {
    if (!ENVIRONMENT_NAME.test(name)) return Option.some(`"${name}" is no environment variable name`);
    if (value.includes("\n") || value.includes("\r") || value.includes("\0"))
      return Option.some(`the value of ${name} holds a line break or a NUL, which an env file can't carry`);
  }
  for (const { containerPath } of input.filesystems) {
    if (!validPath(containerPath)) {
      return Option.some(`"${containerPath}" is no path a filesystem can be mounted at`);
    }
  }
  return Option.none();
}

/** Why Docker flags would run the container with more than its own sandbox, or none: every flag must be allowed, with an allowed value. */
export function refusalOfRunFlags(flags: ReadonlyArray<string>): Option.Option<string> {
  let isValue = false;
  for (const [index, flag] of flags.entries()) {
    if (isValue) {
      isValue = false;
      continue;
    }
    const maybeAllowed = Record.get(ALLOWED_FLAGS, flag);
    if (Option.isNone(maybeAllowed)) return Option.some(`the container would run with ${flag}, which no task may`);
    if (FLAGS_WITHOUT_VALUE.has(flag)) continue;
    const maybeValue = Arr.get(flags, index + 1);
    if (!Option.exists(maybeValue, maybeAllowed.value)) {
      return Option.some(`the container would run with ${flag} ${Option.getOrElse(maybeValue, () => "")}, which no task may`);
    }
    isValue = true;
  }
  return Option.none();
}

/** A word the shell reads as itself, whatever it holds. */
export const shellQuote = (word: string): string => `'${word.replaceAll("'", `'\\''`)}'`;

const base64 = (text: string): string => btoa(String.fromCharCode(...new TextEncoder().encode(text)));

const nfsSource = (filesystem: Pick<MountedFilesystem, "host" | "exportPath">): string =>
  `${filesystem.host.includes(":") ? `[${filesystem.host}]` : filesystem.host}:${filesystem.exportPath}`;

/**
 * Ensures a read-write NFS share root is writable by non-root container users without touching nested files or
 * symlinks. Uses `mount -i` to match Docker's direct kernel NFSv4.1 mount (working even without `nfs-common`), and
 * skips `chmod` when the share root already grants `0777` (avoiding spurious `EPERM` under `root_squash`).
 */
const PREPARE_RW_FILESYSTEM: ReadonlyArray<string> = [
  "prepare_rw_filesystem() {",
  "  local mount_dir=$1 mount_opts=$2 device=$3 mode",
  '  if ! mkdir -p -- "$mount_dir" >> "$LOG" 2>&1; then',
  "    fail 'a filesystem could not be mounted'",
  "  fi",
  '  if ! mount -i -t nfs4 -o "$mount_opts" -- "$device" "$mount_dir" >> "$LOG" 2>&1; then',
  '    rmdir -- "$mount_dir" 2>/dev/null || true',
  "    fail 'a filesystem could not be mounted'",
  "  fi",
  '  if ! mode=$(stat -c %a -- "$mount_dir" 2>> "$LOG") || [ -z "$mode" ]; then',
  '    umount -i -- "$mount_dir" >> "$LOG" 2>&1 || true',
  '    rmdir -- "$mount_dir" 2>/dev/null || true',
  "    fail 'a filesystem could not be prepared'",
  "  fi",
  "  if [ $(( 8#$mode & 8#0777 )) -ne $(( 8#0777 )) ]; then",
  '    if ! chmod 0777 -- "$mount_dir" >> "$LOG" 2>&1; then',
  '      umount -i -- "$mount_dir" >> "$LOG" 2>&1 || true',
  '      rmdir -- "$mount_dir" 2>/dev/null || true',
  "      fail 'a filesystem could not be prepared'",
  "    fi",
  "  fi",
  '  if ! umount -i -- "$mount_dir" >> "$LOG" 2>&1; then',
  "    fail 'a filesystem could not be prepared'",
  "  fi",
  '  rmdir -- "$mount_dir" 2>/dev/null || true',
  "}",
];

/** What `docker run` gets: Docker's flags, then the image, then the task's own command, kept apart so only the flags are checked. */
export function dockerRun(input: BootScriptInput): { readonly flags: ReadonlyArray<string>; readonly image: string; readonly command: ReadonlyArray<string> } {
  // Docker must not populate an empty read-only share with files from the image.
  const mounts = input.filesystems.flatMap(({ containerPath, readOnly }, index) => [
    "--mount",
    `type=volume,source=jive-volume-${index},target=${containerPath}${readOnly ? ",readonly,volume-nocopy" : ""}`,
  ]);
  return {
    flags: [
      "--rm",
      "--name",
      "jive-task",
      "--env-file",
      "/run/jive/task.env",
      "--cap-drop",
      "NET_RAW",
      "--security-opt",
      "no-new-privileges",
      ...dockerNetwork(input.network).runArguments,
      ...mounts,
    ],
    image: input.image,
    command: input.command,
  };
}

/**
 * The droplet's user data: a script that pulls the image, mounts the filesystems (preparing each read-write NFS share
 * root so non-root container users can write to it), runs the container with its network narrowed to its kind
 * (persistently when `maybeDeadline` is none, or bounded under `timeout` when set), and posts its exit code and the
 * end of its output to the report address with the worker's one-time secret. It never runs the container privileged:
 * the run arguments are checked before anything is written.
 */
export function bootScript(input: BootScriptInput): string {
  const maybeContainerRefusal = refusalOfContainer(input);
  if (Option.isSome(maybeContainerRefusal)) throw new Error(maybeContainerRefusal.value);
  const run = dockerRun(input);
  const maybeRunRefusal = refusalOfRunFlags(run.flags);
  if (Option.isSome(maybeRunRefusal)) throw new Error(maybeRunRefusal.value);
  const environment = Object.entries(input.environment)
    .map(([name, value]) => `${name}=${value}`)
    .join("\n");
  const maybeDeadlineSeconds = Option.map(input.maybeDeadline, (deadline) => Math.floor(deadline / 1000));
  const hasWritableFilesystem = input.filesystems.some(({ readOnly }) => !readOnly);
  const filesystemLines = [
    ...(hasWritableFilesystem ? PREPARE_RW_FILESYSTEM : []),
    ...input.filesystems.flatMap((filesystem, index) => {
      const mountOptions = `addr=${filesystem.host},nfsvers=4.1,${filesystem.readOnly ? "ro" : "rw"}`;
      const createLine = [
        "docker volume create --driver local --opt type=nfs4",
        `--opt ${shellQuote(`o=${mountOptions}`)}`,
        `--opt ${shellQuote(`device=:${filesystem.exportPath}`)}`,
        `jive-volume-${index} > /dev/null || fail 'a filesystem could not be mounted'`,
      ].join(" ");
      if (filesystem.readOnly) return [createLine];
      const mountDir = `/run/jive/mounts/${index}`;
      const prepareLine = `prepare_rw_filesystem ${shellQuote(mountDir)} ${shellQuote(mountOptions)} ${shellQuote(nfsSource(filesystem))}`;
      return [createLine, prepareLine];
    }),
  ];
  const dockerRunArgs = [...run.flags, run.image, ...run.command].map(shellQuote).join(" ");
  const pullLines = Option.match(maybeDeadlineSeconds, {
    onNone: () => [`docker pull ${shellQuote(input.image)} >> "$LOG" 2>&1 || fail 'the image could not be pulled'`],
    onSome: () => [
      `remaining=$((DEADLINE - $(date +%s)))`,
      '[ "$remaining" -gt 0 ] || { echo \'jive: the deadline passed before the task started\' >> "$LOG"; report null true; exit 0; }',
      `timeout "$remaining" docker pull ${shellQuote(input.image)} >> "$LOG" 2>&1 || fail 'the image could not be pulled'`,
    ],
  });
  const runLines = Option.match(maybeDeadlineSeconds, {
    onNone: () => [`docker run ${dockerRunArgs} >> "$LOG" 2>&1`, "code=$?", 'report "$code" false'],
    onSome: () => [
      `remaining=$((DEADLINE - $(date +%s)))`,
      '[ "$remaining" -gt 0 ] || { echo \'jive: the deadline passed while the task was being set up\' >> "$LOG"; report null true; exit 0; }',
      `timeout --kill-after=10 "$remaining" docker run ${dockerRunArgs} >> "$LOG" 2>&1`,
      "code=$?",
      'if [ "$code" -eq 124 ] || [ "$code" -eq 137 ] && [ "$(date +%s)" -ge "$DEADLINE" ]; then docker rm -f jive-task > /dev/null 2>&1; report null true; else report "$code" false; fi',
    ],
  });
  const script = [
    "#!/bin/bash",
    Option.isSome(maybeDeadlineSeconds)
      ? "# Written by jive-connector-digitalocean: runs one task, reports it, and the connector then removes this droplet."
      : "# Written by jive-connector-digitalocean: runs the container persistently until it exits or the worker is removed.",
    "set -u",
    "mkdir -p /run/jive && chmod 700 /run/jive",
    `WORKER=${shellQuote(input.workerId)}`,
    `REPORT_URL=${shellQuote(input.reportUrl)}`,
    `echo ${shellQuote(input.reportSecret)} > /run/jive/secret`,
    ...Option.match(maybeDeadlineSeconds, { onNone: () => [], onSome: (seconds) => [`DEADLINE=${seconds}`] }),
    "LOG=/run/jive/task.log",
    ': > "$LOG"',
    "report() {",
    "  local exit_code=$1 timed_out=$2",
    `  local output; output=$(tail -c ${OUTPUT_LIMIT} "$LOG" | base64 -w0)`,
    '  printf \'{"worker":"%s","secret":"%s","exitCode":%s,"timedOut":%s,"outputBase64":"%s"}\' "$WORKER" "$(cat /run/jive/secret)" "$exit_code" "$timed_out" "$output" > /run/jive/report.json',
    "  curl -sS --retry 10 --retry-all-errors --retry-delay 3 --max-time 30 -X POST -H 'content-type: application/json' --data-binary @/run/jive/report.json \"$REPORT_URL\" > /dev/null",
    "  rm -f /run/jive/secret /run/jive/report.json",
    "}",
    'fail() { echo "jive: $1" >> "$LOG"; report null false; exit 1; }',
    "command -v docker > /dev/null || fail 'this machine has no docker'",
    `echo ${shellQuote(base64(environment))} | base64 -d > /run/jive/task.env && chmod 600 /run/jive/task.env`,
    ...pullLines,
    ...filesystemLines,
    ...dockerNetwork(input.network).setup.map((line) => `${line} || fail 'the network could not be set up'`),
    ...runLines,
    "",
  ].join("\n");
  if (new TextEncoder().encode(script).length > USER_DATA_LIMIT)
    throw new Error("the task's environment and command make the droplet's user data larger than DigitalOcean's 64 KiB");
  return script;
}
