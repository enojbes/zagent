import { test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { Session } from "../src/background/session.js";
import * as router from "../src/background/router.js";

const INIT = { ver: "1.258.48", country: "CH", key: 42 };
const tunnelsFor = (tag) => ({
  ip_list: { [`zagent-${tag}.hola.org`]: "203.0.113.1" },
  protocol: { [`zagent-${tag}.hola.org`]: "http" },
  agent_key: `key-${tag}`,
  port: { direct: 22222, peer: 22223, hola: 22224, trial: 22225, trial_peer: 22226 },
});

/** Dispatches on endpoint rather than call order, so a test never desyncs. */
let onInit;
let onTunnels;
let requests;

globalThis.fetch = async (url) => {
  const spec = String(url);
  requests.push(spec);
  const body = await (spec.includes("background_init") ? onInit : onTunnels)(new URL(spec));
  const code = typeof body.status === "number" ? body.status : 200;
  return { ok: code < 400, status: code, json: async () => body };
};

const uuidsUsed = () => [
  ...new Set(requests.map((r) => new URL(r).searchParams.get("uuid")).filter(Boolean)),
];
const countriesAsked = () =>
  requests.filter((r) => r.includes("zgettunnels")).map((r) => new URL(r).searchParams.get("country"));
const initCount = () => requests.filter((r) => r.includes("background_init")).length;
const settle = async () => {
  for (let i = 0; i < 30; i++) await Promise.resolve();
};
const status = (code) => ({ status: code });
const BLOCKED = { blocked: true, permanent: false };
const EMPTY = { ip_list: {}, agent_key: "k" };

/** @type {Session} */
let session;

beforeEach(() => {
  requests = [];
  onInit = async () => INIT;
  onTunnels = async () => tunnelsFor("a");
  router.setArmed(false);
  router.setFailClosed(true);
  session = new Session(() => {});
});

/** An attempt still under way would schedule a real retry and hold the process open for minutes. */
afterEach(() => session.stop());

const SETTINGS = { country: "tr", proxyType: "direct" };
const host = () => router.decide({ url: "https://example.com/" })[0].host;

test("start publishes a route and reports the agents it got", async () => {
  session.start(SETTINGS);
  assert.equal(session.state.status, "connecting");

  await settle();
  assert.equal(session.state.status, "on");
  assert.deepEqual(session.state.agents, ["zagent-a.hola.org"]);

  const chain = router.decide({ url: "https://example.com/" });
  assert.equal(chain[0].port, 22225);
  assert.equal(chain.at(-1), null);
});

test("start is a no-op once connected to the same country", async () => {
  session.start(SETTINGS);
  await settle();
  session.start(SETTINGS);
  assert.equal(requests.length, 2, "no second handshake");
});

test("switching country reuses the identity instead of minting a new one", async () => {
  session.start(SETTINGS);
  await settle();
  assert.equal(initCount(), 1);

  onTunnels = async () => tunnelsFor("de");
  session.start({ country: "de", proxyType: "direct" });
  await settle();

  assert.equal(initCount(), 1, "background_init is not repeated for a country change");
  assert.deepEqual(countriesAsked(), ["tr", "de"]);
  assert.equal(uuidsUsed().length, 1, "the same user id serves both countries");
  assert.equal(session.state.country, "de");
});

test("switching country drops the old route rather than serving stale traffic", async () => {
  session.start(SETTINGS);
  await settle();
  assert.equal(host(), "zagent-a.hola.org");

  onTunnels = async () => tunnelsFor("de");
  session.start({ country: "de", proxyType: "direct" });
  assert.ok(
    router.decide({ url: "https://example.com/" }) instanceof Promise,
    "requests park while the new tunnel opens",
  );

  await settle();
  assert.equal(host(), "zagent-de.hola.org");
});

test("a failed handshake retries with growing, jittered backoff", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  onTunnels = async () => {
    throw new Error("network down");
  };

  session.start(SETTINGS);
  await settle();
  assert.equal(session.state.status, "error");
  assert.equal(session.state.problem, "offline");

  t.mock.timers.tick(5_000);
  await settle();
  assert.ok(requests.length > 2, "a retry fired within 3s plus jitter");

  onTunnels = async () => tunnelsFor("late");
  t.mock.timers.tick(10_000);
  await settle();
  assert.equal(session.state.status, "on", "backoff keeps trying until it lands");
});

