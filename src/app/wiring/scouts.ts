import { frozenAsError, unlessFrozen } from "./sideworkers";
import type { Chat, LiveNotice } from "../chat";
import type { DaemonDeps } from "../daemon";
import type { Deletions, activity } from "../deletions";
import type { Delivery } from "../delivery";
import type { HomeAccess } from "../homes";
import type { PlacedPet, UnplacedPet } from "../agents";
import type { PetInboxFiles } from "../../infra/pet-inbox";
import { placementOf } from "../../core/agent-profile";
import { parsePlaceKey } from "../../core/channels";
import { HouseholdError } from "../../core/errors";
import { petDisplay, type House, type Household } from "../../core/household";
import { scoutInstallHosts, scoutNetwork } from "../../core/scouts";
import { HouseSkills, houseSkillsRoot } from "../../infra/house-skills";
import { ScoutArtifacts } from "../../infra/scout-artifacts";
import { ScoutStorage } from "../../infra/scout-storage";
import { Scouts, type ScoutDeps } from "../scouts";

/** What the daemon gives its scouts: its own services, and its state read as it is at each use. */
export interface ScoutWiring {
  deps: Pick<DaemonDeps, "paths" | "records" | "config" | "pets" | "events" | "revocations">;
  allocations: ScoutDeps["allocations"];
  /** Why the workspace is paused, or would be by its config as just read (the daemon's `pausedReason`). */
  paused: (house: House, household: Pick<Household, "houses">) => string | undefined;
  chat: Pick<Chat, "spawnPlace" | "ownerCard" | "privateAdmission" | "prepareSideworkerCloseNotice" | "notice" | "editLiveNotice" | "liveNotice" | "rewrite" | "announce" | "canRemovePlaces" | "removePlaces" | "sendAttachment">;
  delivery: Pick<Delivery, "send">;
  homeAccess: Pick<HomeAccess, "bound" | "capture">;
  inboxes: Pick<PetInboxFiles, "save">;
  deletions: Pick<Deletions, "has">;
  active: ReturnType<typeof activity>;
  /** The daemon's reload queue (`enqueue`). */
  enqueue: <T>(job: () => Promise<T>) => Promise<T>;
  /** A reload of the config as written (`applyConfig`): what launches a run. */
  launch: () => Promise<unknown>;
  /** A helper's own end asks to delete its VM (the daemon's `discardVm`). */
  discardVm: (house: string, pet: string, reason: "scout", placement: string, parent: string) => void;
  /** The placement the name last had (`placementOf`), kept across restarts. */
  lastPlacement: (house: string, pet: string) => string | undefined;
  /**
   * The network applied again, as applied, inside the reload that launches a run, once its install scripts have run:
   * its install hosts are no longer open (`settingUp`).
   */
  setupDone: () => Promise<void>;
  /** The config as last applied, the agents placed now, and those that cannot run now: read at each use, never kept. */
  applied: () => Household | undefined;
  placed: () => readonly PlacedPet[];
  unavailable: () => readonly UnplacedPet[];
  /** A run's secret values as the scouts forget them (`ScoutDeps.secretsRetired`). */
  secretsRetired?: (values: readonly string[]) => void;
}

/**
 * The scouts, wired to the daemon, with their storage, and `settingUp`: whether a run's install scripts have not run
 * yet (its install hosts open, `agentSubjects`). Only a run prepared now enters it; one this daemon did not start (it
 * restarted meanwhile) has had its setup.
 */
