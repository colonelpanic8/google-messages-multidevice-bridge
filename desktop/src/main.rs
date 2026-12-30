#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use std::fs;
use std::path::PathBuf;
use std::sync::Mutex;

use tauri::menu::{Menu, MenuItem};
use tauri::tray::{TrayIconBuilder, TrayIconEvent};
use tauri::{AppHandle, Emitter, Manager, State, WindowEvent};

mod clipboard;
mod dropped_files;

const MAX_ATTACHMENT_BYTES: usize = 20 * 1024 * 1024;

const KEYRING_SERVICE: &str = "google-messages-multidevice-bridge";
const KEYRING_USER: &str = "api-token";

// Name of the installed .desktop file and icon.
#[cfg(target_os = "linux")]
const LINUX_APP_ID: &str = "google-messages-desktop";

// Preconfiguration hooks for Nix-managed hosts. The secret itself is never
// baked into the binary: the wrapper (or the user's session environment)
// supplies it at launch, and the keyring/file store stays the fallback.
const ENV_BRIDGE_URL: &str = "GOOGLE_MESSAGES_BRIDGE_URL";
const ENV_TOKEN: &str = "GOOGLE_MESSAGES_BRIDGE_TOKEN";
const ENV_TOKEN_FILE: &str = "GOOGLE_MESSAGES_BRIDGE_TOKEN_FILE";

struct Paths {
    config_dir: PathBuf,
}

impl Paths {
    fn url_file(&self) -> PathBuf {
        self.config_dir.join("bridge-url")
    }
    fn token_file(&self) -> PathBuf {
        self.config_dir.join("token")
    }
}

struct Unread(Mutex<u32>);

fn keyring_entry() -> Result<keyring::Entry, keyring::Error> {
    keyring::Entry::new(KEYRING_SERVICE, KEYRING_USER)
}

fn read_bridge_url(paths: &Paths) -> Option<String> {
    // A managed URL wins so every host opens the same bridge; it is validated
    // the same way as a manually entered one.
    if let Some(url) = env_value(ENV_BRIDGE_URL).and_then(|raw| validate_bridge_url(&raw)) {
        return Some(url);
    }
    let value = fs::read_to_string(paths.url_file()).ok()?;
    nonempty(value)
}

/// Trimmed non-blank text, or `None` for missing/blank input.
fn nonempty(value: String) -> Option<String> {
    let trimmed = value.trim();
    (!trimmed.is_empty()).then(|| trimmed.to_string())
}

fn env_value(name: &str) -> Option<String> {
    std::env::var(name).ok().and_then(nonempty)
}

fn env_file_value(name: &str) -> Option<String> {
    let path = std::env::var(name).ok()?;
    let path = path.trim();
    if path.is_empty() {
        return None;
    }
    fs::read_to_string(path).ok().and_then(nonempty)
}

fn validate_bridge_url(raw: &str) -> Option<String> {
    let parsed = url::Url::parse(raw.trim()).ok()?;
    if !matches!(parsed.scheme(), "http" | "https") {
        return None;
    }
    Some(parsed.to_string())
}

/// The preseed wins over whatever is stored. The stored lookup stays lazy so a
/// preseeded token never touches the keyring.
fn select_token(
    preseed: Option<String>,
    stored: impl FnOnce() -> Option<String>,
) -> Option<String> {
    preseed.or_else(stored)
}

fn write_private(path: &PathBuf, contents: &str) -> Result<(), String> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    }
    fs::write(path, contents).map_err(|e| e.to_string())?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(path, fs::Permissions::from_mode(0o600)).map_err(|e| e.to_string())?;
    }
    Ok(())
}

#[tauri::command]
fn get_bridge_url(paths: State<Paths>) -> Option<String> {
    read_bridge_url(&paths)
}

