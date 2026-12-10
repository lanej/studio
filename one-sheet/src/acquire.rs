//! Immutable Git acquisition through gh authentication and a locked bare cache.
use crate::{
    model::{Acquired, Diagnostic, Provenance},
    process,
};
use anyhow::{Context, Result, ensure};
use fs2::FileExt;
use serde::Deserialize;
use std::{
    collections::{BTreeMap, BTreeSet},
    fs::{self, OpenOptions},
    path::Path,
};

pub fn parse_pr(url: &str) -> Result<(String, u64)> {
    let invalid = || anyhow::anyhow!("Expected https://github.com/OWNER/REPO/pull/NUMBER");
    let path = url
        .strip_prefix("https://github.com/")
        .ok_or_else(invalid)?;
    let path = path.strip_suffix('/').unwrap_or(path);
    let parts: Vec<_> = path.split('/').collect();
    ensure!(
        parts.len() == 4 && parts[2] == "pull",
        "Expected https://github.com/OWNER/REPO/pull/NUMBER"
    );
    for part in &parts[..2] {
        ensure!(
            !part.is_empty()
                && *part != "."
                && *part != ".."
                && part
                    .bytes()
                    .all(|c| c.is_ascii_alphanumeric() || b"_.-".contains(&c)),
            "Invalid repository name"
        );
    }
    ensure!(
        parts[3].bytes().all(|b| b.is_ascii_digit()) && !parts[3].starts_with('0'),
        "Invalid PR number"
    );
    Ok((
        format!("{}/{}", parts[0], parts[1]),
        parts[3].parse().context("Invalid PR number")?,
    ))
}
fn valid_sha(sha: &str) -> bool {
    sha.len() == 40
        && sha
            .bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}
#[derive(Deserialize)]
pub(crate) struct Metadata {
    pub title: String,
    pub url: String,
    #[serde(rename = "baseRefOid")]
    pub base: String,
    #[serde(rename = "headRefOid")]
    pub head: String,
}
pub(crate) fn metadata(repository: &str, number: u64) -> Result<Metadata> {
    let raw = process::run(
        "gh",
        &[
            "pr",
            "view",
            &number.to_string(),
            "--repo",
            repository,
            "--json",
            "title,url,baseRefOid,headRefOid",
        ],
        None,
        None,
    )?;
    let result: Metadata = serde_json::from_slice(&raw).context("Invalid PR metadata")?;
    ensure!(
        valid_sha(&result.base) && valid_sha(&result.head),
        "Invalid commit SHA from GitHub"
    );
    ensure!(
        parse_pr(&result.url)? == (repository.into(), number),
        "GitHub PR identity disagrees with request"
    );
    Ok(result)
}
fn git(repo: &Path, args: &[&str], input: Option<&[u8]>) -> Result<Vec<u8>> {
    let path = repo.to_str().context("Cache path is not UTF-8")?;
    let mut argv = vec!["--literal-pathspecs", "--git-dir", path];
    argv.extend_from_slice(args);
    process::run("git", &argv, input, None)
}

fn cache_root() -> Result<std::path::PathBuf> {
    let root = if let Some(root) = std::env::var_os("XDG_CACHE_HOME") {
        std::path::PathBuf::from(root)
    } else {
        std::path::PathBuf::from(
            std::env::var_os("HOME").context("Set XDG_CACHE_HOME or HOME for the Git cache")?,
        )
        .join(".cache")
    };
    // Keep the existing cache namespace so saved analyses can still read captured source.
    Ok(root.join("pr-flow/repos"))
}

