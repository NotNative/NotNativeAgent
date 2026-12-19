// SPDX-License-Identifier: Apache-2.0

// Why: the layout gate measures physical code layout, not module semantics. It strips
// comments, strings, template text, and regex literals first so punctuation inside data
// cannot invent or hide a statement boundary.
const REGEX_AFTER = new Set(['(', ',', '=', ':', '[', '!', '&', '|', '?', '{', '}', ';', '+', '-', '*', '%', '~', '^', '<', '>']);
const REGEX_KEYWORDS = new Set(['return', 'throw', 'case', 'typeof', 'delete', 'void', 'in', 'of', 'instanceof', 'yield', 'await', 'else', 'do']);
const STAY_WORD_PATTERN = '(?:else|catch|finally|while)';

// Why: return the index after a template literal, including nested `${...}` expressions
// that contain strings, comments, braces, or other template literals. A simple scan for
// the next backtick stops at an inner template and turns the rest of the line into fake code.
function skipTemplate(line, start) {
  let index = start + 1;
  while (index < line.length) {
    const character = line[index];
    if (character === '\\') {
      index += 2;
      continue;
    }
    if (character === '`') return index + 1;
    if (character === '$' && line[index + 1] === '{') {
      index = skipInterpolation(line, index + 2);
      if (index < 0) return -1;
      continue;
    }
    index += 1;
  }
  return -1;
}

function skipInterpolation(line, start) {
  let index = start;
  let depth = 1;
  while (index < line.length) {
    const character = line[index];
    if (character === '/') {
      if (line[index + 1] === '/') return -1;
      if (line[index + 1] === '*') {
        const end = line.indexOf('*/', index + 2);
        if (end < 0) return -1;
        index = end + 2;
        continue;
      }
    }
    if (character === '"' || character === "'") {
      index += 1;
      while (index < line.length) {
        if (line[index] === '\\') {
          index += 2;
          continue;
        }
        if (line[index] === character) {
          index += 1;
          break;
        }
        index += 1;
      }
      continue;
    }
    if (character === '`') {
      index = skipTemplate(line, index);
      if (index < 0) return -1;
      continue;
    }
    if (character === '{') depth += 1;
    else if (character === '}') {
      depth -= 1;
      if (depth === 0) return index + 1;
    }
    index += 1;
  }
  return -1;
}

function skipQuoted(line, start, quote) {
  let index = start + 1;
  while (index < line.length) {
    if (line[index] === '\\') {
      index += 2;
      continue;
    }
    if (line[index] === quote) return index + 1;
    index += 1;
  }
  return line.length;
}

function skipRegex(line, start) {
  let index = start + 1;
  let inClass = false;
  while (index < line.length) {
    const character = line[index];
    if (character === '\\') {
      index += 2;
      continue;
    }
    if (character === '[') inClass = true;
    else if (character === ']') inClass = false;
    else if (character === '/' && !inClass) {
      index += 1;
      while (index < line.length && /[a-z]/iu.test(line[index])) index += 1;
      return index;
    }
    index += 1;
  }
  return line.length;
}

