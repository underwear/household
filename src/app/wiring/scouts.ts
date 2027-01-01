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
import { secretPlaceholder } from "../../core/secrets";
import { SCOUT_SKILLS, scoutSkillPresent } from "../../infra/house-skills";
import { ScoutArtifacts } from "../../infra/scout-artifacts";
import { ScoutStorage, scoutValueCommand } from "../../infra/scout-storage";
import { Scouts, type ScoutDeps } from "../scouts";
import type { ScoutSecretAccess } from "../scout-secret-access";

/** What the daemon gives its scouts: its own services, and its state read as it is at each use. */
export interface ScoutWiring {
  deps: Pick<DaemonDeps, "paths" | "records" | "config" | "pets" | "events" | "revocations">;
  allocations: ScoutDeps["allocations"];
  /** Why the workspace is paused, or would be by its config as just read (the daemon's `pausedReason`). */
  paused: (house: House, household: Pick<Household, "houses">) => string | undefined;
  chat: Pick<Chat, "spawnPlace" | "places" | "ownerCard" | "privateAdmission" | "prepareSideworkerCloseNotice" | "notice" | "editLiveNotice" | "liveNotice" | "rewrite" | "canRemovePlaces" | "removePlaces" | "sendAttachment">;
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
  /** The config as last applied, the agents placed now, and those that cannot run now: read at each use, never kept. */
  applied: () => Household | undefined;
  placed: () => readonly PlacedPet[];
  unavailable: () => readonly UnplacedPet[];
  /** "Scouts may use": the owner's record of the secrets a bot may name for a scout. */
  access: ScoutSecretAccess;
  /** A workspace's scout harness as a run would be placed on it now: its provider hosts and image (the daemon's). */
  harness: ScoutDeps["harness"];
  image?: ScoutDeps["image"];
  /** A run's image made ready off the reload queue (`ScoutDeps.imageReady`), and its send gate (`gate`, `open`, `drop`). */
  imageReady?: ScoutDeps["imageReady"];
  gate?: ScoutDeps["gate"];
  open?: ScoutDeps["open"];
  drop?: ScoutDeps["drop"];
  /** A run's secret values as the scouts forget them (`ScoutDeps.secretsRetired`). */
  secretsRetired?: (values: readonly string[]) => void;
  /** The workspace's routines and today's date for their slots (`ScoutDeps.routines`, `today`). */
  routines?: ScoutDeps["routines"];
  today?: ScoutDeps["today"];
  /** Where Household's scout skill is (`SCOUT_SKILLS` unless a test says). */
  scoutSkills?: string;
}

