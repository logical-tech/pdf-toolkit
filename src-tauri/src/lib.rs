use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::sync::atomic::{AtomicU64, Ordering};

use tauri::ipc::{InvokeBody, Request, Response};
use tauri::{AppHandle, Emitter, Manager};
use tauri_plugin_fs::FsExt;

mod ghostscript;
mod mcp;
mod save;

/// Paths opened via Finder / argv that the frontend has not drained yet.
#[derive(Default)]
struct OpenedFiles(Mutex<Vec<String>>);

fn has_pdf_ext(path: &Path) -> bool {
    path.extension()
        .and_then(|e| e.to_str())
        .is_some_and(|e| ["pdf", "p7m", "lptk", "xml"].iter().any(|x| e.eq_ignore_ascii_case(x)))
}

fn check_allowed(path: &Path) -> Result<(), String> {
    if !has_pdf_ext(path) {
        return Err(format!("Tipo di file non supportato: {}", path.display()));
    }
    if !path.is_file() {
        return Err(format!("File non trovato: {}", path.display()));
    }
    Ok(())
}

fn open_paths(app: &AppHandle, paths: impl IntoIterator<Item = PathBuf>) {
    let scope = app.fs_scope();
    let opened: Vec<String> = paths
        .into_iter()
        .filter(|p| check_allowed(p).is_ok() && scope.allow_file(p).is_ok())
        .map(|p| p.to_string_lossy().into_owned())
        .collect();
    if opened.is_empty() {
        return;
    }
    app.state::<OpenedFiles>()
        .0
        .lock()
        .unwrap()
        .extend(opened.iter().cloned());
    let _ = app.emit("open-files", opened);
}

#[tauri::command]
fn take_opened_files(state: tauri::State<OpenedFiles>) -> Vec<String> {
    std::mem::take(&mut *state.0.lock().unwrap())
}

#[tauri::command]
fn allow_file(app: AppHandle, path: String) -> Result<(), String> {
    let path = PathBuf::from(path);
    check_allowed(&path)?;
    app.fs_scope()
        .allow_file(&path)
        .map_err(|e| format!("Impossibile autorizzare il file: {e}"))
}

/// sRGB profile shipped with Ghostscript: `<prefix>/iccprofiles` (Windows) or
/// `<prefix>/share/ghostscript[/<ver>]/iccprofiles` (Unix, Homebrew via the Cellar symlink target).
fn find_srgb_icc(gs: &Path) -> Option<PathBuf> {
    let real = std::fs::canonicalize(gs).unwrap_or_else(|_| gs.to_path_buf());
    let mut prefixes = vec![];
    for bin in [gs, real.as_path()] {
        if let Some(prefix) = bin.parent().and_then(Path::parent) {
            prefixes.push(prefix.to_path_buf());
        }
    }
    prefixes.into_iter().find_map(|prefix| {
        let share = prefix.join("share").join("ghostscript");
        if let Some(direct) = [&prefix, &share].map(|d| d.join("iccprofiles").join("srgb.icc")).into_iter().find(|p| p.is_file()) {
            return Some(direct);
        }
        let mut versions: Vec<PathBuf> = std::fs::read_dir(share)
            .ok()?
            .flatten()
            .map(|e| e.path().join("iccprofiles").join("srgb.icc"))
            .filter(|p| p.is_file())
            .collect();
        versions.sort();
        versions.pop()
    })
}

fn ps_string(s: &str) -> String {
    let mut out = String::with_capacity(s.len() + 2);
    out.push('(');
    for c in s.chars() {
        if matches!(c, '\\' | '(' | ')') {
            out.push('\\');
        }
        out.push(c);
    }
    out.push(')');
    out
}

/// The sRGB profile as Ghostscript should open it: a file when one ships beside the binary, otherwise the copy
/// compiled into the self-contained build's ROM file system.
fn icc_location(gs: &Path) -> (String, bool) {
    match find_srgb_icc(gs) {
        Some(p) => (p.to_string_lossy().into_owned(), true),
        None => ("%rom%iccprofiles/srgb.icc".into(), false),
    }
}

fn pdfa_def_ps(icc: &str) -> String {
    format!(
        "%!\n\
/ICCProfile {} def\n\
[/_objdef {{icc_PDFA}} /type /stream /OBJ pdfmark\n\
[{{icc_PDFA}} << /N 3 >> /PUT pdfmark\n\
[{{icc_PDFA}} ICCProfile (r) file /PUT pdfmark\n\
[/_objdef {{OutputIntent_PDFA}} /type /dict /OBJ pdfmark\n\
[{{OutputIntent_PDFA}} << /Type /OutputIntent /S /GTS_PDFA1 /DestOutputProfile {{icc_PDFA}} /OutputConditionIdentifier (sRGB) >> /PUT pdfmark\n\
[{{Catalog}} << /OutputIntents [ {{OutputIntent_PDFA}} ] >> /PUT pdfmark\n",
        ps_string(icc)
    )
}

