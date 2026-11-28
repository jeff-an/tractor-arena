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
    const selector = document.querySelector(".theme-select");
    selector.value = root.dataset.theme;
    selector.hidden = false;
    selector.addEventListener("change", () => {
      apply(selector.value);
      try {
        localStorage.setItem(key, selector.value);
      } catch {
        // The selection still applies to the current page.
      }
    });
  });
})();
