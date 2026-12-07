// Set the theme before the first paint, so day mode doesn't flash dark.
// A separate file (not inline) because the page's CSP allows only same-origin scripts.
(function () {
  var t = null;
  try { t = localStorage.getItem('canvas-theme'); } catch (e) {}
  if (t !== 'light' && t !== 'dark') t = window.matchMedia && matchMedia('(prefers-color-scheme: light)').matches ? 'light' : 'dark';
  document.documentElement.dataset.theme = t;
})();
