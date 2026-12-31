// Applies the saved theme + accent before first paint (kept out of inline script for CSP).
(function () {
  try {
    var t = JSON.parse(localStorage.getItem('veil.theme')) || 'system';
    var a = JSON.parse(localStorage.getItem('veil.accent')) || 'violet';
    if (t !== 'system') document.documentElement.dataset.theme = t;
    document.documentElement.dataset.accent = a;
  } catch (e) { }
})();
