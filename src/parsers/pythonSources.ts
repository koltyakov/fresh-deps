import type { DependencyRef } from '../types';
import { scanToml, type TomlEntry, type TomlValue } from './toml';

export function tomlField(value: TomlValue, name: string): TomlValue | undefined {
  return value.kind === 'table'
    ? value.entries.find((entry) => entry.path.join('.') === name)?.value
    : undefined;
}

export function tomlString(value: TomlValue | undefined): string | undefined {
  return value?.kind === 'string' ? value.text : undefined;
}

function indexUrl(value: string | undefined): string | undefined {
  if (!value || /\$|\s/.test(value)) return undefined;
  try {
    const url = new URL(value);
    return url.protocol === 'https:' || url.protocol === 'http:'
      ? url.href.replace(/\/$/, '')
      : undefined;
  } catch {
    return undefined;
  }
}

/** Read array-table instances separately so names and URLs cannot bleed between indexes. */
function indexes(text: string, table: string): Map<string, string | undefined> {
  const result = new Map<string, string | undefined>();
  const escaped = table.replace(/\./g, '\\.');
  const pattern = new RegExp(`^\\s*\\[\\[${escaped}\\]\\]([^]*?)(?=^\\s*\\[|$(?![^]))`, 'gm');
  for (const match of text.matchAll(pattern)) {
    const fields = new Map(scanToml(match[1]).map((entry) => [entry.path.join('.'), entry.value]));
    const name = tomlString(fields.get('name'));
    if (!name) continue;
    const key = table === 'tool.poetry.source' ? name.toLowerCase() : name;
    result.set(key, result.has(key) ? undefined : indexUrl(tomlString(fields.get('url'))));
  }
  return result;
}

const normalize = (name: string) => name.toLowerCase().replace(/[-_.]+/g, '-');
const directSources = ['git', 'path', 'url', 'file'];

/** Poetry 2 can put the version in [project] and only the source in [tool.poetry.dependencies]. */
function poetryDependencies(entries: TomlEntry[]): Map<string, TomlValue[]> {
  const result = new Map<string, TomlValue[]>();
  const expanded = new Map<string, TomlEntry[]>();
  const add = (key: string, value: TomlValue) => {
    const name = normalize(key);
    const values = result.get(name) ?? [];
    values.push(value);
    result.set(name, values);
  };
  const collect = ({ path: [key, ...path], value, line }: TomlEntry) => {
    if (!key) return;
    if (!path.length) return add(key, value);
    // Collect dotted keys and expanded tables just like inline tables.
    const fields = expanded.get(key) ?? [];
    fields.push({ path, value, line });
    expanded.set(key, fields);
  };
  for (const { path, value, line } of entries) {
    if (path[0] !== 'tool' || path[1] !== 'poetry' || path[2] !== 'dependencies') continue;
    if (path.length > 3) collect({ path: path.slice(3), value, line });
    else if (value.kind === 'table') {
      for (const entry of value.entries) collect(entry);
    }
  }
  for (const [key, fields] of expanded)
    add(key, { kind: 'table', entries: fields, line: fields[0].line });
  return result;
}

function ambiguousPoetrySource(value: TomlValue): boolean {
  if (value.kind === 'array')
    return value.items.some((item) =>
      ['source', ...directSources].some((key) => tomlField(item, key))
    );
  if (value.kind !== 'table') return false;
  const sources = value.entries.filter((entry) => entry.path[0] === 'source');
  if (!sources.length) return false;
  return (
    sources.length !== 1 ||
    !tomlString(tomlField(value, 'source')) ||
    ['markers', 'python', 'platform'].some((key) => tomlField(value, key))
  );
}

