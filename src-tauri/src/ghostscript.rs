//! Finds the Ghostscript installed on this computer and, when the user asks, installs or removes it.
//! It is Artifex's program, under the AGPL: PDF Toolkit never ships it and only fetches it from the sources below.

use std::io::{BufRead, BufReader, Read, Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::OnceLock;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::{RecvTimeoutError, channel};
use std::time::Duration;

use serde::Serialize;
use sha2::{Digest, Sha512};

/// Artifex's official Windows build. On a version bump copy the hash from the release's SHA512SUMS and update the
/// positions below: the hash makes them exact, and CI installs for real.
struct Installer {
    version: &'static str,
    url: &'static str,
    size: u64,
    sha512: &'static str,
}
const INSTALLER: Installer = Installer {
    version: "10.08.1",
    url: "https://github.com/ArtifexSoftware/ghostpdl-downloads/releases/download/gs10081/gs10081w64.exe",
    size: 65_097_816,
    sha512: "495f06bd98760fc35eb37fc95c1e5934780bed8934cc0180cac58e66464aa09c92b020ff3d3e622a3ac5db792284444967a59b263c54d5fd364f221295e8852f",
};

/// The setup program cannot run silently (its `.onInit` cancels `/S`), so the app takes the files out of it.
/// They sit in one LZMA stream: two header fields, then the data.
const STREAM_START: u64 = 63_516;
const STREAM_SIZE: u64 = 91_800_247;
/// Name, position and size of each file in the unpacked stream. The DLL holds fonts, profiles and resources.
const PROGRAM: [(&str, u64, u64); 3] = [("COPYING", 131_116, 34_520), ("gsdll64.dll", 41_240_812, 25_067_520), ("gswin64c.exe", 66_424_072, 93_696)];
/// Microsoft's own setup for the libraries that Ghostscript needs.
const RUNTIME: (&str, u64, u64) = ("vcredist_x64.exe", 66_517_772, 25_245_176);
const RUNTIME_SHA512: &str = "fa8627055bbeb641f634b56059e7b5173e7c64faaa663e050c20d01d708a64877e71cd0b974282c70cb448e877313b1cf0519cf6128c733129b045f2b961a09b";

/// A Linux package manager. `repair` replaces a copy that is there but does not start. The removal commands refuse when another package needs Ghostscript (cups often does).
#[derive(Debug, PartialEq)]
struct Manager {
    install: &'static [&'static str],
    repair: &'static [&'static str],
    remove: &'static [&'static str],
}
const MANAGERS: [Manager; 4] = [
    Manager { install: &["/usr/bin/apt-get", "install", "-y", "ghostscript"], repair: &["/usr/bin/apt-get", "install", "--reinstall", "-y", "ghostscript"], remove: &["/usr/bin/dpkg", "-r", "ghostscript"] },
    Manager { install: &["/usr/bin/dnf", "install", "-y", "ghostscript"], repair: &["/usr/bin/dnf", "reinstall", "-y", "ghostscript"], remove: &["/usr/bin/rpm", "-e", "ghostscript"] },
    Manager { install: &["/usr/bin/zypper", "--non-interactive", "install", "ghostscript"], repair: &["/usr/bin/zypper", "--non-interactive", "install", "--force", "ghostscript"], remove: &["/usr/bin/rpm", "-e", "ghostscript"] },
    Manager { install: &["/usr/bin/pacman", "-S", "--noconfirm", "ghostscript"], repair: &["/usr/bin/pacman", "-S", "--noconfirm", "ghostscript"], remove: &["/usr/bin/pacman", "-R", "--noconfirm", "ghostscript"] },
];
const PKEXEC: &str = "/usr/bin/pkexec";

