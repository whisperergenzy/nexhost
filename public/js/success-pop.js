"use strict";

// Centered success popup: the circle is drawn first, then the tick.
function showSuccessPop(message) {
    document.querySelector(".success-pop")?.remove();
    const pop = document.createElement("div");
    pop.className = "success-pop";
    pop.setAttribute("role", "status");
    pop.setAttribute("aria-live", "polite");
    pop.innerHTML = '<div class="success-pop-card"><svg viewBox="0 0 100 100" aria-hidden="true"><circle class="sp-ring" cx="50" cy="50" r="45" pathLength="100"/><path class="sp-tick" d="M30 52 L44 66 L72 38" pathLength="100"/></svg><p class="success-pop-message"></p></div>';
    pop.querySelector(".success-pop-message").textContent = message;
    document.body.appendChild(pop);
    setTimeout(() => pop.classList.add("out"), 2400);
    setTimeout(() => pop.remove(), 2800);
}
window.showSuccessPop = showSuccessPop;
