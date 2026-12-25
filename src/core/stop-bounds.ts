/**
 * How long a stop waits for the sign-in renewals under way before it stops anything else: their new tokens are the
 * only live ones until they are saved.
 */
export const STOP_RENEWAL_WAIT_MS = 120_000;

/**
 * What a service manager must give `house start` to stop before it kills it: the renewal wait and a minute for the rest
 * of the stop (the plugins' drain, the reload in flight, the channels). launchd's default is 20 s, systemd's 90 s.
 */
export const SERVICE_STOP_TIMEOUT_S = STOP_RENEWAL_WAIT_MS / 1000 + 60;
