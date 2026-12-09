# Interactive bot terminal

The bot Terminal now uses an authenticated WebSocket session and a PTY-backed shell
inside the bot's existing Docker container. It does not execute commands on the
NEXHOST host.

## Requirements

- NEXHOST must use `BOT_RUNTIME_DRIVER=docker`.
- The host must run Linux with Docker and the util-linux `script` command.
- The bot container must be running and carry the NEXHOST ownership labels.
- Any reverse proxy in front of NEXHOST must pass WebSocket upgrades for
  `/api/bots/:id/terminal/ws`.

The shell runs as UID/GID `10001:10001` in `/app`, matching the bot container's
unprivileged runtime user. Only one interactive terminal session per bot is
allowed. Closing the browser connection terminates the shell session. Before
advertising the feature as available, NEXHOST checks that the Docker daemon is
reachable and that the host `script` utility can provide a PTY.

## Termux checkout and safe smoke checks

Use a separate directory so the current working tree and `main` remain untouched:

```sh
git clone --branch feature/interactive-terminal --single-branch \
  https://github.com/whisperergenzy/nexhost.git ~/nexhost-terminal-test
cd ~/nexhost-terminal-test
npm ci
node --check server/index.js
node --check server/services/interactive-terminal.service.js
node --check server/controllers/process.controller.js
node --check server/runtimes/docker.runtime.js
node --check public/js/app.js
npm test
```

Termux can run the syntax checks and project tests, but it cannot prove the
Docker PTY works unless the NEXHOST server itself is running on a Linux host
with a reachable Docker daemon and the `script` utility. If NEXHOST is running
locally in Termux with the local runtime, the terminal should remain disabled;
it must not fall back to an unrestricted shell on the phone.


## Local runtime and Android Termux

The local process runtime deliberately reports interactive terminal access as
unavailable. It starts bot processes on the same operating-system host as
NEXHOST; a browser-accessible shell in that environment could expose the
NEXHOST source tree, environment secrets, database credentials, other bot
files, and Termux/Android-accessible paths. A bot working directory or a
restricted command list is not an operating-system security boundary.

Do not change the production runtime guard to enable a local shell, and do not
replace the Docker terminal with `sh -c`, `bash -c`, or a host-side PTY.
For a Termux-hosted installation, use the existing bot Files and Console views
for file editing and process logs. The interactive shell becomes available only
when NEXHOST runs with the Docker runtime on a Linux host with a working Docker
daemon and util-linux `script`. This is an intentional security limitation,
not a missing Termux package.