export function wireScouts(wiring: ScoutWiring): { scouts: Scouts; scoutStorage: ScoutStorage; settingUp: (house: string, pet: string) => boolean } {
  const { deps: { paths, records, config, pets, events, revocations }, chat, delivery, homeAccess, inboxes, deletions, active, enqueue, discardVm, applied, placed, unavailable } = wiring;
  const scoutStorage = new ScoutStorage(paths.stateDir);
  const scoutArtifacts = new ScoutArtifacts(paths.stateDir, scoutStorage, (run,text)=>scouts.redact(run.house,run.id,text));
  const scoutPostedFiles = new Set<string>();
  const scoutSetup = new Set<string>();
  const settingUp = (house: string, pet: string) => scoutSetup.has(`${house}/${pet}`);
  /** A scout run's thread, found by its id, is its own while no other agent has been placed under that id since. */
  const threadOwned = (run: { house: string; id: string; parent: string }) => {
    const last = wiring.lastPlacement(run.house, run.id);
    return last === undefined || last === placementOf({ role: "scout", parent: run.parent });
  };
  const scouts = new Scouts({
    ...(wiring.secretsRetired ? { secretsRetired: wiring.secretsRetired } : {}),
    allocations: wiring.allocations, registry: records.agentRecords, configured: () => config.load(), paused: (house, household) => wiring.paused(house, household),
    place: (house,pet,place,byOwner)=>chat.spawnPlace(house,pet,place,byOwner),
    choose: (caller,card,signal,channel,origin,privately)=>privately?chat.ownerCard(caller.house,caller.pet,card,signal,undefined,undefined,chat.privateAdmission(caller.house,caller.pet)):chat.ownerCard(caller.house,caller.pet,card,signal,channel,origin),
    prepare: async (run,values,inVm)=>{
      // One read: the values the VM is made with are the ones its logs mask (a rotation cannot come between).
      const current=await config.load();
      const written=current.houses.find(house => house.name === run.house);
      // The same read its secrets come from: a workspace paused, or one this config would pause, gives none to a VM.
      if(!written||wiring.paused(written,current)!==undefined)throw new HouseholdError("its workspace is paused: nothing of the run is prepared");
      const owned=written.secrets ?? [];
      inVm?.(scoutStorage.vmValues(run.house,run.definition,run.capabilities,owned));
      const material=await scoutStorage.prepare(run.house,run.id,run.definition,{capabilities:run.capabilities,values,ownedSecrets:owned,sharedSkills:await new HouseSkills(houseSkillsRoot(paths.stateDir)).ensure(run.house)});
      // No capability limits it: any host, any port. A limit's own `*` stays as written (its port too).
      const network=scoutNetwork(run.definition,run.capabilities);
      // Where its capabilities' install scripts download from: open until they have run (`pets.onScoutSetupDone`, below).
      const setupNetwork=scoutInstallHosts(run.definition,run.capabilities);
      if(setupNetwork.length)scoutSetup.add(`${run.house}/${run.id}`);
      return {...material,...(setupNetwork.length?{setupNetwork}:{}),capabilities:run.capabilities.map(capability=>capability.name),definition:run.scout,parent:run.parent,network:{kind:"allowlist",allow:[...network.allow,...(!network.limitedBy.length?[{host:"*",port:"*" as const,reach:"public" as const}]:[])]},instructions:run.definition.instructions};
    },
    launch: ()=>wiring.launch(),
    discard: run=>discardVm(run.house,run.id,"scout",placementOf({role:"scout",parent:run.parent}),run.parent),
    discarding: run=>deletions.has(run.house,run.id),
    ready: async run=>{const p=placed().find(p=>p.house===run.house&&p.pet===run.id);return !!p&&(await p.agent.isReady(frozenAsError(pets.exec(run.house,run.id)),p.mode).catch(unlessFrozen({ready:false}))).ready;},
    // Its bot is unavailable (the run with it): it ends, cancelled, as it starts.
    held: run=>unavailable().some(item=>item.house===run.house&&item.pet===run.id),
    // Its calling bot's admission as it called it: checked (no listener kept) before the run is prepared and launched.
    admission: caller=>{const admitted=revocations.admit(caller);return ()=>revocations.admitted(admitted);},
    isIdle: async (house,id)=>{const p=placed().find(p=>p.house===house&&p.pet===id);return p?.agent.isIdle?p.agent.isIdle(frozenAsError(pets.exec(house,id))).catch(unlessFrozen(false)):false;},
    remove: run=>{scoutSetup.delete(`${run.house}/${run.id}`);return scoutStorage.deleteRun(run.house,run.id);},
    closedNotice: run=>chat.prepareSideworkerCloseNotice(run.house,run.id,"Scout"),
    notice: (run,text,kind)=>chat.notice(run.house,run.id,scouts.redact(run.house,run.id,text),kind,"home"), // a run's lifecycle: its home (its origin)
    status: async (run,text,handle)=>{
      const shown=scouts.redact(run.house,run.id,text);
      if(handle){await chat.editLiveNotice(handle as LiveNotice,shown);return handle;}
      return chat.liveNotice(run.house,run.id,shown,"notice","home"); // its card: Household's, the bot's task and the VM's log line quoted
    },
    send: (house,pet,text)=>{delivery.send(house,pet,{origin:"internal",text});},
    rewrite: (run,notice,text,link)=>chat.rewrite(run.house,notice,scouts.redact(run.house,run.id,text),link && run.placement !== "same" ? run.id : undefined),
    // A routine run's start, where its launch card would be: in its pet's place.
    announce: (run,text)=>chat.announce(run.house,run.parent,scouts.redact(run.house,run.id,text),undefined,run.originPlace),
    // An ended run is no pet of the config any more: its thread is found as its pet's.
    canRemoveThread: run=>{
      const origin=run.channel??parsePlaceKey(run.announcement?.place)?.channel;
      return !!origin && chat.canRemovePlaces(run.house,run.parent,origin);
    },
    // Its thread is found by its id: still its own only while no other agent has been placed under that id since.
    ownsThread: run=>threadOwned(run),
    // On the reload queue: no reload can place another agent under its id between the last ownership check and the
    // removal (one already under way finishes first, and then the check refuses).
    removeThread: run=>enqueue(async()=>{
      const origin=run.channel??parsePlaceKey(run.announcement?.place)?.channel;
      if(!origin) throw new Error("The scout’s original channel is unknown; its thread was not deleted");
      if(!threadOwned(run))return undefined;
      return chat.removePlaces(run.house,run.parent,run.id,origin);
    }),
    secret: async (run,key,value)=>{await scoutStorage.giveSecret(run.house,run.id,key,value);},
    collect: async (run,files)=>{const result=await scoutArtifacts.collect(run,files);for(const file of await scoutArtifacts.ownerFiles(run,result.map(f=>f.id))){const key=`${run.id}/${file.id}`;if(scoutPostedFiles.has(key))continue;await chat.sendAttachment(run.house,run.id,{kind:"document",name:file.name,bytes:file.bytes});scoutPostedFiles.add(key);}return result;},
    file: (run,name)=>scoutArtifacts.file(run,name),
    // Into its bot's home through a handle taken now: only that bot's, if it is still the one (`homeAccess`).
    parentIdentity: (house,pet)=>(active.name(house,pet)?records.incarnations.current(house,pet)?.id:undefined),
    parentOf: (run)=>{
      // Only the incarnation it was bound to (stamped at the start for a run from before): never the name's now.
      const id=run.parentIncarnation;
      return {valid:()=>id!==undefined&&records.incarnations.current(run.house,run.parent)?.id===id&&active.name(run.house,run.parent),home:homeAccess.bound(run.house,run.parent,id)};
    },
    passFiles: (run,files,bound)=>{const home=bound??homeAccess.capture(run.house,run.parent);return scoutArtifacts.pass(run,files,(day,name,bytes)=>home.run((volume)=>inboxes.save(volume,day,name,bytes)),placed().find(p=>p.house===run.house&&p.pet===run.parent)?.agent.home??"/home/agent");},
    title: (house,pet)=>{const found=applied()?.houses.find(h=>h.name===house)?.pets.find(p=>p.name===pet);return found?petDisplay(found):pet;},
    fileNames: async (run,ids)=>Object.fromEntries((await scoutArtifacts.list(run)).filter(f=>ids.includes(f.id)).map(f=>[f.id,f.name])),
    setupProgress: async run=>{
      // Its VM answers once booted; the setup log fills as its capabilities install.
      const log=await pets.exec(run.house,run.id,3_000)(["bash","-lc","test -d ~/environment && { tail -n 5 ~/environment/setup.log 2>/dev/null || true; }"]).catch(()=>undefined);
      if(!log?.ok)return undefined;
      return log.output.split("\n").map(line=>line.trim()).filter(Boolean).at(-1)??"";
    },
    setupFailure: async run=>{
      const result=pets.environmentSetupResult(run.house,run.id);
      if(result?.status!=="failed")return undefined;
      const log=await pets.exec(run.house,run.id,20_000)(["bash","-lc","tail -n 40 ~/environment/setup.log 2>/dev/null"]).catch(()=>undefined);
      return `Setup failed. Last lines:\n${(log?.output??"").slice(-3000)}`;
    },
    log: text=>events.info(text),
  });
  // Its install scripts have run: its install hosts close (open tunnels to them too) before its agent starts. This
  // runs inside the reload that starts its VM, after it applied the network: the policy as applied, minus those hosts.
  // Applied in full, keys prepared afresh: credentials kept from that apply hold tokens minutes old by now, and writing
  // them again would put back one a refresher has replaced meanwhile.
  pets.onScoutSetupDone(async (house, pet) => {
    if (!scoutSetup.delete(`${house}/${pet}`)) return;
    // Inside a reload's launch: what this may shrink, the reload's next launches and resumes look at again.
    await wiring.setupDone();
  });
  return { scouts, scoutStorage, settingUp };
}
