/**
 * Ctrl-C while `cancel` applies: it runs (what the command began ends in the daemon too, nothing is left waiting there),
 * then the command ends as interrupted. Undone by the function it gives.
 */
export function onInterrupt(cancel: () => Promise<unknown>): () => void {
  const interrupted = () => { void cancel().catch(() => undefined).finally(() => process.exit(130)); };
  process.once("SIGINT", interrupted);
  return () => { process.off("SIGINT", interrupted); };
}