/// Persists the bridge address. The window is not navigated anywhere: it runs
/// the bundled client for its whole life, and the client reaches the bridge
/// over the API alone.
#[tauri::command]
fn save_bridge_url(paths: State<Paths>, url: String) -> Result<(), String> {
    let normalized = validate_bridge_url(&url).ok_or("Use an http or https URL.")?;
    write_private(&paths.url_file(), &normalized)
}

/// WebKitGTK drops `target="_blank"` and `window.open` for a window that has no
/// new-window handler, so links in messages go nowhere. The client hands them
/// here instead and the desktop's own browser takes them.
#[tauri::command]
fn open_external(url: String) -> Result<(), String> {
    let target = validate_bridge_url(&url).ok_or("Only http and https links open externally.")?;
    let program = if cfg!(target_os = "macos") {
        "open"
    } else if cfg!(target_os = "windows") {
        "explorer"
    } else {
        "xdg-open"
    };
    std::process::Command::new(program)
        .arg(&target)
        .spawn()
        .map(|_| ())
        .map_err(|e| e.to_string())
}

/// The client owns every screen now, so changing the bridge is a message to it
/// rather than a navigation.
fn open_setup(app: &AppHandle) {
    let _ = app.emit("show-connect", ());
}

#[derive(serde::Serialize)]
struct AppInfo {
    version: &'static str,
    commit: &'static str,
}

#[tauri::command]
fn app_info() -> AppInfo {
    AppInfo {
        version: env!("CARGO_PKG_VERSION"),
        commit: option_env!("GMESSAGES_DESKTOP_COMMIT").unwrap_or(""),
    }
}

// The OS keyring is preferred; a private file in the config directory covers
// sessions without a secret service. A preseeded token from the environment
// wins over both so managed hosts unlock without typing anything.
#[tauri::command]
fn get_token(paths: State<Paths>) -> Option<String> {
    select_token(preseeded_token(), || stored_token(&paths))
}

/// The managed token for this host: an explicit value, else a secret file.
fn preseeded_token() -> Option<String> {
    env_value(ENV_TOKEN).or_else(|| env_file_value(ENV_TOKEN_FILE))
}

fn stored_token(paths: &Paths) -> Option<String> {
    if let Ok(entry) = keyring_entry() {
        if let Ok(token) = entry.get_password() {
            return Some(token);
        }
    }
    let token = fs::read_to_string(paths.token_file()).ok()?;
    nonempty(token)
}

#[tauri::command]
fn save_token(paths: State<Paths>, token: String) -> Result<(), String> {
    // The page hands the preseed straight back after unlocking with it. Storing
    // it would copy a managed secret into the keyring, and on a session with no
    // unlocked secret service that write raises an unlock prompt for nothing.
    if preseeded_token().as_deref() == Some(token.as_str()) {
        return Ok(());
    }
    if let Ok(entry) = keyring_entry() {
        if entry.set_password(&token).is_ok() {
            let _ = fs::remove_file(paths.token_file());
            return Ok(());
        }
    }
    write_private(&paths.token_file(), &token)
}

#[tauri::command]
fn clear_token(paths: State<Paths>) {
    if let Ok(entry) = keyring_entry() {
        let _ = entry.delete_credential();
    }
    let _ = fs::remove_file(paths.token_file());
    // Locking forgets the preseed for this run too; it returns on next launch.
    std::env::remove_var(ENV_TOKEN);
    std::env::remove_var(ENV_TOKEN_FILE);
}

#[tauri::command]
fn quit(app: AppHandle) {
    app.exit(0);
}

#[tauri::command]
fn set_unread(app: AppHandle, unread: State<Unread>, count: u32) {
    *unread.0.lock().unwrap() = count;
    if let Some(window) = app.get_webview_window("main") {
        let title = if count > 0 {
            format!("Messages ({count})")
        } else {
            "Messages".to_string()
        };
        let _ = window.set_title(&title);
        let _ = window.set_badge_count(if count > 0 { Some(count as i64) } else { None });
    }
    if let Some(tray) = app.tray_by_id("main") {
        let _ = tray.set_tooltip(Some(if count > 0 {
            format!("Messages · {count} unread")
        } else {
            "Messages".to_string()
        }));
    }
}

