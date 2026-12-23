import type { Opened, MessengerContribution } from "../../core/messenger";
import { defaultPet, petPlaceKey, type ChannelConfig } from "../../core/channels";
import { houseFeatures } from "../../core/house-features";
import type { House } from "../../core/household";
import { HttpChannel, HttpListener, httpTokenDigest, type HttpLog } from "./index";
import { endpointSettings } from "./kind";

/** Where an HTTP endpoint listens, as its server is known: one per address and port. */
const listenerKey = (config: ChannelConfig) => { const { bindAddress, port } = endpointSettings(config.fields); return `${bindAddress}|${port}`; };
/** An HTTP endpoint the house may open: the beta is on there, and the port is not the daemon's own. */
const allowed = (house: House, config: ChannelConfig, reserved: ReadonlySet<number>) => houseFeatures(house).httpChannels && !reserved.has(endpointSettings(config.fields).port);

/**
 * The HTTP endpoints' messenger (beta, a house's `httpChannels`): endpoints share one server per address and port,
 * bound here so a port in use refuses the channel; one that is no longer wanted closes first, so an endpoint moving to
 * another address on the same port gets it. An endpoint is the same channel while its address, path, header and token
 * are (the token by its digest: no copy of it kept here); what it answers changes in place.
 */
export function httpMessenger(log: HttpLog): MessengerContribution {
  let listeners = new Map<string, HttpListener>();
  /** The last call's endpoints by id, with what they are (`connection`). */
  let channels = new Map<string, { connection: string; channel: HttpChannel }>();
  return {
    reconcile(wanted, reserved) {
      const results = new Map<string, Opened>();
      const [nextListeners, nextChannels] = [new Map<string, HttpListener>(), new Map<string, { connection: string; channel: HttpChannel }>()];
      /** The paths taken on each listener by this call's endpoints: `listener key/path`. */
      const routes = new Set<string>();
      const listening = new Set(wanted.filter(({ house, config }) => allowed(house, config, reserved)).map(({ config }) => listenerKey(config)));
      for (const [at, listener] of listeners) if (!listening.has(at)) void listener.close();
      for (const { id, house, key, config } of wanted) {
        const refuse = (problem: string) => void results.set(id, { problem });
        const settings = endpointSettings(config.fields);
        const { port, bindAddress: bind } = settings;
        if (!houseFeatures(house).httpChannels) { refuse("HTTP channels are off: turn on the beta under Features"); continue; }
        if (reserved.has(port)) { refuse(`port ${port} is Household's own (its web UI or agent API): choose another`); continue; }
        const at = listenerKey(config);
        if (routes.has(`${at}/${config.chat}`)) { refuse(`another endpoint already answers at /${config.chat} on port ${port}`); continue; }
        let listener = nextListeners.get(at) ?? listeners.get(at);
        if (!listener || listener.closed) {
          try { listener = new HttpListener(bind, port, log); }
          catch (error) { refuse(`it cannot listen on ${bind} port ${port} (${(error as Error).message})`); continue; }
        }
        nextListeners.set(at, listener);
        routes.add(`${at}/${config.chat}`);
        const connection = JSON.stringify([at, config.chat, settings.authHeader, httpTokenDigest(config.token)]);
        const before = channels.get(id);
        const options = { replyText: settings.replyText, waitSeconds: settings.waitSeconds };
        const channel = before?.connection === connection && before.channel.listener === listener ? before.channel
          : new HttpChannel(listener, { slug: config.chat, authHeader: settings.authHeader, token: config.token, ...options, log });
        channel.configure(options);
        const main = defaultPet(config);
        channel.setMainPlace(main ? petPlaceKey(main, key) : undefined);
        nextChannels.set(id, { connection, channel });
        results.set(id, { channel });
      }
      listeners = nextListeners;
      channels = nextChannels;
      return results;
    },
  };
}
