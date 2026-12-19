import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { AMBIGUOUS_PLACEMENT, PET_TOKEN_HEADER, type Caller } from "../../src/core/egress";
import { hashPetToken, PetTokenRegistry, petTokenFrom } from "../../src/infra/pet-token-registry";
import { identifyPet, type GatewayPolicy } from "../../src/infra/gateway-policy";

const roots: string[] = [];
const temp = () => { const root = mkdtempSync(join(tmpdir(), "household-pet-token-")); roots.push(root); return root; };
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });
const a = { house: "work", pet: "alice" }, b = { house: "work", pet: "bob" };
const caller = (headers: Record<string, string> = {}, source = "192.0.2.10"): Caller => ({ source, header: name => headers[name] });
const basic = (token: string) => `Basic ${Buffer.from(`household:${token}`).toString("base64")}`;

test("capabilities persist privately, policy carries digests, removed identities cannot regain an old capability", () => {
  const file = join(temp(), "pet-tokens.json"), registry = new PetTokenRegistry(file);
  const token = registry.tokenFor(a), other = registry.tokenFor(b);
  expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/);
  expect(other).not.toBe(token);
  expect(statSync(file).mode & 0o777).toBe(0o600);
  expect(new PetTokenRegistry(file).tokenFor(a)).toBe(token);
  expect(registry.entries([a, b])).toEqual([{ ...a, sha256: hashPetToken(token) }, { ...b, sha256: hashPetToken(other) }]);
  expect(JSON.stringify(registry.entries([a]))).not.toContain(token);
  expect(readFileSync(file, "utf8")).not.toContain(other);
  expect(registry.tokenFor(b)).not.toBe(other);
});

test("same-source callers are distinguished by token; absence, invalid, removed and conflicting credentials fail closed", () => {
  const registry = new PetTokenRegistry(join(temp(), "tokens"));
  const first = registry.tokenFor(a), second = registry.tokenFor(b);
  const policy: GatewayPolicy = { rules: [], tokens: registry.entries([a, b]) };
  expect(identifyPet(policy, caller({ [PET_TOKEN_HEADER]: first }))).toEqual({ ...a, generation: hashPetToken(first) });
  expect(identifyPet(policy, caller({ "proxy-authorization": basic(second) }))).toEqual({ ...b, generation: hashPetToken(second) });
  const invalid: Record<string, string>[] = [{}, { [PET_TOKEN_HEADER]: "" }, { [PET_TOKEN_HEADER]: "x".repeat(43) }, { [PET_TOKEN_HEADER]: first, "proxy-authorization": basic(second) }, { "proxy-authorization": "Basic !!!!" }];
  for (const headers of invalid) expect(identifyPet(policy, caller(headers))).toBeUndefined();
  policy.tokens = registry.entries([a]);
  expect(identifyPet(policy, caller({ [PET_TOKEN_HEADER]: second }))).toBeUndefined();
});

test("registry refuses malformed identities and symlinks without disclosing credential contents", () => {
  const root = temp(), file = join(root, "tokens"), external = join(root, "external");
  writeFileSync(external, "secret-contents"); symlinkSync(external, file);
  expect(() => new PetTokenRegistry(file)).toThrow("registry is invalid");
  expect(readFileSync(external, "utf8")).toBe("secret-contents");
  rmSync(file);
  writeFileSync(file, JSON.stringify({ version: 1, pets: [{ token: "s".repeat(43) }] }));
  expect(() => new PetTokenRegistry(file)).toThrow("registry is invalid");
  const registry = new PetTokenRegistry(join(root, "valid"));
  const token = registry.tokenFor(a);
  expect(() => registry.entries([{ house: "../outside", pet: "bad" }])).toThrow("invalid bot identity");
  expect(registry.tokenFor(a)).toBe(token);
});

test("proxy parser accepts only canonical Basic username and complete capability", () => {
  const token = "x".repeat(43);
  expect(petTokenFrom(caller({ "proxy-authorization": basic(token) }))).toEqual({ present: true, token });
  expect(petTokenFrom(caller({ "proxy-authorization": `Basic ${Buffer.from(`wrong:${token}`).toString("base64")}` }))).toEqual({ present: true });
});


