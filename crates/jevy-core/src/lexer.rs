//! Lazy tokenizer. Like the reference generator, it reports a lexical error only when the
//! parser pulls the offending token, so earlier syntax errors win.

use crate::diagnostics::{Diagnostic, Span};
use crate::json::quote;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum TokenKind {
    Ident,
    Str,
    Block,
    Number,
    Version,
    Punct,
    Eof,
}

impl TokenKind {
    pub fn as_str(self) -> &'static str {
        match self {
            TokenKind::Ident => "IDENT",
            TokenKind::Str => "STRING",
            TokenKind::Block => "BLOCK",
            TokenKind::Number => "NUMBER",
            TokenKind::Version => "VERSION",
            TokenKind::Punct => "punct",
            TokenKind::Eof => "EOF",
        }
    }
}

#[derive(Clone, Debug, PartialEq)]
pub struct Token {
    pub kind: TokenKind,
    pub text: String,
    pub span: Span,
}

/// ECMAScript `\s`.
pub fn is_js_space(c: char) -> bool {
    matches!(c, '\t' | '\n' | '\u{000B}' | '\u{000C}' | '\r' | ' ' | '\u{00A0}' | '\u{1680}' | '\u{2000}'..='\u{200A}'
        | '\u{2028}' | '\u{2029}' | '\u{202F}' | '\u{205F}' | '\u{3000}' | '\u{FEFF}')
}

fn dedent(text: &str) -> String {
    let normalized = text.replace("\r\n", "\n").replace('\r', "\n");
    let mut lines: Vec<&str> = normalized.split('\n').collect();
    if lines.first() == Some(&"") {
        lines.remove(0);
    }
    if lines.len() > 1 && lines.last().is_some_and(|l| l.chars().all(|c| c == ' ' || c == '\t')) {
        lines.pop();
    }
    let indent = lines
        .iter()
        .filter(|line| line.chars().any(|c| c != ' ' && c != '\t'))
        .map(|line| line.chars().take_while(|c| *c == ' ' || *c == '\t').count())
        .min()
        .unwrap_or(usize::MAX);
    lines.iter().map(|line| line.chars().skip(indent).collect::<String>()).collect::<Vec<_>>().join("\n")
}

pub struct Lexer {
    chars: Vec<char>,
    offset: usize,
    line: u32,
    col: u32,
    done: bool,
}

impl Lexer {
    pub fn new(source: &str) -> Self {
        Lexer { chars: source.chars().collect(), offset: 0, line: 1, col: 1, done: false }
    }

    pub fn is_done(&self) -> bool {
        self.done
    }

    fn at(&self, i: usize) -> Option<char> {
        self.chars.get(i).copied()
    }

    fn starts_with(&self, text: &str) -> bool {
        text.chars().enumerate().all(|(i, c)| self.at(self.offset + i) == Some(c))
    }

    fn advance(&mut self) -> char {
        let c = self.chars[self.offset];
        self.offset += 1;
        if c == '\r' || c == '\n' {
            if c == '\r' && self.at(self.offset) == Some('\n') {
                self.offset += 1;
            }
            self.line += 1;
            self.col = 1;
        } else {
            self.col += c.len_utf16() as u32;
        }
        c
    }

    fn span_from(&self, line: u32, col: u32) -> Span {
        Span { line, col, end_line: self.line, end_col: self.col }
    }

