// Läuft vor dem ersten Zeichnen: gespeichertes Design und gespeicherte Sprache
// setzen, damit die Seite nicht erst hell oder deutsch aufblitzt.
(function () {
  var root = document.documentElement;
  var read = function (key) { try { return localStorage.getItem(key); } catch (e) { return null; } };
  var theme = read('stepsales.theme');
  if (theme === 'light' || theme === 'dark') root.dataset.theme = theme;
  var lang = read('stepsales.lang');
  if (lang === 'de' || lang === 'en' || lang === 'bs') root.lang = lang;
  // Bis die Sprache feststeht, bleibt der Inhalt unsichtbar (app.js entfernt die Klasse).
  root.classList.add('booting');
})();
