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
allowed. Closing the browser connection terminates the shell session.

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
