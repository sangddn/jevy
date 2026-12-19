//! Recursive-descent parser. Every production mirrors `src/parser.ts`, including which token
//! a diagnostic points to, so error spans match the reference exactly.

use crate::ast::*;
use crate::diagnostics::{Diagnostic, Span};
use crate::json::quote;
use crate::lexer::{Lexer, Token, TokenKind};
use std::collections::VecDeque;

/// Expressions and types deeper than this report `JY002` instead of exhausting the stack.
const MAX_DEPTH: usize = 200;

type Parse<T> = Result<T, Diagnostic>;

struct Parser {
    lexer: Lexer,
    queue: VecDeque<Token>,
    last: Option<Token>,
    depth: usize,
}

fn too_deep() -> Diagnostic {
    Diagnostic::error("JY002", "Flow is too deeply nested", Span::START)
}

impl Parser {
    fn peek_at(&mut self, index: usize) -> Parse<Token> {
        while self.queue.len() <= index {
            if self.lexer.is_done() {
                return Ok(self.queue.back().or(self.last.as_ref()).cloned().expect("EOF token"));
            }
            let token = self.lexer.next_token()?;
            self.queue.push_back(token);
        }
        Ok(self.queue[index].clone())
    }

    fn peek(&mut self) -> Parse<Token> {
        self.peek_at(0)
    }

    fn take(&mut self) -> Parse<Token> {
        let token = self.peek()?;
        self.queue.pop_front();
        self.last = Some(token.clone());
        Ok(token)
    }

    fn at_ahead(&mut self, text: &str, lookahead: usize) -> Parse<bool> {
        let token = self.peek_at(lookahead)?;
        Ok(matches!(token.kind, TokenKind::Ident | TokenKind::Punct) && token.text == text)
    }

    fn at(&mut self, text: &str) -> Parse<bool> {
        self.at_ahead(text, 0)
    }

    fn eat(&mut self, text: &str) -> Parse<bool> {
        if !self.at(text)? {
            return Ok(false);
        }
        self.take()?;
        Ok(true)
    }

    fn error_with<T>(&mut self, expected: &str, code: &str) -> Parse<T> {
        let token = self.peek()?;
        let found = if token.kind == TokenKind::Eof { "end of input".to_owned() } else { quote(&token.text) };
        Err(Diagnostic::error(code, format!("Expected {expected}, found {found}"), token.span))
    }

    fn error<T>(&mut self, expected: &str) -> Parse<T> {
        self.error_with(expected, "JY002")
    }

    fn expect(&mut self, text: &str) -> Parse<Token> {
        if self.at(text)? {
            self.take()
        } else {
            self.error(&quote(text))
        }
    }

    fn span(&self, start: Span) -> Span {
        let last = self.last.as_ref().expect("a token was taken").span;
        Span { line: start.line, col: start.col, end_line: last.end_line, end_col: last.end_col }
    }

    fn name_allowing(&mut self, allow_reserved: bool) -> Parse<Named> {
        let token = self.peek()?;
        if token.kind != TokenKind::Ident || (!allow_reserved && is_reserved(&token.text)) {
            return self.error("identifier");
        }
        let token = self.take()?;
        Ok(Named { name: token.text, span: token.span })
    }

    fn name(&mut self) -> Parse<Named> {
        self.name_allowing(false)
    }

    fn string(&mut self, block: bool) -> Parse<String> {
        let kind = self.peek()?.kind;
        if kind == TokenKind::Str || (block && kind == TokenKind::Block) {
            Ok(self.take()?.text)
        } else {
            self.error("string literal")
        }
    }

    fn number(&mut self) -> Parse<f64> {
        if self.peek()?.kind == TokenKind::Number {
            // Digits and dots only; overly long literals become Infinity, as in JavaScript.
            Ok(self.take()?.text.parse::<f64>().unwrap_or(f64::INFINITY))
        } else {
            self.error("number")
        }
    }

    fn literal(&mut self) -> Parse<Scalar> {
        match self.peek()?.kind {
            TokenKind::Str => Ok(Scalar::Str(self.string(false)?)),
            TokenKind::Number => Ok(Scalar::Num(self.number()?)),
            _ => {
                if self.eat("true")? {
                    Ok(Scalar::Bool(true))
                } else if self.eat("false")? {
                    Ok(Scalar::Bool(false))
                } else if self.eat("null")? {
                    Ok(Scalar::Null)
                } else {
                    self.error("literal")
                }
            }
        }
    }