// The notification plugin names Linux notifications and picks their icon after
// the executable, which Nix's wrapper renames to `.google-messages-desktop-wrapped`.
#[cfg(target_os = "linux")]
#[tauri::command]
fn notify(title: String, body: String) -> Result<(), String> {
    let mut notification = notify_rust::Notification::new();
    notification
        .appname("Messages")
        .icon(LINUX_APP_ID)
        .hint(notify_rust::Hint::DesktopEntry(LINUX_APP_ID.to_string()))
        .summary(&title)
        .body(&body);
    tauri::async_runtime::spawn(async move {
        let _ = notification.show();
    });
    Ok(())
}

#[cfg(not(target_os = "linux"))]
#[tauri::command]
fn notify(app: AppHandle, title: String, body: String) -> Result<(), String> {
    use tauri_plugin_notification::NotificationExt;
    app.notification()
        .builder()
        .title(title)
        .body(body)
        .show()
        .map_err(|e| e.to_string())
}

fn show_main(app: &AppHandle) {
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.show();
        let _ = window.unminimize();
        let _ = window.set_focus();
    }
}

// When WebKit's web process dies the window stays open but blank, and since
// closing only hides the window the app may sit like that for days.
#[cfg(target_os = "linux")]
fn reload_when_renderer_dies(window: &tauri::WebviewWindow) -> tauri::Result<()> {
    use webkit2gtk::{WebProcessTerminationReason, WebViewExt};
    window.with_webview(|webview| {
        webview
            .inner()
            .connect_web_process_terminated(|view, reason| {
                eprintln!("Messages: web process terminated ({reason:?}); reloading");
                if reason != WebProcessTerminationReason::TerminatedByApi {
                    view.reload();
                }
            });
    })
}

// WebKitGTK rebuilds the style and layout of the whole page every time the
// GTK style of its widget changes, and themes restyle every widget whenever
// the window gains or loses focus (:backdrop). Raising the window therefore
// stalled the page for as long as a full restyle of everything loaded takes.
// The page takes only the accent colour from that style, read once at
// startup, so the style is pinned.
#[cfg(target_os = "linux")]
fn pin_webview_gtk_style(window: &tauri::WebviewWindow) -> tauri::Result<()> {
    use gtk::prelude::{CssProviderExt, StyleContextExt, WidgetExt};
    window.with_webview(|webview| {
        let provider = gtk::CssProvider::new();
        if provider.load_from_data(b"* { all: initial; }").is_ok() {
            webview
                .inner()
                .style_context()
                .add_provider(&provider, gtk::STYLE_PROVIDER_PRIORITY_USER + 1);
        }
    })
}

/// Name for the save dialog. Images shown from blob URLs give WebKit no
/// filename, so the name falls back to one built from the MIME type.
fn download_name(suggested: &str, mime: Option<&str>) -> String {
    let suggested = suggested.trim();
    if !suggested.is_empty() {
        return suggested.to_string();
    }
    let (kind, subtype) = mime
        .and_then(|m| m.split(';').next())
        .and_then(|m| m.trim().split_once('/'))
        .unwrap_or(("", ""));
    let stem = match kind {
        "image" | "video" | "audio" => kind,
        _ => "download",
    };
    let ext = match subtype {
        "" | "octet-stream" => return stem.to_string(),
        "jpeg" => "jpg",
        "svg+xml" => "svg",
        "quicktime" => "mov",
        "mpeg" if kind == "audio" => "mp3",
        other => other,
    };
    format!("{stem}.{ext}")
}

