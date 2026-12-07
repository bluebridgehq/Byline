// Picks light or dark before the page paints: the visitor's own choice, else their system setting.
(() => {
  const root = document.documentElement;
  const KEY = "byline-theme";
  let chosen = null;
  try {
    chosen = localStorage.getItem(KEY);
  } catch {}
  const system = window.matchMedia("(prefers-color-scheme: dark)");
  const apply = (theme) => {
    root.dataset.theme = theme;
    for (const b of document.querySelectorAll("[data-theme-toggle]")) {
      b.setAttribute("aria-pressed", String(theme === "dark"));
    }
  };
  apply(chosen === "light" || chosen === "dark" ? chosen : system.matches ? "dark" : "light");
  system.addEventListener("change", (e) => {
    if (!chosen) apply(e.matches ? "dark" : "light");
  });
  document.addEventListener("click", (e) => {
    const button = e.target instanceof Element ? e.target.closest("[data-theme-toggle]") : null;
    if (!button) return;
    chosen = root.dataset.theme === "dark" ? "light" : "dark";
    try {
      localStorage.setItem(KEY, chosen);
    } catch {}
    apply(chosen);
  });
  document.addEventListener("DOMContentLoaded", () => apply(root.dataset.theme));
})();
