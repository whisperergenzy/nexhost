(() => {
    const API = "/api";
    const token = localStorage.getItem("nexhost_token");
    const $ = selector => document.querySelector(selector);
    const output = $("#log-output");
    const message = $("#page-message");
    const queryBot = new URLSearchParams(location.search).get("bot");
    let bots = [];
    let activeBot = null;
    let autoScroll = true;
    let commandBusy = false;
    const samples = { cpu: [], memory: [], networkIn: [], networkOut: [] };
    let lastNetwork = null;

    function setMessage(text, error = false) {
        message.textContent = text || "";
        message.style.color = error ? "#f1a4a8" : "#8f88a0";
    }

    async function api(path, options = {}) {
        const response = await fetch(API + path, {
            ...options,
            headers: {
                Authorization: token ? "Bearer " + token : "",
                ...(options.body ? { "Content-Type": "application/json" } : {}),
                ...(options.headers || {})
            }
        });
        const data = await response.json().catch(() => ({}));
        if (!response.ok || data.success === false) {
            if (response.status === 401) location.href = "/";
            throw new Error(data.message || `Request failed (${response.status})`);
        }
        return data;
    }

    function duration(seconds) {
        if (seconds == null) return "--";
        const total = Math.max(0, Math.floor(seconds));
        const hours = Math.floor(total / 3600);
        const minutes = Math.floor((total % 3600) / 60);
        const secs = total % 60;
        if (hours) return `${hours}h ${minutes}m`;
        if (minutes) return `${minutes}m ${secs}s`;
        return `${secs}s`;
    }

    function bytes(value) {
        if (value == null || !Number.isFinite(Number(value))) return "Not reported";
        const amount = Number(value);
        if (amount < 1024) return `${amount.toFixed(0)} B`;
        const units = ["KiB", "MiB", "GiB", "TiB"];
        let size = amount / 1024;
        let unit = 0;
        while (size >= 1024 && unit < units.length - 1) { size /= 1024; unit++; }
        return `${size.toFixed(2)} ${units[unit]}`;
    }

    function chart(target, points, color = "#b395ed", secondary = null) {
        if (!points.length) {
            target.innerHTML = '<div class="sparkline-empty">Collecting live samples…</div>';
            return;
        }
        const all = points.concat(secondary || []).map(point => point.value);
        const max = Math.max(1, ...all) * 1.15;
        const line = values => values.map((point, index) => {
            const x = values.length < 2 ? 50 : 1 + index / (values.length - 1) * 98;
            const y = 31 - Math.max(0, point.value) / max * 27;
            return `${x.toFixed(1)},${y.toFixed(1)}`;
        }).join(" ");
        const primaryPoints = line(points);
        const area = `0,34 ${primaryPoints} 100,34`;
        const other = secondary?.length ? `<polyline points="${line(secondary)}" fill="none" stroke="#777184" stroke-width="1.3" vector-effect="non-scaling-stroke"/>` : "";
        target.innerHTML = `<svg viewBox="0 0 100 35" preserveAspectRatio="none" role="img" aria-label="Live resource trend"><polygon points="${area}" fill="${color}" opacity=".2"/><polyline points="${primaryPoints}" fill="none" stroke="${color}" stroke-width="1.2" vector-effect="non-scaling-stroke"/>${other}</svg>`;
    }

    function appendSample(key, value) {
        if (value == null || !Number.isFinite(Number(value))) return;
        samples[key].push({ value: Number(value) });
        if (samples[key].length > 40) samples[key].shift();
    }

    async function loadBots() {
        const result = await api("/bots");
        bots = result.bots || [];
        activeBot = bots.find(bot => String(bot.id) === String(queryBot)) || bots[0] || null;
        if (!activeBot) {
            $("#server-name").textContent = "No servers yet";
            $("#server-address").textContent = "Create a server in your dashboard to get started.";
            output.textContent = "No server selected.";
            return;
        }
        $("#server-name").textContent = activeBot.name;
        $("#server-address").textContent = `Entry file · ${activeBot.entry_file || "--"}`;
        document.title = `${activeBot.name} · Console · NEXHOST`;
        await refresh();
    }

    async function loadLogs() {
        if (!activeBot) return;
        try {
            const result = await api(`/bots/${encodeURIComponent(activeBot.id)}/logs`);
            output.textContent = result.logs || "No logs available yet.";
            if (autoScroll) output.scrollTop = output.scrollHeight;
        } catch (error) {
            output.textContent = error.message;
        }
    }

    async function loadResources() {
        if (!activeBot) return;
        try {
            const result = await api(`/bots/${encodeURIComponent(activeBot.id)}/resources`);
            const resource = result.resources || {};
            const running = resource.running === true;
            const cpu = resource.cpuPercent == null ? null : Number(resource.cpuPercent);
            const memory = resource.memoryMB == null ? null : Number(resource.memoryMB);
            $("#server-status").classList.toggle("offline", !running);
            $("#server-status").innerHTML = `<i></i> ${running ? "Running" : String(resource.status || "Stopped")}`;
            $("#server-uptime").textContent = running ? duration(resource.uptimeSeconds) : "--";
            $("#cpu-value").textContent = running && Number.isFinite(cpu) ? `${cpu.toFixed(2)}%` : "--";
            $("#memory-value").textContent = running && Number.isFinite(memory) ? `${memory.toFixed(2)} MiB` : "--";
            appendSample("cpu", running ? cpu : null);
            appendSample("memory", running ? memory : null);
            chart($("#cpu-chart"), samples.cpu, "#b395ed");
            chart($("#memory-chart"), samples.memory, "#9b83d5");
            const rx = running && resource.networkRxBytes != null ? Number(resource.networkRxBytes) : null;
            const tx = running && resource.networkTxBytes != null ? Number(resource.networkTxBytes) : null;
            if (rx != null && tx != null && lastNetwork && Date.now() > lastNetwork.time && rx >= lastNetwork.rx && tx >= lastNetwork.tx) {
                const elapsed = (Date.now() - lastNetwork.time) / 1000;
                appendSample("networkIn", (rx - lastNetwork.rx) * 8 / elapsed);
                appendSample("networkOut", (tx - lastNetwork.tx) * 8 / elapsed);
            }
            lastNetwork = rx == null || tx == null ? null : { rx, tx, time: Date.now() };
            $("#network-value").textContent = rx == null || tx == null ? "Counters unavailable" : `↓ ${bytes(rx)}  ↑ ${bytes(tx)}`;
            $("#network-rate").textContent = rx == null ? "Runtime does not report network counters" : "Downloaded / uploaded total";
            chart($("#network-chart"), samples.networkIn, "#b395ed", samples.networkOut);
            const disk = resource.diskBytes;
            $("#disk-value").textContent = bytes(disk);
            $("#disk-note").textContent = disk == null ? "Storage usage is not reported by this runtime" : "Total size of files in this bot's storage folder";
            $("#disk-fill").style.width = disk == null ? "0" : `${Math.min(100, Math.max(1, Math.log10(Number(disk) + 1) * 8))}%`;
            $("#resource-updated").textContent = `Updated ${new Date().toLocaleTimeString()}`;
        } catch (error) {
            $("#resource-updated").textContent = error.message;
        }
    }

    async function checkTerminal() {
        if (!activeBot) return;
        const input = $("#command-input");
        const button = $("#command-submit");
        try {
            const result = await api(`/bots/${encodeURIComponent(activeBot.id)}/terminal/status`);
            const available = result.terminalAvailable === true;
            input.disabled = !available;
            button.disabled = !available;
            input.placeholder = available ? "Type a command…" : "Docker runtime required for commands";
            $("#terminal-note").textContent = available ? "Isolated container · /app" : (result.message || "Container terminal unavailable");
        } catch (error) {
            input.disabled = true;
            button.disabled = true;
            input.placeholder = "Terminal unavailable";
            $("#terminal-note").textContent = error.message;
        }
    }

    async function runCommand(event) {
        event.preventDefault();
        const input = $("#command-input");
        const button = $("#command-submit");
        const command = input.value.trim();
        if (!command || commandBusy || !activeBot) return;
        commandBusy = true;
        button.disabled = true;
        output.textContent += `\n/app $ ${command}\n`;
        output.scrollTop = output.scrollHeight;
        input.value = "";
        try {
            const response = await fetch(`${API}/bots/${encodeURIComponent(activeBot.id)}/terminal`, {
                method: "POST",
                headers: { Authorization: token ? `Bearer ${token}` : "", "Content-Type": "application/json" },
                body: JSON.stringify({ command })
            });
            if (!response.ok) {
                const data = await response.json().catch(() => ({}));
                throw new Error(data.message || `Command failed (${response.status})`);
            }
            if (!response.body) throw new Error("Streaming output is not supported by this browser.");
            const reader = response.body.getReader();
            const decoder = new TextDecoder();
            while (true) {
                const { value, done } = await reader.read();
                if (done) break;
                output.textContent += decoder.decode(value, { stream: true });
                if (output.textContent.length > 100000) output.textContent = output.textContent.slice(-100000);
                output.scrollTop = output.scrollHeight;
            }
            output.textContent += decoder.decode();
        } catch (error) {
            output.textContent += `[error] ${error.message}\n`;
        } finally {
            commandBusy = false;
            button.disabled = input.disabled;
            input.focus();
        }
    }

    async function processAction(action) {
        if (!activeBot) return;
        const buttons = document.querySelectorAll("[data-process]");
        buttons.forEach(button => button.disabled = true);
        try {
            const result = await api(`/bots/${encodeURIComponent(activeBot.id)}/${action}`, { method: "POST" });
            setMessage(result.message || `Server ${action} completed.`);
            await refresh();
        } catch (error) {
            setMessage(error.message, true);
        } finally {
            buttons.forEach(button => button.disabled = false);
        }
    }

    async function refresh() {
        await Promise.all([loadLogs(), loadResources(), checkTerminal()]);
    }

    document.querySelectorAll("[data-process]").forEach(button => {
        button.addEventListener("click", () => processAction(button.dataset.process));
    });
    $("#refresh-logs").addEventListener("click", loadLogs);
    $("#copy-logs").addEventListener("click", async () => {
        try { await navigator.clipboard.writeText(output.textContent); setMessage("Console output copied."); }
        catch { setMessage("Clipboard access is unavailable in this browser.", true); }
    });
    $("#command-form").addEventListener("submit", runCommand);
    output.addEventListener("scroll", () => {
        autoScroll = output.scrollTop + output.clientHeight >= output.scrollHeight - 24;
        $("#log-state").textContent = autoScroll ? "Auto-refresh on" : "Scroll to latest to follow";
    });

    if (!token) {
        location.href = "/";
        return;
    }
    loadBots().catch(error => setMessage(error.message, true));
    window.setInterval(() => { if (activeBot && !commandBusy) refresh(); }, 3000);
})();


