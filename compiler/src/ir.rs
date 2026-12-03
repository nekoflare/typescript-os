//! Minimal textual LLVM IR builders.

use std::collections::HashMap;

use crate::debug::{Loc, Shared};
use crate::value::{CELL_BIGINT, CELL_STATIC, CELL_STR16, CELL_STR8};

/// LLVM data layout for x86-64 ELF (what clang uses for x86_64-linux and x86_64-elf).
/// LLVM needs one to parse the IR: alignments the IR leaves implicit are
/// fixed then (without it, its defaults misalign the 16-byte cells NaN-boxing
/// relies on). clang replaces it with its target's afterwards, and since the
/// ABI alignments of i64, ptr, double and i128 are the same on any 64-bit
/// little-endian target, it serves those too: aarch64 code built with it is
/// the same as with aarch64's own.
const DATA_LAYOUT: &str = "e-m:e-p270:32:32-p271:32:32-p272:64:64-i64:64-i128:128-f80:128-n8:16:32:64-S128";

#[derive(Default)]
pub struct ModuleBuilder {
    declarations: Vec<String>,
    globals: Vec<String>,
    functions: Vec<String>,
    strings: HashMap<String, String>,
    js_strings: HashMap<Vec<u16>, String>,
    /// The string literals' globals, in the order they were made.
    js_string_names: Vec<String>,
    bigints: HashMap<Vec<u32>, String>,
    /// Debug information (`-g`): its metadata goes at the end.
    pub debug: Option<Shared>,
}

impl ModuleBuilder {
    pub fn declare(&mut self, decl: &str) {
        self.declarations.push(decl.to_string());
    }

    /// Intern a NUL-terminated C string constant and return its global name.
    pub fn cstring(&mut self, s: &str) -> String {
        if let Some(name) = self.strings.get(s) {
            return name.clone();
        }
        let name = format!("@.str.{}", self.strings.len());
        let body = escape_bytes(s.as_bytes());
        self.globals.push(format!(
            "{name} = private unnamed_addr constant [{} x i8] c\"{body}\\00\"",
            s.len() + 1
        ));
        self.strings.insert(s.to_string(), name.clone());
        name
    }

    /// Intern a JS string constant: a static string cell (kernel/runtime/src/jsstring.c)
    /// holding these UTF-16 code units. Returns its global name. Writable:
    /// the runtime may flag it as the interned string for its contents.
    ///
    /// Named by its contents and `linkonce_odr` in a COMDAT, so every module
    /// with the same literal links to one cell: literals are interned by
    /// address (jsos_intern_literals), and a second cell with the same
    /// contents would not be the canonical string.
    pub fn js_string(&mut self, units: &[u16]) -> String {
        if let Some(name) = self.js_strings.get(units) {
            return name.clone();
        }
        let key = format!("jsstr.{}.{:032x}", units.len(), fnv1a_128(units));
        let name = format!("@\"{key}\"");
        let len = units.len();
        // Latin-1 when every unit fits: the runtime relies on this (jsstring.c).
        let (kind, ty, data) = if units.iter().all(|&u| u <= 0xFF) {
            let bytes: Vec<u8> = units.iter().map(|&u| u as u8).collect();
            (CELL_STR8, format!("[{len} x i8]"), format!("c\"{}\"", escape_bytes(&bytes)))
        } else {
            let items: Vec<String> = units.iter().map(|&u| format!("i16 {}", u as i16)).collect();
            (CELL_STR16, format!("[{len} x i16]"), format!("[{}]", items.join(", ")))
        };
        let data = if len == 0 { "zeroinitializer".to_string() } else { data };
        self.globals.push(format!(
            "$\"{key}\" = comdat any\n{name} = linkonce_odr global {{ i16, i16, i32, {ty} }} \
             {{ i16 {kind}, i16 {CELL_STATIC}, i32 {len}, {ty} {data} }}, comdat, align 16"
        ));
        self.js_strings.insert(units.to_vec(), name.clone());
        self.js_string_names.push(name.clone());
        name
    }

    /// A BigInt constant: a static cell (kernel/runtime/src/bigint.h) of this
    /// magnitude (32-bit limbs, least significant first, no zero on top).
    /// BigInts are compared by value, so each module may have its own.
    pub fn js_bigint(&mut self, limbs: &[u32]) -> String {
        if let Some(name) = self.bigints.get(limbs) {
            return name.clone();
        }
        let name = format!("@.bigint.{}", self.bigints.len());
        let n = limbs.len();
        let bytes = 8 + 4 * n;
        let items: Vec<String> = limbs.iter().map(|l| format!("i32 {}", *l as i32)).collect();
        let data = if n == 0 { "zeroinitializer".to_string() } else { format!("[{}]", items.join(", ")) };
        self.globals.push(format!(
            "{name} = private unnamed_addr constant {{ i16, i16, i32, i32, i32, [{n} x i32] }} \
             {{ i16 {CELL_BIGINT}, i16 {CELL_STATIC}, i32 {bytes}, i32 0, i32 {n}, [{n} x i32] {data} }}, align 16"
        ));
        self.bigints.insert(limbs.to_vec(), name.clone());
        name
    }

