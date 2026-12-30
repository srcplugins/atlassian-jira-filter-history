// Shared srcplugins file, synchronized across repositories.
// Forge-specific lint rules that standard ESLint selectors cannot express readably.

const transparent = new Set(['ChainExpression', 'TSNonNullExpression']);

function isPermissionKey(node, computed) {
  return computed
    ? node.type === 'Literal' && node.value === 'havePermission'
    : node.type === 'Identifier' && node.name === 'havePermission';
}

function comparedWithTrue(node) {
  let current = node;
  while (current.parent && transparent.has(current.parent.type)) current = current.parent;
  const { parent } = current;
  if (parent?.type !== 'BinaryExpression' || !['===', '!=='].includes(parent.operator))
    return false;
  const other = parent.left === current ? parent.right : parent.left;
  return other.type === 'Literal' && other.value === true;
}

// Jira permission responses are untrusted JSON; only the boolean true grants access.
const strictPermissionCheck = {
  meta: {
    type: 'problem',
    docs: { description: 'Require havePermission to be compared strictly with true.' },
    schema: [],
    messages: {
      strict: 'Compare havePermission with `=== true` or `!== true`; malformed values must deny.',
    },
  },
  create(context) {
    return {
      MemberExpression(node) {
        if (!isPermissionKey(node.property, node.computed)) return;
        if (node.parent?.type === 'AssignmentExpression' && node.parent.left === node) return;
        if (!comparedWithTrue(node)) context.report({ node, messageId: 'strict' });
      },
      'ObjectPattern > Property'(node) {
        if (isPermissionKey(node.key, node.computed)) context.report({ node, messageId: 'strict' });
      },
    };
  },
};

// UI Kit components are not DOM, so jsx-a11y cannot check their labels.
const labelledControls = new Set([
  'Textfield',
  'TextArea',
  'Select',
  'Checkbox',
  'RadioGroup',
  'Toggle',
  'DatePicker',
]);
const accessibleName = new Set(['label', 'aria-label', 'aria-labelledby']);

function attributes(node) {
  const values = new Map();
  for (const attribute of node.attributes) {
    if (attribute.type !== 'JSXAttribute' || attribute.name.type !== 'JSXIdentifier') continue;
    const { value } = attribute;
    const literal =
      value?.type === 'Literal'
        ? value.value
        : value?.type === 'JSXExpressionContainer' && value.expression.type === 'Literal'
          ? value.expression.value
          : undefined;
    values.set(attribute.name.name, typeof literal === 'string' ? literal : null);
  }
  return values;
}

const uiKitLabel = {
  meta: {
    type: 'problem',
    docs: { description: 'Require UI Kit form controls to have an associated label.' },
    schema: [],
    messages: {
      unmatched: 'Label labelFor="{{id}}" has no control with a matching id or inputId.',
      unlabelled:
        '{{name}} needs label, aria-label, aria-labelledby, or an id/inputId referenced by a Label.',
      selectId: 'Label a UI Kit Select through inputId; id names the container, not the input.',
    },
  },
  create(context) {
    let uiKit = false;
    const labels = [];
    const ids = new Set();
    const controls = [];
    return {
      ImportDeclaration(node) {
        if (node.source.value === '@forge/react') uiKit = true;
      },
      JSXOpeningElement(node) {
        if (node.name.type !== 'JSXIdentifier') return;
        const name = node.name.name;
        const values = attributes(node);
        for (const key of ['id', 'inputId']) if (values.get(key)) ids.add(values.get(key));
        if (name === 'Label' && values.get('labelFor'))
          labels.push({ node, id: values.get('labelFor') });
        if (labelledControls.has(name)) controls.push({ node, name, values });
      },
      'Program:exit'() {
        if (!uiKit) return;
        const referenced = new Set(labels.map((label) => label.id));
        for (const label of labels)
          if (!ids.has(label.id))
            context.report({ node: label.node, messageId: 'unmatched', data: label });
        for (const { node, name, values } of controls) {
          if ([...accessibleName].some((key) => values.has(key))) continue;
          const inputId = values.get('inputId');
          const id = values.get('id');
          if (name === 'Select' && id && referenced.has(id) && !values.has('inputId')) {
            context.report({ node, messageId: 'selectId' });
            continue;
          }
          // Computed ids cannot be resolved statically; hosted checks cover them.
          if (values.get('id') === null || values.get('inputId') === null) continue;
          if (
            (inputId && referenced.has(inputId)) ||
            (name !== 'Select' && id && referenced.has(id))
          )
            continue;
          context.report({ node, messageId: 'unlabelled', data: { name } });
        }
      },
    };
  },
};

