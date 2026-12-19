import { BUILTINS, RESERVED, type Arm, type Entry, type Expr, type Field, type Located, type Named, type Program, type Question, type RawNode, type Routing, type Scalar, type State, type Target, type TypeExpr, type WaitEvent } from "./ast.js";
import { SyntaxDiagnostic, type Span } from "./diagnostics.js";
import { lex, type Token } from "./lexer.js";

type BuiltinType = "string" | "number" | "boolean" | "image" | "audio" | "video" | "pdf";
const BUILTIN_TYPES = new Set<string>(["string", "number", "boolean", "image", "audio", "video", "pdf"]);

class Parser {
  private readonly tokens: ReturnType<typeof lex>;
  private queue: Token[] = [];
  private last?: Token;

  constructor(source: string) { this.tokens = lex(source); }

  private peek(index = 0): Token {
    while (this.queue.length <= index) {
      const next = this.tokens.next();
      if (next.done) return this.queue.at(-1) ?? this.last!;
      this.queue.push(next.value);
    }
    return this.queue[index];
  }

  private take(): Token {
    this.last = this.peek();
    this.queue.shift();
    return this.last;
  }

  private at(text: string, lookahead = 0): boolean {
    const token = this.peek(lookahead);
    return (token.kind === "IDENT" || token.kind === "punct") && token.text === text;
  }

  private eat(text: string): boolean {
    if (!this.at(text)) return false;
    this.take();
    return true;
  }

  private error(expected: string, code = "JY002"): never {
    const { kind, text, span } = this.peek();
    throw new SyntaxDiagnostic({ code, severity: "error", span,
      message: `Expected ${expected}, found ${kind === "EOF" ? "end of input" : JSON.stringify(text)}` });
  }

  private expect(text: string): Token {
    return this.at(text) ? this.take() : this.error(JSON.stringify(text));
  }

  private span(start: Span): Span {
    const { endLine, endCol } = this.last!.span;
    return { line: start.line, col: start.col, endLine, endCol };
  }

  private name(allowReserved = false): Named {
    if (this.peek().kind !== "IDENT" || (!allowReserved && RESERVED.has(this.peek().text)))
      return this.error("identifier");
    const { text, span } = this.take();
    return { name: text, span };
  }

  private string(block = true): string {
    const { kind } = this.peek();
    return kind === "STRING" || (block && kind === "BLOCK") ? this.take().text : this.error("string literal");
  }

  private number(): number {
    return this.peek().kind === "NUMBER" ? Number(this.take().text) : this.error("number");
  }

  private literal(): Scalar {
    switch (this.peek().kind) {
      case "STRING": return this.string(false);
      case "NUMBER": return this.number();
      default:
        if (this.eat("true")) return true;
        if (this.eat("false")) return false;
        if (this.eat("null")) return null;
        return this.error("literal");
    }
  }

  private list<T>(end: string, parse: () => T, nonempty = false): T[] {
    const items: T[] = [];
    if (nonempty || !this.at(end)) {
      do { items.push(parse()); this.eat(","); } while (!this.at(end));
    }
    this.expect(end);
    return items;
  }

  private prop<T>(name: string, value: () => T): Entry<T> {
    const { span } = this.expect(name);
    this.expect(":");
    return { name, span, value: value() };
  }

