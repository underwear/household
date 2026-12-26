import type { PluginKv, PluginLib, PluginSql, PluginTurns, TurnEvent, TurnStatus } from "../../plugin-api/index.ts";
import type { CronJob, CronOutcome, CronRun, CronView } from "./api-types.ts";
import { BODY_MAX, NAME_MAX, type CronInputs, type Fields, type Refuse } from "./inputs.ts";

/** A run not finished yet: its message still queued, being typed, or with its bot. */
const UNFINISHED = "('received','dispatching','delivered')";
/** The household's timezone the tasks were last planned in (a key Household kept before this was a plugin). */
const ZONE_KEY = "cron.timezone";

/**
 * A run's outcome as people read it, and its tone (the design's state colours), as the routes give it with each run. A
 * task runs in the bot's own session, posted nowhere: a finished one is done, not "replied"; one in which a Household
 * tool failed (a reply or a file that reached nobody, say) says so, with what failed in its `error`.
 */
export function runOutcome(run: { status: string; error: string | null }): CronOutcome {
  switch (run.status) {
    case "received": return { label: "Queued", tone: "busy" };
    case "dispatching": return { label: "Sending", tone: "busy" };
    case "delivered": return { label: "Running", tone: "busy" };
    case "answered": return run.error ? { label: "Done, a step failed", tone: "danger" } : { label: "Done", tone: "idle" };
    default: return { label: "Failed", tone: "danger" };
  }
}

/** A task's row: its job, and the turn target Household issued for its bot (none on a row from before targets). */
export type JobRow = CronJob & { target: string | null };

/**
 * The bots' scheduled tasks in Household's database (`ctx.storage`: the tables they had before this was a plugin,
 * `cron_jobs`, `cron_runs`, `cron_events`, granted by Household's registry). Every bot is named by the caller as
 * Household resolved it (the relay's identity for a tool, the owner's path for a route), never by a tool's arguments,
 * and every query of a bot's tasks is scoped to it (`house = ? AND pet = ?`): who may see or change a task is this
 * plugin's to hold (p5-design.md §4.2, n6). A task fires through `ctx.turns`: its run row and its turn in one
 * transaction (the turn joins it, admitted after it commits); a run follows its message as `ctx.turns.on` tells it,
 * after commit, in a transaction of its own; `reconcile` catches a run up with the message's status (the truth).
 */
export class CronStore {
  private timezone: string;
  constructor(
    private readonly db: PluginSql,
    private readonly turns: Pick<PluginTurns, "schedule" | "status">,
    private readonly kv: Pick<PluginKv, "get" | "set">,
    private readonly inputs: CronInputs,
    private readonly schedule: PluginLib["schedule"],
    private readonly refuse: Refuse,
  ) {
    this.timezone = kv.get(ZONE_KEY) ?? "UTC";
  }

  /** The timezone the tasks are planned in now. */
  zone(): string { return this.timezone; }

  /**
   * The household's timezone is `timezone` now: every scheduled task planned again in it (a repeat's next occurrence, a
   * one-time task's local datetime), each change in its history, and the zone kept. Nothing when it is the one planned in.
   */
  setTimezone(timezone: string, now: number): void {
    new Intl.DateTimeFormat("en", { timeZone: timezone }).format();
    if (timezone === this.timezone) return;
    this.db.transaction(() => {
      for (const job of this.db.query<JobRow>("SELECT * FROM cron_jobs WHERE state='scheduled'").all()) {
        const at = job.cron ? this.schedule.next(job.cron, timezone, now) : this.schedule.local(job.localAt!, timezone);
        this.db.run("UPDATE cron_jobs SET at=?,revision=revision+1,updated=? WHERE id=?", [at, new Date(now).toISOString(), job.id]);
        this.audit(job.id, "timezone", `Household timezone changed to ${timezone}; next due ${at}`, now);
      }
      this.kv.set(ZONE_KEY, timezone);
    });
    this.timezone = timezone;
  }

