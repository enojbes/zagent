/**
 * Owns the tunnel lifecycle: identity, handshake, retry, recovery, teardown. It
 * is the only writer of the router's route.
 *
 * Two rules shape most of it.
 *
 * Hola blocks an address that mints identities in a burst, about six in ten
 * minutes, so nothing here mints one as a side effect of an ordinary failure.
 * An identity is replaced only when Hola says its key is spent.
 *
 * And `state` reports what is carrying traffic while `wanted` holds what the
 * user asked for. Keeping them apart is what stops the panel claiming a country
 * the tunnel is not using.
 *
 * @typedef {{ country: string, proxyType: import("./settings.js").ProxyType }} Target
 *
 * @typedef {"offline" | import("./hola.js").Problem} Problem "offline" means Hola never answered.
 *
 * @typedef {object} State
 * @property {"off" | "connecting" | "on" | "error"} status
 * @property {string} country
 * @property {import("./settings.js").ProxyType} proxyType
 * @property {Problem | null} problem  Why the last attempt failed, if it did.
 * @property {boolean} stale     Connected, but the last attempt to reach Hola failed.
 * @property {string[]} agents   Agent hostnames currently in the chain.
 * @property {number | null} retryAt Epoch ms of the next scheduled attempt.
 */

import * as hola from "./hola.js";
import * as router from "./router.js";

const MINUTE = 60_000;
const HANDSHAKE_TIMEOUT_MS = 30_000;

/**
 * First wait and ceiling per kind of failure, doubling in between. Only a request
 * that never arrived is worth repeating within seconds. Everything else is Hola
 * answering, and asking again quickly gets the same answer and counts against us.
 */
const RETRY = {
  offline: { base: 3_000, max: 5 * MINUTE },
  failed: { base: MINUTE, max: 60 * MINUTE },
  rejected: { base: MINUTE, max: 60 * MINUTE },
  empty: { base: 10 * MINUTE, max: 60 * MINUTE },
  blocked: { base: 5 * MINUTE, max: 60 * MINUTE },
};

/** A key younger than this is not spent, so a new identity would be refused too. */
const IDENTITY_MIN_AGE_MS = 10 * MINUTE;

/** How long a fetched agent list is trusted without asking again. */
const KNOWN_TTL_MS = 12 * 60 * MINUTE;

/** Automatic recoveries start this far apart and double, up to an hour. */
const RECOVER_BASE_MS = MINUTE;
const RECOVER_MAX_MS = 60 * MINUTE;

/** @type {State} */
const OFF = { status: "off", country: "", proxyType: "direct", problem: null, stale: false, agents: [], retryAt: null };

const keyOf = (target) => `${target.country}/${target.proxyType}`;
const hostsOf = (creds) => creds.tunnels.map((t) => t.host);

export class Session {
  /** @param {(state: State) => void} onChange */
  constructor(onChange) {
    this.onChange = onChange;
    this.state = OFF;
    /** @type {(hola.Identity & { mintedAt: number }) | null} */
    this.identity = null;
    /** @type {Promise<hola.Identity> | null} */
    this.minting = null;
    /**
     * Agent lists already fetched, so going back to a country, or switching off
     * and on, needs nothing from Hola and works even while it blocks us.
     *
     * @type {Map<string, { creds: hola.Credentials, at: number }>}
     */
    this.known = new Map();
    /** @type {(Target & { creds: hola.Credentials }) | null} */
    this.serving = null;
    /** @type {Target | null} */
    this.wanted = null;
    /** @type {AbortController | null} */
    this.abort = null;
    /** @type {ReturnType<typeof setTimeout> | null} */
    this.retryTimer = null;
    /** @type {{ problem: Problem | null, count: number }} */
    this.streak = { problem: null, count: 0 };
    /** Until then Hola refuses this address, so asking for another country is pointless. */
    this.blockedUntil = 0;
    this.recoveries = 0;
    this.recoverAfter = 0;
  }

  /**
   * Connects, or moves the tunnel when the target changed. A no-op while already
   * pursuing the same target, because every settings change ends up here.
   *
   * @param {Target} settings
   */
  start({ country, proxyType }) {
    const target = { country, proxyType };
    if (this.wanted !== null && keyOf(this.wanted) === keyOf(target)) return;

    this.cancel();
    router.setArmed(true);
    this.wanted = target;

    const known = this.known.get(keyOf(target));
    if (known !== undefined && Date.now() - known.at < KNOWN_TTL_MS) {
      this.adopt(target, known.creds);
      return;
    }

    // Park traffic rather than serve the country the user just moved away from.
    // `serving` stays, so a switch that cannot happen can put it back.
    router.clearRoute();
    if (Date.now() < this.blockedUntil) {
      this.rest("blocked", this.blockedUntil);
      return;
    }
    this.set({ ...OFF, ...target, status: "connecting" });
    this.run();
  }

  stop() {
    this.cancel();
    this.serving = null;
    this.wanted = null;
    router.setArmed(false);
    this.set(OFF);
  }

  /**
   * The user asked for it, so it goes ahead even while a retry is waiting. It is
   * also the way out when agents refuse an identity Hola itself still accepts,
   * hence the new one. Not during a block, which is counted on minting them.
   */
  reconnect() {
    if (this.wanted === null) return;
    this.cancel();
    if (Date.now() >= this.blockedUntil) this.retire();
    if (this.serving === null) this.set({ ...OFF, ...this.wanted, status: "connecting" });
    this.run();
  }