    pub fn add_global(&mut self, text: String) {
        self.globals.push(text);
    }

    pub fn add_function(&mut self, text: String) {
        self.functions.push(text);
    }

    pub fn finish(self) -> String {
        let mut out = String::from("; Generated by jsosc\n\n");
        // The triple is left to clang: the same IR links into the host test
        // runtime and the kernel, and builds for other 64-bit targets.
        out += &format!("target datalayout = \"{DATA_LAYOUT}\"\n\n");
        for d in &self.declarations { out += d; out += "\n"; }
        out += "\n";
        for g in &self.globals { out += g; out += "\n"; }
        // Every string literal, for jsos_intern_literals: the count, then the cells.
        let n = self.js_string_names.len();
        let cells: Vec<String> = self.js_string_names.iter().map(|g| format!("ptr {g}")).collect();
        out += &format!("@jsos.literals = private global {{ i64, [{n} x ptr] }} {{ i64 {n}, [{n} x ptr] [{}] }}, align 8\n", cells.join(", "));
        out += "\n";
        out += &self.functions.join("\n\n");
        // No red zone: the same code runs in the kernel, where interrupts
        // would clobber it (clang's -mno-red-zone only affects C sources).
        // Frame pointers, so the kernel's profiler can walk the stack.
        // No tail calls in compiled JavaScript, as in V8: `return f()`
        // recursing without end has to run out of stack (a RangeError, at
        // a function's start) rather than loop forever as a jump.
        // #1: the fast paths (fastpath.rs), inlined or called as each call
        // says (#3, #4: FunctionBuilder::emit); #2: the rarer ones they
        // call, a copy per module.
        out += "\n\nattributes #0 = { noredzone \"frame-pointer\"=\"all\" \"disable-tail-calls\"=\"true\" }\nattributes #1 = { noredzone \"frame-pointer\"=\"all\" }\nattributes #2 = { noinline noredzone \"frame-pointer\"=\"all\" }\n\
                 attributes #3 = { alwaysinline }\nattributes #4 = { noinline }\n";
        if let Some(d) = &self.debug {
            out += "\n";
            out += &d.borrow().finish();
        }
        out
    }
}

/// FNV-1a over the code units' bytes, 128 bits: names string literals by
/// their contents (a collision would merge two different literals).
fn fnv1a_128(units: &[u16]) -> u128 {
    const PRIME: u128 = 0x0000000001000000000000000000013B;
    let mut h: u128 = 0x6c62272e07bb014262b821756295c58d;
    for u in units {
        for b in u.to_le_bytes() {
            h = (h ^ b as u128).wrapping_mul(PRIME);
        }
    }
    h
}

/// Bytes for an LLVM `c"..."` literal.
fn escape_bytes(bytes: &[u8]) -> String {
    let mut out = String::new();
    for &b in bytes {
        if (0x20..0x7f).contains(&b) && b != b'"' && b != b'\\' {
            out.push(b as char);
        } else {
            out.push_str(&format!("\\{b:02X}"));
        }
    }
    out
}

/// The fast path (fastpath.rs) `instr` calls, if it's a call of one: those
/// are inlined in loops and called elsewhere, so that code that runs once
/// stays small. (`jsos.get_typed`/`set_typed` are never inlined.)
fn fast_path_call(instr: &str) -> Option<&str> {
    let call = instr.strip_prefix("call ").or_else(|| instr.split_once(" = call ").map(|(_, c)| c))?;
    let name = call.split_once("@jsos.")?.1.split('(').next()?;
    (!matches!(name, "get_typed" | "set_typed")).then_some(name)
}

pub struct FunctionBuilder {
    signature: String,
    /// An LLVM coroutine (async functions): `presplitcoroutine`, for CoroSplit.
    pub coroutine: bool,
    /// Visible outside the module (`jsos_main`, a module's evaluation
    /// function); everything else is `internal`, so modules don't clash.
    pub external: bool,
    allocas: Vec<String>,
    body: Vec<String>,
    next_id: usize,
    terminated: bool,
    /// With debug information: the metadata, the function's subprogram,
    /// and where it starts (the entry block's location).
    debug: Option<(Shared, usize, Loc)>,
    /// Where what's emitted now comes from.
    pub loc: Option<Loc>,
    /// How many loops what's emitted now is in: there the fast paths are
    /// inlined (hot code), elsewhere called (`emit`).
    pub hot: u32,
}

