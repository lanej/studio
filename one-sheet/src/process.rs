//! Bounded argv-only process execution. No command text is interpreted by a shell.
use anyhow::{Context, Result, bail};
use std::{
    io::{Read, Write},
    path::Path,
    process::{Command, Stdio},
    thread,
    time::Duration,
};
use wait_timeout::ChildExt;

pub fn run(
    program: &str,
    args: &[&str],
    input: Option<&[u8]>,
    cwd: Option<&Path>,
) -> Result<Vec<u8>> {
    let mut command = Command::new(program);
    command
        .args(args)
        .env("GIT_TERMINAL_PROMPT", "0")
        .env("GIT_PAGER", "cat")
        .stdin(if input.is_some() {
            Stdio::piped()
        } else {
            Stdio::null()
        })
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        command.process_group(0);
    }
    if let Some(cwd) = cwd {
        command.current_dir(cwd);
    }
    let mut child = command
        .spawn()
        .with_context(|| format!("Could not start {program}"))?;
    let stdout = child.stdout.take().expect("piped stdout");
    let stderr = child.stderr.take().expect("piped stderr");
    // Drain both pipes concurrently and reject excessive output.
    fn drain(mut pipe: impl Read) -> std::io::Result<Vec<u8>> {
        let mut output = Vec::new();
        let mut block = [0; 8192];
        loop {
            let n = pipe.read(&mut block)?;
            if n == 0 {
                break;
            }
            if output.len() + n <= 64_000_000 {
                output.extend_from_slice(&block[..n]);
            } else {
                return Err(std::io::Error::other("command output exceeds 64 MB"));
            }
        }
        Ok(output)
    }
    let out = thread::spawn(move || drain(stdout));
    let err = thread::spawn(move || drain(stderr));
    let writer = input.map(|data| {
        let data = data.to_vec();
        let mut stdin = child.stdin.take().expect("piped stdin");
        thread::spawn(move || stdin.write_all(&data))
    });
    let status = child.wait_timeout(Duration::from_secs(180));
    let timed_out = !matches!(status, Ok(Some(_)));
    // Helpers inherit this private process group. Terminate leftovers before joining
    // pipe readers so a hung credential helper cannot keep the deadline open.
    #[cfg(unix)]
    unsafe {
        libc::kill(-(child.id() as libc::pid_t), libc::SIGKILL);
    }
    if timed_out {
        let _ = child.kill();
        let _ = child.wait();
    }
    let output = out.join();
    let error = err.join();
    if let Some(writer) = writer {
        let result = writer
            .join()
            .map_err(|_| anyhow::anyhow!("stdin writer failed"))?;
        if !timed_out {
            result?;
        }
    }
    if timed_out {
        bail!("{program} did not complete within the command deadline");
    }
    let output = output.map_err(|_| anyhow::anyhow!("stdout reader failed"))??;
    let error = error.map_err(|_| anyhow::anyhow!("stderr reader failed"))??;
    if !status?.expect("completed status").success() {
        bail!(
            "{program} failed: {}",
            String::from_utf8_lossy(&error).trim()
        );
    }
    Ok(output)
}

pub fn text(program: &str, args: &[&str], input: Option<&[u8]>) -> Result<String> {
    String::from_utf8(run(program, args, input, None)?).context("Command output is not UTF-8")
}
