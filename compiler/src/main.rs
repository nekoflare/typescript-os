//! jsosc: ahead-of-time compiler from JavaScript to LLVM IR.
//!
//! Usage: jsosc [--arch x86_64|aarch64|riscv64] [--module-id ID [--entry]] <input.js> [-o <output.ll>]
//!
//! With `--module-id`, the input is one module of a program of several (ES
//! modules importing each other by relative paths, IDs being their paths
//! without `.js`); `--entry` marks the one the program starts with.

mod arch;
mod codegen;
mod constant;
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
    const USAGE: &str = "usage: jsosc [--arch x86_64|aarch64|riscv64] [--module-id ID [--entry]] <input.js> [-o <output.ll>]";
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
    let mut module_id = None;
    if let Some(i) = args.iter().position(|a| a == "--module-id") {
        let Some(id) = args.get(i + 1) else {
            eprintln!("{USAGE}");
            return ExitCode::from(2);
        };
        module_id = Some(id.clone());
        args.drain(i..i + 2);
    }
    let entry = match args.iter().position(|a| a == "--entry") {
        Some(i) => {
            args.remove(i);
            true
        }
        None => false,
    };
    if entry && module_id.is_none() {
        eprintln!("jsosc: --entry needs --module-id");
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
    if let Some(id) = module_id {
        compiler = compiler.module(id, entry);
    }
    let ir = match compiler.compile(&parsed.program) {
        Ok(ir) => ir,
        Err(e) => {
            let (line, col) = line_col(&source, e.span.start);
            eprintln!("{input}:{line}:{col}: error: {}", e.message);
            return ExitCode::FAILURE;
        }
    };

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
