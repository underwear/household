import type { Chat } from "../chat";
import type { DaemonDeps } from "../daemon";
import type { activity } from "../deletions";
import type { Delivery } from "../delivery";
import { harnessVariableWords, reservedEnvOf, type HarnessMap, type PlacedPet } from "../agents";
import type { BotErrors } from "../bot-errors";
import type { Scouts } from "../scouts";
import { profileOf } from "../../core/agent-profile";
import { petDisplay, type House, type Household } from "../../core/household";
import { petContainer } from "../../core/names";
import { dialPreviewVm, PreviewGateway } from "../../infra/preview-gateway";
import { ownAddresses, screenHost, systemResolve } from "../../infra/public-resolve";
import { protectedFolderList, protectedFolders } from "../../infra/volume-folders";
import { NetworkRequests, type NetworkRequestOptions } from "../network-requests";
import { Previews } from "../previews";
import { ScoutSecretRequests } from "../scout-secrets";
import { SecretRequests } from "../secret-requests";
import { VolumeRequests } from "../volumes";

/** What the daemon gives the services that put bots' requests to their owner: its own services, and its state read at each use. */
export interface RequestWiring {
  deps: Pick<DaemonDeps, "paths" | "records" | "config" | "pets" | "events" | "revocations" | "networkClock" | "networkResolve">;
  chat: Pick<Chat, "admission" | "ownerCard" | "notice" | "privateAdmission" | "secretNotice" | "liveNotice" | "setSecretRequests">;
  delivery: Pick<Delivery, "send" | "prepareRestart">;
  scouts: Scouts;
  active: ReturnType<typeof activity>;
  botErrors: BotErrors;
  /** Why the workspace is paused, or would be by its config as just read (the daemon's `pausedReason`). */
  paused: (house: House, household: Pick<Household, "houses">) => string | undefined;
  /**
   * The network as the daemon applies it: the policy a bot's request is decided by, and its publication once a grant
   * or an expiry changes it (both on the daemon's state: what is applied, placed and paused).
   */
  network: Pick<NetworkRequestOptions, "policy" | "changed">;
  /** The workspaces' secrets applied again from the config as written (the daemon's `applySecrets`). */
  applySecrets: () => Promise<void>;
  /** A reload of the config as written (`applyConfig`). */
  applyConfig: () => Promise<unknown>;
  /** A relaunch waiting for the bot to be idle, forgotten (superseded by a restart with notice). */
  forgetRelaunch: (house: string, pet: string) => void;
  /** The config as last applied, and the agents placed now: read at each use, never kept. */
  applied: () => Household | undefined;
  placed: () => PlacedPet[];
  /** The harnesses (the daemon's registry, with every installed one): what a secret's variable may not be. */
  agents: HarnessMap;
}

/**
 * The services that put bots' requests to their owner, wired to the daemon: network grants, secrets (a scout's too, the
 * chat's secret answers routed to them), host folders and previews. Registers what the pets' VMs need of them: the
 * folders no volume may reach, a VM's previews closed before it stops.
 */