test("a temporary block waits out its cooldown instead of hammering Hola", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  onInit = async () => ({ blocked: true, permanent: false });

  session.start(SETTINGS);
  await settle();
  assert.equal(session.state.problem, "blocked");

  t.mock.timers.tick(60_000);
  await settle();
  assert.equal(requests.length, 1, "no retry inside the first minute");

  onInit = async () => INIT;
  t.mock.timers.tick(6 * 60_000);
  await settle();
  assert.equal(session.state.status, "on", "it retries once the cooldown is over");
});

test("repeated blocks double the wait instead of polling every five minutes", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  onInit = async () => ({ blocked: true, permanent: false });

  const waits = [];
  session.start(SETTINGS);
  await settle();

  for (let round = 0; round < 5; round++) {
    waits.push((session.state.retryAt - Date.now()) / 60_000);
    t.mock.timers.tick(90 * 60_000);
    await settle();
  }

  // 5, 10, 20, 40, then capped at 60, each carrying up to 25% jitter either way.
  for (const [round, base] of [5, 10, 20, 40, 60].entries()) {
    assert.ok(
      waits[round] > base * 0.7 && waits[round] < base * 1.3,
      `round ${round} waited ${waits[round].toFixed(1)} min, expected about ${base}`,
    );
  }

  onInit = async () => INIT;
  // The fifth wait is an hour plus up to 25% jitter, so 70 minutes was not
  // always enough to reach it and this failed roughly one run in four.
  t.mock.timers.tick(90 * 60_000);
  await settle();
  assert.equal(session.state.status, "on");
  assert.equal(session.state.retryAt, null, "a live tunnel has nothing scheduled");
});

test("an ordinary failure after a block starts from the short backoff again", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  onInit = async () => ({ blocked: true, permanent: false });

  session.start(SETTINGS);
  await settle();
  assert.ok(session.state.retryAt - Date.now() > 3 * 60_000, "a block waits minutes");

  onInit = async () => INIT;
  onTunnels = async () => {
    throw new Error("network down");
  };
  t.mock.timers.tick(70 * 60_000);
  await settle();
  assert.ok(session.state.retryAt - Date.now() < 30_000, "a plain failure waits seconds");
});

test("a permanent block stops the retry loop", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  onInit = async () => ({ blocked: true, permanent: true });

  session.start(SETTINGS);
  await settle();
  assert.equal(session.state.status, "error");
  assert.equal(session.state.problem, "banned");
  assert.equal(session.state.retryAt, null);

  t.mock.timers.tick(60 * 60_000);
  await settle();
  assert.equal(requests.length, 1, "no retry was scheduled");
});

test("a switch that cannot happen does not cost you the tunnel you had", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  session.start(SETTINGS);
  await settle();
  assert.equal(host(), "zagent-a.hola.org");

  // Hola blocks the address, then the user tries a different exit type.
  onInit = async () => ({ blocked: true, permanent: false });
  onTunnels = async () => ({ blocked: true, permanent: false });
  session.start({ country: "tr", proxyType: "lum" });
  await settle();

  assert.equal(session.state.status, "on", "the working tunnel survives the attempt");
  assert.equal(host(), "zagent-a.hola.org");
  assert.equal(session.state.proxyType, "direct", "state reports what is serving, not what was asked");
  assert.equal(session.state.stale, true);
});

test("the retry after a failed switch aims at what was asked for", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  session.start(SETTINGS);
  await settle();

  onInit = async () => ({ blocked: true, permanent: false });
  onTunnels = async () => ({ blocked: true, permanent: false });
  session.start({ country: "de", proxyType: "direct" });
  await settle();
  assert.equal(session.state.country, "tr", "still serving the old country");

  onInit = async () => INIT;
  onTunnels = async () => tunnelsFor("de");
  t.mock.timers.tick(70 * 60_000);
  await settle();

  assert.equal(session.state.country, "de", "the retry went for what the user wanted");
  assert.equal(session.state.stale, false);
  assert.equal(host(), "zagent-de.hola.org");
});

test("state never reports a country the tunnel is not using", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  session.start(SETTINGS);
  await settle();

  onInit = async () => ({ blocked: true, permanent: false });
  onTunnels = async () => ({ blocked: true, permanent: false });
  session.start({ country: "de", proxyType: "direct" });
  await settle();

  const agrees = () => assert.equal(session.state.country, "tr", "state follows the tunnel, not the request");
  agrees();

  // A refresh that had nothing to do used to rewrite state to the request.
  session.refresh();
  await settle();
  agrees();

  // So did the scheduled retry, before it even ran.
  t.mock.timers.tick(70 * 60_000);
  agrees();
});