impl FunctionBuilder {
    pub fn new(signature: String) -> Self {
        Self {
            signature,
            coroutine: false,
            external: false,
            allocas: vec![],
            body: vec![],
            next_id: 0,
            terminated: false,
            debug: None,
            loc: None,
            hot: 0,
        }
    }

    /// Gives the function debug information: subprogram `sp`, starting at `at`.
    pub fn set_debug(&mut self, debug: Shared, sp: usize, at: Loc) {
        self.debug = Some((debug, sp, at));
        self.loc = Some(at);
    }

    /// `, !dbg !N` for an instruction at `loc`, if there's debug information.
    fn dbg(&self, loc: Option<Loc>) -> String {
        match (&self.debug, loc) {
            (Some((d, sp, _)), Some(at)) => format!(", !dbg !{}", d.borrow_mut().location(*sp, at)),
            (Some((d, sp, start)), None) => format!(", !dbg !{}", d.borrow_mut().location(*sp, *start)),
            _ => String::new(),
        }
    }

    fn id(&mut self) -> usize {
        self.next_id += 1;
        self.next_id - 1
    }

    pub fn label(&mut self, hint: &str) -> String {
        format!("{hint}.{}", self.id())
    }

    /// Stack slot in the entry block; LLVM's mem2reg turns these into SSA values.
    pub fn alloca(&mut self, hint: &str) -> String {
        let clean: String = hint
            .chars()
            .map(|c| if c.is_ascii_alphanumeric() || "$._".contains(c) { c } else { '_' })
            .collect();
        let name = format!("%{clean}.{}", self.id());
        self.allocas.push(format!("  {name} = alloca i64"));
        name
    }

    /// A `double` stack slot in the entry block (numeric locals).
    pub fn alloca_double(&mut self, hint: &str) -> String {
        let clean: String = hint
            .chars()
            .map(|c| if c.is_ascii_alphanumeric() || "$._".contains(c) { c } else { '_' })
            .collect();
        let name = format!("%{clean}.{}", self.id());
        self.allocas.push(format!("  {name} = alloca double"));
        name
    }

    /// An `[n x i64]` stack array in the entry block (call arguments).
    pub fn alloca_array(&mut self, hint: &str, n: usize) -> String {
        let name = format!("%{hint}.{}", self.id());
        self.allocas.push(format!("  {name} = alloca [{n} x i64]"));
        name
    }

    /// Emit `%tN = <rhs>` at the start of the entry block (after the
    /// allocas made so far), where it runs once per call and dominates
    /// everything; for loads that don't depend on anything but globals.
    pub fn prelude(&mut self, rhs: &str) -> String {
        let t = format!("%t{}", self.id());
        let dbg = self.dbg(None);
        self.allocas.push(format!("  {t} = {rhs}{dbg}"));
        t
    }

    /// Emit an instruction without a value at the start of the entry block.
    pub fn prelude_emit(&mut self, instr: &str) {
        let dbg = self.dbg(None);
        self.allocas.push(format!("  {instr}{dbg}"));
    }

    pub fn emit(&mut self, instr: &str) {
        // Code after a terminator is unreachable but must still live in a block.
        if self.terminated {
            let l = self.label("dead");
            self.block(&l);
        }
        let dbg = self.dbg(self.loc);
        let site = fast_path_call(instr).map_or("", |_| if self.hot > 0 { " #3" } else { " #4" });
        self.body.push(format!("  {instr}{site}{dbg}"));
    }

    /// Emit `%tN = <rhs>` and return `%tN`.
    pub fn value(&mut self, rhs: &str) -> String {
        let t = format!("%t{}", self.id());
        self.emit(&format!("{t} = {rhs}"));
        t
    }

    pub fn is_terminated(&self) -> bool {
        self.terminated
    }

    pub fn terminate(&mut self, instr: &str) {
        self.emit(instr);
        self.terminated = true;
    }

    /// Start a new basic block, falling through from the current one if it is open.
    pub fn block(&mut self, label: &str) {
        if !self.terminated {
            let dbg = self.dbg(self.loc);
            self.body.push(format!("  br label %{label}{dbg}"));
        }
        self.body.push(format!("{label}:"));
        self.terminated = false;
    }

    pub fn finish(mut self, default_terminator: &str) -> String {
        if !self.terminated {
            let dbg = self.dbg(self.loc);
            self.body.push(format!("  {default_terminator}{dbg}"));
        }
        let attrs = if self.coroutine { "presplitcoroutine #0" } else { "#0" };
        let linkage = if self.external { "" } else { "internal " };
        let sp = self.debug.as_ref().map_or(String::new(), |(_, sp, _)| format!(" !dbg !{sp}"));
        let mut out = format!("define {linkage}{} {attrs}{sp} {{\nentry:\n", self.signature);
        for l in self.allocas.iter().chain(&self.body) { out += l; out += "\n"; }
        out += "}";
        out
    }
}
