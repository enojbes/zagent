/**
 * Wiring. Everything that touches a WebExtension API lives here, which keeps the
 * modules it pulls in testable under plain Node.
 *
 * The proxy listener is registered at module load, before settings are read,
 * because a restored session starts firing requests immediately at browser
 * startup and a listener attached a few milliseconds later would miss them.
 */

import * as settings from "./settings.js";
import * as router from "./router.js";
import * as hola from "./hola.js";
import { Session } from "./session.js";

const ALL_URLS = { urls: ["<all_urls>"] };
const REFRESH_ALARM = "refresh-agents";
const REFRESH_MINUTES = 12 * 60;
const COUNTRY_TTL_MS = 24 * 60 * 60 * 1000;

/**
 * What Firefox reports when an agent itself is gone. The rest of NS_ERROR_PROXY_*
 * is the agent answering about one site, a 502 for a server that is down, say.
 */
const AGENT_GONE = new Set(["NS_ERROR_PROXY_CONNECTION_REFUSED", "NS_ERROR_UNKNOWN_PROXY_HOST"]);
/**
 * Errors with two readings. A 403 is a site on Hola's blocklist or an agent that
 * refuses our credentials. A timeout or a reset is a dead agent or a dead site.
 */
const AMBIGUOUS = new Set(["NS_ERROR_PROXY_FORBIDDEN", "NS_ERROR_NET_TIMEOUT", "NS_ERROR_NET_RESET"]);
const ERROR_BURST = 3;
const ERROR_WINDOW_MS = 60_000;

browser.proxy.onRequest.addListener(router.decide, ALL_URLS);
let proxyListenerAttached = true;

/** @type {settings.Settings} */
let current = settings.DEFAULTS;
const session = new Session(onStateChange);

/** Keys counted towards a burst, see `onRequestError`. */
let failures = new Set();
let failuresSince = 0;
/** Requests already answered with credentials, so a second challenge means they are wrong. */
const answered = new Set();
let refreshScheduled = false;

/** Everything the popup asks waits for this, or a quick click would be undone by it. */
const booted = boot();
router.holdFor(booted);

async function boot() {
  try {
    await apply(await settings.load());
  } catch (err) {
    console.error("[zagent] could not start from the stored settings:", err);
  }
}

/** @param {settings.Settings} next */
async function apply(next) {
  current = next;
  router.setFailClosed(next.failClosed);
  router.setBypass(next.bypass);

  if (next.enabled) {
    attachProxyListener();
    attachRequestWatchers();
    session.start(next);
    scheduleRefresh();
  } else {
    session.stop();
    detachProxyListener();
    detachRequestWatchers();
    browser.alarms.clear(REFRESH_ALARM);
    refreshScheduled = false;
  }

  await applyPrivacy(next);
}

/** Recreating the alarm restarts its period, so a chatty settings panel could hold it off forever. */
function scheduleRefresh() {
  if (refreshScheduled) return;
  browser.alarms.create(REFRESH_ALARM, { periodInMinutes: REFRESH_MINUTES });
  refreshScheduled = true;
}

function attachProxyListener() {
  if (proxyListenerAttached) return;
  browser.proxy.onRequest.addListener(router.decide, ALL_URLS);
  proxyListenerAttached = true;
}

/** Leaving it attached would be cheap, but not being called at all is cheaper. */
function detachProxyListener() {
  if (!proxyListenerAttached) return;
  browser.proxy.onRequest.removeListener(router.decide);
  proxyListenerAttached = false;
}

function attachRequestWatchers() {
  if (browser.webRequest.onErrorOccurred.hasListener(onRequestError)) return;
  browser.webRequest.onErrorOccurred.addListener(onRequestError, ALL_URLS);
  browser.webRequest.onAuthRequired.addListener(onProxyAuthRequired, ALL_URLS, ["blocking"]);
}

function detachRequestWatchers() {
  browser.webRequest.onErrorOccurred.removeListener(onRequestError);
  browser.webRequest.onAuthRequired.removeListener(onProxyAuthRequired);
  failures.clear();
  answered.clear();
}

/**
 * Three failures in a minute start a recovery. An agent that is gone counts every
 * time. An ambiguous error counts once per site, so a page Hola refuses, webmail
 * for instance, cannot pass for a dead tunnel however often it retries.
 *
 * @param {{ error?: string, url: string, requestId: string }} details
 */
function onRequestError({ error, url, requestId }) {
  const gone = AGENT_GONE.has(error);
  if (!gone && !AMBIGUOUS.has(error)) return;

  const now = Date.now();
  if (now - failuresSince > ERROR_WINDOW_MS) {
    failuresSince = now;
    failures.clear();
  }
  const host = router.hostOf(url);
  if (!gone && (host === null || !router.isTunnelled(host))) return;
  failures.add(gone ? requestId : host);
  if (failures.size < ERROR_BURST) return;
  failures.clear();
  session.recover();
}

