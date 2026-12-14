//! Compiles the machining recipe library (`rust/recipes/*.recipe`) to the portable instruction
//! tree that `src/methods.rs` interprets, at build time.
//!
//! A recipe file holds `def` blocks written in a small Python-syntax subset: assignments to one
//! name, `if`/`elif`/`else`, `while`, `for name in ctx.steps(n)`, `return`, calls (a statement
//! call or `list.append(value)`), and expressions of literals, names, lists, string-keyed
//! dictionaries, subscripts, conditional expressions, `not`, unary minus, arithmetic
//! (`+ - * / // % **`), comparisons (`< <= > >= == !=`, chained) and `and`/`or`. Function names
//! called as `ctx.name(...)` drop the `ctx.` prefix and the `ctx` argument. Anything else is a
//! build error naming the file and line, so the library cannot use a construct the interpreter
//! does not run.
use std::fmt::Write as _;

/// The instruction tree, written out as JSON.
enum J {
    Null,
    Bool(bool),
    /// An integer literal as written (without `_`), or a float in shortest round-trip form.
    Num(String),
    Str(String),
    Arr(Vec<J>),
}

impl J {
    fn s(text: &str) -> J {
        J::Str(text.to_owned())
    }
    fn write(&self, out: &mut String) {
        match self {
            J::Null => out.push_str("null"),
            J::Bool(b) => out.push_str(if *b { "true" } else { "false" }),
            J::Num(n) => out.push_str(n),
            J::Str(s) => {
                out.push('"');
                for c in s.chars() {
                    match c {
                        '"' => out.push_str("\\\""),
                        '\\' => out.push_str("\\\\"),
                        '\n' => out.push_str("\\n"),
                        '\t' => out.push_str("\\t"),
                        c if (c as u32) < 0x20 => {
                            let _ = write!(out, "\\u{:04x}", c as u32);
                        }
                        c => out.push(c),
                    }
                }
                out.push('"');
            }
            J::Arr(items) => {
                out.push('[');
                for (i, item) in items.iter().enumerate() {
                    if i > 0 {
                        out.push(',');
                    }
                    item.write(out);
                }
                out.push(']');
            }
        }
    }
}

macro_rules! arr {
    ($($e:expr),* $(,)?) => { J::Arr(vec![$($e),*]) };
}