/// Read only the captured object from the existing canonical cache; never fetch.
pub fn cached_source(repository: &str, sha: &str, path: &str) -> Result<String> {
    ensure!(
        parse_pr(&format!("https://github.com/{repository}/pull/1"))?.0 == repository,
        "Invalid repository"
    );
    ensure!(valid_sha(sha), "Invalid captured revision");
    let repo = cache_root()?.join(repository);
    ensure!(repo.is_dir(), "Captured Git cache no longer exists");
    let listing = git(
        &repo,
        &["ls-tree", "-lz", "--full-tree", sha, "--", path],
        None,
    )?;
    let mut found = None;
    for entry in listing.split(|b| *b == 0).filter(|e| !e.is_empty()) {
        let tab = entry
            .iter()
            .position(|b| *b == b'\t')
            .context("Invalid Git tree entry")?;
        if &entry[tab + 1..] != path.as_bytes() {
            continue;
        }
        let fields: Vec<_> = std::str::from_utf8(&entry[..tab])?
            .split_whitespace()
            .collect();
        ensure!(
            fields.len() == 4 && fields[1] == "blob" && ["100644", "100755"].contains(&fields[0]),
            "Captured source is not a regular blob"
        );
        ensure!(
            fields[3].parse::<usize>()? <= 1_000_000,
            "Captured source exceeds the file size limit"
        );
        ensure!(found.is_none(), "Ambiguous Git source entry");
        found = Some(fields[2].to_owned());
    }
    let oid = found.context("Source path is absent from the captured tree")?;
    decode(path, &git(&repo, &["cat-file", "blob", &oid], None)?)
}
fn warn(path: String, message: impl Into<String>) -> Diagnostic {
    Diagnostic {
        path,
        line: 1,
        message: message.into(),
        revision: None,
    }
}

fn decode(path: &str, raw: &[u8]) -> Result<String> {
    if !path.ends_with(".py") {
        return Ok(std::str::from_utf8(raw)?.into());
    }
    let bom = raw.starts_with(b"\xef\xbb\xbf");
    let raw = if bom { &raw[3..] } else { raw };
    let mut encoding = "utf-8".to_owned();
    for line in raw.split(|b| *b == b'\n').take(2) {
        let line = String::from_utf8_lossy(line);
        if !line.trim_start().starts_with('#') {
            if !line.trim().is_empty() {
                break;
            }
            continue;
        }
        if let Some(index) = line.find("coding") {
            let rest = &line[index + 6..];
            if let Some(rest) = rest.strip_prefix(':').or_else(|| rest.strip_prefix('=')) {
                let label: String = rest
                    .trim_start()
                    .chars()
                    .take_while(|c| c.is_ascii_alphanumeric() || "-_.".contains(*c))
                    .collect();
                if !label.is_empty() {
                    encoding = label.to_ascii_lowercase().replace('_', "-");
                    break;
                }
            }
        }
    }
    ensure!(
        !bom || ["utf-8", "utf8"].contains(&encoding.as_str()),
        "UTF-8 BOM disagrees with encoding cookie"
    );
    let compact_encoding: String = encoding
        .chars()
        .filter(|c| c.is_ascii_alphanumeric())
        .collect();
    if [
        "latin",
        "latin1",
        "iso88591",
        "isolatin1",
        "l1",
        "cp819",
        "ibm819",
    ]
    .contains(&compact_encoding.as_str())
    {
        return Ok(raw.iter().map(|b| char::from(*b)).collect());
    }
    if ["ascii", "us-ascii"].contains(&encoding.as_str()) {
        ensure!(raw.is_ascii(), "Non-ASCII byte in ASCII source");
        return Ok(std::str::from_utf8(raw)?.into());
    }
    if ["utf-8", "utf8"].contains(&encoding.as_str()) {
        return Ok(std::str::from_utf8(raw)?.into());
    }
    let codec =
        encoding_rs::Encoding::for_label(encoding.as_bytes()).context("Unknown source encoding")?;
    let (text, errors) = codec.decode_without_bom_handling(raw);
    ensure!(!errors, "Invalid bytes for declared source encoding");
    Ok(text.into_owned())
}