#[cfg(target_os = "linux")]
fn customize_image_menu(window: &tauri::WebviewWindow) -> tauri::Result<()> {
    use webkit2gtk::{
        ContextMenuAction, ContextMenuExt, ContextMenuItem, ContextMenuItemExt, HitTestResultExt,
        WebViewExt,
    };

    let app = window.app_handle().clone();
    window.with_webview(|webview| {
        webview
            .inner()
            .connect_context_menu(move |view, menu, _, hit| {
                let Some(uri) = hit.image_uri() else {
                    return false;
                };
                for (position, item) in menu.items().iter().enumerate() {
                    let (action, label) = match item.stock_action() {
                        ContextMenuAction::DownloadImageToDisk => {
                            let action = webkit2gtk::gio::SimpleAction::new("save-image-as", None);
                            let (view, uri) = (view.clone(), uri.clone());
                            action.connect_activate(move |_, _| {
                                if let Some(download) = view.download_uri(&uri) {
                                    ask_for_destination(&download);
                                }
                            });
                            (action, "Save Image As")
                        }
                        ContextMenuAction::CopyImageToClipboard if uri.starts_with("blob:") => {
                            let action = webkit2gtk::gio::SimpleAction::new("copy-image", None);
                            let (app, uri) = (app.clone(), uri.clone());
                            action.connect_activate(move |_, _| {
                                let _ = app.emit_to("main", "copy-image", uri.as_str());
                            });
                            (action, "Copy Image")
                        }
                        _ => continue,
                    };
                    menu.remove(item);
                    menu.insert(
                        &ContextMenuItem::from_gaction(&action, label, None),
                        position as i32,
                    );
                }
                false
            });
    })
}

#[cfg(target_os = "linux")]
fn save_chooser(parent: Option<&gtk::Window>, name: &str) -> gtk::FileChooserNative {
    use gtk::prelude::*;

    let chooser = gtk::FileChooserNative::new(
        Some("Save As"),
        parent,
        gtk::FileChooserAction::Save,
        Some("_Save"),
        Some("_Cancel"),
    );
    chooser.set_do_overwrite_confirmation(true);
    chooser.set_current_name(name);
    if let Some(dir) = gtk::glib::user_special_dir(gtk::glib::UserDirectory::Downloads) {
        chooser.set_current_folder(dir);
    }
    chooser
}

#[cfg(target_os = "linux")]
fn ask_for_destination(download: &webkit2gtk::Download) {
    use std::cell::RefCell;
    use std::rc::Rc;

    use gtk::prelude::*;
    use webkit2gtk::{DownloadExt, URIResponseExt};

    download.connect_decide_destination(|download, suggested| {
        let mime = download.response().and_then(|r| r.mime_type());
        let parent = download
            .web_view()
            .and_then(|view| view.toplevel())
            .and_then(|top| top.downcast::<gtk::Window>().ok());
        let chooser = save_chooser(parent.as_ref(), &download_name(suggested, mime.as_deref()));
        // The dialog is owned by nothing, so it is kept alive until it answers.
        let keep = Rc::new(RefCell::new(None));
        let download = download.clone();
        chooser.connect_response({
            let keep = keep.clone();
            move |chooser, response| {
                match (response, chooser.uri()) {
                    (gtk::ResponseType::Accept, Some(uri)) => {
                        // The dialog already confirmed any overwrite.
                        download.set_allow_overwrite(true);
                        download.set_destination(&uri);
                    }
                    _ => download.cancel(),
                }
                keep.borrow_mut().take();
            }
        });
        chooser.show();
        *keep.borrow_mut() = Some(chooser);
        true
    });
}

/// Attachment names come from whoever sent the message, so only the final
/// path component is offered to the save dialog.
fn save_name(header: Option<&str>) -> String {
    let name = header
        .map(|value| percent_encoding::percent_decode_str(value).decode_utf8_lossy())
        .unwrap_or_default();
    std::path::Path::new(name.as_ref())
        .file_name()
        .map(|name| name.to_string_lossy().into_owned())
        .unwrap_or_else(|| "download".to_string())
}