    fn list<T>(&mut self, end: &str, nonempty: bool, mut parse: impl FnMut(&mut Self) -> Parse<T>) -> Parse<Vec<T>> {
        let mut items = Vec::new();
        if nonempty || !self.at(end)? {
            loop {
                items.push(parse(self)?);
                self.eat(",")?;
                if self.at(end)? {
                    break;
                }
            }
        }
        self.expect(end)?;
        Ok(items)
    }

    fn prop<T>(&mut self, name: &str, value: impl FnOnce(&mut Self) -> Parse<T>) -> Parse<Entry<T>> {
        let span = self.expect(name)?.span;
        self.expect(":")?;
        Ok(Entry { name: name.to_owned(), span, value: value(self)? })
    }

    fn program(&mut self) -> Parse<Program> {
        self.expect("flow")?;
        let flow = self.name()?;
        if self.peek()?.kind != TokenKind::Version {
            return self.error_with("version MAJOR.MINOR.PATCH", "JY003");
        }
        let version = self.take()?.text;
        let adjacent_dot = self.at(".")? && self.peek()?.span.col == self.last.as_ref().unwrap().span.end_col;
        if !valid_semver(&version) || adjacent_dot {
            let span = self.last.as_ref().unwrap().span;
            return Err(Diagnostic::error("JY003", "Invalid version", span));
        }
        self.expect("{")?;
        let header = self.list("}", false, |p| {
            let name = p.peek()?.text;
            match name.as_str() {
                "model" | "escalate_model" => p.prop(&name, |p| Ok(HeaderValue::Str(p.string(true)?))),
                "max_scan_items" | "max_calls" | "max_probes" | "max_resumes" | "max_cost_usd" | "max_state_tokens" => {
                    p.prop(&name, |p| Ok(HeaderValue::Num(p.number()?)))
                }
                "data_collection" => p.prop(&name, |p| {
                    if !p.at("deny")? && !p.at("allow")? {
                        return p.error("\"deny\" or \"allow\"");
                    }
                    Ok(HeaderValue::Str(p.take()?.text))
                }),
                _ => p.error("header property"),
            }
        })?;
        let mut types = Vec::new();
        while self.eat("type")? {
            let name = self.name()?;
            self.expect("=")?;
            let value = self.ty()?;
            types.push(Entry { name: name.name, span: name.span, value });
            self.eat(",")?;
        }
        self.expect("input")?;
        let input = self.fields()?;
        let store = if self.eat("store")? { Some(self.fields()?) } else { None };
        self.expect("output")?;
        let output = self.output_type()?;
        let mut bindings = Vec::new();
        while self.eat("let")? {
            let name = self.name()?;
            self.expect("=")?;
            let span = self.expect("first")?.span;
            bindings.push(Entry { name: name.name, span: name.span, value: self.scan(true, span)? });
            self.eat(",")?;
        }
        self.expect("start")?;
        self.expect("->")?;
        let start = self.name_allowing(true)?;
        let mut nodes = vec![self.node()?];
        while self.peek()?.kind != TokenKind::Eof {
            self.eat(",")?;
            if self.peek()?.kind == TokenKind::Eof {
                break;
            }
            nodes.push(self.node()?);
        }
        Ok(Program { name: flow.name, span: flow.span, version, header, types, input, store, output, bindings, start, nodes })
    }

    fn fields(&mut self) -> Parse<Vec<Field>> {
        self.expect("{")?;
        self.list("}", false, |p| {
            let field = p.name()?;
            p.expect(":")?;
            let ty = p.ty()?;
            let default = if p.eat("=")? { Some(p.literal()?) } else { None };
            Ok(Field { name: field.name, span: field.span, ty, default })
        })
    }

    /// `output: Type` declares any output type; `output { ... }` is shorthand for a record.
    fn output_type(&mut self) -> Parse<TypeExpr> {
        if self.eat(":")? {
            return self.ty();
        }
        if !self.at("{")? {
            return self.error("\":\" or \"{\"");
        }
        let span = self.peek()?.span;
        let fields = self.fields()?;
        Ok(TypeExpr { kind: TypeExprKind::Record(fields), span: self.span(span) })
    }

    fn ty(&mut self) -> Parse<TypeExpr> {
        self.depth += 1;
        if self.depth > MAX_DEPTH {
            return Err(too_deep());
        }
        let result = self.union_type();
        self.depth -= 1;
        result
    }

