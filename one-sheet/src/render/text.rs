//! Fixed-font shaping and outlines: layout and exported paths use identical axes.
use std::{cell::RefCell, collections::BTreeMap, fmt::Write};

use anyhow::{Context, Result};
use harfrust::{
    Buffer, Direction, Feature, GlyphId, ShapeOptions, ShaperFont, Tag,
    font::{
        Font,
        glyph::outline::{DrawMemory, DrawOptions, PathSink},
    },
};

use crate::error::{detailed, failure};

const DATA: &[u8] = include_bytes!("../../assets/fonts/MonaSansVF.ttf");

pub struct Fonts {
    font: Font,
    mono: Font,
    // Candidate layouts reuse labels, words and line prefixes. Cache successful
    // measurements only; the fixed font and axes make these values immutable.
    measurements: RefCell<BTreeMap<(String, u64, bool, bool), f64>>,
    inline_highlights: RefCell<BTreeMap<(Option<String>, String), super::highlight::Highlighted>>,
}

enum Paint<'a> {
    Solid(&'a str),
    Syntax(&'a [super::highlight::Span]),
}
impl Paint<'_> {
    fn color(&self, byte: usize) -> &str {
        match self {
            Self::Solid(color) => color,
            Self::Syntax(spans) => spans
                .iter()
                .find(|span| span.start <= byte && byte < span.end)
                .map_or(super::highlight::PLAIN, |span| span.color),
        }
    }
}
impl<'a> From<&'a str> for Paint<'a> {
    fn from(color: &'a str) -> Self {
        Self::Solid(color)
    }
}

struct Shaped {
    buffer: Buffer,
    font: Font,
    scale: f64,
}

impl Fonts {
    pub fn new() -> Result<Self> {
        Ok(Self {
            font: Font::new(DATA, 0).context("bundled Mona Sans is invalid")?,
            mono: Font::new(
                include_bytes!("../../assets/fonts/MonaspaceNeonFrozen-Regular.ttf").as_slice(),
                0,
            )
            .context("bundled Monaspace Neon is invalid")?,
            measurements: RefCell::new(BTreeMap::new()),
            inline_highlights: RefCell::new(BTreeMap::new()),
        })
    }

    fn shape(&self, text: &str, size: f64, bold: bool, mono: bool) -> Result<Shaped> {
        if !size.is_finite() || size <= 0.0 || size > 256.0 {
            return Err(failure(
                "invalid_diagram",
                "font size must be finite and between 0 and 256",
            ));
        }
        for ch in text.chars() {
            let cp = ch as u32;
            // This first version deliberately excludes bidirectional layout and
            // directional controls rather than pretending a single LTR run is bidi.
            if matches!(cp, 0x0590..=0x08ff | 0xfb1d..=0xfdff | 0xfe70..=0xfeff
                | 0x10800..=0x10fff | 0x1e800..=0x1eeff | 0x200e..=0x200f
                | 0x202a..=0x202e | 0x2066..=0x2069)
            {
                return Err(failure(
                    "unsupported_text_direction",
                    "diagram labels currently support left-to-right text only",
                ));
            }
            if ch.is_control() {
                return Err(failure(
                    "unsupported_glyph",
                    "diagram labels contain an unsupported control character",
                ));
            }
        }
        let weight = if bold { 600.0 } else { 400.0 };
        let variations = [
            ("wght", weight),
            ("wdth", 100.0),
            ("ital", 0.0),
            ("opsz", size as f32),
        ];
        let face = if mono { &self.mono } else { &self.font };
        let instance = face.instance_builder().variations(variations).build();
        let font = ShaperFont::new(&instance);
        let mut buffer = Buffer::new();
        buffer.push_str(text);
        buffer.set_direction(Direction::LeftToRight);
        buffer.guess_segment_properties();
        // rationale(code): The frozen font bakes programming ligatures into rlig; disable them to keep operators literal while retaining ccmp mark composition.
        let literal_code = [
            Feature::new(Tag::new(b"calt"), 0, ..),
            Feature::new(Tag::new(b"liga"), 0, ..),
            Feature::new(Tag::new(b"rlig"), 0, ..),
        ];
        let options = ShapeOptions::default().features(if mono { &literal_code } else { &[] });
        harfrust::shape(&font, &mut buffer, options).map_err(|err| {
            failure(
                "unsupported_glyph",
                format!("cannot shape diagram label: {err}"),
            )
        })?;
        // The shaper may discard default-ignorable characters. Check coverage
        // separately so an unsupported character cannot vanish from a label.
        for ch in text.chars() {
            if instance.charmap().map_unicode(ch).is_none() {
                return Err(detailed(
                    "unsupported_glyph",
                    "Bundled font does not support a diagram-label character",
                    serde_json::json!({"character": ch.to_string()}),
                ));
            }
        }
        for info in buffer.glyph_infos() {
            if info.glyph_id == 0 || info.glyph_id >= instance.num_glyphs() {
                let ch = text
                    .get(info.cluster as usize..)
                    .and_then(|s| s.chars().next());
                return Err(detailed(
                    "unsupported_glyph",
                    "Bundled font does not support a diagram-label glyph",
                    serde_json::json!({"character": ch.map(String::from), "cluster": info.cluster}),
                ));
            }
        }
        let scale = size / f64::from(instance.units_per_em());
        Ok(Shaped {
            buffer,
            font: instance,
            scale,
        })
    }

