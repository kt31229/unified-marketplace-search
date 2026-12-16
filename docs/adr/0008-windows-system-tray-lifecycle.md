# Windows System Tray Lifecycle

Status: accepted

Production launches on Windows (`start-ums.cmd` and `npm start`) spawn a server-owned hidden PowerShell + .NET WinForms (`System.Windows.Forms.NotifyIcon`) child process that strictly mirrors the server's running state, while keeping `npm run dev`, non-Windows platforms, tests, and explicit `--no-tray` / `UMS_NO_TRAY=1` runs tray-free. Left-clicking opens the webapp in Chrome, and right-clicking exposes **Open References Folder**, a separator, **Restart**, **Rebuild**, and **Quit**, with lifecycle transitions executed by a small detached Node helper (`dist/server/tray-action.js`).

## Considered Options

- **Persistent external tray supervisor:** Keeps the tray icon alive across **Restart** and **Rebuild**, but requires tracking an independent background process outside the server's lifecycle and handling orphaned/stale tray state if the server is stopped externally.
- **Third-party npm tray wrapper (`systray2`) or Electron/Tauri shell:** Bundles prebuilt native/Go binaries or desktop runtime packaging, contradicting ADR-0002's zero-native-build stance.
- **No system tray wrapper (original ADR-0002 stance):** Requires keeping a terminal or manually re-running `start-ums.cmd` / `npm run build` to restart, rebuild, open the webapp, or find `reference_images`.

## Consequences

- **Zero new dependencies:** PowerShell + .NET WinForms are built into Windows, preserving ADR-0002's zero-native-build runtime floor.
- **Strict "tray icon == server running" invariant:** The tray script polls both a stop-sentinel file and the parent server PID, disposing its `NotifyIcon` automatically on **Quit**, in-app **Stop server**, `Ctrl+C`, or crash.
- **Tray and favicon assets:** Loads `public/app-icon.ico` into `System.Drawing.Icon` for the Windows tray icon (falling back to `SystemIcons::Application` if missing) and serves `public/favicon.svg` + `public/app-icon.ico` as the webapp favicon.
- **Detached lifecycle transitions:** **Restart** and **Rebuild** gracefully stop the current server (`POST /api/system/shutdown` with forced PID kill fallback), optionally run `npm run build`, and launch the replacement server detached with `--no-open` (returning the terminal prompt if originally started via `npm start`).
- **Rebuild failure handling:** If `npm run build` fails during **Rebuild**, the full output is written to `<dataDir>/logs/last-rebuild-error.log`, a Windows balloon notification is shown, and the server stays stopped with no tray icon.