    fn union_type(&mut self) -> Parse<TypeExpr> {
        let first = self.postfix_type()?;
        if !self.eat("|")? {
            return Ok(first);
        }
        let start = first.span;
        let mut members = vec![first];
        loop {
            members.push(self.postfix_type()?);
            if !self.eat("|")? {
                break;
            }
        }
        Ok(TypeExpr { kind: TypeExprKind::Union(members), span: self.span(start) })
    }

    fn postfix_type(&mut self) -> Parse<TypeExpr> {
        let span = self.peek()?.span;
        let mut result = if self.eat("(")? {
            let inner = self.ty()?;
            self.expect(")")?;
            inner
        } else if self.at("{")? {
            let fields = self.fields()?;
            TypeExpr { kind: TypeExprKind::Record(fields), span: self.span(span) }
        } else if self.peek()?.kind == TokenKind::Str {
            TypeExpr { kind: TypeExprKind::Literal(self.string(false)?), span }
        } else {
            let name = self.name()?.name;
            let kind = match name.as_str() {
                "string" => TypeExprKind::String,
                "number" => TypeExprKind::Number,
                "boolean" => TypeExprKind::Boolean,
                _ => match MediaKind::from_name(&name) {
                    Some(kind) => TypeExprKind::Media(kind),
                    None => TypeExprKind::Alias(name),
                },
            };
            TypeExpr { kind, span }
        };
        while self.eat("[")? {
            self.expect("]")?;
            result = TypeExpr { kind: TypeExprKind::Array(Box::new(result)), span: self.span(span) };
        }
        if self.eat("?")? {
            result = TypeExpr { kind: TypeExprKind::Optional(Box::new(result)), span: self.span(span) };
        }
        Ok(result)
    }