/** Keep source identity even when the source is unsupported, for the check summary. */
export function pythonSources(
  text: string,
  deps: DependencyRef[],
  kind: 'pyproject' | 'pipfile'
): DependencyRef[] {
  const entries = scanToml(text);
  const uv = indexes(text, 'tool.uv.index');
  const poetry = indexes(text, 'tool.poetry.source');
  const pip = indexes(text, 'source');
  const poetryDeps = poetryDependencies(entries);
  return deps.map((dep) => {
    const name = normalize(dep.name);
    const sourceEntry = entries.find(
      (entry) =>
        entry.path.slice(0, 3).join('.') === 'tool.uv.sources' &&
        normalize(entry.path[3] ?? '') === name
    );
    const metadata =
      dep.section === 'project.dependencies' ||
      dep.section.startsWith('project.optional-dependencies.') ||
      dep.section === 'tool.poetry.dependencies'
        ? poetryDeps.get(name)
        : undefined;
    const inline =
      metadata?.[0] ??
      entries.find(
        (entry) =>
          normalize(entry.path.at(-1) ?? '') === name &&
          entry.path.slice(0, -1).join('.') === dep.section
      )?.value;
    const isPoetry = !!metadata || dep.section.startsWith('tool.poetry.');
    const selector = inline && tomlField(inline, kind === 'pipfile' ? 'index' : 'source');
    const selected = tomlString(selector);
    let source: string | undefined;
    let reason: string | undefined;
    if (
      isPoetry &&
      ((metadata && metadata.length > 1) || (inline && ambiguousPoetrySource(inline)))
    ) {
      reason = 'Ambiguous or conditional Poetry source';
    } else if (inline && directSources.some((key) => tomlField(inline, key))) {
      reason = 'Dependency uses a path, Git, or URL source';
    } else if (kind === 'pyproject' && sourceEntry) {
      const value = sourceEntry.value;
      const index = tomlString(tomlField(value, 'index'));
      if (
        value.kind !== 'table' ||
        tomlField(value, 'marker') ||
        tomlField(value, 'extra') ||
        sourceEntry.path.length !== 4
      ) {
        reason = 'Conditional or computed uv source';
      } else if (index) {
        source = uv.get(index);
        if (!source) reason = `Unresolved uv index: ${index}`;
        else if (isPoetry && selected && poetry.get(selected.toLowerCase()) !== source)
          reason = 'Conflicting uv and Poetry sources';
      } else reason = 'uv dependency uses a workspace, path, Git, or URL source';
    } else {
      const configured = kind === 'pipfile' ? pip : isPoetry ? poetry : uv;
      if (selected) {
        source = configured.get(isPoetry ? selected.toLowerCase() : selected);
        if (!source) reason = `Unresolved package index: ${selected}`;
      } else if (configured.size === 1) {
        // Explicit-only uv/Poetry repositories must not change the default source.
        const explicit =
          kind === 'pyproject' &&
          (isPoetry
            ? /priority\s*=\s*["']explicit["']/.test(text)
            : /explicit\s*=\s*true/.test(text));
        const supplemental =
          kind === 'pyproject' && isPoetry && /priority\s*=\s*["']supplemental["']/.test(text);
        if (supplemental) reason = 'Poetry supplemental index requires package source resolution';
        else if (!explicit) {
          source = [...configured.values()][0];
          if (!source) reason = 'Unsupported package index URL';
        }
      } else if (configured.size > 1)
        reason = 'Multiple package indexes require an explicit source';
    }
    return {
      ...dep,
      ...(source ? { source } : {}),
      ...(isPoetry && selected && source ? { sourcePinned: true } : {}),
      ...(reason ? { skipReason: reason } : {}),
    };
  });
}

export function requirementsSource(text: string, deps: DependencyRef[]): DependencyRef[] {
  const matches = [...text.matchAll(/^\s*(?:--index-url|-i)(?:\s+|=)(\S+)/gm)];
  const unsupported = /^\s*(?:--extra-index-url|--find-links|-f|--no-index)\b/m.test(text);
  const source = indexUrl(matches.at(-1)?.[1]);
  const reason = unsupported
    ? 'Requirements use additional indexes or local package links'
    : matches.length && !source
      ? 'Unsupported requirements index URL'
      : undefined;
  return deps.map((dep) => ({
    ...dep,
    ...(source ? { source } : {}),
    ...(reason ? { skipReason: reason } : {}),
  }));
}
