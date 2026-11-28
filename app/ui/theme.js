(() => {
  const key = "tractor-arena-theme";
  const root = document.documentElement;
  const browserColor = document.querySelector('meta[name="theme-color"]');
  const system = window.matchMedia("(prefers-color-scheme: dark)");
  const themes = ["system", "light", "dark"];
  let preference = "dark";

  function apply() {
    const theme = preference === "system" ? (system.matches ? "dark" : "light") : preference;
    root.dataset.theme = theme;
    browserColor.content = theme === "light" ? "#0e4435" : "#183d2e";
  }

  function choose(value) {
    if (!themes.includes(value)) return;
    preference = value;
    apply();
    try {
      localStorage.setItem(key, preference);
    } catch {
      // The selection still applies to the current page.
    }
  }

  try {
    const saved = localStorage.getItem(key);
    if (themes.includes(saved)) preference = saved;
  } catch {
    // Browsers that block storage still use the default theme.
  }
  apply();
  system.addEventListener("change", () => {
    if (preference === "system") apply();
  });

  document.addEventListener("DOMContentLoaded", () => {
    const picker = document.querySelector(".theme-picker");
    if (picker) {
      for (const radio of picker.querySelectorAll('input[type="radio"]')) radio.checked = radio.value === preference;
      picker.addEventListener("change", event => choose(event.target.value));
      picker.hidden = false;
      return;
    }
    const toggle = document.querySelector(".theme-switch input");
    const selector = toggle ? null : document.querySelector(".theme-select");
    const control = toggle ?? selector;
    if (!control) return;
    if (toggle) {
      toggle.checked = root.dataset.theme === "dark";
      toggle.closest(".theme-switch").hidden = false;
    } else {
      selector.value = root.dataset.theme;
      selector.hidden = false;
    }
    control.addEventListener("change", () => {
      choose(toggle ? (toggle.checked ? "dark" : "light") : selector.value);
    });
  });
})();