/// Where this computer gets Ghostscript from.
#[derive(Debug, PartialEq)]
enum Source {
    Artifex,
    Homebrew(PathBuf),
    Packages(&'static Manager),
    /// Nothing the app can run: the user follows the instructions.
    Manual,
}

/// Artifex publishes no macOS build; its install guide points to Homebrew and MacPorts.
fn source_for(os: &str, path: &[PathBuf], exists: impl Fn(&Path) -> bool) -> Source {
    match os {
        "windows" => Source::Artifex,
        "macos" => {
            let usual = ["/opt/homebrew/bin", "/usr/local/bin"].map(PathBuf::from);
            path.iter().chain(&usual).map(|d| d.join("brew")).find(|p| exists(p)).map_or(Source::Manual, Source::Homebrew)
        }
        _ if exists(Path::new(PKEXEC)) => MANAGERS.iter().find(|m| exists(Path::new(m.install[0]))).map_or(Source::Manual, Source::Packages),
        _ => Source::Manual,
    }
}

/// An empty or relative entry would run a program from whatever folder is current.
fn absolute_dirs(path: &std::ffi::OsStr) -> Vec<PathBuf> {
    std::env::split_paths(path).filter(|d| d.is_absolute()).collect()
}

fn path_dirs() -> Vec<PathBuf> {
    std::env::var_os("PATH").map(|p| absolute_dirs(&p)).unwrap_or_default()
}

fn source() -> Source {
    // The Store package only points to Artifex's page: Store policy 10.2.3 limits installing other makers' software.
    if crate::packaged() {
        return Source::Manual;
    }
    source_for(std::env::consts::OS, &path_dirs(), Path::is_file)
}

/// `gs10.08.1` sorts after `gs9.56.1`.
fn version_key(dir: &Path) -> Vec<u32> {
    let name = dir.file_name().unwrap_or_default().to_string_lossy().into_owned();
    name.split(|c: char| !c.is_ascii_digit()).filter_map(|n| n.parse().ok()).collect()
}

static DATA: OnceLock<PathBuf> = OnceLock::new();

/// Called once at startup with the app's folder in the user's profile.
pub fn init(data: PathBuf) {
    // A program that misses a DLL must fail quietly instead of opening a system window that blocks the app.
    #[cfg(windows)]
    unsafe {
        windows_sys::Win32::System::Diagnostics::Debug::SetErrorMode(windows_sys::Win32::System::Diagnostics::Debug::SEM_FAILCRITICALERRORS);
    }
    remove_leftovers(&data);
    let _ = DATA.set(data);
}

/// Folders of installs cut short by a crash or a shutdown. One still in use keeps its lock.
fn remove_leftovers(data: &Path) {
    for dir in std::fs::read_dir(data).into_iter().flatten().flatten().map(|e| e.path()) {
        let work = dir.file_name().and_then(|n| n.to_str()).and_then(|n| n.strip_prefix("ghostscript-")).is_some_and(|id| uuid::Uuid::parse_str(id).is_ok());
        let in_use = || std::fs::File::open(dir.join(LOCK)).is_ok_and(|f| f.try_lock().is_err());
        if work && !in_use() {
            let _ = std::fs::remove_dir_all(&dir);
        }
    }
}
const LOCK: &str = "lock";

fn data_dir() -> &'static Path {
    DATA.get_or_init(|| std::env::temp_dir().join("pdf-toolkit"))
}

/// Where the app puts Ghostscript on Windows: the user's own folder, so no administrator is needed.
fn own_dir() -> PathBuf {
    data_dir().join("ghostscript")
}

/// Real path, times and size of a program: they change when another copy replaces it. The creation time is not enough,
/// because Windows gives it back to a file created again within 15 seconds.
fn identity(gs: &Path) -> Option<String> {
    let real = std::fs::canonicalize(gs).ok()?;
    let file = real.metadata().ok()?;
    Some(format!("{:?} {:?} {}\n{}", file.created().ok()?, file.modified().ok()?, file.len(), real.display()))
}

fn record() -> PathBuf {
    data_dir().join("ghostscript-installed.txt")
}

/// The copy that the app installed, if it is still that one. Only this one can be removed from the app.
fn ours(record: &Path) -> Option<PathBuf> {
    let saved = std::fs::read_to_string(record).ok()?;
    let gs = PathBuf::from(saved.split_once('\n')?.1);
    (identity(&gs)? == saved).then_some(gs)
}

fn candidates(os: &str, path: &[PathBuf], own: &Path, program_files: &Path) -> Vec<PathBuf> {
    if os == "windows" {
        let mut installs: Vec<PathBuf> = std::fs::read_dir(program_files.join("gs")).map(|rd| rd.flatten().map(|e| e.path()).collect()).unwrap_or_default();
        installs.sort_by_key(|d| std::cmp::Reverse(version_key(d)));
        return std::iter::once(own.to_path_buf()).chain(path.iter().cloned()).chain(installs.into_iter().map(|d| d.join("bin"))).map(|d| d.join("gswin64c.exe")).collect();
    }
    // GUI apps on macOS do not inherit the shell PATH: Homebrew (Apple Silicon, Intel) and MacPorts.
    let usual = ["/opt/homebrew/bin", "/usr/local/bin", "/opt/local/bin", "/usr/bin"].map(PathBuf::from);
    path.iter().chain(&usual).map(|d| d.join("gs")).collect()
}

