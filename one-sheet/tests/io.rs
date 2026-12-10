use one_sheet::acquire::read_snapshot;
use std::{fs, process::Command};

fn git(repo: &std::path::Path, args: &[&str]) -> String {
    let result = Command::new("git")
        .arg("-C")
        .arg(repo)
        .args(args)
        .output()
        .unwrap();
    assert!(
        result.status.success(),
        "{}",
        String::from_utf8_lossy(&result.stderr)
    );
    String::from_utf8(result.stdout).unwrap().trim().into()
}

#[test]
fn git_snapshot_reads_regular_sources_and_exposes_omissions() {
    let temp = tempfile::tempdir().unwrap();
    let repo = temp.path();
    git(repo, &["init", "--quiet"]);
    fs::create_dir(repo.join("tests")).unwrap();
    fs::create_dir(repo.join("vendor")).unwrap();
    fs::write(
        repo.join("main.py"),
        b"# coding: latin-1\nname = '\x80\xe9'\n",
    )
    .unwrap();
    fs::write(
        repo.join("duplicate.py"),
        b"# coding: latin-1\nname = '\x80\xe9'\n",
    )
    .unwrap();
    fs::write(repo.join("main.go"), "package main\n").unwrap();
    fs::write(
        repo.join("types.ts"),
        "export interface Props { name: string }\n",
    )
    .unwrap();
    fs::write(
        repo.join("view.tsx"),
        "export const View = () => <div />;\n",
    )
    .unwrap();
    fs::write(repo.join("view.test.tsx"), "const fixture = <div />;\n").unwrap();
    fs::write(repo.join("tests/test_main.py"), "assert True\n").unwrap();
    fs::write(repo.join("vendor/lib.rs"), "fn vendored() {}\n").unwrap();
    fs::write(repo.join("broken.rs"), b"\xff").unwrap();
    fs::write(repo.join("large.py"), vec![b' '; 1_000_001]).unwrap();
    fs::write(repo.join("unused.jinja"), "{{ x }}").unwrap();
    #[cfg(unix)]
    std::os::unix::fs::symlink("main.py", repo.join("link.py")).unwrap();
    git(repo, &["add", "."]);
    git(
        repo,
        &[
            "-c",
            "user.name=Test",
            "-c",
            "user.email=test@example.invalid",
            "commit",
            "--quiet",
            "-m",
            "fixture",
        ],
    );
    let sha = git(repo, &["rev-parse", "HEAD"]);
    let (files, diagnostics) = read_snapshot(&repo.join(".git"), &sha, false).unwrap();
    assert_eq!(files.len(), 5);
    assert!(files.contains_key("types.ts") && files.contains_key("view.tsx"));
    assert!(!files.contains_key("view.test.tsx"));
    let (with_tests, _) = read_snapshot(&repo.join(".git"), &sha, true).unwrap();
    assert!(with_tests.contains_key("view.test.tsx"));
    assert_eq!(files["main.py"], "# coding: latin-1\nname = '\u{80}é'\n");
    assert_eq!(files["main.py"], files["duplicate.py"]);
    assert!(
        diagnostics
            .iter()
            .any(|d| d.path == "tests/test_main.py" && d.message.contains("excluded"))
    );
    assert!(diagnostics.iter().any(|d| d.path == "vendor/lib.rs"));
    assert!(
        diagnostics
            .iter()
            .any(|d| d.path == "broken.rs" && d.message.contains("decode"))
    );
    assert!(
        diagnostics
            .iter()
            .any(|d| d.path == "large.py" && d.message.contains("1 MB"))
    );
    #[cfg(unix)]
    assert!(
        diagnostics
            .iter()
            .any(|d| d.path == "link.py" && d.message.contains("non-regular"))
    );
}
