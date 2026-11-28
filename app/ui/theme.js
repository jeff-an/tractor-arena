(() => {
  const key = "tractor-arena-theme";
  const root = document.documentElement;
  const browserColor = document.querySelector('meta[name="theme-color"]');
  function apply(value) {
    const theme = value === "light" ? "light" : "dark";
    root.dataset.theme = theme;
    browserColor.content = theme === "light" ? "#0e4435" : "#183d2e";
  }

  try {
    apply(localStorage.getItem(key));
  } catch {
    // Browsers that block storage still use the default theme.
  }

  document.addEventListener("DOMContentLoaded", () => {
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
      const theme = toggle ? (toggle.checked ? "dark" : "light") : selector.value;
      apply(theme);
      try {
        localStorage.setItem(key, theme);
      } catch {
        // The selection still applies to the current page.
      }
    });
  });
})();
