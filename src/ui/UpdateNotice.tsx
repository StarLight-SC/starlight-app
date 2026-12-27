import { useEffect, useRef, useState } from "react";
import { relaunch } from "@tauri-apps/plugin-process";
import { check, type Update } from "@tauri-apps/plugin-updater";

// Enable when the public release feed and signing public key are configured.
const UPDATER_ENABLED = false;
const CHECK_INTERVAL_MS = 6 * 60 * 60 * 1000;
const FIRST_CHECK_DELAY_MS = 30 * 1000;

export function UpdateNotice() {
  const [available, setAvailable] = useState<Update | null>(null);
  const [checking, setChecking] = useState(false);
  const [installing, setInstalling] = useState(false);
  const [progress, setProgress] = useState(0);
  const [message, setMessage] = useState("");
  const [error, setError] = useState("");
  const dismissedVersion = useRef<string | null>(null);

  async function checkForUpdates(manual = false) {
    if (!UPDATER_ENABLED) {
      if (manual) setMessage("La búsqueda de actualizaciones se activará cuando publiquemos la primera versión estable.");
      return;
    }
    if (checking || installing) return;
    setChecking(true);
    setError("");
    setMessage(manual ? "Buscando actualizaciones…" : "");
    try {
      const update = await check({ timeout: 15_000 });
      if (update && dismissedVersion.current !== update.version) {
        setAvailable((current) => {
          if (current && current.version !== update.version) void current.close();
          return update;
        });
        setMessage("");
      } else {
        if (update) await update.close();
        if (manual) setMessage("Tu Starlight Companion está actualizado.");
      }
    } catch (reason) {
      if (manual) {
        setError(reason instanceof Error ? reason.message : "No se pudo comprobar si hay actualizaciones.");
        setMessage("");
      }
    } finally {
      setChecking(false);
    }
  }

  useEffect(() => {
    if (!UPDATER_ENABLED) return;
    const firstTimeout = setTimeout(() => {
      void checkForUpdates();
    }, FIRST_CHECK_DELAY_MS);
    const timer = setInterval(() => void checkForUpdates(), CHECK_INTERVAL_MS);
    return () => {
      clearTimeout(firstTimeout);
      clearInterval(timer);
    };
  }, []);

  async function installUpdate() {
    if (!available || installing) return;
    setInstalling(true);
    setError("");
    setProgress(0);
    try {
      await available.downloadAndInstall((event) => {
        if (event.event === "Progress") {
          setProgress((current) => current + event.data.chunkLength);
        }
      });
      await relaunch();
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "No se pudo instalar la actualización.");
      setInstalling(false);
    }
  }

  async function dismissUpdate() {
    if (!available) return;
    dismissedVersion.current = available.version;
    await available.close();
    setAvailable(null);
  }

  return (
    <>
      <div className="update-toolbar">
        <span className="update-version-label">ACTUALIZACIONES</span>
        <button className="update-check-button" onClick={() => void checkForUpdates(true)} disabled={!UPDATER_ENABLED || checking || installing}>
          {!UPDATER_ENABLED ? "Próximamente" : checking ? "Buscando…" : "Buscar actualizaciones"}
        </button>
      </div>
      {(message || error) && !available && (
        <p className={error ? "update-feedback update-feedback-error" : "update-feedback"} role="status">
          {error || message}
        </p>
      )}
      {available && (
        <section className="update-notice" role="status" aria-live="polite">
          <div className="update-copy">
            <span className="update-eyebrow">ACTUALIZACIÓN DISPONIBLE</span>
            <strong>Starlight Companion {available.version}</strong>
            <p>{available.body || "Hay una nueva versión de Companion lista para instalar."}</p>
            {error && <p className="update-error">{error}</p>}
          </div>
          {installing ? (
            <span className="update-progress">Descargando e instalando… {Math.round(progress / 1024)} KB</span>
          ) : (
            <div className="update-actions">
              <button onClick={() => void installUpdate()}>Actualizar ahora</button>
              <button className="update-later" onClick={() => void dismissUpdate()}>Más tarde</button>
            </div>
          )}
        </section>
      )}
    </>
  );
}
