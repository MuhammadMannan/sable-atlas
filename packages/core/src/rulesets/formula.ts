/**
 * Safe, deterministic recursive-descent expression and dice formula parser (ADR 0009).
 *
 * Security guarantees:
 * - Zero `eval`, `Function`, or dynamic code execution.
 * - Explicit function allowlist (`floor`, `ceil`, `round`, `abs`, `min`, `max`, `clamp`).
 * - Variable lookup strictly uses `Object.hasOwn` and blocks prototype properties.
 * - Hard limits on expression length, AST depth, node count, dice counts, and numeric range.
 */

export const MAX_FORMULA_LENGTH = 512;
export const MAX_AST_DEPTH = 32;
export const MAX_AST_NODES = 128;
export const MAX_DICE_COUNT = 100;
export const MAX_DICE_SIDES = 1000;
export const MAX_NUMERIC_MAGNITUDE = 1e12;

export type FormulaErrorCode =
  | 'syntax'
  | 'unknown-variable'
  | 'unknown-function'
  | 'arity'
  | 'division-by-zero'
  | 'dice-not-allowed'
  | 'limit-exceeded'
  | 'numeric-overflow';

export type FormulaError = {
  ok: false;
  code: FormulaErrorCode;
  message: string;
};

export type FormulaAst =
  | { kind: 'number'; value: number }
  | { kind: 'variable'; path: string[] }
  | {
      kind: 'dice';
      count: number;
      sides: number;
      keep?: { mode: 'kh' | 'kl'; amount: number };
    }
  | { kind: 'unary'; op: '+' | '-'; operand: FormulaAst }
  | {
      kind: 'binary';
      op: '+' | '-' | '*' | '/' | '%';
      left: FormulaAst;
      right: FormulaAst;
    }
  | { kind: 'call'; name: ApprovedFunction; args: FormulaAst[] };

export const APPROVED_FUNCTIONS = [
  'floor',
  'ceil',
  'round',
  'abs',
  'min',
  'max',
  'clamp',
] as const;

export type ApprovedFunction = (typeof APPROVED_FUNCTIONS)[number];

const FUNCTION_SET = new Set<string>(APPROVED_FUNCTIONS);
const FORBIDDEN_SEGMENTS = new Set(['__proto__', 'constructor', 'prototype']);

export type ParseFormulaResult = { ok: true; ast: FormulaAst } | FormulaError;

export type FormulaEvalResult = { ok: true; value: number } | FormulaError;

export type DieRoll = {
  sides: number;
  values: number[];
  kept: number[];
  total: number;
};

export type RollFormulaResult =
  { ok: true; total: number; rolls: DieRoll[] } | FormulaError;

type Token =
  | { kind: 'number'; value: number }
  | { kind: 'variable'; path: string[] }
  | {
      kind: 'dice';
      count: number;
      sides: number;
      keep?: { mode: 'kh' | 'kl'; amount: number };
    }
  | { kind: 'ident'; name: string }
  | { kind: 'op'; op: '+' | '-' | '*' | '/' | '%' }
  | { kind: 'lparen' }
  | { kind: 'rparen' }
  | { kind: 'comma' };

const fail = (code: FormulaErrorCode, message: string): FormulaError => ({
  ok: false,
  code,
  message,
});

function isDigit(ch: string): boolean {
  return ch >= '0' && ch <= '9';
}

function isIdentStart(ch: string): boolean {
  return (ch >= 'a' && ch <= 'z') || (ch >= 'A' && ch <= 'Z') || ch === '_';
}

function isIdentPart(ch: string): boolean {
  return isIdentStart(ch) || isDigit(ch) || ch === '-';
}

