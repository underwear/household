import { expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { parse } from "yaml";
import { relative } from "node:path";
import { knownAgents } from "../../src/app/agents";
import { harnessImages } from "../../src/app/harness-images";
import { bundledManifest, bundledPlugins } from "../../src/app/plugins";
import { LOCK_ASSET } from "../../src/app/agent-images";
import { releaseImageNames } from "../../scripts/release-build-flags";

const WORKFLOWS = join(import.meta.dir, "../../.github/workflows");
type Step = { name?: string; uses?: string; run?: string; with?: Record<string, unknown>; env?: Record<string, string>; if?: string; id?: string; "continue-on-error"?: boolean };
type Job = { needs?: string | string[]; if?: string; outputs?: Record<string, string>; permissions?: Record<string, string>; env?: Record<string, string>; strategy?: { matrix?: Record<string, unknown> }; steps?: Step[]; uses?: string; with?: Record<string, unknown> };
type Workflow = { on: Record<string, { inputs?: Record<string, { required?: boolean }> }>; permissions?: Record<string, string>; env?: Record<string, string>; jobs: Record<string, Job> };
const FILES = readdirSync(WORKFLOWS).filter((file) => /\.ya?ml$/.test(file));
const read = (file: string) => ({ text: readFileSync(join(WORKFLOWS, file), "utf8"), yaml: parse(readFileSync(join(WORKFLOWS, file), "utf8")) as Workflow });
const needs = (job: Job) => (typeof job.needs === "string" ? [job.needs] : job.needs ?? []);
const runs = (job: Job) => (job.steps ?? []).map((step) => step.run ?? "").join("\n");
const step = (job: Job, match: (step: Step) => boolean) => { const found = job.steps!.find(match); expect(found).toBeDefined(); return found!; };
const uses = (prefix: string) => (each: Step) => each.uses?.startsWith(`${prefix}@`) === true;

/**
 * A job's `if:` as GitHub evaluates it, for the expressions these workflows use: `!cancelled()`, `needs.<job>.result`,
 * `needs.check.outputs.published`, string literals, `==`, `!=`, `&&`, `||` and parentheses.
 */
function evaluate(expression: string, context: { cancelled?: boolean; published?: string; results: Record<string, string> }): boolean {
  const js = expression.trim().replace(/^\$\{\{\s*([\s\S]*?)\s*\}\}$/, "$1")
    .replace(/!cancelled\(\)/g, String(!context.cancelled))
    .replace(/needs\.check\.outputs\.published/g, JSON.stringify(context.published ?? ""))
    .replace(/needs\.(\w+)\.result/g, (_, job: string) => JSON.stringify(context.results[job] ?? "skipped"))
    .replace(/'([^']*)'/g, (_, text: string) => JSON.stringify(text))
    .replace(/([!=])=/g, "$1==");
  expect(js).toMatch(/^[\s()!&|"a-z=]*$/);
  return new Function(`return (${js});`)() as boolean;
}

test("every action in every workflow is pinned by commit, with its version said; only the repository's own workflows go by path", () => {
  expect(FILES.length).toBeGreaterThan(0);
  for (const file of FILES) {
    for (const line of read(file).text.split("\n").filter((each) => /^\s*-?\s*uses:/.test(each))) {
      const ref = /uses:\s*(\S+)/.exec(line)![1]!;
      if (ref.startsWith("./")) continue;
      expect({ file, line: line.trim(), pinned: /^[\w.-]+\/[\w.-]+(\/[\w./-]+)?@[0-9a-f]{40} # v\d+\.\d+\.\d+$/.test(line.trim().replace(/^-\s*/, "").replace(/^uses:\s*/, "")) }).toEqual({ file, line: line.trim(), pinned: true });
    }
  }
});

test("no matrix job declares outputs (its legs would overwrite each other's), and no script expands an expression (inputs go through the environment)", () => {
  for (const file of FILES) {
    for (const [name, job] of Object.entries(read(file).yaml.jobs)) {
      expect({ file, name, outputs: job.strategy?.matrix ? job.outputs : undefined }).toEqual({ file, name, outputs: undefined });
      for (const each of job.steps ?? []) expect({ file, name, run: each.run?.includes("${{") ? each.run : undefined }).toEqual({ file, name, run: undefined });
    }
  }
});

test("images.yml: the tag and commit checked first; the commit checked out without credentials; buildx and BuildKit pinned; nothing by default may write", () => {
  const { yaml } = read("images.yml");
  expect(yaml.permissions).toEqual({});
  // The commit is the run's own: GitHub names it as every attestation's source, so nothing else is built from.
  expect(Object.keys(yaml.on.workflow_call!.inputs!)).toEqual(["tag"]);
  expect(Object.keys(yaml.on.workflow_dispatch!.inputs!)).toEqual(["tag"]);
  expect(yaml.env!.TAG).toBe("${{ inputs.tag }}");
  expect(yaml.env!.COMMIT).toBe("${{ github.sha }}");
  expect(yaml.env!.BUILDX_VERSION).toMatch(/^v\d+\.\d+\.\d+$/);
  expect(yaml.env!.BUILDKIT_IMAGE).toMatch(/^moby\/buildkit:v\d+\.\d+\.\d+@sha256:[0-9a-f]{64}$/);
  const check = yaml.jobs.check!;
  expect(check.steps![0]!.run).toContain('[[ "$TAG" =~ ^v[0-9]+\\.[0-9]+\\.[0-9]+$ ]]');
  expect(runs(check)).toContain('tagged=$(git rev-parse "refs/tags/$TAG^{commit}")');
  expect(runs(check)).toContain('if [ "$tagged" != "$COMMIT" ]');
  for (const [name, job] of Object.entries(yaml.jobs)) {
    for (const each of (job.steps ?? []).filter(uses("actions/checkout"))) expect({ name, with: each.with }).toEqual({ name, with: { ref: "${{ env.COMMIT }}", "persist-credentials": false } });
    for (const each of (job.steps ?? []).filter(uses("docker/setup-buildx-action"))) expect({ name, with: each.with }).toEqual({ name, with: { version: "${{ env.BUILDX_VERSION }}", "driver-opts": "image=${{ env.BUILDKIT_IMAGE }}" } });
    // Only the build legs get an OIDC token and may attest.
    expect({ name, oidc: job.permissions?.["id-token"] ?? "none", attest: job.permissions?.attestations ?? "none" }).toEqual(name === "build" ? { name, oidc: "write", attest: "write" } : { name, oidc: "none", attest: name === "merge" ? "none" : "read" });
  }
  expect(check.permissions).toEqual({ contents: "read", packages: "read", attestations: "read" });
  expect(yaml.jobs.lock!.permissions).toEqual({ contents: "read", packages: "read", attestations: "read" });
});

test("images.yml: an existing tag is adopted only through image-lock.ts; legs keep only their own pushes, attest, and hand their digests on; the merge keeps only this run's legs", () => {
  const { yaml } = read("images.yml");
  const { check, build, merge, lock } = yaml.jobs as Record<string, Job>;
  // The images it builds and locks are the harnesses Household knows (core's and every bundled harness plugin's, on or
  // off), in each place they are named; each built from the folder a checkout builds it from.
  const harnesses = harnessImages(knownAgents().values(), bundledPlugins(), bundledManifest);
  const images = harnesses.map((each) => each.image).sort();
  expect(images).toEqual(["household-agent-claude-code-tmux", "household-agent-codex-app-server"]);
  expect(yaml.env!.IMAGES!.split(/\s+/).sort()).toEqual(images);
  // The release's lock is checked against the same list (scripts/build-release.ts).
  expect(releaseImageNames().sort()).toEqual(yaml.env!.IMAGES!.split(/\s+/).sort());
  for (const job of [build!, merge!]) expect((job.strategy!.matrix!.agent as string[]).map((agent) => `household-agent-${agent}`).sort()).toEqual(images);
  const contexts = (build!.strategy!.matrix!.include as { agent: string; context: string }[]).map(({ agent, context }) => [`household-agent-${agent}`, context]);
  expect(Object.fromEntries(contexts)).toEqual(Object.fromEntries(harnesses.map((each) => [each.image, relative(join(import.meta.dir, "../.."), each.context!)])));
  expect(Object.fromEntries(contexts)["household-agent-claude-code-tmux"]).toBe("src/plugins/claude-code/image");
  expect(runs(check!)).toContain('bun scripts/image-lock.ts check "$REGISTRY" "$TAG" "$COMMIT" --digests digests "${released[@]}" $IMAGES');
  expect(step(check!, (each) => each.name === "The release's lock, for a dispatch on a released tag").if).toBe("github.event_name == 'workflow_dispatch'");
  expect(check!.outputs).toEqual({ published: "${{ steps.published.outputs.published }}" });

  expect(needs(build!)).toEqual(["check"]);
  expect(build!.if).toBe("needs.check.outputs.published != 'true'");
  const leg = step(build!, (each) => each.id === "leg");
  expect(leg.run).toContain('bun scripts/image-lock.ts leg "$REGISTRY" "$TAG" "$COMMIT" "$IMAGE" "$ARCH" --digests digests');
  expect(leg.env).toEqual({ GH_TOKEN: "${{ github.token }}" });
  const push = step(build!, uses("docker/build-push-action"));
  expect(push.if).toBe("steps.leg.outputs.skip != 'true'");
  expect(push.with!.context).toBe("${{ matrix.context }}");
  expect(push.with!.provenance).toBe(false);
  expect(String(push.with!.labels)).toContain("org.opencontainers.image.revision=${{ env.COMMIT }}");
  const attest = step(build!, uses("actions/attest-build-provenance"));
  expect(attest.with).toEqual({ "subject-name": "${{ env.REGISTRY }}/${{ env.IMAGE }}", "subject-digest": "${{ steps.build.outputs.digest || steps.leg.outputs.digest }}", "push-to-registry": true, "create-storage-record": false });
  const upload = step(build!, uses("actions/upload-artifact"));
  expect(upload.with).toMatchObject({ name: "digest-${{ matrix.agent }}-${{ matrix.arch }}", overwrite: true });
  // Built or kept, each leg hands its digest on, so the merge and the lock agree with this run's legs, a half-kept run too.
  expect(upload.if).toBeUndefined();
  const handed = step(build!, (each) => each.name === "The digest of this leg");
  expect(handed.if).toBeUndefined();
  expect(handed.env).toEqual({ DIGEST: "${{ steps.build.outputs.digest || steps.leg.outputs.digest }}" });
  // The digest is handed on before the attestation, so a rerun after a failed attestation keeps the leg and attests it.
  expect(build!.steps!.indexOf(upload)).toBeLessThan(build!.steps!.indexOf(attest));

  expect(needs(merge!).sort()).toEqual(["build", "check"]);
  expect(runs(merge!)).toContain('bun scripts/image-lock.ts merged "$REGISTRY" "$TAG" "$IMAGE" --digests digests');
  const create = step(merge!, (each) => each.run?.includes("imagetools create") === true);
  expect(create.if).toBe("steps.merged.outputs.exists != 'true'");
  expect(create.run).toContain('docker buildx imagetools create --tag "$repository:$TAG" "$repository@$amd64" "$repository@$arm64"');
  // The index it made or kept is handed on, after the merge, for lock to require.
  const index = step(merge!, (each) => each.id === "index");
  expect(index.run).toBe('bun scripts/image-lock.ts merged "$REGISTRY" "$TAG" "$IMAGE" --digests digests');
  expect(merge!.steps!.indexOf(index)).toBeGreaterThan(merge!.steps!.indexOf(create));
  expect(runs(merge!)).toContain('printf \'%s\\n\' "$INDEX" > "merged/$IMAGE-index"');
  expect(step(merge!, uses("actions/upload-artifact")).with).toMatchObject({ name: "index-${{ matrix.agent }}", path: "merged/", overwrite: true });
  // check and lock read this run's leg digests and merged indexes from the same folder.
  for (const job of [check!, lock!]) {
    expect(job.steps!.filter(uses("actions/download-artifact")).map((each) => each.with)).toEqual([
      { path: "digests", pattern: "digest-*", "merge-multiple": true },
      { path: "digests", pattern: "index-*", "merge-multiple": true },
    ]);
  }

  expect(needs(lock!).sort()).toEqual(["check", "merge"]);
  expect(runs(lock!)).toContain('bun scripts/image-lock.ts lock "$REGISTRY" "$TAG" "$COMMIT" release-images.json --digests digests "${released[@]}" $IMAGES');
  expect(step(lock!, uses("actions/upload-artifact")).with).toMatchObject({ name: "image-lock", path: LOCK_ASSET, overwrite: true });
});

test("images.yml: the lock runs after this run's merge, or with nothing built when check adopted every tag; never otherwise", () => {
  const { lock, build } = read("images.yml").yaml.jobs as Record<string, Job>;
  const runsLock = (context: Parameters<typeof evaluate>[1]) => evaluate(lock!.if!, context);
  expect(runsLock({ published: "false", results: { check: "success", merge: "success" } })).toBe(true);
  expect(runsLock({ published: "true", results: { check: "success", merge: "skipped" } })).toBe(true);
  // A leg failed (the merge skipped), the merge failed, check failed, or the run was cancelled: no lock.
  expect(runsLock({ published: "false", results: { check: "success", merge: "skipped" } })).toBe(false);
  expect(runsLock({ published: "false", results: { check: "success", merge: "failure" } })).toBe(false);
  expect(runsLock({ published: "", results: { check: "failure", merge: "skipped" } })).toBe(false);
  expect(runsLock({ published: "true", results: { check: "failure", merge: "skipped" } })).toBe(false);
  expect(runsLock({ cancelled: true, published: "false", results: { check: "success", merge: "success" } })).toBe(false);
  expect(evaluate(build!.if!, { published: "true", results: {} })).toBe(false);
  expect(evaluate(build!.if!, { published: "false", results: {} })).toBe(true);
});

test("release.yml: the images get the tag and may attest; the binaries wait for them and embed their lock; the release publishes it, in SHA256SUMS", () => {
  const { jobs } = read("release.yml").yaml;
  expect(jobs.images!.uses).toBe("./.github/workflows/images.yml");
  expect(jobs.images!.with).toEqual({ tag: "${{ github.ref_name }}" });
  expect(jobs.images!.permissions).toEqual({ contents: "read", packages: "write", "id-token": "write", attestations: "write" });
  expect(needs(jobs.binaries!)).toContain("images");
  expect(step(jobs.binaries!, uses("actions/download-artifact")).with).toMatchObject({ name: "image-lock", path: "image-lock" });
  expect(runs(jobs.binaries!)).toContain('bun scripts/build-release.ts "$PLATFORM" --image-lock image-lock/release-images.json');
  expect(needs(jobs.release!).sort()).toEqual(["binaries", "images"]);
  expect(runs(jobs.release!)).toContain(`sha256sum household-*.tar.gz ${LOCK_ASSET} > SHA256SUMS`);
  expect(runs(jobs.release!)).toContain(`dist/${LOCK_ASSET} dist/SHA256SUMS`);
});