fn pdfa_args(icc: &str, icc_is_file: bool, def_ps: &Path, input: &Path, output: &Path) -> Vec<String> {
    let mut args: Vec<String> = vec![
        "-dPDFA=2".into(),
        "-dBATCH".into(),
        "-dNOPAUSE".into(),
        "-dSAFER".into(),
        "-sDEVICE=pdfwrite".into(),
        "-dPDFACompatibilityPolicy=1".into(),
        "-sColorConversionStrategy=RGB".into(),
    ];
    if icc_is_file {
        args.push(format!("--permit-file-read={icc}"));
    }
    args.extend([format!("-sOutputFile={}", output.display()), def_ps.display().to_string(), input.display().to_string()]);
    args
}

/// Runs Ghostscript on `bytes` in a scratch folder; `args` gets the folder, the input and the output path.
fn run_gs(gs: &Path, bytes: &[u8], what: &str, args: impl FnOnce(&Path, &Path, &Path) -> Result<Vec<String>, String>) -> Result<Vec<u8>, String> {
    static COUNTER: AtomicU64 = AtomicU64::new(0);
    let dir = std::env::temp_dir().join(format!(
        "pdf-toolkit-gs-{}-{}",
        std::process::id(),
        COUNTER.fetch_add(1, Ordering::Relaxed)
    ));
    std::fs::create_dir_all(&dir).map_err(|e| format!("Impossibile creare la cartella temporanea: {e}"))?;

    let result = (|| {
        let (input, output) = (dir.join("input.pdf"), dir.join("output.pdf"));
        std::fs::write(&input, bytes).map_err(|e| format!("Impossibile scrivere il file temporaneo: {e}"))?;
        let out = ghostscript::command(gs)
            .args(args(&dir, &input, &output)?)
            .output()
            .map_err(|e| format!("Impossibile avviare Ghostscript: {e}"))?;
        if !out.status.success() {
            let detail = String::from_utf8_lossy(&out.stderr);
            return Err(format!("{what} non riuscita: {}", detail.trim()));
        }
        std::fs::read(&output).map_err(|e| format!("Impossibile leggere il PDF generato: {e}"))
    })();

    let _ = std::fs::remove_dir_all(&dir);
    result
}

fn ghostscript() -> Result<PathBuf, String> {
    ghostscript::find().ok_or_else(|| "Ghostscript non è installato.".into())
}

fn run_pdfa(bytes: Vec<u8>) -> Result<Vec<u8>, String> {
    let gs = ghostscript()?;
    let (icc, icc_is_file) = icc_location(&gs);
    run_gs(&gs, &bytes, "Conversione PDF/A", |dir, input, output| {
        let def_ps = dir.join("PDFA_def.ps");
        std::fs::write(&def_ps, pdfa_def_ps(&icc)).map_err(|e| format!("Impossibile scrivere il file temporaneo: {e}"))?;
        Ok(pdfa_args(&icc, icc_is_file, &def_ps, input, output))
    })
}

/// Ghostscript's own presets: /ebook keeps images at 150 dpi, /screen at 72 dpi.
fn compress_args(strong: bool, input: &Path, output: &Path) -> Vec<String> {
    vec![
        "-dBATCH".into(),
        "-dNOPAUSE".into(),
        "-dSAFER".into(),
        "-dQUIET".into(),
        "-sDEVICE=pdfwrite".into(),
        "-dCompatibilityLevel=1.6".into(),
        format!("-dPDFSETTINGS={}", if strong { "/screen" } else { "/ebook" }),
        "-dDetectDuplicateImages=true".into(),
        "-dCompressFonts=true".into(),
        format!("-sOutputFile={}", output.display()),
        input.display().to_string(),
    ]
}

/// The PDF travels as the raw body of the call: written out as JSON numbers it would take almost four times the space.
/// JSON is what arrives where the webview cannot send raw bytes.
fn pdf_bytes(body: &InvokeBody) -> Result<Vec<u8>, String> {
    match body {
        InvokeBody::Raw(bytes) => Ok(bytes.clone()),
        InvokeBody::Json(json) => serde_json::from_value(json.clone()).map_err(|e| format!("PDF non valido: {e}")),
    }
}

