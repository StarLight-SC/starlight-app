# Starlight Overlay Lab

Editor web local e independiente para diseñar la interfaz del futuro overlay de Starlight Companion. No añade dependencias al proyecto principal ni modifica el runtime de Tauri.

## Ejecutar en Windows

Desde la carpeta raíz del repositorio:

```powershell
npm install
npx vite overlay-lab --config overlay-lab/vite.config.js
```

Abrir http://127.0.0.1:5173. Vite ofrece recarga en caliente: los cambios de HTML, CSS y JavaScript se reflejan en el navegador sin generar un instalador de Windows.

## Funciones iniciales

- Lienzo de referencia con resolución seleccionable.
- Carga de capturas locales (máximo 3 MB por imagen) y selección entre fondos.
- Paneles de ejemplo arrastrables y redimensionables.
- Activación/ocultación de secciones e indicadores.
- Ajustes de color, opacidad, tamaño y posición.
- Perfiles locales y escenarios de diseño.
- Guías de zonas seguras y cuadrícula.
- Persistencia local en el navegador.

Los valores de los paneles son datos simulados. Este laboratorio no se conecta todavía a Star Citizen ni crea una ventana transparente sobre el juego. La barra autoocultable y su interacción nativa se validarán en una fase posterior.

Las capturas y preferencias se almacenan en el almacenamiento local del navegador. Evita imágenes muy grandes; las capturas se limitan a 3 MB para reducir el riesgo de alcanzar la cuota local.
