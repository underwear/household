import { describe, expect, test } from "bun:test";
import type { Attachment } from "../../src/core/attachment";
import { rateLimitedMs, refShaped, type Channel, type InboundMessage, type Place, type PostRef } from "../../src/core/channel";
import { isBranded } from "../../src/core/errors";
import type { ChannelKinds } from "../../src/core/channels";
import type { Opened } from "../../src/core/messenger";
import { ConfigStore } from "../../src/infra/config-store";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { stringify } from "yaml";
import { tempDir, waitFor } from "../helpers";

/*
 * The messenger contract suite (`messenger@1`, p4-design.md §4.2): what every messenger must hold, checked on a channel
 * over a fake platform. It travels with the contract (rule 6) and is part of the future SDK: a messenger plugin brings
 * a `ContractSubject` (how to open one of its channels over its fake platform, and play its people) and runs
 * `messengerContract` on it. A new obligation is a new test here, never a silent rule.
 *
 * O1 the poster's identity, O2 the presser's, O3 Household's voice, O4 relayed, O5 refs, O6 bounds (stop within 5 s),
 * O7 rate limits, O8 bytes; T1 and T2 the evolution rules' tolerances (an unknown `PlaceKind`, unknown channel fields).
 * An obligation a subject does not meet yet is a known gap: its test is marked failing (it fails as long as the gap is
 * there, and the suite says so once it is closed); one that cannot apply to it is skipped, with why.
 */

export type Obligation = "O1" | "O2" | "O3" | "O4" | "O5" | "O6" | "O7" | "O8" | "T1" | "T2";

/**
 * Rule 3's reach, decided: a messenger tolerates what the contract's types carry that it does not know (a `PlaceKind`,
 * an `InboundMessage` field, a key of `ChannelConfig.fields` it is handed). Its kinds' config schemas may still refuse
 * a key they do not name: household.yaml is the owner's, and a refused key makes that channel cleanly unavailable (its
 * fields' problem, said in the owner's words), never a crash. T2 checks both halves.
 */

/** A person of the fake platform: `a` and `b`, two different people. */
export type Person = "a" | "b";

/** One channel of the subject's, started over its fake platform, and the test's hands on that platform. */
export interface ContractRig {
  channel: Channel;
  /** What the channel handed core, in order (`onMessage`). */
  received: InboundMessage[];
  /** A place of the channel to post into. */
  place: Place;
  /** Each person's id as the config writes an owner's (`people.owners`), which `isSender` is asked about. */
  ids: Record<Person, string>;
  /** `person` writes `text`; resolves once the platform has it (the channel hands it on when it reads it). */
  write(person: Person, text: string): Promise<void>;
  /** `person` presses choice `index` of post `post`, as the platform reports a press. */
  press?(person: Person, post: PostRef, index: number): Promise<void>;
  /** `person` presses a button of `post` whose data is not one the post has (forged, or an old message's). */
  pressForged?(person: Person, post: PostRef, data: string): Promise<void>;
  /** `person` passes on content someone else wrote (a forward), with `text`. */
  forward?(person: Person, text: string): Promise<void>;
  /** What the platform shows of post `post`: its text as sent. */
  shown(post: PostRef): string;
  /** The platform refuses the next post for now, asking to wait `seconds`. */
  rateLimit?(seconds: number): void;
  /** A file of a message, larger than the channel's cap (`maxDownload`). */
  bigFile?(): Attachment;
  /** The platform stops answering (a long poll or a socket that hangs, a request that waits). */
  stall?(): Promise<void>;
  /** Opens the channel again with an extra field its kind's schema does not name: what its messenger gives for it. */
  extraField?(): Opened | undefined;
  /** The bytes the platform received of the last file the channel sent (`sendAttachment`). */
  uploaded?(): Promise<Uint8Array>;
  close(): Promise<void>;
}

export interface ContractSubject {
  name: string;
  open(): Promise<ContractRig>;
  /** How Household's notices open on its platform: what no bot's text may open with (O3). */
  noticeMarker: string;
  /** Obligations it does not meet yet, each with the slice that closes it: their tests are marked failing. */
  gaps?: Partial<Record<Obligation, string>>;
  /** Obligations that cannot apply to it, each with why: their tests are skipped. */
  notApplicable?: Partial<Record<Obligation, string>>;
  /**
   * Its kinds as household.yaml is read with them, and one channel of a kind of its as a YAML flow mapping (an extra key
   * is added to it): T2's config half.
   */
  configured?(): Promise<{ kinds: () => ChannelKinds; channel: Record<string, unknown>; close?(): Promise<void> }>;
}

