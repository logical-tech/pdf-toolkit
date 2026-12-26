//! Replaces a document in one step: a save cut short leaves the old file whole.

use std::fs::{self, File, OpenOptions, TryLockError};
use std::io::{self, ErrorKind, Write};
use std::path::Path;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use sha2::{Digest, Sha256};

pub fn save(path: &Path, bytes: &[u8]) -> io::Result<()> {
    save_on(&Os, path, bytes).map_err(|e| match e.kind() {
        ErrorKind::StorageFull | ErrorKind::QuotaExceeded => {
            io::Error::new(e.kind(), "lo spazio sul disco non basta. Il file non è cambiato: libera spazio, oppure usa \"Salva come\" su un altro disco.")
        }
        _ => e,
    })
}

/// The steps that can fail halfway. The tests replace them one at a time.
trait Disk {
    fn write(&self, file: &mut File, bytes: &[u8]) -> io::Result<()> {
        file.write_all(bytes)
    }
    fn sync(&self, file: &File) -> io::Result<()> {
        file.sync_all()
    }
    fn swap(&self, target: &Path, temp: &Path, backup: &Path) -> io::Result<()> {
        replace(target, temp, backup)
    }
    fn rename(&self, from: &Path, to: &Path) -> io::Result<()> {
        fs::rename(from, to)
    }
    fn free(&self, target: &Path) -> io::Result<u64> {
        free_space(target)
    }
}
struct Os;
impl Disk for Os {}

fn save_on(disk: &impl Disk, path: &Path, bytes: &[u8]) -> io::Result<()> {
    // Following the link here keeps it: only the file it points to is replaced.
    let target = match fs::canonicalize(path) {
        Ok(target) => target,
        Err(_) if path.exists() => path.to_path_buf(),
        Err(_) => return create(disk, path, bytes),
    };
    // Renaming over a read-only file would work: refuse it, as writing to it does.
    OpenOptions::new().write(true).open(&target)?;
    let now = SystemTime::now();
    remove_leftovers(&target, now);

    let name = format!("{}{}-{}", prefix(&target), seconds(now), uuid::Uuid::new_v4().simple());
    let [temp, backup] = ["tmp", "old"].map(|kind| target.with_file_name(format!("{name}.{kind}")));
    let file = match create_like(&target, &temp) {
        Ok(file) => file,
        Err(e) => {
            discard(&temp);
            return if is_full(&e) { Err(e) } else { overwrite(disk, &target, bytes).map_err(Failed::into_error) };
        }
    };
    if let Err(e) = fill(disk, file, bytes) {
        discard(&temp);
        return Err(e);
    }
    let Err(e) = disk.swap(&target, &temp, &backup) else {
        discard(&backup);
        return Ok(());
    };
    // What is on the disk decides, not the error: `ReplaceFileW` may have moved the old file away already.
    match target.try_exists() {
        Ok(true) => match overwrite(disk, &target, bytes) {
            Err(Failed::Broken(e)) => Err(kept(disk, &target, &temp, e)),
            done => {
                discard(&temp);
                done.map_err(Failed::into_error)
            }
        },
        Ok(false) if disk.rename(&temp, &target).is_ok() => {
            discard(&backup);
            Ok(())
        }
        Ok(false) if disk.rename(&backup, &target).is_ok() => {
            discard(&temp);
            Err(e)
        }
        _ => Err(kept(disk, &target, &temp, e)),
    }
}

