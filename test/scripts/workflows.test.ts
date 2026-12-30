import { expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { parse } from "yaml";
import { relative } from "node:path";
import { knownAgents } from "../../src/app/agents";
import { harnessImages } from "../../src/app/harness-images";
import { bundledManifest, bundledPlugins } from "../../src/app/plugins";
import { LOCK_ASSET } from "../../src/app/agent-images";
import { releaseImageNames, releaseScoutImageNames } from "../../scripts/release-build-flags";
import { SCOUT_LOCK_ASSET } from "../../src/app/scout-images";
import { SCOUT_IMAGE_CONTEXT, SCOUT_PARENT_BUILD_ARG } from "../../scripts/check-repo-rules";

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
function evaluate(expression: string, context: { cancelled?: boolean; published?: string; scoutsPublished?: string; results: Record<string, string> }): boolean {
  const js = expression.trim().replace(/^\$\{\{\s*([\s\S]*?)\s*\}\}$/, "$1")
    .replace(/!cancelled\(\)/g, String(!context.cancelled))
    .replace(/needs\.check\.outputs\.scouts-published/g, JSON.stringify(context.scoutsPublished ?? ""))
    .replace(/needs\.check\.outputs\.published/g, JSON.stringify(context.published ?? ""))
    .replace(/needs\.([\w-]+)\.result/g, (_, job: string) => JSON.stringify(context.results[job] ?? "skipped"))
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
    // Only the build legs (the agents' and the scout images') get an OIDC token and may attest.
    const legs = name === "build" || name === "scout-build", merges = name === "merge" || name === "scout-merge";
    expect({ name, oidc: job.permissions?.["id-token"] ?? "none", attest: job.permissions?.attestations ?? "none" }).toEqual(legs ? { name, oidc: "write", attest: "write" } : { name, oidc: "none", attest: merges ? "none" : "read" });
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
  expect(check!.outputs).toEqual({ published: "${{ steps.published.outputs.published }}", "scouts-published": "${{ steps.scouts.outputs.scouts-published }}" });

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
  // check and lock read this run's leg digests and merged indexes from the same folder, the scout images' too.
  for (const job of [check!, lock!]) {
    expect(job.steps!.filter(uses("actions/download-artifact")).map((each) => each.with)).toEqual([
      { path: "digests", pattern: "digest-*", "merge-multiple": true },
      { path: "digests", pattern: "index-*", "merge-multiple": true },
      { path: "digests", pattern: "scout-digest-*", "merge-multiple": true },
      { path: "digests", pattern: "scout-index-*", "merge-multiple": true },
    ]);
  }

  expect(needs(lock!).sort()).toEqual(["check", "merge", "scout-merge"]);
  expect(runs(lock!)).toContain('bun scripts/image-lock.ts lock "$REGISTRY" "$TAG" "$COMMIT" release-images.json --digests digests "${released[@]}" $IMAGES');
  expect(step(lock!, uses("actions/upload-artifact")).with).toMatchObject({ name: "image-lock", path: LOCK_ASSET, overwrite: true });
});

