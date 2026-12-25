/* NEXHOST drifting petals: a soft, decorative fall of blossom petals and small leaves drawn on one
 * fixed canvas. It never takes pointer input, is hidden from assistive
 * technology, pauses while the tab is hidden. It follows only the in-app
 * Settings (Falling Petals / Reduce Animations), not the device's motion flag. Control it with window.NexhostPetals.set(true|false). */
(() => {
    "use strict";

    const PALETTES = {
        dark: ["#ffd9e4", "#ffc2d6", "#fff0f5", "#ffb3cb", "#ffe6ee"],
        light: ["#f48fb1", "#f06292", "#ec7fa6", "#f8a5c2", "#e75f93"]
    };
    const LEAVES = {
        dark: ["#9ad99a", "#b4e6a8", "#7cc987", "#c4eeb4"],
        light: ["#4caf6a", "#66bb6a", "#7cc47f", "#3f9d5e"]
    };
    const LEAF_SHARE = 0.32;

    let canvas = null;
    let ctx = null;
    let petals = [];
    let width = 0;
    let height = 0;
    let dpr = 1;
    let wanted = false;
    let frame = 0;
    let last = 0;
    let clock = 0;
    let resizeTimer = 0;

    const random = (min, max) => min + Math.random() * (max - min);
    const palette = () => (document.documentElement.dataset.theme === "light" ? PALETTES.light : PALETTES.dark);
    const allowed = () => wanted;

    function petalCount() {
        return Math.max(14, Math.min(34, Math.round(width / 46)));
    }

    function makePetal(spawnAnywhere) {
        const size = random(6, 13);
        return {
            x: random(-40, width + 40),
            y: spawnAnywhere ? random(-height * 0.1, height) : random(-60, -10),
            size,
            fall: random(28, 62) * (size / 9),
            sway: random(14, 38),
            swaySpeed: random(0.35, 0.9),
            phase: random(0, Math.PI * 2),
            rotation: random(0, Math.PI * 2),
            spin: random(-0.9, 0.9),
            flip: random(0, Math.PI * 2),
            flipSpeed: random(0.8, 2.2),
            alpha: random(0.45, 0.85),
            color: Math.floor(random(0, 5)),
            leaf: Math.random() < LEAF_SHARE
        };
    }

    function build() {
        const wantedCount = petalCount();
        while (petals.length < wantedCount) petals.push(makePetal(true));
        if (petals.length > wantedCount) petals.length = wantedCount;
    }

    function resize() {
        if (!canvas) return;
        dpr = Math.min(window.devicePixelRatio || 1, 2);
        width = window.innerWidth;
        height = window.innerHeight;
        canvas.width = Math.round(width * dpr);
        canvas.height = Math.round(height * dpr);
        ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
        build();
    }

    function drawLeaf(p, colors) {
        const r = p.size * 1.15;
        const squash = Math.max(0.3, Math.abs(Math.cos(p.flip)));
        ctx.save();
        ctx.translate(p.x, p.y);
        ctx.rotate(p.rotation);
        ctx.scale(squash, 1);
        ctx.globalAlpha = Math.min(0.95, Math.max(0.7, p.alpha + 0.2));
        const green = (colors === PALETTES.dark ? LEAVES.dark : LEAVES.light)[p.color % 4];
        ctx.fillStyle = green;
        ctx.beginPath();
        ctx.moveTo(0, r * 1.15);
        ctx.bezierCurveTo(r * 0.85, r * 0.5, r * 0.8, -r * 0.6, 0, -r * 1.15);
        ctx.bezierCurveTo(-r * 0.8, -r * 0.6, -r * 0.85, r * 0.5, 0, r * 1.15);
        ctx.fill();
        // midrib
        ctx.globalAlpha *= 0.55;
        ctx.strokeStyle = colors === PALETTES.dark ? "#2f6b3f" : "#2e7d4a";
        ctx.lineWidth = Math.max(0.6, r * 0.09);
        ctx.beginPath();
        ctx.moveTo(0, r * 1.0);
        ctx.lineTo(0, -r * 0.95);
        ctx.stroke();
        ctx.restore();
    }

    function drawPetal(p, colors) {
        if (p.leaf) { drawLeaf(p, colors); return; }
        const r = p.size;
        const squash = Math.max(0.28, Math.abs(Math.cos(p.flip)));
        ctx.save();
        ctx.translate(p.x, p.y);
        ctx.rotate(p.rotation);
        ctx.scale(squash, 1);
        // Pale petals need a little more opacity to stay visible on dark backgrounds.
        ctx.globalAlpha = colors === PALETTES.dark ? Math.min(0.95, p.alpha * 1.2) : p.alpha;
        ctx.fillStyle = colors[p.color % colors.length];
        ctx.beginPath();
        ctx.moveTo(0, r);
        ctx.bezierCurveTo(r * 1.1, r * 0.35, r * 0.95, -r * 0.9, r * 0.18, -r);
        ctx.lineTo(0, -r * 0.82);
        ctx.lineTo(-r * 0.18, -r);
        ctx.bezierCurveTo(-r * 0.95, -r * 0.9, -r * 1.1, r * 0.35, 0, r);
        ctx.fill();
        ctx.restore();
    }

    function tick(now) {
        frame = 0;
        if (!allowed() || document.hidden) return;
        const dt = Math.min(0.05, (now - last) / 1000 || 0.016);
        last = now;
        clock += dt;
        const wind = Math.sin(clock * 0.15) * 18;
        const colors = palette();

        ctx.clearRect(0, 0, width, height);
        for (let i = 0; i < petals.length; i++) {
            const p = petals[i];
            p.y += p.fall * dt;
            p.x += (Math.sin(clock * p.swaySpeed + p.phase) * p.sway + wind) * dt;
            p.rotation += p.spin * dt;
            p.flip += p.flipSpeed * dt;
            if (p.y - p.size > height || p.x < -80 || p.x > width + 80) {
                petals[i] = makePetal(false);
                continue;
            }
            drawPetal(p, colors);
        }
        frame = requestAnimationFrame(tick);
    }

    function start() {
        if (!allowed() || document.hidden || frame) return;
        if (!canvas) {
            canvas = document.createElement("canvas");
            canvas.id = "petal-canvas";
            canvas.setAttribute("aria-hidden", "true");
            ctx = canvas.getContext("2d");
            if (!ctx) { canvas = null; return; }
            document.body.appendChild(canvas);
            resize();
        }
        canvas.hidden = false;
        last = performance.now();
        frame = requestAnimationFrame(tick);
    }

    function stop() {
        if (frame) cancelAnimationFrame(frame);
        frame = 0;
        if (canvas) {
            canvas.hidden = true;
            ctx.clearRect(0, 0, width, height);
        }
    }

    function refresh() {
        if (allowed() && !document.hidden) start(); else stop();
    }

    window.addEventListener("resize", () => {
        clearTimeout(resizeTimer);
        resizeTimer = setTimeout(resize, 150);
    });
    document.addEventListener("visibilitychange", refresh);

    window.NexhostPetals = {
        set(enabled) {
            wanted = Boolean(enabled);
            if (document.body) refresh();
            else document.addEventListener("DOMContentLoaded", refresh, { once: true });
        },
        get running() { return Boolean(frame); }
    };
})();
