# Internals

## The handshake

1. Generate a random 32-hex user id.
2. `POST client.hola.org/client_cgi/background_init?uuid=…` with `login=1`. The
   answer carries a session key and, usefully, the extension version Hola
   currently expects. `hola-proxy` scrapes that version from the Chrome Web
   Store; asking Hola directly removes a host permission and a request.
3. `POST …/zgettunnels?…` with the country and session key. The answer lists
   agents (`zagent417.hola.org` and friends), a port map, and an `agent_key`.
4. Build one `ProxyInfo` per agent, `type: "https"` because agents want TLS,
   with `proxyAuthorizationHeader` set to
   `basic base64(user-uuid-<id>-is_prem-0:<agent_key>)`.
5. Return that array from `proxy.onRequest`.

Steps 1 and 2 happen once. Switching country reruns only step 3, which halves
the requests per switch and matters for the reason below.

The identity is kept for the life of the browser session. Minting one is the call
Hola counts against an address, so it is never a side effect of something else
going wrong. It is replaced in three cases:

- `zgettunnels` answers `401`, which is what Hola says to a session key it does
  not recognise.
- An agent answers `407` twice in a row, the second time to a freshly fetched
  key.
- You press *Reconnect now*, or *Try now*, and there is no block.

In none of them if the identity is younger than ten minutes. A key that new is
not spent, so another one would be refused for the same reason.

It is not rotated on a schedule either. Rotating while the address is unchanged
unlinks nothing, because Hola correlates on the address regardless. The
twelve-hourly alarm refreshes the agent list on the same identity.

Hola's own extension mints one identity and persists it across `storage.local`,
`localStorage` and a cookie, reusing it indefinitely. Ours is shorter-lived,
because it is memory-only and dies with the browser session, which is the
boundary where the address plausibly changes too.

Credentials live in memory only and are never written to disk. Closing Firefox
throws them away.

All five exit types are the same protocol. Only the `country` parameter changes,
plus which port field `peer` reads.

| Type | `country` sent | Port field |
| --- | --- | --- |
| Datacenter | `tr` | `trial` |
| Datacenter pool | `tr.pool` | `trial` |
| Residential pool | `tr.pool_lum_tr_shared` | `trial` |
| Peer port | `tr` | `trial_peer` |
| Virtual pool | `tr.pool_virt_pool_tr` | `trial` |

The README has the measurements. They come from `tools/probe-types.mjs`, one
attempt per type and country: 13 of 20 returned an agent, `agent_types` said
`hola` throughout, and ipinfo.io placed every exit at a hosting company. Peer and
Datacenter shared an address in Brazil only; elsewhere they were different
servers of the same company.

## When Hola says no

Mint several user ids from one address in quick succession and Hola answers
`{"blocked": true, "permanent": false}` to everything. One block, caused by
roughly six handshakes inside ten minutes, was still in place two hours later.

So the kind of refusal decides what happens next. Waits double up to the limit
and carry 25% jitter.

| `problem` | What Hola did | First wait | Limit |
| --- | --- | --- | --- |
| `offline` | Nothing, the request never got an answer | 3 s | 5 min |
| `failed` | Answered something useless, such as a 503 | 1 min | 1 h |
| `rejected` | Answered `401` even to a new identity | 1 min | 1 h |
| `empty` | Has no agent for that country and exit type | 10 min | 1 h |
| `blocked` | Blocked this address for now | 5 min | 1 h |
| `banned` | Blocked it permanently | never | |

Up to 1.0.9 these were not told apart. "No agent" was treated as a spent
identity, so choosing the residential pool in Türkiye, where there is none,
minted twelve identities in ten minutes. The extension was causing the blocks it
warned about.

During a block nothing automatic goes out before the wait is over, and that
includes switching to another country. Only *Reconnect now* overrides it, since
you may have changed networks. It keeps the identity, so it does not land on the
endpoint doing the blocking.

Agent lists are kept in memory for twelve hours. Returning to a country, or
switching off and on, costs no request and works during a block.

The panel waits 400ms before acting on a click, so running down the list costs
one request rather than one per row.

### Noticing that agents died

Firefox does not say "the tunnel is down". It reports an error per request, and
most of those are about one website. `main.js` starts a recovery after three
failures within a minute, counted like this:

- `NS_ERROR_PROXY_CONNECTION_REFUSED` and `NS_ERROR_UNKNOWN_PROXY_HOST` mean an
  agent is gone, and always count.
- `NS_ERROR_PROXY_FORBIDDEN`, `NS_ERROR_NET_TIMEOUT` and `NS_ERROR_NET_RESET`
  could be the site as well as the agent, and count once per site. A webmail tab
  polling a domain Hola refuses never adds up to three.
- The rest, such as `NS_ERROR_PROXY_BAD_GATEWAY`, is an agent well enough to
  report that a site is down, and does not count.

A recovery that does not help doubles the wait before the next, from a minute up
to an hour.