// String positions that name code, not text: module sources and object or member keys.
function isCodeName(node) {
  const { parent } = node;
  if (parent?.source === node || parent?.type === 'TSExternalModuleReference') return true;
  return parent?.key === node && parent.type !== 'JSXAttribute';
}

function* strings(node) {
  if (node.type === 'Literal' && typeof node.value === 'string' && !isCodeName(node))
    yield { node, text: node.value };
  if (node.type === 'TemplateLiteral')
    for (const quasi of node.quasis) yield { node: quasi, text: quasi.value.cooked ?? '' };
}

// Prose reads as a sentence or label: it starts with a capital and has more than one word.
function isProse(node) {
  const text =
    node.type === 'TemplateLiteral'
      ? node.quasis.map((quasi) => quasi.value.cooked ?? '').join('x')
      : node.value;
  const trimmed = text.trim();
  return /^\p{Lu}/u.test(trimmed) && trimmed.includes(' ');
}

const oldTerms = /\b(issue\s+types?|issues?|projects?|tickets?)\b/giu;
const currentTerms = {
  issue: 'work item',
  'issue type': 'work type',
  project: 'space',
  ticket: 'work item',
};

// Jira Cloud renamed issues, issue types and projects; user-visible text must use the new terms.
const hostTerms = {
  meta: {
    type: 'problem',
    docs: { description: 'Require current Jira terms in user-visible text.' },
    schema: [],
    messages: {
      old: 'Jira now says "{{replacement}}", not "{{term}}", in user-visible text. A quoted Jira label that still uses the old word is exempted with an eslint-disable comment stating the reason.',
    },
  },
  create(context) {
    const check = (node, text) => {
      for (const [term] of text.matchAll(oldTerms)) {
        const words = term.toLowerCase().replace(/\s+/g, ' ');
        const plural = words.endsWith('s');
        const replacement = currentTerms[plural ? words.slice(0, -1) : words];
        context.report({
          node,
          messageId: 'old',
          data: { term, replacement: plural ? `${replacement}s` : replacement },
        });
      }
    };
    return {
      JSXText: (node) => check(node, node.value),
      'Literal, TemplateLiteral': (node) => {
        if (node.type === 'Literal' && typeof node.value !== 'string') return;
        if (isProse(node)) for (const { node: part, text } of strings(node)) check(part, text);
      },
    };
  },
};

const harnessWords = new Set(['fixture', 'sentinel', 'e2e', 'hosted']);
const harnessText = /\b(fixtures?|sentinels?|e2e)\b/iu;

function namesHarness(name) {
  if (name.includes('__test')) return true;
  const words = name
    .split(/[_$-]+|(?<=[a-z])(?=[A-Z])/u)
    .map((word) => word.toLowerCase().replace(/s$/u, ''));
  return words.some(
    (word, index) =>
      harnessWords.has(word) ||
      (word === 'for' && /^test(ing)?$/u.test(words[index + 1])) ||
      (word === 'test' && words[index + 1] === 'only'),
  );
}

// Deployed source must not carry test hooks.
export const testOnlyMessage =
  "Test-only code doesn't belong in deployed source; put it in the SDK double or the hosted harness.";

const testHarnessNames = {
  meta: {
    type: 'problem',
    docs: { description: 'Reject test harness names in deployed source.' },
    schema: [],
    messages: { testOnly: testOnlyMessage },
  },
  create(context) {
    const name = (node) => {
      if (namesHarness(node.name)) context.report({ node, messageId: 'testOnly' });
    };
    return {
      Identifier: name,
      JSXIdentifier: name,
      'Literal, TemplateLiteral': (node) => {
        for (const { node: part, text } of strings(node))
          if (harnessText.test(text)) context.report({ node: part, messageId: 'testOnly' });
      },
    };
  },
};

