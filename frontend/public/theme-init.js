'use strict';
// Loaded synchronously from <head> so the theme paints before first frame.
// `stores/themeStore.js` also applies the theme, but it runs when the bundle
// executes — after the browser has already painted the light page — so every
// dark-mode reader saw the whole product flash light on load and then invert
// under them. The key and the rules must match that store exactly.
(function () {
  var saved = null;
  try {
    saved = localStorage.getItem('acadynex_theme');
    if (saved === null) {
      // Legacy key from before the Acadynex rename; migrate it once so the
      // theme store and this pre-paint script never disagree.
      saved = localStorage.getItem('edusuite_theme');
      if (saved !== null) {
        localStorage.setItem('acadynex_theme', saved);
        localStorage.removeItem('edusuite_theme');
      }
    }
  } catch (error) {
    // localStorage can throw (private mode / disabled storage); the default
    // light theme is a safe fallback.
  }
  var dark =
    saved === 'dark' ||
    ((saved === null || saved === 'system') &&
      window.matchMedia('(prefers-color-scheme: dark)').matches);
  document.documentElement.classList.toggle('dark', dark);
  document.documentElement.style.colorScheme = dark ? 'dark' : 'light';
})();
