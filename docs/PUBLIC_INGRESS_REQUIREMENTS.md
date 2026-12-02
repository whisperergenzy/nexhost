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