test("images.yml: the lock runs after this run's merge, or with nothing built when check adopted every tag; never otherwise", () => {
  const { lock, build } = read("images.yml").yaml.jobs as Record<string, Job>;
  const runsLock = (context: Parameters<typeof evaluate>[1]) => evaluate(lock!.if!, { ...context, results: { "scout-merge": "success", ...context.results } });
  expect(runsLock({ published: "false", results: { check: "success", merge: "success" } })).toBe(true);
  expect(runsLock({ published: "true", results: { check: "success", merge: "skipped" } })).toBe(true);
  // A leg failed (the merge skipped), the merge failed, check failed, or the run was cancelled: no lock.
  expect(runsLock({ published: "false", results: { check: "success", merge: "skipped" } })).toBe(false);
  expect(runsLock({ published: "false", results: { check: "success", merge: "failure" } })).toBe(false);
  expect(runsLock({ published: "", results: { check: "failure", merge: "skipped" } })).toBe(false);
  expect(runsLock({ published: "true", results: { check: "failure", merge: "skipped" } })).toBe(false);
  expect(runsLock({ cancelled: true, published: "false", results: { check: "success", merge: "success" } })).toBe(false);
  // The scout images alike: their merge in this run, or every scout tag adopted by check; a failed scout leg or merge, no lock.
  expect(runsLock({ published: "true", scoutsPublished: "true", results: { check: "success", merge: "skipped", "scout-merge": "skipped" } })).toBe(true);
  expect(runsLock({ published: "true", scoutsPublished: "false", results: { check: "success", merge: "skipped", "scout-merge": "skipped" } })).toBe(false);
  expect(runsLock({ published: "false", results: { check: "success", merge: "success", "scout-merge": "failure" } })).toBe(false);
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
  expect(runs(jobs.binaries!)).toContain(`bun scripts/build-release.ts "$PLATFORM" --image-lock image-lock/release-images.json --scout-image-lock image-lock/${SCOUT_LOCK_ASSET}`);
  expect(jobs.binaries!.steps!.filter(uses("actions/download-artifact")).map((each) => each.with)).toEqual([{ name: "image-lock", path: "image-lock" }, { name: "scout-image-lock", path: "image-lock" }]);
  expect(needs(jobs.release!).sort()).toEqual(["binaries", "images"]);
  // The scout lock is published beside the image lock, as a file of its own, and listed in SHA256SUMS.
  expect(jobs.release!.steps!.filter(uses("actions/download-artifact")).map((each) => each.with)).toContainEqual({ name: "scout-image-lock", path: "dist" });
  expect(runs(jobs.release!)).toContain(`sha256sum household-*.tar.gz ${LOCK_ASSET} ${SCOUT_LOCK_ASSET} > SHA256SUMS`);
  expect(runs(jobs.release!)).toContain(`dist/${LOCK_ASSET} dist/${SCOUT_LOCK_ASSET} dist/SHA256SUMS`);
});

