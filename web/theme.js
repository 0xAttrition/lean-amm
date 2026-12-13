// The theme chosen last, before the page is drawn (a file of its own: the page's CSP runs no inline script).
try { const t = localStorage.getItem('theme'); if (t) document.documentElement.dataset.theme = t; } catch (e) {}

document.addEventListener("click", event => {
  const more = document.querySelector(".lc-more[open]");
  if (more && (!more.contains(event.target) || event.target.closest("a"))) more.open = false;
});
document.addEventListener("keydown", event => {
  const more = document.querySelector(".lc-more[open]");
  if (event.key === "Escape" && more) { more.open = false; more.querySelector("summary").focus(); }
});