// Strip comments, strings, template text, and regex literals so layout checks only see code syntax.
export function codeForLine(line, state) {
  let output = '';
  let index = 0;
  let lastSignificant = null;
  while (index < line.length) {
    if (state.block) {
      const end = line.indexOf('*/', index);
      if (end < 0) return output;
      index = end + 2;
      state.block = false;
      continue;
    }
    if (state.template) {
      while (index < line.length) {
        if (line[index] === '\\') {
          index += 2;
          continue;
        }
        if (line[index] === '`') {
          state.template = false;
          index += 1;
          break;
        }
        index += 1;
      }
      if (state.template) return output;
      lastSignificant = { type: 'literal' };
      continue;
    }
    const character = line[index];
    const next = line[index + 1];
    if (character === '/' && next === '/') break;
    if (character === '/' && next === '*') {
      state.block = true;
      index += 2;
      continue;
    }
    if (character === '`') {
      const end = skipTemplate(line, index);
      if (end < 0) {
        state.template = true;
        return output;
      }
      output += '``';
      index = end;
      lastSignificant = { type: 'literal' };
      continue;
    }
    if (character === '"' || character === "'") {
      index = skipQuoted(line, index, character);
      output += '""';
      lastSignificant = { type: 'literal' };
      continue;
    }
    if (character === '/' && (
      lastSignificant === null
      || lastSignificant.type === 'punct' && REGEX_AFTER.has(lastSignificant.text)
      || lastSignificant.type === 'word' && REGEX_KEYWORDS.has(lastSignificant.text)
    )) {
      index = skipRegex(line, index);
      output += '/r/';
      lastSignificant = { type: 'literal' };
      continue;
    }
    if (/[A-Za-z_$#]/u.test(character)) {
      const start = index;
      while (index < line.length && /[\w$#]/u.test(line[index])) index += 1;
      const word = line.slice(start, index);
      output += word;
      lastSignificant = { type: 'word', text: word };
      continue;
    }
    output += character;
    if (!/\s/u.test(character)) lastSignificant = { type: 'punct', text: character };
    index += 1;
  }
  return output;
}

export function codeOnlyLines(lines) {
  const state = { block: false, template: false };
  return lines.map((line) => codeForLine(line, state));
}

export function functionSpans(lines) {
  const code = codeOnlyLines(lines);
  const spans = [];
  // Why: the signature is matched without demanding that its opening brace share the line, so
  // a wrapped parameter list cannot silently escape the size gate. blockLength then locates
  // the brace that opens the body and reports 0 when a statement has no body at all.
  const starts = /^\s*(?:(?:export\s+)?(?:async\s+)?function\b|(?:async\s+)?\*?#?[A-Za-z_$][\w$]*\s*\(|(?:const|let)\s+\w+\s*=.*=>)/u;
  for (let index = 0; index < lines.length; index += 1) {
    if (/^\s*(?:if|for|while|switch|catch|with)\s*\(/u.test(lines[index])) continue;
    if (!starts.test(lines[index])) continue;
    const length = blockLength(code, index);
    if (length > 0) spans.push({ start: index + 1, length });
  }
  return spans;
}

function blockLength(code, start) {
  let depth = 0;
  let opened = false;
  let parens = 0;
  for (let index = start; index < code.length; index += 1) {
    for (const character of code[index]) {
      if (character === '(') { parens += 1; continue; }
      if (character === ')') { parens = Math.max(0, parens - 1); continue; }
      if (character === ';') { if (!opened) return 0; continue; }
      // Why: a brace pair inside the parameter list belongs to destructuring or a default
      // value, not to the body. Counting the closing one ended the span on the signature line,
      // which is why `({ id }) => { ... }` passed any size limit, and bailing out on it
      // instead would skip the function entirely.
      if (character === '{' || character === '}') {
        if (!opened && parens > 0) continue;
        if (character === '{') { depth += 1; opened = true; continue; }
        if (!opened) return 0;
        depth -= 1;
        continue;
      }
    }
    if (opened && depth === 0) return index - start + 1;
  }
  return 0;
}

export function statementSemicolonCount(code) {
  let paren = 0;
  let bracket = 0;
  let count = 0;
  for (const character of code) {
    if (character === '(') paren += 1;
    else if (character === ')') paren = Math.max(0, paren - 1);
    else if (character === '[') bracket += 1;
    else if (character === ']') bracket = Math.max(0, bracket - 1);
    else if (character === ';' && paren === 0 && bracket === 0) count += 1;
  }
  return count;
}

function hasInlineBlockBody(code) {
  const stack = [];
  for (let index = 0; index < code.length; index += 1) {
    const character = code[index];
    if (character === '{') stack.push(index);
    else if (character === '}' && stack.length > 0) {
      const open = stack.pop();
      let paren = 0;
      for (let inner = open + 1; inner < index; inner += 1) {
        const innerCharacter = code[inner];
        if (innerCharacter === '(') paren += 1;
        else if (innerCharacter === ')') paren = Math.max(0, paren - 1);
        else if (innerCharacter === ';' && paren === 0) return true;
      }
    }
  }
  return false;
}

function hasAdjacentMember(code) {
  const method = new RegExp(`\\}\\s*(?:#|(?!${STAY_WORD_PATTERN}\\b)[A-Za-z_$][\\w$]*\\s*\\()`, 'u');
  if (method.test(code)) return true;
  // Declarations and prefixed members after a closing brace are also separate members.
  const declaration = new RegExp(
    `\\}\\s*(?!${STAY_WORD_PATTERN}\\b)(?:(?:export|async|static|get|set|function|class|const|let|var)\\s+)+[A-Za-z_$#][\\w$]*`,
    'u',
  );
  return declaration.test(code);
}

export function layoutViolations(source) {
  const lines = source.split(/\r?\n/u);
  const state = { block: false, template: false };
  const violations = [];
  for (let index = 0; index < lines.length; index += 1) {
    const code = codeForLine(lines[index], state);
    if (!code.trim()) continue;
    const line = index + 1;
    if (statementSemicolonCount(code) > 1) violations.push({ line, rule: 'multiple_statements' });
    if (hasInlineBlockBody(code)) violations.push({ line, rule: 'inline_block' });
    if (hasAdjacentMember(code)) violations.push({ line, rule: 'adjacent_members' });
  }
  return violations;
}