  view(house: string, pet: string): CronView {
    const jobs = this.db.query<JobRow>("SELECT * FROM cron_jobs WHERE house=? AND pet=? ORDER BY (state='scheduled') DESC,created DESC LIMIT 500").all(house, pet);
    const runs = this.db.query<Omit<CronRun, "outcome">>("SELECT r.* FROM cron_runs r JOIN cron_jobs j ON j.id=r.job WHERE j.house=? AND j.pet=? ORDER BY r.id DESC LIMIT 200").all(house, pet);
    return {
      timezone: this.timezone,
      jobs: jobs.map(shown),
      runs: runs.map((run) => ({ ...run, outcome: runOutcome(run) })),
      events: this.db.query<CronView["events"][number]>("SELECT e.* FROM cron_events e JOIN cron_jobs j ON j.id=e.job WHERE j.house=? AND j.pet=? ORDER BY e.id DESC LIMIT 300").all(house, pet),
    };
  }

  get(house: string, pet: string, id: string): CronJob {
    return shown(this.row(house, pet, id));
  }

  private row(house: string, pet: string, id: string): JobRow {
    const job = this.db.query<JobRow>("SELECT * FROM cron_jobs WHERE house=? AND pet=? AND id=?").get(house, pet, id);
    if (!job) throw this.refuse("Scheduled task not found", 404);
    return job;
  }

  private fields(input: unknown, now: number): Pick<CronJob, "name" | "body" | "at" | "cron" | "localAt"> {
    const parsed = this.inputs.fields.safeParse(input);
    if (!parsed.success) {
      throw this.refuse(`Expected name (1–${NAME_MAX} characters), body (1–${BODY_MAX} characters, without Household's tags; keep longer instructions in a file or memory and point to it), and either a local datetime in at or a cron expression`);
    }
    const { name, body, at, cron } = parsed.data as Fields;
    if (cron !== undefined) {
      if (at !== undefined) throw this.refuse("Use either at or cron");
      return { name, body, at: this.schedule.next(cron, this.timezone, now), cron, localAt: null };
    }
    if (!at) throw this.refuse("Use either at or cron");
    const date = Date.parse(this.schedule.local(at, this.timezone));
    if (!Number.isFinite(date) || date <= now) throw this.refuse("at must be in the future");
    return { name, body, at: new Date(date).toISOString(), cron: null, localAt: at };
  }

  /** Its message's new status, on the run, as of `at`: `delivered` and `finished` stamped as it reaches them, and an event. */
  private moved(message: number, to: TurnStatus, at: string, detail: string, caughtUp = false): void {
    // Caught up straight to answered (its delivered missed): it was delivered too, by then at the latest.
    this.db.run(
      `UPDATE cron_runs SET status=?1,
        delivered=CASE WHEN ?1='delivered' OR (?4=1 AND ?1='answered' AND delivered IS NULL) THEN ?3 ELSE delivered END,
        finished=CASE WHEN ?1 IN ('answered','failed') THEN ?3 ELSE finished END
        WHERE message=?2`,
      [to, message, at, caughtUp ? 1 : 0],
    );
    this.db.run("INSERT INTO cron_events (job,at,kind,detail) SELECT job,?3,?1,?4 FROM cron_runs WHERE message=?2", [to, message, at, detail]);
  }

  /**
   * What `ctx.turns.on` tells of a task's message, on its run, in a transaction of its own (after core's committed): its
   * status; its agent took it (`started`), finished with its answer, failed with its error, or a Household tool failed in
   * it (the run goes on, but what the step was for may not have happened: said on it).
   */
  turnEvent(event: TurnEvent): void {
    this.db.transaction(() => {
      const id = event.message;
      if (event.kind === "status") this.moved(id, event.to, event.at, `Message ${id}`);
      else if (event.kind === "started") {
        this.db.run("UPDATE cron_runs SET started=COALESCE(started,?) WHERE message=?", [event.at, id]);
        this.db.run("INSERT INTO cron_events (job,at,kind,detail) SELECT job,?,'started','Agent accepted message ' || message FROM cron_runs WHERE message=?", [event.at, id]);
      } else if (event.kind === "finished") {
        this.db.run("UPDATE cron_runs SET result=? WHERE message=?", [(event.text ?? "").slice(0, 32_000), id]);
      } else if (event.kind === "failed") {
        this.db.run("UPDATE cron_runs SET error=? WHERE message=?", [(event.text ?? "").slice(0, 4000), id]);
      } else {
        const note = `${(event.text ?? "a Household tool").slice(0, 200)} failed`;
        this.db.run("UPDATE cron_runs SET error=substr(CASE WHEN error IS NULL OR error='' THEN ? ELSE error || '; ' || ? END,1,4000) WHERE message=?", [note, note, id]);
        this.db.run("INSERT INTO cron_events (job,at,kind,detail) SELECT job,?,'tool-failed',? FROM cron_runs WHERE message=?", [event.at, note, id]);
      }
    });
  }