test("pet capabilities persist for underscore names without broadening house identifiers", () => {
  const file = join(temp(), "tokens");
  const pet = { house: "work", pet: "my_pet-2" };
  const registry = new PetTokenRegistry(file);
  const token = registry.tokenFor(pet);
  expect(new PetTokenRegistry(file).tokenFor(pet)).toBe(token);
  const policy: GatewayPolicy = { rules: [], tokens: registry.entries([pet]) };
  expect(identifyPet(policy, caller({ [PET_TOKEN_HEADER]: token }))).toEqual({ ...pet, generation: hashPetToken(token) });
  expect(() => registry.tokenFor({ house: "my_house", pet: "valid" })).toThrow("invalid bot identity");
});

test("a token is issued for one placement: a name placed otherwise gets a new one, and the old one names nothing", () => {
  const file = join(temp(), "tokens"), registry = new PetTokenRegistry(file);
  const worker = { ...a, placement: "sideworker/bob" };
  const [first] = registry.entries([worker]);
  const old = registry.tokenFor(a);
  expect(first).toEqual({ ...a, placement: "sideworker/bob", sha256: hashPetToken(old) });
  // The same placement keeps its token, across a restart too.
  expect(new PetTokenRegistry(file).entries([worker])).toEqual([first!]);
  // A bot now has the name: a new token, issued for it; the old one is in no policy.
  const policy: GatewayPolicy = { rules: [], tokens: registry.entries([{ ...a, placement: "bot" }]) };
  const fresh = registry.tokenFor(a);
  expect(fresh).not.toBe(old);
  expect(policy.tokens).toEqual([{ ...a, placement: "bot", sha256: hashPetToken(fresh) }]);
  expect(identifyPet(policy, caller({ [PET_TOKEN_HEADER]: old }))).toBeUndefined();
  expect(identifyPet(policy, caller({ [PET_TOKEN_HEADER]: fresh }))).toEqual({ ...a, placement: "bot", generation: hashPetToken(fresh) });
  expect(new PetTokenRegistry(file).tokenFor(a)).toBe(fresh);
  // Another parent is another placement.
  registry.entries([worker]);
  const moved = registry.tokenFor(a);
  registry.entries([{ ...a, placement: "sideworker/carol" }]);
  expect(registry.tokenFor(a)).not.toBe(moved);
});

test("a name wanted under two placements at once gets a token no agent has, and a new one once it has one placement again", () => {
  const registry = new PetTokenRegistry(join(temp(), "tokens"));
  const worker = { ...a, placement: "sideworker/bob" }, bot = { ...a, placement: "bot" };
  registry.entries([worker]);
  const helper = registry.tokenFor(a);
  // Both at once: a new token, issued for the ambiguous placement.
  expect(registry.entries([bot, worker])).toEqual([{ ...a, placement: AMBIGUOUS_PLACEMENT, sha256: hashPetToken(registry.tokenFor(a)) }]);
  const ambiguous = registry.tokenFor(a);
  expect(ambiguous).not.toBe(helper);
  expect(registry.entries([worker, bot])[0]!.placement).toBe(AMBIGUOUS_PLACEMENT);
  expect(registry.tokenFor(a)).toBe(ambiguous); // still ambiguous: no new token each time
  // The bot alone: yet another token, issued for it; the one from while it was ambiguous names nothing.
  const [resolved] = registry.entries([bot]);
  expect(registry.tokenFor(a)).not.toBe(ambiguous);
  expect(resolved).toEqual({ ...a, placement: "bot", sha256: hashPetToken(registry.tokenFor(a)) });
});