function tokenize(source: string): { ok: true; tokens: Token[] } | FormulaError {
  if (source.length > MAX_FORMULA_LENGTH) {
    return fail(
      'limit-exceeded',
      `Formula exceeds maximum length of ${String(MAX_FORMULA_LENGTH)} characters.`,
    );
  }

  const tokens: Token[] = [];
  let i = 0;

  while (i < source.length) {
    const ch = source[i] ?? '';
    if (ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r') {
      i += 1;
      continue;
    }

    if (ch === '(') {
      tokens.push({ kind: 'lparen' });
      i += 1;
      continue;
    }
    if (ch === ')') {
      tokens.push({ kind: 'rparen' });
      i += 1;
      continue;
    }
    if (ch === ',') {
      tokens.push({ kind: 'comma' });
      i += 1;
      continue;
    }
    if (ch === '+' || ch === '-' || ch === '*' || ch === '/' || ch === '%') {
      tokens.push({ kind: 'op', op: ch });
      i += 1;
      continue;
    }

    if (ch === '@') {
      i += 1;
      const start = i;
      while (i < source.length && (isIdentPart(source[i] ?? '') || source[i] === '.')) {
        i += 1;
      }
      const raw = source.slice(start, i);
      if (!raw) return fail('syntax', 'Expected variable path after "@".');
      const path = raw.split('.');
      for (const seg of path) {
        if (!seg || FORBIDDEN_SEGMENTS.has(seg) || !isIdentStart(seg[0] ?? '')) {
          return fail('syntax', `Invalid variable segment "${seg}" in "@${raw}".`);
        }
      }
      tokens.push({ kind: 'variable', path });
      continue;
    }

    if (isDigit(ch) || ch === '.') {
      const start = i;
      let seenDot = false;
      while (i < source.length) {
        const cur = source[i] ?? '';
        if (isDigit(cur)) {
          i += 1;
        } else if (cur === '.' && !seenDot) {
          seenDot = true;
          i += 1;
        } else {
          break;
        }
      }
      // Check for dice notation right after an integer: e.g. 2d6, 4d6kh3, 2d20kl1
      if (!seenDot && (source[i] === 'd' || source[i] === 'D')) {
        const count = Number(source.slice(start, i));
        i += 1;
        const sidesStart = i;
        while (i < source.length && isDigit(source[i] ?? '')) i += 1;
        if (sidesStart === i) {
          return fail('syntax', 'Expected die size after "d".');
        }
        const sides = Number(source.slice(sidesStart, i));
        if (!Number.isInteger(count) || count < 1 || count > MAX_DICE_COUNT) {
          return fail(
            'limit-exceeded',
            `Dice count must be between 1 and ${String(MAX_DICE_COUNT)}.`,
          );
        }
        if (!Number.isInteger(sides) || sides < 2 || sides > MAX_DICE_SIDES) {
          return fail(
            'limit-exceeded',
            `Die sides must be between 2 and ${String(MAX_DICE_SIDES)}.`,
          );
        }
        let keep: { mode: 'kh' | 'kl'; amount: number } | undefined;
        const rest = source.slice(i, i + 2).toLowerCase();
        if (rest === 'kh' || rest === 'kl') {
          i += 2;
          const keepStart = i;
          while (i < source.length && isDigit(source[i] ?? '')) i += 1;
          if (keepStart === i) {
            return fail('syntax', `Expected count after "${rest}".`);
          }
          const amount = Number(source.slice(keepStart, i));
          if (!Number.isInteger(amount) || amount < 1 || amount > count) {
            return fail(
              'limit-exceeded',
              `Keep count must be between 1 and ${String(count)}.`,
            );
          }
          keep = { mode: rest, amount };
        }
        tokens.push({
          kind: 'dice',
          count,
          sides,
          ...(keep ? { keep } : {}),
        });
        continue;
      }

      const raw = source.slice(start, i);
      const value = Number(raw);
      if (!Number.isFinite(value) || raw === '.') {
        return fail('syntax', `Invalid number "${raw}".`);
      }
      if (Math.abs(value) > MAX_NUMERIC_MAGNITUDE) {
        return fail(
          'numeric-overflow',
          `Numeric literal "${raw}" exceeds allowed magnitude.`,
        );
      }
      tokens.push({ kind: 'number', value });
      continue;
    }

    if (isIdentStart(ch)) {
      const start = i;
      while (i < source.length && isIdentPart(source[i] ?? '')) i += 1;
      const ident = source.slice(start, i);
      // Support shorthand `d20` (implied count of 1)
      if ((ident[0] === 'd' || ident[0] === 'D') && ident.length > 1) {
        const tail = ident.slice(1);
        if (/^\d+$/.test(tail)) {
          const sides = Number(tail);
          if (sides < 2 || sides > MAX_DICE_SIDES) {
            return fail(
              'limit-exceeded',
              `Die sides must be between 2 and ${String(MAX_DICE_SIDES)}.`,
            );
          }
          tokens.push({ kind: 'dice', count: 1, sides });
          continue;
        }
      }
      tokens.push({ kind: 'ident', name: ident });
      continue;
    }

    return fail('syntax', `Unexpected character "${ch}" at position ${String(i)}.`);
  }

  return { ok: true, tokens };
}

