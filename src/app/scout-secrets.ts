import type { PetIdentity } from '../infra/agent-api';
import type { McpTool } from '../infra/mcp-server';
import { unquoted, type SecretInput } from './secret-requests';
import type { Scouts } from './scouts';
import { cardText, html } from '../core/card';
import { HouseholdError } from "../core/errors";
import { quietly } from './quietly';
/**
 * A scout asks only its calling pet for a secret. The pet may hand the request to its human (`scout_secret_escalate`):
 * the owner types the value in the scout's private place (a private chat, else the web chat). It belongs to that one run, never to the house vault or chat journal.
 */
export class ScoutSecretRequests {
  /** By run: the request its owner is asked for now, and which instance of it (`Scouts.requestInstance`). */
  private pending = new Map<string,{key:string;at:number;expires:number;confirming:boolean;timer:ReturnType<typeof setTimeout>}>();
  /** Whether `request` is still the instance of its run's request (not lost with a restart and asked again since). */
  private current(house:string,id:string,request:{key:string;at:number}){return this.scouts.requestInstance(house,id,request.key)===request.at;}
  /** `log`: the owner's log, for what fails in the background (stderr without one; see `quietly`). */
  constructor(private scouts:Scouts,private notice:(c:PetIdentity,text:string)=>Promise<void>,private log?:(line:string)=>void){}
  /**
   * The calling pet escalates a pending request of its scout: the owner is asked for `/secret <value>` in the scout's
   * private place (`notice`: its own place in a private chat, else in the web chat), never in a group's thread.
   */
  async escalate(c:PetIdentity,id:unknown,key:unknown,reason?:unknown){
    if(typeof id!=='string')throw new HouseholdError('id: a scout run you called');
    if(reason!==undefined&&(typeof reason!=='string'||reason.length>300))throw new HouseholdError('reason must be at most 300 characters');
    const {run,key:k,pet,scout:name,at}=this.scouts.escalation(c,id,key),scout={house:c.house,pet:run.id};
    // One of an earlier instance of its request (lost with its VM's restart since) holds nothing up.
    const prior=this.pending.get(run.id);if(prior&&prior.expires>Date.now()&&this.current(c.house,run.id,prior))return {status:'busy',key:prior.key};
    if(prior)clearTimeout(prior.timer);
    const timer=setTimeout(()=>{const current=this.pending.get(run.id);if(current?.timer!==timer||current.confirming)return;this.pending.delete(run.id);try{this.scouts.secretUnanswered(scout,k,at);}catch{quietly(this.log,`scout ${run.house}/${run.id}: secret ${this.scouts.redact(run.house,run.id,k)}: its expired escalation could not be handled`);}},600_000);
    timer.unref?.();
    const entry={key:k,at,expires:Date.now()+600_000,confirming:false,timer};
    this.pending.set(run.id,entry);
    try {
      // The bot's reason is its words, never Household's: quoted under "Why", whatever lines it holds.
      const why=typeof reason==='string'&&reason.trim()?{quote:{label:'Why',text:reason.trim()},cut:true as const}:{};
      await this.notice(scout,cardText({title:`${html(name)} asked ${html(pet)} for a secret, and ${html(pet)} asks you`,...why,facts:[`Secret: <code>${html(k)}</code>`],note:"To give it, reply <code>/secret &lt;value&gt;</code> here, in this private chat with it: Household deletes your command and asks you to confirm. The value will be inside this scout's VM, for this run only. To refuse, ignore this: it expires in 10 minutes."}));
    } catch(error) { clearTimeout(timer);this.forget(run.id,entry);throw error; }
    return {status:'waiting_owner'};
  }
  /**
   * The owner's own run asks for a secret (`Scouts.onOwnerAsk`): the owner is asked for `/secret <value>` in the
   * scout's private place, as an escalation does, with no bot in between. One at a time per run; expires in 10 minutes.
   */
  async ask(scout:PetIdentity,key:string){
    const prior=this.pending.get(scout.pet),at=this.scouts.requestInstance(scout.house,scout.pet,key);
    if(prior&&prior.expires>Date.now()&&this.current(scout.house,scout.pet,prior))throw new HouseholdError(`your human is already asked for secret ${prior.key}`);
    if(prior)clearTimeout(prior.timer);
    const timer=setTimeout(()=>{const current=this.pending.get(scout.pet);if(current?.timer!==timer||current.confirming)return;this.pending.delete(scout.pet);try{this.scouts.secretUnanswered(scout,key,at);}catch{quietly(this.log,`scout ${scout.house}/${scout.pet}: secret ${this.scouts.redact(scout.house,scout.pet,key)}: its expired request could not be handled`);}},600_000);
    timer.unref?.();
    const entry={key,at,expires:Date.now()+600_000,confirming:false,timer};
    this.pending.set(scout.pet,entry);
    try { await this.notice(scout,cardText({title:`Your scout asks you for a secret`,facts:[`Secret: <code>${html(key)}</code>`],note:"To give it, reply <code>/secret &lt;value&gt;</code> here, in this private chat with it: Household deletes your command and asks you to confirm. The value will be inside this scout's VM, for this run only. To refuse, ignore this: it expires in 10 minutes."})); }
    catch(error) { clearTimeout(timer);this.forget(scout.pet,entry);throw error; }
  }
  async handle(input:SecretInput):Promise<boolean>{
    if(!input.pet||!this.scouts.isScout({house:input.house,pet:input.pet})||!/^\s*\/secret(?:@\w+)?(?:\s|$)/i.test(input.text))return false;
    if(!input.owner){await input.notice('Only the owner may supply a scout secret.');return true;}
    try {await input.remove();}catch{await input.notice("Could not delete the secret command. Nothing was delivered.");return true;}
    const request=this.pending.get(input.pet),value=unquoted(input.text.replace(/^\s*\/secret(?:@\w+)?\s*/i,''));
    if(!request||request.expires<Date.now()||request.confirming||input.edited||input.relayed||!this.current(input.house,input.pet,request)){await input.notice('No active secret request in this scout topic.');return true;}
    if(!value||value.length>4096||value.includes('\0')){await input.notice('Supply a value of 1–4096 characters.');return true;}
    request.confirming=true;clearTimeout(request.timer);const c={house:input.house,pet:input.pet},controller=new AbortController();const timer=setTimeout(()=>controller.abort(),Math.max(0,request.expires-Date.now()));
    // Do not hold the channel update loop while waiting for its callback.
    // Its Allow/Deny where the owner typed it when only they read there (a private chat, the web chat); else privately.
    const here=input.privately;
    void this.scouts.ownerSecret(c,request.key,value,controller.signal,here?(card,signal)=>here(card,signal):undefined,request.at).catch(()=>input.notice("Secret delivery failed. Nothing was saved to the workspace.")).catch(()=>quietly(this.log,`scout ${c.house}/${c.pet}: secret ${this.scouts.redact(c.house,c.pet,request.key)}: the owner could not be told that its delivery failed`)).finally(()=>{clearTimeout(timer);this.forget(c.pet,request);});
    return true;
  }
  /** Run `id`'s request `entry` done: forgotten only if it is still the one kept (a newer one is left as it is). */
  private forget(id:string,entry:unknown){if(this.pending.get(id)===entry)this.pending.delete(id);}
  stop(){for(const request of this.pending.values())clearTimeout(request.timer);this.pending.clear();}
  /** A bot's tool to hand a scout's secret request to its human. The workspace's scouts feature switches it on (its provider's). */
  tool():McpTool<PetIdentity>{return {name:'scout_secret_escalate',description:"Hand a scout's pending secret request to your human, when you do not have the value or are not sure the scout should get it. Household asks them privately (a private chat, else the web chat); they supply the value for that run only (you never see it) or refuse. reason: one line for your human on why the scout needs it.",inputSchema:{type:'object',additionalProperties:false,required:['id','key'],properties:{id:{type:'string'},key:{type:'string'},reason:{type:'string'}}},call:async(c,a)=>JSON.stringify(await this.escalate(c,a.id,a.key,a.reason))};}
}