test("upgrade: a token from before placements is kept only when its VM's labels record the same placement", () => {
  const legacy = (placementOfToken?: string) => {
    const file = join(temp(), "tokens");
    writeFileSync(file, JSON.stringify({ version: 1, pets: [{ ...a, token: "t".repeat(43), ...(placementOfToken ? { placement: placementOfToken } : {}) }] }));
    return { file, registry: new PetTokenRegistry(file) };
  };
  // Proven: kept, and from now on issued for that placement.
  const proven = legacy();
  expect(proven.registry.entries([{ ...a, placement: "bot", recorded: "bot" }])).toEqual([{ ...a, placement: "bot", sha256: hashPetToken("t".repeat(43)) }]);
  expect(JSON.parse(readFileSync(proven.file, "utf8")).pets).toEqual([{ ...a, token: "t".repeat(43), placement: "bot" }]);
  // Not proven (no label, another placement on it, or an ambiguous name): issued anew.
  for (const wanted of [[{ ...a, placement: "bot" }], [{ ...a, placement: "bot", recorded: "sideworker/bob" }], [{ ...a, placement: "bot", recorded: "bot" }, { ...a, placement: "sideworker/bob", recorded: "bot" }]]) {
    const unproven = legacy();
    unproven.registry.entries(wanted);
    expect(unproven.registry.tokenFor(a)).not.toBe("t".repeat(43));
  }
  // A recorded placement never keeps a token issued for another one.
  const issued = legacy("sideworker/bob");
  issued.registry.entries([{ ...a, placement: "bot", recorded: "bot" }]);
  expect(issued.registry.tokenFor(a)).not.toBe("t".repeat(43));
  // A token minted ahead of its first publication proves nothing either.
  const registry = new PetTokenRegistry(join(temp(), "tokens"));
  const ahead = registry.tokenFor(b);
  registry.entries([{ ...b, placement: "utility" }]);
  expect(registry.tokenFor(b)).not.toBe(ahead);
  writeFileSync(issued.file, JSON.stringify({ version: 1, pets: [{ ...a, token: "t".repeat(43), placement: 7 }] }));
  expect(() => new PetTokenRegistry(issued.file)).toThrow("registry is invalid");
});

test("a staged publication changes nothing until it is committed, and a commit that cannot be written changes nothing", () => {
  const root = temp(), file = join(root, "tokens"), registry = new PetTokenRegistry(file);
  registry.entries([{ ...a, placement: "bot" }, { ...b, placement: "bot" }]);
  const before = readFileSync(file, "utf8"), tokenA = registry.tokenFor(a), tokenB = registry.tokenFor(b);
  // Would remove b and issue a anew: dropped uncommitted, neither happened.
  const staged = registry.stage([{ ...a, placement: "sideworker/bob" }]);
  expect(staged.entries[0]!.sha256).not.toBe(hashPetToken(tokenA));
  expect([registry.tokenFor(a), registry.tokenFor(b), readFileSync(file, "utf8")]).toEqual([tokenA, tokenB, before]);
  // The file cannot be written: the commit fails, and the registry stays as it was.
  rmSync(file); mkdirSync(file);
  expect(() => staged.commit()).toThrow();
  expect([registry.tokenFor(a), registry.tokenFor(b)]).toEqual([tokenA, tokenB]);
  rmSync(file, { recursive: true }); writeFileSync(file, before);
  // Committed: both happened, in the file too.
  staged.commit();
  expect(registry.tokenFor(a)).not.toBe(tokenA);
  expect(new PetTokenRegistry(file).tokenFor(a)).toBe(registry.tokenFor(a));
  expect(readFileSync(file, "utf8")).not.toContain(tokenB);
});

test("a name asked fresh (its old VM just deleted) gets a new token even with the same placement; the others keep theirs", () => {
  const registry = new PetTokenRegistry(join(temp(), "pet-tokens.json"));
  registry.entries([{ ...a, placement: "bot" }, { ...b, placement: "bot" }]);
  const [oldA, oldB] = [registry.tokenFor(a), registry.tokenFor(b)];
  registry.entries([{ ...a, placement: "bot", fresh: true }, { ...b, placement: "bot" }]);
  expect(registry.tokenFor(a)).not.toBe(oldA);
  expect(registry.tokenFor(b)).toBe(oldB);
  // Asked fresh only once: the next publication keeps the new one.
  const newA = registry.tokenFor(a);
  registry.entries([{ ...a, placement: "bot" }]);
  expect(registry.tokenFor(a)).toBe(newA);
});