    fn measure_face(&self, text: &str, size: f64, bold: bool, mono: bool) -> Result<f64> {
        let key = (text.to_owned(), size.to_bits(), bold, mono);
        if let Some(width) = self.measurements.borrow().get(&key) {
            return Ok(*width);
        }
        let mut width: f64 = 0.0;
        for line in text.split('\n') {
            let shaped = self.shape(line.trim_end_matches('\r'), size, bold, mono)?;
            let advance: i64 = shaped
                .buffer
                .glyph_positions()
                .iter()
                .map(|p| i64::from(p.x_advance))
                .sum();
            width = width.max(advance as f64 * shaped.scale);
        }
        // Bound memory per render, including for unusually long authored text.
        if text.len() <= 4096 {
            let mut cache = self.measurements.borrow_mut();
            if cache.len() >= 4096 {
                cache.clear();
            }
            cache.insert(key, width);
        }
        Ok(width)
    }

    pub(super) fn measure_code(&self, text: &str) -> Result<f64> {
        self.measure_face(text, 14., false, true)
    }
    pub(super) fn draw_code(
        &self,
        text: &str,
        highlights: &[super::highlight::Span],
        x: f64,
        y: f64,
    ) -> Result<String> {
        self.draw_face(text, (x, y), 14., false, Paint::Syntax(highlights), true)
    }
    pub(super) fn code_boundaries(&self, text: &str) -> Result<Vec<usize>> {
        let shaped = self.shape(text, 14., false, true)?;
        let mut boundaries = shaped
            .buffer
            .glyph_infos()
            .iter()
            .map(|i| i.cluster as usize)
            .collect::<std::collections::BTreeSet<_>>();
        boundaries.insert(text.len());
        Ok(boundaries.into_iter().collect())
    }

    pub fn measure(&self, text: &str, size: f64, bold: bool) -> Result<f64> {
        if !text.contains('`') {
            return self.measure_face(text, size, bold, false);
        }
        let mut width: f64 = 0.;
        let mut max_width: f64 = 0.;
        for span in super::inline::spans(text) {
            for (index, line) in span.text.split('\n').enumerate() {
                if index > 0 {
                    max_width = max_width.max(width);
                    width = 0.;
                }
                width += self.measure_face(line, size, bold, span.code)?
                    + if span.code { 6. } else { 0. };
            }
        }
        Ok(max_width.max(width))
    }

    fn wrap_inline(&self, text: &str, width: f64, size: f64, bold: bool) -> Result<Vec<String>> {
        self.measure(text, size, bold)?;
        let mut lines = Vec::new();
        let mut line = String::new();
        for token in super::inline::words(text) {
            let Some(word) = token else {
                lines.push(std::mem::take(&mut line));
                continue;
            };
            if self.measure(&word, size, bold)? > width + 0.001 {
                return Err(detailed(
                    "diagram_too_wide",
                    "An inline token cannot fit without shrinking text; shorten it or increase the width",
                    serde_json::json!({"word":word,"available_width":width}),
                ));
            }
            let candidate = if line.is_empty() {
                word.clone()
            } else {
                format!("{line} {word}")
            };
            if self.measure(&candidate, size, bold)? > width + 0.001 {
                lines.push(line);
                line = word;
            } else {
                line = candidate;
            }
        }
        lines.push(line);
        Ok(lines)
    }