fn installed() -> Vec<PathBuf> {
    let program_files = std::env::var_os("ProgramFiles").map_or_else(|| PathBuf::from(r"C:\Program Files"), PathBuf::from);
    candidates(std::env::consts::OS, &path_dirs(), &own_dir(), &program_files).into_iter().filter(|p| p.is_file()).collect()
}

/// The first copy that starts. The app's own must also be the version it expects, so that an update replaces it.
fn usable(copies: &[PathBuf], own: &Path, version: impl Fn(&Path) -> Option<String>) -> Option<(PathBuf, String)> {
    copies.iter().find_map(|gs| version(gs).filter(|v| !gs.starts_with(own) || v == INSTALLER.version).map(|v| (gs.clone(), v)))
}

pub fn find() -> Option<PathBuf> {
    usable(&installed(), &own_dir(), version).map(|(gs, _)| gs)
}

/// A system program started from the app: no console window on Windows, no AppImage libraries on Linux.
pub fn command(program: impl AsRef<std::ffi::OsStr>) -> Command {
    let mut cmd = Command::new(program);
    #[cfg(windows)]
    std::os::windows::process::CommandExt::creation_flags(&mut cmd, 0x0800_0000); // CREATE_NO_WINDOW
    if std::env::var_os("APPIMAGE").is_some() {
        cmd.env_remove("LD_LIBRARY_PATH");
    }
    cmd.stdin(Stdio::null());
    cmd
}

fn version(gs: &Path) -> Option<String> {
    command_output(gs, "--version")
}

fn command_output(program: impl AsRef<std::ffi::OsStr>, arg: &str) -> Option<String> {
    let out = command(program).arg(arg).output().ok().filter(|o| o.status.success())?;
    Some(String::from_utf8_lossy(&out.stdout).trim().to_string())
}

/// Homebrew ships ready packages for Apple Silicon from macOS 15 on; elsewhere it builds from source.
fn homebrew_builds(arch: &str, macos: &str) -> bool {
    arch != "aarch64" || macos.split('.').next().and_then(|v| v.parse::<u32>().ok()).is_none_or(|major| major < 15)
}

fn install_args(source: &Source, repair: bool) -> Vec<&'static str> {
    match source {
        Source::Homebrew(_) => vec![if repair { "reinstall" } else { "install" }, "ghostscript"],
        Source::Packages(m) => if repair { m.repair } else { m.install }.to_vec(),
        Source::Artifex | Source::Manual => vec![],
    }
}

#[derive(Serialize)]
pub struct Status {
    path: Option<PathBuf>,
    version: Option<String>,
    /// The app installed this copy, so it can remove it.
    ours: bool,
    /// A copy is there but it cannot be used: `broken` does not start, `outdated` is the app's own from an older version.
    problem: Option<&'static str>,
    source: &'static str,
    /// What the app would run, shown to the user before running it.
    command: Option<String>,
    os: &'static str,
    /// Homebrew has no ready package for this Mac.
    builds: bool,
    download_bytes: u64,
}

fn status() -> Status {
    let copies = installed();
    let (path, version) = usable(&copies, &own_dir(), version).unzip();
    let problem = copies.first().filter(|_| path.is_none()).map(|gs| if self::version(gs).is_some() { "outdated" } else { "broken" });
    let source = source();
    let args = install_args(&source, problem.is_some()).join(" ").replace("/usr/bin/", "");
    let (source, command) = match source {
        Source::Artifex => ("artifex", None),
        Source::Homebrew(_) => ("homebrew", Some(format!("brew {args}"))),
        Source::Packages(_) => ("packages", Some(args)),
        Source::Manual => ("manual", None),
    };
    let macos = || command_output("/usr/bin/sw_vers", "-productVersion").unwrap_or_default();
    Status {
        ours: !crate::packaged() && path.is_some() && ours(&record()) == path.as_deref().and_then(|p| std::fs::canonicalize(p).ok()),
        builds: source == "homebrew" && homebrew_builds(std::env::consts::ARCH, &macos()),
        path,
        version,
        problem,
        source,
        command,
        os: std::env::consts::OS,
        download_bytes: INSTALLER.size,
    }
}

