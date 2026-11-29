//! What a module tells the modules importing it (codegen.rs "modules"):
//! which of its exports are top-level function declarations that nothing
//! reassigns. Their code gets a symbol of its own (`jsf.ID.LOCAL`), and an
//! importer calls it directly, as it calls its own module's functions, so
//! ThinLTO can inline across modules too. Only a module can assign its own
//! top-level bindings, so its source alone decides.
//!
//! An importer works this out from the imported module's source; the
//! module also writes it to an interface file (`--interface`), rewritten
//! only when it changes, for make: importers depend on it rather than on
//! the source, so editing a function's body doesn't recompile them.

use std::collections::{BTreeMap, HashSet};

use oxc_allocator::Allocator;
use oxc_ast::ast::*;
use oxc_parser::Parser;
use oxc_span::SourceType;

use crate::symbols::Symbols;

/// Exported name -> the local name of the function it exports.
pub type Interface = BTreeMap<String, String>;

pub fn of_program(program: &Program, symbols: &Symbols) -> Interface {
    let mut functions = HashSet::new();
    for stmt in &program.body {
        let f = match stmt {
            Statement::FunctionDeclaration(f) => f,
            Statement::ExportDeclaration(e) => match &e.declaration {
                Declaration::FunctionDeclaration(f) => f,
                _ => continue,
            },
            _ => continue,
        };
        let id = f.id.as_ref().unwrap();
        if !symbols.is_mutated(id.symbol_id()) {
            functions.insert(id.name.to_string());
        }
    }
    let mut out = Interface::new();
    for stmt in &program.body {
        match stmt {
            Statement::ExportNamedDeclaration(e) => {
                for s in &e.specifiers {
                    let local = s.local.name().to_string();
                    if functions.contains(&local) {
                        out.insert(s.exported.name().to_string(), local);
                    }
                }
            }
            Statement::ExportDeclaration(e) => {
                if let Declaration::FunctionDeclaration(f) = &e.declaration {
                    let name = f.id.as_ref().unwrap().name.to_string();
                    if functions.contains(&name) {
                        out.insert(name.clone(), name);
                    }
                }
            }
            _ => {}
        }
    }
    out
}

/// The interface of the module with this source (which compiles: errors
/// are the module's own compile's to report, so they give no interface).
pub fn of_source(source: &str) -> Interface {
    let allocator = Allocator::default();
    let parsed = Parser::new(&allocator, source, SourceType::mjs()).parse();
    if !parsed.diagnostics.is_empty() {
        return Interface::new();
    }
    let semantic = oxc_semantic::SemanticBuilder::new().build(&parsed.program);
    let scoping = semantic.semantic.into_scoping();
    of_program(&parsed.program, &Symbols::analyze(&parsed.program, &scoping))
}

/// One line per entry: the exported name, a tab, the local name.
pub fn to_text(i: &Interface) -> String {
    i.iter().map(|(exported, local)| format!("{exported}\t{local}\n")).collect()
}