#[derive(Debug, Clone, PartialEq)]
enum Tok {
    Name(String),
    Num(String),
    Str(String),
    Op(&'static str),
    Newline,
    Indent,
    Dedent,
    Eof,
}

const OPS: [&str; 23] = [
    "**", "//", "==", "!=", "<=", ">=", "+", "-", "*", "/", "%", "<", ">", "=", "(", ")", "[", "]", "{", "}", ",", ":", ".",
];

/// Tokens with the line each starts on.
fn tokenize(src: &str) -> Result<Vec<(Tok, usize)>, String> {
    let chars: Vec<char> = src.chars().collect();
    let (mut i, mut line, mut depth) = (0usize, 1usize, 0i32);
    let mut indents = vec![0usize];
    let mut out: Vec<(Tok, usize)> = Vec::new();
    let mut line_start = true;
    while i < chars.len() {
        if line_start && depth == 0 {
            let mut width = 0;
            while i < chars.len() && (chars[i] == ' ' || chars[i] == '\t') {
                if chars[i] == '\t' {
                    return Err(format!("line {line}: tab in indentation"));
                }
                width += 1;
                i += 1;
            }
            if i >= chars.len() {
                break;
            }
            if chars[i] == '\n' || chars[i] == '#' || chars[i] == '\r' {
                while i < chars.len() && chars[i] != '\n' {
                    i += 1;
                }
                i += 1;
                line += 1;
                continue;
            }
            line_start = false;
            if width > *indents.last().unwrap() {
                indents.push(width);
                out.push((Tok::Indent, line));
            } else {
                while width < *indents.last().unwrap() {
                    indents.pop();
                    out.push((Tok::Dedent, line));
                }
                if width != *indents.last().unwrap() {
                    return Err(format!("line {line}: inconsistent indentation"));
                }
            }
        }
        let c = chars[i];
        match c {
            '\n' => {
                if depth == 0 && !matches!(out.last(), Some((Tok::Newline, _)) | None) {
                    out.push((Tok::Newline, line));
                }
                line += 1;
                i += 1;
                // Inside brackets a line break only continues the expression.
                line_start = depth == 0;
            }
            ' ' | '\r' => i += 1,
            '#' => {
                while i < chars.len() && chars[i] != '\n' {
                    i += 1;
                }
            }
            '\\' => return Err(format!("line {line}: line continuation is not supported")),
            '"' | '\'' => {
                let start = line;
                let triple = i + 2 < chars.len() && chars[i + 1] == c && chars[i + 2] == c;
                i += if triple { 3 } else { 1 };
                let mut text = String::new();
                loop {
                    if i >= chars.len() {
                        return Err(format!("line {start}: unterminated string"));
                    }
                    if triple && chars[i] == c && i + 2 < chars.len() && chars[i + 1] == c && chars[i + 2] == c {
                        i += 3;
                        break;
                    }
                    if !triple && chars[i] == c {
                        i += 1;
                        break;
                    }
                    if !triple && chars[i] == '\n' {
                        return Err(format!("line {start}: unterminated string"));
                    }
                    if chars[i] == '\\' {
                        i += 1;
                        let e = *chars.get(i).ok_or(format!("line {line}: unterminated string"))?;
                        text.push(match e {
                            'n' => '\n',
                            't' => '\t',
                            '\\' | '\'' | '"' => e,
                            _ => return Err(format!("line {line}: unsupported escape \\{e}")),
                        });
                    } else {
                        if chars[i] == '\n' {
                            line += 1;
                        }
                        text.push(chars[i]);
                    }
                    i += 1;
                }
                out.push((Tok::Str(text), start));
            }
            c if c.is_ascii_digit() || (c == '.' && chars.get(i + 1).is_some_and(|d| d.is_ascii_digit())) => {
                let start = i;
                while i < chars.len() && (chars[i].is_ascii_alphanumeric() || chars[i] == '.' || chars[i] == '_'
                    || ((chars[i] == '+' || chars[i] == '-') && matches!(chars[i - 1], 'e' | 'E')))
                {
                    i += 1;
                }
                out.push((Tok::Num(chars[start..i].iter().collect()), line));
            }
            c if c.is_alphabetic() || c == '_' => {
                let start = i;
                while i < chars.len() && (chars[i].is_alphanumeric() || chars[i] == '_') {
                    i += 1;
                }
                out.push((Tok::Name(chars[start..i].iter().collect()), line));
            }
            _ => {
                let op = OPS
                    .iter()
                    .find(|op| op.chars().enumerate().all(|(k, o)| chars.get(i + k) == Some(&o)))
                    .ok_or(format!("line {line}: unexpected character {c:?}"))?;
                match *op {
                    "(" | "[" | "{" => depth += 1,
                    ")" | "]" | "}" => depth -= 1,
                    _ => {}
                }
                i += op.len();
                out.push((Tok::Op(op), line));
            }
        }
    }
    if !matches!(out.last(), Some((Tok::Newline, _)) | None) {
        out.push((Tok::Newline, line));
    }
    while indents.len() > 1 {
        indents.pop();
        out.push((Tok::Dedent, line));
    }
    out.push((Tok::Eof, line));
    Ok(out)
}

/// Expressions before lowering: attributes and call targets need their shape kept.
enum E {
    Lit(J),
    Var(String),
    Attr(Box<E>, String),
    Call(Box<E>, Vec<E>),
    Index(Box<E>, Box<E>),
    List(Vec<E>),
    Dict(Vec<(J, E)>),
    Choose(Box<E>, Box<E>, Box<E>),
    Unary(&'static str, Box<E>),
    Bin(&'static str, Box<E>, Box<E>),
    Bool(&'static str, Vec<E>),
    Compare(Vec<E>, Vec<&'static str>),
}

const KEYWORDS: [&str; 15] =
    ["def", "if", "elif", "else", "while", "for", "in", "return", "and", "or", "not", "True", "False", "None", "is"];

struct Parser {
    toks: Vec<(Tok, usize)>,
    at: usize,
}

type R<T> = Result<T, String>;

impl Parser {
    fn peek(&self) -> &Tok {
        &self.toks[self.at].0
    }
    fn line(&self) -> usize {
        self.toks[self.at].1
    }
    fn next(&mut self) -> Tok {
        let t = self.toks[self.at].0.clone();
        self.at += 1;
        t
    }
    fn fail<T>(&self, what: &str) -> R<T> {
        Err(format!("line {}: {what}, found {:?}", self.line(), self.peek()))
    }
    fn is_op(&self, op: &str) -> bool {
        matches!(self.peek(), Tok::Op(o) if *o == op)
    }
    fn is_kw(&self, kw: &str) -> bool {
        matches!(self.peek(), Tok::Name(n) if n == kw)
    }
    fn op(&mut self, op: &str) -> R<()> {
        if self.is_op(op) {
            self.at += 1;
            Ok(())
        } else {
            self.fail(&format!("expected {op:?}"))
        }
    }
    fn kw(&mut self, kw: &str) -> R<()> {
        if self.is_kw(kw) {
            self.at += 1;
            Ok(())
        } else {
            self.fail(&format!("expected {kw}"))
        }
    }
    fn ident(&mut self) -> R<String> {
        match self.peek() {
            Tok::Name(n) if !KEYWORDS.contains(&n.as_str()) => {
                let n = n.clone();
                self.at += 1;
                Ok(n)
            }
            _ => self.fail("expected a name"),
        }
    }

    // Statements -----------------------------------------------------------------------------

    fn file(&mut self) -> R<Vec<(String, J)>> {
        let mut functions: Vec<(String, J)> = Vec::new();
        while *self.peek() != Tok::Eof {
            self.kw("def")?;
            let name = self.ident()?;
            self.op("(")?;
            let mut params = Vec::new();
            while !self.is_op(")") {
                let p = self.ident()?;
                if p != "ctx" {
                    params.push(J::Str(p));
                }
                if !self.is_op(")") {
                    self.op(",")?;
                }
            }
            self.op(")")?;
            self.op(":")?;
            let body = self.block()?;
            if name == "require" || name == "unique_sorted" {
                continue;
            }
            let entry = arr![J::Arr(params), J::Arr(body)];
            match functions.iter_mut().find(|(n, _)| *n == name) {
                Some(slot) => slot.1 = entry,
                None => functions.push((name, entry)),
            }
        }
        Ok(functions)
    }

    /// After a `:`: an indented block, or simple statements on the same line.
    fn block(&mut self) -> R<Vec<J>> {
        let mut out = Vec::new();
        if *self.peek() != Tok::Newline {
            out.push(self.simple()?);
            if *self.peek() != Tok::Newline {
                return self.fail("expected the end of the line");
            }
            self.next();
            return Ok(out);
        }
        self.next();
        if *self.peek() != Tok::Indent {
            return self.fail("expected an indented block");
        }
        self.next();
        while !matches!(self.peek(), Tok::Dedent | Tok::Eof) {
            out.push(self.statement()?);
        }
        if *self.peek() == Tok::Dedent {
            self.next();
        }
        Ok(out)
    }

    /// One statement; an error from lowering it names the line the statement starts on.
    fn statement(&mut self) -> R<J> {
        let line = self.line();
        self.statement_at().map_err(|e| if e.starts_with("line ") { e } else { format!("line {line}: {e}") })
    }

    fn statement_at(&mut self) -> R<J> {
        if self.is_kw("if") {
            self.next();
            return self.if_rest();
        }
        if self.is_kw("while") {
            self.next();
            let test = self.expr()?;
            self.op(":")?;
            return Ok(arr![J::s("while"), lower(test)?, J::Arr(self.block()?)]);
        }
        if self.is_kw("for") {
            self.next();
            let target = self.primary()?;
            self.kw("in")?;
            let iter = self.expr()?;
            self.op(":")?;
            let E::Call(func, args) = iter else { return self.fail("for loops iterate over ctx.steps(n)") };
            if name(&func)? != "steps" || args.is_empty() {
                return self.fail("for loops iterate over ctx.steps(n)");
            }
            let count = args.into_iter().next().unwrap();
            return Ok(arr![J::s("for"), J::Str(name(&target)?), lower(count)?, J::Arr(self.block()?)]);
        }
        let s = self.simple()?;
        if *self.peek() != Tok::Newline {
            return self.fail("expected the end of the line");
        }
        self.next();
        Ok(s)
    }

    fn if_rest(&mut self) -> R<J> {
        let test = self.expr()?;
        self.op(":")?;
        let body = self.block()?;
        let orelse = if self.is_kw("elif") {
            self.next();
            vec![self.if_rest()?]
        } else if self.is_kw("else") {
            self.next();
            self.op(":")?;
            self.block()?
        } else {
            Vec::new()
        };
        Ok(arr![J::s("if"), lower(test)?, J::Arr(body), J::Arr(orelse)])
    }

    /// `return`, an assignment or a call statement.
    fn simple(&mut self) -> R<J> {
        if self.is_kw("return") {
            self.next();
            return Ok(arr![J::s("return"), lower(self.expr()?)?]);
        }
        let line = self.line();
        let e = self.expr()?;
        if self.is_op("=") {
            self.next();
            let value = self.expr()?;
            return Ok(arr![J::s("set"), J::Str(name(&e)?), lower(value)?]);
        }
        match e {
            E::Call(func, args) => match *func {
                E::Attr(target, attr) if attr == "append" => {
                    let value = args.into_iter().next().ok_or(format!("line {line}: append needs a value"))?;
                    Ok(arr![J::s("append"), J::Str(name(&target)?), lower(value)?])
                }
                func => Ok(arr![J::s("do"), lower(E::Call(Box::new(func), args))?]),
            },
            _ => Err(format!("line {line}: a statement must be a call, an assignment or a return")),
        }
    }

    // Expressions, from the loosest binding ---------------------------------------------------

    fn expr(&mut self) -> R<E> {
        let body = self.or()?;
        if self.is_kw("if") {
            self.next();
            let test = self.or()?;
            self.kw("else")?;
            let orelse = self.expr()?;
            return Ok(E::Choose(Box::new(test), Box::new(body), Box::new(orelse)));
        }
        Ok(body)
    }

    fn or(&mut self) -> R<E> {
        let mut values = vec![self.and()?];
        while self.is_kw("or") {
            self.next();
            values.push(self.and()?);
        }
        Ok(if values.len() == 1 { values.pop().unwrap() } else { E::Bool("or", values) })
    }

    fn and(&mut self) -> R<E> {
        let mut values = vec![self.not()?];
        while self.is_kw("and") {
            self.next();
            values.push(self.not()?);
        }
        Ok(if values.len() == 1 { values.pop().unwrap() } else { E::Bool("and", values) })
    }

    fn not(&mut self) -> R<E> {
        if self.is_kw("not") {
            self.next();
            return Ok(E::Unary("not", Box::new(self.not()?)));
        }
        self.compare()
    }

    fn compare(&mut self) -> R<E> {
        let mut terms = vec![self.sum()?];
        let mut ops = Vec::new();
        loop {
            let op = match self.peek() {
                Tok::Op(o @ ("<" | "<=" | ">" | ">=" | "==" | "!=")) => *o,
                Tok::Name(n) if n == "in" || n == "is" || n == "not" => {
                    return self.fail("only < <= > >= == != comparisons are supported")
                }
                _ => break,
            };
            self.next();
            ops.push(op);
            terms.push(self.sum()?);
        }
        Ok(if ops.is_empty() { terms.pop().unwrap() } else { E::Compare(terms, ops) })
    }

    fn sum(&mut self) -> R<E> {
        let mut left = self.term()?;
        while let Tok::Op(o @ ("+" | "-")) = self.peek() {
            let o = *o;
            self.next();
            left = E::Bin(o, Box::new(left), Box::new(self.term()?));
        }
        Ok(left)
    }

    fn term(&mut self) -> R<E> {
        let mut left = self.unary()?;
        while let Tok::Op(o @ ("*" | "/" | "//" | "%")) = self.peek() {
            let o = *o;
            self.next();
            left = E::Bin(o, Box::new(left), Box::new(self.unary()?));
        }
        Ok(left)
    }

    fn unary(&mut self) -> R<E> {
        if self.is_op("-") {
            self.next();
            return Ok(E::Unary("neg", Box::new(self.unary()?)));
        }
        if self.is_op("+") {
            return self.fail("unary plus is not supported");
        }
        self.power()
    }

    fn power(&mut self) -> R<E> {
        let base = self.primary()?;
        if self.is_op("**") {
            self.next();
            return Ok(E::Bin("**", Box::new(base), Box::new(self.unary()?)));
        }
        Ok(base)
    }

    fn primary(&mut self) -> R<E> {
        let mut e = self.atom()?;
        loop {
            if self.is_op("(") {
                self.next();
                let mut args = Vec::new();
                while !self.is_op(")") {
                    args.push(self.expr()?);
                    if self.is_op("=") {
                        return self.fail("keyword arguments are not supported");
                    }
                    if !self.is_op(")") {
                        self.op(",")?;
                    }
                }
                self.next();
                e = E::Call(Box::new(e), args);
            } else if self.is_op("[") {
                self.next();
                let index = self.expr()?;
                self.op("]")?;
                e = E::Index(Box::new(e), Box::new(index));
            } else if self.is_op(".") {
                self.next();
                let attr = self.ident()?;
                e = E::Attr(Box::new(e), attr);
            } else {
                return Ok(e);
            }
        }
    }

    fn atom(&mut self) -> R<E> {
        match self.next() {
            Tok::Num(text) => Ok(E::Lit(number(&text).map_err(|e| format!("line {}: {e}", self.line()))?)),
            Tok::Str(mut text) => {
                // Adjacent literals concatenate, as in Python.
                while let Tok::Str(more) = self.peek() {
                    text.push_str(more);
                    self.next();
                }
                Ok(E::Lit(J::Str(text)))
            }
            Tok::Name(n) if n == "True" => Ok(E::Lit(J::Bool(true))),
            Tok::Name(n) if n == "False" => Ok(E::Lit(J::Bool(false))),
            Tok::Name(n) if n == "None" => Ok(E::Lit(J::Null)),
            Tok::Name(n) if !KEYWORDS.contains(&n.as_str()) => Ok(E::Var(n)),
            Tok::Op("(") => {
                let e = self.expr()?;
                if self.is_op(",") {
                    return self.fail("tuples are not supported");
                }
                self.op(")")?;
                Ok(e)
            }
            Tok::Op("[") => {
                let mut items = Vec::new();
                while !self.is_op("]") {
                    items.push(self.expr()?);
                    if self.is_kw("for") {
                        return self.fail("comprehensions are not supported");
                    }
                    if !self.is_op("]") {
                        self.op(",")?;
                    }
                }
                self.next();
                Ok(E::List(items))
            }
            Tok::Op("{") => {
                let mut items = Vec::new();
                while !self.is_op("}") {
                    let key = match self.next() {
                        Tok::Str(s) => J::Str(s),
                        Tok::Num(n) => number(&n)?,
                        _ => {
                            self.at -= 1;
                            return self.fail("dictionary keys are literals");
                        }
                    };
                    self.op(":")?;
                    items.push((key, self.expr()?));
                    if !self.is_op("}") {
                        self.op(",")?;
                    }
                }
                self.next();
                Ok(E::Dict(items))
            }
            _ => {
                self.at -= 1;
                self.fail("expected an expression")
            }
        }
    }
}

/// A numeric literal: integers as written, floats in shortest round-trip form.
fn number(text: &str) -> Result<J, String> {
    let plain = text.replace('_', "");
    if plain.chars().all(|c| c.is_ascii_digit()) {
        let trimmed = plain.trim_start_matches('0');
        return Ok(J::Num(if trimmed.is_empty() { "0".into() } else { trimmed.into() }));
    }
    let v: f64 = plain.parse().map_err(|_| format!("invalid number {text}"))?;
    if !v.is_finite() {
        return Err(format!("invalid number {text}"));
    }
    let mut s = format!("{v:?}");
    if !s.contains(['.', 'e', 'E']) {
        s.push_str(".0");
    }
    Ok(J::Num(s))
}

/// A variable or `ctx.name`, as a call target, an assignment target or an append receiver.
fn name(e: &E) -> R<String> {
    match e {
        E::Var(n) => Ok(n.clone()),
        E::Attr(obj, attr) if matches!(&**obj, E::Var(v) if v == "ctx") => Ok(attr.clone()),
        _ => Err("expected a name or ctx.name".into()),
    }
}

fn lower(e: E) -> R<J> {
    Ok(match e {
        E::Lit(j) => arr![J::s("literal"), j],
        E::Var(n) => arr![J::s("var"), J::Str(n)],
        E::Attr(_, attr) => return Err(format!("attribute .{attr} is only allowed on ctx calls")),
        E::Call(func, args) => {
            let mut out = vec![J::s("call"), J::Str(name(&func)?)];
            for a in args {
                if !matches!(&a, E::Var(v) if v == "ctx") {
                    out.push(lower(a)?);
                }
            }
            J::Arr(out)
        }
        E::Index(v, i) => arr![J::s("index"), lower(*v)?, lower(*i)?],
        E::List(items) => {
            let mut out = vec![J::s("list")];
            for i in items {
                out.push(lower(i)?);
            }
            J::Arr(out)
        }
        E::Dict(items) => {
            let mut out = vec![J::s("object")];
            for (k, v) in items {
                out.push(arr![k, lower(v)?]);
            }
            J::Arr(out)
        }
        E::Choose(t, b, o) => arr![J::s("choose"), lower(*t)?, lower(*b)?, lower(*o)?],
        E::Unary(op, v) => arr![J::s(op), lower(*v)?],
        E::Bin(op, l, r) => arr![J::s(op), lower(*l)?, lower(*r)?],
        E::Bool(op, values) => {
            let mut out = vec![J::s(op)];
            for v in values {
                out.push(lower(v)?);
            }
            J::Arr(out)
        }
        E::Compare(terms, ops) => {
            let mut lowered = Vec::new();
            let mut terms = terms.into_iter();
            let mut left = terms.next().unwrap();
            for (op, right) in ops.into_iter().zip(terms) {
                // A chain shares its middle terms; they are side-effect free here, so each pair
                // lowers its own copy.
                let (l, r) = (lower(left)?, lower(clone_expr(&right))?);
                lowered.push(arr![J::s(op), l, r]);
                left = right;
            }
            if lowered.len() == 1 {
                lowered.pop().unwrap()
            } else {
                lowered.insert(0, J::s("and"));
                J::Arr(lowered)
            }
        }
    })
}

fn clone_j(j: &J) -> J {
    match j {
        J::Null => J::Null,
        J::Bool(b) => J::Bool(*b),
        J::Num(n) => J::Num(n.clone()),
        J::Str(s) => J::Str(s.clone()),
        J::Arr(a) => J::Arr(a.iter().map(clone_j).collect()),
    }
}

fn clone_expr(e: &E) -> E {
    let b = |e: &E| Box::new(clone_expr(e));
    match e {
        E::Lit(j) => E::Lit(clone_j(j)),
        E::Var(n) => E::Var(n.clone()),
        E::Attr(o, a) => E::Attr(b(o), a.clone()),
        E::Call(f, args) => E::Call(b(f), args.iter().map(clone_expr).collect()),
        E::Index(v, i) => E::Index(b(v), b(i)),
        E::List(items) => E::List(items.iter().map(clone_expr).collect()),
        E::Dict(items) => E::Dict(items.iter().map(|(k, v)| (clone_j(k), clone_expr(v))).collect()),
        E::Choose(t, x, o) => E::Choose(b(t), b(x), b(o)),
        E::Unary(op, v) => E::Unary(op, b(v)),
        E::Bin(op, l, r) => E::Bin(op, b(l), b(r)),
        E::Bool(op, values) => E::Bool(op, values.iter().map(clone_expr).collect()),
        E::Compare(terms, ops) => E::Compare(terms.iter().map(clone_expr).collect(), ops.clone()),
    }
}

/// Compiles the recipe files, in order, to one JSON object of `name: [params, body]`.
pub fn compile(files: &[(String, String)]) -> Result<String, String> {
    let mut functions: Vec<(String, J)> = Vec::new();
    for (path, src) in files {
        let toks = tokenize(src).map_err(|e| format!("{path}: {e}"))?;
        let parsed = Parser { toks, at: 0 }.file().map_err(|e| format!("{path}: {e}"))?;
        for (name, entry) in parsed {
            match functions.iter_mut().find(|(n, _)| *n == name) {
                Some(slot) => slot.1 = entry,
                None => functions.push((name, entry)),
            }
        }
    }
    let mut out = String::from("{");
    for (i, (name, entry)) in functions.iter().enumerate() {
        if i > 0 {
            out.push(',');
        }
        J::Str(name.clone()).write(&mut out);
        out.push(':');
        entry.write(&mut out);
    }
    out.push_str("}\n");
    Ok(out)
}