#[tauri::command]
async fn compress_pdf(request: Request<'_>) -> Result<Response, String> {
    let (bytes, strong) = (pdf_bytes(request.body())?, request.headers().contains_key("strong"));
    tauri::async_runtime::spawn_blocking(move || run_gs(&ghostscript()?, &bytes, "Compressione", |_, input, output| Ok(compress_args(strong, input, output))))
        .await
        .map_err(|e| format!("Compressione interrotta: {e}"))?
        .map(Response::new)
}

#[tauri::command]
async fn convert_pdfa(request: Request<'_>) -> Result<Response, String> {
    let bytes = pdf_bytes(request.body())?;
    tauri::async_runtime::spawn_blocking(move || run_pdfa(bytes))
        .await
        .map_err(|e| format!("Conversione PDF/A interrotta: {e}"))?
        .map(Response::new)
}

/// The real path of a file the page may write. The scope knows that one, and does not follow a relative link itself.
fn authorised(path: PathBuf, is_allowed: impl Fn(&Path) -> bool) -> Result<PathBuf, String> {
    let path = std::fs::canonicalize(&path).unwrap_or(path);
    if is_allowed(&path) { Ok(path) } else { Err(format!("File non autorizzato: {}", path.display())) }
}

/// Writes a file the user opened or chose in a save dialog. The path is URI encoded because headers are ASCII.
#[tauri::command]
async fn save_file(app: AppHandle, request: Request<'_>) -> Result<(), String> {
    let header = request.headers().get("path").ok_or("Percorso mancante")?;
    let path = PathBuf::from(&*percent_encoding::percent_decode(header.as_bytes()).decode_utf8().map_err(|e| e.to_string())?);
    let path = authorised(path, |p| app.fs_scope().is_allowed(p))?;
    let bytes = pdf_bytes(request.body())?;
    tauri::async_runtime::spawn_blocking(move || save::save(&path, &bytes))
        .await
        .map_err(|e| format!("Salvataggio interrotto: {e}"))?
        .map_err(|e| format!("Impossibile scrivere il file: {e}"))
}

/// Tells macOS the language chosen in the app: from the next launch its dialogs use it, and Esc closes them.
#[tauri::command]
fn set_language(app: AppHandle, lang: String) -> Result<(), String> {
    #[cfg(target_os = "macos")]
    std::process::Command::new("/usr/bin/defaults")
        .args(["write", &app.config().identifier, "AppleLanguages", "-array", &lang])
        .status()
        .map_err(|e| e.to_string())?;
    #[cfg(not(target_os = "macos"))]
    let _ = (app, lang);
    Ok(())
}

/// True in the Microsoft Store package. The Store updates it and its rules decide what it may install.
pub(crate) fn packaged() -> bool {
    #[cfg(windows)]
    {
        use windows_sys::Win32::{Foundation::APPMODEL_ERROR_NO_PACKAGE, Storage::Packaging::Appx::GetCurrentPackageFullName};
        let mut length = 0;
        // SAFETY: no buffer and length 0 is the documented way to only ask whether there is a package.
        unsafe { GetCurrentPackageFullName(&mut length, std::ptr::null_mut()) != APPMODEL_ERROR_NO_PACKAGE }
    }
    #[cfg(not(windows))]
    false
}

#[tauri::command]
fn is_packaged() -> bool {
    packaged()
}

