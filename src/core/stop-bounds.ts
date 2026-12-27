/**
 * How long, from the start of a stop, everything of the sign-in VMs may take, under one deadline: the wait for the
 * renewals under way (their new tokens are the only live ones until saved), the closing of what is left, the first
 * removals under way and the sign-in requests unwinding. Each step takes what is left of it, never time of its own;
 * whatever still runs at the deadline is left to the next start's sweep.
 */
export const STOP_RENEWAL_WAIT_MS = 120_000;

/**
 * What a service manager must give `house start` to stop before it kills it: the sign-in VMs' deadline
 * (`STOP_RENEWAL_WAIT_MS`) and half a minute reserved for the rest of the stop (the plugins' drain and deactivation, 5 s
 * each, the reload in flight, the channels). systemd's
 * default is 90 s; launchd's is shorter, and launchd may hold a job to less than its `ExitTimeOut` (reported: 60 s).
 */
export const SERVICE_STOP_TIMEOUT_S = STOP_RENEWAL_WAIT_MS / 1000 + 30;