/// WebKitGTK writes a download the page starts straight into the downloads
/// directory, with no dialog and no sign that it did, and decides that before
/// download-started is emitted. The page hands the bytes here instead. Returns
/// false where the page should fall back to its own download.
#[tauri::command]
async fn save_file(
    window: tauri::WebviewWindow,
    request: tauri::ipc::Request<'_>,
) -> Result<bool, String> {
    #[cfg(target_os = "linux")]
    {
        use std::cell::RefCell;
        use std::rc::Rc;

        use gtk::prelude::*;

        let tauri::ipc::InvokeBody::Raw(bytes) = request.body() else {
            return Err("Expected file bytes.".into());
        };
        let name = save_name(
            request
                .headers()
                .get("file-name")
                .and_then(|value| value.to_str().ok()),
        );
        let (sender, mut receiver) = tauri::async_runtime::channel(1);
        let parent = window.clone();
        window
            .run_on_main_thread(move || {
                let parent = parent.gtk_window().ok().map(|w| w.upcast::<gtk::Window>());
                let chooser = save_chooser(parent.as_ref(), &name);
                // The dialog is owned by nothing, so it is kept alive until it answers.
                let keep = Rc::new(RefCell::new(None));
                chooser.connect_response({
                    let keep = keep.clone();
                    move |chooser, response| {
                        let path = match response {
                            gtk::ResponseType::Accept => chooser.filename(),
                            _ => None,
                        };
                        let _ = sender.try_send(path);
                        keep.borrow_mut().take();
                    }
                });
                chooser.show();
                *keep.borrow_mut() = Some(chooser);
            })
            .map_err(|error| error.to_string())?;
        if let Some(path) = receiver.recv().await.ok_or("Save dialog interrupted.")? {
            fs::write(&path, bytes)
                .map_err(|error| format!("Could not save {}: {error}", path.display()))?;
        }
        Ok(true)
    }
    #[cfg(not(target_os = "linux"))]
    {
        let _ = (window, request);
        Ok(false)
    }
}

