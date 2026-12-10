//! Backtick code spans are the only inline markup; callers keep ordinary strings.
#[derive(Debug)]
pub(super) struct Span {
    pub text: String,
    pub code: bool,
}

pub(super) fn spans(text: &str) -> Vec<Span> {
    let bytes = text.as_bytes();
    let mut result = Vec::new();
    let mut plain = String::new();
    let mut at = 0;
    while at < bytes.len() {
        if bytes[at] == b'\\' && bytes.get(at + 1) == Some(&b'`') {
            plain.push('`');
            at += 2;
            continue;
        }
        if bytes[at] == b'`' {
            let end = at + bytes[at..].iter().take_while(|&&b| b == b'`').count();
            let length = end - at;
            let mut search = end;
            let mut closing = None;
            while search < bytes.len() {
                if bytes[search] == b'`' {
                    let run_end =
                        search + bytes[search..].iter().take_while(|&&b| b == b'`').count();
                    if run_end - search == length {
                        closing = Some((search, run_end));
                        break;
                    }
                    search = run_end;
                } else {
                    search += 1;
                }
            }
            if let Some((start, close)) = closing {
                if !plain.is_empty() {
                    result.push(Span {
                        text: std::mem::take(&mut plain),
                        code: false,
                    });
                }
                let mut code = text[end..start].replace("\r\n", " ").replace('\n', " ");
                if code.starts_with(' ') && code.ends_with(' ') && code.chars().any(|c| c != ' ') {
                    code = code[1..code.len() - 1].to_owned();
                }
                result.push(Span {
                    text: code,
                    code: true,
                });
                at = close;
                continue;
            }
            plain.push_str(&text[at..end]);
            at = end;
        } else {
            let ch = text[at..].chars().next().expect("character boundary");
            plain.push(ch);
            at += ch.len_utf8();
        }
    }
    if !plain.is_empty() {
        result.push(Span {
            text: plain,
            code: false,
        });
    }
    result
}

pub(super) fn plain(text: &str) -> String {
    spans(text).into_iter().map(|s| s.text).collect()
}
pub(super) fn has_code(text: &str) -> bool {
    text.contains('`') && spans(text).iter().any(|s| s.code)
}

/// Serialize a code token so wrapping cannot lose its delimiters or internal spaces.
fn code_token(text: &str) -> String {
    let length = text.split(|c| c != '`').map(str::len).max().unwrap_or(0) + 1;
    let delimiter = "`".repeat(length);
    let pad = if text.starts_with('`')
        || text.ends_with('`')
        || text.starts_with(' ') && text.ends_with(' ') && text.chars().any(|c| c != ' ')
    {
        " "
    } else {
        ""
    };
    format!("{delimiter}{pad}{text}{pad}{delimiter}")
}

/// None is an explicit prose line break; code spans remain indivisible tokens.
pub(super) fn words(text: &str) -> Vec<Option<String>> {
    let mut result = Vec::new();
    let mut word = String::new();
    for span in spans(text) {
        if span.code {
            word.push_str(&code_token(&span.text));
            continue;
        }
        for ch in span.text.chars() {
            if ch.is_whitespace() {
                if !word.is_empty() {
                    result.push(Some(std::mem::take(&mut word)));
                }
                if ch == '\n' {
                    result.push(None);
                }
            } else {
                if ch == '`' {
                    word.push('\\');
                }
                word.push(ch);
            }
        }
    }
    if !word.is_empty() {
        result.push(Some(word));
    }
    result
}
