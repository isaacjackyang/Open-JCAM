//! Bounded expansion for the virtual milling interpreter. Only numbered
//! variables and in-file subprograms are visible. Keep physical source lines.
use super::*;

struct Expression<'a> {
    text: &'a [char],
    pos: usize,
    vars: &'a HashMap<usize, f64>,
}

impl Expression<'_> {
    fn peek(&mut self) -> char {
        while self.text.get(self.pos).is_some_and(|c| c.is_whitespace()) {
            self.pos += 1;
        }
        self.text.get(self.pos).copied().unwrap_or('\0')
    }
    fn index(&mut self) -> Result<usize> {
        self.pos += 1;
        self.peek();
        let start = self.pos;
        while self.text.get(self.pos).is_some_and(char::is_ascii_digit) {
            self.pos += 1;
        }
        self.text[start..self.pos]
            .iter()
            .collect::<String>()
            .parse::<usize>()
            .ok()
            .filter(|v| (1..=999).contains(v))
            .ok_or_else(|| "expected a variable from #1 to #999".into())
    }
    fn atom(&mut self, depth: u32) -> Result<f64> {
        if depth > 32 {
            return Err("expression nesting exceeds 32".into());
        }
        let c = self.peek();
        let v = match c {
            '#' => {
                let key = self.index()?;
                *self.vars.get(&key).ok_or_else(|| format!("undefined macro variable #{key}"))?
            }
            '[' => {
                self.pos += 1;
                let v = self.calc(0, depth + 1)?;
                if self.peek() != ']' {
                    return Err("missing ] in expression".into());
                }
                self.pos += 1;
                v
            }
            '+' | '-' => {
                self.pos += 1;
                let v = self.atom(depth + 1)?;
                if c == '-' {
                    -v
                } else {
                    v
                }
            }
            'A'..='Z' | 'a'..='z' => {
                let start = self.pos;
                while self.text.get(self.pos).is_some_and(char::is_ascii_alphabetic) {
                    self.pos += 1;
                }
                let name = self.text[start..self.pos].iter().collect::<String>().to_ascii_uppercase();
                if self.peek() != '[' {
                    return Err("expected [ after function".into());
                }
                let x = self.atom(depth + 1)?;
                match name.as_str() {
                    "ABS" => x.abs(),
                    "SQRT" => x.sqrt(),
                    "SIN" => x.to_radians().sin(),
                    "COS" => x.to_radians().cos(),
                    "TAN" => x.to_radians().tan(),
                    "ROUND" => x.round(),
                    "FUP" => x.ceil(),
                    "FIX" => x.floor(),
                    _ => return Err(format!("unsupported macro function {name}")),
                }
            }
            _ => number(self.text, &mut self.pos).ok_or("expected number in macro")?.0,
        };
        if !v.is_finite() {
            return Err("non-finite macro result".into());
        }
        Ok(v)
    }
    fn calc(&mut self, min: u8, depth: u32) -> Result<f64> {
        let mut v = self.atom(depth)?;
        loop {
            let op = self.peek();
            let power = match op {
                '+' | '-' => 1,
                '*' | '/' => 2,
                _ => break,
            };
            if power < min {
                break;
            }
            self.pos += 1;
            let rhs = self.calc(power + 1, depth + 1)?;
            v = match op {
                '+' => v + rhs,
                '-' => v - rhs,
                '*' => v * rhs,
                _ => v / rhs,
            };
            if !v.is_finite() {
                return Err("non-finite macro result".into());
            }
        }
        Ok(v)
    }
}

