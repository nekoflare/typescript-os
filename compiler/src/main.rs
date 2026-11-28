//! jsosc: ahead-of-time compiler from JavaScript to LLVM IR.
//!
//! Usage: jsosc <input.js> [-o <output.ll>]

mod codegen;
mod fastpath;
mod numeric;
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

fn main() -> ExitCode {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let (input, output) = match args.as_slice() {
        [input] => (input.clone(), None),
        [input, flag, output] if flag == "-o" => (input.clone(), Some(output.clone())),
        _ => {
            eprintln!("usage: jsosc <input.js> [-o <output.ll>]");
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
        for d in parsed.diagnostics.iter() {
            match d.labels.first() {
                Some(l) => {
                    let (line, col) = line_col(&source, l.offset());
                    eprintln!("{input}:{line}:{col}: syntax error: {d}");
                }
                None => eprintln!("{input}: syntax error: {d}"),
            }
        }
        return ExitCode::FAILURE;
    }

    // Scopes, symbols and references. Its early errors aren't reported yet:
    // codegen checks the ones it relies on itself (see TODO.md).
    let scoping = oxc_semantic::SemanticBuilder::new().build(&parsed.program).semantic.into_scoping();
    let ir = match codegen::Compiler::new(&source, &scoping).compile(&parsed.program) {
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