  program(): Program {
    this.expect("flow");
    const flow = this.name();
    if (this.peek().kind !== "VERSION") this.error("version MAJOR.MINOR.PATCH", "JY003");
    const version = this.take().text;
    // Keep the lexer independent of semantic-version validity.
    if (!/^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)$/.test(version)
      || (this.at(".") && this.peek().span.col === this.last!.span.endCol)) {
      throw new SyntaxDiagnostic({ code: "JY003", severity: "error", span: this.last!.span, message: "Invalid version" });
    }
    this.expect("{");
    const header = this.list("}", (): Entry<string | number> => {
      const name = this.peek().text;
      switch (name) {
        case "model": case "escalate_model": return this.prop(name, () => this.string());
        case "max_calls": case "max_cost_usd": case "max_scan_items": case "max_state_tokens":
        case "max_probes": case "max_resumes":
          return this.prop(name, () => this.number());
        case "data_collection": return this.prop(name, () => {
          if (!this.at("deny") && !this.at("allow")) this.error('"deny" or "allow"');
          return this.take().text;
        });
        default: return this.error("header property");
      }
    });
    const types: Entry<TypeExpr>[] = [];
    while (this.eat("type")) {
      const name = this.name();
      this.expect("=");
      types.push({ ...name, value: this.type() });
      this.eat(",");
    }
    this.expect("input");
    const input = this.fields();
    const store = this.eat("store") ? this.fields() : undefined;
    this.expect("output");
    const output = this.outputType();
    const bindings: Entry<Expr>[] = [];
    while (this.eat("let")) {
      const binding = this.name();
      this.expect("=");
      const first = this.expect("first");
      bindings.push({ ...binding, value: this.scan("first", first.span) });
      this.eat(",");
    }
    this.expect("start");
    this.expect("->");
    const start = this.name(true);
    const nodes = [this.node()];
    while (this.peek().kind !== "EOF") {
      this.eat(",");
      if (this.peek().kind === "EOF") break;
      nodes.push(this.node());
    }
    return {
      ...flow, version, header, types, input,
      ...(store ? { store } : {}),
      output,
      ...(bindings.length ? { bindings } : {}),
      start, nodes,
    };
  }

  private fields(): Field[] {
    this.expect("{");
    return this.list("}", () => {
      const field = this.name();
      this.expect(":");
      const type = this.type();
      const value = this.eat("=") ? this.literal() : undefined;
      return { ...field, type, default: value };
    });
  }

  /** `output: Type` declares any output type; `output { ... }` is shorthand for a record. */
  private outputType(): TypeExpr {
    if (this.eat(":")) return this.type();
    if (!this.at("{")) this.error('":" or "{"');
    const { span } = this.peek();
    return { kind: "record", fields: this.fields(), span: this.span(span) };
  }

  private type(): TypeExpr {
    const first = this.postfixType();
    if (!this.eat("|")) return first;
    const members = [first];
    do members.push(this.postfixType()); while (this.eat("|"));
    return { kind: "union", members, span: this.span(first.span) };
  }

  private postfixType(): TypeExpr {
    const { span } = this.peek();
    let result: TypeExpr;
    if (this.eat("(")) {
      result = this.type();
      this.expect(")");
    } else if (this.at("{")) {
      result = { kind: "record", fields: this.fields(), span: this.span(span) };
    } else if (this.peek().kind === "STRING") {
      result = { kind: "literal", value: this.string(false), span };
    } else {
      const { name } = this.name();
      result = BUILTIN_TYPES.has(name)
        ? { kind: name as BuiltinType, span } : { kind: "alias", name, span };
    }
    while (this.eat("[")) {
      this.expect("]");
      result = { kind: "array", item: result, span: this.span(span) };
    }
    if (this.eat("?")) result = { kind: "optional", item: result, span: this.span(span) };
    return result;
  }

  private node(): RawNode {
    if (!["guard", "leaf", "judge", "escalate", "probe", "wait"].some(k => this.at(k))) this.error("node declaration");
    const kind = this.take().text;
    const node = this.name(true);
    this.expect("{");
    let result: RawNode;
    if (kind === "leaf") {
      if (!this.at("return")) this.error('"return"');
      result = { ...node, kind, target: this.target() };
    } else if (kind === "guard") {
      result = { ...node, kind, arms: this.finishArms() };
    } else if (kind === "probe") {
      const source = this.prop("source", () => this.string());
      this.eat(",");
      this.expect("params"); this.expect(":");
      const params = this.state(false);
      this.eat(",");
      this.expect("returns"); this.expect(":");
      const returns = this.type();
      const bind = this.eat("as") ? this.name() : undefined;
      this.eat(",");
      let error: Target | undefined, errorBind: Named | undefined, then: Target | undefined;
      for (let i = 0; i < 2; i++) {
        if (this.at("on") && !error) {
          this.take();
          this.expect("error");
          if (this.eat("as")) errorBind = this.name();
          error = this.arrow();
        } else if (this.at("then") && !then) {
          this.take();
          then = this.arrow();
        } else break;
      }
      if (!error) this.error('"on error"');
      if (!then) this.error('"then"');
      result = {
        ...node, kind: "probe", source, params, returns,
        ...(bind ? { bind } : {}),
        ...(errorBind ? { errorBind } : {}),
        error, then,
      };
    } else if (kind === "wait") {
      let afterSeconds: Entry<Expr> | undefined, deadline: Entry<Expr> | undefined;
      while (this.at("after_seconds") || this.at("deadline")) {
        if (this.at("after_seconds")) {
          if (afterSeconds) this.error("unique after_seconds", "JY004");
          afterSeconds = this.prop("after_seconds", () => this.expr());
        } else {
          if (deadline) this.error("unique deadline", "JY004");
          deadline = this.prop("deadline", () => this.expr());
        }
        this.eat(",");
      }
      let timer: (Located & { target: Target }) | undefined;
      let onDeadline: (Located & { target: Target }) | undefined;
      let limit: (Located & { target: Target }) | undefined;
      let cancel: (Located & { target: Target }) | undefined;
      const events: WaitEvent[] = [];
      while (this.at("on")) {
        const onSpan = this.take().span;
        if (this.eat("timer")) {
          if (timer) this.error("unique on timer", "JY009");
          const target = this.arrow();
          timer = { span: this.span(onSpan), target };
        } else if (this.eat("deadline")) {
          if (onDeadline) this.error("unique on deadline", "JY009");
          const target = this.arrow();
          onDeadline = { span: this.span(onSpan), target };
        } else if (this.eat("limit")) {
          if (limit) this.error("unique on limit", "JY009");
          const target = this.arrow();
          limit = { span: this.span(onSpan), target };
        } else if (this.eat("cancel")) {
          if (cancel) this.error("unique on cancel", "JY009");
          const target = this.arrow();
          cancel = { span: this.span(onSpan), target };
        } else if (this.eat("event")) {
          const evName = this.string(false);
          let bind: Named | undefined, type: TypeExpr | undefined;
          if (this.eat("as")) {
            bind = this.name();
            this.expect(":");
            type = this.type();
          }
          const target = this.arrow();
          events.push({ span: this.span(onSpan), name: evName, ...(bind ? { bind, type } : {}), target });
        } else {
          this.error('"timer", "event", "deadline", "limit", or "cancel"');
        }
      }
      if (!cancel) this.error('"on cancel"');
      result = {
        ...node, kind: "wait",
        ...(afterSeconds ? { afterSeconds } : {}),
        ...(deadline ? { deadline } : {}),
        ...(timer ? { timer } : {}),
        events,
        ...(onDeadline ? { onDeadline } : {}),
        ...(limit ? { limit } : {}),
        cancel,
      };
    } else {
      const model = this.at("model") && !this.questionAhead() ? this.prop("model", () => this.string()) : undefined;
      this.expect("state");
      this.expect(":");
      const state = this.state();
      this.eat(",");
      if (kind === "escalate") {
        const ask = this.ask();
        this.expect("returns"); this.expect(":");
        const returns = this.eat("output") ? undefined : this.type();
        this.eat(",");
        const maxOutputTokens = this.at("max_output_tokens") ? this.prop("max_output_tokens", () => this.number()) : undefined;
        if (maxOutputTokens) this.eat(",");
        const then = this.eat("then") ? this.arrow() : undefined;
        this.expect("on"); this.expect("error");
        result = { ...node, kind, model, state, ask, returns, maxOutputTokens, then, error: this.arrow() };
      } else {
        const opts: Entry<number>[] = [];
        while (this.thresholdAhead() && !this.questionAhead()) {
          opts.push(this.prop(this.peek().text, () => this.number()));
          this.eat(",");
        }
        const questions = [this.question()];
        this.eat(",");
        while (this.questionAhead()) {
          questions.push(this.question());
          this.eat(",");
        }
        let uncertain: Target | undefined, error: Target | undefined;
        if (this.eat("on")) {
          if (this.eat("uncertain")) {
            uncertain = this.arrow();
            if (this.eat("on")) { this.expect("error"); error = this.arrow(); }
          } else { this.expect("error"); error = this.arrow(); }
        }
        let routing: Routing;
        if (this.eat("match")) {
          const question = this.name(true);
          this.expect("{");
          routing = { kind: "match", question, branches: this.list("}", () => {
            const option = this.name();
            this.expect("->");
            return { ...option, value: this.target() };
          }, true) };
        } else {
          this.expect("route"); this.expect("{");
          const arms = this.whenArms();
          let uncertainAfter: number | undefined;
          if (arms.length && !uncertain && this.eat("on")) {
            this.expect("uncertain");
            uncertainAfter = arms.length;
            uncertain = this.arrow();
            this.whenArms(arms);
          }
          routing = { kind: "route", arms: this.finishArms(arms),
            ...(uncertainAfter === undefined ? {} : { uncertainAfter }) };
          this.expect("}");
        }
        result = { ...node, kind: "judge", model, state, questions, opts, uncertain, error, routing };
      }
    }
    this.eat(",");
    this.expect("}");
    return result;
  }

  private arrow(): Target {
    this.expect("->");
    const target = this.target();
    this.eat(",");
    return target;
  }

  private whenArms(arms: Arm[] = []): Arm[] {
    while (this.at("when")) {
      const { span } = this.take();
      arms.push({ span, test: this.expr(), target: this.arrow() });
    }
    return arms;
  }

  private finishArms(arms = this.whenArms()): Arm[] {
    const { span } = this.expect("else");
    return [...arms, { span, target: this.arrow() }];
  }

  private target(): Target {
    if (this.at("return")) {
      const { span } = this.take();
      const expr = this.expr();
      return { kind: "return", expr, span: this.span(span) };
    }
    const target = this.name(true);
    if (this.at("with") && this.at("{", 1)) {
      this.take();
      this.expect("{");
      const updates = this.list("}", () => {
        const key = this.name();
        this.expect(":");
        return { ...key, value: this.expr() };
      }, true);
      return { kind: "goto", ...target, updates, span: this.span(target.span) };
    }
    return { kind: "goto", ...target };
  }

  private state(nonempty = true): State {
    if (this.eat("[")) return this.list("]", () => {
      const root = this.expect("input");
      this.expect(".");
      const key = this.name();
      const base: Expr = { kind: "name", name: "input", span: root.span };
      const value: Expr = { kind: "field", base, name: key.name, span: this.span(root.span) };
      return { ...key, value };
    }, nonempty);
    this.expect("{");
    return this.list("}", () => {
      const key = this.name();
      this.expect(":");
      return { ...key, value: this.expr() };
    }, nonempty);
  }

  private questionAhead(): boolean {
    return this.peek().kind === "IDENT" && this.at(":", 1)
      && ["choice", "bool", "score"].some(k => this.at(k, 2)) && this.at("{", 3);
  }

  private thresholdAhead(): boolean { return this.at("min_confidence") || this.at("min_margin"); }

  private ask(): Entry<string> {
    const ask = this.prop("ask", () => this.string());
    this.eat(",");
    return ask;
  }

  private question(): Question {
    const q = this.name(true);
    this.expect(":");
    if (!["choice", "bool", "score"].some(k => this.at(k))) this.error("question kind");
    const kind = this.take().text;
    this.expect("{");
    const ask = this.ask();
    const opts: Entry<Scalar>[] = [];
    let question: Question;
    if (kind === "choice") {
      this.expect("options"); this.expect("{");
      const options = this.list("}", () => {
        const key = this.name();
        this.expect(":");
        return { ...key, value: this.string() };
      }); // cardinality is checked by JY008
      question = { ...q, kind, ask, opts, options };
    } else if (kind === "bool") {
      const yes = this.at("true") ? this.prop("true", () => this.string()) : undefined;
      this.eat(",");
      const no = yes ? this.prop("false", () => this.string()) : undefined;
      question = { ...q, kind, ask, opts, yes, no };
    } else {
      this.expect("levels"); this.expect("[");
      const levels = this.list("]", () => {
        const { span } = this.peek();
        return { name: "", span, value: this.string() };
      });
      question = { ...q, kind: "score", ask, opts, levels };
    }
    this.eat(",");
    while (!this.at("}")) {
      if (this.thresholdAhead()) opts.push(this.prop(this.peek().text, () => this.number()));
      else if (this.at("default")) opts.push(this.prop("default", () => {
        if (this.at("true") || this.at("false") || this.peek().kind === "NUMBER") return this.literal();
        return this.name().name;
      }));
      else this.error("question option or }");
      this.eat(",");
    }
    this.expect("}");
    return question;
  }

  private expr(): Expr { return this.chain(() => this.and(), "or"); }
  private and(): Expr { return this.chain(() => this.not(), "and"); }

  private not(): Expr {
    if (!this.at("not")) return this.cmp();
    const { span } = this.take();
    const operand = this.not();
    return { kind: "not", operand, span: this.span(span) };
  }

  private cmp(): Expr {
    const left = this.add();
    let op = this.peek().text;
    if (this.at("not") && this.at("in", 1)) {
      this.take(); this.take(); op = "not in";
    } else if (["==", "!=", "<", "<=", ">", ">=", "in"].some(p => this.at(p))) this.take();
    else return left;
    const right = this.add();
    return { kind: "binary", op, left, right, span: this.span(left.span) };
  }

  private add(): Expr {
    let left = this.coalesce();
    while (this.at("+") || this.at("-")) {
      const op = this.take().text;
      const right = this.coalesce();
      left = { kind: "binary", op, left, right, span: this.span(left.span) };
    }
    return left;
  }

  private coalesce(): Expr { return this.chain(() => this.post(), "??"); }

  private chain(parse: () => Expr, op: string): Expr {
    let left = parse();
    while (this.eat(op)) {
      const right = parse();
      left = { kind: "binary", op, left, right, span: this.span(left.span) };
    }
    return left;
  }

  private post(): Expr {
    let base = this.primary();
    while (this.eat(".")) {
      const field = this.name();
      base = { kind: "field", base, name: field.name, span: this.span(base.span) };
    }
    return base;
  }

  private scan(name: "any" | "first", start: Span): Expr {
    this.expect("(");
    const root = this.expect("input");
    let source: Expr = { kind: "name", name: "input", span: root.span };
    do {
      this.expect(".");
      source = { kind: "field", base: source, name: this.name().name, span: this.span(root.span) };
    } while (this.at("."));
    this.expect(",");
    const variable = this.name();
    this.expect("=>");
    const predicate = this.expr();
    this.expect(")");
    return { kind: "scan", name, source, variable, predicate, span: this.span(start) };
  }

  private primary(): Expr {
    const { span, kind } = this.peek();
    if (this.eat("(")) {
      const expr = this.expr();
      this.expect(")");
      return { ...expr, span: this.span(span) };
    }
    if (this.eat("[")) {
      const items = this.list("]", () => this.expr());
      return { kind: "array", items, span: this.span(span) };
    }
    if (this.eat("{")) {
      const fields = this.list("}", () => {
        const key = this.name();
        this.expect(":");
        return { ...key, value: this.expr() };
      });
      return { kind: "record", fields, span: this.span(span) };
    }
    if (kind === "NUMBER" || kind === "STRING" || this.at("true") || this.at("false") || this.at("null"))
      return { kind: "literal", value: this.literal(), span };
    const name = this.name(this.at("input") || this.at("answer")).name;
    if (name === "any" && this.at("(")) return this.scan(name, span);
    if (BUILTINS.has(name) && this.eat("(")) {
      const args = this.list(")", () => this.expr(), true);
      return { kind: "call", name, args, span: this.span(span) };
    }
    return { kind: "name", name, span };
  }
}

export function parseFlow(source: string): Program { return new Parser(source).program(); }