    pub fn wrap(&self, text: &str, width: f64, size: f64, bold: bool) -> Result<Vec<String>> {
        if !width.is_finite() || width <= 0.0 {
            return Err(failure(
                "invalid_diagram",
                "text width must be positive and finite",
            ));
        }
        if text.contains('`') {
            return self.wrap_inline(text, width, size, bold);
        }
        // Validate before whitespace normalization so controls are never hidden.
        self.measure(text, size, bold)?;
        let mut lines = Vec::new();
        for paragraph in text.split('\n') {
            let mut line = String::new();
            for word in paragraph.trim_end_matches('\r').split_whitespace() {
                if self.measure(word, size, bold)? > width + 0.001 {
                    return Err(detailed(
                        "diagram_too_wide",
                        "a label word cannot fit without shrinking text; shorten it or increase the width",
                        serde_json::json!({"word": word, "available_width": width}),
                    ));
                }
                let candidate = if line.is_empty() {
                    word.into()
                } else {
                    format!("{line} {word}")
                };
                if self.measure(&candidate, size, bold)? > width + 0.001 {
                    lines.push(line);
                    line = word.into();
                } else {
                    line = candidate;
                }
            }
            lines.push(line);
        }
        Ok(lines)
    }

    pub fn draw(
        &self,
        text: &str,
        x: f64,
        y: f64,
        size: f64,
        bold: bool,
        color: &str,
    ) -> Result<String> {
        self.draw_with_source(text, (x, y), size, bold, color, None)
    }

    pub(super) fn draw_with_source(
        &self,
        text: &str,
        baseline: (f64, f64),
        size: f64,
        bold: bool,
        color: &str,
        path: Option<&str>,
    ) -> Result<String> {
        let (x, y) = baseline;
        if !text.contains('`') {
            return self.draw_face(text, (x, y), size, bold, color.into(), false);
        }
        self.draw_face("", (x, y), size, bold, color.into(), false)?;
        let mut out = String::new();
        let (mut pen_x, mut pen_y) = (x, y);
        for span in super::inline::spans(text) {
            for (index, line) in span.text.split('\n').enumerate() {
                if index > 0 {
                    pen_x = x;
                    pen_y += size * 1.5;
                }
                let width = self.measure_face(line, size, bold, span.code)?;
                if span.code {
                    let key = (path.map(str::to_owned), line.to_owned());
                    let mut cache = self.inline_highlights.borrow_mut();
                    if !cache.contains_key(&key) {
                        cache.insert(key.clone(), super::highlight::fragment(path, line)?);
                    }
                    let syntax = &cache[&key];
                    out += &format!(
                        "<g data-syntax-language=\"{}\">",
                        syntax.language.unwrap_or("generic")
                    );
                    out += &format!(
                        "<g data-inline-code=\"true\"><rect x=\"{pen_x:.2}\" y=\"{:.2}\" width=\"{:.2}\" height=\"{:.2}\" rx=\"3\" fill=\"#343b45\"/>",
                        pen_y - size + 1.,
                        width + 6.,
                        size + 4.
                    );
                    out += &self.draw_face(
                        line,
                        (pen_x + 3., pen_y),
                        size,
                        bold,
                        Paint::Syntax(&syntax.spans),
                        true,
                    )?;
                    out += "</g></g>";
                    pen_x += width + 6.;
                } else {
                    out +=
                        &self.draw_face(line, (pen_x, pen_y), size, bold, color.into(), false)?;
                    pen_x += width;
                }
            }
        }
        Ok(out)
    }