pub fn read_snapshot(
    repo: &Path,
    sha: &str,
    include_tests: bool,
) -> Result<(BTreeMap<String, String>, Vec<Diagnostic>)> {
    read_snapshot_cached(repo, sha, include_tests, &mut BTreeMap::new())
}
fn read_snapshot_cached(
    repo: &Path,
    sha: &str,
    include_tests: bool,
    cache: &mut BTreeMap<String, Vec<u8>>,
) -> Result<(BTreeMap<String, String>, Vec<Diagnostic>)> {
    ensure!(valid_sha(sha), "Invalid snapshot SHA");
    let listing = git(repo, &["ls-tree", "-rlz", "--full-tree", sha], None)?;
    let mut diagnostics = Vec::new();
    let mut selected = Vec::new();
    let mut bytes = 0_u64;
    for record in listing.split(|b| *b == 0).filter(|s| !s.is_empty()) {
        let tab = record
            .iter()
            .position(|b| *b == b'\t')
            .context("Invalid Git tree entry")?;
        let path = match std::str::from_utf8(&record[tab + 1..]) {
            Ok(p) => p.to_owned(),
            Err(_) => {
                diagnostics.push(warn(
                    String::from_utf8_lossy(&record[tab + 1..]).into_owned(),
                    "Skipped path that is not UTF-8.",
                ));
                continue;
            }
        };
        if ![".py", ".go", ".rs", ".ts", ".tsx"]
            .iter()
            .any(|ext| path.ends_with(ext))
        {
            continue;
        }
        let meta: Vec<_> = std::str::from_utf8(&record[..tab])?
            .split_whitespace()
            .collect();
        ensure!(meta.len() == 4, "Invalid Git tree metadata");
        let parts: Vec<_> = path.split('/').collect();
        let reason = if meta[1] != "blob" || !["100644", "100755"].contains(&meta[0]) {
            Some("Skipped non-regular source file.")
        } else if parts
            .iter()
            .any(|p| [".venv", "venv", "node_modules", "vendor", ".worktrees"].contains(p))
        {
            Some("Skipped dependency/worktree directory.")
        } else if !include_tests
            && (parts
                .iter()
                .any(|p| ["tests", "test", "__tests__"].contains(p))
                || parts.last().is_some_and(|p| p.starts_with("test_"))
                || path.ends_with("_test.go")
                || [".test.ts", ".test.tsx", ".spec.ts", ".spec.tsx"]
                    .iter()
                    .any(|suffix| path.ends_with(suffix)))
        {
            Some("Test source excluded; use --include-tests to analyze.")
        } else if meta[3].parse::<u64>()? > 1_000_000 {
            Some("Source exceeds 1 MB analysis limit.")
        } else {
            None
        };
        if let Some(reason) = reason {
            diagnostics.push(warn(path, reason));
            continue;
        }
        bytes += meta[3].parse::<u64>()?;
        ensure!(
            bytes <= 20_000_000,
            "Repository source exceeds 20 MB; no partial report was generated."
        );
        selected.push((path, meta[2].to_owned(), meta[3].parse::<usize>()?));
    }
    let missing: BTreeSet<_> = selected
        .iter()
        .map(|(_, oid, _)| oid.clone())
        .filter(|oid| !cache.contains_key(oid))
        .collect();
    if !missing.is_empty() {
        let input = missing.iter().map(|s| format!("{s}\n")).collect::<String>();
        let output = git(repo, &["cat-file", "--batch"], Some(input.as_bytes()))?;
        let mut offset = 0;
        for expected in missing {
            let end = output[offset..]
                .iter()
                .position(|b| *b == b'\n')
                .context("Truncated Git blob header")?
                + offset;
            let header: Vec<_> = std::str::from_utf8(&output[offset..end])?
                .split_whitespace()
                .collect();
            ensure!(
                header.len() == 3 && header[0] == expected && header[1] == "blob",
                "Unexpected Git blob response"
            );
            let size: usize = header[2].parse()?;
            offset = end + 1;
            ensure!(
                size <= 1_000_000
                    && output.len().saturating_sub(offset) > size
                    && output[offset + size] == b'\n',
                "Truncated Git blob body"
            );
            cache.insert(expected, output[offset..offset + size].to_vec());
            offset += size + 1;
        }
        ensure!(offset == output.len(), "Trailing Git batch output");
    }
    let mut files = BTreeMap::new();
    for (path, oid, size) in selected {
        let raw = &cache[&oid];
        ensure!(raw.len() == size, "Git blob size changed");
        match decode(&path, raw) {
            Ok(text) => {
                files.insert(path, text);
            }
            Err(error) => diagnostics.push(warn(path, format!("Source decode failed: {error}"))),
        }
    }
    Ok((files, diagnostics))
}

