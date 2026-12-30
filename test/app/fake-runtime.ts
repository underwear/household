import { readFileSync, writeFileSync } from "node:fs";
import { Lapsed, type CommitGuard, type ContainerInfo, type ContainerRuntime, type ContainerSpec } from "../../src/infra/runtime";
import type { ImageSource, ImageState, PreparedImage } from "../../src/core/image-lock";

interface FakeContainer {
  state: string;
  labels: Record<string, string>;
  /** The environment it launches with: its spec's, then its latest launch configuration's. */
  env?: Record<string, string>;
}

/** A paused VM counts as running, as the runtimes report it; so does an exited one (its VM runs, its agent ended). */
const live = (state: string | undefined) => state === "running" || state === "paused" || state === "exited";

/** An in-memory VM runtime with named volumes. */
export class FakeRuntime implements ContainerRuntime {
  calls: string[] = [];
  specs: ContainerSpec[] = [];
  /** Set to hold image builds until it resolves. */
  gate: Promise<void> = Promise.resolve();
  /** Part of every image id; bump it to simulate changed image content. */
  imageVersion = 1;
  containers = new Map<string, FakeContainer>();
  /** What `exec` prints in a container. */
  output: (container: string) => string = () => "";

  cancel(): void {
    this.calls.push("cancel");
  }

  async prepareImage(tag: string): Promise<{ ref: string; id: string }> {
    this.calls.push(`build ${tag}`);
    await this.gate;
    return { ref: tag, id: `sha256:${tag}-${this.imageVersion}` };
  }

  /** Where the standard scout images come from (`scoutImageSource`): built here unless a test says. */
  scoutSource: ImageSource = { kind: "build" };
  /** Set to hold the scout images' preparations until it resolves (each still ends on its own signal). */
  scoutGate: Promise<void> = Promise.resolve();
  /** What microsandbox holds of each prepared image, by reference (`inspectImage`): a prepared one is held, verified. */
  held = new Map<string, ImageState | "unknown">();
  /** Each scout image preparation's signal, in order (a test sees whether it was cancelled). */
  scoutSignals: AbortSignal[] = [];

  async scoutImageSource(_image: string, _parentContext: string | undefined): Promise<ImageSource> {
    return this.scoutSource;
  }

  async prepareScoutImage(image: string, _parent: string, _parentContext: string | undefined, signal?: AbortSignal): Promise<PreparedImage> {
    this.calls.push(`prepare ${image}`);
    if (signal) this.scoutSignals.push(signal);
    await new Promise<void>((resolve, reject) => {
      if (signal?.aborted) return reject(new Lapsed(`the image ${image}`));
      signal?.addEventListener("abort", () => reject(new Lapsed(`the image ${image}`)), { once: true });
      void this.scoutGate.then(resolve, reject);
    });
    const source = this.scoutSource;
    if (source.kind === "unavailable") throw new Error(source.reason);
    const prepared: PreparedImage = source.kind === "pinned" ? { kind: "pinned", ref: source.pin.ref, id: source.pin.config, pin: source.pin } : { kind: "built", ref: image, id: `sha256:${image}-${this.imageVersion}` };
    this.held.set(prepared.ref, "verified");
    return prepared;
  }

  async inspectImage(image: PreparedImage, _timeoutMs: number): Promise<ImageState | "unknown"> {
    this.calls.push(`inspect ${image.ref}`);
    return this.held.get(image.ref) ?? "absent";
  }

  /** Called while a VM's setup "runs", before what its spec does once it has (`afterSetup`). */
  duringSetup?: (spec: ContainerSpec) => void | Promise<void>;

  async runContainer(spec: ContainerSpec): Promise<void> {
    this.calls.push(`run ${spec.name}`);
    // What it is made of, as specs are compared (its commit guard is how it is launched, not what).
    const { still: _still, ...made } = spec;
    this.specs.push(made);
    this.containers.set(spec.name, { state: "running", labels: { ...spec.labels }, env: spec.env });
    for (const mount of spec.mounts ?? []) if (mount.type === "disk") this.disks.add(mount.source);
    // Like the real one: its setup, then the step after it, before its agent would start; its commit guard asked right
    // before the agent starts (a lapsed launch stops the VM it made).
    await this.duringSetup?.(spec);
    await spec.afterSetup?.();
    if (spec.still && !spec.still()) { this.containers.get(spec.name)!.state = "stopped"; throw new Lapsed(`the agent of ${spec.name}`); }
  }

  async stopContainer(name: string): Promise<void> {
    this.calls.push(`stop ${name}`);
    this.containers.get(name)!.state = "stopped";
  }

  async startContainer(name: string, still?: CommitGuard): Promise<void> {
    this.calls.push(`start ${name}`);
    if (still && !still()) throw new Lapsed(`the agent of ${name}`);
    this.containers.get(name)!.state = "running";
  }

  /** Like the real one, refuses a VM that runs: its environment would not change before a restart. */
  async label(name: string, labels: Record<string, string>): Promise<void> {
    this.calls.push(`label ${name}`);
    Object.assign(this.containers.get(name)!.labels, labels);
  }

  async configureLaunch(name: string, { env, labels }: { env: Record<string, string>; labels: Record<string, string> }): Promise<void> {
    this.calls.push(`launch ${name}`);
    const container = this.containers.get(name)!;
    if (live(container.state)) throw new Error("stop the pet VM before changing its launch configuration");
    container.env = env;
    Object.assign(container.labels, labels);
  }