fn main() {
    // GTK derives the Wayland app_id / X11 WM_CLASS from argv[0], which Nix
    // wrappers rename (".google-messages-desktop-wrapped"), so docks could not
    // match the window to google-messages-desktop.desktop and its icon.
    #[cfg(target_os = "linux")]
    webkit2gtk::glib::set_prgname(Some("google-messages-desktop"));

    tauri::Builder::default()
        // Closing the window only hides it, so an instance outlives its window.
        // Without this the launcher starts a second process that the first
        // one's tray icon cannot reach, and the copies pile up invisibly.
        .plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| {
            show_main(app);
        }))
        .plugin(tauri_plugin_notification::init())
        .manage(Unread(Mutex::new(0)))
        .manage(dropped_files::DroppedFiles::default())
        .setup(|app| {
            let config_dir = app.path().app_config_dir()?;
            let paths = Paths { config_dir };
            app.manage(paths);

            let open = MenuItem::with_id(app, "open", "Open Messages", true, None::<&str>)?;
            let setup = MenuItem::with_id(app, "setup", "Change bridge URL…", true, None::<&str>)?;
            let quit = MenuItem::with_id(app, "quit", "Quit", true, None::<&str>)?;
            let menu = Menu::with_items(app, &[&open, &setup, &quit])?;
            TrayIconBuilder::with_id("main")
                .icon(tauri::image::Image::from_bytes(include_bytes!(
                    "../icons/tray.png"
                ))?)
                .tooltip("Messages")
                .menu(&menu)
                .show_menu_on_left_click(false)
                .on_menu_event(|app, event| match event.id.as_ref() {
                    "open" => show_main(app),
                    "setup" => {
                        show_main(app);
                        open_setup(app);
                    }
                    "quit" => app.exit(0),
                    _ => {}
                })
                .on_tray_icon_event(|tray, event| {
                    if let TrayIconEvent::Click { .. } = event {
                        show_main(tray.app_handle());
                    }
                })
                .build(app)?;

            #[cfg(target_os = "linux")]
            if let Some(window) = app.get_webview_window("main") {
                reload_when_renderer_dies(&window)?;
                pin_webview_gtk_style(&window)?;
                customize_image_menu(&window)?;
            }

            Ok(())
        })
        .on_window_event(|window, event| match event {
            WindowEvent::CloseRequested { api, .. } => {
                let _ = window.hide();
                api.prevent_close();
            }
            WindowEvent::DragDrop(tauri::DragDropEvent::Drop { paths, .. }) => {
                window
                    .state::<dropped_files::DroppedFiles>()
                    .remember(paths);
            }
            _ => {}
        })
        .invoke_handler(tauri::generate_handler![
            app_info,
            get_bridge_url,
            save_bridge_url,
            open_external,
            get_token,
            save_token,
            clear_token,
            quit,
            set_unread,
            notify,
            save_file,
            dropped_files::read_dropped_files,
            clipboard::read_clipboard_image,
            #[cfg(target_os = "linux")]
            clipboard::write_clipboard_image
        ])
        .run(tauri::generate_context!())
        .expect("error while running Messages");
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn nonempty_trims_and_rejects_blank() {
        assert_eq!(nonempty("  abc\n".to_string()), Some("abc".to_string()));
        assert_eq!(nonempty("   ".to_string()), None);
        assert_eq!(nonempty(String::new()), None);
    }

    // The client appends API paths to whatever this returns, so a port must
    // survive and the value must stay a bare origin.
    #[test]
    fn validate_bridge_url_keeps_the_port() {
        let url = validate_bridge_url("https://bridge.example.ts.net:8443").unwrap();
        assert_eq!(url, "https://bridge.example.ts.net:8443/");
    }

    #[test]
    fn validate_bridge_url_accepts_http_and_https() {
        let https = validate_bridge_url("https://bridge.example.ts.net:8443").unwrap();
        assert!(https.starts_with("https://bridge.example.ts.net:8443"));
        assert!(validate_bridge_url("http://127.0.0.1:8787").is_some());
    }

    #[test]
    fn validate_bridge_url_rejects_other_schemes_and_garbage() {
        assert!(validate_bridge_url("ftp://example.com").is_none());
        assert!(validate_bridge_url("not a url").is_none());
        assert!(validate_bridge_url("").is_none());
        assert!(validate_bridge_url("   ").is_none());
    }

    #[test]
    fn select_token_prefers_the_preseed_over_stored() {
        let stored = || Some("stored".to_string());
        assert_eq!(
            select_token(Some("preseed".into()), stored),
            Some("preseed".to_string())
        );
        assert_eq!(select_token(None, stored), Some("stored".to_string()));
        let none = || None;
        assert_eq!(select_token(None, none), None);
    }

    #[test]
    fn save_name_keeps_only_the_final_path_component() {
        assert_eq!(
            save_name(Some("Plano%20Media%20(1).pdf")),
            "Plano Media (1).pdf"
        );
        assert_eq!(save_name(Some("..%2F..%2F.bashrc")), ".bashrc");
        assert_eq!(save_name(Some("%2Fetc%2F")), "etc");
        assert_eq!(save_name(Some("..")), "download");
        assert_eq!(save_name(None), "download");
    }

    #[test]
    fn download_name_keeps_webkits_suggestion() {
        assert_eq!(
            download_name("IMG_1234.jpg", Some("image/jpeg")),
            "IMG_1234.jpg"
        );
    }

    #[test]
    fn download_name_falls_back_to_the_mime_type_for_blob_urls() {
        assert_eq!(download_name("", Some("image/jpeg")), "image.jpg");
        assert_eq!(
            download_name(" ", Some("image/png; charset=binary")),
            "image.png"
        );
        assert_eq!(
            download_name("", Some("application/octet-stream")),
            "download"
        );
        assert_eq!(download_name("", None), "download");
    }

    #[test]
    fn select_token_leaves_stored_lookup_lazy() {
        let stored = || panic!("stored lookup must not run when a preseed is present");
        assert_eq!(
            select_token(Some("preseed".into()), stored),
            Some("preseed".to_string())
        );
    }
}
