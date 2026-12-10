//! Edge labels keep HTTP method presentation separate from change-status color.
use super::{DiagramEdge, Fonts, inline, invalid, xml};
use anyhow::Result;
use serde_json::{Value, json};

#[derive(Clone)]
pub(super) struct Label {
    lines: Vec<(String, f64)>,
    pill: Option<Pill>,
    inline: bool,
    pub width: f64,
    pub height: f64,
}
#[derive(Clone)]
struct Pill {
    method: String,
    width: f64,
}
impl Pill {
    const HEIGHT: f64 = 24.;
    fn colors(&self) -> (&'static str, &'static str) {
        match self.method.as_str() {
            "GET" | "HEAD" => ("#1c2d41", "#79c0ff"),
            "POST" => ("#30243f", "#d2a8ff"),
            "PUT" => ("#382b1e", "#ffa657"),
            "PATCH" => ("#173238", "#76e3ea"),
            "DELETE" => ("#3c2428", "#ff7b72"),
            _ => ("#30363d", "#c9d1d9"),
        }
    }
}
impl Label {
    pub fn new(edge: &DiagramEdge, fonts: &Fonts, card_width: f64) -> Result<Self> {
        let text = edge.display_label();
        let mut available = card_width.min(150.) - 12.;
        if inline::has_code(&text) {
            let token = inline::words(&text)
                .into_iter()
                .flatten()
                .map(|word| fonts.measure(&word, 14., false))
                .collect::<Result<Vec<_>>>()?
                .into_iter()
                .fold(0_f64, f64::max);
            available = available.max(token).min(card_width - 12.);
        }
        let lines = if text.is_empty() {
            Vec::new()
        } else {
            fonts
                .wrap(&text, available, 14., false)?
                .into_iter()
                .map(|line| Ok((line.clone(), fonts.measure(&line, 14., false)?)))
                .collect::<Result<Vec<_>>>()?
        };
        let pill = edge
            .http_method
            .as_ref()
            .map(|method| -> Result<Pill> {
                let width = fonts.measure(method, 14., true)? + 14.;
                if width > card_width - 12. {
                    return Err(invalid("HTTP method pill cannot fit at readable size"));
                }
                Ok(Pill {
                    method: method.clone(),
                    width,
                })
            })
            .transpose()?;
        let inline = pill
            .as_ref()
            .is_some_and(|p| lines.len() == 1 && p.width + 8. + lines[0].1 <= available);
        let text_width = lines.iter().map(|(_, width)| *width).fold(0_f64, f64::max);
        let content_width = pill.as_ref().map_or(text_width, |p| {
            if inline {
                p.width + 8. + text_width
            } else {
                p.width.max(text_width)
            }
        });
        let content_height = pill.as_ref().map_or(lines.len() as f64 * 21., |_| {
            if inline || lines.is_empty() {
                Pill::HEIGHT
            } else {
                Pill::HEIGHT + 4. + lines.len() as f64 * 21.
            }
        });
        Ok(Self {
            lines,
            pill,
            inline,
            width: if content_width > 0. {
                content_width + 12.
            } else {
                0.
            },
            height: if content_height > 0. {
                content_height + 8.
            } else {
                0.
            },
        })
    }
    fn pill_position(&self, x: f64, y: f64, pill: &Pill) -> (f64, f64) {
        (
            if self.inline {
                x + 6.
            } else {
                x + (self.width - pill.width) / 2.
            },
            y + 4.,
        )
    }
    pub fn pill_metadata(&self, x: f64, y: f64) -> Option<Value> {
        self.pill.as_ref().map(|pill| {
            let (x, y) = self.pill_position(x, y, pill);
            let (background, color) = pill.colors();
            json!({"method":pill.method,"x":x,"y":y,"width":pill.width,"height":Pill::HEIGHT,"background":background,"color":color})
        })
    }
    pub fn draw(&self, fonts: &Fonts, x: f64, y: f64, source: Option<&str>) -> Result<String> {
        let mut out = format!(
            "<g data-edge-label=\"true\"><rect x=\"{x:.2}\" y=\"{y:.2}\" width=\"{:.2}\" height=\"{:.2}\" rx=\"3\" fill=\"#0d1117\"/>",
            self.width, self.height
        );
        if let Some(pill) = &self.pill {
            let (px, py) = self.pill_position(x, y, pill);
            let (background, color) = pill.colors();
            out += &format!(
                "<g data-http-method=\"{}\"><title>HTTP {}</title><rect x=\"{px:.2}\" y=\"{py:.2}\" width=\"{:.2}\" height=\"{}\" rx=\"5\" fill=\"{background}\"/>",
                xml(&pill.method),
                xml(&pill.method),
                pill.width,
                Pill::HEIGHT
            );
            out += &fonts.draw(&pill.method, px + 7., py + 17., 14., true, color)?;
            out += "</g>";
        }
        for (index, (line, width)) in self.lines.iter().enumerate() {
            let (px, py) = match &self.pill {
                Some(pill) if self.inline => (x + 6. + pill.width + 8., y + 21.),
                Some(_) => (
                    x + (self.width - width) / 2.,
                    y + 4. + Pill::HEIGHT + 4. + 15. + index as f64 * 21.,
                ),
                None => (x + (self.width - width) / 2., y + 18. + index as f64 * 21.),
            };
            out += &fonts.draw_with_source(line, (px, py), 14., false, "#c9d1d9", source)?;
        }
        Ok(out + "</g>")
    }
}
