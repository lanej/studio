use anyhow::Result;
use clap::{Parser, Subcommand, ValueEnum};
use one_sheet::{acquire, error, query, render, session, style};
use serde::de::DeserializeOwned;
use serde_json::{Value, json};
use std::io::Read;
use std::path::PathBuf;

#[derive(Parser)]
#[command(
    version,
    about = "Explore source-backed change evidence for an agent-authored explanation"
)]
struct Cli {
    #[command(subcommand)]
    command: Action,
}

#[derive(Subcommand)]
enum Action {
    /// Capture immutable PR revisions and their static analysis.
    Analyze {
        url: String,
        #[arg(long, default_value = "one-sheet-analysis")]
        output: PathBuf,
        #[arg(long)]
        include_tests: bool,
    },
    /// Page through declarations, relationships, or HTTP interaction candidates.
    Map {
        directory: PathBuf,
        #[arg(long, default_value = "nodes")]
        kind: String,
        #[arg(long, default_value_t = 0)]
        offset: usize,
        #[arg(long, default_value_t = 200)]
        limit: usize,
        #[arg(long)]
        path: Option<String>,
        #[arg(long)]
        symbol: Option<String>,
        #[arg(long, value_parser = ["added", "removed", "changed", "retained"])]
        status: Option<String>,
        #[arg(long)]
        verbose: bool,
    },
    /// Select a subgraph with a JSON request from a file or stdin (-).
    Focus {
        directory: PathBuf,
        #[arg(long)]
        request: String,
        #[arg(long)]
        verbose: bool,
    },
    /// Read source from one of the captured revisions.
    Source {
        directory: PathBuf,
        #[arg(long)]
        revision: String,
        #[arg(long)]
        path: String,
        #[arg(long, default_value_t = 1)]
        start_line: usize,
        #[arg(long, default_value_t = 80)]
        line_count: usize,
    },
    /// Render an agent-authored explanation as a dark SVG.
    Render {
        directory: PathBuf,
        #[arg(long)]
        request: String,
        #[arg(long)]
        output: PathBuf,
        #[arg(long, default_value_t = render::DEFAULT_WIDTH)]
        width: u32,
        #[arg(long, value_enum, default_value = "auto")]
        direction: render::RenderDirection,
    },
    /// Return diagram authoring guidance, with optional Mermaid compatibility.
    Style {
        #[arg(long, value_enum, default_value = "svg")]
        format: StyleFormat,
    },
}

#[derive(Clone, Copy, ValueEnum)]
enum StyleFormat {
    Svg,
    Mermaid,
}

fn read_request<T: DeserializeOwned>(path: &str, kind: &str) -> Result<T> {
    const MAX_REQUEST: u64 = 1_000_000;
    let reader: Box<dyn Read> = if path == "-" {
        Box::new(std::io::stdin())
    } else {
        Box::new(std::fs::File::open(path).map_err(|e| {
            error::failure(
                "invalid_request",
                format!("Cannot read {kind} request: {e}"),
            )
        })?)
    };
    let mut bytes = Vec::new();
    reader
        .take(MAX_REQUEST + 1)
        .read_to_end(&mut bytes)
        .map_err(|e| {
            error::failure(
                "invalid_request",
                format!("Cannot read {kind} request: {e}"),
            )
        })?;
    if bytes.len() as u64 > MAX_REQUEST {
        return Err(error::failure(
            "invalid_request",
            format!("{kind} request exceeds 1 MB"),
        ));
    }
    serde_json::from_slice(&bytes).map_err(|e| {
        error::failure(
            "invalid_request",
            format!("Invalid {kind} request JSON: {e}"),
        )
    })
}

fn execute(cli: Cli) -> Result<Value> {
    match cli.command {
        Action::Analyze {
            url,
            output,
            include_tests,
        } => {
            let analysis = session::create(acquire::acquire(&url, include_tests)?)?;
            session::save(&analysis, &output)?;
            Ok(session::overview(&analysis))
        }
        Action::Map {
            directory,
            kind,
            offset,
            limit,
            path,
            symbol,
            status,
            verbose,
        } => query::map(
            &session::load(&directory)?,
            &kind,
            offset,
            limit,
            query::MapOptions {
                path,
                symbol,
                status: status
                    .map(|s| serde_json::from_value(serde_json::Value::String(s)))
                    .transpose()?,
                verbose,
            },
        ),
        Action::Focus {
            directory,
            request,
            verbose,
        } => {
            let request = read_request(&request, "focus")?;
            query::focus(&session::load(&directory)?, request, verbose)
        }
        Action::Source {
            directory,
            revision,
            path,
            start_line,
            line_count,
        } => session::source(
            &session::load(&directory)?,
            &revision,
            &path,
            start_line,
            line_count,
        ),
        Action::Render {
            directory,
            request,
            output,
            width,
            direction,
        } => render::render(
            &session::load(&directory)?,
            read_request(&request, "diagram")?,
            &output,
            render::RenderOptions { width, direction },
        ),
        Action::Style { format } => Ok(match format {
            StyleFormat::Svg => style::guidance(),
            StyleFormat::Mermaid => style::mermaid_guidance(),
        }),
    }
}

fn report_error(error: anyhow::Error) -> std::process::ExitCode {
    let payload = if let Some(error) = error.downcast_ref::<error::QueryError>() {
        json!({"error": error})
    } else {
        json!({"error": {"code": "operation_failed", "message": format!("{error:#}")}})
    };
    eprintln!("{payload}");
    std::process::ExitCode::FAILURE
}

fn main() -> std::process::ExitCode {
    let cli = match Cli::try_parse() {
        Ok(cli) => cli,
        Err(error)
            if matches!(
                error.kind(),
                clap::error::ErrorKind::DisplayHelp | clap::error::ErrorKind::DisplayVersion
            ) =>
        {
            print!("{error}");
            return std::process::ExitCode::SUCCESS;
        }
        Err(error) => return report_error(error::failure("invalid_arguments", error.to_string())),
    };
    match execute(cli) {
        Ok(value) => {
            println!("{value}");
            std::process::ExitCode::SUCCESS
        }
        Err(error) => report_error(error),
    }
}