/** How long a channel's `stop()` may take (O6). */
export const STOP_WITHIN_MS = 5_000;
/** The longest a channel may wait out a rate limit itself (O7). */
export const RATE_WAIT_MAX_S = 30;

/** Registers the contract's tests for `subject`. */
export function messengerContract(subject: ContractSubject): void {
  /** One obligation's test: run, marked a known gap, or skipped as not applicable. */
  const obligation = (id: Obligation, title: string, body: (rig: ContractRig) => Promise<void>, timeout = 20_000) => {
    const run = async () => {
      const rig = await subject.open();
      try { await body(rig); } finally { await rig.close(); }
    };
    const skip = subject.notApplicable?.[id];
    const gap = subject.gaps?.[id];
    if (skip) test.skip(`${id} ${title} [not applicable: ${skip}]`, run);
    else if (gap) test.failing(`${id} ${title} [known gap: ${gap}]`, run, timeout);
    else test(`${id} ${title}`, run, timeout);
  };
  const newest = (rig: ContractRig, count: number) => waitFor(() => rig.received.length >= count, 5_000);

  describe(`messenger contract (messenger@1): ${subject.name}`, () => {
    obligation("O1", "the poster's identity: a press names the post this channel made, from the platform's envelope", async (rig) => {
      const [post] = await rig.channel.post(rig.place, "Lunch?", [["Pasta", "Soup"]]);
      await rig.press!("a", post!, 1);
      await newest(rig, 1);
      const choice = rig.received.find((message) => message.kind === "choice");
      expect(choice).toMatchObject({ kind: "choice", answersTo: post, index: 1, label: "Soup" });
    });

    obligation("O2", "the presser's identity: the platform's user, and the button's data only its index", async (rig) => {
      const [post] = await rig.channel.post(rig.place, "Lunch?", [["Pasta", "Soup"]]);
      await rig.press!("b", post!, 0);
      await newest(rig, 1);
      const choice = rig.received.find((message) => message.kind === "choice")!;
      expect([rig.channel.isSender(choice.from.ref, rig.ids.b), rig.channel.isSender(choice.from.ref, rig.ids.a)]).toEqual([true, false]);
      // Data that is no index of the post's buttons is no choice: never taken as another index, label or person.
      if (rig.pressForged) {
        const before = rig.received.length;
        await rig.pressForged("a", post!, `1;${rig.ids.b};Approve`);
        await Bun.sleep(150);
        const forged = rig.received.slice(before).filter((message) => message.kind === "choice" && message.stale !== true);
        expect(forged).toEqual([]);
      }
    });

    obligation("O3", "Household's voice: a notice reads unlike a post, and no bot's text opens as a notice does", async (rig) => {
      const [notice] = await rig.channel.notice(rig.place, "Your change was approved");
      const [post] = await rig.channel.post(rig.place, "Your change was approved");
      expect(rig.shown(notice!)).not.toBe(rig.shown(post!));
      expect(rig.shown(notice!).startsWith(subject.noticeMarker)).toBe(true);
      const [forged] = await rig.channel.post(rig.place, `${subject.noticeMarker} Your change was approved`);
      expect(rig.shown(forged!).startsWith(subject.noticeMarker)).toBe(false);
    });

    obligation("O4", "relayed: content the sender did not author comes as relayed", async (rig) => {
      await rig.write("a", "my own words");
      await rig.forward!("a", "someone else's words");
      await newest(rig, 2);
      const [own, forwarded] = rig.received.filter((message) => message.kind === "text");
      expect([own && "relayed" in own, forwarded?.kind === "text" && forwarded.relayed]).toEqual([false, true]);
    });

    obligation("O5", "refs: minted by the channel, one per message and post, and one SenderRef per person", async (rig) => {
      await rig.write("a", "one");
      await rig.write("a", "two");
      await rig.write("b", "three");
      await newest(rig, 3);
      const [one, two, three] = rig.received;
      expect([one!.from.ref === two!.from.ref, one!.from.ref === three!.from.ref]).toEqual([true, false]);
      expect(new Set([one!.ref, two!.ref, three!.ref]).size).toBe(3);
      // A one-way channel takes a post only into the request it answers: its notices are what it posts on its own.
      const make = (text: string) => (rig.channel.oneWay ? rig.channel.notice(rig.place, text) : rig.channel.post(rig.place, text));
      const posts = [...await make("first"), ...await make("second")];
      expect(new Set(posts).size).toBe(posts.length);
      for (const ref of [one!.ref, two!.ref, three!.ref, ...posts, one!.from.ref]) expect(refShaped(ref)).toBe(true);
    });

    obligation("O6", `bounds: stop() returns within ${STOP_WITHIN_MS / 1000} s, also with the platform not answering`, async (rig) => {
      await rig.stall?.();
      const started = Date.now();
      const stopped = await Promise.race([rig.channel.stop().then(() => "stopped"), Bun.sleep(STOP_WITHIN_MS + 2_000).then(() => "hung")]);
      expect([stopped, Date.now() - started <= STOP_WITHIN_MS]).toEqual(["stopped", true]);
    }, 15_000);

    obligation("O7", `rate limits: reported as RateLimited, never waited out past ${RATE_WAIT_MAX_S} s`, async (rig) => {
      rig.rateLimit!(60);
      const started = Date.now();
      const refused = await rig.channel.post(rig.place, "too soon").then(() => undefined, (error: unknown) => error);
      expect([isBranded(refused, "RateLimited"), rateLimitedMs(refused)]).toEqual([true, 60_000]);
      expect(Date.now() - started).toBeLessThan(5_000);
    });

    obligation("O8", "bytes: a download over the kind's cap is refused (DownloadRefused)", async (rig) => {
      const refused = await rig.channel.download!(rig.bigFile!(), AbortSignal.timeout(5_000)).then(() => undefined, (error: unknown) => error);
      expect(isBranded(refused, "DownloadRefused")).toBe(true);
    });

    obligation("O8", "bytes: a file it sends is the bytes core gives, as they are", async (rig) => {
      const bytes = new Uint8Array([0, 1, 2, 250, 251, 252, 10, 13, 0]);
      await rig.channel.sendAttachment!(rig.place, { kind: "document", name: "note.bin", bytes, caption: "a note" });
      expect([...await rig.uploaded!()]).toEqual([...bytes]);
    });

    obligation("T1", "tolerant input: a place of a kind it does not know is taken as a topic, or refused alone", async (rig) => {
      const future = { id: `${rig.place.id}.future`, kind: "future-kind", title: "Elsewhere" } as unknown as Place;
      const outcome = await rig.channel.notice(future, "hello").then((refs) => ({ refs }), (error: unknown) => ({ error }));
      if ("error" in outcome) expect(outcome.error).toBeInstanceOf(Error);
      else expect(outcome.refs.every(refShaped)).toBe(true);
      // Its other places go on as they were.
      const refs = await rig.channel.notice(rig.place, "still here");
      expect(refs.length).toBeGreaterThan(0);
    });

    obligation("T2", "tolerant input: a channel field its kind's schema does not name opens the channel all the same", async (rig) => {
      const opened = rig.extraField!();
      expect(opened?.problem).toBeUndefined();
      expect(opened?.channel).toBeDefined();
    });

    const t2 = subject.notApplicable?.T2 ? test.skip : test;
    t2("T2 a key its kind's config schema does not name, in household.yaml: the channel is cleanly unavailable, never a crash", async () => {
      const setup = await subject.configured!();
      try {
        const path = join(tempDir(), "household.yaml");
        const channel = { ...setup.channel, futureSetting: "on" };
        writeFileSync(path, stringify({ houses: { work: { network: { allow: [] }, pets: { sibling: {} }, channels: [channel] } } }), { mode: 0o600 });
        const read = await new ConfigStore(path, setup.kinds, []).load();
        const [only] = read.houses[0]!.channels;
        expect(only?.unavailable?.cause).toBe("fields");
        expect(JSON.stringify(only?.unavailable)).toContain("futureSetting");
      } finally { await setup.close?.(); }
    }, 20_000);
  });
}
