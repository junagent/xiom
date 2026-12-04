// The client keeps its colour scheme choice (护眼绿 / 暗色) in localStorage. Apply it to the shell's
// caption strip before the first paint, so a light page never opens under a dark band. /* xiomCaptionTheme */
try {
  var stored = window.localStorage.getItem('xdpool.theme');
  // No stored choice (fresh profile, or the store was reset): keep whatever theme the shell
  // already served from its own memory instead of forcing dark over it.
  if (stored === 'light' || stored === 'dark') document.documentElement.setAttribute('data-xiom-theme', stored);
} catch (e) {}
window.__xdhost_registry = {};
window.__ModuleLoader__ = { load({ id, factory }) { window.__xdhost_registry[id] = factory; } };
