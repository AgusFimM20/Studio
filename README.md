# Studio

App de estudio personal (PWA). Funciona en iPhone y en la computadora, también sin conexión.

- Temario por materia con estados: pendiente, visto (automático), aprendido (lo marca el usuario) y "a repasar".
- Resúmenes por tema: lo que viene de los apuntes y lo que completó la IA, marcado aparte.
- Tarjetas con repaso espaciado (FSRS-4.5), quiz rápido, simulacro de final oral y método Feynman.
- Escuchar: lectura en voz alta con las voces del dispositivo, con pausas para responder.
- Cargar material con Gemini: PDF, Word, texto, fotos, audio y video de clases (File API, en tramos de 30 min).
- Audios con voz natural (Gemini TTS): guion hablado con pausas para responder, guardado en el dispositivo, suena con la pantalla bloqueada.
- Defensa de tesis: a partir del PDF o Word arma capítulos, preguntas del tribunal, puntos débiles y guion de exposición con cronómetro.
- Sprints de estudio con tablero y retro; plan diario según la fecha del examen.
- IAs de respaldo (Groq, OpenRouter) y modo manual para usar ChatGPT, NotebookLM o Claude copiando y pegando.
- Sincronización entre dispositivos con Supabase (tabla `studio_data`, SQL en Ajustes).
- Botón de actualizar arriba a la derecha. Respaldo por archivo.

## Estructura

- `index.html`, `css/app.css`, `js/*.js`: la app, sin paso de compilación.
- `content/*.json`: materias precargadas. `content/index.json` lista cuáles se cargan.
- `sw.js`: service worker. Al publicar una versión nueva, subir `VERSION` en `sw.js` y en `js/app.js`.

Los datos del usuario (avance, material cargado, clave de Gemini) quedan en IndexedDB del dispositivo; no se suben al repositorio.

Fuentes Inter y Space Grotesk (SIL Open Font License), lector de Word mammoth.js (BSD-2).