/**
 * Firefox only attaches our Proxy-Authorization to a CONNECT, so a plain http://
 * page reaches an agent without it and an agent that checks asks here. A second
 * challenge for the same request means the credentials are wrong; cancelling
 * then spares the user a login box for a password they do not have.
 *
 * @param {{ isProxy?: boolean, challenger?: { host: string }, requestId: string }} details
 */
function onProxyAuthRequired({ isProxy, challenger, requestId }) {
  if (isProxy !== true || !String(challenger?.host ?? "").endsWith(".hola.org")) return {};
  const creds = session.serving?.creds;
  if (creds !== undefined && !answered.has(requestId)) {
    if (answered.size > 1_000) answered.clear();
    answered.add(requestId);
    return { authCredentials: { username: creds.username, password: creds.password } };
  }
  answered.delete(requestId);
  session.recover(true);
  return { cancel: true };
}

/** @param {settings.Settings} next */
async function applyPrivacy(next) {
  await set(browser.privacy.network.webRTCIPHandlingPolicy, next.enabled && next.blockWebRTC, "disable_non_proxied_udp");
  await set(browser.privacy.network.networkPredictionEnabled, next.enabled && next.noPrediction, false);

  async function set(setting, active, value) {
    try {
      if (active) await setting.set({ value });
      else await setting.clear({});
    } catch (err) {
      console.warn("[zagent] could not change a privacy setting:", err);
    }
  }
}

/** @param {import("./session.js").State} state */
function onStateChange(state) {
  paint(state);
  browser.runtime.sendMessage({ type: "state", state, settings: current }).catch(() => {});
}

/** @param {import("./session.js").State} state */
function paint(state) {
  const badge = { on: state.country.slice(0, 2).toUpperCase(), connecting: "...", error: "!", off: "" }[state.status];
  const color = { on: state.stale ? "#a06a00" : "#1f8a45", connecting: "#a06a00", error: "#b3261e", off: "#5f6368" }[state.status];

  browser.browserAction.setBadgeText({ text: badge });
  browser.browserAction.setBadgeBackgroundColor({ color });
  browser.browserAction.setBadgeTextColor?.({ color: "#ffffff" });
  browser.browserAction.setIcon({ path: state.status === "on" ? "/icons/on.svg" : "/icons/off.svg" });
  browser.browserAction.setTitle({
    title: state.status === "on" ? `Zagent: ${state.country.toUpperCase()} via ${state.agents[0] ?? "?"}` : `Zagent: ${state.status}`,
  });
}

browser.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === REFRESH_ALARM) session.refresh();
});

/** What the popup can ask for. Each is answered with a fresh snapshot. */
const REQUESTS = {
  getState: () => void refreshCountries().catch(() => {}),
  patch: async ({ patch }) => apply(await settings.save(patch)),
  pin: async ({ code }) => {
    current = await settings.togglePinned(code);
  },
  refresh: () => session.reconnect(),
};

browser.runtime.onMessage.addListener((msg) => {
  if (!Object.hasOwn(REQUESTS, msg?.type)) return undefined;
  return booted.then(() => REQUESTS[msg.type](msg)).then(snapshot);
});

async function snapshot() {
  return {
    state: session.state,
    settings: current,
    countries: (await settings.loadCountries()).codes,
    privateAllowed: await privateBrowsingAllowed(),
  };
}

/**
 * Without this permission Firefox never runs the extension in a private window,
 * so proxy.onRequest is never consulted there and the tunnel is silently skipped.
 * The user has to grant it in about:addons; nothing here can do it for them.
 */
async function privateBrowsingAllowed() {
  try {
    return await browser.extension.isAllowedIncognitoAccess();
  } catch {
    return true;
  }
}

/**
 * Never blocks the popup: it renders from the cached list and swaps in a fresh
 * one only if the fetch beats the user to a decision.
 */
async function refreshCountries() {
  const cached = await settings.loadCountries();
  if (Date.now() - cached.fetchedAt < COUNTRY_TTL_MS) return;

  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(), 10_000);
  try {
    const codes = await hola.fetchCountries(abort.signal);
    if (codes.length === 0) return;
    await settings.saveCountries(codes);
    browser.runtime.sendMessage({ type: "countries", codes }).catch(() => {});
  } catch (err) {
    console.warn("[zagent] country list refresh failed:", err);
  } finally {
    clearTimeout(timer);
  }
}

paint(session.state);