export function wireRequests(wiring: RequestWiring) {
  const { deps: { paths, records, config, pets, events, revocations, networkClock, networkResolve }, chat, delivery, scouts, active, botErrors: botError, network, applySecrets, applied, placed } = wiring;
  const networkRequests = new NetworkRequests({
    clock: networkClock,
    store: records,
    policy: network.policy,
    petTitle: (house, pet) => petDisplay(applied()?.houses.find(({ name }) => name === house)?.pets.find(({ name }) => name === pet) ?? { name: pet }),
    screen: (domain) => screenHost(domain, networkResolve ?? systemResolve, ownAddresses, undefined, true),
    // Its card and notices where the bot asked (`admit`), as it asked: a bot's title and a checked host name in Household's words.
    admit: (house, pet) => chat.admission(house, pet),
    choose: (house, pet, card, signal, at) => chat.ownerCard(house, pet, card, signal, undefined, undefined, at),
    notice: (house, pet, text, at) => chat.notice(house, pet, text, "notice", at ?? "turn"),
    deferScreen: (house,pet)=>!!scouts.run(house,pet),
    // A scout run: its card says its secrets stay as approved (a host allowed now fills none in).
    facts: (house,pet)=>scouts.networkFacts(house,pet),
    allowed: (house,pet)=>scouts.grantDecided(house,pet),
    // The asking bot bound as it asks: its live incarnation and its admission (`revocations`), both still to hold.
    bind: (house, pet) => {
      const incarnation = records.incarnations.current(house, pet)?.id;
      const admitted = revocations.admit({ house, pet });
      return () => records.incarnations.current(house, pet)?.id === incarnation && revocations.admitted(admitted);
    },
    // Its workspace's config as read now: one that would be paused is paused here, and grants nothing.
    paused: async (house) => {
      const household = await config.load();
      const written = household.houses.find(({ name }) => name === house);
      return written !== undefined && wiring.paused(written, household) !== undefined;
    },
    // A scout's grants last for its run only: its card has no "forever" (its network is the one its Run card approved).
    permanent: async (house, domain, pet, lan) => { if (pet && scouts.run(house, pet)) throw new Error("A scout's network is the one its Run card approved: a grant lasts for its run only"); await (lan ? config.allowHost(house, domain) : config.grantHost(house, domain)); },
    changed: network.changed,
  });
  const secretRequests = new SecretRequests({
    // Every installed harness's prefixes and variables, on or off, as the config check has them at write: a request on
    // one is refused before any card.
    reservedEnv: () => [...new Set([...config.reservedEnv, ...reservedEnvOf(wiring.agents)])],
    variableProblem: (env) => harnessVariableWords(wiring.agents, env),
    house: name => applied()?.houses.find(house => house.name === name),
    secrets: name => applied()?.houses.find(house => house.name === name)?.secrets ?? [],
    save: async (house, name, value, hosts, env, header) => {
      await config.addSecret(house, name, { value, hosts, env, header });
      await applySecrets();
    },
    update: async (house, name, fields, expected) => {
      // The owner approved this on a card that showed the new hosts: the value is kept for them.
      await config.updateSecret(house, name, fields, { expected, keptFor: "owner card" });
      await applySecrets();
    },
    remove: async (house, name, expected) => {
      await config.removeSecret(house, name, expected);
      await applySecrets();
    },
    // A secret's card always at the bot's private home (else the web chat): never typed where others read.
    choose: (house, pet, card, signal) => chat.ownerCard(house, pet, card, signal, undefined, undefined, chat.privateAdmission(house, pet)),
    notice: (house, pet, text) => chat.secretNotice(house, pet, text),
    notify: (house, pet, text) => { delivery.send(house, pet, { origin: "internal", text }); },
    log: text => events.info(text),
  });
  // Worked out again at every use: msb reads its config on every call, so its storage can move at any time.
  pets.protectFolders(() => protectedFolderList(paths));
  // A bot's requests for host folders: each approved in the chat, applied once the bots it touches finish their turns.
  const volumeRequests = new VolumeRequests({
    identities: (house, bots) => Object.fromEntries(bots.map((bot) => [bot, active.name(house, bot) ? records.incarnations.current(house, bot)?.id : undefined])),
    house: name => applied()?.houses.find(house => house.name === name),
    current: async name => (await config.load()).houses.find(house => house.name === name),
    volumes: () => (applied()?.houses ?? []).flatMap(house => (house.volumes ?? []).map(volume => ({ ...volume, house: house.name }))),
    protectedDirs: () => protectedFolders(paths),
    msbShareCheck: (share) => pets.msbShareCheck(share),
    write: async (house, name, volume, expected, verify, accepted) => {
      if (volume) await config.putVolume(house, name, { path: volume.path, access: volume.access, bots: volume.bots, note: volume.note }, { create: expected === null, expected, ...(verify ? { verify } : {}), ...(accepted ? { accepted } : {}) });
      else await config.removeVolume(house, name, expected ?? undefined);
      await wiring.applyConfig();
    },
    affected: async (house, bots) => {
      const states = await pets.status(placed());
      return placed().filter(p => p.house === house && (bots.includes(p.pet) || (profileOf(p).volumes === "parent" && bots.includes(profileOf(p).parent!))) && states.some(s => s.house === house && s.pet === p.pet && s.state === "running")).map(p => p.pet);
    },
    // A restart with notice supersedes a relaunch waiting for idle: it restarts the VM with the new launch anyway.
    prepareRestart: (house, pet, notice) => { wiring.forgetRelaunch(house, pet); return delivery.prepareRestart(house, pet, undefined, "restart", notice); },
    admit: (house, pet) => chat.admission(house, pet),
    choose: (house, pet, card, signal, at) => chat.ownerCard(house, pet, card, signal, undefined, undefined, at),
    notify: (house, pet, text) => { delivery.send(house, pet, { origin: "internal", text }); },
    log: text => events.info(text),
    botErrors: botError,
  });
  // Its text quotes the calling bot's reason, inline: a relay.
  const scoutSecretRequests = new ScoutSecretRequests(scouts,async(c,text)=>{if(!await chat.liveNotice(c.house,c.pet,text,"relay",chat.privateAdmission(c.house,c.pet)))throw new Error("The scout has no private chat to ask in");},text=>events.info(text));
  chat.setSecretRequests({handle:async input=>await scoutSecretRequests.handle(input)||await secretRequests.handle(input)});
  // The owner's own run asks the owner, never the bot its thread opened beside.
  scouts.onOwnerAsk((scout,key)=>scoutSecretRequests.ask(scout,key));
  // A preview dials into its VM with msb exec, started through every check a launch passes (fence, pin, isolation).
  const previewGateway = new PreviewGateway((machine, port, signal) => dialPreviewVm(machine, port, (args) => pets.msbStream(args, machine), signal));
  const previews = new Previews({
    house: name => applied()?.houses.find(h => h.name === name),
    ready: async caller => (await pets.status(placed())).some(p => p.house === caller.house && p.pet === caller.pet && p.state === "running"),
    open: (caller, port, settings, signal) => previewGateway.open({ machine: petContainer(caller.house, caller.pet), port, ...settings, signal }),
    admit: (caller) => chat.admission(caller.house, caller.pet),
    choose: (caller, card, signal, at) => chat.ownerCard(caller.house, caller.pet, card, signal, undefined, undefined, at),
    notify: (caller, text) => { delivery.send(caller.house, caller.pet, { origin: "internal", text }); },
    log: (caller, text) => events.info(`bot ${caller.house}/${caller.pet}: preview ${text}`),
    botErrors: botError,
  });
  pets.onBeforeStop((house, pet) => previews.closePet({ house, pet }));
  return { networkRequests, secretRequests, volumeRequests, scoutSecretRequests, previews };
}
