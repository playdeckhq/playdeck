// Runs before the page is drawn, so a dark choice never flashes light.
try {
  if (localStorage.getItem('theme') === 'dark') document.documentElement.dataset.theme = 'dark';
} catch (error) {
  console.warn(`theme not read: ${error.message}`);
}