// Prints the webview through the native print panel; the page shows only the print sheet while printing.
#[tauri::command]
fn print_page(webview: tauri::Webview) -> Result<(), String> {
    webview.print().map_err(|e| format!("Stampa non riuscita: {e}"))
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let app = tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_fs::init())
        .plugin(tauri_plugin_process::init())
        .plugin(tauri_plugin_opener::init())
        .manage(OpenedFiles::default())
        .manage(mcp::Mcp::default())
        .invoke_handler(tauri::generate_handler![
            take_opened_files,
            allow_file,
            ghostscript::ghostscript_ready,
            ghostscript::ghostscript_status,
            ghostscript::ghostscript_install,
            ghostscript::ghostscript_cancel,
            ghostscript::ghostscript_remove,
            convert_pdfa,
            compress_pdf,
            print_page,
            is_packaged,
            set_language,
            save_file,
            mcp::mcp_set_tools,
            mcp::mcp_respond,
            mcp::mcp_status,
            mcp::mcp_configure
        ])
        .setup(|app| {
            ghostscript::init(app.path().app_local_data_dir()?);
            #[cfg(desktop)]
            if !packaged() {
                app.handle().plugin(tauri_plugin_updater::Builder::new().build())?;
            }
            // macOS delivers files through RunEvent::Opened instead of argv.
            #[cfg(not(target_os = "macos"))]
            open_paths(app.handle(), std::env::args_os().skip(1).map(PathBuf::from));
            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("error while building tauri application");

    app.run(|_handle, _event| {
        #[cfg(target_os = "macos")]
        if let tauri::RunEvent::Opened { urls } = _event {
            open_paths(_handle, urls.into_iter().filter_map(|u| u.to_file_path().ok()));
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn pdf_extension_check() {
        assert!(has_pdf_ext(Path::new("/a/b.pdf")));
        assert!(has_pdf_ext(Path::new("/a/B.PDF")));
        assert!(has_pdf_ext(Path::new("firmato.pdf.P7M")));
        assert!(has_pdf_ext(Path::new("/a/progetto.lptk")));
        assert!(has_pdf_ext(Path::new("/a/progetto.LPTK")));
        assert!(has_pdf_ext(Path::new("/a/IT01234567890_00001.xml")));
        assert!(!has_pdf_ext(Path::new("/a/progetto.lptk.zip")));
        assert!(!has_pdf_ext(Path::new("/a/b.txt")));
        assert!(!has_pdf_ext(Path::new("/a/pdf")));
        assert!(!has_pdf_ext(Path::new("/a/b.pdf.exe")));
    }

    #[test]
    fn check_allowed_rejects_missing_and_wrong_type() {
        assert!(check_allowed(Path::new("/definitely/missing.pdf")).unwrap_err().starts_with("File non trovato"));
        let txt = std::env::temp_dir().join("pdf-toolkit-test.txt");
        std::fs::write(&txt, b"x").unwrap();
        assert!(check_allowed(&txt).unwrap_err().starts_with("Tipo di file non supportato"));
        let pdf = std::env::temp_dir().join("pdf-toolkit-test.pdf");
        std::fs::write(&pdf, b"x").unwrap();
        assert_eq!(check_allowed(&pdf), Ok(()));
        let _ = (std::fs::remove_file(txt), std::fs::remove_file(pdf));
    }

    #[test]
    fn writes_only_where_the_user_allowed() {
        let path = std::env::temp_dir().join(format!("pdf-toolkit-{}.pdf", uuid::Uuid::new_v4()));
        assert_eq!(authorised(path.clone(), |p| p == path), Ok(path.clone()));
        assert!(authorised(path.with_extension("txt"), |p| p == path).unwrap_err().starts_with("File non autorizzato"));
    }

    #[test]
    fn builds_ghostscript_command_line() {
        let dir = Path::new("/tmp/job");
        let [def, input, output] = ["PDFA_def.ps", "input.pdf", "output.pdf"].map(|f| dir.join(f));
        let args = pdfa_args(
            "/opt/homebrew/share/ghostscript/10.04.0/iccprofiles/srgb.icc",
            true,
            &def,
            &input,
            &output,
        );
        assert_eq!(
            args,
            [
                "-dPDFA=2",
                "-dBATCH",
                "-dNOPAUSE",
                "-dSAFER",
                "-sDEVICE=pdfwrite",
                "-dPDFACompatibilityPolicy=1",
                "-sColorConversionStrategy=RGB",
                "--permit-file-read=/opt/homebrew/share/ghostscript/10.04.0/iccprofiles/srgb.icc",
                &format!("-sOutputFile={}", output.display()),
                &def.display().to_string(),
                &input.display().to_string(),
            ]
        );
    }

    #[test]
    fn compress_uses_ghostscript_presets() {
        let (i, o) = (Path::new("/t/i.pdf"), Path::new("/t/o.pdf"));
        assert!(compress_args(false, i, o).contains(&"-dPDFSETTINGS=/ebook".to_string()));
        let strong = compress_args(true, i, o);
        assert!(strong.contains(&"-dPDFSETTINGS=/screen".to_string()));
        assert_eq!(strong.last().unwrap(), "/t/i.pdf");
    }

    #[test]
    fn pdfa_def_escapes_icc_path() {
        let ps = pdfa_def_ps(r"C:\Program Files\gs\gs10.04.0\iccprofiles\srgb (1).icc");
        assert!(ps.contains(r"/ICCProfile (C:\\Program Files\\gs\\gs10.04.0\\iccprofiles\\srgb \(1\).icc) def"));
        assert!(ps.contains("/OutputIntents [ {OutputIntent_PDFA} ]"));
    }

    #[test]
    fn rom_profile_needs_no_file_permission() {
        let dir = Path::new("/tmp/job");
        let args = pdfa_args("%rom%iccprofiles/srgb.icc", false, &dir.join("d.ps"), &dir.join("i.pdf"), &dir.join("o.pdf"));
        assert!(!args.iter().any(|a| a.starts_with("--permit-file-read")));
    }
}