test("an unrelated settings change does not restart an in-flight retry", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  onInit = async () => ({ blocked: true, permanent: false });
  session.start(SETTINGS);
  await settle();
  const attempts = requests.length;
  const scheduled = session.state.retryAt;

  // apply() calls start() on every settings change; the same target must no-op
  // rather than cancel the backoff and hammer a blocked address.
  session.start(SETTINGS);
  await settle();

  assert.equal(requests.length, attempts, "no extra handshake");
  assert.equal(session.state.retryAt, scheduled, "the countdown was left alone");
});

test("refreshing keeps the old route serving until the new one lands", async () => {
  session.start(SETTINGS);
  await settle();

  let land;
  const held = new Promise((resolve) => (land = resolve));
  onTunnels = async () => {
    await held;
    return tunnelsFor("b");
  };

  session.refresh();
  await settle();
  assert.equal(host(), "zagent-a.hola.org", "traffic keeps flowing through the live tunnel");

  land();
  await settle();
  assert.equal(host(), "zagent-b.hola.org");
});

test("stop disarms the router", async () => {
  session.start(SETTINGS);
  await settle();

  session.stop();
  assert.equal(session.state.status, "off");
  assert.deepEqual(router.decide({ url: "https://example.com/" }), { type: "direct" });
});

/** Mocks the clock as well as the timers, for tests that are about elapsed time. */
const clock = (t) => t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_800_000_000_000 });
const MINUTE = 60_000;

/** Lets `minutes` pass a second at a time, so chained retries all get to fire. */
async function pass(t, minutes) {
  for (let i = 0; i < minutes * 60; i++) {
    t.mock.timers.tick(1_000);
    await settle();
  }
}

test("an exit type with no agents costs one identity, not one per retry", async (t) => {
  // 1.0.9 minted twelve in ten minutes here, which is what gets an address blocked.
  clock(t);
  onTunnels = async () => EMPTY;
  session.start({ country: "tr", proxyType: "lum" });
  await settle();
  assert.equal(session.state.problem, "empty");

  await pass(t, 60);
  assert.equal(initCount(), 1);
  assert.ok(requests.length <= 6, `${requests.length} requests in an hour`);
});

test("losing the network does not cost an identity", async (t) => {
  clock(t);
  session.start(SETTINGS);
  await settle();

  onTunnels = async () => {
    throw new TypeError("NetworkError when attempting to fetch resource.");
  };
  session.refresh();
  await pass(t, 30);
  assert.equal(session.state.problem, "offline");
  assert.equal(host(), "zagent-a.hola.org", "the tunnel is left in place meanwhile");

  onTunnels = async () => tunnelsFor("b");
  await pass(t, 10);
  assert.equal(session.state.stale, false);
  assert.equal(session.state.problem, null);
  assert.equal(host(), "zagent-b.hola.org");
  assert.equal(initCount(), 1);
});

test("a spent session key is replaced on the spot", async (t) => {
  clock(t);
  session.start(SETTINGS);
  await settle();
  await pass(t, 11);

  const [spent] = uuidsUsed();
  onTunnels = async (url) => (url.searchParams.get("uuid") === spent ? status(401) : tunnelsFor("b"));
  session.refresh();
  await settle();
  assert.equal(initCount(), 2);
  assert.equal(host(), "zagent-b.hola.org");
  assert.equal(session.state.stale, false);
});

test("a key refused right after it was minted is not answered with another", async (t) => {
  clock(t);
  onTunnels = async () => status(401);
  session.start(SETTINGS);
  await pass(t, 9);
  assert.equal(session.state.problem, "rejected");
  assert.equal(initCount(), 1);
});

test("a block is waited out on the identity we already have", async (t) => {
  clock(t);
  session.start(SETTINGS);
  await settle();

  onTunnels = async () => BLOCKED;
  session.refresh();
  await pass(t, 180);
  assert.equal(initCount(), 1);
  assert.equal(session.state.status, "on", "the tunnel stays up throughout");
  assert.equal(session.state.stale, true);
});

test("nothing automatic cuts a block short", async (t) => {
  clock(t);
  session.start(SETTINGS);
  await settle();
  onTunnels = async () => BLOCKED;
  session.refresh();
  await settle();
  const asked = requests.length;

  session.recover();
  session.recover(true);
  session.refresh();
  session.start({ country: "de", proxyType: "direct" });
  session.start({ country: "nl", proxyType: "direct" });
  await settle();
  assert.equal(requests.length, asked);
  assert.equal(session.state.country, "tr", "and the working tunnel is what stays");
  assert.equal(session.state.problem, "blocked");

  onTunnels = async () => tunnelsFor("nl");
  await pass(t, 7);
  assert.equal(session.state.country, "nl", "the last country asked for wins once it lifts");
});

