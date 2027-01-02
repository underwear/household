import { expect, test } from "bun:test";
import { ScoutSecretRequests } from "../../src/app/scout-secrets";
import { secretRequestTool, type SecretRequests } from "../../src/app/secret-requests";
import type { Scouts } from "../../src/app/scouts";
import { scoutDecision } from "../../src/app/scouts";
import { mcpHandler } from "../../src/infra/mcp-server";
import type { PetIdentity } from "../../src/infra/agent-api";
import { agentDirectory, mayUseTool, placementOf } from "../../src/core/agent-profile";

test("a scout has no secret_request: only its calling pet asks the owner, with scout_secret_escalate", async () => {
  const notices:string[]=[],unanswered:string[]=[],given:unknown[]=[],here:boolean[]=[];
  const isScout=(caller:PetIdentity)=>caller.pet==="scout-test";
  const scouts={isScout,
    escalation:(c:PetIdentity,id:string,key:string)=>{if(c.pet!=="sibling"||id!=="scout-test")throw new Error("Only the calling bot may do this");return {run:{id},key,pet:"🤖 Sibling",scout:"🧭 General #1",at:0};},
    ownerSecret:async(...args:unknown[])=>{given.push(args.slice(0,3));here.push(typeof args[4]==="function");return {status:"given"};},
    secretUnanswered:(_:PetIdentity,key:string)=>{unanswered.push(key);},requestInstance:()=>0} as unknown as Scouts;
  const scoutRequests=new ScoutSecretRequests(scouts,async(c,text)=>{notices.push(`${c.pet}: ${text}`);});
  const requested:unknown[]=[];
  const petRequests={request:async(...args:unknown[])=>{requested.push(args);return {status:"pending"};}} as unknown as SecretRequests;
  // As the daemon serves them: a caller's profile from the directory of placed agents first (sibling a bot, other a bot,
  // scout-test a scout sibling called), then each tool's own condition.
  const placementFor=(pet:string)=>pet==="scout-test"?placementOf({role:"scout",parent:"sibling"}):"bot";
  const directory=agentDirectory([{house:"work",pet:"sibling"},{house:"work",pet:"other"},{house:"work",pet:"scout-test",scout:{parent:"sibling"}}],[],["sibling","other","scout-test"].map(pet=>({house:"work",pet,placement:placementFor(pet),sha256:`digest-${pet}`})));
  const profile=(caller:PetIdentity)=>directory.profileOfCaller({...caller,placement:placementFor(caller.pet),generation:`digest-${caller.pet}`});
  const handler=mcpHandler({name:"test",version:"1"},[scoutRequests.tool(),secretRequestTool(petRequests)].map(tool=>({...tool,available:(caller:PetIdentity)=>{const found=profile(caller);return found!==undefined&&mayUseTool(found,tool.name)&&(!tool.available||tool.available(caller));}})));
  const rpc=async(pet:string,method:string,params?:unknown)=>await (await handler({house:"work",pet},new Request("http://localhost/mcp",{method:"POST",body:JSON.stringify({jsonrpc:"2.0",id:1,method,params})}))).json();
  expect((await rpc("scout-test","tools/list")).result.tools).toEqual([]);
  expect((await rpc("sibling","tools/list")).result.tools.map((tool:{name:string})=>tool.name)).toEqual(["scout_secret_escalate","secret_request"]);
  for (const name of ["secret_request","scout_secret_escalate"]) expect((await rpc("scout-test","tools/call",{name,arguments:{key:"phone",id:"scout-test"}})).result?.isError??true).toBe(true);
  expect((await rpc("other","tools/call",{name:"scout_secret_escalate",arguments:{id:"scout-test",key:"phone"}})).result.isError).toBe(true);
  expect(notices).toEqual([]);
  // The owner is asked in the scout's thread, in the pet's name; a second request waits for the first.
  const asked=await rpc("sibling","tools/call",{name:"scout_secret_escalate",arguments:{id:"scout-test",key:"phone",reason:"SMS code <b>"}});
  expect(JSON.parse(asked.result.content[0].text)).toEqual({status:"waiting_owner"});
  expect(notices).toHaveLength(1);expect(notices[0]).toStartWith("scout-test: ");
  for (const part of ["🤖 Sibling asks you","<code>phone</code>","SMS code &lt;b&gt;","/secret"]) expect(notices[0]).toContain(part);
  expect(JSON.parse((await rpc("sibling","tools/call",{name:"scout_secret_escalate",arguments:{id:"scout-test",key:"card"}})).result.content[0].text)).toEqual({status:"busy",key:"phone"});
  // Only the owner's /secret in that thread answers it; the value goes to the run under the asked key.
  const said:string[]=[];let removed=0;
  const input=(owner:boolean,text:string)=>({house:"work",pet:"scout-test",text,owner,edited:false,relayed:false,remove:async()=>{removed++;},notice:async(text:string)=>{said.push(text);},choose:async()=>undefined});
  expect(await scoutRequests.handle(input(false,"/secret nope"))).toBe(true);expect(given).toEqual([]);
  expect(await scoutRequests.handle(input(true,"/secret 5550100"))).toBe(true);
  await new Promise(resolve=>setTimeout(resolve,0));
  expect(removed).toBe(1);expect(given).toEqual([[{house:"work",pet:"scout-test"},"phone","5550100"]]);
  expect(here).toEqual([false]); // typed where others may read (no private chooser given): the run's private place asks
  expect(await scoutRequests.handle(input(true,"/secret again"))).toBe(true);expect(said.at(-1)).toContain("No active secret request");
  expect(unanswered).toEqual([]);
  scoutRequests.stop();
});

