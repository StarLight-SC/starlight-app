# Starlight Companion

Windows desktop companion for Star Citizen. Reads the local `Game.log`, identifies supported activity events, converts quantities using activity-specific rules, and prepares reviewed records for Starlight Corporation.

## Scope

- Local, read-only monitoring of Star Citizen's `Game.log`.
- Incremental log ingestion; do not repeatedly parse the entire file.
- Version-aware parsers with preserved raw events and unknown-event diagnostics.
- Commerce transaction extraction first; mining and salvage parsers follow after dedicated log samples.
- Review-before-submit workflow. No automatic writes to Starlight.
- No separate Worker, D1 database, or second account system.

## Quantity rules

Quantity conversion is activity- and event-specific.

- Boxed commodities: derive SCU from the cargo-box data in the event. Do not assume the event's `quantity` field has the same meaning for every event type.
- Terrestrial mining gemstones: 1,000 stones = 1 SCU.
- Keep source quantity, unit, box size, unit amount, and normalized SCU separately for auditability.

## Development

The desktop shell uses Tauri 2, React, TypeScript, and Rust. The parser is independently testable.

### Windows prerequisites

- Node.js LTS and npm
- Rust stable toolchain
- Microsoft C++ Build Tools (MSVC)
- WebView2 Runtime

### Run locally

```powershell
npm install
npm run tauri dev
```

### Build Windows installer

```powershell
npm install
npm run tauri build
```

The installer output is generated under `src-tauri/target/release/bundle/`.

## Current implementation

- Tauri 2 desktop shell and Windows installer configuration.
- Native read-only monitor that tails the selected Game.log from its current end, emitting only newly appended lines.
- Handles log truncation by resetting its read offset when the file becomes shorter.
- UI for automatic monitoring status, Game.log path configuration, and a manual sample parser.
- Commerce parser for the observed request events: buy quantity in cSCU (divide by 100); sell quantity in the observed 1-SCU box format (quantity maps to SCU).
- Parser tests cover these known formats and missing quantity data.

The monitor starts at the end of the current file to avoid replaying an entire old session. Start it before beginning a game session to capture that session's events. This initial version does not yet resolve commodity GUIDs to display names, correlate buy/sell pairs, or submit records to Starlight.

## Data handling

Game logs can contain account identifiers, character names, machine details, and session metadata. Logs stay local by default. Never upload raw logs; only send reviewed structured records when the user explicitly confirms.

## Status

Project scaffold, automatic incremental Game.log monitoring, and initial commerce request parsing are implemented. Frontend tests and Windows Rust compilation are validated through GitHub Actions; the Windows desktop runtime still requires an end-to-end test on a machine running Star Citizen.


## Actualizaciones automáticas

La integración base de Tauri Updater está incorporada en el proyecto:
- La aplicación dispone de los plugins de actualización y reinicio.
- La interfaz incluye el aviso de nueva versión, descarga/instalación y opción de posponer.
- La comprobación está preparada para ejecutarse al abrir la aplicación y repetirse cada 6 horas, sin consultar GitHub continuamente.
- La instalación en Windows está configurada en modo pasivo.

**Todavía está desactivada intencionadamente** (`UPDATER_ENABLED = false` en `src/ui/UpdateNotice.tsx`). No se debe activar hasta el lanzamiento público: faltan la URL real del feed, la clave pública de firma y los secretos de firma de los builds. El endpoint `updates.example.invalid` y la clave pública vacía de `src-tauri/tauri.conf.json` son marcadores de configuración, no un servicio operativo.

### Preparación del lanzamiento
1. Crear el canal/repositorio público que alojará exclusivamente los instaladores y `latest.json`; el código fuente seguirá privado.
2. Generar la clave de firma Tauri en un equipo seguro. Guardar la clave privada y su contraseña como secretos de GitHub Actions (`TAURI_SIGNING_PRIVATE_KEY` y `TAURI_SIGNING_PRIVATE_KEY_PASSWORD`); nunca subir la clave privada al repositorio.
3. Poner la clave pública en `plugins.updater.pubkey` y la URL HTTPS real en `plugins.updater.endpoints`.
4. Activar `bundle.createUpdaterArtifacts` y `UPDATER_ENABLED`, y configurar el flujo de publicación firmado.
5. Publicar una primera versión instalada con soporte updater. Las versiones posteriores se ofrecerán desde el aviso de Companion.

La clave de firma debe conservarse de forma segura: perderla impide firmar actualizaciones que las instalaciones existentes acepten.


## Windows preview installer

The `Build Windows Installer` GitHub Actions workflow builds a Windows NSIS `.exe` installer on pushes to `main` and can also be started manually with `workflow_dispatch`. It runs the frontend tests, generates the application icon during CI, builds the Tauri desktop app, and publishes the installer as a 30-day workflow artifact. This preview build is for local testing; automatic in-app updates remain disabled until a signed update feed is configured.


## Companion 0.4.0

- Settings open as a dedicated view, without the activity dashboard behind them.
- Game.log can be selected with the native Windows file picker and saved separately.
- Transaction rows display the UTC date and hour/minute from the original Game.log timestamp.
- The full-width green monitor banner has been removed; connection state remains in the header.
- Official Star Citizen Game Telemetry client integration reads the live `actor.state.uec_balance` stream. The passphrase is stored in the Windows credential store; the Companion does not request game actions.