    /// The next token, or the lexical error (`JY001`) that stops the reference generator.
    pub fn next_token(&mut self) -> Result<Token, Diagnostic> {
        while let Some(c) = self.at(self.offset) {
            if is_js_space(c) {
                self.advance();
                continue;
            }
            if self.starts_with("//") {
                while self.at(self.offset).is_some_and(|c| c != '\r' && c != '\n') {
                    self.advance();
                }
                continue;
            }
            let (line, col, start) = (self.line, self.col, self.offset);
            let fail = |lexer: &Lexer, message: String| Diagnostic::error("JY001", message, lexer.span_from(line, col));
            let token = |lexer: &Lexer, kind: TokenKind, text: String| Token { kind, text, span: lexer.span_from(line, col) };

            if self.starts_with("\"\"\"") {
                for _ in 0..3 {
                    self.advance();
                }
                let content = self.offset;
                while self.offset < self.chars.len() && !self.starts_with("\"\"\"") {
                    self.advance();
                }
                if self.offset == self.chars.len() {
                    return Err(fail(self, "Unterminated block string".into()));
                }
                let value = dedent(&self.chars[content..self.offset].iter().collect::<String>());
                for _ in 0..3 {
                    self.advance();
                }
                return Ok(token(self, TokenKind::Block, value));
            }
            if c == '"' {
                self.advance();
                let mut value = String::new();
                while self.at(self.offset).is_some_and(|c| c != '"') {
                    if matches!(self.at(self.offset), Some('\r' | '\n')) {
                        return Err(fail(self, "Unterminated string".into()));
                    }
                    let next = self.advance();
                    if next != '\\' {
                        value.push(next);
                        continue;
                    }
                    if self.offset == self.chars.len() {
                        return Err(fail(self, "Unterminated string escape".into()));
                    }
                    match self.advance() {
                        '"' => value.push('"'),
                        '\\' => value.push('\\'),
                        'n' => value.push('\n'),
                        't' => value.push('\t'),
                        'u' => {
                            if self.at(self.offset) != Some('{') {
                                return Err(fail(self, "Expected { after unicode escape".into()));
                            }
                            self.advance();
                            let hex_start = self.offset;
                            while self.at(self.offset).is_some_and(|c| c.is_ascii_hexdigit()) {
                                self.advance();
                            }
                            let hex: String = self.chars[hex_start..self.offset].iter().collect();
                            let cp = u32::from_str_radix(&hex, 16).ok().filter(|cp| *cp <= 0x10FFFF);
                            match (self.at(self.offset), cp) {
                                (Some('}'), Some(cp)) => {
                                    self.advance();
                                    // A lone surrogate is legal in JavaScript but not in Rust strings.
                                    value.push(char::from_u32(cp).unwrap_or('\u{FFFD}'));
                                }
                                _ => return Err(fail(self, "Invalid unicode escape".into())),
                            }
                        }
                        _ => return Err(fail(self, "Unknown string escape".into())),
                    }
                }
                if self.offset == self.chars.len() {
                    return Err(fail(self, "Unterminated string".into()));
                }
                self.advance();
                return Ok(token(self, TokenKind::Str, value));
            }
            let text = |lexer: &Lexer| lexer.chars[start..lexer.offset].iter().collect::<String>();
            if c.is_ascii_alphabetic() || c == '_' {
                self.advance();
                while let Some(next) = self.at(self.offset) {
                    let dash = next == '-' && self.at(self.offset + 1) != Some('>');
                    if !(next.is_ascii_alphanumeric() || next == '_' || dash) {
                        break;
                    }
                    self.advance();
                }
                return Ok(token(self, TokenKind::Ident, text(self)));
            }
            if c.is_ascii_digit() {
                let digits = |lexer: &mut Lexer| {
                    while lexer.at(lexer.offset).is_some_and(|c| c.is_ascii_digit()) {
                        lexer.advance();
                    }
                };
                digits(self);
                let mut dots = 0;
                while self.at(self.offset) == Some('.')
                    && self.at(self.offset + 1).is_some_and(|c| c.is_ascii_digit())
                    && dots < 2
                {
                    self.advance();
                    digits(self);
                    dots += 1;
                }
                let kind = if dots == 2 { TokenKind::Version } else { TokenKind::Number };
                return Ok(token(self, kind, text(self)));
            }
            let pair: String = self.chars[self.offset..(self.offset + 2).min(self.chars.len())].iter().collect();
            if ["->", "=>", "==", "!=", "<=", ">=", "??"].contains(&pair.as_str()) {
                self.advance();
                self.advance();
            } else {
                // JavaScript indexes UTF-16 units: an astral character fails on its high surrogate.
                if !"{}[]():,.|?=<>+-".contains(c) {
                    let shown = if c.len_utf16() == 2 {
                        let mut units = [0u16; 2];
                        c.encode_utf16(&mut units);
                        format!("\"\\u{:04x}\"", units[0])
                    } else {
                        quote(&c.to_string())
                    };
                    self.offset += 1;
                    self.col += 1;
                    return Err(fail(self, format!("Unexpected character {shown}")));
                }
                self.advance();
            }
            return Ok(token(self, TokenKind::Punct, text(self)));
        }
        self.done = true;
        let span = Span { line: self.line, col: self.col, end_line: self.line, end_col: self.col };
        Ok(Token { kind: TokenKind::Eof, text: String::new(), span })
    }
}

/// Every token through `EOF`, or the first lexical error.
pub fn lex(source: &str) -> Result<Vec<Token>, Diagnostic> {
    let mut lexer = Lexer::new(source);
    let mut tokens = Vec::new();
    loop {
        let token = lexer.next_token()?;
        let eof = token.kind == TokenKind::Eof;
        tokens.push(token);
        if eof {
            return Ok(tokens);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn version_and_number_tokens_have_exclusive_ends() {
        let tokens = lex("1.2.3 4.05\n  word").unwrap();
        let summary: Vec<_> = tokens.iter().map(|t| (t.kind, t.text.as_str(), t.span)).collect();
        assert_eq!(summary, vec![
            (TokenKind::Version, "1.2.3", Span { line: 1, col: 1, end_line: 1, end_col: 6 }),
            (TokenKind::Number, "4.05", Span { line: 1, col: 7, end_line: 1, end_col: 11 }),
            (TokenKind::Ident, "word", Span { line: 2, col: 3, end_line: 2, end_col: 7 }),
            (TokenKind::Eof, "", Span { line: 2, col: 7, end_line: 2, end_col: 7 }),
        ]);
    }

    #[test]
    fn decodes_escapes_without_interpolation() {
        let tokens = lex(r#""A\n\t\"\\\u{1F680}""#).unwrap();
        assert_eq!(tokens[0].text, "A\n\t\"\\🚀");
    }

    #[test]
    fn dedents_block_strings() {
        let tokens = lex("\"\"\"\r\n    First\r\n      nested\r\n\r\n    Last\r\n  \"\"\"").unwrap();
        assert_eq!(tokens[0].text, "First\n  nested\n\nLast");
    }

    #[test]
    fn dashes_join_identifiers_except_before_arrows() {
        let tokens = lex("score-key a->b").unwrap();
        let texts: Vec<_> = tokens.iter().map(|t| t.text.as_str()).collect();
        assert_eq!(texts, ["score-key", "a", "->", "b", ""]);
    }
}