  /**
   * Unfinished runs caught up with their messages' statuses (`ctx.turns.status`, the truth): a status change whose event
   * was missed (its listener failed, or it came while this plugin was off) is written now, said so, as of `now`. Of one
   * job, or of every job. How many moved.
   */
  reconcile(job: string | undefined, now: number): number {
    const runs = job === undefined
      ? this.db.query<{ message: number; status: TurnStatus }>(`SELECT message, status FROM cron_runs WHERE status IN ${UNFINISHED}`).all()
      : this.db.query<{ message: number; status: TurnStatus }>(`SELECT message, status FROM cron_runs WHERE job=? AND status IN ${UNFINISHED}`).all(job);
    if (runs.length === 0) return 0;
    const statuses = this.turns.status(runs.map((run) => run.message));
    const behind = runs.filter((run) => statuses[run.message] !== undefined && statuses[run.message] !== run.status);
    if (behind.length === 0) return 0;
    const at = new Date(now).toISOString();
    this.db.transaction(() => { for (const run of behind) this.moved(run.message, statuses[run.message]!, at, `Message ${run.message} (caught up)`, true); });
    return behind.length;
  }

  private audit(id: string, kind: string, detail: string, now: number): void {
    this.db.run("INSERT INTO cron_events (job, at, kind, detail) VALUES (?,?,?,?)", [id, new Date(now).toISOString(), kind, detail]);
  }

  /** A new task of `pet`'s, for `target` (the turn target Household issued for the bot). */
  create(house: string, pet: string, target: string, input: unknown, now: number): CronJob {
    const fields = this.fields(input, now);
    return this.db.transaction(() => {
      const count = this.db.query<{ n: number }>("SELECT count(*) AS n FROM cron_jobs WHERE house=? AND pet=? AND state='scheduled'").get(house, pet)!.n;
      if (count >= 100) throw this.refuse("At most 100 pending tasks per bot", 409);
      const id = crypto.randomUUID();
      const date = new Date(now).toISOString();
      this.db.run(
        "INSERT INTO cron_jobs (id,house,pet,name,body,at,cron,localAt,revision,state,created,updated,target) VALUES (?,?,?,?,?,?,?,?,1,'scheduled',?,?,?)",
        [id, house, pet, fields.name, fields.body, fields.at, fields.cron, fields.localAt, date, date, target],
      );
      this.audit(id, "created", JSON.stringify(fields), now);
      return this.get(house, pet, id);
    });
  }

  update(house: string, pet: string, id: string, revision: unknown, input: unknown, now: number): CronJob {
    const fields = this.fields(input, now);
    return this.db.transaction(() => {
      this.editable(house, pet, id, revision);
      this.db.run("UPDATE cron_jobs SET name=?,body=?,at=?,cron=?,localAt=?,revision=revision+1,updated=? WHERE id=? AND house=? AND pet=?",
        [fields.name, fields.body, fields.at, fields.cron, fields.localAt, new Date(now).toISOString(), id, house, pet]);
      this.audit(id, "updated", JSON.stringify(fields), now);
      return this.get(house, pet, id);
    });
  }

  private editable(house: string, pet: string, id: string, revision: unknown): void {
    const job = this.row(house, pet, id);
    if (job.state !== "scheduled") throw this.refuse("Task has already fired or been deleted; create a new task", 409);
    if (!Number.isInteger(revision) || revision !== job.revision) throw this.refuse("Task changed; read it again before editing", 409);
  }

  delete(house: string, pet: string, id: string, revision: unknown, now: number): CronJob {
    return this.db.transaction(() => {
      this.editable(house, pet, id, revision);
      this.db.run("UPDATE cron_jobs SET state='deleted',revision=revision+1,updated=? WHERE id=? AND house=? AND pet=?", [new Date(now).toISOString(), id, house, pet]);
      this.audit(id, "deleted", "Future dispatch cancelled; in-flight runs are unaffected; history retained", now);
      return this.get(house, pet, id);
    });
  }

