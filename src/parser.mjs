// 计量规程 DSL 的词法与语法分析。
//
// 文法（左闭右开窗口 [from,to)，时间为同一生产日的分钟数）：
//   statement := meterDecl | usageDecl | allocationDecl
//   meterDecl  := 'meter' IDENT ':' ('cumulative'|'interval') UNIT
//                 ['modulo' INTEGER] ['of' IDENT]
//   usageDecl  := 'usage' IDENT '=' expression
//   allocationDecl := 'allocation' IDENT '=' IDENT 'share' IDENT
//   expression := term { ('+' | '-') term }
//   term       := primary [ '[' INTEGER ',' INTEGER ')' ]
//   primary    := 'power' '(' expression ',' window ')'
//               | ('delta'|'energy') '(' IDENT ')'
//               | IDENT | '(' expression ')'
//
// 四种计量语义在 AST 上显式区分：
//   读取瞬间(count 观测)、计量覆盖区间(window/span)、累计计数(cumulative meter)、已换算用量(delta/energy 流)。

const IDENT_RE = /[A-Za-z_][A-Za-z0-9_]*/y;

function tokenize(source) {
  const text = source.toString('utf8');
  const tokens = [];
  let line = 1;
  let col = 1;
  let i = 0;
  const push = (type, value) => tokens.push({ type, value, line, col });
  while (i < text.length) {
    const ch = text[i];
    if (ch === '\n') {
      push('NEWLINE', '\n');
      i++;
      line++;
      col = 1;
      continue;
    }
    if (ch === ' ' || ch === '\t' || ch === '\r') {
      i++;
      col++;
      continue;
    }
    if (ch === '#') {
      while (i < text.length && text[i] !== '\n') i++;
      continue;
    }
    if (ch >= '0' && ch <= '9') {
      let j = i;
      while (j < text.length && text[j] >= '0' && text[j] <= '9') j++;
      push('NUMBER', text.slice(i, j));
      col += j - i;
      i = j;
      continue;
    }
    if (/[A-Za-z_]/.test(ch)) {
      IDENT_RE.lastIndex = i;
      const m = IDENT_RE.exec(text);
      push('IDENT', m[0]);
      col += m[0].length;
      i = IDENT_RE.lastIndex;
      continue;
    }
    if (':,()[]+-='.includes(ch)) {
      push(ch, ch);
      i++;
      col++;
      continue;
    }
    const err = { line, col };
    throw new Error(`词法错误：无法识别字符 ${JSON.stringify(ch)} @${err.line}:${err.col}`);
  }
  push('EOF', null);
  return tokens;
}

export function parseProgram(source) {
  const text = source.toString('utf8');
  const lines = text.split('\n');
  const statements = [];
  const syntaxErrors = [];
  let tokens;
  try {
    tokens = tokenize(source);
  } catch (e) {
    return { statements, syntaxErrors: [{ code: 'LEXICAL', message: e.message }], lines };
  }
  let p = 0;
  const peek = () => tokens[p];
  const next = () => tokens[p++];
  const at = type => peek().type === type;
  const eat = type => {
    if (!at(type)) {
      const t = peek();
      throw new Error(`语法错误：第 ${t.line} 行期望 '${type}'，实际为 ${JSON.stringify(t.value)}`);
    }
    return next();
  };
  const eatIdent = () => {
    const t = eat('IDENT');
    return t.value;
  };

  function parseWindow() {
    const start = eat('[').line;
    const a = Number(eat('NUMBER').value);
    eat(',');
    const b = Number(eat('NUMBER').value);
    eat(')');
    return { window: [a, b], line: start };
  }

  function parsePrimary() {
    if (at('(')) {
      next();
      const expr = parseExpression();
      eat(')');
      return expr;
    }
    if (at('IDENT')) {
      const t = next();
      if (t.value === 'power') {
        eat('(');
        const inner = parseExpression();
        eat(',');
        const { window, line } = parseWindow();
        eat(')');
        return { type: 'power', expr: inner, window, line };
      }
      if (t.value === 'delta' || t.value === 'energy') {
        eat('(');
        const meter = eatIdent();
        eat(')');
        return { type: t.value, meter, line: t.line };
      }
      return { type: 'ref', name: t.value, line: t.line };
    }
    const t = peek();
    throw new Error(`语法错误：第 ${t.line} 行出现意外符号 ${JSON.stringify(t.value)}`);
  }

  function parseTerm() {
    let node = parsePrimary();
    if (at('[')) {
      const { window, line } = parseWindow();
      node = { type: 'window', expr: node, window, line };
    }
    return node;
  }

  function parseExpression() {
    let node = parseTerm();
    while (at('+') || at('-')) {
      const op = next();
      const rhs = parseTerm();
      node = { type: op.value === '+' ? 'add' : 'sub', a: node, b: rhs, line: op.line };
    }
    return node;
  }

  function parseStatement() {
    const kw = eatIdent();
    if (kw === 'meter') {
      const name = eatIdent();
      eat(':');
      const mode = eatIdent();
      if (mode !== 'cumulative' && mode !== 'interval') {
        throw new Error(`语法错误：表 ${name} 的类型必须是 cumulative 或 interval，实际为 ${mode}`);
      }
      const unit = eatIdent();
      let modulo = null;
      let parent = null;
      while (at('IDENT')) {
        const opt = next().value;
        if (opt === 'modulo') modulo = Number(eat('NUMBER').value);
        else if (opt === 'of') parent = eatIdent();
        else throw new Error(`语法错误：meter 声明中不支持的子句 '${opt}'`);
      }
      return { kind: 'meter', name, mode, unit, modulo, parent, line: peek().line };
    }
    if (kw === 'usage') {
      const name = eatIdent();
      eat('=');
      const expr = parseExpression();
      return { kind: 'usage', name, expr, line: peek().line };
    }
    if (kw === 'allocation') {
      const name = eatIdent();
      eat('=');
      const source = eatIdent();
      const shareKw = eatIdent();
      if (shareKw !== 'share') throw new Error(`语法错误：allocation 需要 'share' 关键字，实际为 ${shareKw}`);
      const table = eatIdent();
      return { kind: 'allocation', name, source, table, line: peek().line };
    }
    throw new Error(`语法错误：不认识的声明关键字 '${kw}'（可用 meter/usage/allocation）`);
  }

  while (!at('EOF')) {
    while (at('NEWLINE')) next();
    if (at('EOF')) break;
    const checkpoint = p;
    try {
      const stmt = parseStatement();
      statements.push(stmt);
      if (!at('EOF') && !at('NEWLINE')) {
        const t = peek();
        throw new Error(`语法错误：第 ${t.line} 行语句结束后存在多余符号 ${JSON.stringify(t.value)}`);
      }
    } catch (e) {
      syntaxErrors.push({ code: 'SYNTAX', message: e.message });
      // 跳到下一行继续，尽量一次给出全部语法错误
      while (!at('EOF') && tokens[p].line === tokens[checkpoint].line) p++;
    }
  }
  return { statements, syntaxErrors, lines };
}