/// The page turns the code into a translated message; the detail is what the failing program said.
#[derive(Debug, Serialize, PartialEq)]
#[serde(tag = "code", content = "detail", rename_all = "lowercase")]
pub enum Error {
    Cancelled,
    /// The user refused the administrator prompt.
    Denied,
    Network(String),
    /// The file is not the one Artifex published.
    Hash,
    /// The copy found is not the one the app installed.
    Foreign,
    Failed(String),
}

fn failed(e: impl std::fmt::Display) -> Error {
    Error::Failed(e.to_string())
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Progress {
    /// Share of the file received, 0 to 1.
    Download(f64),
    /// The system is asking for administrator rights.
    Permission,
    /// A system program is at work: its latest line, if it prints any.
    Install(String),
}

static CANCEL: AtomicBool = AtomicBool::new(false);

fn check_cancel() -> Result<(), Error> {
    if CANCEL.load(Ordering::Relaxed) { Err(Error::Cancelled) } else { Ok(()) }
}

/// Downloads into `dir` over HTTPS only. The file gets its final, runnable name only once its SHA-512 matches.
async fn download(what: &Installer, dir: &Path, progress: &impl Fn(Progress)) -> Result<PathBuf, Error> {
    let network = |e: reqwest::Error| Error::Network(e.without_url().to_string());
    // Same TLS setup as the updater plugin; an error only means that it is already in place.
    let _ = rustls::crypto::ring::default_provider().install_default();
    let client = reqwest::Client::builder()
        .user_agent("pdf-toolkit")
        .https_only(true)
        .connect_timeout(Duration::from_secs(20))
        .read_timeout(Duration::from_secs(30))
        .build()
        .map_err(network)?;
    let mut response = client.get(what.url).send().await.and_then(|r| r.error_for_status()).map_err(network)?;
    let part = dir.join("download.part");
    let mut file = std::fs::File::create_new(&part).map_err(failed)?;
    let (mut done, mut shown) = (0u64, 0.0);
    while let Some(chunk) = response.chunk().await.map_err(network)? {
        check_cancel()?;
        done += chunk.len() as u64;
        if done > what.size {
            return Err(Error::Hash);
        }
        file.write_all(&chunk).map_err(failed)?;
        let share = done as f64 / what.size as f64;
        if share - shown >= 0.01 {
            shown = share;
            progress(Progress::Download(share));
        }
    }
    file.sync_all().map_err(failed)?;
    drop(file);
    verify(&mut std::fs::File::open(&part).map_err(failed)?, what.sha512)?;
    let name = dir.join(what.url.rsplit('/').next().unwrap_or_default());
    std::fs::rename(&part, &name).map_err(failed)?;
    Ok(name)
}

fn verify(file: &mut impl Read, sha512: &str) -> Result<(), Error> {
    let mut hash = Sha512::new();
    std::io::copy(file, &mut hash).map_err(failed)?;
    let hex: String = hash.finalize().iter().map(|b| format!("{b:02x}")).collect();
    if hex == sha512 { Ok(()) } else { Err(Error::Hash) }
}

/// Runs a system program, passing on each line it prints. Cancelling interrupts it like Ctrl-C would.
fn run(mut cmd: Command, progress: &impl Fn(Progress)) -> Result<(), Error> {
    let (reader, writer) = std::io::pipe().map_err(failed)?;
    cmd.stdout(writer.try_clone().map_err(failed)?).stderr(writer);
    #[cfg(unix)]
    std::os::unix::process::CommandExt::process_group(&mut cmd, 0);
    let mut child = cmd.spawn().map_err(failed)?;
    drop(cmd); // closes our end of the pipe, so the reader sees the end
    let (tx, rx) = channel();
    // Bytes, not text: one odd character must not stop the reading, or the program dies halfway.
    std::thread::spawn(move || BufReader::new(reader).split(b'\n').map_while(Result::ok).try_for_each(|l| tx.send(String::from_utf8_lossy(&l).trim_end().to_string())));
    let mut tail: Vec<String> = vec![];
    let mut interrupted = false;
    loop {
        match rx.recv_timeout(Duration::from_millis(200)) {
            Ok(line) if !line.is_empty() => {
                progress(Progress::Install(line.clone()));
                tail.push(line);
                if tail.len() > 6 {
                    tail.remove(0);
                }
            }
            Err(RecvTimeoutError::Disconnected) => break,
            _ => {}
        }
        if !interrupted && check_cancel().is_err() {
            interrupted = true;
            let _ = Command::new("/bin/kill").args(["-INT", "--", &format!("-{}", child.id())]).status();
        }
    }
    let status = child.wait().map_err(failed)?;
    match status.code() {
        Some(0) => Ok(()),
        _ if interrupted => Err(Error::Cancelled),
        // pkexec: the user closed the password prompt.
        Some(126) => Err(Error::Denied),
        _ => Err(Error::Failed(tail.join("\n"))),
    }
}

fn as_root(args: &[&str]) -> Command {
    let mut cmd = command(PKEXEC);
    cmd.args(args);
    cmd
}

/// Runs a setup program and waits; Windows asks the user for administrator rights.
#[cfg(windows)]
fn run_elevated(program: &Path, args: &str) -> Result<(), Error> {
    use std::os::windows::ffi::OsStrExt;
    use windows_sys::Win32::Foundation::{CloseHandle, ERROR_CANCELLED};
    use windows_sys::Win32::System::Threading::{GetExitCodeProcess, INFINITE, WaitForSingleObject};
    use windows_sys::Win32::UI::Shell::{SEE_MASK_NOASYNC, SEE_MASK_NOCLOSEPROCESS, SHELLEXECUTEINFOW, ShellExecuteExW};

    let wide = |s: &std::ffi::OsStr| s.encode_wide().chain([0]).collect::<Vec<u16>>();
    let (verb, file, args) = (wide("runas".as_ref()), wide(program.as_os_str()), wide(args.as_ref()));
    // SAFETY: the structure is plain data, the strings outlive the call and the handle is closed once.
    unsafe {
        let mut info: SHELLEXECUTEINFOW = std::mem::zeroed();
        info.cbSize = size_of::<SHELLEXECUTEINFOW>() as u32;
        info.fMask = SEE_MASK_NOCLOSEPROCESS | SEE_MASK_NOASYNC;
        info.lpVerb = verb.as_ptr();
        info.lpFile = file.as_ptr();
        info.lpParameters = args.as_ptr();
        if ShellExecuteExW(&mut info) == 0 {
            let e = std::io::Error::last_os_error();
            return Err(if e.raw_os_error() == Some(ERROR_CANCELLED as i32) { Error::Denied } else { failed(e) });
        }
        WaitForSingleObject(info.hProcess, INFINITE);
        let mut code = 0;
        GetExitCodeProcess(info.hProcess, &mut code);
        CloseHandle(info.hProcess);
        // 1638: a newer version is already there. 3010: done, some files wait for a restart.
        if matches!(code, 0 | 1638 | 3010) { Ok(()) } else { Err(Error::Failed(format!("exit code {code}"))) }
    }
}
#[cfg(not(windows))]
fn run_elevated(_: &Path, _: &str) -> Result<(), Error> {
    Err(failed("Windows only"))
}

/// Opens a file so that nobody can change or replace it while it is open.
fn open_locked(path: &Path) -> std::io::Result<std::fs::File> {
    let mut options = std::fs::OpenOptions::new();
    options.read(true);
    #[cfg(windows)]
    std::os::windows::fs::OpenOptionsExt::share_mode(&mut options, 1); // FILE_SHARE_READ
    options.open(path)
}

/// Writes the listed files, in the order they have in the stream.
fn unpack(setup: &mut (impl Read + Seek), files: &[(&str, u64, u64)], dir: &Path) -> std::io::Result<()> {
    setup.seek(SeekFrom::Start(STREAM_START))?;
    let mut head = [0; 5];
    setup.read_exact(&mut head)?;
    let dictionary = u32::from_le_bytes([head[1], head[2], head[3], head[4]]);
    let mut stream = lzma_rust2::LzmaReader::new_with_props(BufReader::new(setup), STREAM_SIZE, head[0], dictionary, None)?;
    let mut at = 0;
    for (name, start, size) in files {
        std::io::copy(&mut stream.by_ref().take(start - at), &mut std::io::sink())?;
        std::io::copy(&mut stream.by_ref().take(*size), &mut std::fs::File::create_new(dir.join(name))?)?;
        at = start + size;
    }
    Ok(())
}

/// Adds Microsoft's Visual C++ libraries when they are missing.
fn add_runtime(setup: &mut (impl Read + Seek), dir: &Path, progress: &impl Fn(Progress)) -> Result<(), Error> {
    let system = std::env::var_os("SystemRoot").map_or_else(|| PathBuf::from(r"C:\Windows"), PathBuf::from).join("System32");
    if ["msvcp140.dll", "vcruntime140.dll", "vcruntime140_1.dll"].iter().all(|dll| system.join(dll).is_file()) {
        return Ok(());
    }
    unpack(setup, &[RUNTIME], dir).map_err(failed)?;
    let path = dir.join(RUNTIME.0);
    // Checked through the handle that stays open while it runs with administrator rights.
    let mut file = open_locked(&path).map_err(failed)?;
    verify(&mut file, RUNTIME_SHA512)?;
    check_cancel()?;
    progress(Progress::Permission);
    run_elevated(&path, "/install /quiet /norestart")
}

async fn install_from_artifex(progress: &impl Fn(Progress)) -> Result<(), Error> {
    let own = own_dir();
    let work = own.with_file_name(format!("ghostscript-{}", uuid::Uuid::new_v4()));
    let program = work.join("program");
    std::fs::create_dir_all(&program).map_err(failed)?;
    let lock = std::fs::File::create(work.join(LOCK)).map_err(failed)?;
    lock.lock().map_err(failed)?;
    let result = async {
        let path = download(&INSTALLER, &work, progress).await?;
        progress(Progress::Install(String::new()));
        let mut setup = open_locked(&path).map_err(failed)?;
        unpack(&mut setup, &PROGRAM, &program).map_err(failed)?;
        add_runtime(&mut setup, &work, progress)?;
        check_cancel()?;
        if own.exists() {
            std::fs::remove_dir_all(&own).map_err(failed)?;
        }
        std::fs::rename(&program, &own).map_err(failed)
    }
    .await;
    drop(lock);
    let _ = std::fs::remove_dir_all(&work);
    result
}

async fn install(progress: impl Fn(Progress)) -> Result<(), Error> {
    CANCEL.store(false, Ordering::Relaxed);
    let before = installed();
    let source = source();
    let args = install_args(&source, !before.is_empty());
    let result = match &source {
        Source::Artifex => install_from_artifex(&progress).await,
        Source::Homebrew(brew) => {
            let mut cmd = command(brew);
            cmd.args(args).env("NONINTERACTIVE", "1").env("HOMEBREW_NO_ENV_HINTS", "1");
            run(cmd, &progress)
        }
        Source::Packages(_) => {
            progress(Progress::Permission);
            run(as_root(&args), &progress)
        }
        Source::Manual => Ok(()),
    };
    // A package manager can end with an error over something else after installing it.
    let Some(gs) = find() else { return result.and(Err(Error::Failed(String::new()))) };
    // Repairing the user's own copy does not make it ours.
    if source != Source::Manual && (before.is_empty() || gs.starts_with(own_dir())) {
        let saved = identity(&gs).ok_or_else(|| failed("no creation time")).and_then(|id| {
            std::fs::create_dir_all(data_dir()).and_then(|()| std::fs::write(record(), id)).map_err(failed)
        });
        if let Err(e) = saved {
            eprintln!("Ghostscript will count as installed by the user: {e:?}");
        }
    }
    Ok(())
}

fn remove() -> Result<(), Error> {
    CANCEL.store(false, Ordering::Relaxed);
    let gs = ours(&record()).ok_or(Error::Foreign)?;
    match source() {
        // The Visual C++ libraries stay: other programs may use them.
        Source::Artifex => std::fs::remove_dir_all(own_dir()).map_err(failed)?,
        Source::Homebrew(brew) => {
            let mut cmd = command(brew);
            cmd.args(["uninstall", "ghostscript"]);
            run(cmd, &|_| {})?;
        }
        Source::Packages(m) => run(as_root(m.remove), &|_| {})?,
        Source::Manual => return Err(Error::Foreign),
    }
    if gs.is_file() {
        return Err(Error::Failed(String::new()));
    }
    std::fs::remove_file(record()).map_err(failed)
}

#[tauri::command]
pub async fn ghostscript_ready() -> Result<bool, String> {
    tauri::async_runtime::spawn_blocking(|| find().is_some()).await.map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn ghostscript_status() -> Result<Status, String> {
    tauri::async_runtime::spawn_blocking(status).await.map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn ghostscript_install(progress: tauri::ipc::Channel<Progress>) -> Result<(), Error> {
    // The system programs block, so the whole job gets its own thread.
    let job = move || tauri::async_runtime::block_on(install(|p| drop(progress.send(p))));
    tauri::async_runtime::spawn_blocking(job).await.map_err(failed)?
}

#[tauri::command]
pub fn ghostscript_cancel() {
    CANCEL.store(true, Ordering::Relaxed);
}

#[tauri::command]
pub async fn ghostscript_remove() -> Result<(), Error> {
    tauri::async_runtime::spawn_blocking(remove).await.map_err(failed)?
}

#[cfg(test)]
mod tests {
    use super::*;

    struct TempDir(PathBuf);
    impl TempDir {
        fn new() -> Self {
            let dir = std::env::temp_dir().join(format!("pdf-toolkit-test-{}", uuid::Uuid::new_v4()));
            std::fs::create_dir(&dir).unwrap();
            Self(dir)
        }
    }
    impl Drop for TempDir {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    #[test]
    fn accepts_only_the_pinned_hash() {
        // SHA-512 of "abc", from FIPS 180-2.
        let abc = "ddaf35a193617abacc417349ae20413112e6fa4e89a97ea20a9eeee64b55d39a2192992a274fc1a836ba3c23a3feebbd454d4423643ce80e2a9ac94fa54ca49f";
        assert_eq!(verify(&mut "abc".as_bytes(), abc), Ok(()));
        assert_eq!(verify(&mut "abd".as_bytes(), abc), Err(Error::Hash));
    }

    #[test]
    fn picks_the_source_for_each_system() {
        let pick = |os: &str, installed: &[&str]| source_for(os, &[], |p| installed.iter().any(|i| Path::new(i) == p));
        assert_eq!(pick("windows", &[]), Source::Artifex);
        assert_eq!(pick("macos", &["/opt/homebrew/bin/brew"]), Source::Homebrew("/opt/homebrew/bin/brew".into()));
        assert_eq!(pick("macos", &["/usr/local/bin/brew"]), Source::Homebrew("/usr/local/bin/brew".into()));
        assert_eq!(pick("macos", &[]), Source::Manual);
        assert_eq!(pick("linux", &[PKEXEC, "/usr/bin/dnf"]), Source::Packages(&MANAGERS[1]));
        assert_eq!(pick("linux", &["/usr/bin/apt-get"]), Source::Manual, "no way to ask for the password");
        assert_eq!(pick("linux", &[PKEXEC]), Source::Manual);
    }

    #[test]
    fn looks_where_ghostscript_gets_installed() {
        let mac = candidates("macos", &["/usr/bin".into()], Path::new(""), Path::new(""));
        for dir in ["/opt/homebrew/bin/gs", "/usr/local/bin/gs", "/opt/local/bin/gs"] {
            assert!(mac.contains(&dir.into()), "{dir} is missing with the short PATH of a GUI app");
        }
        let program_files = TempDir::new();
        for version in ["gs9.56.1", "gs10.08.1", "gs10.7.0"] {
            std::fs::create_dir_all(program_files.0.join("gs").join(version)).unwrap();
        }
        let windows = candidates("windows", &[], Path::new("own"), &program_files.0);
        assert_eq!(windows[0], Path::new("own").join("gswin64c.exe"));
        assert_eq!(windows[1], program_files.0.join("gs").join("gs10.08.1").join("bin").join("gswin64c.exe"));
    }

    #[test]
    fn a_failed_download_leaves_nothing_to_run() {
        for url in ["https://127.0.0.1:1/setup.exe", "http://127.0.0.1:1/setup.exe"] {
            let dir = TempDir::new();
            let what = Installer { version: "", url, size: 3, sha512: "" };
            let result = tauri::async_runtime::block_on(download(&what, &dir.0, &|_| {}));
            assert!(matches!(result, Err(Error::Network(_))), "{url}: {result:?}");
            assert_eq!(std::fs::read_dir(&dir.0).unwrap().count(), 0);
        }
    }

    #[test]
    fn only_an_unchanged_copy_counts_as_ours() {
        let dir = TempDir::new();
        let (gs, saved) = (dir.0.join("gs"), dir.0.join("record"));
        std::fs::write(&gs, "ours").unwrap();
        assert_eq!(ours(&saved), None, "nothing recorded");
        std::fs::write(&saved, identity(&gs).unwrap()).unwrap();
        assert_eq!(ours(&saved), Some(std::fs::canonicalize(&gs).unwrap()));
        // The user removes it and installs their own in the same place.
        std::fs::remove_file(&gs).unwrap();
        assert_eq!(ours(&saved), None);
        std::thread::sleep(Duration::from_millis(20));
        std::fs::write(&gs, "theirs").unwrap();
        assert_eq!(ours(&saved), None);
    }

    #[test]
    fn a_copy_must_start_and_ours_must_be_current() {
        let (own, system) = (Path::new("/own/gs"), Path::new("/usr/bin/gs"));
        let pick = |own_version: Option<&str>, system_version: Option<&str>| {
            let version = |p: &Path| if p == own { own_version } else { system_version }.map(String::from);
            usable(&[own.into(), system.into()], Path::new("/own"), version).map(|(p, _)| p)
        };
        assert_eq!(pick(None, None), None, "a file that does not start is not installed");
        assert_eq!(pick(None, Some("9.55.0")), Some(system.into()));
        assert_eq!(pick(Some("10.07.0"), None), None, "an old copy of ours is offered again");
        assert_eq!(pick(Some(INSTALLER.version), Some("9.55.0")), Some(own.into()));
    }

    #[test]
    fn startup_removes_only_abandoned_install_folders() {
        let data = TempDir::new();
        let work = |name: String| {
            let dir = data.0.join(name);
            std::fs::create_dir(&dir).unwrap();
            std::fs::File::create(dir.join(LOCK)).unwrap()
        };
        let [abandoned, running] = [(); 2].map(|()| format!("ghostscript-{}", uuid::Uuid::new_v4()));
        work(abandoned.clone());
        let lock = work(running.clone());
        lock.lock().unwrap();
        work("ghostscript".into());
        work("ghostscript-notes".into());
        remove_leftovers(&data.0);
        let left = |name: &str| data.0.join(name).exists();
        assert!(!left(&abandoned));
        assert!(left(&running) && left("ghostscript") && left("ghostscript-notes"));
        drop(lock);
    }

    #[test]
    fn ignores_relative_folders_in_the_path() {
        let sep = if cfg!(windows) { ";" } else { ":" };
        let good = if cfg!(windows) { r"C:\bin" } else { "/usr/bin" };
        assert_eq!(absolute_dirs(["", ".", "bin", good].join(sep).as_ref()), [PathBuf::from(good)]);
    }

    #[cfg(unix)]
    #[test]
    fn keeps_reading_after_bytes_that_are_not_text() {
        let lines = std::cell::RefCell::new(vec![]);
        let mut cmd = command("/bin/sh");
        cmd.args(["-c", r"printf '\377 one\n'; sleep 0.1; printf 'two\n' && printf 'three\n'"]);
        let seen = |p| if let Progress::Install(l) = p { lines.borrow_mut().push(l) };
        assert_eq!(run(cmd, &seen), Ok(()));
        assert_eq!(*lines.borrow(), ["\u{fffd} one", "two", "three"]);
    }

    #[test]
    fn knows_which_macs_build_from_source() {
        assert!(!homebrew_builds("aarch64", "15.0") && !homebrew_builds("aarch64", "27.2.1"));
        assert!(homebrew_builds("aarch64", "14.7.1") && homebrew_builds("x86_64", "26.0"));
    }

    /// Changes the computer it runs on, so only CI's disposable machines call it (see packages.yml).
    #[test]
    #[ignore]
    fn installs_converts_and_removes_for_real() {
        assert_eq!(find(), None, "the machine must start without Ghostscript");
        let done = tauri::async_runtime::block_on(install(|p| match p {
            Progress::Download(share) => println!("download {:.0}%", share * 100.0),
            Progress::Permission => println!("permission"),
            Progress::Install(line) => println!("install {line}"),
        }));
        assert_eq!(done, Ok(()));
        let gs = find().unwrap();
        println!("{} {:?}", gs.display(), version(&gs));
        assert!(status().ours);
        let pdf = b"%PDF-1.4\n1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj\n2 0 obj<</Type/Pages/Kids[3 0 R]/Count 1>>endobj\n3 0 obj<</Type/Page/Parent 2 0 R/MediaBox[0 0 200 200]/Contents 4 0 R>>endobj\n4 0 obj<</Length 28>>stream\n1 0 0 rg 20 20 90 90 re f   \nendstream endobj\ntrailer<</Root 1 0 R>>\n";
        let out = crate::run_pdfa(pdf.to_vec()).unwrap();
        assert!(out.windows(11).any(|w| w == b"pdfaid:part"), "not marked as PDF/A");
        assert_eq!(remove(), Ok(()));
        assert_eq!(find(), None);
    }
}