    /// Draw text at a baseline; explicit newlines advance by 1.5 times the size.
    fn draw_face(
        &self,
        text: &str,
        baseline: (f64, f64),
        size: f64,
        bold: bool,
        paint: Paint<'_>,
        mono: bool,
    ) -> Result<String> {
        let (x, y) = baseline;
        let color = paint.color(0);
        if !x.is_finite()
            || !y.is_finite()
            || color.len() != 7
            || !color.starts_with('#')
            || !color[1..].bytes().all(|c| c.is_ascii_hexdigit())
        {
            return Err(failure(
                "invalid_diagram",
                "invalid text coordinates or palette color",
            ));
        }
        let mut output = String::new();
        for (line_index, line) in text.split('\n').enumerate() {
            let shaped = self.shape(line.trim_end_matches('\r'), size, bold, mono)?;
            let mut pen_x = x;
            let mut pen_y = y + line_index as f64 * size * 1.5;
            for (info, pos) in shaped
                .buffer
                .glyph_infos()
                .iter()
                .zip(shaped.buffer.glyph_positions())
            {
                let mut path = Path {
                    data: String::new(),
                    scale: shaped.scale,
                    x: pen_x + f64::from(pos.x_offset) * shaped.scale,
                    y: pen_y - f64::from(pos.y_offset) * shaped.scale,
                };
                let outlines = shaped.font.outline_glyphs();
                if let Some(outline) = outlines.get(GlyphId::new(info.glyph_id)) {
                    outline
                        .draw(&DrawOptions::new(), DrawMemory::Scratch, &mut path)
                        .map_err(|err| {
                            failure(
                                "unsupported_glyph",
                                format!("cannot draw diagram glyph {}: {err}", info.glyph_id),
                            )
                        })?;
                } else {
                    return Err(failure(
                        "unsupported_glyph",
                        format!("cannot load diagram glyph {}", info.glyph_id),
                    ));
                }
                let is_whitespace = line
                    .get(info.cluster as usize..)
                    .and_then(|tail| tail.chars().next())
                    .is_some_and(char::is_whitespace);
                if path.data.is_empty() && !is_whitespace {
                    return Err(failure(
                        "unsupported_glyph",
                        format!("diagram glyph {} has no visible outline", info.glyph_id),
                    ));
                }
                if !path.data.is_empty() {
                    let color = paint.color(info.cluster as usize);
                    write!(output, "<path fill=\"{color}\" d=\"{}\"/>", path.data)
                        .expect("write to string");
                }
                pen_x += f64::from(pos.x_advance) * shaped.scale;
                pen_y -= f64::from(pos.y_advance) * shaped.scale;
            }
        }
        Ok(output)
    }
}

struct Path {
    data: String,
    scale: f64,
    x: f64,
    y: f64,
}

impl Path {
    fn point(&self, x: f32, y: f32) -> String {
        format!(
            "{:.3} {:.3}",
            self.x + f64::from(x) * self.scale,
            self.y - f64::from(y) * self.scale
        )
    }
}

