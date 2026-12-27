import { join } from "node:path";
import { HostNetworkPlane, type HostNetworkPlaneOptions } from "../../src/app/host-network-plane";
import { PetPlane } from "../../src/app/pet-plane";
import type { HouseSkills } from "../../src/infra/house-skills";
import { Revocations } from "../../src/app/revocations";
import type { Paths } from "../../src/infra/paths";
import { PetTokenRegistry } from "../../src/infra/pet-token-registry";
import type { FakeRuntime } from "./fake-runtime";

/** What `runtimeServices` gives the daemon, over a fake VM runtime: the real host gateway, on free ports. */
/** `skills`: the workspaces' shared skills, as `runtimeServices` gives them (a VM whose harness has a skills directory gets the skills mounts then). */
/** `upstream`: a local upstream standing in for public hosts (its DNS, its CA, where requests go), for a request through the real gateway. */
export function testServices(paths: Paths, runtime: FakeRuntime, readyTimeoutMs = 50, skills?: HouseSkills, upstream?: Pick<HostNetworkPlaneOptions, "resolve" | "upstreamCa" | "upstreamAt">) {
  const file = join(paths.stateDir, "pet-tokens.json");
  let tokens = new PetTokenRegistry(file);
  /** A fresh gateway on the same tokens (a second daemon's, say). */
  /** Who has lost access now, as `runtimeServices` shares it between the gateway and the daemon. */
  const revocations = new Revocations();
  /** The gateway on free ports, or on the instance's own (`gatewayPorts`, as `runtimeServices` gives them) when given. */
  const network = (ports?: { proxy: number; relay: number }) => new HostNetworkPlane({ tlsDir: paths.tlsDir, gatewaySecretsDir: paths.gatewaySecretsDir, tokens, guestHost: "127.0.0.1", proxyPort: ports?.proxy ?? 0, relayPort: ports?.relay ?? 0, gate: revocations, ...upstream });
  const transport = { host: "127.0.0.1", proxyPort: 3128, relayPort: 8080, tokenFor: (pet: { house: string; pet: string }) => tokens.tokenFor(pet) };
  return {
    runtime, network, revocations, petTokens: () => tokens.values(), pets: new PetPlane(runtime, "/ca.crt", "test", readyTimeoutMs, transport, skills),
    get tokens() { return tokens; },
    /** Reads the registry's file again, as a new daemon process does (the next `network()` and VM launches use it). */
    reopenTokens: () => { tokens = new PetTokenRegistry(file); },
  };
}