/** Parses a formula string into a validated AST without executing any code. */
export function parseFormula(
  expression: string,
  options: { allowDice?: boolean } = {},
): ParseFormulaResult {
  const trimmed = expression.trim();
  if (!trimmed) return fail('syntax', 'Formula cannot be empty.');
  const tokenized = tokenize(trimmed);
  if (!tokenized.ok) return tokenized;

  const { tokens } = tokenized;
  const allowDice = options.allowDice ?? true;
  let pos = 0;
  let nodes = 0;

  const bumpNode = (): FormulaError | undefined => {
    nodes += 1;
    if (nodes > MAX_AST_NODES) {
      return fail(
        'limit-exceeded',
        `Formula exceeds maximum node count (${String(MAX_AST_NODES)}).`,
      );
    }
    return undefined;
  };

  const peek = () => tokens[pos];
  const consume = () => tokens[pos++];

  function parseExpression(depth: number): ParseFormulaResult {
    if (depth > MAX_AST_DEPTH) {
      return fail(
        'limit-exceeded',
        `Formula nesting exceeds maximum depth (${String(MAX_AST_DEPTH)}).`,
      );
    }
    let left = parseTerm(depth + 1);
    if (!left.ok) return left;

    for (;;) {
      const tok = peek();
      if (tok?.kind !== 'op' || (tok.op !== '+' && tok.op !== '-')) break;
      consume();
      const right = parseTerm(depth + 1);
      if (!right.ok) return right;
      const err = bumpNode();
      if (err) return err;
      left = {
        ok: true,
        ast: { kind: 'binary', op: tok.op, left: left.ast, right: right.ast },
      };
    }
    return left;
  }

  function parseTerm(depth: number): ParseFormulaResult {
    if (depth > MAX_AST_DEPTH) {
      return fail(
        'limit-exceeded',
        `Formula nesting exceeds maximum depth (${String(MAX_AST_DEPTH)}).`,
      );
    }
    let left = parseUnary(depth + 1);
    if (!left.ok) return left;

    for (;;) {
      const tok = peek();
      if (tok?.kind !== 'op' || (tok.op !== '*' && tok.op !== '/' && tok.op !== '%'))
        break;
      consume();
      const right = parseUnary(depth + 1);
      if (!right.ok) return right;
      const err = bumpNode();
      if (err) return err;
      left = {
        ok: true,
        ast: { kind: 'binary', op: tok.op, left: left.ast, right: right.ast },
      };
    }
    return left;
  }

  function parseUnary(depth: number): ParseFormulaResult {
    if (depth > MAX_AST_DEPTH) {
      return fail(
        'limit-exceeded',
        `Formula nesting exceeds maximum depth (${String(MAX_AST_DEPTH)}).`,
      );
    }
    const tok = peek();
    if (tok?.kind === 'op' && (tok.op === '+' || tok.op === '-')) {
      consume();
      const operand = parseUnary(depth + 1);
      if (!operand.ok) return operand;
      const err = bumpNode();
      if (err) return err;
      return { ok: true, ast: { kind: 'unary', op: tok.op, operand: operand.ast } };
    }
    return parsePrimary(depth + 1);
  }

  function parsePrimary(depth: number): ParseFormulaResult {
    if (depth > MAX_AST_DEPTH) {
      return fail(
        'limit-exceeded',
        `Formula nesting exceeds maximum depth (${String(MAX_AST_DEPTH)}).`,
      );
    }
    const tok = consume();
    if (!tok) return fail('syntax', 'Unexpected end of formula.');
    const err = bumpNode();
    if (err) return err;

    switch (tok.kind) {
      case 'number':
        return { ok: true, ast: { kind: 'number', value: tok.value } };
      case 'variable':
        return { ok: true, ast: { kind: 'variable', path: tok.path } };
      case 'dice':
        if (!allowDice) {
          return fail(
            'dice-not-allowed',
            'Dice expressions are not allowed in deterministic formulas.',
          );
        }
        return {
          ok: true,
          ast: {
            kind: 'dice',
            count: tok.count,
            sides: tok.sides,
            ...(tok.keep ? { keep: tok.keep } : {}),
          },
        };
      case 'lparen': {
        const inner = parseExpression(depth + 1);
        if (!inner.ok) return inner;
        if (consume()?.kind !== 'rparen') {
          return fail('syntax', 'Expected closing parenthesis ")".');
        }
        return inner;
      }
      case 'ident': {
        if (!FUNCTION_SET.has(tok.name)) {
          return fail('unknown-function', `Function "${tok.name}" is not allowed.`);
        }
        if (consume()?.kind !== 'lparen') {
          return fail('syntax', `Expected "(" after function "${tok.name}".`);
        }
        const args: FormulaAst[] = [];
        if (peek()?.kind !== 'rparen') {
          for (;;) {
            const arg = parseExpression(depth + 1);
            if (!arg.ok) return arg;
            args.push(arg.ast);
            const sep = peek();
            if (sep?.kind === 'comma') {
              consume();
              continue;
            }
            break;
          }
        }
        if (consume()?.kind !== 'rparen') {
          return fail('syntax', `Expected ")" closing call to "${tok.name}".`);
        }
        const arityError = checkArity(tok.name as ApprovedFunction, args.length);
        if (arityError) return arityError;
        return {
          ok: true,
          ast: { kind: 'call', name: tok.name as ApprovedFunction, args },
        };
      }
      default:
        return fail('syntax', 'Unexpected token in formula.');
    }
  }

  const parsed = parseExpression(0);
  if (!parsed.ok) return parsed;
  if (pos !== tokens.length) {
    return fail('syntax', 'Unexpected trailing tokens in formula.');
  }
  return parsed;
}

