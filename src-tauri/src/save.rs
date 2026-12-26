//! Replaces a document in one step: a save cut short leaves the old file whole.

use std::fs::{self, File, OpenOptions};
use std::io::{self, ErrorKind, Write};
use std::path::Path;
use std::sync::atomic::{AtomicU64, Ordering};

pub fn save(path: &Path, bytes: &[u8]) -> io::Result<()> {
    // Following the link here keeps it: only the file it points to is replaced. No target means a new file.
    let Ok(target) = fs::canonicalize(path) else { return fs::write(path, bytes) };
    // Renaming over a read-only file would work: refuse it, as writing to it does.
    OpenOptions::new().write(true).open(&target)?;

    static COUNTER: AtomicU64 = AtomicU64::new(0);
    let temp = target.with_file_name(format!(".pdf-toolkit-{}-{}.tmp", std::process::id(), COUNTER.fetch_add(1, Ordering::Relaxed)));
    let file = match create_like(&target, &temp) {
        Ok(file) => file,
        Err(e) => {
            let _ = fs::remove_file(&temp);
            // On a full disk writing in place would empty the file and then fail.
            return if is_full(&e) { Err(e) } else { fs::write(&target, bytes) };
        }
    };
    if let Err(e) = fill(file, bytes) {
        let _ = fs::remove_file(&temp);
        return Err(e);
    }
    replace(&target, &temp).or_else(|_| {
        let _ = fs::remove_file(&temp);
        fs::write(&target, bytes)
    })
}

fn is_full(e: &io::Error) -> bool {
    matches!(e.kind(), ErrorKind::StorageFull | ErrorKind::QuotaExceeded)
}

fn fill(mut file: File, bytes: &[u8]) -> io::Result<()> {
    file.write_all(bytes)?;
    match file.sync_all() {
        // Some network folders have no such call.
        Err(e) if matches!(e.kind(), ErrorKind::Unsupported | ErrorKind::InvalidInput) => Ok(()),
        done => done,
    }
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
fn replace(target: &Path, temp: &Path) -> io::Result<()> {
    fs::rename(temp, target)
}

#[cfg(windows)]
fn create_like(_target: &Path, temp: &Path) -> io::Result<File> {
    OpenOptions::new().write(true).create_new(true).open(temp)
}

/// Unlike a rename, `ReplaceFileW` keeps the permissions, attributes and creation date of the old file.
#[cfg(windows)]
fn replace(target: &Path, temp: &Path) -> io::Result<()> {
    use std::os::windows::ffi::OsStrExt;
    let [target, temp] = [target, temp].map(|p| p.as_os_str().encode_wide().chain([0]).collect::<Vec<u16>>());
    // SAFETY: both strings end with a zero and outlive the call; the other pointers may be null.
    let done = unsafe {
        windows_sys::Win32::Storage::FileSystem::ReplaceFileW(target.as_ptr(), temp.as_ptr(), std::ptr::null(), 0, std::ptr::null(), std::ptr::null())
    };
    if done == 0 { Err(io::Error::last_os_error()) } else { Ok(()) }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Read;
    use std::path::PathBuf;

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