  /** Named disks, by name: they outlive the VMs that mount them. */
  disks = new Set<string>();

  async removeDisk(name: string): Promise<"removed" | "absent"> {
    this.calls.push(`rm disk ${name}`);
    return this.disks.delete(name) ? "removed" : "absent";
  }

  async removeContainer(name: string): Promise<void> {
    this.calls.push(`rm ${name}`);
    this.containers.delete(name);
  }

  /** Like the real one: removes it only if it is there with the labels expected. */
  async removeContainerIf(name: string, expected: Readonly<Record<string, string>>, still?: CommitGuard): Promise<"removed" | "absent" | "mismatch" | "replaced"> {
    const found = this.containers.get(name);
    if (!found) return "absent";
    if (Object.entries(expected).some(([key, value]) => found.labels[key] !== value)) return "mismatch";
    if (still && !still()) throw new Lapsed(`the removal of ${name}`);
    await this.removeContainer(name);
    return this.containers.has(name) ? Promise.reject(new Error("bot VM still there after its removal")) : "removed";
  }

  async isRunning(name: string): Promise<boolean> {
    return live(this.containers.get(name)?.state);
  }

  async listContainers(label: string): Promise<ContainerInfo[]> {
    const [key = "", value] = label.split("=");
    return [...this.containers]
      .filter(([, container]) => container.labels[key] === value)
      .map(([name, { state, labels }]) => ({ name, state, labels }));
  }

  /** Every exec, as `container: command args` (stdin after ` < `). */
  execs: string[] = [];
  /** The execs a stop's cancel spares (`lasting`), as in `execs`. */
  lastingExecs: string[] = [];
  /** The execs that ran on a lease's own signal (`exec`'s `signal`). */
  leasedExecs: string[] = [];

  async exec(container: string, command: string[], stdin?: string, _timeoutMs?: number, still?: () => boolean, options?: { lasting?: boolean; signal?: AbortSignal }): Promise<{ ok: boolean; output: string; fenced?: true }> {
    // Its guard asked right before it would run, as the runtime does: refused, nothing runs.
    if (still && !still()) return { ok: false, output: "", fenced: true };
    this.execs.push(`${container}: ${command.join(" ")}${stdin === undefined ? "" : ` < ${stdin}`}`);
    if (options?.lasting) this.lastingExecs.push(this.execs.at(-1)!);
    if (options?.signal) this.leasedExecs.push(this.execs.at(-1)!);
    return { ok: this.containers.has(container), output: command[0] === "tmux" && command[1] === "display-message" ? "0" : this.output(container) };
  }

  async attach(): Promise<number> {
    throw new Error("not in tests");
  }

  /** Named volumes: file path → content. */
  volumes = new Map<string, Record<string, string>>();
  /** Where its VMs' homes and workspaces' skills are on the host, as `mountedShares` says each VM mounts them. */
  homesDir = "/fake/homes";
  skillsDir = "/fake/skills";
  /** A VM's mounts as given here, instead of its own home and its workspace's skills. */
  mounts = new Map<string, { path: string; readOnly: boolean }[]>();

  /** What each VM mounts (msb's records): its own home (`<name>.home`) and its workspace's skills, unless `mounts` says. */
  mountedShares(): { shares: { path: string; readOnly: boolean; vm: string }[] } {
    return { shares: [...this.containers.keys()].flatMap((vm) => {
      const given = this.mounts.get(vm);
      if (given) return given.map((share) => ({ ...share, vm }));
      const house = /^household\.([^.]+)\./.exec(vm)?.[1];
      return [{ path: `${this.homesDir}/${vm}.home`, readOnly: false, vm }, ...(house ? [{ path: `${this.skillsDir}/${house}`, readOnly: false, vm }] : [])];
    }) };
  }

  /** Calls that fail, as a cancelled docker call would: `pause` after the container is paused. */
  fail = new Set<"pause" | "save" | "load" | "unpause">();

  async container(name: string): Promise<ContainerInfo | undefined> {
    const container = this.containers.get(name);
    return container && { name, state: container.state, labels: container.labels };
  }

  async pause(container: string): Promise<void> {
    this.calls.push(`pause ${container}`);
    this.containers.get(container)!.state = "paused";
    if (this.fail.has("pause")) throw new Error("cancelled");
  }

  async unpause(container: string): Promise<void> {
    this.calls.push(`unpause ${container}`);
    if (this.fail.has("unpause")) throw new Error("msb resume failed");
    const found = this.containers.get(container);
    if (found?.state === "paused") found.state = "running";
  }

  async volumeHasFiles(volume: string): Promise<boolean> {
    return Object.keys(this.volumes.get(volume) ?? {}).length > 0;
  }

  /** The "tar" is the volume's files as JSON. */
  async saveVolume(volume: string, file: string, _options?: { signal?: AbortSignal; maxBytes?: number }): Promise<void> {
    this.calls.push(`save ${volume}`);
    if (this.fail.has("save")) throw new Error("cancelled");
    writeFileSync(file, JSON.stringify(this.volumes.get(volume) ?? {}));
  }

  /** Like the real one, a failure leaves the old files. `_restore`: the restore it is part of (the real one names its stage for it). */
  async loadVolume(volume: string, file: string, _restore?: string): Promise<void> {
    this.calls.push(`load ${volume}`);
    if (this.fail.has("load")) throw new Error(`restoring volume ${volume} failed`);
    this.volumes.set(volume, JSON.parse(readFileSync(file, "utf8")));
  }
}