function checkArity(name: ApprovedFunction, count: number): FormulaError | undefined {
  switch (name) {
    case 'floor':
    case 'ceil':
    case 'round':
    case 'abs':
      return count === 1
        ? undefined
        : fail('arity', `"${name}" expects exactly 1 argument, got ${String(count)}.`);
    case 'min':
    case 'max':
      return count >= 1
        ? undefined
        : fail('arity', `"${name}" expects at least 1 argument.`);
    case 'clamp':
      return count === 3
        ? undefined
        : fail(
            'arity',
            `"clamp" expects exactly 3 arguments (x, min, max), got ${String(count)}.`,
          );
  }
}

function resolveVariable(
  path: readonly string[],
  vars: Readonly<Record<string, unknown>>,
): FormulaEvalResult {
  let current: unknown = vars;
  for (const segment of path) {
    if (FORBIDDEN_SEGMENTS.has(segment)) {
      return fail('unknown-variable', `Access to "${segment}" is forbidden.`);
    }
    if (
      typeof current !== 'object' ||
      current === null ||
      !Object.hasOwn(current, segment)
    ) {
      return fail('unknown-variable', `Variable "@${path.join('.')}" is not defined.`);
    }
    current = (current as Record<string, unknown>)[segment];
  }
  if (typeof current !== 'number' || !Number.isFinite(current)) {
    return fail(
      'unknown-variable',
      `Variable "@${path.join('.')}" is not a finite number.`,
    );
  }
  return checkMagnitude(current);
}

function checkMagnitude(value: number): FormulaEvalResult {
  if (!Number.isFinite(value) || Math.abs(value) > MAX_NUMERIC_MAGNITUDE) {
    return fail('numeric-overflow', 'Computed value exceeds allowed numeric bounds.');
  }
  return { ok: true, value };
}

function applyApprovedFunction(
  name: ApprovedFunction,
  args: number[],
): FormulaEvalResult {
  const first = args[0] ?? 0;
  switch (name) {
    case 'floor':
      return checkMagnitude(Math.floor(first));
    case 'ceil':
      return checkMagnitude(Math.ceil(first));
    case 'round':
      return checkMagnitude(Math.round(first));
    case 'abs':
      return checkMagnitude(Math.abs(first));
    case 'min':
      return checkMagnitude(Math.min(...args));
    case 'max':
      return checkMagnitude(Math.max(...args));
    case 'clamp': {
      const lo = args[1] ?? 0;
      const hi = args[2] ?? 0;
      if (lo > hi) {
        return fail('arity', '"clamp" requires min <= max.');
      }
      return checkMagnitude(Math.min(hi, Math.max(lo, first)));
    }
  }
}

