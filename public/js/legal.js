fetch("/api/support/contact").then(r => r.ok ? r.json() : null).then(d => {
    if (!d || !d.email) return;
    document.querySelectorAll("[data-support-email]").forEach(a => { a.href = "mailto:" + d.email; a.textContent = d.email; });
    document.querySelectorAll("[data-support-text]").forEach(s => { if (s.parentElement) s.parentElement.textContent = ""; });
}).catch(() => {});