/// The complete document is left in `temp`: under a name of its own when possible, because old `temp` files get removed.
fn kept(disk: &impl Disk, target: &Path, temp: &Path, e: io::Error) -> io::Error {
    let name = target.file_name().unwrap_or_default().to_string_lossy();
    let copy = target.with_file_name(format!("Copia recuperata {} {name}", seconds(SystemTime::now())));
    let place = if disk.rename(temp, &copy).is_ok() { copy.as_path() } else { temp };
    // Windows writes the real path as `\\?\C:\...`.
    let place = place.display().to_string().replace(r"\\?\UNC\", r"\\").replace(r"\\?\", "");
    io::Error::other(format!("{e}. Il documento completo è in {place}"))
}

fn create(disk: &impl Disk, path: &Path, bytes: &[u8]) -> io::Result<()> {
    let file = match OpenOptions::new().write(true).create_new(true).open(path) {
        // A link to a file that is not there yet.
        Err(e) if e.kind() == ErrorKind::AlreadyExists => return fs::write(path, bytes),
        file => file?,
    };
    fill(disk, file, bytes).inspect_err(|_| discard(path))
}

fn is_full(e: &io::Error) -> bool {
    matches!(e.kind(), ErrorKind::StorageFull | ErrorKind::QuotaExceeded)
}

fn fill(disk: &impl Disk, mut file: File, bytes: &[u8]) -> io::Result<()> {
    // Tells `remove_leftovers` of another window that the file is in use. Not every network folder has locks.
    let _ = file.try_lock();
    disk.write(&mut file, bytes)?;
    sync(disk, &file)?;
    // Windows may release the lock late if closing the file is what ends it.
    let _ = file.unlock();
    Ok(())
}

fn sync(disk: &impl Disk, file: &File) -> io::Result<()> {
    match disk.sync(file) {
        // Some network folders have no such call.
        Err(e) if matches!(e.kind(), ErrorKind::Unsupported | ErrorKind::InvalidInput) => Ok(()),
        done => done,
    }
}

enum Failed {
    /// The old content is all there.
    Unchanged(io::Error),
    Broken(io::Error),
}
impl Failed {
    fn into_error(self) -> io::Error {
        match self {
            Failed::Unchanged(e) => e,
            Failed::Broken(e) => io::Error::other(format!("{e}. Il file sul disco è incompleto: non chiudere il documento e usa \"Salva come\"")),
        }
    }
}

/// For the files that cannot be replaced: writes over the old content, and puts it back if that fails.
fn overwrite(disk: &impl Disk, target: &Path, bytes: &[u8]) -> Result<(), Failed> {
    let old = fs::read(target).map_err(Failed::Unchanged)?;
    // Room for the whole file, not for the difference: disks like APFS write elsewhere even over existing bytes.
    if disk.free(target).is_ok_and(|free| free < bytes.len() as u64) {
        return Err(Failed::Unchanged(ErrorKind::StorageFull.into()));
    }
    let mut file = OpenOptions::new().write(true).open(target).map_err(Failed::Unchanged)?;
    let mut put = |content: &[u8]| {
        io::Seek::rewind(&mut file)?;
        disk.write(&mut file, content)?;
        file.set_len(content.len() as u64)?;
        sync(disk, &file)
    };
    put(bytes).map_err(|e| if put(&old).is_ok() { Failed::Unchanged(e) } else { Failed::Broken(e) })
}

/// Our files beside a document are called `.pdf-toolkit-<document>-<seconds>-<uuid>.tmp`, or `.old`.
fn prefix(target: &Path) -> String {
    let name = Sha256::digest(target.file_name().unwrap_or_default().as_encoded_bytes());
    format!(".pdf-toolkit-{}-", name[..8].iter().map(|b| format!("{b:02x}")).collect::<String>())
}

fn seconds(time: SystemTime) -> u64 {
    time.duration_since(UNIX_EPOCH).unwrap_or_default().as_secs()
}

/// When `name` was made, if it is one of ours for this document.
fn made_at(name: &str, prefix: &str) -> Option<SystemTime> {
    let rest = name.strip_prefix(prefix)?;
    let (seconds, id) = rest.strip_suffix(".tmp").or_else(|| rest.strip_suffix(".old"))?.split_once('-')?;
    let ours = seconds.bytes().all(|b| b.is_ascii_digit()) && id.len() == 32 && id.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'));
    if !ours {
        return None;
    }
    UNIX_EPOCH.checked_add(Duration::from_secs(seconds.parse().ok()?))
}

/// Removes what saves of this document cut short long ago left here. A day also covers another computer that
/// shares the folder and has its clock a little off, where the lock may not be seen.
fn remove_leftovers(target: &Path, now: SystemTime) {
    let old = |time: SystemTime| now.duration_since(time).is_ok_and(|age| age > Duration::from_secs(24 * 60 * 60));
    let prefix = prefix(target);
    for entry in target.parent().and_then(|dir| fs::read_dir(dir).ok()).into_iter().flatten().flatten() {
        let ours = entry.file_name().to_str().and_then(|name| made_at(name, &prefix)).is_some_and(old)
            && entry.metadata().is_ok_and(|m| m.is_file() && m.modified().is_ok_and(old));
        if ours && !in_use(&entry.path()) {
            discard(&entry.path());
        }
    }
}

/// Also true when there is no way to tell.
fn in_use(path: &Path) -> bool {
    !File::open(path).is_ok_and(|file| {
        let free = match file.try_lock() {
            Ok(()) => true,
            Err(TryLockError::WouldBlock) => false,
            // Without locks only the age tells.
            Err(TryLockError::Error(e)) => e.kind() == ErrorKind::Unsupported,
        };
        let _ = file.unlock();
        free
    })
}

/// Removes a file of ours, best effort.
fn discard(path: &Path) {
    if fs::remove_file(path).is_err() {
        #[cfg(target_os = "macos")]
        {
            // The access list copied from the document may forbid deleting it.
            remove_access_list(path);
            let _ = fs::remove_file(path);
        }
    }
}

#[cfg(target_os = "macos")]
fn remove_access_list(path: &Path) {
    use std::{ffi::{CString, c_char, c_int, c_uint, c_void}, os::unix::ffi::OsStrExt};
    unsafe extern "C" {
        fn acl_init(count: c_int) -> *mut c_void;
        fn acl_set_file(path: *const c_char, kind: c_uint, acl: *mut c_void) -> c_int;
        fn acl_free(acl: *mut c_void) -> c_int;
    }
    const ACL_TYPE_EXTENDED: c_uint = 0x100;
    let Ok(path) = CString::new(path.as_os_str().as_bytes()) else { return };
    // SAFETY: the path ends with a zero, and the empty list is freed once, after its only use.
    unsafe {
        let empty = acl_init(0);
        if !empty.is_null() {
            acl_set_file(path.as_ptr(), ACL_TYPE_EXTENDED, empty);
            acl_free(empty);
        }
    }
}

#[cfg(unix)]
fn free_space(target: &Path) -> io::Result<u64> {
    use std::os::unix::ffi::OsStrExt;
    let path = std::ffi::CString::new(target.as_os_str().as_bytes())?;
    let mut stat = std::mem::MaybeUninit::<libc::statfs>::uninit();
    // SAFETY: the path ends with a zero, and `stat` is read only after the call has filled it.
    let stat = unsafe {
        if libc::statfs(path.as_ptr(), stat.as_mut_ptr()) != 0 {
            return Err(io::Error::last_os_error());
        }
        stat.assume_init()
    };
    if stat.f_blocks == 0 {
        // Some network folders do not say.
        return Err(ErrorKind::Unsupported.into());
    }
    Ok((stat.f_bavail as u64).saturating_mul(stat.f_bsize as u64))
}

#[cfg(windows)]
fn free_space(target: &Path) -> io::Result<u64> {
    // A network path must end with a backslash, which joining an empty name adds.
    let dir = wide(&target.parent().unwrap_or(target).join(""));
    let mut free = 0;
    // SAFETY: the string ends with a zero, `free` outlives the call, and the other pointers may be null.
    let done = unsafe {
        windows_sys::Win32::Storage::FileSystem::GetDiskFreeSpaceExW(dir.as_ptr(), &mut free, std::ptr::null_mut(), std::ptr::null_mut())
    };
    if done == 0 { Err(io::Error::last_os_error()) } else { Ok(free) }
}

#[cfg(windows)]
fn wide(path: &Path) -> Vec<u16> {
    use std::os::windows::ffi::OsStrExt;
    path.as_os_str().encode_wide().chain([0]).collect()
}

/// An empty file beside `target` with its owner, permissions and attributes. An error means the folder
/// or the file does not allow it, and the caller writes in place.
#[cfg(unix)]
fn create_like(target: &Path, temp: &Path) -> io::Result<File> {
    use std::os::unix::fs::{MetadataExt, OpenOptionsExt, fchown};
    let old = fs::metadata(target)?;
    if old.nlink() > 1 {
        return Err(io::Error::other("the other names of the file would keep the old content"));
    }
    let file = OpenOptions::new().write(true).create_new(true).mode(0o600).open(temp)?;
    let new = file.metadata()?;
    if (new.uid(), new.gid()) != (old.uid(), old.gid()) {
        fchown(&file, Some(old.uid()), Some(old.gid()))?;
    }
    copy_attributes(target, &file, &old)?;
    Ok(file)
}

#[cfg(target_os = "macos")]
fn copy_attributes(target: &Path, file: &File, old: &fs::Metadata) -> io::Result<()> {
    use std::os::{darwin::fs::FileTimesExt, fd::AsRawFd};
    let from = File::open(target)?;
    // SAFETY: both descriptors are open for the whole call, and a null state is allowed.
    if unsafe { libc::fcopyfile(from.as_raw_fd(), file.as_raw_fd(), std::ptr::null_mut(), libc::COPYFILE_METADATA) } != 0 {
        return Err(io::Error::last_os_error());
    }
    file.set_times(fs::FileTimes::new().set_created(old.created()?))
}

#[cfg(target_os = "linux")]
fn copy_attributes(target: &Path, file: &File, old: &fs::Metadata) -> io::Result<()> {
    use xattr::FileExt;
    file.set_permissions(old.permissions())?;
    for name in xattr::list(target)? {
        if let Some(value) = xattr::get(target, &name)? {
            file.set_xattr(&name, &value)?;
        }
    }
    Ok(())
}

#[cfg(unix)]
fn replace(target: &Path, temp: &Path, _backup: &Path) -> io::Result<()> {
    fs::rename(temp, target)
}

#[cfg(windows)]
fn create_like(_target: &Path, temp: &Path) -> io::Result<File> {
    OpenOptions::new().write(true).create_new(true).open(temp)
}

/// Unlike a rename, `ReplaceFileW` keeps the permissions, attributes and creation date of the old file.
/// Without a backup name, its error 1176 would mean that the old file is already gone.
#[cfg(windows)]
fn replace(target: &Path, temp: &Path, backup: &Path) -> io::Result<()> {
    let [target, temp, backup] = [target, temp, backup].map(wide);
    // SAFETY: the strings end with a zero and outlive the call; the other pointers may be null.
    let done = unsafe {
        windows_sys::Win32::Storage::FileSystem::ReplaceFileW(target.as_ptr(), temp.as_ptr(), backup.as_ptr(), 0, std::ptr::null(), std::ptr::null())
    };
    if done == 0 { Err(io::Error::last_os_error()) } else { Ok(()) }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Read;
    use std::path::PathBuf;
    use std::cell::{Cell, RefCell};

    /// A folder with an "old" document in it, removed at the end even when the test fails.
    struct Dir(PathBuf);
    impl Dir {
        fn new() -> Self {
            let dir = std::env::temp_dir().join(format!("pdf-toolkit-save-{}", uuid::Uuid::new_v4()));
            fs::create_dir(&dir).unwrap();
            fs::write(dir.join("a.pdf"), "old").unwrap();
            Self(dir)
        }
        fn doc(&self) -> PathBuf {
            self.0.join("a.pdf")
        }
        fn names(&self) -> Vec<String> {
            let mut names: Vec<_> = fs::read_dir(&self.0).unwrap().map(|e| e.unwrap().file_name().into_string().unwrap()).collect();
            names.sort();
            names
        }
    }
    impl Drop for Dir {
        fn drop(&mut self) {
            #[cfg(unix)]
            let _ = fs::set_permissions(&self.0, std::os::unix::fs::PermissionsExt::from_mode(0o700));
            discard(&self.doc());
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    #[test]
    fn writes_new_and_existing_files_and_leaves_nothing_else() {
        let dir = Dir::new();
        save(&dir.doc(), b"new").unwrap();
        save(&dir.0.join("b.pdf"), b"first").unwrap();
        assert_eq!(fs::read(dir.doc()).unwrap(), b"new");
        assert_eq!(fs::read(dir.0.join("b.pdf")).unwrap(), b"first");
        assert_eq!(dir.names(), ["a.pdf", "b.pdf"]);
    }

    #[test]
    fn never_touches_the_old_content() {
        let dir = Dir::new();
        let mut open_before = File::open(dir.doc()).unwrap();
        save(&dir.doc(), b"new").unwrap();
        let mut seen = String::new();
        open_before.read_to_string(&mut seen).unwrap();
        assert_eq!(seen, "old");
    }

    #[test]
    fn keeps_the_creation_date() {
        let dir = Dir::new();
        // Not every Linux file system records it.
        let Ok(created) = fs::metadata(dir.doc()).unwrap().created() else { return };
        std::thread::sleep(std::time::Duration::from_millis(50));
        save(&dir.doc(), b"new").unwrap();
        if cfg!(not(target_os = "linux")) {
            assert_eq!(fs::metadata(dir.doc()).unwrap().created().unwrap(), created);
        }
    }

    #[test]
    fn refuses_a_read_only_file() {
        let dir = Dir::new();
        let mut permissions = fs::metadata(dir.doc()).unwrap().permissions();
        permissions.set_readonly(true);
        fs::set_permissions(dir.doc(), permissions.clone()).unwrap();
        assert_eq!(save(&dir.doc(), b"new").unwrap_err().kind(), ErrorKind::PermissionDenied);
        assert_eq!(fs::read(dir.doc()).unwrap(), b"old");
        #[cfg(windows)]
        {
            // Windows does not delete read-only files.
            #[allow(clippy::permissions_set_readonly_false)]
            permissions.set_readonly(false);
            fs::set_permissions(dir.doc(), permissions).unwrap();
        }
    }

    type Swap = fn(&Path, &Path, &Path);

    /// Fails where a test says so, and notes the steps.
    struct Faulty {
        /// The writes that stop halfway, counted from 1.
        writes: &'static [usize],
        sync: bool,
        /// What a failed swap leaves behind, and its Windows error.
        swap: Option<(Swap, i32)>,
        /// The names that nothing can be renamed to.
        locked: fn(&Path) -> bool,
        free: Option<u64>,
        written: Cell<usize>,
        steps: RefCell<Vec<&'static str>>,
    }
    impl Disk for Faulty {
        fn write(&self, file: &mut File, bytes: &[u8]) -> io::Result<()> {
            self.steps.borrow_mut().push("write");
            self.written.set(self.written.get() + 1);
            if self.writes.contains(&self.written.get()) {
                file.write_all(&bytes[..bytes.len() / 2])?;
                return Err(io::Error::other("write failed"));
            }
            Os.write(file, bytes)
        }
        fn sync(&self, file: &File) -> io::Result<()> {
            self.steps.borrow_mut().push("sync");
            if self.sync { Err(io::Error::other("sync failed")) } else { Os.sync(file) }
        }
        fn swap(&self, target: &Path, temp: &Path, backup: &Path) -> io::Result<()> {
            self.steps.borrow_mut().push("swap");
            let Some((leave, code)) = self.swap else { return Os.swap(target, temp, backup) };
            leave(target, temp, backup);
            Err(io::Error::from_raw_os_error(code))
        }
        fn rename(&self, from: &Path, to: &Path) -> io::Result<()> {
            if (self.locked)(to) { Err(ErrorKind::PermissionDenied.into()) } else { Os.rename(from, to) }
        }
        fn free(&self, target: &Path) -> io::Result<u64> {
            self.free.map_or_else(|| Os.free(target), Ok)
        }
    }
    fn faulty() -> Faulty {
        Faulty { writes: &[], sync: false, swap: None, locked: |_| false, free: None, written: Cell::new(0), steps: RefCell::default() }
    }
    const NOTHING_MOVED: fn(&Path, &Path, &Path) = |_, _, _| {};
    /// Error 1177: the old file has the backup name, and nothing has the original one.
    const OLD_MOVED: fn(&Path, &Path, &Path) = |target, _, backup| fs::rename(target, backup).unwrap();
    /// Error 1176 as documented for a call without a backup.
    const OLD_GONE: fn(&Path, &Path, &Path) = |target, _, _| fs::remove_file(target).unwrap();

    #[test]
    fn the_new_file_is_on_the_disk_before_the_swap() {
        let (dir, disk) = (Dir::new(), faulty());
        save_on(&disk, &dir.doc(), b"new").unwrap();
        assert_eq!(*disk.steps.borrow(), ["write", "sync", "swap"]);
    }

    #[test]
    fn a_failed_write_or_sync_leaves_the_old_file_and_nothing_else() {
        for disk in [Faulty { writes: &[1], ..faulty() }, Faulty { sync: true, ..faulty() }] {
            let dir = Dir::new();
            save_on(&disk, &dir.doc(), b"new content").unwrap_err();
            assert_eq!(fs::read(dir.doc()).unwrap(), b"old");
            save_on(&Faulty { written: Cell::new(0), ..disk }, &dir.0.join("b.pdf"), b"new content").unwrap_err();
            assert_eq!(dir.names(), ["a.pdf"]);
        }
    }

    #[test]
    fn every_failed_swap_still_saves() {
        for (leave, code) in [(NOTHING_MOVED, 1175), (NOTHING_MOVED, 1176), (OLD_GONE, 1176), (OLD_MOVED, 1177), (NOTHING_MOVED, 87)] {
            let dir = Dir::new();
            save_on(&Faulty { swap: Some((leave, code)), ..faulty() }, &dir.doc(), b"new").unwrap();
            assert_eq!(fs::read(dir.doc()).unwrap(), b"new", "{code}");
            assert_eq!(dir.names(), ["a.pdf"], "{code}");
        }
    }

    #[test]
    fn the_old_file_returns_when_the_new_one_cannot_take_its_place() {
        thread_local!(static TRIES: Cell<usize> = const { Cell::new(0) });
        let dir = Dir::new();
        // Only the first rename to the original name fails.
        let locked = |to: &Path| to.ends_with("a.pdf") && TRIES.replace(TRIES.get() + 1) == 0;
        save_on(&Faulty { swap: Some((OLD_MOVED, 1177)), locked, ..faulty() }, &dir.doc(), b"new").unwrap_err();
        assert_eq!(fs::read(dir.doc()).unwrap(), b"old");
        assert_eq!(dir.names(), ["a.pdf"]);
    }

    #[test]
    fn otherwise_the_error_says_where_the_document_is() {
        for (locked, name) in [((|to| to.ends_with("a.pdf")) as fn(&Path) -> bool, "Copia recuperata "), (|_| true, ".pdf-toolkit-")] {
            let dir = Dir::new();
            let e = save_on(&Faulty { swap: Some((OLD_MOVED, 1177)), locked, ..faulty() }, &dir.doc(), b"new").unwrap_err().to_string();
            let place = e.split_once("Il documento completo è in ").unwrap().1;
            assert!(Path::new(place).file_name().unwrap().to_str().unwrap().starts_with(name), "{e}");
            assert_eq!(fs::read(place).unwrap(), b"new");
        }
    }

    #[test]
    fn writing_in_place_puts_the_old_content_back() {
        let in_place = |writes| Faulty { swap: Some((NOTHING_MOVED, 1175)), writes, ..faulty() };
        // The first write is the hidden file, the second the document, the third the old content again.
        let dir = Dir::new();
        save_on(&in_place(&[2]), &dir.doc(), b"new and longer").unwrap_err();
        assert_eq!(fs::read(dir.doc()).unwrap(), b"old");
        assert_eq!(dir.names(), ["a.pdf"]);

        let dir = Dir::new();
        let e = save_on(&in_place(&[2, 3]), &dir.doc(), b"new and longer").unwrap_err();
        assert_eq!(e.kind(), ErrorKind::Other, "`save` would replace the text of a full disk");
        let e = e.to_string();
        assert_eq!(fs::read(e.split_once("Il documento completo è in ").unwrap().1).unwrap(), b"new and longer");
    }

    #[test]
    fn a_shorter_document_leaves_no_old_bytes() {
        let dir = Dir::new();
        fs::write(dir.doc(), "old and much longer").unwrap();
        save_on(&Faulty { swap: Some((NOTHING_MOVED, 1175)), ..faulty() }, &dir.doc(), b"new").unwrap();
        assert_eq!(fs::read(dir.doc()).unwrap(), b"new");
    }

    #[test]
    fn writing_in_place_needs_room_for_the_whole_document() {
        let dir = Dir::new();
        let disk = Faulty { swap: Some((NOTHING_MOVED, 1175)), free: Some(2), ..faulty() };
        assert_eq!(save_on(&disk, &dir.doc(), b"new").unwrap_err().kind(), ErrorKind::StorageFull);
        assert_eq!(disk.written.get(), 1, "the document was touched");
        assert_eq!(fs::read(dir.doc()).unwrap(), b"old");
        assert_eq!(dir.names(), ["a.pdf"]);
        assert!(free_space(&dir.doc()).unwrap() > 0);
    }

    #[test]
    fn removes_only_its_own_old_files_for_the_same_document() {
        let dir = Dir::new();
        let now = SystemTime::now();
        let later = now + Duration::from_secs(25 * 60 * 60);
        let id = "0123456789abcdef0123456789abcdef";
        let ours = |document: &str, time: SystemTime, end: &str| format!("{}{}-{id}{end}", prefix(Path::new(document)), seconds(time));
        let gone = [ours("a.pdf", now, ".tmp"), ours("a.pdf", now, ".old")];
        let stay = [
            ours("b.pdf", now, ".tmp"),
            ours("a.pdf", later, ".tmp"),
            ours("a.pdf", now, ".pdf"),
            ours("a.pdf", now, "0.tmp"),
            format!("{}x-{id}.tmp", prefix(Path::new("a.pdf"))),
            format!(".pdf-toolkit-{}-0.tmp", std::process::id()),
            "a.pdf.tmp".into(),
        ];
        let folder = dir.0.join(ours("a.pdf", now - Duration::from_secs(1), ".tmp"));
        let busy = dir.0.join(ours("a.pdf", now - Duration::from_secs(2), ".tmp"));
        fs::create_dir(&folder).unwrap();
        for name in gone.iter().chain(&stay) {
            fs::write(dir.0.join(name), "x").unwrap();
        }
        let writer = File::create(&busy).unwrap();
        writer.lock().unwrap();

        remove_leftovers(&dir.doc(), now);
        assert!(gone.iter().all(|name| dir.0.join(name).exists()), "a save may still be using them");
        remove_leftovers(&dir.doc(), later);
        assert!(gone.iter().all(|name| !dir.0.join(name).exists()));
        assert!(stay.iter().all(|name| dir.0.join(name).exists()));
        assert!(folder.exists() && busy.exists() && dir.doc().exists());
        writer.unlock().unwrap();
        drop(writer);
        remove_leftovers(&dir.doc(), later);
        assert!(!busy.exists());
    }

    /// Like an antivirus or a sync client: lets others write the document, not move it.
    #[cfg(windows)]
    #[test]
    fn saves_a_document_that_cannot_be_moved() {
        use std::os::windows::fs::OpenOptionsExt;
        let dir = Dir::new();
        let other = OpenOptions::new().read(true).share_mode(1 | 2).open(dir.doc()).unwrap();
        let disk = faulty();
        save_on(&disk, &dir.doc(), b"new").unwrap();
        assert_eq!(disk.written.get(), 2, "the swap was expected to fail");
        drop(other);
        assert_eq!(fs::read(dir.doc()).unwrap(), b"new");
        assert_eq!(dir.names(), ["a.pdf"]);
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn a_document_that_forbids_deletion_leaves_nothing_behind() {
        let dir = Dir::new();
        assert!(std::process::Command::new("/bin/chmod").args(["+a", "everyone deny delete"]).arg(dir.doc()).status().unwrap().success());
        save(&dir.doc(), b"new").unwrap();
        assert_eq!(fs::read(dir.doc()).unwrap(), b"new");
        assert_eq!(dir.names(), ["a.pdf"]);
    }

    #[cfg(unix)]
    mod unix {
        use super::*;
        use std::os::unix::fs::{MetadataExt, PermissionsExt, symlink};

        #[test]
        fn keeps_permissions_and_extended_attributes() {
            let dir = Dir::new();
            fs::set_permissions(dir.doc(), fs::Permissions::from_mode(0o640)).unwrap();
            xattr::set(dir.doc(), "user.label", b"red").unwrap();
            save(&dir.doc(), b"new").unwrap();
            assert_eq!(fs::metadata(dir.doc()).unwrap().mode() & 0o777, 0o640);
            assert_eq!(xattr::get(dir.doc(), "user.label").unwrap().unwrap(), b"red");
        }

        #[test]
        fn keeps_a_symbolic_link() {
            let dir = Dir::new();
            fs::create_dir(dir.0.join("sub")).unwrap();
            let link = dir.0.join("sub/link.pdf");
            symlink("../a.pdf", &link).unwrap();
            save(&link, b"new").unwrap();
            assert_eq!(fs::read_link(&link).unwrap(), Path::new("../a.pdf"));
            assert_eq!(fs::read(dir.doc()).unwrap(), b"new");
        }

        #[test]
        fn keeps_the_other_names_of_the_file() {
            let dir = Dir::new();
            fs::hard_link(dir.doc(), dir.0.join("b.pdf")).unwrap();
            save(&dir.doc(), b"new").unwrap();
            assert_eq!(fs::read(dir.0.join("b.pdf")).unwrap(), b"new");
        }

        #[test]
        fn saves_where_new_files_are_not_allowed() {
            let dir = Dir::new();
            fs::set_permissions(&dir.0, fs::Permissions::from_mode(0o500)).unwrap();
            save(&dir.doc(), b"new").unwrap();
            assert_eq!(fs::read(dir.doc()).unwrap(), b"new");
            assert_eq!(dir.names(), ["a.pdf"]);
        }
    }
}
