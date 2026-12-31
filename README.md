# Zagent

[![ci](https://github.com/enojbes/zagent/actions/workflows/ci.yml/badge.svg)](https://github.com/enojbes/zagent/actions/workflows/ci.yml)

Give Firefox an IP address in one of 47 countries, using Hola's proxy network,
without becoming an exit node for anybody else.

No daemon, no bundled binary, no build step. It reimplements the handshake from
[hola-proxy](https://github.com/snawoot-proxies-forks/hola-proxy) in JavaScript
and hands the result to Firefox's `proxy.onRequest`, so Firefox talks to the
proxies itself.

| Working | Tunnel down, fail-closed off |
| --- | --- |
| ![Connected through Türkiye](docs/img/popup-on.png) | ![Not protected](docs/img/popup-failopen.png) |

Same green switch. Opposite truth. That distinction is most of the design.

> Not affiliated with Hola. It uses their public client API the way their own
> extension does.

## Read this before you install it

**Your destinations are visible to Hola.** Every request goes out as a
`CONNECT host:443` through their agent, so they see which sites you visit and
how much traffic, though not the contents of HTTPS pages. Hola's historical
business was selling access to its users' connections. Decide whether that
trade is one you want before, not after.

**It is not a VPN.** Nothing outside Firefox is protected. Turning it on clears
no cookies and changes no fingerprint, so sites that knew you still do.

**What it will not do to you:** it never turns your machine into an exit node
for anyone, on any setting. This is a proxy client, not Hola's peer client, so
it contains no code that could carry a stranger's traffic.

## Install

Download the XPI from the [latest release](https://github.com/enojbes/zagent/releases/latest)
and open it in Firefox. It is signed by Mozilla, installs permanently, and
updates itself from then on.

Then, once:

- **Allow it in private windows.** `about:addons` → Zagent → *Run in Private
  Windows* → *Allow*. Firefox otherwise skips extensions there, so private tabs
  would quietly use your real address. The panel warns you in red if you have
  not done this.
- **Pick a country.** There is no default. The switch stays disabled until you
  choose.

To run from source instead: `about:debugging#/runtime/this-firefox` → *Load
Temporary Add-on* → `src/manifest.json`. It works at once and vanishes on
restart.

## Choosing an exit

There are five exit types, and **Datacenter is the one to use**. I tried all
five in Türkiye, the United States, Brazil and Japan in September 2026, one
attempt each. That is a small sample, so read it as a hint and not as a
guarantee.

| Exit | tr | us | br | jp | Who runs the server |
| --- | :-: | :-: | :-: | :-: | --- |
| **Datacenter** | ✓ | ✓ | ✓ | ✓ | Radore, DigitalOcean, Hivelocity, Vultr |
| Peer port | ✓ | ✓ | ✓ | ✓ | The same company as Datacenter each time |
| Datacenter pool | — | ✓ | ✓ | — | DigitalOcean, Hivelocity |
| Residential pool | — | ✓ | ✓ | — | Vultr, so not residential |
| Virtual pool | — | — | ✓ | — | Hivelocity |

A dash means Hola had no server to offer. That happened in 7 of the 20 attempts.
**The other 13 all came out at a hosting company**, never at a home connection,
according to ipinfo.io. I do not know why "Residential" is not. A likely reason
is that the real thing is only for paying customers.

Two limits apply whichever you choose. Hola refuses about 195 domains, mostly
webmail, so those fail while the tunnel is up; add them to the list of hosts to
never tunnel. And an exit in Türkiye comes with Turkish website blocks. It is a
Turkish address, not a freer one.

## If Hola blocks your address

Hola temporarily blocks an address that signs up as a new user too often in a
short time. Around six times in ten minutes was enough. A block can last hours.

Zagent signs up once per Firefox session and avoids doing it again, so normal
use should not get you there. If it happens anyway:

- A tunnel that is already up usually keeps working, but that is up to Hola's
  servers and not guaranteed.
- Countries you already used since starting Firefox still connect.
- New countries have to wait. The panel shows when it tries again.
- On a different network you are not blocked. Press *Reconnect now* under
  *Advanced* after switching.

## What the panel is telling you

The switch shows what you asked for. The block underneath shows what is
happening to your traffic. They diverge exactly when it matters.

| | |
| --- | --- |
| **Off** | Traffic is going out on your own address |
| **Connecting** | Traffic is held until the tunnel is up |
| **Connected** | Country, and the agent carrying it |
| **Connected**, amber | Working, but the last request to Hola failed. The text says why, and whether you are still on the previous country |
| **Traffic blocked** | Fail-closed is on and there is no tunnel. Requests fail |
| **Not protected** | Fail-closed is off and there is no tunnel. You are exposed |

*Try now* appears only when asking again right away could help. It cannot lift a
block, or produce a server Hola does not have.

*Verify* asks ipinfo.io what address it sees, and forgets the answer as soon as
the agent chain changes so it cannot go stale. It is the only thing here that
contacts a third party, and only when you press it.

**Clicking a country connects to it.** If the tunnel is off it comes on; if it
is already up elsewhere it moves. A click that only changed a setting and waited
for you to find the switch was a click that appeared to do nothing.

Pin countries with the star to keep them at the top. Pins are yours to set, not
inferred from what you happened to use last. They step aside while you are
searching, since a match buried under pins is worse than plain alphabetical
order.

The panel does not grab focus when it opens; typing anywhere filters. Arrows
move, Enter picks, Escape clears.

## Settings

**Block traffic when no tunnel is up.** On by default. Gecko falls back to the
browser's own proxy setting once it runs off the end of a failover chain, which
for most people means the real connection. Ending the chain with `null` stops
that, so a request fails instead of quietly leaking.

**Stop WebRTC from leaking your IP.** WebRTC opens UDP sockets that never touch
an HTTP proxy. Without this, a video call or a fingerprinting script sees your
real address.

**Disable DNS prefetch and speculative connections.** Proxied requests resolve
names at the agent and leak nothing. Prefetch resolves them locally in advance,
where your ISP sees them.

**Never tunnel these hosts.** One per line; an entry covers its subdomains.
Anything on your own network, such as your router or a NAS, always skips the
tunnel and does not need to be listed.

## Under the hood

Roughly 1,500 lines of code, 12 shipped files, no dependencies. Deciding where a
request goes takes a fraction of a microsecond.

[docs/internals.md](docs/internals.md) covers the Hola handshake, the hot path,
how fail-closed actually works in Gecko, why this is Manifest V2, and what
happens when Hola says no.

[docs/development.md](docs/development.md) covers the test suite, the two
browser harnesses, and cutting a release.

## Licence

MIT, see [LICENSE](LICENSE). The protocol work is
[Snawoot](https://github.com/Snawoot)'s and is credited in [NOTICE](NOTICE); the
original repository is gone from GitHub and this was ported from the
[reconstruction](https://github.com/snawoot-proxies-forks/hola-proxy).
