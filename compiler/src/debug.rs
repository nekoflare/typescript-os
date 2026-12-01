//! Debug information (`-g`): DWARF line tables, as LLVM metadata.
//!
//! Each function jsosc compiles from JavaScript gets a `DISubprogram`
//! named as a profiler or debugger should show it (`Mixer.fill`: the
//! enclosing classes and functions, then its own name), and each of its
//! instructions the line it came from. When the input has a source map
//! (`INPUT.map`, as the kernel's build writes for its modules), lines are
//! those of the sources it names, the TypeScript, and not the input's.
//! Only functions and line tables are emitted: no types
//! or variables.

use std::cell::RefCell;
use std::collections::HashMap;
use std::rc::Rc;

/// Where an offset of the input came from: a file (index into the debug
/// info's files), a line and a column, 1-based.
#[derive(Clone, Copy, PartialEq, Eq, Hash, Debug)]
pub struct Loc {
    pub file: usize,
    pub line: u32,
    pub col: u32,
}

/// One mapping of a source map: from a generated column on, the original position.
#[derive(Clone, Copy)]
struct Segment {
    col: u32,
    file: usize,
    line: u32,
    col_orig: u32,
}

/// Maps the input's byte offsets to source positions.
pub struct Locator {
    line_starts: Vec<u32>,
    /// Per generated line, its segments that have a source, by column.
    lines: Vec<Vec<Segment>>,
    mapped: bool,
}

impl Locator {
    /// The input's own lines (file 0).
    pub fn plain(source: &str) -> Self {
        Self { line_starts: line_starts(source), lines: vec![], mapped: false }
    }

    /// Positions in the sources a source map names (`files` gets their
    /// index for each of its sources).
    pub fn mapped(source: &str, map: &SourceMap, files: &[usize]) -> Self {
        Self { line_starts: line_starts(source), lines: decode(&map.mappings, files), mapped: true }
    }

    pub fn locate(&self, offset: u32) -> Option<Loc> {
        let line = self.line_starts.partition_point(|&s| s <= offset).saturating_sub(1);
        let col = offset - self.line_starts[line];
        if !self.mapped {
            return Some(Loc { file: 0, line: line as u32 + 1, col: col + 1 });
        }
        // The last segment at or before the column; else the line's first,
        // else what the lines before it end with.
        let segs = self.lines.get(line).map(Vec::as_slice).unwrap_or(&[]);
        let i = segs.partition_point(|s| s.col <= col);
        let seg = if i > 0 {
            Some(segs[i - 1])
        } else if let Some(s) = segs.first() {
            Some(*s)
        } else {
            self.lines[..line.min(self.lines.len())].iter().rev().find_map(|l| l.last().copied())
        }?;
        Some(Loc { file: seg.file, line: seg.line + 1, col: seg.col_orig + 1 })
    }
}

fn line_starts(source: &str) -> Vec<u32> {
    let mut v = vec![0];
    v.extend(source.bytes().enumerate().filter(|&(_, b)| b == b'\n').map(|(i, _)| i as u32 + 1));
    v
}

/// What jsosc uses of a source map (version 3).
pub struct SourceMap {
    pub sources: Vec<String>,
    pub source_root: String,
    mappings: String,
}

impl SourceMap {
    pub fn parse(text: &str) -> Result<Self, String> {
        let v: serde_json::Value = serde_json::from_str(text).map_err(|e| e.to_string())?;
        let sources = v["sources"]
            .as_array()
            .ok_or("no sources")?
            .iter()
            .map(|s| s.as_str().unwrap_or("").to_string())
            .collect();
        let source_root = v["sourceRoot"].as_str().unwrap_or("").to_string();
        let mappings = v["mappings"].as_str().ok_or("no mappings")?.to_string();
        Ok(Self { sources, source_root, mappings })
    }
}

/// The `mappings` string: base64 VLQ, `;` between generated lines, `,`
/// between segments, fields relative to the segment before (the column to
/// the line's previous one, the rest to the map's).
fn decode(mappings: &str, files: &[usize]) -> Vec<Vec<Segment>> {
    let mut lines = Vec::new();
    let (mut src, mut oline, mut ocol) = (0i64, 0i64, 0i64);
    for line in mappings.split(';') {
        let mut segs = Vec::new();
        let mut col = 0i64;
        for seg in line.split(',').filter(|s| !s.is_empty()) {
            let f = vlq(seg);
            if f.is_empty() {
                continue;
            }
            col += f[0];
            if f.len() >= 4 {
                src += f[1];
                oline += f[2];
                ocol += f[3];
                if let Some(&file) = usize::try_from(src).ok().and_then(|s| files.get(s)) {
                    if col >= 0 && oline >= 0 && ocol >= 0 {
                        segs.push(Segment { col: col as u32, file, line: oline as u32, col_orig: ocol as u32 });
                    }
                }
            }
        }
        segs.sort_by_key(|s| s.col);
        lines.push(segs);
    }
    lines
}

fn vlq(s: &str) -> Vec<i64> {
    let mut out = Vec::new();
    let (mut value, mut shift) = (0i64, 0);
    for b in s.bytes() {
        let d = match b {
            b'A'..=b'Z' => b - b'A',
            b'a'..=b'z' => b - b'a' + 26,
            b'0'..=b'9' => b - b'0' + 52,
            b'+' => 62,
            b'/' => 63,
            _ => return out,
        } as i64;
        value |= (d & 31) << shift;
        if d & 32 != 0 {
            shift += 5;
            continue;
        }
        out.push(if value & 1 != 0 { -(value >> 1) } else { value >> 1 });
        value = 0;
        shift = 0;
    }
    out
}