/** The scouts, wired to the daemon, with their storage. */
export function wireScouts(wiring: ScoutWiring): { scouts: Scouts; scoutStorage: ScoutStorage } {
  const { deps: { paths, records, config, pets, events, revocations }, chat, delivery, homeAccess, inboxes, deletions, active, enqueue, discardVm, applied, placed, unavailable } = wiring;
  const scoutStorage = new ScoutStorage(paths.stateDir);
  const scoutArtifacts = new ScoutArtifacts(paths.stateDir, scoutStorage, (run,text)=>scouts.redact(run.house,run.id,text));
  const scoutPostedFiles = new Set<string>();
  const skills = wiring.scoutSkills ?? SCOUT_SKILLS;
  /** A scout run's thread, found by its id, is its own while no other agent has been placed under that id since. */
  const threadOwned = (run: { house: string; id: string; parent: string }) => {
    const last = wiring.lastPlacement(run.house, run.id);
    return last === undefined || last === placementOf({ role: "scout", parent: run.parent });
  };
  const scouts = new Scouts({
    ...(wiring.secretsRetired ? { secretsRetired: wiring.secretsRetired } : {}),
    allocations: wiring.allocations, registry: records.agentRecords, configured: () => config.load(), paused: (house, household) => wiring.paused(house, household),
    place: (house,pet,place,byOwner)=>chat.spawnPlace(house,pet,place,byOwner),
    ...(wiring.routines?{routines:wiring.routines}:{}),...(wiring.today?{today:wiring.today}:{}),
    // A place in words, for a routine's Run card shown privately: its title and its channel's name, as `places` lists it.
    where: (house,pet,id)=>{const place=chat.places(house,pet).find(each=>each.id===id);return place?`${place.title}${place.channelName?` (${place.channelName})`:""}`:undefined;},
    choose: (caller,card,signal,channel,origin,privately)=>privately?chat.ownerCard(caller.house,caller.pet,card,signal,undefined,undefined,chat.privateAdmission(caller.house,caller.pet)):chat.ownerCard(caller.house,caller.pet,card,signal,channel,origin),
    harness: (house,agent)=>wiring.harness(house,agent),
    ...(wiring.image?{image:wiring.image}:{}),
    ...(wiring.imageReady?{imageReady:wiring.imageReady}:{}),
    ...(wiring.gate?{gate:wiring.gate}:{}),...(wiring.open?{open:wiring.open}:{}),...(wiring.drop?{drop:wiring.drop}:{}),
    access: { eligible: (house,name,secret,owner)=>wiring.access.eligible(house,name,secret,owner), allowed: (house,secret)=>wiring.access.allowed(house,secret) },
    prepare: async (run,decision,prepared)=>{
      // A workspace paused, or one its config as read now would pause, gets nothing prepared.
      const current=await config.load();
      const written=current.houses.find(house => house.name === run.house);
      if(!written||wiring.paused(written,current)!==undefined)throw new HouseholdError("its workspace is paused: nothing of the run is prepared");
      // Its one skill (amendment 9): Household's scout skill, read-only, never a fallback to another tree.
      if(!scoutSkillPresent(skills))throw new HouseholdError("Household's scout skill is missing from this installation: reinstall Household");
      const {homePath}=await scoutStorage.prepare(run.house,run.id);
      return {homePath,skillsPath:skills,definition:run.scout,parent:run.parent,instructions:"",image:decision.image,...(prepared?{prepared}:{}),
        network:{kind:"allowlist",allow:decision.network.entries.map(entry=>({...entry}))},
        gatewaySecrets:decision.secrets.filter(grant=>grant.hosts.length).map(grant=>({name:grant.name,hosts:grant.hosts.map(host=>({...host})),header:grant.header,env:grant.env,placeholder:secretPlaceholder(grant.name),binding:grant.binding}))};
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
    remove: run=>scoutStorage.deleteRun(run.house,run.id),
    closedNotice: run=>chat.prepareSideworkerCloseNotice(run.house,run.id,"Scout"),
    notice: (run,text,kind)=>chat.notice(run.house,run.id,scouts.redact(run.house,run.id,text),kind,"home"), // a run's lifecycle: its home (its origin)
    status: async (run,text,handle)=>{
      const shown=scouts.redact(run.house,run.id,text);
      if(handle){await chat.editLiveNotice(handle as LiveNotice,shown);return handle;}
      return chat.liveNotice(run.house,run.id,shown,"notice","home"); // its card: Household's, the bot's task quoted
    },
    // False when not kept (its send gate full while it starts): its calling bot is told.
    send: (house,pet,text)=>delivery.send(house,pet,{origin:"internal",text}).dropped!==true,
    rewrite: (run,notice,text,link)=>chat.rewrite(run.house,notice,scouts.redact(run.house,run.id,text),link && run.placement !== "same" ? run.id : undefined),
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
    // A value into its VM's memory, on the exec's stdin (amendment 7): nothing of it on the host's disk or in arguments.
    secret: async (run,key,value)=>{
      const result=await pets.exec(run.house,run.id,10_000)(scoutValueCommand(key),value);
      if(!result.ok)throw new Error("the value could not be written into the scout's VM");
    },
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
    log: text=>events.info(text),
  });
  return { scouts, scoutStorage };
}
