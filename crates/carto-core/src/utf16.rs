/// Maps UTF-8 byte offsets in a source string to 0-based `(line, utf16_col)`
/// coordinates matching TypeScript's `getLineAndCharacterOfPosition` and LSP.
pub struct LineIndex<'a> {
    source: &'a str,
    starts: Vec<usize>,
}

impl<'a> LineIndex<'a> {
    pub fn new(source: &'a str) -> Self {
        let mut starts = Vec::with_capacity(source.len() / 32 + 1);
        starts.push(0);
        for (i, b) in source.bytes().enumerate() {
            if b == b'\n' {
                starts.push(i + 1);
            }
        }
        Self { source, starts }
    }

    /// Returns 0-based `(line, utf16_col)` for a UTF-8 byte offset.
    pub fn line_col_utf16(&self, byte_offset: usize) -> (u32, u32) {
        let offset = byte_offset.min(self.source.len());
        let line = match self.starts.binary_search(&offset) {
            Ok(idx) => idx,
            Err(idx) => idx.saturating_sub(1),
        };
        let line_start = self.starts[line];
        let slice = &self.source[line_start..offset];
        let col = if slice.is_ascii() {
            slice.len()
        } else {
            slice.encode_utf16().count()
        };
        (line as u32, col as u32)
    }
}

/// Convert a UTF-8 byte offset within `s` to a UTF-16 code unit offset.
pub fn byte_to_utf16(s: &str, byte_offset: usize) -> usize {
    let clamped = byte_offset.min(s.len());
    let prefix = &s[..clamped];
    if prefix.is_ascii() {
        prefix.len()
    } else {
        prefix.encode_utf16().count()
    }
}

/// Slice a string to at most `max_units` UTF-16 code units (matching JS `.slice(0, max)`),
/// never splitting a surrogate pair or UTF-8 scalar boundary.
pub fn slice_utf16(s: &str, max_units: usize) -> &str {
    if s.is_ascii() {
        return &s[..s.len().min(max_units)];
    }
    let mut units = 0usize;
    for (idx, ch) in s.char_indices() {
        let w = ch.len_utf16();
        if units + w > max_units {
            return &s[..idx];
        }
        units += w;
    }
    s
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn unicode_line_and_utf16_column() {
        let src = "const x = \"🌱\";\nconst y = 1;\n";
        let idx = LineIndex::new(src);
        let semi = src.find(';').unwrap();
        // `const x = "` = 11 ASCII, `🌱` = 2 UTF-16 units, `"` = 1 -> col 14
        assert_eq!(idx.line_col_utf16(semi), (0, 14));
        let y_pos = src.find("const y").unwrap();
        assert_eq!(idx.line_col_utf16(y_pos), (1, 0));
    }
}