test("the owner's own run asks the owner directly, privately: /secret answers it as an escalation's would, one request at a time", async () => {
  const notices:string[]=[],given:unknown[]=[];
  const scouts={isScout:(caller:PetIdentity)=>caller.pet==="scout-own",ownerSecret:async(...args:unknown[])=>{given.push(args.slice(0,3));return {status:"given"};},secretUnanswered:()=>{},requestInstance:()=>0} as unknown as Scouts;
  const scoutRequests=new ScoutSecretRequests(scouts,async(c,text)=>{notices.push(`${c.pet}: ${text}`);});
  await scoutRequests.ask({house:"work",pet:"scout-own"},"city");
  expect(notices).toHaveLength(1);
  for (const part of ["scout-own: ","Your scout asks you for a secret","<code>city</code>","/secret"]) expect(notices[0]).toContain(part);
  expect(notices[0]).not.toContain("Sibling");
  await expect(scoutRequests.ask({house:"work",pet:"scout-own"},"date")).rejects.toThrow("your human is already asked for secret city");
  const input={house:"work",pet:"scout-own",text:"/secret Andorra",owner:true,edited:false,relayed:false,remove:async()=>{},notice:async()=>{},choose:async()=>undefined};
  expect(await scoutRequests.handle(input)).toBe(true);
  await new Promise(resolve=>setTimeout(resolve,0));
  expect(given).toEqual([[{house:"work",pet:"scout-own"},"city","Andorra"]]);
  // Its notice could not be put to the owner: nothing waits for it.
  const failing=new ScoutSecretRequests(scouts,async()=>{throw new Error("no private chat");});
  await expect(failing.ask({house:"work",pet:"scout-own"},"city")).rejects.toThrow("no private chat");
  expect(await failing.handle({...input,text:"/secret x"})).toBe(true);
  scoutRequests.stop();failing.stop();
});

test("scout decisions replace the question with an explicit completed decision",()=>{
  for(const [yes,no,approved,declined] of [
    ["Run","Cancel","Scout launch approved.","Scout launch cancelled."],
    ["Pass text","Drop","Text passed to 🤖 Sibling.","Text dropped. Nothing of it was sent."],
    ["Allow","Deny","Secret transfer approved.","Secret transfer denied."],
  ]) {
    const card=scoutDecision("Original question",yes!,no!,approved,declined);
    expect(card.view("yes").text).toBe(`<b>${approved}</b>`);
    expect(card.view("no").text).toBe(`<b>${declined}</b>`);
    expect("choices" in card.view("yes")).toBe(false);
  }
  const launch=scoutDecision("<b>Sibling wants to run General</b>","Run","Cancel","▶ Launched.","Cancelled.",true);
  expect(launch.view("yes").text).toBe("<b>Sibling wants to run General</b>\n\n<b>▶ Launched.</b>"); // a launch card keeps what was run
});

test("a decided scout card says its result once: its text ends with it, and the outcome is not written under it again", () => {
  const done=scoutDecision("<b>🏁 Reader #1 is done</b>","Close","Keep","Closed.","Kept: it waits for your messages.",true);
  expect(done.view("yes")).toMatchObject({ text: "<b>🏁 Reader #1 is done</b>\n\n<b>Closed.</b>", outcome: "Closed.", said: true });
  expect(done.view("no")).toMatchObject({ outcome: "Kept: it waits for your messages.", said: true });
});
