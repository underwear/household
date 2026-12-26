import type { PluginMigration, PluginSql } from "../../plugin-api/index.ts";
import type { Narrowing } from "./fields.ts";

/*
 * The installations added, one row per workspace and installation, in Household's database (`ctx.storage`, its own
 * table): the App's private key among them, so it travels in household.db and its backups, as household.yaml's secrets
 * travel. Read only by this plugin's code; a row deleted deletes its key at once. Written only within Household's calls
 * (`submit`, `disconnect`), synchronously, before each resolves: never from a timer or a renewal (the plugin contract,
 * `CredentialSourceContribution`).
 */

export const TABLE = "p_github_app__accounts";

/**
 * Its data's history (owner `github-app`), append only. Step 2: the rows of the unreleased builds before Household kept
 * its records of which workspaces have accounts (G2 v4.1) deleted, keys and all (Household's database overwrites what
 * is deleted): no account is ever kept that Household doesn't know of, so none is ever seen by a workspace made later
 * under its name. Their owners add them again.
 */
export const migrations: readonly PluginMigration[] = [
  `CREATE TABLE IF NOT EXISTS ${TABLE} (
    workspace TEXT NOT NULL, id TEXT NOT NULL, app_id TEXT NOT NULL, installation_id TEXT NOT NULL,
    private_key TEXT NOT NULL, repositories TEXT NOT NULL, permissions TEXT NOT NULL, label TEXT NOT NULL, added TEXT NOT NULL,
    PRIMARY KEY (workspace, id))`,
  `DELETE FROM ${TABLE}`,
];

/** An installation as it is kept. */
export interface Account {
  house: string;
  /** Its id in the workspace: the installation's (one account per installation per workspace). */
  id: string;
  appId: string;
  installationId: string;
  privateKey: string;
  narrowing: Narrowing;
  /** What the owner knows it as: the account it is installed on, as GitHub said. */
  label: string;
}

interface Row { workspace: string; id: string; app_id: string; installation_id: string; private_key: string; repositories: string; permissions: string; label: string }

const parsed = <T>(text: string, fallback: T): T => { try { return JSON.parse(text) as T; } catch { return fallback; } };

const accountOf = (row: Row): Account => ({
  house: row.workspace, id: row.id, appId: row.app_id, installationId: row.installation_id, privateKey: row.private_key, label: row.label,
  narrowing: { repositories: parsed<string[]>(row.repositories, []), permissions: parsed<Narrowing["permissions"]>(row.permissions, {}) },
});

export class Accounts {
  constructor(private readonly db: PluginSql) {}

  /** The workspace's installations, by id. */
  list(house: string): Account[] {
    return this.db.query<Row>(`SELECT * FROM ${TABLE} WHERE workspace=? ORDER BY id`).all(house).map(accountOf);
  }

  /** Every installation of every workspace (what is redacted from the start). */
  all(): Account[] {
    return this.db.query<Row>(`SELECT * FROM ${TABLE} ORDER BY workspace, id`).all().map(accountOf);
  }

  get(house: string, id: string): Account | undefined {
    const row = this.db.query<Row>(`SELECT * FROM ${TABLE} WHERE workspace=? AND id=?`).get(house, id);
    return row ? accountOf(row) : undefined;
  }

  /** Added, within the plugin's call (an installation the workspace has is refused before: never replaced in place). */
  put(account: Account, added: string): void {
    this.db.run(`INSERT INTO ${TABLE}(workspace,id,app_id,installation_id,private_key,repositories,permissions,label,added) VALUES(?,?,?,?,?,?,?,?,?)
      ON CONFLICT(workspace,id) DO UPDATE SET app_id=excluded.app_id, installation_id=excluded.installation_id, private_key=excluded.private_key,
      repositories=excluded.repositories, permissions=excluded.permissions, label=excluded.label`,
    [account.house, account.id, account.appId, account.installationId, account.privateKey, JSON.stringify(account.narrowing.repositories), JSON.stringify(account.narrowing.permissions), account.label, added]);
  }

  /** Deleted, its key with it. */
  delete(house: string, id: string): boolean {
    return this.db.run(`DELETE FROM ${TABLE} WHERE workspace=? AND id=?`, [house, id]).changes > 0;
  }
}
