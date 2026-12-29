# NEXHOST host capacity and workload controls

## What is enforced

- Server starts are checked against host CPU pressure, available memory, and disk usage before a runtime reservation is accepted.
- Existing running applications are not stopped when the host reaches a threshold. New starts are rejected with HTTP 503 and a retry-later message.
- Dependency installation is FIFO queued and bounded. Installation/build work is also passed through the build queue.
- Start, restart, and stop operations use bounded FIFO queues.
- The owner dashboard exposes host capacity through `GET /api/support/owner/host-capacity`; the endpoint is administrator-only.

## Initial defaults

| Control | Default |
| --- | ---: |
| CPU pressure rejection | 80% |
| Memory rejection | 85% |
| Disk usage rejection | 85% |\n| Disk I/O pressure rejection (Linux PSI avg10) | 25% |
| Host free-memory reserve | 512 MB |
| Concurrent dependency installs | 2 |
| Concurrent build/install jobs | 1 |
| Concurrent starts | 3 |
| Concurrent restarts | 2 |
| Concurrent stops | 5 |

Configure with:

- `NEXHOST_HOST_CPU_REJECT_PERCENT` (50–99)
- `NEXHOST_HOST_MEMORY_REJECT_PERCENT` (50–99)\n- `NEXHOST_HOST_IO_PRESSURE_REJECT_PERCENT` (1–99)
- `NEXHOST_HOST_DISK_REJECT_PERCENT` (50–99)
- `NEXHOST_HOST_MEMORY_RESERVE_MB` (128–1048576)
- `NEXHOST_INSTALL_CONCURRENCY`, `NEXHOST_BUILD_CONCURRENCY`
- `NEXHOST_START_CONCURRENCY`, `NEXHOST_RESTART_CONCURRENCY`, `NEXHOST_STOP_CONCURRENCY` (1–32)

The host CPU figure is explicitly an estimate based on the one-minute Linux load average divided by effective CPU capacity. It is not a per-process CPU utilization sample. Cgroup v2 `cpu.max`, `memory.max`, and `memory.current` are used when available. Disk capacity is measured on the configured NEXHOST storage filesystem.

## Load-test procedure

1. Record a baseline with no customer applications: CPU load, memory, disk and NEXHOST/PostgreSQL health.
2. Start lightweight Node.js workloads in batches of 5, then 10, then 15. Hold each batch for 15–30 minutes.
3. Repeat with Python workloads and then a mixed workload.
4. Run concurrent source imports and dependency installs. Confirm queue running counts never exceed configured limits and existing workloads remain responsive.
5. Trigger multiple starts, restarts and stops. Confirm requests are accepted/queued, duplicate lifecycle actions are rejected, and all operations eventually settle.
6. Increase workload until one admission threshold is reached. Confirm new starts receive 503 while existing applications remain running.
7. Sustain the highest safe workload for 2–4 hours. Watch memory growth, CPU load, disk usage, process crashes, PostgreSQL health, queue wait time and API latency.
8. Repeat on the actual production host. Termux results are not a production capacity benchmark.

Useful Linux commands:

```bash
nproc
free -h
df -h
htop
ps aux --sort=-%mem | head -20
ps aux --sort=-%cpu | head -20
iostat -xz 1
```

## Upgrade decision

Treat a single spike as transient. Consider a host upgrade when CPU pressure, memory usage, or disk usage stays close to its rejection threshold during normal workload for sustained periods, or when queues repeatedly accumulate and customer applications become slow. Add the resource corresponding to the bottleneck; do not estimate capacity from server count alone.

## Limitations and operational notes

- Admission control is a safety gate, not a hard real-time resource controller. Runtime isolation and per-container CPU, memory and PID limits remain necessary.
- The host metrics endpoint reports a point-in-time snapshot; historical trend collection and alert delivery are separate follow-up work.
- Queue state is in-process. Run one NEXHOST worker for lifecycle queue ownership, or move queue coordination to a shared durable backend before horizontally scaling the control plane.
- Disk usage is host-filesystem usage, not an exact per-server quota measurement.
- No automated host upgrade or customer workload eviction is performed.
