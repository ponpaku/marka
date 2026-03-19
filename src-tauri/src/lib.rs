use std::{collections::VecDeque, process::Command, sync::Mutex};

#[cfg(target_os = "windows")]
use std::os::windows::process::CommandExt;

use pulldown_cmark::{html, Options, Parser};
use tauri::{Emitter, Manager};

#[cfg(target_os = "windows")]
const CREATE_NO_WINDOW: u32 = 0x08000000;

struct PendingFiles(Mutex<VecDeque<String>>);
struct AppReady(std::sync::atomic::AtomicBool);

fn is_markdown_file(path: &str) -> bool {
    let lower = path.to_lowercase();
    lower.ends_with(".md") || lower.ends_with(".markdown")
}

fn find_md_arg(args: &[String]) -> Option<String> {
    args.iter()
        .skip(1)
        .find(|arg| is_markdown_file(arg))
        .cloned()
}

#[tauri::command]
fn take_pending_file(state: tauri::State<'_, PendingFiles>) -> Option<String> {
    state.0.lock().unwrap().pop_front()
}

#[tauri::command]
fn mark_ready(state: tauri::State<'_, AppReady>) {
    state.0.store(true, std::sync::atomic::Ordering::Release);
}

#[tauri::command]
fn render_markdown(markdown: String) -> String {
    let mut options = Options::empty();
    options.insert(Options::ENABLE_TABLES);
    options.insert(Options::ENABLE_STRIKETHROUGH);
    options.insert(Options::ENABLE_TASKLISTS);
    options.insert(Options::ENABLE_GFM);

    let parser = Parser::new_ext(&markdown, options);
    let mut html_output = String::with_capacity(markdown.len() * 2);
    html::push_html(&mut html_output, parser);
    html_output
}

#[tauri::command]
fn get_installed_fonts() -> Result<Vec<String>, String> {
    #[cfg(target_os = "windows")]
    {
        let mut command = Command::new("powershell.exe");
        command
            .args([
                "-NoProfile",
                "-NonInteractive",
                "-Command",
                "[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false); Add-Type -AssemblyName System.Drawing; [System.Drawing.Text.InstalledFontCollection]::new().Families | ForEach-Object { $_.Name } | Sort-Object -Unique",
            ])
            .creation_flags(CREATE_NO_WINDOW);

        let output = command
            .output()
            .map_err(|err| format!("failed to enumerate fonts: {err}"))?;

        if !output.status.success() {
            let stderr = String::from_utf8_lossy(&output.stderr);
            return Err(format!("font enumeration failed: {}", stderr.trim()));
        }

        let mut fonts: Vec<String> = String::from_utf8_lossy(&output.stdout)
            .lines()
            .map(str::trim)
            .filter(|line| !line.is_empty())
            .map(ToOwned::to_owned)
            .collect();
        fonts.sort_unstable();
        fonts.dedup();
        return Ok(fonts);
    }

    #[cfg(target_os = "macos")]
    {
        use core_text::font_collection;

        let collection = font_collection::create_for_all_families();
        if let Some(descriptors) = collection.get_descriptors() {
            let mut seen = std::collections::HashSet::new();
            for descriptor in descriptors.iter() {
                let family = descriptor.family_name();
                if !family.is_empty() {
                    seen.insert(family);
                }
            }
            let mut fonts: Vec<String> = seen.into_iter().collect();
            fonts.sort_unstable();
            return Ok(fonts);
        }
        return Ok(Vec::new());
    }

    #[cfg(not(any(target_os = "windows", target_os = "macos")))]
    {
        Ok(Vec::new())
    }
}

fn push_pending_file(app: &tauri::AppHandle, path: String) {
    let state = app.state::<PendingFiles>();
    state.0.lock().unwrap().push_back(path);
}

fn is_app_ready(app: &tauri::AppHandle) -> bool {
    app.state::<AppReady>()
        .0
        .load(std::sync::atomic::Ordering::Acquire)
}

fn focus_main_window(app: &tauri::AppHandle) {
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.unminimize();
        let _ = window.set_focus();
    }
}

fn queue_or_emit_file_open(app: &tauri::AppHandle, path: String) {
    if is_app_ready(app) {
        let _ = app.emit("file-open", path);
    } else {
        push_pending_file(app, path);
    }
    focus_main_window(app);
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let builder = tauri::Builder::default()
        .plugin(tauri_plugin_single_instance::init(|app, argv, _cwd| {
            if let Some(path) = find_md_arg(&argv) {
                queue_or_emit_file_open(app, path);
            } else {
                focus_main_window(app);
            }
        }))
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_fs::init())
        .plugin(tauri_plugin_store::Builder::default().build())
        .plugin(tauri_plugin_opener::init())
        .manage(PendingFiles(Mutex::new(VecDeque::new())))
        .manage(AppReady(std::sync::atomic::AtomicBool::new(false)))
        .invoke_handler(tauri::generate_handler![
            take_pending_file,
            mark_ready,
            render_markdown,
            get_installed_fonts
        ])
        .setup(|app| {
            let args: Vec<String> = std::env::args().collect();
            if let Some(path) = find_md_arg(&args) {
                push_pending_file(app.handle(), path);
            }
            Ok(())
        });

    #[cfg(target_os = "macos")]
    {
        builder
            .build(tauri::generate_context!())
            .expect("error while running tauri application")
            .run(|app, event| {
                if let tauri::RunEvent::Opened { urls } = event {
                    for url in urls {
                        if let Ok(path) = url.to_file_path() {
                            let path_str = path.to_string_lossy().to_string();
                            if is_markdown_file(&path_str) {
                                queue_or_emit_file_open(app, path_str);
                            }
                        }
                    }
                }
            });
    }

    #[cfg(not(target_os = "macos"))]
    {
        builder
            .run(tauri::generate_context!())
            .expect("error while running tauri application");
    }
}