pub fn acquire(url: &str, include_tests: bool) -> Result<Acquired> {
    let (repository, number) = parse_pr(url)?;
    let metadata = metadata(&repository, number)?;
    let root = cache_root()?;
    let directory = root.join(&repository);
    fs::create_dir_all(directory.parent().context("Invalid cache directory")?)?;
    let mut lock_path = directory.as_os_str().to_owned();
    lock_path.push(".lock");
    let lock = OpenOptions::new()
        .create(true)
        .truncate(false)
        .read(true)
        .write(true)
        .open(lock_path)?;
    lock.lock_exclusive()?;
    if !directory.exists() {
        process::run(
            "git",
            &[
                "init",
                "--bare",
                directory.to_str().context("Cache path is not UTF-8")?,
            ],
            None,
            None,
        )?;
    }
    git(
        &directory,
        &[
            "-c",
            "credential.helper=",
            "-c",
            "credential.helper=!gh auth git-credential",
            "fetch",
            "--no-tags",
            &format!("https://github.com/{repository}.git"),
            &metadata.base,
            &metadata.head,
        ],
        None,
    )?;
    let merge_base = String::from_utf8(git(
        &directory,
        &["merge-base", &metadata.base, &metadata.head],
        None,
    )?)?
    .trim()
    .to_owned();
    ensure!(valid_sha(&merge_base), "Invalid merge base SHA");
    let diff = git(
        &directory,
        &[
            "diff",
            "--name-status",
            "-z",
            "-M",
            &merge_base,
            &metadata.head,
        ],
        None,
    )?;
    let records: Vec<_> = diff.split(|b| *b == 0).filter(|s| !s.is_empty()).collect();
    let mut changed = BTreeSet::new();
    let mut renames = BTreeMap::new();
    let mut i = 0;
    while i < records.len() {
        let status = records[i];
        i += 1;
        let count = if status.starts_with(b"R") || status.starts_with(b"C") {
            2
        } else {
            1
        };
        ensure!(i + count <= records.len(), "Invalid Git diff record");
        let paths: Vec<_> = records[i..i + count]
            .iter()
            .map(|p| std::str::from_utf8(p))
            .collect();
        if paths.iter().all(|p| p.is_ok()) {
            for p in &paths {
                changed.insert(p.as_ref().unwrap().to_string());
            }
            if status.starts_with(b"R") {
                renames.insert(
                    paths[0].as_ref().unwrap().to_string(),
                    paths[1].as_ref().unwrap().to_string(),
                );
            }
        }
        i += count;
    }
    let mut cache = BTreeMap::new();
    let (before, before_diagnostics) =
        read_snapshot_cached(&directory, &merge_base, include_tests, &mut cache)?;
    let (after, after_diagnostics) =
        read_snapshot_cached(&directory, &metadata.head, include_tests, &mut cache)?;
    let diagnostics = [("before", before_diagnostics), ("after", after_diagnostics)]
        .into_iter()
        .flat_map(|(revision, items)| {
            items.into_iter().map(move |mut item| {
                item.revision = Some(revision.into());
                item
            })
        })
        .collect();
    Ok(Acquired {
        provenance: Provenance {
            url: metadata.url,
            title: metadata.title,
            repository,
            number,
            base_sha: metadata.base,
            head_sha: metadata.head,
            merge_base_sha: merge_base,
            include_tests,
            changed_paths: changed.into_iter().collect(),
        },
        before,
        after,
        renames,
        diagnostics,
    })
}