// A small evaluator for the props of one button: what isDisabled and isLoading are while the
// button's own action runs. Anything it can't decide is `unknown`, so the rule reports only what
// it can prove from the file.
const unknown = Symbol('unknown');
const wrappers = new Set([
  'ChainExpression',
  'TSNonNullExpression',
  'TSAsExpression',
  'TSSatisfiesExpression',
]);
const functionTypes = new Set([
  'ArrowFunctionExpression',
  'FunctionExpression',
  'FunctionDeclaration',
]);

function findVariable(sourceCode, identifier) {
  for (let scope = sourceCode.getScope(identifier); scope; scope = scope.upper) {
    const variable = scope.set.get(identifier.name);
    if (variable) return variable;
  }
  return undefined;
}

// The function a name refers to: `function f() {}` or `const f = () => …`.
function functionOf(variable) {
  const definition = variable?.defs.length === 1 ? variable.defs[0] : undefined;
  if (definition?.type === 'FunctionName') return definition.node;
  if (
    definition?.type === 'Variable' &&
    definition.parent.kind === 'const' &&
    definition.node.id.type === 'Identifier' &&
    functionTypes.has(definition.node.init?.type)
  )
    return definition.node.init;
  return undefined;
}

// Binds a local function's plain parameters to the call's argument values.
function bind(sourceCode, fn, args, evaluate) {
  const env = new Map();
  const declared = sourceCode.getDeclaredVariables(fn);
  fn.params.forEach((param, index) => {
    const variable = declared.find((v) => v.defs[0]?.name === param);
    if (variable) env.set(variable, index < args.length ? evaluate(args[index]) : undefined);
  });
  return env;
}

function evaluator(sourceCode, states) {
  const evaluate = (node, env, depth = 0) => {
    if (depth > 8) return unknown;
    const next = (child, scope = env) => evaluate(child, scope, depth + 1);
    if (wrappers.has(node.type)) return next(node.expression);
    switch (node.type) {
      case 'Literal':
        return node.value;
      case 'TemplateLiteral': {
        const values = node.expressions.map((expression) => next(expression));
        if (values.includes(unknown)) return unknown;
        return node.quasis.map((quasi, i) => quasi.value.cooked + (values[i] ?? '')).join('');
      }
      case 'Identifier': {
        if (node.name === 'undefined') return undefined;
        const variable = findVariable(sourceCode, node);
        if (!variable) return unknown;
        if (env.has(variable)) return env.get(variable);
        if (states.has(variable) || variable.defs.length !== 1) return unknown;
        const [definition] = variable.defs;
        if (
          definition.type === 'Variable' &&
          definition.parent.kind === 'const' &&
          definition.node.id === definition.name &&
          definition.node.init &&
          !functionTypes.has(definition.node.init.type)
        )
          return next(definition.node.init);
        return unknown;
      }
      case 'UnaryExpression': {
        if (node.operator !== '!') return unknown;
        const value = next(node.argument);
        return value === unknown ? unknown : !value;
      }
      case 'BinaryExpression': {
        const left = next(node.left);
        const right = next(node.right);
        if (left === unknown || right === unknown) return unknown;
        if (node.operator === '===') return left === right;
        if (node.operator === '!==') return left !== right;
        if (node.operator === '==') return left == right;
        if (node.operator === '!=') return left != right;
        return unknown;
      }
      case 'LogicalExpression': {
        const left = next(node.left);
        if (node.operator === '??') return left === unknown ? unknown : (left ?? next(node.right));
        const stops = node.operator === '||' ? Boolean : (value) => !value;
        if (left !== unknown) return stops(left) ? left : next(node.right);
        const right = next(node.right);
        // `unknown || true` is truthy and `unknown && false` is falsy whatever the left side is.
        return right !== unknown && stops(right) ? right : unknown;
      }
      case 'ConditionalExpression': {
        const test = next(node.test);
        if (test !== unknown) return next(test ? node.consequent : node.alternate);
        const [yes, no] = [next(node.consequent), next(node.alternate)];
        return yes === no ? yes : unknown;
      }
      case 'CallExpression': {
        if (node.callee.type !== 'Identifier') return unknown;
        const fn = functionOf(findVariable(sourceCode, node.callee));
        if (!fn) return unknown;
        const body =
          fn.body.type !== 'BlockStatement'
            ? fn.body
            : fn.body.body.length === 1 && fn.body.body[0].type === 'ReturnStatement'
              ? fn.body.body[0].argument
              : undefined;
        if (!body) return unknown;
        return next(
          body,
          new Map([...env, ...bind(sourceCode, fn, node.arguments, (argument) => next(argument))]),
        );
      }
      default:
        return unknown;
    }
  };
  return evaluate;
}

