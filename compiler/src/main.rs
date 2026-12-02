//! jsosc: ahead-of-time compiler from JavaScript to LLVM IR.
//!
//! Usage: jsosc [--arch x86_64|aarch64|riscv64|loongarch64] [-g] [--hot FILE] [--module-id ID [--entry]
//!              [--interface FILE] [-MF FILE]] <input.js> [-o <output.ll>]
//!
//! With `--module-id`, the input is one module of a program of several (ES
//! modules importing each other by relative paths, IDs being their paths
//! without `.js`, so the input is ROOT/ID.js); `--entry` marks the one the
//! program starts with. `--interface` writes the module's interface
//! (interface.rs), only if it changed; `-MF` a make depfile: the output
//! depends on ROOT/DEP.jsi, the interface of each module it imports.
//! `-g` emits debug information (debug.rs): line tables, by the sources
//! `<input.js>.map` names if there is one.

mod arch;
mod codegen;
mod interface;
mod constant;
mod debug;
mod fastpath;
mod numeric;
mod symbols;
mod ir;
mod value;

use std::process::ExitCode;

use oxc_allocator::Allocator;
use oxc_parser::Parser;
use oxc_span::SourceType;

fn line_col(source: &str, offset: u32) -> (usize, usize) {
    let before = &source[..offset as usize];
    let line = before.matches('\n').count() + 1;
    let col = before.rfind('\n').map_or(before.len(), |i| before.len() - i - 1) + 1;
    (line, col)
}

fn report<'d>(input: &str, source: &str, diagnostics: impl Iterator<Item = &'d oxc_diagnostics::OxcDiagnostic>, kind: &str) {
    for d in diagnostics {
        match d.labels.last() {
            Some(l) => {
                let (line, col) = line_col(source, l.offset() as u32);
                eprintln!("{input}:{line}:{col}: {kind}: {d}");
            }
            None => eprintln!("{input}: {kind}: {d}"),
        }
    }
}