test("asking for it by hand does go ahead during a block, without a new identity", async (t) => {
  clock(t);
  session.start(SETTINGS);
  await settle();
  await pass(t, 11);
  onTunnels = async () => BLOCKED;
  session.refresh();
  await settle();

  onTunnels = async () => tunnelsFor("b");
  session.reconnect();
  await settle();
  assert.equal(session.state.stale, false);
  assert.equal(initCount(), 1);
});

test("reconnecting by hand starts over, but not twice in ten minutes", async (t) => {
  clock(t);
  session.start(SETTINGS);
  await settle();
  session.reconnect();
  await settle();
  assert.equal(initCount(), 1, "the identity is brand new already");

  await pass(t, 11);
  for (let i = 0; i < 5; i++) {
    session.reconnect();
    await settle();
  }
  assert.equal(initCount(), 2);
});

test("going back to a country, or off and on, needs nothing from Hola", async () => {
  session.start(SETTINGS);
  await settle();
  onTunnels = async () => tunnelsFor("de");
  session.start({ country: "de", proxyType: "direct" });
  await settle();
  const asked = requests.length;

  onTunnels = async () => BLOCKED;
  session.start(SETTINGS);
  assert.equal(session.state.status, "on");
  assert.equal(host(), "zagent-a.hola.org");

  session.stop();
  session.start(SETTINGS);
  assert.equal(host(), "zagent-a.hola.org");
  assert.equal(requests.length, asked);
});

test("an agent list older than twelve hours is fetched again", async (t) => {
  clock(t);
  session.start(SETTINGS);
  await settle();
  session.stop();
  t.mock.timers.tick(13 * 60 * MINUTE);

  onTunnels = async () => tunnelsFor("b");
  session.start(SETTINGS);
  await settle();
  assert.equal(host(), "zagent-b.hola.org");
});

test("changing your mind while connecting does not mint a second identity", async () => {
  let land;
  onInit = () => new Promise((resolve) => (land = () => resolve(INIT)));
  session.start(SETTINGS);
  await settle();
  session.start({ country: "de", proxyType: "direct" });
  await settle();
  land();
  await settle();

  assert.equal(initCount(), 1);
  assert.deepEqual(countriesAsked(), ["de"], "and the abandoned country is never asked for");
  assert.equal(session.state.country, "de");
});

test("switching off frees parked requests at once, even with Hola silent", async () => {
  onInit = () => new Promise(() => {});
  session.start(SETTINGS);
  await settle();
  const parked = router.decide({ url: "https://example.com/" });
  assert.ok(parked instanceof Promise);

  session.stop();
  let answer = "still waiting";
  parked.then((v) => (answer = v));
  await settle();
  assert.deepEqual(answer, { type: "direct" });
});

test("a request parked during a switch that fails gets the old tunnel, not an error", async () => {
  session.start(SETTINGS);
  await settle();
  onTunnels = async () => EMPTY;
  session.start({ country: "de", proxyType: "virt" });
  const parked = router.decide({ url: "https://example.com/" });
  assert.ok(parked instanceof Promise);
  await settle();

  assert.equal((await parked)[0].host, "zagent-a.hola.org");
});

test("a permanent block leaves a working tunnel alone", async () => {
  session.start(SETTINGS);
  await settle();
  onTunnels = async () => ({ blocked: true, permanent: true });
  session.refresh();
  await settle();

  assert.equal(session.state.status, "on");
  assert.equal(session.state.problem, "banned");
  assert.equal(host(), "zagent-a.hola.org");
});

test("recoveries that do not help get further apart", async (t) => {
  clock(t);
  session.start(SETTINGS);
  await settle();
  const before = requests.length;

  for (let second = 0; second < 60 * 60; second++) {
    session.recover();
    t.mock.timers.tick(1_000);
    await settle();
  }
  assert.ok(requests.length - before <= 6, `${requests.length - before} requests in an hour of constant errors`);
  assert.equal(initCount(), 1, "a suspicion alone never costs an identity");
});

test("credentials refused twice are worth a new identity", async (t) => {
  clock(t);
  session.start(SETTINGS);
  await settle();
  await pass(t, 11);

  session.recover(true);
  await settle();
  assert.equal(initCount(), 1, "a fresh key for the same identity comes first");
  await pass(t, 2);
  session.recover(true);
  await settle();
  assert.equal(initCount(), 2);
});