  /** The bot's scheduled tasks gone, with their runs and events: a bot made later under its name has none. */
  purge(house: string, pet: string): void {
    this.db.transaction(() => {
      const jobs = "SELECT id FROM cron_jobs WHERE house=? AND pet=?";
      this.db.run(`DELETE FROM cron_events WHERE job IN (${jobs})`, [house, pet]);
      this.db.run(`DELETE FROM cron_runs WHERE job IN (${jobs})`, [house, pet]);
      this.db.run("DELETE FROM cron_jobs WHERE house=? AND pet=?", [house, pet]);
    });
  }

  /** The names of the workspace with tasks (any state): what a bot's deletion still has to clear. */
  pets(house: string): string[] {
    return this.db.query<{ pet: string }>("SELECT DISTINCT pet FROM cron_jobs WHERE house=?").all(house).map((row) => row.pet);
  }

  /** The (workspace, bot) pairs with scheduled tasks that have no turn target yet: rows from before targets. */
  targetless(): { house: string; pet: string }[] {
    return this.db.query<{ house: string; pet: string }>("SELECT DISTINCT house, pet FROM cron_jobs WHERE target IS NULL AND state='scheduled' ORDER BY house, pet").all();
  }

  /** The bot's scheduled tasks without a target given `target` (Household issued it as it took them over). How many. */
  adopted(house: string, pet: string, target: string): number {
    return this.db.run("UPDATE cron_jobs SET target=? WHERE house=? AND pet=? AND target IS NULL AND state='scheduled'", [target, house, pet]).changes;
  }

  /** Scheduled tasks due by `now`, the earliest first. */
  due(now: number): JobRow[] {
    return this.db.query<JobRow>("SELECT * FROM cron_jobs WHERE state='scheduled' AND at<=? ORDER BY at,id").all(new Date(now).toISOString());
  }

  /**
   * Fires `job` if it is still as read and due, for its target: its run and its turn in one transaction (`ctx.turns
   * .schedule` joins it; Household admits the turn once it committed). The turn's message id, or undefined when nothing
   * fired (changed meanwhile, or a recurring task's last run still unfinished: that occurrence skipped).
   */
  fire(job: JobRow, now: number): number | undefined {
    return this.db.transaction(() => {
      const current = this.row(job.house, job.pet, job.id);
      if (current.state !== "scheduled" || current.revision !== job.revision || Date.parse(current.at) > now || current.target === null) return undefined;
      const date = new Date(now).toISOString();
      const next = current.cron ? this.schedule.next(current.cron, this.timezone, now) : undefined;
      // Keep at most one unfinished run of a recurring task. Missed occurrences are coalesced. Its runs caught up with
      // their messages first: one finished whose event was missed does not hold the task up.
      if (next) this.reconcile(job.id, now);
      const active = this.db.query<{ n: number }>(`SELECT count(*) AS n FROM cron_runs WHERE job=? AND status IN ${UNFINISHED}`).get(job.id)!.n;
      if (next && active) {
        this.db.run("UPDATE cron_jobs SET at=?,revision=revision+1,updated=? WHERE id=?", [next, date, job.id]);
        this.audit(job.id, "skipped", "Previous run still queued or delivered; next due " + next, now);
        return undefined;
      }
      // Its message written and framed by Household, in this transaction; admitted once it committed.
      const message = this.turns.schedule(current.target, { id: current.id, name: current.name, body: current.body, scheduled: current.at, repeat: current.cron });
      this.db.run("INSERT INTO cron_runs (job,name,body,scheduled,queued,message,status) VALUES (?,?,?,?,?,?,'received')", [job.id, current.name, current.body, current.at, date, message]);
      this.db.run("UPDATE cron_jobs SET state=?,at=?,revision=revision+1,updated=? WHERE id=?", [next ? "scheduled" : "fired", next ?? current.at, date, job.id]);
      this.audit(job.id, "queued", `Message ${message}; scheduled for ${current.at}`, now);
      return message;
    });
  }
}

/** A task as the routes and tools show it: without its turn target, which is Household's and the plugin's only. */
function shown(row: JobRow): CronJob {
  const job: Partial<JobRow> = { ...row };
  delete job.target;
  return job as CronJob;
}