fn main() -> ExitCode {
    const USAGE: &str = "usage: jsosc [--arch x86_64|aarch64|riscv64|loongarch64] [-g] [--hot FILE] [--module-id ID [--entry] [--interface FILE] [-MF FILE]] <input.js> [-o <output.ll>]";
    let mut args: Vec<String> = std::env::args().skip(1).collect();
    let mut arch = arch::Arch::X86_64;
    if let Some(i) = args.iter().position(|a| a == "--arch") {
        let Some(name) = args.get(i + 1) else {
            eprintln!("{USAGE}");
            return ExitCode::from(2);
        };
        let Some(a) = arch::Arch::from_name(name) else {
            let names: Vec<&str> = arch::Arch::ALL.iter().map(|a| a.name()).collect();
            eprintln!("jsosc: unknown architecture `{name}` (known: {})", names.join(", "));
            return ExitCode::from(2);
        };
        arch = a;
        args.drain(i..i + 2);
    }
    let mut take = |flag: &str| -> Result<Option<String>, ()> {
        let Some(i) = args.iter().position(|a| a == flag) else { return Ok(None) };
        let v = args.get(i + 1).cloned().ok_or(())?;
        args.drain(i..i + 2);
        Ok(Some(v))
    };
    let (Ok(module_id), Ok(interface_file), Ok(depfile), Ok(hot_file)) = (take("--module-id"), take("--interface"), take("-MF"), take("--hot")) else {
        eprintln!("{USAGE}");
        return ExitCode::from(2);
    };
    let debug = match args.iter().position(|a| a == "-g") {
        Some(i) => {
            args.remove(i);
            true
        }
        None => false,
    };
    let entry = match args.iter().position(|a| a == "--entry") {
        Some(i) => {
            args.remove(i);
            true
        }
        None => false,
    };
    if module_id.is_none() && (entry || interface_file.is_some() || depfile.is_some()) {
        eprintln!("jsosc: --entry, --interface and -MF need --module-id");
        return ExitCode::from(2);
    }
    let (input, output) = match args.as_slice() {
        [input] => (input.clone(), None),
        [input, flag, output] if flag == "-o" => (input.clone(), Some(output.clone())),
        _ => {
            eprintln!("{USAGE}");
            return ExitCode::from(2);
        }
    };

    let source = match std::fs::read_to_string(&input) {
        Ok(s) => s,
        Err(e) => {
            eprintln!("jsosc: cannot read {input}: {e}");
            return ExitCode::FAILURE;
        }
    };

    let allocator = Allocator::default();
    let parsed = Parser::new(&allocator, &source, SourceType::mjs()).parse();
    if !parsed.diagnostics.is_empty() {
        report(&input, &source, parsed.diagnostics.iter(), "syntax error");
        return ExitCode::FAILURE;
    }

    // Scopes, symbols and references, and the early errors the parser
    // leaves to it (redeclarations, labels, `break` targets, ...).
    let semantic = oxc_semantic::SemanticBuilder::new().with_check_syntax_error(true).build(&parsed.program);
    if !semantic.diagnostics.is_empty() {
        report(&input, &source, semantic.diagnostics.iter(), "error");
        return ExitCode::FAILURE;
    }
    let scoping = semantic.semantic.into_scoping();
    let mut compiler = codegen::Compiler::new(&source, &scoping, arch);
    let mut root = std::path::PathBuf::new();
    if let Some(id) = &module_id {
        let Some(r) = input.strip_suffix(&format!("{id}.js")) else {
            eprintln!("jsosc: module {id} must be in ROOT/{id}.js (got {input})");
            return ExitCode::from(2);
        };
        root = std::path::PathBuf::from(if r.is_empty() { "." } else { r });
        compiler = compiler.module(id.clone(), entry, root.clone());
    }
    // Where the input's offsets came from (its source map's sources, if it
    // has one), for debug information and for --hot's names.
    let locate = || -> Result<(Vec<(String, String)>, debug::Locator), String> {
        let path = std::path::Path::new(&input);
        let abs = std::fs::canonicalize(path).unwrap_or_else(|_| path.to_path_buf());
        let dir = abs.parent().map_or(String::new(), |d| d.display().to_string());
        let own = (abs.file_name().map_or(input.clone(), |f| f.to_string_lossy().into_owned()), dir.clone());
        let map_path = format!("{input}.map");
        let map = match std::fs::read_to_string(&map_path) {
            Ok(text) => Some(debug::SourceMap::parse(&text).map_err(|e| format!("{map_path}: {e}"))?),
            Err(_) => None,
        };
        // The input first (the compile unit's file), then the map's sources.
        let mut files = vec![own];
        let locator = match &map {
            Some(m) => {
                let root = if m.source_root.is_empty() { dir.clone() } else { m.source_root.clone() };
                files.extend(m.sources.iter().map(|s| (s.clone(), root.clone())));
                let indices: Vec<usize> = (1..=m.sources.len()).collect();
                debug::Locator::mapped(&source, m, &indices)
            }
            None => debug::Locator::plain(&source),
        };
        Ok((files, locator))
    };
    if debug {
        let (files, locator) = match locate() {
            Ok(l) => l,
            Err(e) => {
                eprintln!("jsosc: {e}");
                return ExitCode::FAILURE;
            }
        };
        let info = std::rc::Rc::new(std::cell::RefCell::new(debug::DebugInfo::new(&files)));
        compiler = compiler.debug(info, locator);
    }
    if let Some(hot_file) = &hot_file {
        let list = match std::fs::read_to_string(hot_file) {
            Ok(text) => text,
            Err(e) => {
                eprintln!("jsosc: cannot read {hot_file}: {e}");
                return ExitCode::FAILURE;
            }
        };
        let (files, locator) = match locate() {
            Ok(l) => l,
            Err(e) => {
                eprintln!("jsosc: {e}");
                return ExitCode::FAILURE;
            }
        };
        compiler = compiler.hot(&list, &files, locator);
    }
    let compiled = match compiler.compile(&parsed.program) {
        Ok(ir) => ir,
        Err(e) => {
            let (line, col) = line_col(&source, e.span.start);
            eprintln!("{input}:{line}:{col}: error: {}", e.message);
            return ExitCode::FAILURE;
        }
    };

    let ir = compiled.ir;
    if let Some(path) = &interface_file {
        let text = interface::to_text(&compiled.interface);
        if std::fs::read_to_string(path).ok().as_deref() != Some(text.as_str()) {
            if let Err(e) = std::fs::write(path, text) {
                eprintln!("jsosc: cannot write {path}: {e}");
                return ExitCode::FAILURE;
            }
        }
    }
    if let Some(path) = &depfile {
        let target = output.as_deref().unwrap_or("-");
        let deps: Vec<String> = compiled.deps.iter().map(|d| root.join(format!("{d}.jsi")).display().to_string()).collect();
        if let Err(e) = std::fs::write(path, format!("{target}: {}\n", deps.join(" "))) {
            eprintln!("jsosc: cannot write {path}: {e}");
            return ExitCode::FAILURE;
        }
    }
    match output {
        Some(path) => {
            if let Err(e) = std::fs::write(&path, ir) {
                eprintln!("jsosc: cannot write {path}: {e}");
                return ExitCode::FAILURE;
            }
        }
        None => print!("{ir}"),
    }
    ExitCode::SUCCESS
}