// Every state a handler sets to a known truthy value, following calls to functions in the same
// file: `[{ state, value }]`.
function effects(sourceCode, states, evaluate, fn, env = new Map(), depth = 0, seen = new Set()) {
  if (depth > 3 || seen.has(fn)) return [];
  seen.add(fn);
  const found = [];
  const visit = (node) => {
    if (node.type === 'CallExpression' && node.callee.type === 'Identifier') {
      const variable = findVariable(sourceCode, node.callee);
      const state = [...states].find(([, setter]) => setter === variable)?.[0];
      if (state && node.arguments.length) {
        const value = evaluate(node.arguments[0], env);
        if (value !== unknown && value) found.push({ state, value });
      }
      const callee = functionOf(variable);
      if (callee)
        found.push(
          ...effects(
            sourceCode,
            states,
            evaluate,
            callee,
            bind(sourceCode, callee, node.arguments, (argument) => evaluate(argument, env)),
            depth + 1,
            seen,
          ),
        );
    }
    for (const key of sourceCode.visitorKeys[node.type] ?? []) {
      const child = node[key];
      for (const item of Array.isArray(child) ? child : [child])
        if (item && typeof item.type === 'string') visit(item);
    }
  };
  visit(fn.body);
  return found;
}

const expression = (attribute) =>
  attribute?.value?.type === 'JSXExpressionContainer' &&
  attribute.value.expression.type !== 'JSXEmptyExpression'
    ? attribute.value.expression
    : undefined;

function operands(node, operator) {
  return node.type === 'LogicalExpression' && node.operator === operator
    ? [...operands(node.left, operator), ...operands(node.right, operator)]
    : [node];
}

// Forge standards, UI and accessibility: a pressed button keeps focus while its action runs, so it
// shows isLoading and is never disabled by its own action.
const busyButton = {
  meta: {
    type: 'problem',
    docs: {
      description: "Refuse a UI Kit button disabled by its own action's busy state.",
    },
    schema: [],
    messages: {
      ownBusy:
        'This {{name}} is disabled while its own action runs (`{{state}}` is set by its onClick), so it loses keyboard focus. Make it a LoadingButton with isLoading for that state, and disable only the other buttons (Forge standards, UI and accessibility).',
      loadingDisabled:
        'isDisabled repeats isLoading, so the pressed button is disabled while it loads and loses keyboard focus. Disable only the other buttons (Forge standards, UI and accessibility).',
    },
  },
  create(context) {
    const { sourceCode } = context;
    const buttons = new Map();
    const states = new Map();
    const elements = [];
    return {
      ImportDeclaration(node) {
        if (node.source.value !== '@forge/react') return;
        for (const specifier of node.specifiers)
          if (
            specifier.type === 'ImportSpecifier' &&
            ['Button', 'LoadingButton'].includes(specifier.imported.name)
          )
            buttons.set(specifier.local.name, specifier.imported.name);
      },
      VariableDeclarator(node) {
        const { id, init } = node;
        const callee = init?.type === 'CallExpression' ? init.callee : undefined;
        const name =
          callee?.type === 'Identifier'
            ? callee.name
            : callee?.type === 'MemberExpression' && callee.property.type === 'Identifier'
              ? callee.property.name
              : undefined;
        if (name !== 'useState' || id.type !== 'ArrayPattern') return;
        const [value, setter] = id.elements;
        if (value?.type !== 'Identifier' || setter?.type !== 'Identifier') return;
        const declared = sourceCode.getDeclaredVariables(node);
        const find = (identifier) => declared.find((variable) => variable.name === identifier.name);
        states.set(find(value), find(setter));
      },
      JSXOpeningElement(node) {
        if (node.name.type === 'JSXIdentifier' && buttons.has(node.name.name)) elements.push(node);
      },
      'Program:exit'() {
        const evaluate = evaluator(sourceCode, states);
        for (const node of elements) {
          const props = new Map();
          for (const attribute of node.attributes)
            if (attribute.type === 'JSXAttribute' && attribute.name.type === 'JSXIdentifier')
              props.set(attribute.name.name, attribute);
          const disabled = expression(props.get('isDisabled'));
          if (!disabled) continue;
          const loading = expression(props.get('isLoading'));
          const text = (part) => sourceCode.getText(part).replace(/\s+/g, ' ');
          if (loading && operands(disabled, '||').some((part) => text(part) === text(loading))) {
            context.report({ node: props.get('isDisabled'), messageId: 'loadingDisabled' });
            continue;
          }
          let handler = expression(props.get('onClick'));
          if (handler?.type === 'Identifier')
            handler = functionOf(findVariable(sourceCode, handler));
          if (!handler || !functionTypes.has(handler.type)) continue;
          const own = effects(sourceCode, states, evaluate, handler).find(({ state, value }) => {
            const result = evaluate(disabled, new Map([[state, value]]));
            return result !== unknown && Boolean(result);
          });
          if (own)
            context.report({
              node: props.get('isDisabled'),
              messageId: 'ownBusy',
              data: { name: buttons.get(node.name.name), state: own.state.name },
            });
        }
      },
    };
  },
};

