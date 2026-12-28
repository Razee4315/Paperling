//! One-time Store import. Retain the identity of databases across retries,
//! but refresh the individual file list after each failed attempt. LevelDB
//! rotates numbered logs and tables as WebView2 finishes closing.

use super::{databases, plain_metadata, profile_directory};
use std::collections::{BTreeMap, BTreeSet};
use std::fs::File;
use std::io::{self, Read};
use std::path::{Path, PathBuf};
use std::time::SystemTime;

#[derive(Debug, Eq, PartialEq, Ord, PartialOrd)]
pub(super) enum Content {
    Records(PathBuf),
    Blobs(PathBuf),
    Current(PathBuf),
    Manifest(PathBuf),
    File(PathBuf),
    Nonempty(PathBuf),
}

pub(super) type Required = BTreeSet<Content>;

#[derive(Eq, PartialEq)]
enum Entry {
    Directory,
    File(u64, SystemTime),
}

pub(super) struct Inventory {
    entries: BTreeMap<PathBuf, Entry>,
    pub(super) required: Required,
}

fn changed() -> io::Error {
    io::Error::new(io::ErrorKind::Interrupted, "Profile changed during import")
}

// A bucket or table may rotate between directory enumeration and open.
fn source_error(error: io::Error) -> io::Error {
    if error.kind() == io::ErrorKind::NotFound {
        changed()
    } else {
        error
    }
}

fn numbered(name: &str) -> bool {
    !name.is_empty() && name.bytes().all(|c| c.is_ascii_digit())
}

fn content(path: &Path, len: u64) -> Option<Content> {
    let dir = path.parent()?;
    let name = path.file_name()?.to_str().unwrap_or_default();
    let mut parts = path.components();
    let database = parts.next()?.as_os_str();
    let origin = parts.next()?.as_os_str();
    let subdir = origin.to_str().unwrap_or_default();
    let indexed = database == "IndexedDB";
    if indexed && subdir.ends_with(".indexeddb.blob") && parts.next().is_some() {
        // Individual buckets may be collected. Preserve the origin.
        return (len > 0).then(|| Content::Blobs(Path::new(database).join(origin)));
    }
    if dir.components().count() == 2
        && ((database == "Local Storage" && subdir == "leveldb")
            || (indexed && subdir.ends_with(".indexeddb.leveldb")))
    {
        if matches!(name, "LOG" | "LOG.old") || (name == "LOCK" && len == 0) {
            return None;
        }
        if name
            .split_once('.')
            .is_some_and(|(stem, ext)| numbered(stem) && matches!(ext, "log" | "ldb" | "sst"))
        {
            return (len > 0).then(|| Content::Records(dir.to_owned()));
        }
        if name.strip_suffix(".dbtmp").is_some_and(numbered) {
            return None;
        }
        if name == "CURRENT" {
            return Some(Content::Current(dir.to_owned()));
        }
        if name.strip_prefix("MANIFEST-").is_some_and(numbered) {
            return Some(Content::Manifest(dir.to_owned()));
        }
    }
    // Never choose an older website copy over unfamiliar legacy data.
    Some(Content::File(path.to_owned()))
}

fn inspect(path: &Path) -> io::Result<Entry> {
    let meta = plain_metadata(path)?.ok_or_else(changed)?;
    if meta.is_dir() {
        Ok(Entry::Directory)
    } else {
        Ok(Entry::File(meta.len(), meta.modified()?))
    }
}

impl Inventory {
    pub(super) fn read(default: &Path, expected: &[&str]) -> io::Result<Self> {
        if !profile_directory(default)? || databases(default)? != expected {
            return Err(changed());
        }
        let mut inventory = Self {
            entries: BTreeMap::new(),
            required: Required::new(),
        };
        for database in expected {
            inventory.visit(default, Path::new(database))?;
        }
        Ok(inventory)
    }

    fn visit(&mut self, default: &Path, relative: &Path) -> io::Result<()> {
        let path = default.join(relative);
        let entry = inspect(&path)?;
        match entry {
            Entry::Directory => {
                for child in std::fs::read_dir(&path).map_err(source_error)? {
                    self.visit(
                        default,
                        &relative.join(child.map_err(source_error)?.file_name()),
                    )?;
                }
            }
            Entry::File(len, _) => {
                if let Some(data) = content(relative, len) {
                    if len > 0 && matches!(data, Content::File(_)) {
                        self.required.insert(Content::Nonempty(relative.to_owned()));
                    }
                    self.required.insert(data);
                }
            }
        }
        self.entries.insert(relative.to_owned(), entry);
        Ok(())
    }

    // CURRENT is a single newline-terminated, relative manifest name.
    // Check only recognized LevelDB directories, and never follow a path
    // from the file. A stable listing can still describe a torn rotation.
    fn validate_manifests(&self, target: &Path) -> io::Result<()> {
        for item in &self.required {
            let dir = match item {
                Content::Current(dir) => dir,
                Content::Records(dir) => {
                    if !self.required.contains(&Content::Current(dir.clone())) {
                        return Err(changed());
                    }
                    continue;
                }
                _ => continue,
            };
            let mut current = String::new();
            File::open(target.join(dir).join("CURRENT"))?
                .take(129)
                .read_to_string(&mut current)?;
            let name = current.strip_suffix('\n').ok_or_else(changed)?;
            if current.len() > 128
                || !name.strip_prefix("MANIFEST-").is_some_and(numbered)
                || !matches!(self.entries.get(&dir.join(name)), Some(Entry::File(1.., _)))
            {
                return Err(changed());
            }
        }
        Ok(())
    }

    pub(super) fn copy_to(
        &self,
        default: &Path,
        target: &Path,
        expected: &[&str],
        required: &Required,
    ) -> io::Result<bool> {
        if !required.is_subset(&self.required) {
            return Err(changed());
        }
        std::fs::create_dir_all(target)?;
        // Paths sort before their descendants. Never merge into a file
        // or directory already present in the private staging area.
        for (relative, entry) in &self.entries {
            let from = default.join(relative);
            let to = target.join(relative);
            if inspect(&from)? != *entry {
                return Err(changed());
            }
            match entry {
                Entry::Directory => std::fs::create_dir(to)?,
                Entry::File(len, _) => {
                    let mut input = File::open(from)
                        .map_err(source_error)?
                        .take(len.saturating_add(1));
                    let mut output = File::create_new(to)?;
                    if io::copy(&mut input, &mut output)? != *len {
                        return Err(changed());
                    }
                    output.sync_all()?;
                }
            }
        }
        self.validate_manifests(target)?;
        if Self::read(default, expected)?.entries != self.entries {
            return Err(changed());
        }
        // Only actual log or table records in the settings database can
        // qualify for pairing with a key. JS checks the binding separately.
        Ok(self.required.contains(&Content::Records(
            PathBuf::from("Local Storage").join("leveldb"),
        )))
    }
}
