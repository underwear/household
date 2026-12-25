import { expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { parse } from "yaml";
import { knownAgents } from "../../src/app/agents";
import { agentImage } from "../../src/app/pet-plane";
import { LOCK_ASSET } from "../../src/app/agent-images";

const WORKFLOWS = join(import.meta.dir, "../../.github/workflows");
type Step = { uses?: string; run?: string; with?: Record<string, unknown>; if?: string; id?: string };
type Job = { needs?: string | string[]; if?: string; outputs?: Record<string, string>; strategy?: { matrix?: Record<string, unknown> }; steps?: Step[]; uses?: string; with?: Record<string, unknown> };
type Workflow = { env?: Record<string, string>; jobs: Record<string, Job> };
const read = (file: string) => ({ text: readFileSync(join(WORKFLOWS, file), "utf8"), yaml: parse(readFileSync(join(WORKFLOWS, file), "utf8")) as Workflow });
const needs = (job: Job) => (typeof job.needs === "string" ? [job.needs] : job.needs ?? []);
const runs = (job: Job) => (job.steps ?? []).map((step) => step.run ?? "").join("\n");

test("every action in every workflow is pinned by commit, with its version said; only the repository's own workflows go by path", () => {
  const files = readdirSync(WORKFLOWS).filter((file) => /\.ya?ml$/.test(file));
  expect(files.length).toBeGreaterThan(0);
  for (const file of files) {
    const lines = read(file).text.split("\n").filter((line) => /^\s*-?\s*uses:/.test(line));
    for (const line of lines) {
      const ref = /uses:\s*(\S+)/.exec(line)![1]!;
      if (ref.startsWith("./")) continue;
      expect({ file, line: line.trim(), pinned: /^[\w.-]+\/[\w.-]+(\/[\w./-]+)?@[0-9a-f]{40} # v\d+\.\d+\.\d+$/.test(line.trim().replace(/^-\s*/, "").replace(/^uses:\s*/, "")) }).toEqual({ file, line: line.trim(), pinned: true });
    }
  }
});

test("no matrix job declares outputs: its legs would overwrite each other's", () => {
  for (const file of readdirSync(WORKFLOWS).filter((each) => /\.ya?ml$/.test(each))) {
    for (const [name, job] of Object.entries(read(file).yaml.jobs)) expect({ file, name, outputs: job.strategy?.matrix ? job.outputs : undefined }).toEqual({ file, name, outputs: undefined });
  }
});

test("images.yml: an existing tag is checked before anything is pushed; the legs pass their digests on as artifacts; the lock comes last", () => {
  const { yaml } = read("images.yml");
  const { check, build, merge, lock } = yaml.jobs as Record<string, Job>;
  // The images it builds and locks are the harnesses Household knows, in each place they are named.
  const images = [...knownAgents().values()].map(agentImage).sort();
  expect(yaml.env!.IMAGES!.split(/\s+/).sort()).toEqual(images);
  for (const job of [build!, merge!]) expect((job.strategy!.matrix!.agent as string[]).map((agent) => `household-agent-${agent}`).sort()).toEqual(images);
  expect(runs(check!)).toContain('bun scripts/image-lock.ts check "$REGISTRY" "${{ inputs.tag }}" "${{ steps.revision.outputs.revision }}" $IMAGES');
  expect(check!.outputs).toEqual({ published: "${{ steps.published.outputs.published }}", revision: "${{ steps.revision.outputs.revision }}" });
  expect(needs(build!)).toEqual(["check"]);
  expect(build!.if).toBe("needs.check.outputs.published != 'true'");
  const push = build!.steps!.find((step) => step.uses?.startsWith("docker/build-push-action@"))!;
  expect(push.id).toBe("build");
  expect(push.with!.provenance).toBe(false);
  expect(String(push.with!.labels)).toContain("org.opencontainers.image.revision=${{ needs.check.outputs.revision }}");
  expect(runs(build!)).toContain("${{ steps.build.outputs.digest }}");
  expect(build!.steps!.find((step) => step.uses?.startsWith("actions/upload-artifact@"))!.with!.name).toBe("digest-${{ matrix.agent }}-${{ matrix.arch }}");
  expect(needs(merge!).sort()).toEqual(["build", "check"]);
  // The index is made of the digests the legs pushed, not of their tags.
  expect(runs(merge!)).toContain('docker buildx imagetools create --tag "$repository:${{ inputs.tag }}" "$repository@$amd64" "$repository@$arm64"');
  expect(needs(lock!).sort()).toEqual(["check", "merge"]);
  expect(runs(lock!)).toContain('bun scripts/image-lock.ts lock "$REGISTRY" "${{ inputs.tag }}" "${{ needs.check.outputs.revision }}" release-images.json');
  expect(lock!.steps!.find((step) => step.uses?.startsWith("actions/upload-artifact@"))!.with).toMatchObject({ name: "image-lock", path: LOCK_ASSET });
});

test("release.yml: the binaries wait for the images and embed their lock; the release publishes it, in SHA256SUMS", () => {
  const { jobs } = read("release.yml").yaml;
  expect(jobs.images!.uses).toBe("./.github/workflows/images.yml");
  expect(needs(jobs.binaries!)).toContain("images");
  const download = jobs.binaries!.steps!.find((step) => step.uses?.startsWith("actions/download-artifact@"))!;
  expect(download.with).toMatchObject({ name: "image-lock", path: "image-lock" });
  expect(runs(jobs.binaries!)).toContain("bun scripts/build-release.ts ${{ matrix.platform }} --image-lock image-lock/release-images.json");
  expect(needs(jobs.release!).sort()).toEqual(["binaries", "images"]);
  expect(runs(jobs.release!)).toContain(`sha256sum household-*.tar.gz ${LOCK_ASSET} > SHA256SUMS`);
  expect(runs(jobs.release!)).toContain(`dist/${LOCK_ASSET} dist/SHA256SUMS`);
});