// The host writes a field's `value` back after each key, from the app's last render, so a key typed
// before the next render is lost.
const textFields = new Set(['Textfield', 'TextArea']);

const hasValue = (properties) =>
  properties.find(
    (property) =>
      property.type === 'Property' &&
      !property.computed &&
      (property.key.name ?? property.key.value) === 'value',
  );

const uncontrolledTextField = {
  meta: {
    type: 'problem',
    docs: { description: 'Refuse `value` on UI Kit text fields, which loses letters typed fast.' },
    schema: [],
    messages: {
      value:
        "A UI Kit {{name}} with `value` loses letters typed before the app's next render. Use defaultValue, read the text from a ref that onChange sets, and give the field a new key only when the app itself changes the text (Forge standards, UI and accessibility).",
    },
  },
  create(context) {
    const fields = new Map();
    const namespaces = new Set();
    const nameOf = (node) => {
      if (node.type === 'JSXIdentifier' || node.type === 'Identifier') return fields.get(node.name);
      if (node.type !== 'JSXMemberExpression' && node.type !== 'MemberExpression') return undefined;
      return namespaces.has(node.object.name) && textFields.has(node.property.name)
        ? node.property.name
        : undefined;
    };
    return {
      ImportDeclaration(node) {
        if (node.source.value !== '@forge/react') return;
        for (const specifier of node.specifiers) {
          if (specifier.type === 'ImportNamespaceSpecifier') namespaces.add(specifier.local.name);
          else if (specifier.type === 'ImportSpecifier' && textFields.has(specifier.imported.name))
            fields.set(specifier.local.name, specifier.imported.name);
        }
      },
      JSXOpeningElement(node) {
        const name = nameOf(node.name);
        if (!name) return;
        for (const attribute of node.attributes) {
          const found =
            attribute.type === 'JSXSpreadAttribute'
              ? attribute.argument.type === 'ObjectExpression' &&
                hasValue(attribute.argument.properties)
              : attribute.name.name === 'value' && attribute;
          if (found) context.report({ node: found, messageId: 'value', data: { name } });
        }
      },
      // createElement(Textfield, { value }), under any local name for createElement.
      CallExpression(node) {
        const [component, props] = node.arguments;
        const name = component && nameOf(component);
        if (!name || props?.type !== 'ObjectExpression') return;
        const found = hasValue(props.properties);
        if (found) context.report({ node: found, messageId: 'value', data: { name } });
      },
    };
  },
};

export default {
  meta: { name: 'forge-local' },
  rules: {
    'busy-button': busyButton,
    'host-terms': hostTerms,
    'strict-permission-check': strictPermissionCheck,
    'test-harness-names': testHarnessNames,
    'ui-kit-label': uiKitLabel,
    'uncontrolled-text-field': uncontrolledTextField,
  },
};