impl PathSink for Path {
    fn move_to(&mut self, x: f32, y: f32) {
        let p = self.point(x, y);
        write!(self.data, "M{p}").expect("write to string");
    }
    fn line_to(&mut self, x: f32, y: f32) {
        let p = self.point(x, y);
        write!(self.data, "L{p}").expect("write to string");
    }
    fn quad_to(&mut self, x1: f32, y1: f32, x: f32, y: f32) {
        let p1 = self.point(x1, y1);
        let p = self.point(x, y);
        write!(self.data, "Q{p1} {p}").expect("write to string");
    }
    fn curve_to(&mut self, x1: f32, y1: f32, x2: f32, y2: f32, x: f32, y: f32) {
        let p1 = self.point(x1, y1);
        let p2 = self.point(x2, y2);
        let p = self.point(x, y);
        write!(self.data, "C{p1} {p2} {p}").expect("write to string");
    }
    fn close(&mut self) {
        self.data.push('Z');
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn inline_syntax_paints_the_original_unicode_and_operator_glyphs() {
        let fonts = super::Fonts::new().unwrap();
        let raw = "Client.send(\"cafe\u{301}\", x => y)";
        let colored = fonts
            .draw_with_source(
                &format!("`{raw}`"),
                (0., 14.),
                14.,
                false,
                "#e6edf3",
                Some("snippet.ts"),
            )
            .unwrap();
        let solid = fonts
            .draw_face(
                raw,
                (3., 14.),
                14.,
                false,
                super::Paint::Solid("#e6edf3"),
                true,
            )
            .unwrap();
        fn paths(svg: &str) -> Vec<(String, String)> {
            let wrapped = format!("<svg>{svg}</svg>");
            let doc = roxmltree::Document::parse(&wrapped).unwrap();
            doc.descendants()
                .filter(|n| n.has_tag_name("path"))
                .map(|n| {
                    (
                        n.attribute("d").unwrap_or("").into(),
                        n.attribute("transform").unwrap_or("").into(),
                    )
                })
                .collect()
        }
        assert_eq!(paths(&colored), paths(&solid));
        assert!(colored.contains("#d2a8ff") && colored.contains("#ffa657"));
    }

    #[test]
    fn inline_code_uses_monospace_and_preserves_wrapped_spans() {
        let fonts = Fonts::new().unwrap();
        assert!(
            (fonts.measure("`iii`", 14., false).unwrap()
                - fonts.measure("`WWW`", 14., false).unwrap())
            .abs()
                < 0.01
        );
        let label = "Call `client.send()` and inspect `Response`.";
        let lines = fonts.wrap(label, 175., 14., false).unwrap();
        assert_eq!(
            super::super::inline::plain(&lines.join(" ")),
            "Call client.send() and inspect Response."
        );
        assert!(
            lines
                .iter()
                .all(|line| fonts.measure(line, 14., false).unwrap() <= 175.001)
        );
        let svg = fonts
            .draw(&lines.join("\n"), 0., 21., 14., false, "#a2acb8")
            .unwrap();
        assert_eq!(svg.matches("data-inline-code").count(), 2);
        assert_eq!(
            super::super::inline::plain("Use ``a`b`` and \\`literal"),
            "Use a`b and `literal"
        );
        assert_eq!(
            super::super::inline::plain("unmatched `tick"),
            "unmatched `tick"
        );
    }

    #[test]
    fn bundled_font_shapes_and_draws_a_label_without_system_fonts() {
        let fonts = Fonts::new().unwrap();
        let composed = fonts.measure("Café office AV", 14.0, false).unwrap();
        let decomposed = fonts.measure("Cafe\u{301} office AV", 14.0, false).unwrap();
        assert!((composed - decomposed).abs() < 0.01);
        let separate =
            fonts.measure("A", 14.0, false).unwrap() + fonts.measure("V", 14.0, false).unwrap();
        assert!(fonts.measure("AV", 14.0, false).unwrap() < separate);
        let svg = fonts
            .draw("Café office AV", 12.0, 21.0, 14.0, false, "#f0f6fc")
            .unwrap();
        assert!(!svg.is_empty());
        // The previous outline backend silently omitted lowercase e/r from
        // exported diagrams even though their shaped advances were present.
        assert!(
            !fonts
                .draw("e", 0.0, 21.0, 14.0, false, "#f0f6fc")
                .unwrap()
                .is_empty()
        );
        assert!(
            !fonts
                .draw("r", 0.0, 21.0, 14.0, false, "#f0f6fc")
                .unwrap()
                .is_empty()
        );
        assert!(
            !fonts
                .draw("Résumé", 0.0, 21.0, 14.0, false, "#f0f6fc")
                .unwrap()
                .is_empty()
        );
        assert_eq!(
            svg,
            fonts
                .draw("Café office AV", 12.0, 21.0, 14.0, false, "#f0f6fc")
                .unwrap()
        );
        let wrapped = fonts.wrap("Café office\nAV", 70.0, 14.0, false).unwrap();
        assert_eq!(wrapped.last().unwrap(), "AV");
        assert!(
            wrapped
                .iter()
                .all(|line| fonts.measure(line, 14.0, false).unwrap() <= 70.0)
        );
        let err = fonts.measure("\u{378}", 14.0, false).unwrap_err();
        assert_eq!(
            err.downcast_ref::<crate::error::QueryError>().unwrap().code,
            "unsupported_glyph"
        );
    }
}