  /** Fetches a fresh agent list. Never cuts short a wait that is already running. */
  refresh() {
    if (this.state.status !== "on" || this.abort !== null || this.retryTimer !== null) return;
    this.run();
  }

  /**
   * The agents look dead or refuse our credentials. One browser can report that
   * for every request it makes, so each recovery that did not help doubles the
   * wait before the next.
   *
   * @param {boolean} [credentialsRefused] Certain, not merely suspected.
   */
  recover(credentialsRefused = false) {
    if (this.state.status !== "on" || this.abort !== null || this.retryTimer !== null) return;
    const now = Date.now();
    if (now < this.recoverAfter) return;
    if (now - this.recoverAfter > RECOVER_MAX_MS) this.recoveries = 0;
    // A fresh key for the same identity was already tried and refused as well.
    if (credentialsRefused && this.recoveries > 0) this.retire();
    this.recoverAfter = now + Math.min(RECOVER_BASE_MS * 2 ** this.recoveries++, RECOVER_MAX_MS);
    this.run();
  }

  cancel() {
    this.abort?.abort();
    this.abort = null;
    if (this.retryTimer !== null) clearTimeout(this.retryTimer);
    this.retryTimer = null;
  }

  run() {
    const attempt = this.attempt(/** @type {Target} */ (this.wanted));
    if (!router.hasRoute()) router.holdFor(attempt);
  }

  /**
   * Resolves once the outcome has been applied, never before. Parked requests
   * wait on this, and would otherwise be refused a moment before a failed switch
   * puts the old tunnel back.
   *
   * @param {Target} target
   */
  async attempt(target) {
    const controller = new AbortController();
    this.abort = controller;
    const timer = setTimeout(() => controller.abort(), HANDSHAKE_TIMEOUT_MS);
    try {
      const creds = await this.connect(controller.signal, target);
      if (this.abort !== controller) return;
      this.abort = null;
      this.streak = { problem: null, count: 0 };
      this.blockedUntil = 0;
      this.known.set(keyOf(target), { creds, at: Date.now() });
      this.adopt(target, creds);
    } catch (err) {
      if (this.abort !== controller) return;
      this.abort = null;
      this.fail(err);
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * @param {AbortSignal} signal
   * @param {Target} target
   * @returns {Promise<hola.Credentials>}
   */
  async connect(signal, target) {
    const aborted = new Promise((_, reject) => {
      signal.addEventListener("abort", () => reject(signal.reason), { once: true });
    });
    const fetchTunnels = async () => {
      const identity = await Promise.race([this.identify(), aborted]);
      return hola.fetchTunnels({ identity, ...target, signal });
    };
    try {
      return await fetchTunnels();
    } catch (err) {
      const spent = err instanceof hola.HolaError && err.problem === "rejected";
      if (!spent || !this.retire()) throw err;
      return fetchTunnels();
    }
  }

  /**
   * Shared by every attempt and not cancelled with them. Changing country while
   * the first connection is still opening used to throw away a half-made
   * identity and mint another.
   */
  identify() {
    if (this.identity !== null) return Promise.resolve(this.identity);
    this.minting ??= hola
      .openIdentity({ signal: AbortSignal.timeout(HANDSHAKE_TIMEOUT_MS) })
      .then((identity) => (this.identity = { ...identity, mintedAt: Date.now() }))
      .finally(() => (this.minting = null));
    return this.minting;
  }

  /** @returns {boolean} Whether the next attempt may mint a new identity. */
  retire() {
    if (this.identity !== null && Date.now() - this.identity.mintedAt < IDENTITY_MIN_AGE_MS) return false;
    this.identity = null;
    this.known.clear();
    return true;
  }

  /** @param {Target} target @param {hola.Credentials} creds */
  adopt(target, creds) {
    router.setRoute(creds.tunnels, creds.authHeader);
    this.serving = { ...target, creds };
    this.set({ ...OFF, ...target, status: "on", agents: hostsOf(creds) });
  }

  /** @param {unknown} err */
  fail(err) {
    const problem = err instanceof hola.HolaError ? err.problem : "offline";
    const retryAt = problem === "banned" ? null : Date.now() + this.nextWait(problem);
    if (problem === "blocked") this.blockedUntil = retryAt;
    console.warn(`[zagent] ${problem}: ${err instanceof Error ? err.message : err}`);
    this.rest(problem, retryAt);
  }

  /**
   * Falls back to the tunnel that still works, if there is one, and waits.
   *
   * @param {Problem} problem
   * @param {number | null} retryAt Null when trying again by itself is pointless.
   */
  rest(problem, retryAt) {
    const outcome = { problem, retryAt };
    if (this.serving !== null) {
      const { country, proxyType, creds } = this.serving;
      router.setRoute(creds.tunnels, creds.authHeader);
      this.set({ status: "on", country, proxyType, agents: hostsOf(creds), stale: true, ...outcome });
    } else {
      router.clearRoute();
      this.set({ ...OFF, ...this.wanted, status: "error", ...outcome });
    }

    if (retryAt === null) return;
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      this.set({ ...this.state, status: this.serving === null ? "connecting" : "on", retryAt: null });
      this.run();
    }, retryAt - Date.now());
  }

  /** @param {keyof typeof RETRY} problem */
  nextWait(problem) {
    if (this.streak.problem !== problem) this.streak = { problem, count: 0 };
    const { base, max } = RETRY[problem];
    return Math.min(base * 2 ** this.streak.count++, max) * (0.75 + Math.random() * 0.5);
  }

  /** @param {State} state */
  set(state) {
    this.state = state;
    this.onChange(state);
  }
}
