// Light or dark. Runs in the head, before the page draws, so the wrong colours never flash.
(() => {
  const root = document.documentElement;
  const system = matchMedia("(prefers-color-scheme: dark)");
  const saved = () => {
    try {
      return localStorage.getItem("vaultdrop-theme");
    } catch {
      return null; // Without browser storage the switch still works for this page.
    }
  };
  const label = () => document.querySelector(".theme-toggle")?.setAttribute("aria-checked", root.dataset.theme === "dark");

  function apply(theme) {
    root.dataset.theme = theme;
    document.querySelector('meta[name="theme-color"]')?.setAttribute("content", theme === "dark" ? "#1829b4" : "#1d35e0");
    label();
  }

  function choose(theme, button) {
    try {
      localStorage.setItem("vaultdrop-theme", theme);
    } catch {
      // Same as above.
    }
    if (!document.startViewTransition || matchMedia("(prefers-reduced-motion: reduce)").matches) {
      apply(theme);
      return;
    }
    // The new colours spread across the page as a growing circle from the switch.
    const {left, top, width, height} = button.getBoundingClientRect();
    const x = left + width / 2;
    const y = top + height / 2;
    const radius = Math.hypot(Math.max(x, innerWidth - x), Math.max(y, innerHeight - y));
    document.startViewTransition(() => apply(theme)).ready.then(() => root.animate(
      {clipPath: [`circle(0 at ${x}px ${y}px)`, `circle(${radius}px at ${x}px ${y}px)`]},
      {duration: 700, easing: "cubic-bezier(.4, 0, .2, 1)", pseudoElement: "::view-transition-new(root)"},
    ), () => {}); // A second click cancels the first animation.
  }

  const stored = saved();
  apply(["light", "dark"].includes(stored) ? stored : system.matches ? "dark" : "light");
  document.addEventListener("DOMContentLoaded", label);
  document.addEventListener("click", event => {
    const button = event.target.closest(".theme-toggle");
    if (button) choose(root.dataset.theme === "dark" ? "light" : "dark", button);
  });
  system.addEventListener("change", () => {
    if (!saved()) apply(system.matches ? "dark" : "light");
  });
})();
