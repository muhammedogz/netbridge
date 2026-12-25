// Apply theme and palette before first paint to avoid a flash of the wrong colours.
// In a file of its own: no script that is part of a page itself may run (see static.ts).
(function () {
  try {
    var t = localStorage.getItem('netbridge-theme');
    if (t !== 'light' && t !== 'dark') {
      t = window.matchMedia('(prefers-color-scheme: light)').matches ? 'light' : 'dark';
    }
    document.documentElement.dataset.theme = t;
    // A name that styles.css doesn't know changes nothing.
    document.documentElement.dataset.palette = localStorage.getItem('netbridge-palette') || 'default';
  } catch (e) {
    document.documentElement.dataset.theme = 'dark';
  }
})();