/* Stop mobile browser pull-to-refresh from replacing the active workspace.
   Normal scrolling remains enabled; only downward overscroll at the top edge
   is cancelled. */
(() => {
    let startY = 0;
    let startX = 0;
    let tracking = false;

    document.addEventListener("touchstart", event => {
        if (event.touches.length !== 1) {
            tracking = false;
            return;
        }
        startY = event.touches[0].clientY;
        startX = event.touches[0].clientX;
        tracking = true;
    }, { passive: true, capture: true });

    document.addEventListener("touchmove", event => {
        if (!tracking || event.touches.length !== 1) return;
        const touch = event.touches[0];
        const deltaY = touch.clientY - startY;
        const deltaX = touch.clientX - startX;
        if (deltaY <= 0 || Math.abs(deltaY) <= Math.abs(deltaX)) return;

        let node = event.target instanceof Element ? event.target : null;
        while (node && node !== document.body && node !== document.documentElement) {
            const style = window.getComputedStyle(node);
            if (/(auto|scroll|overlay)/.test(style.overflowY) &&
                node.scrollHeight > node.clientHeight &&
                node.scrollTop > 0) {
                return;
            }
            node = node.parentElement;
        }

        if (window.scrollY <= 0) {
            event.preventDefault();
        }
    }, { passive: false, capture: true });

    document.addEventListener("touchend", () => { tracking = false; }, { passive: true, capture: true });
    document.addEventListener("touchcancel", () => { tracking = false; }, { passive: true, capture: true });
})();
