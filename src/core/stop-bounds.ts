/*
 * The stop's bound ladder (p6-design.md §4.7): every deadline of a stop counts from its signal, never from the step that
 * waits, so what ran before a wait never lengthens the stop. One rung each:
 *
 *   renewal exec timeout (60 s, the source's own)
 *     < lease wait and sign-in VMs (signal + 100 s)
 *     < hard stop (signal + 120 s: the daemon exits non-zero)
 *     < the service manager's kill (150 s: `ExitTimeOut`, `TimeoutStopSec`)
 *
 * and, apart, a disable's or a source failure's lease cap (3 min from its step 1), which no stop waits for again.
 */

/**
 * How long after the stop's signal everything of the sign-ins and their VMs may take, under one deadline: the renewals
 * and plugin leases under way (their new tokens are the only live ones until saved), the closing of the sign-in VMs
 * left, the first removals and boots under way and the sign-in requests unwinding. Each step takes what is left of it,
 * never time of its own; whatever still runs then is ended (a lease, with its fixed line) or left to the next start's
 * sweep (a VM).
 */
export const STOP_LEASE_WAIT_MS = 100_000;

/**
 * The stop's hard bound after its signal: past it the daemon exits non-zero, whatever it was doing. Between the lease
 * wait and it, the rest of the stop (the reload in flight, the plugins' drain and deactivation, the channels, the
 * gateway): measured at 4 to 5 ms on the gate fixture (`daemon.stop`'s line "the rest of the stop took N ms"); its worst
 * case by construction is the plugins' drain and deactivate, 5 s each, all plugins in parallel: its 20 s cover both.
 */
export const STOP_BOUND_MS = 120_000;

/** How long a disable (or a source's failure) waits for the plugin's open leases before it ends them (from its step 1). */
export const LEASE_CAP_MS = 180_000;

/**
 * What a service manager must give `house start` to stop before it kills it: the hard bound and half a minute above it,
 * so the bound is the daemon's own. systemd's default is 90 s; launchd's is shorter, and launchd may hold a job to less
 * than its `ExitTimeOut` (reported: 60 s).
 */
export const SERVICE_STOP_TIMEOUT_S = STOP_BOUND_MS / 1000 + 30;
