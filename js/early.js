// Runs before the first paint: applies the saved theme, so the page does not flash.
(() => {
  const colors = { light: '#f3f5f9', dark: '#0e1116' };
  let theme = '';
  try { theme = localStorage.getItem('htmllauncher.theme') || ''; } catch { /* storage is off */ }
  if (Object.prototype.hasOwnProperty.call(colors, theme)) {
    document.documentElement.dataset.theme = theme;
    for (const meta of document.querySelectorAll('meta[name=theme-color]')) meta.content = colors[theme];
  }
  // Opened from a disk by a double click: browsers do not run modules there, so say what to do
  if (location.protocol === 'file:') addEventListener('DOMContentLoaded', () => {
    const note = document.createElement('p');
    note.className = 'notice';
    note.textContent = 'HTML Launcher works from a website, not from a file on the disk: publish this folder on GitHub Pages. HTML Launcher работает с сайта, а не из файла на диске: опубликуйте эту папку на GitHub Pages.';
    document.querySelector('main').replaceChildren(note);
  });
})();
