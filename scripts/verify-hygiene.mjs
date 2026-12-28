#!/usr/bin/env node
import { execFileSync, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import { isBuiltin } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import * as acorn from 'acorn';
import * as walk from 'acorn-walk';
import GithubSlugger from 'github-slugger';
import { fromMarkdown } from 'mdast-util-from-markdown';
import { gfmFromMarkdown } from 'mdast-util-gfm';
import { toString as mdastToString } from 'mdast-util-to-string';
import { gfm } from 'micromark-extension-gfm';
import semver from 'semver';
import YAML from 'yaml';

const SKILL_REL = 'skills/truth-lines';
const GFM_EXTENSIONS = [gfm()];
const GFM_MDAST_EXTENSIONS = [gfmFromMarkdown()];
const MD_PARSE_CACHE = new Map();
const MAX_MD_CACHE_ENTRIES = 256;
const REQUIRED_SKILL_ROUTES = new Map([
  ['align', 'playbooks/align.md'],
  ['audit', 'playbooks/audit.md'],
  ['review', 'playbooks/review.md'],
  ['evaluate', 'playbooks/evaluate.md'],
]);
const REQUIRED_JSON_FILES = [
  '.claude-plugin/plugin.json',
  '.claude-plugin/marketplace.json',
  '.ofidd/config.json',
  'trust-gates.json',
  'package.json',
];
const FORBIDDEN_RUNTIME_DEP_FIELDS = [
  'dependencies',
  'optionalDependencies',
  'peerDependencies',
  'bundleDependencies',
  'bundledDependencies',
];
const REQUIRED_ROOT_DOCS = ['README.md', 'AGENTS.md'];
// YAML 1.2.2 §5.1, §7.3.1, §7.3.2: C0 controls (except tab/LF/CR) and non-characters U+FFFE/U+FFFF are prohibited
// everywhere; DEL (U+007F) and C1 controls (except NEL U+0085) are allowed by nb-json inside double- and single-quoted
// scalars, and prohibited outside quoted scalars.
const YAML_ALWAYS_PROHIBITED_RE = /[\x00-\x08\x0B\x0C\x0E-\x1F\uFFFE\uFFFF]/;
const YAML_UNQUOTED_PROHIBITED_RE = /[\x7F\u0080-\u0084\u0086-\u009F]/;
const FORBIDDEN_LOADER_IDENTIFIERS = new Set(['createRequire', 'getBuiltinModule']);
const SENSITIVE_GLOBAL_OBJECTS = new Set(['process', 'globalThis', 'global']);
const GIT_ENV_VARS_TO_CLEAR = [
  'GIT_DIR',
  'GIT_WORK_TREE',
  'GIT_COMMON_DIR',
  'GIT_INDEX_FILE',
  'GIT_OBJECT_DIRECTORY',
  'GIT_ALTERNATE_OBJECT_DIRECTORIES',
  'GIT_NAMESPACE',
  'GIT_SUPER_PREFIX',
  'GIT_PREFIX',
  'GIT_LITERAL_PATHSPECS',
  'GIT_GLOB_PATHSPECS',
  'GIT_NOGLOB_PATHSPECS',
  'GIT_ICASE_PATHSPECS',
  'GIT_CONFIG_PARAMETERS',
  'GIT_CONFIG_COUNT',
];
const SEMVER_RE =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-(?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*)(?:\.(?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*))*)?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;
const NEUTRAL_LAYER_FORBIDDEN_RE =
  /\b(ofidd|trust-gates|marshai|visel|codex|claude|github|gitlab|git|snapshot-hash\.mjs)\b/i;
// Case-sensitive so normal English words like "head-of-line" do not false-positive
const NEUTRAL_LAYER_CASE_SENSITIVE_RE = /\bHEAD\b/;
const SKILL_WIDE_FORBIDDEN_RE =
  /\b(iplex|ipscout|ipvise|upfledge|AskUserQuestion|request_user_input_async|clock\.sleep|CLAUDE\.md)\b/i;