    fn node(&mut self) -> Parse<Node> {
        let mut known = false;
        for kind in ["guard", "leaf", "judge", "escalate", "probe", "wait"] {
            known |= self.at(kind)?;
        }
        if !known {
            return self.error("node declaration");
        }
        let kind = self.take()?.text;
        let node = self.name_allowing(true)?;
        self.expect("{")?;
        let result = match kind.as_str() {
            "leaf" => {
                if !self.at("return")? {
                    return self.error("\"return\"");
                }
                NodeKind::Leaf { target: self.target()? }
            }
            "guard" => NodeKind::Guard { arms: self.arms()? },
            "probe" => {
                let source = self.prop("source", |p| p.string(true))?;
                self.eat(",")?;
                self.expect("params")?;
                self.expect(":")?;
                let params = self.state_with(false)?;
                self.eat(",")?;
                self.expect("returns")?;
                self.expect(":")?;
                let returns = self.ty()?;
                let bind = if self.eat("as")? { Some(self.name()?) } else { None };
                self.eat(",")?;
                let (mut error, mut error_bind, mut then) = (None, None, None);
                for _ in 0..2 {
                    if self.at("on")? && error.is_none() {
                        self.take()?;
                        self.expect("error")?;
                        if self.eat("as")? {
                            error_bind = Some(self.name()?);
                        }
                        error = Some(self.arrow()?);
                    } else if self.at("then")? && then.is_none() {
                        self.take()?;
                        then = Some(self.arrow()?);
                    } else {
                        break;
                    }
                }
                let Some(error) = error else { return self.error("\"on error\"") };
                let Some(then) = then else { return self.error("\"then\"") };
                NodeKind::Probe { source, params, returns, bind, error_bind, error, then }
            }
            "wait" => {
                let (mut after_seconds, mut deadline) = (None, None);
                while self.at("after_seconds")? || self.at("deadline")? {
                    if self.at("after_seconds")? {
                        if after_seconds.is_some() {
                            return self.error_with("unique after_seconds", "JY004");
                        }
                        after_seconds = Some(self.prop("after_seconds", |p| p.expr())?);
                    } else {
                        if deadline.is_some() {
                            return self.error_with("unique deadline", "JY004");
                        }
                        deadline = Some(self.prop("deadline", |p| p.expr())?);
                    }
                    self.eat(",")?;
                }
                let (mut timer, mut on_deadline, mut limit, mut cancel) = (None, None, None, None);
                let mut events = Vec::new();
                while self.at("on")? {
                    let on_span = self.take()?.span;
                    if self.eat("timer")? {
                        if timer.is_some() {
                            return self.error_with("unique on timer", "JY009");
                        }
                        let target = self.arrow()?;
                        timer = Some(WaitArm { span: self.span(on_span), target });
                    } else if self.eat("deadline")? {
                        if on_deadline.is_some() {
                            return self.error_with("unique on deadline", "JY009");
                        }
                        let target = self.arrow()?;
                        on_deadline = Some(WaitArm { span: self.span(on_span), target });
                    } else if self.eat("limit")? {
                        if limit.is_some() {
                            return self.error_with("unique on limit", "JY009");
                        }
                        let target = self.arrow()?;
                        limit = Some(WaitArm { span: self.span(on_span), target });
                    } else if self.eat("cancel")? {
                        if cancel.is_some() {
                            return self.error_with("unique on cancel", "JY009");
                        }
                        let target = self.arrow()?;
                        cancel = Some(WaitArm { span: self.span(on_span), target });
                    } else if self.eat("event")? {
                        let ev_name = self.string(false)?;
                        let (bind, ty) = if self.eat("as")? {
                            let bind = self.name()?;
                            self.expect(":")?;
                            let ty = self.ty()?;
                            (Some(bind), Some(ty))
                        } else {
                            (None, None)
                        };
                        let target = self.arrow()?;
                        events.push(WaitEvent { span: self.span(on_span), name: ev_name, bind, ty, target });
                    } else {
                        return self.error("\"timer\", \"event\", \"deadline\", \"limit\", or \"cancel\"");
                    }
                }
                let Some(cancel) = cancel else { return self.error("\"on cancel\"") };
                NodeKind::Wait { after_seconds, deadline, timer, events, on_deadline, limit, cancel }
            }
            _ => {
                let model = if self.at("model")? && !self.question_ahead()? {
                    Some(self.prop("model", |p| p.string(true))?)
                } else {
                    None
                };
                self.expect("state")?;
                self.expect(":")?;
                let state = self.state()?;
                self.eat(",")?;
                if kind == "escalate" {
                    let ask = self.ask()?;
                    self.expect("returns")?;
                    self.expect(":")?;
                    let returns = if self.eat("output")? { None } else { Some(self.ty()?) };
                    self.eat(",")?;
                    let max_output_tokens = if self.at("max_output_tokens")? {
                        let entry = self.prop("max_output_tokens", |p| p.number())?;
                        self.eat(",")?;
                        Some(entry)
                    } else {
                        None
                    };
                    let then = if self.eat("then")? { Some(self.arrow()?) } else { None };
                    self.expect("on")?;
                    self.expect("error")?;
                    let error = self.arrow()?;
                    NodeKind::Escalate { model, state, ask, returns, max_output_tokens, then, error }
                } else {
                    let mut opts = Vec::new();
                    while self.threshold_ahead()? && !self.question_ahead()? {
                        let name = self.peek()?.text;
                        opts.push(self.prop(&name, |p| p.number())?);
                        self.eat(",")?;
                    }
                    let mut questions = vec![self.question()?];
                    self.eat(",")?;
                    while self.question_ahead()? {
                        questions.push(self.question()?);
                        self.eat(",")?;
                    }
                    let (mut uncertain, mut error) = (None, None);
                    if self.eat("on")? {
                        if self.eat("uncertain")? {
                            uncertain = Some(self.arrow()?);
                            if self.eat("on")? {
                                self.expect("error")?;
                                error = Some(self.arrow()?);
                            }
                        } else {
                            self.expect("error")?;
                            error = Some(self.arrow()?);
                        }
                    }
                    let routing = if self.eat("match")? {
                        let question = self.name_allowing(true)?;
                        self.expect("{")?;
                        let branches = self.list("}", true, |p| {
                            let option = p.name()?;
                            p.expect("->")?;
                            Ok(Entry { name: option.name, span: option.span, value: p.target()? })
                        })?;
                        Routing::Match { question, branches }
                    } else {
                        self.expect("route")?;
                        self.expect("{")?;
                        let mut arms = Vec::new();
                        self.when_arms(&mut arms)?;
                        let mut uncertain_after = None;
                        if !arms.is_empty() && uncertain.is_none() && self.eat("on")? {
                            self.expect("uncertain")?;
                            uncertain_after = Some(arms.len());
                            uncertain = Some(self.arrow()?);
                            self.when_arms(&mut arms)?;
                        }
                        let arms = self.finish_arms(arms)?;
                        self.expect("}")?;
                        Routing::Route { arms, uncertain_after }
                    };
                    NodeKind::Judge { model, state, opts, questions, uncertain, error, routing }
                }
            }
        };
        self.eat(",")?;
        self.expect("}")?;
        Ok(Node { name: node.name, span: node.span, kind: result })
    }

