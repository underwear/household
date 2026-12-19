import { HouseholdError } from "../core/errors";
import { redactValues } from "../core/redact";
import type { CapabilityDefinition } from "../core/scouts";
import type { KeyValueStore } from "../infra/sqlite-store";

/** A disposable VM with one capability installed, as its setup left it. */
export interface ProbeVm {
  /** The setup's outcome (its install script, as root) and the tail of its log. */
  result(): Promise<{ ok: boolean; output: string }>;
  close(): Promise<void>;
}
export interface CapabilityTestResult { at: number; ok: boolean; seconds: number; output: string }

/**
 * Where a test's result is kept (v2): its output masked when it was kept, against the values of that moment, so a
 * value rotated or removed since is masked all the same. The v1 results from before are removed by a state
 * migration (`dropUnmaskedTestLogs`), not hidden on read: they stayed in the database and its backups otherwise.
 */
const resultKey = (house: string, name: string) => `capabilities.tests.v2.${house}.${name}`;

/**
 * "Test install": a VM that has only this capability (its install script, network and keys), started, judged by its
 * setup, then removed. Nothing of it is kept but the outcome and the log's tail.
 */
export class CapabilityTests {
  private readonly running = new Set<string>();
  constructor(private readonly deps: {
    store: KeyValueStore;
    launch(house: string, capability: CapabilityDefinition): Promise<ProbeVm>;
    /**
     * The secret values a test's output must never show (its capability's keys, every stored credential, as the
     * config has them now): masked, as they are and encoded (`redactValues`), before the output is kept or returned.
     */
    secrets(house: string, capability: string): readonly string[];
    now?: () => number;
  }) {}

  last(house: string, name: string): CapabilityTestResult | undefined {
    const raw = this.deps.store.get(resultKey(house, name));
    return raw ? JSON.parse(raw) as CapabilityTestResult : undefined;
  }
  busy(house: string, name: string) { return this.running.has(`${house}/${name}`); }

  async run(house: string, capability: CapabilityDefinition): Promise<CapabilityTestResult> {
    const key = `${house}/${capability.name}`;
    if (this.running.has(key)) throw new HouseholdError("A test of this capability is already running");
    this.running.add(key);
    const now = this.deps.now ?? Date.now;
    const started = now();
    let vm: ProbeVm | undefined;
    try {
      let result: { ok: boolean; output: string };
      try {
        vm = await this.deps.launch(house, capability);
        result = await vm.result();
      } catch (error) {
        // Household's own words only; any other error's text may quote what it handled.
        result = { ok: false, output: error instanceof HouseholdError ? error.message : "The test VM did not start" };
      }
      // Masked before the tail is cut: a value cut in half by the cut would no longer match.
      // At any length: a 1- or 2-character secret is masked too (a garbled log is the price of a value that short).
      const output = redactValues(result.output, this.deps.secrets(house, capability.name), "[masked]", 1).slice(-16_384);
      const saved: CapabilityTestResult = { at: now(), ok: result.ok, seconds: Math.round((now() - started) / 1000), output };
      this.deps.store.set(resultKey(house, capability.name), JSON.stringify(saved));
      return saved;
    } finally {
      await vm?.close().catch(() => {});
      this.running.delete(key);
    }
  }
  forget(house: string, name: string) { this.deps.store.delete(resultKey(house, name)); }
}