// Catch macOS (/Users/<name>), Linux (/home/<name>), and Windows (C:\Users\<name>) home paths
// (Unicode-aware) while keeping lowercase web routes like `/users/123` exempt.
const LOCAL_USER_PATH_RE =
  /(?:\/Users\/[^\s/"'`\\<>]+|\/home\/[^\s/"'`\\<>]+|[A-Za-z]:\\[Uu]sers\\[^\s/"'`\\<>]+)/u;
const EXTERNAL_URL_RE = /^(?:https?:\/\/|mailto:)/i;

const ALLOWED_DAG_TARGETS = {
  skill: new Set(['playbooks', 'harness', 'references', 'templates', 'scripts']),
  playbooks: new Set(['playbooks', 'harness', 'references', 'templates', 'scripts']),
  harness: new Set(['harness', 'references', 'templates']),
  references: new Set(['references', 'templates']),
  templates: new Set([]),
};

function isMainScript(metaUrl) {
  if (!process.argv[1]) return false;
  try {
    return fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(metaUrl));
  } catch {
    return path.resolve(process.argv[1]) === path.resolve(fileURLToPath(metaUrl));
  }
}

function isPlainObject(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

function isSafeRelativeManifestPath(p) {
  if (typeof p !== 'string' || !p.startsWith('./') || p.includes('\\') || p.includes('\0')) return false;
  const parts = p.split('/');
  return !parts.includes('..');
}

function hasForbiddenDepValue(val) {
  if (Array.isArray(val)) return val.length > 0;
  if (isPlainObject(val)) return Object.keys(val).length > 0;
  return Boolean(val);
}

function safeDecode(str) {
  try {
    return { ok: true, value: decodeURIComponent(str) };
  } catch {
    return { ok: false, value: str };
  }
}

function walkFiles(dir, { out = [], errors = null, strictSkillTree = false, root = null } = {}) {
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (strictSkillTree) {
      const label = root ? path.relative(root, full).replace(/\\/g, '/') : full;
      if (entry.isSymbolicLink()) {
        if (errors) errors.push(`Symlink not allowed inside ${SKILL_REL}/: ${label}`);
        continue;
      }
      if (entry.name === '.git' || entry.name === 'node_modules') {
        if (errors) errors.push(`Forbidden entry inside ${SKILL_REL}/: ${label}`);
        continue;
      }
    } else if (entry.name === '.git' || entry.name === 'node_modules' || entry.isSymbolicLink()) {
      continue;
    }

    if (entry.isDirectory()) {
      walkFiles(full, { out, errors, strictSkillTree, root });
    } else if (entry.isFile()) {
      out.push(full);
    }
  }
  return out;
}

function classifySkillLayer(relFromSkill) {
  if (relFromSkill === 'SKILL.md') return 'skill';
  if (/^playbooks\/[^/]+\.md$/.test(relFromSkill)) return 'playbooks';
  if (/^harness\/[^/]+\.md$/.test(relFromSkill)) return 'harness';
  if (/^references\/[^/]+\.md$/.test(relFromSkill)) return 'references';
  if (/^assets\/templates\/[^/]+\.md$/.test(relFromSkill)) return 'templates';
  if (/^scripts\/[^/]+\.mjs$/.test(relFromSkill)) return 'scripts';
  return 'other';
}

function splitSkillFrontmatter(normRaw) {
  const lines = normRaw.split('\n');
  if (lines[0] !== '---') return null;
  for (let k = 1; k < lines.length; k += 1) {
    if (lines[k] === '---') {
      return {
        fmBody: lines.slice(1, k).join('\n'),
        body: lines.slice(k + 1).join('\n'),
        bodyLineOffset: k + 1,
      };
    }
  }
  return null;
}

function extractStaticStringArg(node) {
  if (!node) return { ok: false };
  if (node.type === 'Literal' && typeof node.value === 'string') {
    return { ok: true, value: node.value };
  }
  if (node.type === 'TemplateLiteral' && node.expressions.length === 0 && node.quasis.length === 1) {
    const cooked = node.quasis[0].value.cooked;
    if (typeof cooked === 'string') return { ok: true, value: cooked };
  }
  return { ok: false };
}

function extractStaticKey(node, constBindings = null) {
  const direct = extractStaticStringArg(node);
  if (direct.ok) return direct;
  if (!node) return { ok: false };
  if (node.type === 'Identifier' && constBindings && constBindings.has(node.name)) {
    return { ok: true, value: constBindings.get(node.name) };
  }
  if (node.type === 'BinaryExpression' && node.operator === '+') {
    const left = extractStaticKey(node.left, constBindings);
    const right = extractStaticKey(node.right, constBindings);
    if (left.ok && right.ok) return { ok: true, value: left.value + right.value };
  }
  if (node.type === 'TemplateLiteral') {
    let out = '';
    for (let i = 0; i < node.quasis.length; i += 1) {
      const cooked = node.quasis[i].value.cooked;
      if (typeof cooked !== 'string') return { ok: false };
      out += cooked;
      if (i < node.expressions.length) {
        const expr = extractStaticKey(node.expressions[i], constBindings);
        if (!expr.ok) return { ok: false };
        out += expr.value;
      }
    }
    return { ok: true, value: out };
  }
  return { ok: false };
}

function collectPatternIdentifiers(pattern, counts) {
  if (!pattern) return;
  if (pattern.type === 'Identifier') {
    counts.set(pattern.name, (counts.get(pattern.name) || 0) + 1);
  } else if (pattern.type === 'AssignmentPattern') {
    collectPatternIdentifiers(pattern.left, counts);
  } else if (pattern.type === 'RestElement') {
    collectPatternIdentifiers(pattern.argument, counts);
  } else if (pattern.type === 'ArrayPattern') {
    for (const el of pattern.elements) collectPatternIdentifiers(el, counts);
  } else if (pattern.type === 'ObjectPattern') {
    for (const prop of pattern.properties) {
      if (prop.type === 'Property') collectPatternIdentifiers(prop.value, counts);
      else if (prop.type === 'RestElement') collectPatternIdentifiers(prop.argument, counts);
    }
  }
}

function collectImmutableConstStrings(ast) {
  const bindingCounts = new Map();
  const constDecls = [];
  walk.full(ast, node => {
    if (node.type === 'VariableDeclaration') {
      for (const decl of node.declarations) {
        collectPatternIdentifiers(decl.id, bindingCounts);
        if (node.kind === 'const' && decl.id?.type === 'Identifier' && decl.init) {
          constDecls.push({ name: decl.id.name, init: decl.init });
        }
      }
    } else if (node.type === 'FunctionDeclaration' || node.type === 'FunctionExpression' || node.type === 'ArrowFunctionExpression') {
      if (node.id?.type === 'Identifier') {
        bindingCounts.set(node.id.name, (bindingCounts.get(node.id.name) || 0) + 1);
      }
      for (const param of node.params || []) collectPatternIdentifiers(param, bindingCounts);
    } else if (node.type === 'ClassDeclaration' || node.type === 'ClassExpression') {
      if (node.id?.type === 'Identifier') {
        bindingCounts.set(node.id.name, (bindingCounts.get(node.id.name) || 0) + 1);
      }
    } else if (node.type === 'CatchClause' && node.param) {
      collectPatternIdentifiers(node.param, bindingCounts);
    } else if (node.type === 'ImportDeclaration') {
      for (const spec of node.specifiers || []) {
        if (spec.local?.type === 'Identifier') {
          bindingCounts.set(spec.local.name, (bindingCounts.get(spec.local.name) || 0) + 1);
        }
      }
    } else if (node.type === 'AssignmentExpression') {
      collectPatternIdentifiers(node.left, bindingCounts);
    } else if ((node.type === 'ForInStatement' || node.type === 'ForOfStatement') && node.left?.type !== 'VariableDeclaration') {
      collectPatternIdentifiers(node.left, bindingCounts);
    } else if (node.type === 'UpdateExpression' && node.argument?.type === 'Identifier') {
      bindingCounts.set(node.argument.name, (bindingCounts.get(node.argument.name) || 0) + 1);
    }
  });

  const resolved = new Map();
  const candidates = constDecls.filter(d => bindingCounts.get(d.name) === 1);
  for (let pass = 0; pass < 16; pass += 1) {
    let progress = false;
    for (const { name, init } of candidates) {
      if (resolved.has(name)) continue;
      const val = extractStaticKey(init, resolved);
      if (val.ok) {
        resolved.set(name, val.value);
        progress = true;
      }
    }
    if (!progress) break;
  }
  return resolved;
}

function isRequireCallee(callee, constBindings = null) {
  if (!callee) return false;
  if (callee.type === 'ChainExpression') return isRequireCallee(callee.expression, constBindings);
  if (callee.type === 'Identifier' && callee.name === 'require') return true;
  if (callee.type === 'SequenceExpression' && callee.expressions.length > 0) {
    return isRequireCallee(callee.expressions[callee.expressions.length - 1], constBindings);
  }
  if (callee.type === 'MemberExpression') {
    const obj = callee.object;
    const isGlobal = obj?.type === 'Identifier' && (obj.name === 'globalThis' || obj.name === 'global');
    if (!isGlobal) return false;
    if (!callee.computed && callee.property?.type === 'Identifier' && callee.property.name === 'require') return true;
    if (callee.computed) {
      const prop = extractStaticKey(callee.property, constBindings);
      if (prop.ok && prop.value === 'require') return true;
    }
  }
  return false;
}

const verifiedMjsSyntaxCache = new Set();
const MAX_SYNTAX_CACHE_ENTRIES = 1024;

function checkJsSyntaxWithNode(absFile, rel, raw, errors) {
  const isMjs = absFile.endsWith('.mjs');
  let digest = null;
  if (isMjs) {
    digest = crypto.createHash('sha256').update(raw).digest('hex');
    if (verifiedMjsSyntaxCache.has(digest)) return;
  }
  try {
    execFileSync(process.execPath, ['--check', absFile], { stdio: 'pipe' });
    if (digest) {
      if (verifiedMjsSyntaxCache.size >= MAX_SYNTAX_CACHE_ENTRIES) verifiedMjsSyntaxCache.clear();
      verifiedMjsSyntaxCache.add(digest);
    }
  } catch (err) {
    errors.push(`JS syntax error in ${rel}: ${err.stderr?.toString('utf8').trim() || err.message}`);
  }
}
function checkDecodedJsPrivacy(ast, rel, errors) {
  walk.full(ast, node => {
    if (node.type === 'Literal' && typeof node.value === 'string') {
      checkPrivacyLeaks(rel, node.value, errors);
    } else if (node.type === 'TemplateElement' && typeof node.value?.cooked === 'string') {
      checkPrivacyLeaks(rel, node.value.cooked, errors);
    }
  });
}

function checkZeroExternalImports(ast, absFile, realSkillRoot, rel, errors) {
  const constBindings = collectImmutableConstStrings(ast);
  const specs = [];
  walk.simple(ast, {
    ImportDeclaration(node) {
      if (typeof node.source?.value === 'string') specs.push(node.source.value);
      for (const spec of node.specifiers || []) {
        if (spec.type !== 'ImportSpecifier') continue;
        const importedName =
          spec.imported?.type === 'Identifier'
            ? spec.imported.name
            : spec.imported?.type === 'Literal' && typeof spec.imported.value === 'string'
              ? spec.imported.value
              : null;
        if (importedName && FORBIDDEN_LOADER_IDENTIFIERS.has(importedName)) {
          errors.push(`${rel}: dynamic module loader API (${importedName}) forbidden in self-contained skill script`);
        }
      }
    },
    ExportNamedDeclaration(node) {
      if (typeof node.source?.value === 'string') specs.push(node.source.value);
      for (const spec of node.specifiers || []) {
        if (spec.type !== 'ExportSpecifier') continue;
        const localName =
          spec.local?.type === 'Identifier'
            ? spec.local.name
            : spec.local?.type === 'Literal' && typeof spec.local.value === 'string'
              ? spec.local.value
              : null;
        if (localName && FORBIDDEN_LOADER_IDENTIFIERS.has(localName)) {
          errors.push(`${rel}: dynamic module loader API (${localName}) forbidden in self-contained skill script`);
        }
      }
    },
    ExportAllDeclaration(node) {
      if (typeof node.source?.value === 'string') specs.push(node.source.value);
    },
    ImportExpression(node) {
      const arg = extractStaticKey(node.source, constBindings);
      if (arg.ok) {
        specs.push(arg.value);
      } else {
        errors.push(`${rel}: dynamic or computed import() forbidden in self-contained skill script`);
      }
    },
    Identifier(node) {
      if (FORBIDDEN_LOADER_IDENTIFIERS.has(node.name)) {
        errors.push(`${rel}: dynamic module loader API (${node.name}) forbidden in self-contained skill script`);
      }
    },
    MemberExpression(node) {
      const staticProp = node.computed
        ? extractStaticKey(node.property, constBindings)
        : node.property?.type === 'Identifier'
          ? { ok: true, value: node.property.name }
          : { ok: false };
      if (!staticProp.ok) {
        if (
          node.computed &&
          node.object?.type === 'Identifier' &&
          SENSITIVE_GLOBAL_OBJECTS.has(node.object.name)
        ) {
          errors.push(
            `${rel}: dynamic computed property lookup on ${node.object.name} forbidden in self-contained skill script`
          );
        }
        return;
      }
      const propName = staticProp.value;
      if (FORBIDDEN_LOADER_IDENTIFIERS.has(propName)) {
        errors.push(`${rel}: dynamic module loader API (${propName}) forbidden in self-contained skill script`);
      } else if (
        propName === 'require' &&
        node.object?.type === 'Identifier' &&
        (node.object.name === 'globalThis' || node.object.name === 'global')
      ) {
        errors.push(`${rel}: global require access forbidden in self-contained skill script`);
      }
    },
    ObjectPattern(node) {
      for (const prop of node.properties) {
        if (prop.type !== 'Property') continue;
        const name = prop.computed
          ? (() => {
              const k = extractStaticKey(prop.key, constBindings);
              return k.ok ? k.value : null;
            })()
          : prop.key?.type === 'Identifier'
            ? prop.key.name
            : prop.key?.type === 'Literal' && typeof prop.key.value === 'string'
              ? prop.key.value
              : null;
        if (name && FORBIDDEN_LOADER_IDENTIFIERS.has(name)) {
          errors.push(`${rel}: dynamic module loader API (${name}) forbidden in self-contained skill script`);
        }
      }
    },
    Property(node) {
      if (!node.computed) {
        const name =
          node.key?.type === 'Identifier'
            ? node.key.name
            : node.key?.type === 'Literal' && typeof node.key.value === 'string'
              ? node.key.value
              : null;
        if (name && FORBIDDEN_LOADER_IDENTIFIERS.has(name)) {
          errors.push(`${rel}: dynamic module loader API (${name}) forbidden in self-contained skill script`);
        }
        return;
      }
      const key = extractStaticKey(node.key, constBindings);
      if (key.ok && FORBIDDEN_LOADER_IDENTIFIERS.has(key.value)) {
        errors.push(`${rel}: dynamic module loader API (${key.value}) forbidden in self-contained skill script`);
      }
    },
    CallExpression(node) {
      if (!isRequireCallee(node.callee, constBindings)) return;
      const arg = node.arguments.length === 1 ? extractStaticKey(node.arguments[0], constBindings) : { ok: false };
      if (arg.ok) {
        specs.push(arg.value);
      } else {
        errors.push(`${rel}: dynamic or computed require() forbidden in self-contained skill script`);
      }
    },
  });

  for (const spec of specs) {
    if (spec === 'node:module' || spec.startsWith('node:module/')) {
      errors.push(`${rel}: node:module loader import forbidden in self-contained skill script (${JSON.stringify(spec)})`);
      continue;
    }
    if (spec.startsWith('node:')) {
      if (!isBuiltin(spec)) {
        errors.push(`${rel}: unknown or unsupported Node built-in import (${JSON.stringify(spec)})`);
      }
      continue;
    }
    if (spec.startsWith('./') || spec.startsWith('../')) {
      // Enforce BOTH filesystem (CommonJS) and ESM URL containment so neither ./#/../ nor ./%2E%2E/ can escape,
      // and require the resolved relative target to exist as a regular non-symlink file inside the skill tree.
      const fsResolvedRaw = path.resolve(path.dirname(absFile), spec);
      const fsResolved = fs.existsSync(fsResolvedRaw) ? fs.realpathSync(fsResolvedRaw) : fsResolvedRaw;
      let urlResolvedRaw;
      let urlResolved;
      try {
        urlResolvedRaw = fileURLToPath(new URL(spec, pathToFileURL(absFile)));
        urlResolved = fs.existsSync(urlResolvedRaw) ? fs.realpathSync(urlResolvedRaw) : urlResolvedRaw;
      } catch {
        errors.push(`${rel}: malformed relative import specifier (${JSON.stringify(spec)})`);
        continue;
      }
      const fsInside = fsResolved === realSkillRoot || fsResolved.startsWith(realSkillRoot + path.sep);
      const urlInside = urlResolved === realSkillRoot || urlResolved.startsWith(realSkillRoot + path.sep);
      if (!fsInside || !urlInside) {
        errors.push(`${rel}: relative import escapes self-contained ${SKILL_REL}/ (${JSON.stringify(spec)})`);
        continue;
      }
      const targetExists = fs.existsSync(urlResolvedRaw);
      const targetLstat = targetExists ? fs.lstatSync(urlResolvedRaw) : null;
      if (!targetLstat || targetLstat.isSymbolicLink() || !targetLstat.isFile()) {
        errors.push(`${rel}: relative import target does not exist or is not a regular file (${JSON.stringify(spec)})`);
      }
      continue;
    }
    errors.push(`${rel}: third-party import forbidden in self-contained skill script (${JSON.stringify(spec)})`);
  }
}

function checkPrivacyLeaks(rel, raw, errors) {
  const leak = raw.match(SKILL_WIDE_FORBIDDEN_RE);
  if (leak) {
    errors.push(`${rel}: contains forbidden private/host-hack term (${JSON.stringify(leak[0])})`);
  }
  const homeLeak = raw.match(LOCAL_USER_PATH_RE);
  if (homeLeak) {
    errors.push(`${rel}: contains local user path leak (${JSON.stringify(homeLeak[0])})`);
  }
}

function checkDecodedPrivacyLeaks(rel, value, errors, { localPathsOnly = false } = {}) {
  const stack = [value];
  const seen = new Set();
  while (stack.length > 0) {
    const cur = stack.pop();
    if (typeof cur === 'string') {
      if (localPathsOnly) {
        const homeLeak = cur.match(LOCAL_USER_PATH_RE);
        if (homeLeak) errors.push(`${rel}: contains local user path leak (${JSON.stringify(homeLeak[0])})`);
      } else {
        checkPrivacyLeaks(rel, cur, errors);
      }
      continue;
    }
    if (cur && typeof cur === 'object') {
      if (seen.has(cur)) continue;
      seen.add(cur);
      if (Array.isArray(cur) || cur instanceof Set) {
        for (const item of cur) stack.push(item);
      } else if (cur instanceof Map) {
        for (const [k, v] of cur.entries()) {
          stack.push(k);
          stack.push(v);
        }
      } else {
        for (const [k, v] of Object.entries(cur)) {
          stack.push(k);
          stack.push(v);
        }
      }
    }
  }
}

function checkJsonDuplicateKeysAndPrivacy(rel, raw, errors, { localPathsOnly = false } = {}) {
  const doc = YAML.parseDocument(raw, { strict: true, uniqueKeys: true });
  if (doc.errors.length > 0) {
    errors.push(`Invalid or duplicate-key JSON in ${rel}: ${doc.errors[0].message}`);
  }
  YAML.visit(doc, {
    Scalar(_, node) {
      if (typeof node.value !== 'string') return;
      if (localPathsOnly) {
        const homeLeak = node.value.match(LOCAL_USER_PATH_RE);
        if (homeLeak) errors.push(`${rel}: contains local user path leak (${JSON.stringify(homeLeak[0])})`);
      } else {
        checkPrivacyLeaks(rel, node.value, errors);
      }
    },
  });
}

function buildSanitizedGitEnv() {
  const env = {
    ...process.env,
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_CONFIG_SYSTEM: '/dev/null',
    GIT_CONFIG_NOSYSTEM: '1',
  };
  for (const key of GIT_ENV_VARS_TO_CLEAR) delete env[key];
  return env;
}

let sharedBareGitDir = null;
function getSharedBareGitDir() {
  if (sharedBareGitDir && fs.existsSync(sharedBareGitDir)) return sharedBareGitDir;
  sharedBareGitDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tl-gi-'));
  execFileSync('git', ['init', '-q', '--bare', sharedBareGitDir], { stdio: 'pipe', env: buildSanitizedGitEnv() });
  process.once('exit', () => {
    if (sharedBareGitDir) {
      fs.rmSync(sharedBareGitDir, { recursive: true, force: true });
      sharedBareGitDir = null;
    }
  });
  return sharedBareGitDir;
}

function parseMarkdownPure(mdBody) {
  const key = crypto.createHash('sha256').update(mdBody).digest('hex');
  const cached = MD_PARSE_CACHE.get(key);
  if (cached) return cached;

  const tree = fromMarkdown(mdBody, {
    extensions: GFM_EXTENSIONS,
    mdastExtensions: GFM_MDAST_EXTENSIONS,
  });

  const slugger = new GithubSlugger();
  const anchors = new Set();
  const links = [];
  const tableRows = [];
  const htmlLines = [];
  const emptyLinkLines = [];
  const decodedTexts = [];
  const seenLinks = new Set();
  const addLink = (relLine, href) => {
    const linkKey = `${relLine}\0${href}`;
    if (!seenLinks.has(linkKey)) {
      seenLinks.add(linkKey);
      links.push([relLine, href]);
    }
  };

  const definitions = new Map();
  const defStack = [tree];
  while (defStack.length > 0) {
    const cur = defStack.pop();
    if (cur.type === 'definition' && typeof cur.identifier === 'string' && cur.url) {
      if (!definitions.has(cur.identifier)) definitions.set(cur.identifier, cur.url);
    }
    if (Array.isArray(cur.children)) {
      for (let j = cur.children.length - 1; j >= 0; j -= 1) defStack.push(cur.children[j]);
    }
  }

  const collectUrlsInSubtree = rootNode => {
    const urls = [];
    const subStack = [rootNode];
    while (subStack.length > 0) {
      const cur = subStack.pop();
      if (cur.type === 'link' && cur.url) {
        urls.push(cur.url);
      } else if (cur.type === 'linkReference' && typeof cur.identifier === 'string') {
        const defUrl = definitions.get(cur.identifier);
        if (defUrl) urls.push(defUrl);
      }
      if (Array.isArray(cur.children)) {
        for (let j = cur.children.length - 1; j >= 0; j -= 1) subStack.push(cur.children[j]);
      }
    }
    return urls;
  };

  const stack = [tree];
  while (stack.length > 0) {
    const node = stack.pop();
    const relLine = node.position?.start?.line || 1;
    if (node.type === 'heading') {
      anchors.add(slugger.slug(mdastToString(node, { includeImageAlt: false })));
    } else if (node.type === 'tableRow' && Array.isArray(node.children) && node.children.length > 0) {
      tableRows.push({
        firstCellText: mdastToString(node.children[0], { includeImageAlt: false }),
        urls: collectUrlsInSubtree(node),
      });
    } else if (node.type === 'html') {
      htmlLines.push(relLine);
    } else if (node.type === 'link' || node.type === 'definition' || node.type === 'image') {
      if (!node.url) {
        emptyLinkLines.push(relLine);
      } else {
        addLink(relLine, node.url);
        decodedTexts.push(node.url);
        const decUrl = safeDecode(node.url);
        if (decUrl.ok && decUrl.value !== node.url) decodedTexts.push(decUrl.value);
      }
      if (typeof node.title === 'string') decodedTexts.push(node.title);
      if (typeof node.alt === 'string') decodedTexts.push(node.alt);
    } else if (
      (node.type === 'text' || node.type === 'code' || node.type === 'inlineCode') &&
      typeof node.value === 'string'
    ) {
      decodedTexts.push(node.value);
    }
    if (Array.isArray(node.children)) {
      for (let idx = node.children.length - 1; idx >= 0; idx -= 1) {
        stack.push(node.children[idx]);
      }
    }
  }

  const parsed = { anchors, links, tableRows, htmlLines, emptyLinkLines, decodedTexts };
  if (MD_PARSE_CACHE.size >= MAX_MD_CACHE_ENTRIES) MD_PARSE_CACHE.clear();
  MD_PARSE_CACHE.set(key, parsed);
  return parsed;
}

function verifyEffectiveGitignore(root, skillFiles, errors) {
  const gitignorePath = path.join(root, '.gitignore');
  if (!fs.existsSync(gitignorePath)) {
    errors.push('Missing required root .gitignore (must ignore node_modules/)');
    return;
  }
  // Always evaluate tracked .gitignore rules against a controlled bare Git dir so machine-local
  // .git/info/exclude files cannot mask missing ignore rules or perturb results.
  const gitArgs = [
    '--git-dir',
    getSharedBareGitDir(),
    '--work-tree',
    root,
    '-c',
    'core.excludesFile=/dev/null',
    'check-ignore',
    '--no-index',
    '-z',
    '--stdin',
  ];
  const mustIgnoreProbes = ['node_modules/', 'node_modules/pkg/package.json', 'node_modules/pkg/index.js'];
  const governanceProbes = ['.ofidd/.gitignore', '.ofidd/config.json', '.ofidd/scripts/rollback-check.mjs'].filter(p =>
    fs.existsSync(path.join(root, p))
  );
  const skillProbes = skillFiles.map(abs => path.relative(root, abs).replace(/\\/g, '/'));
  const allProbes = [...mustIgnoreProbes, ...governanceProbes, ...skillProbes];

  const run = spawnSync('git', gitArgs, {
    cwd: root,
    input: `${allProbes.join('\0')}\0`,
    encoding: 'utf8',
    env: buildSanitizedGitEnv(),
  });
  if (run.status !== 0 && run.status !== 1) {
    errors.push(`Failed to evaluate .gitignore with git check-ignore: ${run.stderr?.trim() || run.error?.message}`);
    return;
  }
  const ignored = new Set(run.stdout.split('\0').filter(Boolean));
  for (const p of mustIgnoreProbes) {
    if (!ignored.has(p)) {
      errors.push(`.gitignore must effectively ignore ${p}`);
      break;
    }
  }
  for (const p of governanceProbes) {
    if (ignored.has(p)) {
      errors.push(`.gitignore must not ignore tracked .ofidd/ governance file (${p})`);
    }
  }
  for (const p of skillProbes) {
    if (ignored.has(p)) {
      errors.push(`.gitignore must not ignore published ${SKILL_REL}/ file (${p})`);
    }
  }
}

export function verifyRepo(repoRoot) {
  const resolvedRoot = path.resolve(repoRoot);
  const root = fs.existsSync(resolvedRoot) ? fs.realpathSync(resolvedRoot) : resolvedRoot;
  const errors = [];

  const skillRoot = path.join(root, SKILL_REL);
  let skillRootValid = false;
  let realSkillRoot = skillRoot;
  if (!fs.existsSync(skillRoot)) {
    errors.push(`Missing required skill directory: ${SKILL_REL}/`);
  } else if (fs.lstatSync(skillRoot).isSymbolicLink()) {
    errors.push(`Symlink not allowed for skill root: ${SKILL_REL}/`);
  } else {
    skillRootValid = true;
    realSkillRoot = fs.realpathSync(skillRoot);
  }

  const skillFiles = skillRootValid
    ? walkFiles(realSkillRoot, { errors, strictSkillTree: true, root })
    : [];

  for (const abs of skillFiles) {
    const relFromSkill = path.relative(realSkillRoot, abs).replace(/\\/g, '/');
    const layer = classifySkillLayer(relFromSkill);
    if (layer === 'other') {
      errors.push(`Unclassified file inside ${SKILL_REL}/: ${relFromSkill}`);
    }
  }

  // 1. JS/MJS syntax check across repo + strict zero-dependency check on skill scripts
  const skillScripts = skillFiles.filter(
    f => classifySkillLayer(path.relative(realSkillRoot, f).replace(/\\/g, '/')) === 'scripts'
  );
  const jsFiles = [
    ...walkFiles(path.join(root, 'scripts')),
    ...walkFiles(path.join(root, 'tests')),
    ...walkFiles(path.join(root, '.ofidd/scripts')),
    ...skillScripts,
  ].filter(f => /\.(m?js)$/.test(f));

  const PRIVACY_SCAN_SKIP_JS = new Set(['scripts/verify-hygiene.mjs', 'tests/truth-lines.test.mjs']);
  const skillScriptSet = new Set(skillScripts.map(f => fs.realpathSync(f)));
  for (const f of jsFiles) {
    const rel = path.relative(root, f).replace(/\\/g, '/');
    const raw = fs.readFileSync(f, 'utf8');
    const isSkillScript = skillRootValid && skillScriptSet.has(fs.realpathSync(f));
    const checkPrivacy = !PRIVACY_SCAN_SKIP_JS.has(rel);
    if (checkPrivacy) {
      checkPrivacyLeaks(rel, raw, errors);
    }
    checkJsSyntaxWithNode(f, rel, raw, errors);
    if (checkPrivacy || isSkillScript) {
      let ast = null;
      try {
        ast = acorn.parse(raw, { ecmaVersion: 'latest', sourceType: 'module', allowHashBang: true });
      } catch (err) {
        errors.push(`${rel}: JS parse error (${err.message})`);
      }
      if (ast) {
        if (checkPrivacy) checkDecodedJsPrivacy(ast, rel, errors);
        if (isSkillScript) checkZeroExternalImports(ast, f, realSkillRoot, rel, errors);
      }
    }
  }

  // 2. JSON manifest, package.json, package-lock.json, and .gitignore checks
  const parsedJson = new Map();
  const jsonFiles = [];
  for (const rel of REQUIRED_JSON_FILES) {
    const abs = path.join(root, rel);
    if (!fs.existsSync(abs)) {
      errors.push(`Missing required JSON file: ${rel}`);
      continue;
    }
    jsonFiles.push(abs);
    try {
      const raw = fs.readFileSync(abs, 'utf8');
      checkPrivacyLeaks(rel, raw, errors);
      const parsed = JSON.parse(raw);
      if (!isPlainObject(parsed)) {
        errors.push(`JSON file ${rel} must be a JSON object`);
        continue;
      }
      checkJsonDuplicateKeysAndPrivacy(rel, raw, errors);
      parsedJson.set(rel, parsed);
    } catch (err) {
      errors.push(`Invalid JSON in ${rel}: ${err.message}`);
    }
  }

  const pkg = parsedJson.get('package.json');
  if (pkg) {
    if (pkg.private !== true) {
      errors.push('package.json must set "private": true');
    }
    if (pkg.type !== 'module') {
      errors.push('package.json must set "type": "module"');
    }
    for (const field of FORBIDDEN_RUNTIME_DEP_FIELDS) {
      if (field in pkg && hasForbiddenDepValue(pkg[field])) {
        errors.push(`package.json must not declare runtime "${field}" (only devDependencies allowed for repo verification)`);
      }
    }
  }

  const lockPath = path.join(root, 'package-lock.json');
  if (!fs.existsSync(lockPath)) {
    errors.push('Missing required lockfile: package-lock.json');
  } else {
    try {
      const lockRaw = fs.readFileSync(lockPath, 'utf8');
      const homeLeak = lockRaw.match(LOCAL_USER_PATH_RE);
      if (homeLeak) errors.push(`package-lock.json: contains local user path leak (${JSON.stringify(homeLeak[0])})`);
      const lockParsed = JSON.parse(lockRaw);
      if (!isPlainObject(lockParsed)) {
        errors.push('package-lock.json must be a JSON object');
      } else {
        checkJsonDuplicateKeysAndPrivacy('package-lock.json', lockRaw, errors, { localPathsOnly: true });
        if (typeof lockParsed.lockfileVersion !== 'number' || lockParsed.lockfileVersion < 2) {
          errors.push('package-lock.json must declare lockfileVersion >= 2');
        }
        const packages = isPlainObject(lockParsed.packages) ? lockParsed.packages : null;
        const rootPkgEntry = packages && isPlainObject(packages['']) ? packages[''] : null;
        if (!packages || !rootPkgEntry) {
          errors.push('package-lock.json must declare a valid packages[""] root entry');
        } else {
          for (const field of FORBIDDEN_RUNTIME_DEP_FIELDS) {
            if (field in rootPkgEntry && hasForbiddenDepValue(rootPkgEntry[field])) {
              errors.push(`package-lock.json root package must not declare runtime "${field}"`);
            }
          }
          const declaredDevDeps = pkg && isPlainObject(pkg.devDependencies) ? pkg.devDependencies : {};
          const declaredNames = Object.keys(declaredDevDeps).sort();
          const lockDevDeps = isPlainObject(rootPkgEntry.devDependencies) ? rootPkgEntry.devDependencies : {};
          const lockNames = Object.keys(lockDevDeps).sort();
          if (declaredNames.join('\0') !== lockNames.join('\0')) {
            errors.push('package-lock.json packages[""].devDependencies keys must match package.json devDependencies');
          } else {
            for (const depName of declaredNames) {
              if (lockDevDeps[depName] !== declaredDevDeps[depName]) {
                errors.push(
                  `package-lock.json devDependency spec mismatch for "${depName}" (${JSON.stringify(lockDevDeps[depName])} != ${JSON.stringify(declaredDevDeps[depName])})`
                );
              }
              const directEntry = packages[`node_modules/${depName}`];
              if (
                !isPlainObject(directEntry) ||
                typeof directEntry.version !== 'string' ||
                !directEntry.version.trim() ||
                (directEntry.dev !== true && directEntry.devOptional !== true)
              ) {
                errors.push(`package-lock.json missing valid dev entry for declared dependency "node_modules/${depName}"`);
              } else {
                const declaredRange = declaredDevDeps[depName];
                if (
                  typeof declaredRange !== 'string' ||
                  semver.validRange(declaredRange) === null ||
                  !semver.satisfies(directEntry.version, declaredRange)
                ) {
                  errors.push(
                    `package-lock.json resolved version for "${depName}" (${directEntry.version}) does not satisfy declared range (${JSON.stringify(declaredRange)})`
                  );
                }
              }
            }
          }
          const nonRootEntries = Object.entries(packages).filter(([k]) => k !== '');
          if (declaredNames.length > 0 && nonRootEntries.length === 0) {
            errors.push('package-lock.json must contain resolved devDependency entries under packages');
          }
          for (const [pkgKey, entry] of nonRootEntries) {
            if (
              !isPlainObject(entry) ||
              (entry.dev !== true && entry.devOptional !== true) ||
              (!entry.link && (typeof entry.version !== 'string' || !entry.version.trim()))
            ) {
              errors.push(`package-lock.json non-dev or malformed package entry forbidden (${pkgKey})`);
            }
          }
        }
      }
    } catch (err) {
      errors.push(`Invalid JSON in package-lock.json: ${err.message}`);
    }
  }

  verifyEffectiveGitignore(root, skillFiles, errors);

  const plugin = parsedJson.get('.claude-plugin/plugin.json');
  if (plugin) {
    if (plugin.name !== 'truth-lines') {
      errors.push(`.claude-plugin/plugin.json name must be "truth-lines" (got ${JSON.stringify(plugin.name)})`);
    }
    if (typeof plugin.version !== 'string' || !SEMVER_RE.test(plugin.version)) {
      errors.push(`.claude-plugin/plugin.json must declare a valid semver version`);
    }
    if (!Array.isArray(plugin.skills) || !plugin.skills.includes('./skills/truth-lines')) {
      errors.push(`.claude-plugin/plugin.json skills must include "./skills/truth-lines"`);
    } else {
      const seenSkillEntries = new Set();
      for (const entry of plugin.skills) {
        if (!isSafeRelativeManifestPath(entry)) {
          errors.push(
            `.claude-plugin/plugin.json skills entries must be relative "./" paths without parent traversal (got ${JSON.stringify(entry)})`
          );
          continue;
        }
        if (seenSkillEntries.has(entry)) {
          errors.push(`.claude-plugin/plugin.json contains duplicate skill entry: ${entry}`);
          continue;
        }
        seenSkillEntries.add(entry);
        const entryAbs = path.resolve(root, entry);
        if (!fs.existsSync(entryAbs)) {
          errors.push(`.claude-plugin/plugin.json skill path does not exist: ${entry}`);
          continue;
        }
        const realEntry = fs.realpathSync(entryAbs);
        if (realEntry !== root && !realEntry.startsWith(root + path.sep)) {
          errors.push(`.claude-plugin/plugin.json skill path escapes repository root: ${entry}`);
          continue;
        }
        if (!fs.statSync(realEntry).isDirectory()) {
          errors.push(`.claude-plugin/plugin.json skill path must be a directory: ${entry}`);
          continue;
        }
        const entrySkillMd = path.join(realEntry, 'SKILL.md');
        if (!fs.existsSync(entrySkillMd)) {
          errors.push(`.claude-plugin/plugin.json skill directory missing SKILL.md: ${entry}`);
          continue;
        }
        const entrySkillMdLstat = fs.lstatSync(entrySkillMd);
        if (entrySkillMdLstat.isSymbolicLink() || !entrySkillMdLstat.isFile()) {
          errors.push(`.claude-plugin/plugin.json skill SKILL.md must be a regular file (not symlink/dir): ${entry}`);
          continue;
        }
        const realEntrySkillMd = fs.realpathSync(entrySkillMd);
        if (!realEntrySkillMd.startsWith(realEntry + path.sep)) {
          errors.push(`.claude-plugin/plugin.json skill SKILL.md escapes skill directory: ${entry}`);
        }
      }
    }
  }

  const marketplace = parsedJson.get('.claude-plugin/marketplace.json');
  if (marketplace) {
    if (typeof marketplace.name !== 'string' || !marketplace.name.trim()) {
      errors.push(`.claude-plugin/marketplace.json must declare a non-empty "name"`);
    }
    if (!isPlainObject(marketplace.owner) || typeof marketplace.owner.name !== 'string' || !marketplace.owner.name.trim()) {
      errors.push(`.claude-plugin/marketplace.json must declare "owner.name" as a non-empty string`);
    }
    if (!Array.isArray(marketplace.plugins) || marketplace.plugins.length === 0) {
      errors.push(`.claude-plugin/marketplace.json must declare a non-empty "plugins" array`);
    } else {
      const seenPluginNames = new Set();
      let truthLinesEntry = null;
      for (const p of marketplace.plugins) {
        if (!isPlainObject(p) || typeof p.name !== 'string' || !p.name.trim()) {
          errors.push(`.claude-plugin/marketplace.json plugin entry must be an object with a non-empty "name"`);
          continue;
        }
        if (seenPluginNames.has(p.name)) {
          errors.push(`.claude-plugin/marketplace.json contains duplicate plugin entry: ${p.name}`);
        }
        seenPluginNames.add(p.name);
        if (typeof p.version !== 'string' || !SEMVER_RE.test(p.version)) {
          errors.push(`.claude-plugin/marketplace.json plugin entry "${p.name}" must declare a valid semver version`);
        }
        if (!isSafeRelativeManifestPath(p.source)) {
          errors.push(
            `.claude-plugin/marketplace.json plugin "${p.name}" source must be a relative "./" path without parent traversal (got ${JSON.stringify(p.source)})`
          );
        } else {
          const resolvedSource = path.resolve(root, p.source);
          if (!fs.existsSync(resolvedSource)) {
            errors.push(`.claude-plugin/marketplace.json plugin "${p.name}" source does not exist: ${p.source}`);
          } else {
            const realSource = fs.realpathSync(resolvedSource);
            const sourcePluginJson = path.join(realSource, '.claude-plugin/plugin.json');
            if (
              (realSource !== root && !realSource.startsWith(root + path.sep)) ||
              !fs.existsSync(sourcePluginJson) ||
              fs.lstatSync(sourcePluginJson).isSymbolicLink() ||
              !fs.lstatSync(sourcePluginJson).isFile()
            ) {
              errors.push(
                `.claude-plugin/marketplace.json plugin "${p.name}" source does not resolve to a contained plugin.json: ${p.source}`
              );
            }
          }
        }
        if (p.name === 'truth-lines') truthLinesEntry = p;
      }
      if (!truthLinesEntry) {
        errors.push(`.claude-plugin/marketplace.json must list a "truth-lines" plugin entry`);
      } else if (plugin && typeof truthLinesEntry.version === 'string' && SEMVER_RE.test(truthLinesEntry.version) && truthLinesEntry.version !== plugin.version) {
        errors.push(`Plugin version mismatch: plugin.json (${plugin.version}) != marketplace.json (${truthLinesEntry.version})`);
      }
    }
  }

  const tg = parsedJson.get('trust-gates.json');
  if (tg) {
    if (tg.version !== 1 || typeof tg.receiptPath !== 'string' || !tg.receiptPath.trim()) {
      errors.push(`trust-gates.json must declare version: 1 and a non-empty receiptPath`);
    }
    if (!Array.isArray(tg.gates) || tg.gates.length === 0) {
      errors.push(`trust-gates.json must declare at least one gate`);
    } else {
      for (const g of tg.gates) {
        if (!isPlainObject(g) || typeof g.id !== 'string' || !g.id.trim() || typeof g.command !== 'string' || !g.command.trim()) {
          errors.push(`trust-gates.json contains malformed gate entry`);
        }
      }
    }
  }

  // 3. SKILL.md YAML 1.2 frontmatter + required mode playbooks
  const skillMd = path.join(skillRoot, 'SKILL.md');
  if (!fs.existsSync(skillMd)) {
    errors.push(`Missing ${SKILL_REL}/SKILL.md`);
  } else {
    const raw = fs.readFileSync(skillMd, 'utf8');
    const cleanRaw = raw.startsWith('\uFEFF') ? raw.slice(1) : raw;
    const fm = splitSkillFrontmatter(cleanRaw.replace(/\r\n?/g, '\n'));
    if (!fm) {
      errors.push(`${SKILL_REL}/SKILL.md missing YAML frontmatter`);
    } else if (YAML_ALWAYS_PROHIBITED_RE.test(fm.fmBody)) {
      errors.push(`${SKILL_REL}/SKILL.md YAML frontmatter contains prohibited control character`);
    } else {
      const doc = YAML.parseDocument(fm.fmBody, { strict: true, uniqueKeys: true });
      if (doc.errors.length > 0) {
        errors.push(`${SKILL_REL}/SKILL.md invalid YAML frontmatter: ${doc.errors[0].message}`);
      } else if (doc.warnings.length > 0) {
        errors.push(`${SKILL_REL}/SKILL.md YAML frontmatter warning: ${doc.warnings[0].message}`);
      } else {
        let yamlAstValid = true;
        const quotedScalarRanges = [];
        YAML.visit(doc, {
          Scalar(_, node) {
            if ((node.type === 'QUOTE_DOUBLE' || node.type === 'QUOTE_SINGLE') && Array.isArray(node.range)) {
              quotedScalarRanges.push([node.range[0], node.range[1]]);
            }
          },
          Map(_, map) {
            const seenKeys = new Set();
            for (const item of map.items) {
              let keyNode = item.key;
              if (YAML.isAlias(keyNode)) {
                keyNode = keyNode.resolve(doc);
                if (!keyNode) {
                  yamlAstValid = false;
                  errors.push(`${SKILL_REL}/SKILL.md invalid YAML frontmatter: unresolved alias key`);
                  continue;
                }
              }
              if (!YAML.isScalar(keyNode)) {
                yamlAstValid = false;
                errors.push(`${SKILL_REL}/SKILL.md invalid YAML frontmatter: non-scalar mapping key not allowed`);
                continue;
              }
              const keyStr = String(keyNode.value);
              if (seenKeys.has(keyStr)) {
                yamlAstValid = false;
                errors.push(`${SKILL_REL}/SKILL.md invalid YAML frontmatter: duplicate resolved mapping key (${JSON.stringify(keyStr)})`);
              }
              seenKeys.add(keyStr);
            }
          },
        });
        // YAML 1.2.2 §5.1, §7.3.1, §7.3.2: reject DEL (U+007F) and C1 controls (except NEL U+0085) outside quoted scalars
        quotedScalarRanges.sort((a, b) => a[0] - b[0]);
        let cursor = 0;
        for (const [start, end] of quotedScalarRanges) {
          if (start > cursor && YAML_UNQUOTED_PROHIBITED_RE.test(fm.fmBody.slice(cursor, start))) {
            yamlAstValid = false;
            errors.push(`${SKILL_REL}/SKILL.md YAML frontmatter contains prohibited non-printable control character`);
            break;
          }
          cursor = Math.max(cursor, end);
        }
        if (yamlAstValid && cursor < fm.fmBody.length && YAML_UNQUOTED_PROHIBITED_RE.test(fm.fmBody.slice(cursor))) {
          yamlAstValid = false;
          errors.push(`${SKILL_REL}/SKILL.md YAML frontmatter contains prohibited non-printable control character`);
        }
        if (yamlAstValid) {
          let data;
          let parsedOk = true;
          try {
            data = doc.toJS();
          } catch (err) {
            parsedOk = false;
            errors.push(`${SKILL_REL}/SKILL.md invalid YAML frontmatter: ${err.message}`);
          }
          if (parsedOk) {
            if (!isPlainObject(data)) {
              errors.push(`${SKILL_REL}/SKILL.md frontmatter must be a YAML mapping`);
            } else {
              checkDecodedPrivacyLeaks(`${SKILL_REL}/SKILL.md`, data, errors);
              if (data.name !== 'truth-lines') {
                errors.push(`${SKILL_REL}/SKILL.md frontmatter must declare name: truth-lines`);
              }
              const desc = typeof data.description === 'string' ? data.description : '';
              const normalizedDesc = desc.replace(/[\s\u0085\u00a0\u2028\u2029]+/g, ' ').trim();
              if (normalizedDesc.length < 20 || !desc.isWellFormed()) {
                errors.push(`${SKILL_REL}/SKILL.md frontmatter description must be non-empty meaningful text`);
              }
            }
          }
        }
      }
    }
    for (const expectedTarget of REQUIRED_SKILL_ROUTES.values()) {
      const pbPath = path.join(skillRoot, expectedTarget);
      if (!fs.existsSync(pbPath)) {
        errors.push(`Missing required playbook: ${SKILL_REL}/${expectedTarget}`);
      }
    }
  }

  // 4. Markdown AST scanning (mdast + GFM + github-slugger): links, anchors, 3-line headers, DAG, neutrality
  for (const requiredDoc of REQUIRED_ROOT_DOCS) {
    if (!fs.existsSync(path.join(root, requiredDoc))) {
      errors.push(`Missing required repository document: ${requiredDoc}`);
    }
  }
  const mdFiles = [
    ...REQUIRED_ROOT_DOCS.map(f => path.join(root, f)),
    ...skillFiles.filter(f => f.endsWith('.md')),
  ].filter(f => fs.existsSync(f));

  const realSkillMd = fs.existsSync(skillMd) ? fs.realpathSync(skillMd) : null;
  const scanCache = new Map();

  function scanMd(abs) {
    const realAbs = fs.realpathSync(abs);
    if (scanCache.has(realAbs)) return scanCache.get(realAbs);
    const rel = path.relative(root, abs).replace(/\\/g, '/');
    const raw = fs.readFileSync(abs, 'utf8');
    let cleanRaw = raw;
    if (cleanRaw.startsWith('\uFEFF')) {
      errors.push(`${rel}:1: UTF-8 BOM (\\uFEFF) is not allowed`);
      cleanRaw = cleanRaw.slice(1);
    }
    const normRaw = cleanRaw.replace(/\r\n?/g, '\n');
    const lines = normRaw.split('\n');

    let mdBody = normRaw;
    let bodyLineOffset = 0;
    if (realSkillMd && realAbs === realSkillMd) {
      const fm = splitSkillFrontmatter(normRaw);
      if (fm) {
        mdBody = fm.body;
        bodyLineOffset = fm.bodyLineOffset;
      }
    }

    const parsed = parseMarkdownPure(mdBody);
    for (const relLine of parsed.htmlLines) {
      errors.push(`${rel}:${relLine + bodyLineOffset}: raw HTML is not allowed in repository Markdown`);
    }
    for (const relLine of parsed.emptyLinkLines) {
      errors.push(`${rel}:${relLine + bodyLineOffset}: empty link destination not allowed`);
    }
    for (const text of parsed.decodedTexts) {
      checkPrivacyLeaks(rel, text, errors);
    }
    const links = parsed.links.map(([relLine, href]) => [relLine + bodyLineOffset, href]);
    const info = { raw, lines, anchors: parsed.anchors, links, tableRows: parsed.tableRows };
    scanCache.set(realAbs, info);
    return info;
  }

  let refCount = 0;
  let harnessCount = 0;
  let dagViolations = 0;
  let badHeaders = 0;
  const skillGraph = new Map();

  for (const abs of mdFiles) {
    const rel = path.relative(root, abs).replace(/\\/g, '/');
    const info = scanMd(abs);
    const realAbs = fs.realpathSync(abs);
    const inSkill = skillRootValid && realAbs.startsWith(realSkillRoot + path.sep);
    const relFromSkill = inSkill ? path.relative(realSkillRoot, realAbs).replace(/\\/g, '/') : null;
    const srcLayer = relFromSkill ? classifySkillLayer(relFromSkill) : null;
    if (inSkill && !skillGraph.has(relFromSkill)) skillGraph.set(relFromSkill, new Set());

    checkPrivacyLeaks(rel, info.raw, errors);

    // 3-line Doc Header check on references/ and harness/
    if (srcLayer === 'references' || srcLayer === 'harness') {
      if (srcLayer === 'references') refCount += 1;
      if (srcLayer === 'harness') harnessCount += 1;
      if (
        !/^Owns:[ \t]+\S/.test(info.lines[0] || '') ||
        !/^Excludes:[ \t]+\S/.test(info.lines[1] || '') ||
        !/^Recheck when:[ \t]+\S/.test(info.lines[2] || '')
      ) {
        badHeaders += 1;
        errors.push(`${rel}: must start with non-empty 3-line header (Owns: / Excludes: / Recheck when:)`);
      }
    }

    // Strict tool/host/VCS neutrality check on references/, harness/, and assets/templates/
    if (srcLayer === 'references' || srcLayer === 'harness' || srcLayer === 'templates') {
      const neutralMatch =
        info.raw.match(NEUTRAL_LAYER_FORBIDDEN_RE) || info.raw.match(NEUTRAL_LAYER_CASE_SENSITIVE_RE);
      if (neutralMatch) {
        errors.push(`${rel}: violates tool/host neutrality in ${srcLayer}/ (found ${JSON.stringify(neutralMatch[0])})`);
      }
    }

    // Link, anchor, canonical containment, and one-way DAG check
    for (const [lineNo, rawHref] of info.links) {
      if (EXTERNAL_URL_RE.test(rawHref)) {
        if (srcLayer === 'skill') {
          dagViolations += 1;
          errors.push(`${rel}:${lineNo}: external link forbidden in self-contained ${SKILL_REL}/SKILL.md (${rawHref})`);
        }
        continue;
      }
      const hashIdx = rawHref.indexOf('#');
      const filePart = hashIdx === -1 ? rawHref : rawHref.slice(0, hashIdx);
      const hashPart = hashIdx === -1 ? '' : rawHref.slice(hashIdx + 1);

      let target = abs;
      if (filePart) {
        const decFile = safeDecode(filePart.split('?')[0]);
        if (!decFile.ok) {
          errors.push(`${rel}:${lineNo}: malformed percent-encoding in ${rawHref}`);
          continue;
        }
        target = path.resolve(path.dirname(abs), decFile.value);
      }

      if (!fs.existsSync(target)) {
        errors.push(`${rel}:${lineNo}: broken link ${rawHref}`);
        continue;
      }
      const realTarget = fs.realpathSync(target);
      const targetStat = fs.statSync(realTarget);
      if (filePart && realTarget !== root && !realTarget.startsWith(root + path.sep)) {
        if (inSkill) dagViolations += 1;
        errors.push(`${rel}:${lineNo}: link escapes repository root (${rawHref})`);
        continue;
      }

      if (hashIdx !== -1 && hashPart === '') {
        errors.push(`${rel}:${lineNo}: empty anchor fragment in ${rawHref}`);
      } else if (hashPart) {
        const decHash = safeDecode(hashPart);
        if (!decHash.ok) {
          errors.push(`${rel}:${lineNo}: malformed percent-encoding in anchor #${hashPart}`);
          continue;
        }
        if (!targetStat.isFile()) {
          errors.push(`${rel}:${lineNo}: anchor #${hashPart} cannot target non-file ${rawHref}`);
        } else if (realTarget.toLowerCase().endsWith('.md')) {
          const targetAnchors = scanMd(realTarget).anchors;
          if (!targetAnchors.has(decHash.value)) {
            errors.push(`${rel}:${lineNo}: broken anchor #${hashPart} in ${path.relative(root, realTarget)}`);
          }
        }
      }

      if (inSkill && filePart) {
        const targetInSkill = realTarget === realSkillRoot || realTarget.startsWith(realSkillRoot + path.sep);
        if (!targetInSkill) {
          dagViolations += 1;
          errors.push(`${rel}:${lineNo}: link escapes self-contained ${SKILL_REL}/ (${rawHref})`);
          continue;
        }
        const targetRelFromSkill = path.relative(realSkillRoot, realTarget).replace(/\\/g, '/');
        if (targetRelFromSkill === relFromSkill) {
          dagViolations += 1;
          errors.push(`${rel}:${lineNo}: self-file link forbidden inside ${SKILL_REL}/ (${rawHref})`);
          continue;
        }
        const dstLayer = classifySkillLayer(targetRelFromSkill);
        const allowed = ALLOWED_DAG_TARGETS[srcLayer];
        if (!allowed || !allowed.has(dstLayer)) {
          dagViolations += 1;
          errors.push(`${rel}:${lineNo}: DAG violation (${srcLayer} -> ${dstLayer} via ${rawHref})`);
        }
        skillGraph.get(relFromSkill).add(targetRelFromSkill);
      }
    }
  }

  // Validate required SKILL.md mode routing from the parsed AST link graph and mode routing table
  if (realSkillMd && scanCache.has(realSkillMd)) {
    const skillEdges = skillGraph.get('SKILL.md') || new Set();
    const skillInfo = scanCache.get(realSkillMd);
    for (const [mode, expectedTarget] of REQUIRED_SKILL_ROUTES.entries()) {
      if (!skillEdges.has(expectedTarget)) {
        errors.push(`${SKILL_REL}/SKILL.md must link to ${expectedTarget}`);
      }
      const modeRe = new RegExp(`\\b${mode}\\b`, 'i');
      const matchingRows = skillInfo.tableRows.filter(row => modeRe.test(row.firstCellText));
      if (matchingRows.length === 0) {
        errors.push(`${SKILL_REL}/SKILL.md mode table missing route row for "${mode}"`);
      } else {
        for (const row of matchingRows) {
          const resolvedRowTargets = row.urls
            .filter(u => !EXTERNAL_URL_RE.test(u))
            .map(u => {
              const fp = u.split('#')[0].split('?')[0];
              if (!fp) return '';
              const dec = safeDecode(fp);
              if (!dec.ok) return '';
              const resolved = path.resolve(realSkillRoot, dec.value);
              return path.relative(realSkillRoot, resolved).replace(/\\/g, '/');
            })
            .filter(Boolean);
          if (!resolvedRowTargets.includes(expectedTarget) || resolvedRowTargets.some(t => t !== expectedTarget)) {
            errors.push(`${SKILL_REL}/SKILL.md mode "${mode}" row must link exclusively to ${expectedTarget}`);
          }
        }
      }
    }
  }

  // 5. Acyclicity check across intra-skill link graph (iterative O(V + E) DFS with bounded cycle diagnostics)
  const MAX_CYCLE_PREVIEW = 16;
  const MAX_CYCLE_ERRORS = 50;
  let emittedCycleErrors = 0;
  let suppressedCycleErrors = 0;
  const formatCyclePreview = (pathNodes, startIdx, next) => {
    const cycleLen = pathNodes.length - startIdx;
    if (cycleLen <= MAX_CYCLE_PREVIEW) {
      return pathNodes.slice(startIdx).concat(next).join(' -> ');
    }
    const half = Math.floor(MAX_CYCLE_PREVIEW / 2);
    const head = pathNodes.slice(startIdx, startIdx + half);
    const tail = pathNodes.slice(pathNodes.length - half);
    return `${head.join(' -> ')} -> ... (${cycleLen - half * 2} more) ... -> ${tail.join(' -> ')} -> ${next}`;
  };
  const color = new Map(); // 0/undef = unvisited, 1 = visiting, 2 = done
  for (const startNode of skillGraph.keys()) {
    if (color.get(startNode)) continue;
    color.set(startNode, 1);
    const pathNodes = [startNode];
    const pathIndex = new Map([[startNode, 0]]);
    const frames = [{ node: startNode, iter: (skillGraph.get(startNode) || new Set()).values() }];
    while (frames.length > 0) {
      const top = frames[frames.length - 1];
      const step = top.iter.next();
      if (step.done) {
        color.set(top.node, 2);
        pathNodes.pop();
        pathIndex.delete(top.node);
        frames.pop();
        continue;
      }
      const next = step.value;
      if (color.get(next) === 1) {
        dagViolations += 1;
        if (emittedCycleErrors < MAX_CYCLE_ERRORS) {
          const cycle = formatCyclePreview(pathNodes, pathIndex.get(next), next);
          errors.push(`DAG cycle detected inside ${SKILL_REL}/: ${cycle}`);
          emittedCycleErrors += 1;
        } else {
          suppressedCycleErrors += 1;
        }
      } else if (!color.get(next)) {
        color.set(next, 1);
        pathIndex.set(next, pathNodes.length);
        pathNodes.push(next);
        frames.push({ node: next, iter: (skillGraph.get(next) || new Set()).values() });
      }
    }
  }
  if (suppressedCycleErrors > 0) {
    errors.push(`DAG cycle diagnostics capped: ${suppressedCycleErrors} additional cycles omitted`);
  }

  return {
    ok: errors.length === 0,
    jsCount: jsFiles.length,
    jsonCount: jsonFiles.length,
    mdCount: mdFiles.length,
    refCount,
    harnessCount,
    badHeaders,
    dagViolations,
    errors,
  };
}

if (isMainScript(import.meta.url)) {
  const target = process.argv[2] || '.';
  const res = verifyRepo(target);
  if (!res.ok) {
    console.error(res.errors.join('\n'));
    process.exit(1);
  }
  console.log(
    `Hygiene OK: js=${res.jsCount} json=${res.jsonCount} md=${res.mdCount} refs=${res.refCount} harness=${res.harnessCount} bad_headers=${res.badHeaders} dag_violations=${res.dagViolations}`
  );
}
