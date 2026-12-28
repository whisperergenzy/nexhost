# Public application ingress — implementation boundary

NEXHOST server provisioning currently creates an isolated Docker container for each application. The current runtime deliberately places each container on a private per-application Docker network and does not publish a host port. This is appropriate for worker-style bots, but it does not make web or API applications reachable from the public internet.

A production ingress implementation must be deployed together with the application host and a domain. It must:

1. Reserve a unique public hostname for each web/API server under an operator-controlled base domain.
2. Allocate and persist an unprivileged host port for the application, with collision-safe allocation across multiple NEXHOST instances.
3. Publish only the selected application port on the private host interface; never expose the Docker daemon or the container management API.
4. Route HTTP and HTTPS requests by validated hostname to the matching local port, including WebSocket upgrades where required.
5. Terminate TLS automatically and renew certificates, or use a trusted external edge proxy that provides this.
6. Verify server ownership and current lifecycle state before publishing or retaining a route.
7. Remove routes and release ports on server deletion; reconcile stale allocations after host restart.
8. Enforce request/body limits, timeouts, rate limits and isolation between tenants.

The base domain, DNS wildcard record, public host address, TLS strategy and reverse-proxy service are deployment-specific inputs. They cannot be safely guessed or completed in a Termux-only environment.

Until this ingress layer is installed and verified on the Linux production host, web/API application cards must not display a public URL or claim public reachability. Node.js/Python worker processes and bots can still be provisioned without public ingress.


## Implementation status (application side — built)

The NEXHOST application now contains the routing layer. It is **off by default** and does nothing until `NEXHOST_INGRESS_ENABLED=true` and `NEXHOST_APPS_DOMAIN` are set.

What is implemented and tested (`tests/public-ingress*.test.js`):
- **Name per server.** `name.<NEXHOST_APPS_DOMAIN>`, unique, reserved words refused (migration 40).
- **Who gets one.** Web and API servers with an active paid server subscription. Bots and free servers stay private. The owner can switch the address off.
- **Port allocation.** A unique host port (default 20000–29999) is stored per server. Docker publishes only the application port, bound to `127.0.0.1`; the application listens on the `PORT` variable (default 8080, owner-editable 1024–65535).
- **Routing.** The Node server routes by `Host` header to `127.0.0.1:<host port>`, including WebSocket upgrades, only while the application is running (503 when stopped, 404 when unknown, switched off or not eligible).
- **Limits.** Request body size (100 MB), upstream timeout (60 s) and a per-visitor rate limit; framework identification headers are removed; `X-Forwarded-*` headers are rebuilt, not trusted.
- **Dashboard.** Server cards show "Open site" and the server overview has a Web address panel; both stay hidden when the feature is off.

Still deployment-specific (cannot be done from this repository), see item 5 above:
1. Buy the apps domain and add a wildcard DNS record `*.apps-domain` pointing at the VPS (or through Cloudflare).
2. Terminate HTTPS in front of NEXHOST. Simplest: Cloudflare proxying the wildcard record (free edge certificate) with the origin on port 80/443 behind Caddy or nginx forwarding to NEXHOST's port, with `NEXHOST_TRUST_PROXY=true`. Alternative: Caddy with a wildcard certificate through DNS validation.
3. Open only ports 80 and 443 on the firewall; ports 20000–29999 must stay closed (they listen on `127.0.0.1` only).
4. Verify on the real Linux/Docker host: start a paid web server, open its address, and check WebSockets.
5. Release the port and name on server deletion (the row is deleted with the server, so both are freed).