test("images.yml: each scout image is built after its parent, on the digest it verified, smoke-tested before it is attested, merged and locked apart", () => {
  const { yaml, text } = read("images.yml");
  const { check, merge, lock } = yaml.jobs as Record<string, Job>;
  const build = yaml.jobs["scout-build"]!, scoutMerge = yaml.jobs["scout-merge"]!;
  // The same agents, each with its scout image, in every place they are named; what the release embeds.
  const scouts = yaml.env!.SCOUT_IMAGES!.split(/\s+/);
  expect(scouts).toEqual(yaml.env!.IMAGES!.split(/\s+/).map((image) => image.replace("household-agent-", "household-scout-")));
  expect([...scouts].sort()).toEqual(releaseScoutImageNames().sort());
  for (const job of [build, scoutMerge]) expect(job.strategy!.matrix!.agent).toEqual(merge!.strategy!.matrix!.agent);
  expect(build.strategy!.matrix!.arch).toEqual(["amd64", "arm64"]);
  const include = build.strategy!.matrix!.include as { agent: string; "harness-files": string; "harness-version": string }[];
  expect(include.map((each) => each.agent).sort()).toEqual([...(merge!.strategy!.matrix!.agent as string[])].sort());
  for (const each of include) expect(each["harness-files"].split(" ").every((path) => path.startsWith("/"))).toBe(true);
  expect(runs(check!)).toContain('bun scripts/image-lock.ts scout-check "$REGISTRY" "$TAG" "$COMMIT" --digests digests "${released[@]}" $SCOUT_IMAGES');

  // After the agents' merge (or with every agent's tag adopted), unless every scout tag was adopted.
  expect(needs(build).sort()).toEqual(["check", "merge"]);
  const runsBuild = (context: Parameters<typeof evaluate>[1]) => evaluate(build.if!, context);
  expect(runsBuild({ published: "false", scoutsPublished: "false", results: { check: "success", merge: "success" } })).toBe(true);
  expect(runsBuild({ published: "true", scoutsPublished: "false", results: { check: "success", merge: "skipped" } })).toBe(true);
  expect(runsBuild({ published: "true", scoutsPublished: "true", results: { check: "success", merge: "skipped" } })).toBe(false);
  expect(runsBuild({ published: "false", scoutsPublished: "false", results: { check: "success", merge: "failure" } })).toBe(false);
  expect(runsBuild({ published: "false", scoutsPublished: "false", results: { check: "success", merge: "skipped" } })).toBe(false);
  expect(runsBuild({ cancelled: true, published: "false", scoutsPublished: "false", results: { check: "success", merge: "success" } })).toBe(false);

  // The parent: the agent's image for this arch as this run merged it, verified; the only thing passed as AGENT_IMAGE.
  const parent = step(build, (each) => each.id === "parent");
  expect(parent.run).toContain('bun scripts/image-lock.ts parent "$REGISTRY" "$TAG" "$COMMIT" "$PARENT" "$ARCH" --digests digests "${merged[@]}"');
  expect(build.env).toMatchObject({ IMAGE: "household-scout-${{ matrix.agent }}", PARENT: "household-agent-${{ matrix.agent }}" });
  expect(build.steps!.filter(uses("actions/download-artifact")).map((each) => each.with)).toEqual([
    { path: "digests", pattern: "digest-${{ matrix.agent }}-*", "merge-multiple": true },
    { path: "digests", pattern: "index-${{ matrix.agent }}", "merge-multiple": true },
    { path: "digests", pattern: "scout-digest-${{ matrix.agent }}-${{ matrix.arch }}", "merge-multiple": true },
  ]);
  // When this run merged the agent's image, the parent step requires all its digests (a lost artifact is no absence).
  expect(parent.env).toEqual({ GH_TOKEN: "${{ github.token }}", MERGED: "${{ needs.merge.result == 'success' }}" });
  expect(parent.run).toContain('if [ "$MERGED" = true ]; then merged=(--merged); fi');
  const leg = step(build, (each) => each.id === "leg");
  expect(leg.run).toBe('bun scripts/image-lock.ts leg "$REGISTRY" "$TAG" "$COMMIT" "$IMAGE" "$ARCH" --digests digests --parent "$PARENT_REF"');
  expect(leg.env).toEqual({ GH_TOKEN: "${{ github.token }}", PARENT_REF: "${{ steps.parent.outputs.ref }}" });
  const push = step(build, uses("docker/build-push-action"));
  expect(push.if).toBe("steps.leg.outputs.skip != 'true'");
  expect(push.with!.context).toBe(SCOUT_IMAGE_CONTEXT);
  expect(push.with!["build-args"]).toBe(SCOUT_PARENT_BUILD_ARG);
  expect(text.split("\n").filter((line) => line.includes("AGENT_IMAGE=")).map((line) => line.trim())).toEqual([`build-args: ${SCOUT_PARENT_BUILD_ARG}`]);
  expect(push.with!.provenance).toBe(false);
  expect(push.with!.tags).toBe("${{ env.REGISTRY }}/${{ env.IMAGE }}:${{ env.TAG }}-${{ matrix.arch }}");
  expect(String(push.with!.labels)).toContain("org.opencontainers.image.revision=${{ env.COMMIT }}");

  // The pushed (or kept) digest is smoke-tested before it is handed on and attested: one that fails is never adopted.
  const smoke = step(build, (each) => each.run?.startsWith("bun scripts/scout-image.ts smoke") === true);
  expect(smoke.run).toBe('bun scripts/scout-image.ts smoke "$SCOUT_REF" "$PARENT_REF" --harness-files "$HARNESS_FILES" --harness-version "$HARNESS_VERSION"');
  expect(smoke.env).toEqual({ SCOUT_REF: "${{ env.REGISTRY }}/${{ env.IMAGE }}@${{ steps.build.outputs.digest || steps.leg.outputs.digest }}", PARENT_REF: "${{ steps.parent.outputs.ref }}", HARNESS_FILES: "${{ matrix.harness-files }}", HARNESS_VERSION: "${{ matrix.harness-version }}" });
  expect(smoke.if).toBeUndefined();
  const upload = step(build, uses("actions/upload-artifact"));
  expect(upload.with).toMatchObject({ name: "scout-digest-${{ matrix.agent }}-${{ matrix.arch }}", path: "pushed/", overwrite: true });
  const attest = step(build, uses("actions/attest-build-provenance"));
  expect(attest.with).toEqual({ "subject-name": "${{ env.REGISTRY }}/${{ env.IMAGE }}", "subject-digest": "${{ steps.build.outputs.digest || steps.leg.outputs.digest }}", "push-to-registry": true, "create-storage-record": false });
  const order = [parent, leg, push, smoke, upload, attest].map((each) => build.steps!.indexOf(each));
  expect(order).toEqual([...order].sort((a, b) => a - b));

  // Merged as the agents' are, under artifact names of their own; whenever its legs ran, the agents' merge run or skipped.
  expect(needs(scoutMerge).sort()).toEqual(["check", "scout-build"]);
  const runsMerge = (results: Record<string, string>, cancelled = false) => evaluate(scoutMerge.if!, { cancelled, results });
  expect(runsMerge({ check: "success", merge: "skipped", "scout-build": "success" })).toBe(true);
  expect(runsMerge({ check: "success", merge: "success", "scout-build": "success" })).toBe(true);
  expect(runsMerge({ check: "success", "scout-build": "skipped" })).toBe(false);
  expect(runsMerge({ check: "success", "scout-build": "failure" })).toBe(false);
  expect(runsMerge({ check: "success", "scout-build": "success" }, true)).toBe(false);
  expect(scoutMerge.env).toEqual({ IMAGE: "household-scout-${{ matrix.agent }}" });
  expect(step(scoutMerge, uses("actions/download-artifact")).with).toEqual({ path: "digests", pattern: "scout-digest-${{ matrix.agent }}-*", "merge-multiple": true });
  expect(runs(scoutMerge)).toContain('bun scripts/image-lock.ts merged "$REGISTRY" "$TAG" "$IMAGE" --digests digests');
  expect(step(scoutMerge, (each) => each.run?.includes("imagetools create") === true).if).toBe("steps.merged.outputs.exists != 'true'");
  expect(step(scoutMerge, uses("actions/upload-artifact")).with).toMatchObject({ name: "scout-index-${{ matrix.agent }}", path: "merged/" });

  // The scout lock: on the image lock this job just wrote, a file and an artifact of its own.
  expect(runs(lock!)).toContain(`bun scripts/image-lock.ts scout-lock "$REGISTRY" "$TAG" "$COMMIT" ${SCOUT_LOCK_ASSET} --lock ${LOCK_ASSET} --digests digests "\${released[@]}" $SCOUT_IMAGES`);
  expect(runs(lock!).indexOf("scout-lock")).toBeGreaterThan(runs(lock!).indexOf("image-lock.ts lock"));
  expect(lock!.steps!.filter(uses("actions/upload-artifact")).map((each) => each.with)).toEqual([
    { name: "image-lock", path: LOCK_ASSET, "if-no-files-found": "error", overwrite: true },
    { name: "scout-image-lock", path: SCOUT_LOCK_ASSET, "if-no-files-found": "error", overwrite: true },
  ]);
  // A dispatch on a released tag compares with its published locks, both, checked: only "not there" is absence.
  for (const job of [check!, lock!]) {
    const released = step(job, (each) => each.name === "The release's lock, for a dispatch on a released tag");
    expect(released.run).toBe('bun scripts/image-lock.ts released "$TAG" released');
    expect(released.env).toEqual({ GH_TOKEN: "${{ github.token }}" });
  }
  // No download may fail quietly: optional artifacts go by pattern (none found is no error), never continue-on-error.
  expect(text).not.toContain("continue-on-error");
  expect(text).not.toContain("|| echo");
  // The locks require this run's digests of each family its merge made.
  const lockSteps = lock!.steps!.filter((each) => each.run?.includes("image-lock.ts lock") || each.run?.includes("image-lock.ts scout-lock"));
  expect(lockSteps.map((each) => each.env?.MERGED)).toEqual(["${{ needs.merge.result == 'success' }}", "${{ needs.scout-merge.result == 'success' }}"]);
  for (const each of lockSteps) expect(each.run).toContain('if [ "$MERGED" = true ]; then released+=(--merged); fi');
});
