#!/usr/bin/env node
import { execFileSync, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import { isBuiltin } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import * as acorn from 'acorn';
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
const VERIFIED_JSON_CACHE = new Set();
const MAX_JSON_CACHE_ENTRIES = 256;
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
  '.trust-gates/config.json',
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
const FORBIDDEN_GLOBAL_CONTAINERS = new Set(['globalThis', 'global']);
// Strictly non-chainable process properties (excludes EventEmitter methods like on/once that return `process`)
const SAFE_PROCESS_PROPS = new Set([
  'argv',
  'env',
  'stdout',
  'stderr',
  'stdin',
  'exit',
  'exitCode',
  'platform',
  'cwd',
  'pid',
  'version',
  'versions',
  'execPath',
  'hrtime',
  'nextTick',
]);
const SAFE_IMPORT_META_PROPS = new Set(['url', 'filename', 'dirname']);
const LOADABLE_MODULE_EXT_RE = /\.(?:mjs|js|cjs)$/;
const SEMVER_RE =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-(?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*)(?:\.(?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*))*)?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;
const NEUTRAL_LAYER_FORBIDDEN_RE =
  /\b(ofidd|trust-gates|marshai|visel|codex|claude|github|gitlab|git|snapshot-hash\.mjs|resolve-state\.mjs|SKILL\.md)\b|(?:^|[^A-Za-z0-9_])(?:\.gitignore|\.gitattributes|\.git(?=\/|[^A-Za-z0-9_]|$))|\b(?:playbooks|harness|scripts)\/[A-Za-z0-9._-]+/i;
const HARNESS_FORBIDDEN_RE =
  /\b(ofidd|trust-gates|marshai|visel|codex|claude|github|gitlab|snapshot-hash\.mjs|resolve-state\.mjs|SKILL\.md)\b|\b(?:playbooks|scripts)\/[A-Za-z0-9._-]+/i;
const TEMPLATE_GITIGNORE_FORBIDDEN_RE =
  /\b(ofidd|trust-gates|marshai|visel|codex|claude|github|gitlab|snapshot-hash\.mjs|resolve-state\.mjs|SKILL\.md)\b|\b(?:playbooks|harness|scripts)\/[A-Za-z0-9._-]+/i;
// Case-sensitive VCS HEAD detector that allows neutral HTTP HEAD usage and lowercase English words
const HTTP_OTHER_METHOD_RE = '(?:GET|POST|PUT|PATCH|DELETE|OPTIONS|TRACE|CONNECT)';
const HTTP_SEP_RE = '(?:\\s*/\\s*|\\s*,\\s*(?:or\\s+|and\\s+)?|\\s+(?:or|and)\\s+)';
const HTTP_HEAD_SAFE_RE = new RegExp(
  `\\b(?:HTTP(?:/\\d(?:\\.\\d)?)?\\s+HEAD` +
    `|HEAD\\s+(?:requests?|methods?|verbs?|endpoints?|probes?|responses?|calls?|checks?|handlers?)` +
    `|${HTTP_OTHER_METHOD_RE}(?:${HTTP_SEP_RE}${HTTP_OTHER_METHOD_RE})*${HTTP_SEP_RE}HEAD` +
    `|HEAD${HTTP_SEP_RE}${HTTP_OTHER_METHOD_RE})\\b`,
  'g'
);
function findVcsHeadMatch(text) {
  const scrubbed = String(text ?? '').replace(HTTP_HEAD_SAFE_RE, ' ');
  return scrubbed.match(/\bHEAD\b/);
}
function stripTrailingUnescapedSpaces(line) {
  let end = line.length;
  if (end > 0 && line[end - 1] === '\r') end -= 1;
  while (end > 0 && line[end - 1] === ' ') {
    let bs = 0;
    for (let i = end - 2; i >= 0 && line[i] === '\\'; i -= 1) bs += 1;
    if (bs % 2 === 1) break;
    end -= 1;
  }
  return line.slice(0, end);
}
const REQUIRED_SKILL_GITIGNORE_ENTRIES = Object.freeze(['*.local.*', 'prep/', 'runtime/']);
const REQUIRED_TRUST_GATES_GITIGNORE_ENTRIES = Object.freeze(['*.local.*', 'runtime/']);
const ALLOWED_TRUST_GATES_CONFIG_KEYS = new Set(['$schema', 'version', 'ref', 'receiptPath', 'rulesFile', 'gates']);
const ALLOWED_TRUST_GATES_GATE_KEYS = new Set(['id', 'command', 'budgetMs', 'allowSkipped']);
const SAFE_GHA_SHELLS = new Set(['bash', 'sh', 'pwsh']);
const TG_SCHEMA_URL_RE = /^[^\s\u0000-\u001f\u007f\u0085\u2028\u2029]+$/;
const TG_RECEIPT_PATH_RE =
  /^[^\s\u0000-\u001f\u007f\u0085\u2028\u2029](?:[^\u0000-\u001f\u007f\u0085\u2028\u2029]*[^\s\u0000-\u001f\u007f\u0085\u2028\u2029])?$/;
const TG_REPO_REL_PATH_RE =
  /^[^/\\\s\u0000-\u001f\u007f\u0085\u2028\u2029](?:[^\\\u0000-\u001f\u007f\u0085\u2028\u2029]*[^/\\\s\u0000-\u001f\u007f\u0085\u2028\u2029])?$/;
const TG_NON_EMPTY_NO_NUL_RE = /^[^\u0000]*[^\s\u0000][^\u0000]*$/;
const TG_RAW_SCHEMA_REF_RE =
  /^https:\/\/raw\.githubusercontent\.com\/[Cc][Nn][Jj]-[Dd][Ee][Vv][Ss]\/[Tt][Rr][Uu][Ss][Tt]-[Gg][Aa][Tt][Ee][Ss]\/(.+?)\/skills\/trust-gates\//;