    fn arrow(&mut self) -> Parse<Target> {
        self.expect("->")?;
        let target = self.target()?;
        self.eat(",")?;
        Ok(target)
    }

    fn when_arms(&mut self, arms: &mut Vec<Arm>) -> Parse<()> {
        while self.at("when")? {
            let span = self.take()?.span;
            let test = self.expr()?;
            arms.push(Arm { span, test: Some(test), target: self.arrow()? });
        }
        Ok(())
    }

    fn arms(&mut self) -> Parse<Vec<Arm>> {
        let mut arms = Vec::new();
        self.when_arms(&mut arms)?;
        self.finish_arms(arms)
    }

    fn finish_arms(&mut self, mut arms: Vec<Arm>) -> Parse<Vec<Arm>> {
        let span = self.expect("else")?.span;
        arms.push(Arm { span, test: None, target: self.arrow()? });
        Ok(arms)
    }

    fn target(&mut self) -> Parse<Target> {
        if self.at("return")? {
            let span = self.take()?.span;
            let expr = self.expr()?;
            return Ok(Target { kind: TargetKind::Return(expr), span: self.span(span) });
        }
        let name = self.name_allowing(true)?;
        if self.at("with")? && self.at_ahead("{", 1)? {
            self.take()?;
            self.expect("{")?;
            let updates = self.list("}", true, |p| {
                let key = p.name()?;
                p.expect(":")?;
                Ok(Entry { name: key.name, span: key.span, value: p.expr()? })
            })?;
            let span = self.span(name.span);
            return Ok(Target { kind: TargetKind::Goto { name: name.name, updates }, span });
        }
        Ok(Target { kind: TargetKind::Goto { name: name.name, updates: Vec::new() }, span: name.span })
    }

    fn state(&mut self) -> Parse<Vec<Entry<Expr>>> {
        self.state_with(true)
    }

    fn state_with(&mut self, nonempty: bool) -> Parse<Vec<Entry<Expr>>> {
        if self.eat("[")? {
            return self.list("]", nonempty, |p| {
                let root = p.expect("input")?;
                p.expect(".")?;
                let key = p.name()?;
                let base = Expr { kind: ExprKind::Name("input".into()), span: root.span };
                let value = Expr {
                    kind: ExprKind::Field { base: Box::new(base), name: key.name.clone() },
                    span: p.span(root.span),
                };
                Ok(Entry { name: key.name, span: key.span, value })
            });
        }
        self.expect("{")?;
        self.list("}", nonempty, |p| {
            let key = p.name()?;
            p.expect(":")?;
            Ok(Entry { name: key.name, span: key.span, value: p.expr()? })
        })
    }

    fn question_ahead(&mut self) -> Parse<bool> {
        if self.peek()?.kind != TokenKind::Ident || !self.at_ahead(":", 1)? {
            return Ok(false);
        }
        let mut kind = false;
        for k in ["choice", "bool", "score"] {
            kind |= self.at_ahead(k, 2)?;
        }
        Ok(kind && self.at_ahead("{", 3)?)
    }

    fn threshold_ahead(&mut self) -> Parse<bool> {
        Ok(self.at("min_confidence")? || self.at("min_margin")?)
    }

    fn ask(&mut self) -> Parse<Entry<String>> {
        let ask = self.prop("ask", |p| p.string(true))?;
        self.eat(",")?;
        Ok(ask)
    }

