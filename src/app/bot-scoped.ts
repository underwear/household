/** One store or service that keeps something of a bot by its name: what a bot's deletion clears of it (`forgetBot`). */
export interface BotScoped {
  /** What it is, as the scan of bot-scoped state names it (test/app/bot-scoped.test.ts). */
  readonly scope: string;
  /**
   * Forgets everything of the bot it keeps; idempotent (a deletion cut off runs it again). `incarnation`: the deleted
   * one (retired by then), when known.
   */
  forgetBot(house: string, pet: string, incarnation?: string): void | Promise<void>;
}

/**
 * Every store and service that keeps something of a bot by its name, in one place, registered by the composition root:
 * a bot's deletion forgets the bot in each (`forget`), the records first (one transaction), then the live services in
 * the order registered. A bot made again under its name, in that very reload or later, finds nothing of the deleted one.
 */
export class BotScopes {
  constructor(private readonly records: BotScoped, private readonly live: readonly BotScoped[]) {}

  /** The scopes registered, in the order they are forgotten. */
  scopes(): string[] { return [this.records.scope, ...this.live.map((each) => each.scope)]; }

  async forget(house: string, pet: string, incarnation?: string): Promise<void> {
    await this.records.forgetBot(house, pet, incarnation);
    for (const each of this.live) await each.forgetBot(house, pet, incarnation);
  }
}