/// The module's debug metadata, shared by the functions being built.
pub struct DebugInfo {
    nodes: Vec<String>,
    cu: usize,
    files: Vec<usize>,
    file_names: HashMap<(String, String), usize>,
    subroutine_type: usize,
    /// Each subprogram's file.
    sp_file: HashMap<usize, usize>,
    /// (subprogram, file) -> the scope for its lines in another file than its own.
    block_files: HashMap<(usize, usize), usize>,
    locs: HashMap<(usize, u32, u32), usize>,
}

pub type Shared = Rc<RefCell<DebugInfo>>;

impl DebugInfo {
    /// `files`: (name, directory) of each file locations can be in; the
    /// first is the compile unit's.
    pub fn new(files: &[(String, String)]) -> Self {
        let mut d = Self {
            nodes: vec![],
            cu: 0,
            files: vec![],
            file_names: HashMap::new(),
            subroutine_type: 0,
            sp_file: HashMap::new(),
            block_files: HashMap::new(),
            locs: HashMap::new(),
        };
        for (name, dir) in files {
            let f = d.file(name, dir);
            d.files.push(f);
        }
        let types = d.node("!{}".into());
        d.subroutine_type = d.node(format!("!DISubroutineType(types: !{types})"));
        d.cu = d.node(format!(
            "distinct !DICompileUnit(language: DW_LANG_C11, file: !{}, producer: \"jsosc\", isOptimized: true, \
             runtimeVersion: 0, emissionKind: FullDebug, nameTableKind: None)",
            d.files[0]
        ));
        d
    }

    fn node(&mut self, text: String) -> usize {
        self.nodes.push(text);
        self.nodes.len() - 1
    }

    fn file(&mut self, name: &str, dir: &str) -> usize {
        if let Some(&f) = self.file_names.get(&(name.to_string(), dir.to_string())) {
            return f;
        }
        let f = self.node(format!("!DIFile(filename: \"{}\", directory: \"{}\")", escape(name), escape(dir)));
        self.file_names.insert((name.to_string(), dir.to_string()), f);
        f
    }

    /// A function's subprogram: `name` as it's shown, declared at `at`.
    /// (No linkage name: tools would show the symbol rather than the name.)
    pub fn subprogram(&mut self, name: &str, at: Loc) -> usize {
        let file = self.files[at.file];
        let sp = self.node(format!(
            "distinct !DISubprogram(name: \"{}\", scope: !{file}, file: !{file}, line: {line}, \
             type: !{ty}, scopeLine: {line}, spFlags: DISPFlagDefinition | DISPFlagOptimized, unit: !{cu})",
            escape(name),
            line = at.line,
            ty = self.subroutine_type,
            cu = self.cu
        ));
        self.sp_file.insert(sp, at.file);
        sp
    }

    /// The `!DILocation` of `at` in subprogram `sp`.
    pub fn location(&mut self, sp: usize, at: Loc) -> usize {
        let scope = if self.sp_file.get(&sp) == Some(&at.file) {
            sp
        } else if let Some(&b) = self.block_files.get(&(sp, at.file)) {
            b
        } else {
            let b = self.node(format!("!DILexicalBlockFile(scope: !{sp}, file: !{}, discriminator: 0)", self.files[at.file]));
            self.block_files.insert((sp, at.file), b);
            b
        };
        if let Some(&l) = self.locs.get(&(scope, at.line, at.col)) {
            return l;
        }
        let l = self.node(format!("!DILocation(line: {}, column: {}, scope: !{scope})", at.line, at.col));
        self.locs.insert((scope, at.line, at.col), l);
        l
    }

    /// The metadata, numbered from 0, and the named metadata the module needs.
    pub fn finish(&self) -> String {
        let n = self.nodes.len();
        let mut out = format!("!llvm.dbg.cu = !{{!{}}}\n!llvm.module.flags = !{{!{n}, !{}}}\n", self.cu, n + 1);
        for (i, t) in self.nodes.iter().enumerate() {
            out += &format!("!{i} = {t}\n");
        }
        out += &format!("!{n} = !{{i32 7, !\"Dwarf Version\", i32 5}}\n!{} = !{{i32 2, !\"Debug Info Version\", i32 3}}\n", n + 1);
        out
    }
}

/// A string for a metadata string literal.
fn escape(s: &str) -> String {
    let mut out = String::new();
    for b in s.bytes() {
        if (0x20..0x7f).contains(&b) && b != b'"' && b != b'\\' {
            out.push(b as char);
        } else {
            out.push_str(&format!("\\{b:02X}"));
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn vlq_decodes() {
        assert_eq!(vlq("AAAA"), vec![0, 0, 0, 0]);
        assert_eq!(vlq("SACA"), vec![9, 0, 1, 0]);
        assert_eq!(vlq("D"), vec![-1]);
        assert_eq!(vlq("gB"), vec![16]);
    }

    #[test]
    fn locates_through_a_map() {
        let src = "a;\nbb;\n\nc;\n";
        let map = SourceMap::parse(r#"{"version":3,"sources":["x.ts","y.ts"],"mappings":"AAAA;AACA,EAAE;;ACIA"}"#).unwrap();
        let l = Locator::mapped(src, &map, &[0, 1]);
        assert_eq!(l.locate(0), Some(Loc { file: 0, line: 1, col: 1 }));
        assert_eq!(l.locate(3), Some(Loc { file: 0, line: 2, col: 1 }));
        assert_eq!(l.locate(5), Some(Loc { file: 0, line: 2, col: 3 }));
        assert_eq!(l.locate(7), Some(Loc { file: 0, line: 2, col: 3 }));
        assert_eq!(l.locate(8), Some(Loc { file: 1, line: 6, col: 3 }));
    }
}