    fn question(&mut self) -> Parse<Question> {
        let q = self.name_allowing(true)?;
        self.expect(":")?;
        let mut known = false;
        for k in ["choice", "bool", "score"] {
            known |= self.at(k)?;
        }
        if !known {
            return self.error("question kind");
        }
        let kind = self.take()?.text;
        self.expect("{")?;
        let ask = self.ask()?;
        let kind = match kind.as_str() {
            "choice" => {
                self.expect("options")?;
                self.expect("{")?;
                // Cardinality is checked by JY008.
                let options = self.list("}", false, |p| {
                    let key = p.name()?;
                    p.expect(":")?;
                    Ok(Entry { name: key.name, span: key.span, value: p.string(true)? })
                })?;
                QuestionKind::Choice { options }
            }
            "bool" => {
                let yes = if self.at("true")? { Some(self.prop("true", |p| p.string(true))?) } else { None };
                self.eat(",")?;
                let no = if yes.is_some() { Some(self.prop("false", |p| p.string(true))?) } else { None };
                QuestionKind::Bool { yes, no }
            }
            _ => {
                self.expect("levels")?;
                self.expect("[")?;
                let levels = self.list("]", false, |p| {
                    let span = p.peek()?.span;
                    Ok(Entry { name: String::new(), span, value: p.string(true)? })
                })?;
                QuestionKind::Score { levels }
            }
        };
        self.eat(",")?;
        let mut opts = Vec::new();
        while !self.at("}")? {
            if self.threshold_ahead()? {
                let name = self.peek()?.text;
                opts.push(self.prop(&name, |p| Ok(Scalar::Num(p.number()?)))?);
            } else if self.at("default")? {
                opts.push(self.prop("default", |p| {
                    if p.at("true")? || p.at("false")? || p.peek()?.kind == TokenKind::Number {
                        p.literal()
                    } else {
                        Ok(Scalar::Str(p.name()?.name))
                    }
                })?);
            } else {
                return self.error("question option or }");
            }
            self.eat(",")?;
        }
        self.expect("}")?;
        Ok(Question { name: q.name, span: q.span, ask, opts, kind })
    }

    fn expr(&mut self) -> Parse<Expr> {
        self.depth += 1;
        if self.depth > MAX_DEPTH {
            return Err(too_deep());
        }
        let result = self.chain(Self::and, "or");
        self.depth -= 1;
        result
    }

    fn and(&mut self) -> Parse<Expr> {
        self.chain(Self::not, "and")
    }

    fn not(&mut self) -> Parse<Expr> {
        if !self.at("not")? {
            return self.cmp();
        }
        self.depth += 1;
        if self.depth > MAX_DEPTH {
            return Err(too_deep());
        }
        let span = self.take()?.span;
        let operand = self.not()?;
        self.depth -= 1;
        Ok(Expr { kind: ExprKind::Not(Box::new(operand)), span: self.span(span) })
    }

    fn cmp(&mut self) -> Parse<Expr> {
        let left = self.add()?;
        let op = if self.at("not")? && self.at_ahead("in", 1)? {
            self.take()?;
            self.take()?;
            "not in".to_owned()
        } else {
            let mut found = None;
            for op in ["==", "!=", "<", "<=", ">", ">=", "in"] {
                if self.at(op)? {
                    found = Some(op);
                    break;
                }
            }
            match found {
                Some(op) => {
                    self.take()?;
                    op.to_owned()
                }
                None => return Ok(left),
            }
        };
        let right = self.add()?;
        let span = self.span(left.span);
        Ok(Expr { kind: ExprKind::Binary { op, left: Box::new(left), right: Box::new(right) }, span })
    }

    fn add(&mut self) -> Parse<Expr> {
        let mut left = self.coalesce()?;
        while self.at("+")? || self.at("-")? {
            let op = self.take()?.text;
            let right = self.coalesce()?;
            let span = self.span(left.span);
            left = Expr { kind: ExprKind::Binary { op, left: Box::new(left), right: Box::new(right) }, span };
        }
        Ok(left)
    }

    fn coalesce(&mut self) -> Parse<Expr> {
        self.chain(Self::post, "??")
    }

    fn chain(&mut self, parse: fn(&mut Self) -> Parse<Expr>, op: &str) -> Parse<Expr> {
        let mut left = parse(self)?;
        while self.eat(op)? {
            let right = parse(self)?;
            let span = self.span(left.span);
            left = Expr { kind: ExprKind::Binary { op: op.to_owned(), left: Box::new(left), right: Box::new(right) }, span };
        }
        Ok(left)
    }

    fn post(&mut self) -> Parse<Expr> {
        let mut base = self.primary()?;
        while self.eat(".")? {
            let field = self.name()?;
            let span = self.span(base.span);
            base = Expr { kind: ExprKind::Field { base: Box::new(base), name: field.name }, span };
        }
        Ok(base)
    }