const TG_ARCHIVE_PKG_REF_RE =
  /https:\/\/github\.com\/[Cc][Nn][Jj]-[Dd][Ee][Vv][Ss]\/[Tt][Rr][Uu][Ss][Tt]-[Gg][Aa][Tt][Ee][Ss]\/archive\/([^\s'"`]*?)(?:\.tar\.gz)?(?=$|[\s'"`])/g;
const TG_LEGACY_GITHUB_PKG_RE =
  /github:[Cc][Nn][Jj]-[Dd][Ee][Vv][Ss]\/[Tt][Rr][Uu][Ss][Tt]-[Gg][Aa][Tt][Ee][Ss](?:#[^\s'"`]*)?(?=$|[\s'"`])/;
function parsePinnedTrustGatesRunnerRef(cmd) {
  if (typeof cmd !== 'string') return null;
  const m = cmd
    .trim()
    .match(
      /^npx[ \t]+--yes[ \t]+--package=https:\/\/github\.com\/([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)\/archive\/([^\s'"`]+)\.tar\.gz[ \t]+--[ \t]+trust-gates-run[ \t]+--repo[ \t]+\.$/
    );
  if (!m || m[1].toLowerCase() !== 'cnj-devs/trust-gates') return null;
  return m[2];
}
function isWeakeningTgGitignoreNegation(line) {
  if (!line.startsWith('!')) return false;
  const rawBody = line.slice(1);
  const body = rawBody.replace(/\\(.)/g, '$1').replace(/^\/+/, '').replace(/\/+$/, '').toLowerCase();
  if (!body) return false;
  if (/[*?[]/.test(rawBody) || /[*?[]/.test(body)) return true;
  if (body === 'runtime' || body.startsWith('runtime/') || /(?:^|\/)runtime(?:\/|$)/.test(body)) return true;
  if (body.includes('.local.')) return true;
  return false;
}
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
    return fs.realpathSync.native(process.argv[1]) === fs.realpathSync.native(fileURLToPath(metaUrl));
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

export function canonicalFileId(absPath) {
  const real = fs.realpathSync.native(absPath);
  const st = fs.statSync(real, { bigint: true });
  return st.ino !== 0n ? `${st.dev}:${st.ino}` : real;
}

function isContainedRegularFile(containerRealDir, absFile) {
  const rel = path.relative(containerRealDir, absFile);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return false;
  const segments = rel.split(path.sep);
  let cur = containerRealDir;
  for (let i = 0; i < segments.length; i += 1) {
    cur = path.join(cur, segments[i]);
    let st;
    try {
      st = fs.lstatSync(cur);
    } catch {
      return false;
    }
    if (st.isSymbolicLink()) return false;
    if (i < segments.length - 1) {
      if (!st.isDirectory()) return false;
    } else if (!st.isFile()) {
      return false;
    }
  }
  const realFile = fs.realpathSync.native(absFile);
  return realFile.startsWith(containerRealDir + path.sep);
}

function walkEstree(rootNode, visitor) {
  const stack = [{ node: rootNode, parent: null, parentKey: null }];
  while (stack.length > 0) {
    const { node, parent, parentKey } = stack.pop();
    if (!node || typeof node !== 'object' || typeof node.type !== 'string') continue;
    visitor(node, parent, parentKey);
    const keys = Object.keys(node);
    for (let i = keys.length - 1; i >= 0; i -= 1) {
      const key = keys[i];
      if (key === 'type' || key === 'start' || key === 'end' || key === 'loc' || key === 'range') continue;
      const child = node[key];
      if (Array.isArray(child)) {
        for (let j = child.length - 1; j >= 0; j -= 1) {
          const el = child[j];
          if (el && typeof el === 'object' && typeof el.type === 'string') {
            stack.push({ node: el, parent: node, parentKey: key });
          }
        }
      } else if (child && typeof child === 'object' && typeof child.type === 'string') {
        stack.push({ node: child, parent: node, parentKey: key });
      }
    }
  }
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
  if (/^assets\/templates\/(?:[^/]+\.md|truth-lines\.gitignore)$/.test(relFromSkill)) return 'templates';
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

function isRequireCallee(callee) {
  if (!callee) return false;
  if (callee.type === 'ChainExpression') return isRequireCallee(callee.expression);
  if (callee.type === 'Identifier' && callee.name === 'require') return true;
  if (callee.type === 'SequenceExpression' && callee.expressions.length > 0) {
    return isRequireCallee(callee.expressions[callee.expressions.length - 1]);
  }
  if (callee.type === 'MemberExpression') {
    const obj = callee.object;
    const isGlobal = obj?.type === 'Identifier' && (obj.name === 'globalThis' || obj.name === 'global');
    if (!isGlobal) return false;
    if (!callee.computed && callee.property?.type === 'Identifier' && callee.property.name === 'require') return true;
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
  walkEstree(ast, node => {
    if (node.type === 'Literal' && typeof node.value === 'string') {
      checkPrivacyLeaks(rel, node.value, errors);
    } else if (node.type === 'TemplateElement' && typeof node.value?.cooked === 'string') {
      checkPrivacyLeaks(rel, node.value.cooked, errors);
    }
  });
}

function isNonReferenceIdentifierPosition(node, parent, parentKey) {
  if (!parent) return false;
  if (parent.type === 'MemberExpression' && !parent.computed && parentKey === 'property') return true;
  if (parent.type === 'Property' && !parent.computed && parentKey === 'key' && !parent.shorthand) return true;
  if (
    (parent.type === 'MethodDefinition' || parent.type === 'PropertyDefinition') &&
    !parent.computed &&
    parentKey === 'key'
  ) {
    return true;
  }
  if (parent.type === 'LabeledStatement' && parentKey === 'label') return true;
  if ((parent.type === 'BreakStatement' || parent.type === 'ContinueStatement') && parentKey === 'label') return true;
  return false;
}

function checkZeroExternalImports(ast, absFile, realSkillRoot, rel, errors) {
  const specs = [];
  walkEstree(ast, (node, parent, parentKey) => {
    if (node.type === 'ImportDeclaration' || node.type === 'ExportNamedDeclaration' || node.type === 'ExportAllDeclaration') {
      if (typeof node.source?.value === 'string') specs.push(node.source.value);
      for (const spec of node.specifiers || []) {
        const keyNode = spec.type === 'ImportSpecifier' ? spec.imported : spec.type === 'ExportSpecifier' ? spec.local : null;
        const name =
          keyNode?.type === 'Identifier'
            ? keyNode.name
            : keyNode?.type === 'Literal' && typeof keyNode.value === 'string'
              ? keyNode.value
              : null;
        if (name && FORBIDDEN_LOADER_IDENTIFIERS.has(name)) {
          errors.push(`${rel}: dynamic module loader API (${name}) forbidden in self-contained skill script`);
        }
      }
    } else if (node.type === 'ImportExpression') {
      const arg = extractStaticStringArg(node.source);
      if (arg.ok) {
        specs.push(arg.value);
      } else {
        errors.push(`${rel}: dynamic or computed import() forbidden in self-contained skill script`);
      }
    } else if (node.type === 'MetaProperty' && node.meta?.name === 'import' && node.property?.name === 'meta') {
      const isAllowedMetaProp =
        parent?.type === 'MemberExpression' &&
        !parent.computed &&
        parentKey === 'object' &&
        parent.property?.type === 'Identifier' &&
        SAFE_IMPORT_META_PROPS.has(parent.property.name);
      if (!isAllowedMetaProp) {
        errors.push(
          `${rel}: indirect, computed, or non-allowlisted access to import.meta forbidden in self-contained skill script`
        );
      }
    } else if (node.type === 'Identifier') {
      if (FORBIDDEN_LOADER_IDENTIFIERS.has(node.name)) {
        errors.push(`${rel}: dynamic module loader API (${node.name}) forbidden in self-contained skill script`);
      }
      if (isNonReferenceIdentifierPosition(node, parent, parentKey)) return;
      if (FORBIDDEN_GLOBAL_CONTAINERS.has(node.name)) {
        errors.push(`${rel}: global object container (${node.name}) forbidden in self-contained skill script`);
      } else if (node.name === 'require' && !(parent?.type === 'CallExpression' && parentKey === 'callee')) {
        errors.push(`${rel}: indirect require reference forbidden in self-contained skill script`);
      } else if (node.name === 'process') {
        const isAllowedDirectProp =
          parent?.type === 'MemberExpression' &&
          !parent.computed &&
          parentKey === 'object' &&
          parent.property?.type === 'Identifier' &&
          SAFE_PROCESS_PROPS.has(parent.property.name);
        if (!isAllowedDirectProp) {
          errors.push(
            `${rel}: indirect, destructured, computed, or non-allowlisted access to process forbidden in self-contained skill script`
          );
        }
      }
    } else if (node.type === 'Literal' && typeof node.value === 'string') {
      if (FORBIDDEN_LOADER_IDENTIFIERS.has(node.value)) {
        const isKeyOrProp =
          (parent?.type === 'MemberExpression' && parentKey === 'property') ||
          (parent?.type === 'Property' && parentKey === 'key') ||
          (parent?.type === 'MethodDefinition' && parentKey === 'key') ||
          (parent?.type === 'PropertyDefinition' && parentKey === 'key');
        if (isKeyOrProp) {
          errors.push(`${rel}: dynamic module loader API (${node.value}) forbidden in self-contained skill script`);
        }
      }
    } else if (node.type === 'ObjectPattern') {
      for (const prop of node.properties) {
        if (prop.type !== 'Property') continue;
        if (prop.computed) {
          errors.push(`${rel}: computed destructuring key forbidden in self-contained skill script`);
        }
      }
    } else if (node.type === 'CallExpression') {
      if (!isRequireCallee(node.callee)) return;
      const arg = node.arguments.length === 1 ? extractStaticStringArg(node.arguments[0]) : { ok: false };
      if (arg.ok) {
        specs.push(arg.value);
      } else {
        errors.push(`${rel}: dynamic or computed require() forbidden in self-contained skill script`);
      }
    }
  });

  for (const spec of specs) {
    if (spec === 'node:module' || spec.startsWith('node:module/')) {
      errors.push(`${rel}: node:module loader import forbidden in self-contained skill script (${JSON.stringify(spec)})`);
      continue;
    }
    if (spec === 'node:process' || spec.startsWith('node:process/')) {
      errors.push(
        `${rel}: node:process import forbidden in self-contained skill script (use direct allowlisted process.<prop>)`
      );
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
      // and require the resolved relative target to exist as a loadable regular non-symlink JS/ESM file inside the skill tree.
      const fsResolvedRaw = path.resolve(path.dirname(absFile), spec);
      const fsResolved = fs.existsSync(fsResolvedRaw) ? fs.realpathSync.native(fsResolvedRaw) : fsResolvedRaw;
      let urlResolvedRaw;
      let urlResolved;
      try {
        urlResolvedRaw = fileURLToPath(new URL(spec, pathToFileURL(absFile)));
        urlResolved = fs.existsSync(urlResolvedRaw) ? fs.realpathSync.native(urlResolvedRaw) : urlResolvedRaw;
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
      if (!LOADABLE_MODULE_EXT_RE.test(urlResolvedRaw)) {
        errors.push(`${rel}: relative import target must be a loadable JS/ESM module (${JSON.stringify(spec)})`);
        continue;
      }
      const targetExists = fs.existsSync(urlResolvedRaw);
      const targetLstat = targetExists ? fs.lstatSync(urlResolvedRaw) : null;
      if (!targetLstat || targetLstat.isSymbolicLink() || !targetLstat.isFile()) {
        errors.push(`${rel}: relative import target does not exist or is not a regular file (${JSON.stringify(spec)})`);
      } else if (fs.realpathSync.native(urlResolvedRaw) !== urlResolvedRaw) {
        errors.push(`${rel}: relative import target casing does not match file on disk (${JSON.stringify(spec)})`);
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
  const cacheKey = `${localPathsOnly ? '1' : '0'}\0${crypto.createHash('sha256').update(raw).digest('hex')}`;
  if (VERIFIED_JSON_CACHE.has(cacheKey)) return;
  const beforeLen = errors.length;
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
  if (errors.length === beforeLen) {
    if (VERIFIED_JSON_CACHE.size >= MAX_JSON_CACHE_ENTRIES) VERIFIED_JSON_CACHE.clear();
    VERIFIED_JSON_CACHE.add(cacheKey);
  }
}

function buildSanitizedGitEnv() {
  const env = { ...process.env };
  for (const key of Object.keys(env)) {
    const upper = key.toUpperCase();
    if (
      (upper.startsWith('GIT_') && upper !== 'GIT_EXEC_PATH') ||
      upper === 'LANGUAGE' ||
      upper === 'LANG' ||
      upper.startsWith('LC_')
    ) {
      delete env[key];
    }
  }
  env.GIT_CONFIG_GLOBAL = '/dev/null';
  env.GIT_CONFIG_SYSTEM = '/dev/null';
  env.GIT_CONFIG_NOSYSTEM = '1';
  env.GIT_ATTR_NOSYSTEM = '1';
  env.GIT_OPTIONAL_LOCKS = '0';
  env.LC_ALL = 'C';
  env.LANG = 'C';
  return env;
}

let sharedBareGitDir = null;
function getSharedBareGitDir() {
  if (sharedBareGitDir && fs.existsSync(sharedBareGitDir)) return sharedBareGitDir;
  sharedBareGitDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tl-gi-'));
  execFileSync('git', ['init', '-q', '--bare', '--template=', sharedBareGitDir], {
    stdio: 'pipe',
    env: buildSanitizedGitEnv(),
  });
  process.once('exit', () => {
    if (sharedBareGitDir) {
      fs.rmSync(sharedBareGitDir, { recursive: true, force: true });
      sharedBareGitDir = null;
    }
  });
  return sharedBareGitDir;
}

let sharedEmptyWorktreeDir = null;
function getSharedEmptyWorktreeDir() {
  if (sharedEmptyWorktreeDir && fs.existsSync(sharedEmptyWorktreeDir)) return sharedEmptyWorktreeDir;
  sharedEmptyWorktreeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tl-wt-'));
  process.once('exit', () => {
    if (sharedEmptyWorktreeDir) {
      fs.rmSync(sharedEmptyWorktreeDir, { recursive: true, force: true });
      sharedEmptyWorktreeDir = null;
    }
  });
  return sharedEmptyWorktreeDir;
}

const verifiedTemplateGitignoreCache = new Map();
const MAX_TPL_GI_CACHE_ENTRIES = 256;

function verifyTemplateGitignoreEffective(tplGiAbs, tplGiRel, giRaw, errors) {
  const key = crypto.createHash('sha256').update(giRaw).digest('hex');
  const cached = verifiedTemplateGitignoreCache.get(key);
  if (cached) {
    for (const msg of cached) errors.push(`${tplGiRel}: ${msg}`);
    return;
  }
  const mustIgnoreProbes = ['./prep/probe.md', './runtime/probe.log', './foo.local.md', './sub/bar.local.json'];
  const mustNotIgnoreProbes = ['./.gitignore', './rules.md', './extra-rules.md'];
  const allProbes = [...mustIgnoreProbes, ...mustNotIgnoreProbes];
  const emptyWt = getSharedEmptyWorktreeDir();
  const run = spawnSync(
    'git',
    [
      '--git-dir',
      getSharedBareGitDir(),
      '--work-tree',
      emptyWt,
      '-c',
      `core.excludesFile=${tplGiAbs}`,
      'check-ignore',
      '--no-index',
      '-z',
      '--stdin',
    ],
    {
      cwd: emptyWt,
      input: `${allProbes.join('\0')}\0`,
      encoding: 'utf8',
      env: buildSanitizedGitEnv(),
    }
  );
  if (run.error || run.signal || (run.status !== 0 && run.status !== 1)) {
    errors.push(
      `${tplGiRel}: failed to evaluate effective Git ignore behavior (${run.stderr?.trim() || run.error?.message || run.signal || run.status})`
    );
    return;
  }
  const ignored = new Set(run.stdout.split('\0').filter(Boolean));
  const localErrors = [];
  for (const p of mustIgnoreProbes) {
    if (!ignored.has(p)) {
      localErrors.push(`must effectively ignore ${p.slice(2)}`);
    }
  }
  for (const p of mustNotIgnoreProbes) {
    if (ignored.has(p)) {
      localErrors.push(`must not ignore persistent file ${p.slice(2)}`);
    }
  }
  if (verifiedTemplateGitignoreCache.size >= MAX_TPL_GI_CACHE_ENTRIES) verifiedTemplateGitignoreCache.clear();
  verifiedTemplateGitignoreCache.set(key, localErrors);
  for (const msg of localErrors) errors.push(`${tplGiRel}: ${msg}`);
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
  const tables = [];
  const htmlLines = [];
  const emptyLinkLines = [];
  const decodedTexts = [];
  const contextTexts = [];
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
      contextTexts.push(mdastToString(node));
    } else if (node.type === 'paragraph' || node.type === 'tableCell') {
      contextTexts.push(mdastToString(node));
    } else if (node.type === 'table' && Array.isArray(node.children) && node.children.length > 0) {
      const headerRow = node.children[0];
      const headerCells = Array.isArray(headerRow.children)
        ? headerRow.children.map(c => mdastToString(c, { includeImageAlt: false }).trim())
        : [];
      const rows = node.children.slice(1).map(row =>
        Array.isArray(row.children)
          ? row.children.map(cell => ({
              text: mdastToString(cell, { includeImageAlt: false }),
              urls: collectUrlsInSubtree(cell),
            }))
          : []
      );
      tables.push({ headerCells, rows });
    } else if (node.type === 'html') {
      htmlLines.push(relLine);
    } else if (node.type === 'link' || node.type === 'definition' || node.type === 'image') {
      if (!node.url) {
        emptyLinkLines.push(relLine);
      } else {
        addLink(relLine, node.url);
        decodedTexts.push(node.url);
        contextTexts.push(node.url);
        const decUrl = safeDecode(node.url);
        if (decUrl.ok && decUrl.value !== node.url) {
          decodedTexts.push(decUrl.value);
          contextTexts.push(decUrl.value);
        }
      }
      if (typeof node.title === 'string') {
        decodedTexts.push(node.title);
        contextTexts.push(node.title);
      }
      if (typeof node.alt === 'string') {
        decodedTexts.push(node.alt);
        contextTexts.push(node.alt);
      }
      if (typeof node.label === 'string') {
        decodedTexts.push(node.label);
        contextTexts.push(node.label);
      }
    } else if (node.type === 'imageReference') {
      if (typeof node.alt === 'string') {
        decodedTexts.push(node.alt);
        contextTexts.push(node.alt);
      }
    } else if (node.type === 'code') {
      if (typeof node.lang === 'string') {
        decodedTexts.push(node.lang);
        contextTexts.push(node.lang);
      }
      if (typeof node.meta === 'string') {
        decodedTexts.push(node.meta);
        contextTexts.push(node.meta);
      }
      if (typeof node.value === 'string') {
        decodedTexts.push(node.value);
        contextTexts.push(node.value);
      }
    } else if (
      (node.type === 'text' || node.type === 'inlineCode') &&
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

  const parsed = { anchors, links, tables, htmlLines, emptyLinkLines, decodedTexts, contextTexts };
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
  const trustGatesIgnoreProbes = ['.trust-gates/config.local.json', '.trust-gates/runtime/receipt.json'];
  const governanceProbes = [
    '.ofidd/.gitignore',
    '.ofidd/config.json',
    '.ofidd/scripts/rollback-check.mjs',
    '.trust-gates/.gitignore',
    '.trust-gates/config.json',
  ].filter(p => fs.existsSync(path.join(root, p)));
  const skillProbes = skillFiles.map(abs => path.relative(root, abs).replace(/\\/g, '/'));
  const allProbes = [...mustIgnoreProbes, ...trustGatesIgnoreProbes, ...governanceProbes, ...skillProbes];

  const run = spawnSync('git', gitArgs, {
    cwd: root,
    input: `${allProbes.join('\0')}\0`,
    encoding: 'utf8',
    env: buildSanitizedGitEnv(),
  });
  if (run.error || run.signal || (run.status !== 0 && run.status !== 1)) {
    errors.push(`Failed to evaluate .gitignore with git check-ignore: ${run.stderr?.trim() || run.error?.message || run.signal}`);
    return;
  }
  const ignored = new Set(run.stdout.split('\0').filter(Boolean));
  for (const p of mustIgnoreProbes) {
    if (!ignored.has(p)) {
      errors.push(`.gitignore must effectively ignore ${p}`);
      break;
    }
  }
  for (const p of trustGatesIgnoreProbes) {
    if (!ignored.has(p)) {
      errors.push(`.trust-gates/.gitignore must effectively ignore ${p}`);
    }
  }
  for (const p of governanceProbes) {
    if (ignored.has(p)) {
      const dirLabel = p.startsWith('.trust-gates/') ? '.trust-gates/' : '.ofidd/';
      errors.push(`.gitignore must not ignore tracked ${dirLabel} governance file (${p})`);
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
  const root = fs.existsSync(resolvedRoot) ? fs.realpathSync.native(resolvedRoot) : resolvedRoot;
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
    realSkillRoot = fs.realpathSync.native(skillRoot);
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
  const skillScriptSet = new Set(skillScripts.map(f => fs.realpathSync.native(f)));
  for (const f of jsFiles) {
    const rel = path.relative(root, f).replace(/\\/g, '/');
    const raw = fs.readFileSync(f, 'utf8');
    const isSkillScript = skillRootValid && skillScriptSet.has(fs.realpathSync.native(f));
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
    if (!isContainedRegularFile(root, abs)) {
      errors.push(`Required JSON file must be a contained non-symlink regular file: ${rel}`);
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
      const seenSkillIds = new Set();
      for (const entry of plugin.skills) {
        if (!isSafeRelativeManifestPath(entry)) {
          errors.push(
            `.claude-plugin/plugin.json skills entries must be relative "./" paths without parent traversal (got ${JSON.stringify(entry)})`
          );
          continue;
        }
        const entryAbs = path.resolve(root, entry);
        if (!fs.existsSync(entryAbs)) {
          errors.push(`.claude-plugin/plugin.json skill path does not exist: ${entry}`);
          continue;
        }
        const realEntry = fs.realpathSync.native(entryAbs);
        const entryId = canonicalFileId(realEntry);
        if (seenSkillIds.has(entryId)) {
          errors.push(`.claude-plugin/plugin.json contains duplicate skill target: ${entry}`);
          continue;
        }
        seenSkillIds.add(entryId);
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
        const realEntrySkillMd = fs.realpathSync.native(entrySkillMd);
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
      const rootCanonicalId = canonicalFileId(root);
      const seenPluginNames = new Set();
      const seenPluginSourceIds = new Set();
      let truthLinesEntry = null;
      let truthLinesSourceId = null;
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
            const realSource = fs.realpathSync.native(resolvedSource);
            const sourceId = canonicalFileId(realSource);
            if (seenPluginSourceIds.has(sourceId)) {
              errors.push(`.claude-plugin/marketplace.json contains duplicate plugin source target: ${p.source}`);
            }
            seenPluginSourceIds.add(sourceId);
            if (p.name === 'truth-lines') truthLinesSourceId = sourceId;
            const sourcePluginJson = path.join(realSource, '.claude-plugin/plugin.json');
            if (
              (realSource !== root && !realSource.startsWith(root + path.sep)) ||
              !isContainedRegularFile(realSource, sourcePluginJson)
            ) {
              errors.push(
                `.claude-plugin/marketplace.json plugin "${p.name}" source does not resolve to a contained plugin.json: ${p.source}`
              );
            } else {
              try {
                const rawTargetManifest = fs.readFileSync(sourcePluginJson, 'utf8');
                const targetRel = path.relative(root, sourcePluginJson).replace(/\\/g, '/');
                if (sourceId !== rootCanonicalId) {
                  checkPrivacyLeaks(targetRel, rawTargetManifest, errors);
                  checkJsonDuplicateKeysAndPrivacy(targetRel, rawTargetManifest, errors);
                }
                const targetManifest = JSON.parse(rawTargetManifest);
                if (!isPlainObject(targetManifest)) {
                  errors.push(`.claude-plugin/marketplace.json plugin "${p.name}" target plugin.json must be a JSON object`);
                } else {
                  if (targetManifest.name !== p.name) {
                    errors.push(
                      `Plugin name mismatch for source "${p.source}": plugin.json (${JSON.stringify(targetManifest.name)}) != marketplace.json (${JSON.stringify(p.name)})`
                    );
                  }
                  if (typeof p.version === 'string' && SEMVER_RE.test(p.version) && targetManifest.version !== p.version) {
                    errors.push(
                      `Plugin version mismatch: plugin.json (${targetManifest.version}) != marketplace.json (${p.version})`
                    );
                  }
                }
              } catch (err) {
                errors.push(`.claude-plugin/marketplace.json plugin "${p.name}" target plugin.json invalid: ${err.message}`);
              }
            }
          }
        }
        if (p.name === 'truth-lines') truthLinesEntry = p;
      }
      if (!truthLinesEntry) {
        errors.push(`.claude-plugin/marketplace.json must list a "truth-lines" plugin entry`);
      } else {
        if (truthLinesSourceId !== null && truthLinesSourceId !== rootCanonicalId) {
          errors.push(`.claude-plugin/marketplace.json "truth-lines" entry must target the repository root plugin`);
        }
        if (plugin && typeof truthLinesEntry.version === 'string' && SEMVER_RE.test(truthLinesEntry.version) && truthLinesEntry.version !== plugin.version) {
          errors.push(`Plugin version mismatch: root plugin.json (${plugin.version}) != marketplace.json (${truthLinesEntry.version})`);
        }
      }
    }
  }

  const tg = parsedJson.get('.trust-gates/config.json');
  if (tg) {
    for (const key of Object.keys(tg)) {
      if (!ALLOWED_TRUST_GATES_CONFIG_KEYS.has(key)) {
        errors.push(`.trust-gates/config.json contains unknown key ${JSON.stringify(key)}`);
      }
    }
    const validTgSchema =
      tg.$schema === undefined || (typeof tg.$schema === 'string' && TG_SCHEMA_URL_RE.test(tg.$schema));
    const validTgRef =
      typeof tg.ref === 'string' &&
      (/^[0-9a-f]{40}(?:[0-9a-f]{24})?$/.test(tg.ref) ||
        (!tg.ref.endsWith('.lock') && SEMVER_RE.test(tg.ref.replace(/^(?:refs\/tags\/)?v?/, ''))));
    const validReceiptPath =
      tg.receiptPath === undefined ||
      tg.receiptPath === null ||
      (typeof tg.receiptPath === 'string' &&
        TG_RECEIPT_PATH_RE.test(tg.receiptPath) &&
        !/^~(?:[\\/]+)?$/.test(tg.receiptPath) &&
        !/[\\/]$/.test(tg.receiptPath) &&
        !/(?:^|[\\/])\.{1,2}$/.test(tg.receiptPath));
    const validRulesFile =
      tg.rulesFile === undefined ||
      (typeof tg.rulesFile === 'string' &&
        TG_REPO_REL_PATH_RE.test(tg.rulesFile) &&
        !/(?:^|\/)\.\.?(?:\/|$)/.test(tg.rulesFile) &&
        !/(?:^|\/)\.[Gg][Ii][Tt]\.*(?:\/|$)/.test(tg.rulesFile) &&
        !/^[A-Za-z]:/.test(tg.rulesFile) &&
        !/\/\//.test(tg.rulesFile) &&
        /[^/]\.(?:[Mm][Dd]|[Mm][Aa][Rr][Kk][Dd][Oo][Ww][Nn])$/.test(tg.rulesFile));
    if (tg.version !== 2 || !validTgSchema || !validTgRef || !validReceiptPath || !validRulesFile) {
      errors.push(`.trust-gates/config.json must conform to Trust Gates v2 config schema`);
    }
    if (!Array.isArray(tg.gates) || tg.gates.length === 0) {
      errors.push(`.trust-gates/config.json must declare at least one gate`);
    } else {
      const seenGateIds = new Set();
      for (const g of tg.gates) {
        if (!isPlainObject(g)) {
          errors.push(`.trust-gates/config.json contains malformed gate entry`);
          continue;
        }
        const hasUnknownGateKey = Object.keys(g).some(k => !ALLOWED_TRUST_GATES_GATE_KEYS.has(k));
        const validId = typeof g.id === 'string' && TG_NON_EMPTY_NO_NUL_RE.test(g.id);
        const validCmd = typeof g.command === 'string' && TG_NON_EMPTY_NO_NUL_RE.test(g.command);
        const validBudget = g.budgetMs === undefined || (Number.isInteger(g.budgetMs) && g.budgetMs >= 1);
        const validAllowSkipped = g.allowSkipped === undefined || typeof g.allowSkipped === 'boolean';
        if (hasUnknownGateKey || !validId || !validCmd || !validBudget || !validAllowSkipped) {
          errors.push(`.trust-gates/config.json contains malformed gate entry`);
          continue;
        }
        if (seenGateIds.has(g.id)) {
          errors.push(`.trust-gates/config.json contains duplicate gate id ${JSON.stringify(g.id)}`);
        }
        seenGateIds.add(g.id);
      }
    }
    if (validTgRef) {
      if (typeof tg.$schema === 'string') {
        const schemaRefMatch = tg.$schema.match(TG_RAW_SCHEMA_REF_RE);
        if (schemaRefMatch && schemaRefMatch[1] !== tg.ref) {
          errors.push(`.trust-gates/config.json $schema ref (${schemaRefMatch[1]}) != ref (${tg.ref})`);
        }
      }
      if (pkg) {
        const verifyScript = isPlainObject(pkg.scripts) && typeof pkg.scripts.verify === 'string' ? pkg.scripts.verify : '';
        const pkgRunnerRef = parsePinnedTrustGatesRunnerRef(verifyScript);
        if (pkgRunnerRef === null) {
          errors.push(`package.json scripts.verify must invoke pinned trust-gates-run (--repo .)`);
        } else if (pkgRunnerRef !== tg.ref) {
          errors.push(`package.json scripts.verify trust-gates ref (${pkgRunnerRef}) != .trust-gates/config.json ref (${tg.ref})`);
        }
      }
      const verifyWorkflowAbs = path.join(root, '.github/workflows/verify.yml');
      if (!isContainedRegularFile(root, verifyWorkflowAbs)) {
        errors.push(`Missing or unsafe required workflow: .github/workflows/verify.yml`);
      } else {
        const wfRaw = fs.readFileSync(verifyWorkflowAbs, 'utf8');
        const wfDoc = YAML.parseDocument(wfRaw, { strict: true, uniqueKeys: true });
        let wfObj = null;
        if (wfDoc.errors.length === 0) {
          try {
            wfObj = wfDoc.toJS();
          } catch {
            wfObj = null;
          }
        }
        if (wfDoc.errors.length > 0 || !isPlainObject(wfObj) || !isPlainObject(wfObj.jobs)) {
          errors.push(`.github/workflows/verify.yml must be a valid YAML workflow`);
        } else {
          const verifyJob = isPlainObject(wfObj.jobs.verify) ? wfObj.jobs.verify : null;
          const verifyJobBlocking =
            verifyJob !== null &&
            verifyJob.if === undefined &&
            (verifyJob['continue-on-error'] === undefined || verifyJob['continue-on-error'] === false);
          const wfRunDefaults = isPlainObject(wfObj.defaults?.run) ? wfObj.defaults.run : null;
          const jobRunDefaults = verifyJob && isPlainObject(verifyJob.defaults?.run) ? verifyJob.defaults.run : null;
          const verifySteps = verifyJobBlocking && Array.isArray(verifyJob.steps) ? verifyJob.steps : [];
          let foundPinnedRunnerStep = false;
          for (const step of verifySteps) {
            if (!isPlainObject(step) || typeof step.run !== 'string') continue;
            if (step.if !== undefined || (step['continue-on-error'] !== undefined && step['continue-on-error'] !== false)) {
              continue;
            }
            const effectiveShell =
              step.shell !== undefined
                ? step.shell
                : jobRunDefaults && jobRunDefaults.shell !== undefined
                  ? jobRunDefaults.shell
                  : wfRunDefaults?.shell;
            if (effectiveShell !== undefined && (typeof effectiveShell !== 'string' || !SAFE_GHA_SHELLS.has(effectiveShell))) {
              continue;
            }
            if (parsePinnedTrustGatesRunnerRef(step.run) === tg.ref) {
              foundPinnedRunnerStep = true;
            }
          }
          let reportedWfDrift = false;
          for (const job of Object.values(wfObj.jobs)) {
            if (!isPlainObject(job) || !Array.isArray(job.steps)) continue;
            for (const step of job.steps) {
              if (!isPlainObject(step) || typeof step.run !== 'string') continue;
              for (const m of step.run.matchAll(TG_ARCHIVE_PKG_REF_RE)) {
                if (m[1] !== tg.ref) {
                  reportedWfDrift = true;
                  errors.push(
                    `.github/workflows/verify.yml trust-gates ref (${m[1] || '<unpinned>'}) != .trust-gates/config.json ref (${tg.ref})`
                  );
                }
              }
              if (TG_LEGACY_GITHUB_PKG_RE.test(step.run)) {
                reportedWfDrift = true;
                errors.push(
                  `.github/workflows/verify.yml must use immutable GitHub archive tarball URL instead of github: specifier for trust-gates`
                );
              }
            }
          }
          if (!foundPinnedRunnerStep && !reportedWfDrift) {
            errors.push(`.github/workflows/verify.yml jobs.verify must include an unconditional pinned trust-gates-run (--repo .) step`);
          }
        }
      }
    }
  }
  const tgGiAbs = path.join(root, '.trust-gates/.gitignore');
  if (!isContainedRegularFile(root, tgGiAbs)) {
    errors.push(`Missing or unsafe required file: .trust-gates/.gitignore`);
  } else {
    const tgGiRaw = fs.readFileSync(tgGiAbs, 'utf8');
    if (tgGiRaw.startsWith('\uFEFF')) {
      errors.push(`.trust-gates/.gitignore:1: UTF-8 BOM (\\uFEFF) is not allowed`);
    }
    checkPrivacyLeaks('.trust-gates/.gitignore', tgGiRaw, errors);
    const tgGiLines = tgGiRaw
      .replace(/^\uFEFF/, '')
      .split(/\r?\n/)
      .map(l => l.replace(/\r$/, ''));
    const nonCommentTgGi = tgGiLines.filter(l => l.trim() && !l.trimStart().startsWith('#'));
    const missingTgGi = REQUIRED_TRUST_GATES_GITIGNORE_ENTRIES.filter(req => !nonCommentTgGi.includes(req));
    const negatedTgGi = nonCommentTgGi.map(l => l.trim()).filter(isWeakeningTgGitignoreNegation);
    if (missingTgGi.length > 0 || negatedTgGi.length > 0) {
      errors.push(
        `.trust-gates/.gitignore: missing or weakening negated entries (${[...missingTgGi, ...negatedTgGi].join(', ')})`
      );
    }
  }
  let legacyTgExists = false;
  try {
    fs.lstatSync(path.join(root, 'trust-gates.json'));
    legacyTgExists = true;
  } catch (err) {
    if (err && err.code !== 'ENOENT' && err.code !== 'ENOTDIR') {
      legacyTgExists = true;
    }
  }
  if (legacyTgExists) {
    errors.push(`Legacy root trust-gates.json must not coexist with .trust-gates/config.json`);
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
    // Validate required truth-lines.gitignore template
    const tplGiAbs = path.join(skillRoot, 'assets/templates/truth-lines.gitignore');
    const tplGiRel = `${SKILL_REL}/assets/templates/truth-lines.gitignore`;
    if (!fs.existsSync(tplGiAbs) || !isContainedRegularFile(realSkillRoot, tplGiAbs)) {
      errors.push(`Missing or unsafe required template: ${tplGiRel}`);
    } else {
      const giRaw = fs.readFileSync(tplGiAbs, 'utf8');
      if (giRaw.startsWith('\uFEFF')) {
        errors.push(`${tplGiRel}:1: UTF-8 BOM (\\uFEFF) is not allowed`);
      }
      checkPrivacyLeaks(tplGiRel, giRaw, errors);
      const giNeutralMatch = giRaw.match(TEMPLATE_GITIGNORE_FORBIDDEN_RE) || findVcsHeadMatch(giRaw);
      if (giNeutralMatch) {
        errors.push(`${tplGiRel}: violates tool/host neutrality in templates/ (found ${JSON.stringify(giNeutralMatch[0])})`);
      }
      const giLines = giRaw
        .replace(/^\uFEFF/, '')
        .split('\n')
        .map(stripTrailingUnescapedSpaces)
        .filter(l => l.length > 0 && !l.startsWith('#'));
      const missingEntries = REQUIRED_SKILL_GITIGNORE_ENTRIES.filter(req => !giLines.includes(req));
      const negatedEntries = giLines.filter(l => l.startsWith('!'));
      if (missingEntries.length > 0 || negatedEntries.length > 0) {
        errors.push(
          `${tplGiRel}: missing or negated required entries (${[...missingEntries, ...negatedEntries].join(', ')})`
        );
      }
      verifyTemplateGitignoreEffective(tplGiAbs, tplGiRel, giRaw, errors);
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

  const realSkillMd = fs.existsSync(skillMd) ? fs.realpathSync.native(skillMd) : null;
  const scanCache = new Map();

  function scanMd(abs) {
    const realAbs = fs.realpathSync.native(abs);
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
    const info = {
      raw,
      lines,
      anchors: parsed.anchors,
      links,
      tables: parsed.tables,
      decodedTexts: parsed.decodedTexts,
      contextTexts: parsed.contextTexts,
    };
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
    const realAbs = fs.realpathSync.native(abs);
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

    // Strict neutrality checks: references/ & templates/ are fully tool/host/VCS-neutral;
    // harness/ is strictly vendor/host/framework-neutral (allowing Git worktree/.gitignore contracts).
    if (srcLayer === 'references' || srcLayer === 'harness' || srcLayer === 'templates') {
      const forbiddenRe = srcLayer === 'harness' ? HARNESS_FORBIDDEN_RE : NEUTRAL_LAYER_FORBIDDEN_RE;
      let neutralMatch = info.raw.match(forbiddenRe);
      if (!neutralMatch) {
        for (const text of info.decodedTexts) {
          neutralMatch = text.match(forbiddenRe);
          if (neutralMatch) break;
        }
      }
      if (!neutralMatch) {
        for (const ctxText of info.contextTexts) {
          neutralMatch = findVcsHeadMatch(ctxText);
          if (neutralMatch) break;
        }
      }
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
      const realTarget = fs.realpathSync.native(target);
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

  // Validate required SKILL.md mode routing from the parsed AST link graph and single designated Playbook table column
  if (realSkillMd && scanCache.has(realSkillMd)) {
    const skillEdges = skillGraph.get('SKILL.md') || new Set();
    const skillInfo = scanCache.get(realSkillMd);
    const routeTables = skillInfo.tables.filter(
      t =>
        t.headerCells.some(h => /^mode$/i.test(h)) &&
        t.headerCells.some(h => /^playbook$/i.test(h))
    );
    if (routeTables.length === 0) {
      errors.push(`${SKILL_REL}/SKILL.md missing Mode/Playbook routing table`);
    } else if (routeTables.length > 1) {
      errors.push(`${SKILL_REL}/SKILL.md must not declare multiple Mode/Playbook routing tables`);
    }
    const routeTable = routeTables.length === 1 ? routeTables[0] : null;
    const modeColIndices = routeTable
      ? routeTable.headerCells.map((h, i) => (/^mode$/i.test(h) ? i : -1)).filter(i => i !== -1)
      : [];
    const playbookColIndices = routeTable
      ? routeTable.headerCells.map((h, i) => (/^playbook$/i.test(h) ? i : -1)).filter(i => i !== -1)
      : [];
    if (routeTable && (modeColIndices.length !== 1 || playbookColIndices.length !== 1)) {
      errors.push(`${SKILL_REL}/SKILL.md routing table must have exactly one Mode column and one Playbook column`);
    }
    const validRouteCols = routeTable && modeColIndices.length === 1 && playbookColIndices.length === 1;
    const modeColIdx = validRouteCols ? modeColIndices[0] : -1;
    const playbookColIdx = validRouteCols ? playbookColIndices[0] : -1;
    for (const [mode, expectedTarget] of REQUIRED_SKILL_ROUTES.entries()) {
      if (!skillEdges.has(expectedTarget)) {
        errors.push(`${SKILL_REL}/SKILL.md must link to ${expectedTarget}`);
      }
      if (!validRouteCols) continue;
      const modeRe = new RegExp(`\\b${mode}\\b`, 'i');
      const matchingRows = routeTable.rows.filter(
        cells => cells[modeColIdx] && modeRe.test(cells[modeColIdx].text)
      );
      if (matchingRows.length === 0) {
        errors.push(`${SKILL_REL}/SKILL.md mode table missing route row for "${mode}"`);
      } else {
        for (const cells of matchingRows) {
          const playbookCell = cells[playbookColIdx];
          const cellUrls = playbookCell ? playbookCell.urls : [];
          const resolvedTargets = cellUrls.map(u => {
            if (EXTERNAL_URL_RE.test(u)) return null;
            const fp = u.split('#')[0].split('?')[0];
            if (!fp) return null;
            const dec = safeDecode(fp);
            if (!dec.ok) return null;
            const resolved = path.resolve(realSkillRoot, dec.value);
            return path.relative(realSkillRoot, resolved).replace(/\\/g, '/');
          });
          if (
            resolvedTargets.length === 0 ||
            !resolvedTargets.includes(expectedTarget) ||
            resolvedTargets.some(t => t !== expectedTarget)
          ) {
            errors.push(`${SKILL_REL}/SKILL.md mode "${mode}" Playbook cell must link exclusively to ${expectedTarget}`);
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
