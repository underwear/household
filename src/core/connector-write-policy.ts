import { z } from "zod";

export const connectorWritePolicySchema = z.enum(["disabled", "approval", "auto"]);
export type ConnectorWritePolicy = z.infer<typeof connectorWritePolicySchema>;
/** Old connections retain their explicit read/write permission until the owner changes it. */
export const connectorWritePolicy = (policy: ConnectorWritePolicy | undefined, writable: boolean): ConnectorWritePolicy => policy ?? (writable ? "auto" : "disabled");
/**
 * A write policy as an older Household's entry has it: its own when it is one of the three; the old connections'
 * explicit permission (`writable`) when it has none; read only when it holds anything else (never wider).
 */
export const adoptedPolicy = (policy: unknown, writable: boolean): ConnectorWritePolicy => {
  if (policy === undefined) return connectorWritePolicy(undefined, writable);
  const parsed = connectorWritePolicySchema.safeParse(policy);
  return parsed.success ? parsed.data : "disabled";
};
export const connectorAccessSchema = z.strictObject({
  pets: z.array(z.string().min(1).max(64)).max(100),
  writePolicy: connectorWritePolicySchema.optional(),
});
export const CONNECTOR_ACCESS_OPTIONS = [
  { value: "disabled", label: "Read only", description: "Bots can read. Nothing in the account changes." },
  { value: "approval", label: "Ask me first", description: "Every change comes to your chat for approval. Nothing changes until you approve." },
  { value: "auto", label: "Full access", description: "Bots can read and make supported changes without asking." },
] as const;
export const connectorAccessWords = (policy: ConnectorWritePolicy) => policy === "approval" ? "ask me first" : policy === "auto" ? "full access" : "read only";