fn expand(raw: &str, vars: &mut HashMap<usize, f64>) -> Result<String> {
    let chars: Vec<char> = raw.chars().collect();
    let mut e = Expression {
        text: &chars,
        pos: 0,
        vars,
    };
    let mut output = String::new();
    let mut comment = 0;
    let mut quoted = false;
    while e.pos < chars.len() {
        let c = chars[e.pos];
        if c == '"' && comment == 0 {
            quoted = !quoted;
        }
        if c == ';' && !quoted && comment == 0 {
            break;
        }
        if c == '(' && !quoted {
            comment += 1;
        }
        if comment == 0 && !quoted && matches!(c, '#' | '[') {
            let prefix = output.trim();
            let assignment = prefix.is_empty()
                || prefix
                    .strip_prefix(['N', 'n'])
                    .is_some_and(|s| !s.is_empty() && s.bytes().all(|b| b.is_ascii_digit()));
            if c == '#' && assignment {
                let idx = e.index()?;
                if e.peek() != '=' {
                    return Err("expected macro assignment".into());
                }
                e.pos += 1;
                let value = e.calc(0, 0)?;
                let tail = chars[e.pos..].iter().collect::<String>();
                match lex(0, &tail) {
                    Ok(Lexed::Empty) => (),
                    Ok(Lexed::Block(b)) if b.words.is_empty() && b.keywords.is_empty() && b.tool_name.is_none() => (),
                    _ => return Err("macro assignment must be on its own line".into()),
                }
                vars.insert(idx, value);
                return Ok(String::new());
            }
            let unsigned = prefix.strip_suffix(['-', '+']).unwrap_or(prefix);
            if !unsigned.ends_with(|ch: char| ch.is_ascii_alphabetic() || ch == '=') {
                return Err("expected an address before the expression".into());
            }
            let sign = if prefix.ends_with('-') { -1. } else { 1. };
            output.truncate(unsigned.len());
            let value = sign * e.atom(0)?;
            if value.abs() > 1e9 {
                return Err("macro word outside virtual range".into());
            }
            output.push_str(&value.to_string());
            output.push(' ');
            continue;
        }
        if c == ')' && !quoted && comment > 0 {
            comment -= 1;
        }
        output.push(c);
        e.pos += 1;
    }
    Ok(output)
}

fn positive(v: Option<f64>, max: usize) -> Option<usize> {
    v.filter(|x| x.fract() == 0. && *x >= 1. && *x <= max as f64).map(|x| x as usize)
}

fn condition(text: &[char], vars: &HashMap<usize, f64>) -> Result<bool> {
    let mut e = Expression { text, pos: 0, vars };
    let a = e.calc(0, 0)?;
    e.peek();
    let start = e.pos;
    while text.get(e.pos).is_some_and(char::is_ascii_alphabetic) {
        e.pos += 1;
    }
    let cmp = text[start..e.pos].iter().collect::<String>();
    let b = e.calc(0, 0)?;
    if e.peek() != '\0' {
        return Err("unexpected text in WHILE condition".into());
    }
    match cmp.as_str() {
        "LT" => Ok(a < b),
        "LE" => Ok(a <= b),
        "EQ" => Ok(a == b),
        "NE" => Ok(a != b),
        "GT" => Ok(a > b),
        "GE" => Ok(a >= b),
        _ => Err("expected LT, LE, EQ, NE, GT or GE".into()),
    }
}

// Resolve the matching END before executing a loop. Never scan beyond a
// program label or jump into a different subprogram.
fn loops(lines: &[&str]) -> Result<HashMap<usize, (usize, Vec<char>)>> {
    let mut jumps = HashMap::new();
    let mut open: Vec<(usize, u8, Vec<char>)> = Vec::new();
    for (i, raw) in lines.iter().enumerate() {
        let line = i + 1;
        let mut s = raw.trim_start();
        if let Some(rest) = s.strip_prefix(['n', 'N']) {
            s = rest.trim_start_matches(|c: char| c.is_ascii_digit()).trim_start();
        }
        if !s.starts_with(['W', 'w', 'E', 'e', 'O', 'o']) {
            continue;
        }
        if s.starts_with(['O', 'o']) && !open.is_empty() {
            return Err(format!("line {line}: WHILE crosses a program boundary"));
        }
        let upper = s.split(';').next().unwrap_or("").trim().to_ascii_uppercase();
        let err = || format!("line {line}: expected matched WHILE [condition] DO1 … END1, with IDs 1–3");
        let id = |v: &str| v.trim().parse::<u8>().ok().filter(|v| (1..=3).contains(v)).ok_or_else(err);
        if let Some(cond) = upper.strip_prefix("WHILE") {
            let (expr, suffix) = cond.trim().strip_prefix('[').and_then(|t| t.rsplit_once(']')).ok_or_else(err)?;
            let key = id(suffix.trim().strip_prefix("DO").ok_or_else(err)?)?;
            if open.iter().any(|&(_, prev, _)| prev == key) {
                return Err(err());
            }
            open.push((i, key, expr.chars().collect()));
        } else if let Some(end) = upper.strip_prefix("END") {
            if end.trim_start().starts_with(|c: char| c.is_ascii_digit()) {
                let (begin, key, expr) = open.pop().ok_or_else(err)?;
                if id(end)? != key {
                    return Err(err());
                }
                jumps.insert(begin, (i, expr));
                jumps.insert(i, (begin, vec![]));
            }
        }
    }
    if let Some((i, _, _)) = open.last() {
        return Err(format!("line {}: WHILE has no END", i + 1));
    }
    Ok(jumps)
}