function evalAst(
  ast: FormulaAst,
  vars: Readonly<Record<string, unknown>>,
  onDice?: (node: Extract<FormulaAst, { kind: 'dice' }>) => FormulaEvalResult,
): FormulaEvalResult {
  switch (ast.kind) {
    case 'number':
      return checkMagnitude(ast.value);
    case 'variable':
      return resolveVariable(ast.path, vars);
    case 'dice':
      return onDice
        ? onDice(ast)
        : fail(
            'dice-not-allowed',
            'Dice expressions are not allowed in deterministic formulas.',
          );
    case 'unary': {
      const inner = evalAst(ast.operand, vars, onDice);
      if (!inner.ok) return inner;
      return checkMagnitude(ast.op === '-' ? -inner.value : inner.value);
    }
    case 'binary': {
      const left = evalAst(ast.left, vars, onDice);
      if (!left.ok) return left;
      const right = evalAst(ast.right, vars, onDice);
      if (!right.ok) return right;
      switch (ast.op) {
        case '+':
          return checkMagnitude(left.value + right.value);
        case '-':
          return checkMagnitude(left.value - right.value);
        case '*':
          return checkMagnitude(left.value * right.value);
        case '/':
          if (right.value === 0) return fail('division-by-zero', 'Division by zero.');
          return checkMagnitude(left.value / right.value);
        case '%':
          if (right.value === 0) return fail('division-by-zero', 'Modulo by zero.');
          return checkMagnitude(left.value % right.value);
      }
      break;
    }
    case 'call': {
      const values: number[] = [];
      for (const arg of ast.args) {
        const res = evalAst(arg, vars, onDice);
        if (!res.ok) return res;
        values.push(res.value);
      }
      return applyApprovedFunction(ast.name, values);
    }
  }
}

/** Evaluates a pure deterministic formula (dice expressions are rejected). */
export function evaluateFormula(
  expression: string,
  vars: Readonly<Record<string, unknown>> = {},
): FormulaEvalResult {
  const parsed = parseFormula(expression, { allowDice: false });
  if (!parsed.ok) return parsed;
  return evalAst(parsed.ast, vars);
}

/** Evaluates a pre-parsed pure AST deterministically. */
export function evaluateFormulaAst(
  ast: FormulaAst,
  vars: Readonly<Record<string, unknown>> = {},
): FormulaEvalResult {
  return evalAst(ast, vars);
}

/**
 * Evaluates a formula allowing dice notation using an injected RNG function.
 * `nextInt(sides)` must return an integer in `[1, sides]`.
 */
export function rollFormula(
  expression: string,
  vars: Readonly<Record<string, unknown>>,
  nextInt: (sides: number) => number,
): RollFormulaResult {
  const parsed = parseFormula(expression, { allowDice: true });
  if (!parsed.ok) return parsed;

  const rolls: DieRoll[] = [];
  const res = evalAst(parsed.ast, vars, (node) => {
    const values: number[] = [];
    for (let i = 0; i < node.count; i += 1) {
      const rolled = nextInt(node.sides);
      if (!Number.isInteger(rolled) || rolled < 1 || rolled > node.sides) {
        return fail(
          'numeric-overflow',
          `RNG returned out-of-range roll ${String(rolled)} for d${String(node.sides)}.`,
        );
      }
      values.push(rolled);
    }
    let kept = [...values];
    if (node.keep) {
      const sorted = [...values].sort((a, b) =>
        node.keep?.mode === 'kh' ? b - a : a - b,
      );
      kept = sorted.slice(0, node.keep.amount);
    }
    const total = kept.reduce((sum, v) => sum + v, 0);
    rolls.push({ sides: node.sides, values, kept, total });
    return checkMagnitude(total);
  });

  if (!res.ok) return res;
  return { ok: true, total: res.value, rolls };
}

/** Collects all `@variable.paths` referenced inside a parsed AST. */
export function extractFormulaVariables(ast: FormulaAst): string[] {
  const found = new Set<string>();
  const visit = (node: FormulaAst) => {
    switch (node.kind) {
      case 'variable':
        found.add(node.path.join('.'));
        break;
      case 'unary':
        visit(node.operand);
        break;
      case 'binary':
        visit(node.left);
        visit(node.right);
        break;
      case 'call':
        for (const arg of node.args) visit(arg);
        break;
      case 'number':
      case 'dice':
        break;
    }
  };
  visit(ast);
  return [...found];
}