`failoverTimeout` is ten minutes. It is how long Firefox avoids an agent after it
failed, not how long it waits for one to answer. If all of them have failed it
ignores the setting and tries every one again
(`network.proxy.retry_failed_proxies`), so a long value cannot lock you out.

### Do agents check credentials?

Some do. Hola's block is on its API, and agents are separate machines that do not
all behave alike:

| When | Agent | No credentials | Valid | Wrong |
| --- | --- | --- | --- | --- |
| Sep 2026, address blocked | one in Türkiye | `200` | not tried | `403 Auth Failed` |
| Sep 2026, after heavy probing | one in the US | `407` | `407 Auth Failed suspicious` | not tried |
| Dec 2026, address clear | two in the US, one in Türkiye | `200` | `200` | `403 Auth Failed` |

An earlier version of this page concluded from the first row alone that a tunnel
outlives a block. It often will, but the second row shows that an agent can
refuse too.

Firefox attaches our credentials to a `CONNECT` only, so a plain `http://` page
arrives at the agent without any. An agent that wants them answers `407`, and
`onProxyAuthRequired` supplies them once.

### Keeping what works

A request that Hola refuses is not evidence that the tunnel is dead, so
`Session.rest` puts the last working route back, marks the session stale, and
waits. Even a permanent block does not take a working tunnel down.

Switching country or exit type is handled the same way, with one difference.
Traffic is parked for the duration rather than served through the exit the user
just moved away from, because asking for Germany and silently getting Turkey is
the same kind of lie the status block exists to prevent. The old credentials are
kept, so a switch that cannot happen puts the working tunnel back rather than
leaving nothing. The panel then reports what is actually serving alongside what
was asked for, and the retry aims at what was asked for.

![Connected to Türkiye while Germany was requested](img/popup-switchfail.png)

Getting that right needed the request and the report to stop sharing a field.
`state.country` describes what is carrying traffic; `Session.wanted` holds what
was asked for, and `run` takes its target from there. While those were one
field, a refresh swallowed by the rate limit rewrote it to the request and the
panel announced a country the tunnel was not using.

## Fail-closed

Gecko walks the returned array as a failover chain and, once it runs off the
end, falls back to whatever proxy the browser itself would use. For most people
that is the real connection, so a dead tunnel would silently stop protecting
anything.

Appending `null` truncates the chain instead, and the request fails. See
`createProxyInfoFromData` in Gecko's `ProxyChannelFilter.sys.mjs`.

While no tunnel is up, the router returns an unroutable `127.0.0.1:1` followed
by that `null`. Port 1 needs root to bind, so it is refused instantly and the
request errors rather than hanging.

Requests that arrive during a handshake are parked on the pending promise rather
than let out, so the window between "switched on" and "tunnel ready" does not
leak.

## The hot path

`decide` runs once per network channel in the browser, so it allocates nothing.
The `ProxyInfo` array is built once per tunnel and the same instance is returned
every time, which is safe because Gecko's validation writes each field back over
itself.

```
npm run bench
```

| | |
| --- | --- |
| `decide`, no bypass list | 237 ns |
| `decide`, four bypass entries | 322 ns |
| `hostOf` | 106 ns |
| `new URL().hostname` | 306 ns |

The hostname comes off the URL string directly rather than through `new URL()`,
which is three times faster and, more to the point, skips an object per request.
`test/router.test.mjs` checks it against the platform parser over a corpus.

Measured on an idle laptop with 1.0.9. Later versions ran level with it side by
side.

None of this is load-bearing. A page making 100 requests spends 24 microseconds
here. It is cheap because there was no reason for it not to be.

## Manifest V2, on purpose

Firefox MV3 makes host permissions opt-in and suspends the background page after
30 seconds idle. Both hurt a proxy extension. Every wake would have to rehydrate
state from storage before it could answer `proxy.onRequest`, adding latency to
the first request after each idle gap, and a user who never grants `<all_urls>`
gets an extension that silently does nothing.

MV2 with a persistent background page keeps the decision in memory and answers
synchronously. Mozilla continues to support MV2 and AMO accepts it.

## Deliberate omissions

**No fallback bootstrap.** `hola-proxy` can reach Hola through an encrypted
agent list on S3 when `client.hola.org` is blocked. That helps if you are
tunnelling *out* of a censored network, and is dead weight if you are tunnelling
*into* one.

**No DNS workaround.** `hola-proxy` resolves names over DoH and hands the agent
an IP, sidestepping Hola's blocklist. `proxy.onRequest` only picks a proxy and
cannot rewrite the destination without breaking SNI and the `Host` header, so
this inherits that blocklist.

## Layout

    src/manifest.json          MV2, persistent background page
    src/background/main.js     every WebExtension API call lives here
    src/background/router.js   the proxy.onRequest hot path
    src/background/session.js  identity, handshake, retry, recovery
    src/background/hola.js     the three Hola endpoints
    src/background/settings.js storage, defaults, input sanitizing
    src/popup/                 the panel

`main.js` is the only module that touches `browser.*`, which is what lets the
other four run under plain Node in the test suite.