pub(super) fn read(lines: &[&str], run: &mut Run<'_>) -> Result<(Vec<Block>, usize)> {
    let jumps = loops(lines)?;
    let mut iterations = HashMap::new();
    let mut labels = HashMap::new();
    for (i, raw) in lines.iter().enumerate() {
        if raw.trim_start().starts_with(['o', 'O']) {
            if let Lexed::Block(b) = lex(i + 1, raw)? {
                if let Some(id) = positive(b.value('O'), 99999999) {
                    if labels.insert(id, i).is_some() {
                        return Err(format!("line {}: duplicate O{id}", i + 1));
                    }
                }
            }
        }
    }
    let mut blocks = Vec::new();
    let mut vars = HashMap::new();
    let mut deleted = 0;
    let mut stack: Vec<(usize, usize, usize, usize)> = Vec::new();
    let (mut ip, mut bytes, mut steps) = (0, 0usize, 0usize);
    let mut ended = false;
    while ip < lines.len() {
        let line = ip + 1;
        let raw = lines[ip].trim();
        ip += 1;
        bytes = bytes.saturating_add(raw.len());
        steps += 1;
        if steps > 1_000_000 || bytes > 64 * 1024 * 1024 {
            return Err(format!("line {line}: subprogram expansion limit exceeded"));
        }
        if ended && raw.starts_with(['O', 'o']) {
            break;
        }
        if let Some((target, expr)) = jumps.get(&(line - 1)) {
            if ended {
                continue;
            }
            if *target < line - 1 {
                ip = *target;
            } else if !condition(expr, &vars).map_err(|e| format!("line {line}: {e}"))? {
                ip = target + 1;
            } else {
                let count = iterations.entry(line).or_insert(0);
                *count += 1;
                if *count > 10000 {
                    return Err(format!("line {line}: WHILE exceeds 10000 iterations"));
                }
            }
            continue;
        }
        let expanded;
        let text = if !raw.starts_with('/') && raw.contains(['#', '[']) {
            expanded = expand(raw, &mut vars).map_err(|e| format!("line {line}: {e}"))?;
            expanded.as_str()
        } else {
            raw
        };
        let b = match lex(line, text)? {
            Lexed::Empty => continue,
            Lexed::Deleted => {
                deleted += 1;
                if deleted == 1 {
                    run.warn(
                        line,
                        "block-delete lines (/) are skipped, as with the block-delete switch on".into(),
                    );
                }
                continue;
            }
            Lexed::Block(b) => b,
        };
        if !ended && b.has_code('M', 980) {
            if b.words.iter().any(|w| !"NMPL".contains(w.letter))
                || !b.keywords.is_empty()
                || b.codes('M').len() != 1
                || ['L', 'P'].iter().any(|&c| b.words.iter().filter(|w| w.letter == c).count() > 1)
            {
                return Err(format!("line {line}: M98 must be a separate call"));
            }
            let id = positive(b.value('P'), 99999999).ok_or_else(|| format!("line {line}: invalid M98 P number"))?;
            let count = positive(b.value('L').or(Some(1.)), 10000).ok_or_else(|| format!("line {line}: invalid M98 repeat count"))?;
            let start = *labels
                .get(&id)
                .ok_or_else(|| format!("line {line}: M98 cannot find O{id} in this file"))?;
            if !matches!(lex(start+1,lines[start])?,Lexed::Block(ref header) if header.words.len()==1 && header.keywords.is_empty() && header.tool_name.is_none())
            {
                return Err(format!("line {}: O{id} must be a standalone subprogram label", start + 1));
            }
            if stack.len() >= 16 || stack.iter().any(|&(_, s, _, _)| s == start) {
                return Err(format!("line {line}: recursive or too deeply nested M98 call"));
            }
            stack.push((ip, start, count, line));
            ip = start + 1;
        } else if b.has_code('M', 990) && !stack.is_empty() {
            if b.words.iter().any(|w| !"NM".contains(w.letter)) || b.codes('M').len() != 1 || !b.keywords.is_empty() {
                return Err(format!("line {line}: expected standalone M99"));
            }
            let (back, start, count, call) = stack.pop().unwrap();
            if count > 1 {
                stack.push((back, start, count - 1, call));
                ip = start + 1;
            } else {
                ip = back;
            }
        } else {
            if !stack.is_empty() && (b.has('O') || b.has_code('M', 20) || b.has_code('M', 300)) {
                return Err(format!("line {line}: expected M99 before the next program"));
            }
            ended |= b.has_code('M', 20) || b.has_code('M', 300) || b.has_code('M', 990);
            blocks.push(b);
        }
    }
    if let Some((_, _, _, line)) = stack.last() {
        return Err(format!("line {line}: missing M99 in called program"));
    }
    Ok((blocks, deleted))
}