    fn scan(&mut self, first: bool, start: Span) -> Parse<Expr> {
        self.expect("(")?;
        let span = self.expect("input")?.span;
        let mut source = Expr { kind: ExprKind::Name("input".into()), span };
        loop {
            self.expect(".")?;
            let name = self.name()?.name;
            source = Expr { kind: ExprKind::Field { base: Box::new(source), name }, span: self.span(span) };
            if !self.at(".")? {
                break;
            }
        }
        self.expect(",")?;
        let variable = self.name()?;
        self.expect("=>")?;
        let predicate = Box::new(self.expr()?);
        self.expect(")")?;
        Ok(Expr { kind: ExprKind::Scan { first, source: Box::new(source), variable, predicate }, span: self.span(start) })
    }

    fn primary(&mut self) -> Parse<Expr> {
        let Token { span, kind, .. } = self.peek()?;
        if self.eat("(")? {
            let expr = self.expr()?;
            self.expect(")")?;
            return Ok(Expr { kind: expr.kind, span: self.span(span) });
        }
        if self.eat("[")? {
            let items = self.list("]", false, |p| p.expr())?;
            return Ok(Expr { kind: ExprKind::Array(items), span: self.span(span) });
        }
        if self.eat("{")? {
            let fields = self.list("}", false, |p| {
                let key = p.name()?;
                p.expect(":")?;
                Ok(Entry { name: key.name, span: key.span, value: p.expr()? })
            })?;
            return Ok(Expr { kind: ExprKind::Record(fields), span: self.span(span) });
        }
        if kind == TokenKind::Number || kind == TokenKind::Str || self.at("true")? || self.at("false")? || self.at("null")? {
            return Ok(Expr { kind: ExprKind::Literal(self.literal()?), span });
        }
        let allow = self.at("input")? || self.at("answer")?;
        let name = self.name_allowing(allow)?.name;
        if name == "any" && self.at("(")? {
            return self.scan(false, span);
        }
        if BUILTINS.contains(&name.as_str()) && self.eat("(")? {
            let args = self.list(")", true, |p| p.expr())?;
            return Ok(Expr { kind: ExprKind::Call { name, args }, span: self.span(span) });
        }
        Ok(Expr { kind: ExprKind::Name(name), span })
    }
}

fn valid_semver(version: &str) -> bool {
    let parts: Vec<&str> = version.split('.').collect();
    parts.len() == 3
        && parts.iter().all(|p| !p.is_empty() && p.bytes().all(|b| b.is_ascii_digit()) && (p.len() == 1 || !p.starts_with('0')))
}

/// Parses a flow, stopping at the first syntax diagnostic (`JY001`–`JY003`).
pub fn parse_flow(source: &str) -> Result<Program, Diagnostic> {
    Parser { lexer: Lexer::new(source), queue: VecDeque::new(), last: None, depth: 0 }.program()
}

#[cfg(test)]
mod tests {
    use super::*;

    const FLOW: &str = "flow T 0.2.0 {}\ninput { x: string }\nOUTPUT\nstart -> a\nleaf a { return \"ok\" }";

    fn output(decl: &str) -> Result<TypeExpr, Diagnostic> {
        parse_flow(&FLOW.replace("OUTPUT", decl)).map(|program| program.output)
    }

    #[test]
    fn output_takes_a_record_block_or_any_type() {
        let block = output("output { value: string }").unwrap();
        assert!(matches!(&block.kind, TypeExprKind::Record(fields) if fields.len() == 1 && fields[0].name == "value"));
        assert_eq!((block.span.line, block.span.col, block.span.end_col), (3, 8, 25));
        assert!(matches!(output("output: { value: string }").unwrap().kind, TypeExprKind::Record(_)));
        assert!(matches!(output(r#"output: "a" | "b""#).unwrap().kind, TypeExprKind::Union(m) if m.len() == 2));
        assert_eq!(output("output: boolean").unwrap().kind, TypeExprKind::Boolean);
        assert_eq!(output("output: Lane").unwrap().kind, TypeExprKind::Alias("Lane".into()));
    }

    #[test]
    fn output_without_a_type_and_sensitive_annotations_are_syntax_errors() {
        let missing = output("output string").unwrap_err();
        assert_eq!((missing.code.as_str(), missing.message.as_str()), ("JY002", r#"Expected ":" or "{", found "string""#));
        let annotated = parse_flow(&FLOW.replace("x: string", "x: string @sensitive")).unwrap_err();
        assert_eq!((annotated.code.as_str(), annotated.message.as_str()), ("JY001", r#"Unexpected character "@""#));
    }
}
