import { fetchJson } from '../http';
import type { AuditResponse, Ecosystem, SecurityAdvisory } from '../types';

const ecosystems: Partial<Record<Ecosystem, string>> = {
  npm: 'npm',
  python: 'PyPI',
  go: 'Go',
  rust: 'crates.io',
  java: 'Maven',
  gradle: 'Maven',
  scala: 'Maven',
  clojure: 'Maven',
  dotnet: 'NuGet',
  php: 'Packagist',
  ruby: 'RubyGems',
  dart: 'Pub',
  elixir: 'Hex',
};

const MAX_PAGES = 10;

interface OsvPage {
  vulns?: OsvVulnerability[];
  next_page_token?: string;
}

export async function osvAudit(
  ecosystem: Ecosystem,
  name: string,
  version: string,
  timeoutMs: number
): Promise<AuditResponse> {
  if (ecosystem === 'deno' && name.startsWith('npm:')) {
    ecosystem = 'npm';
    name = name.slice(4);
  }
  const mapped = ecosystems[ecosystem];
  if (!mapped) return { status: 'unsupported' };
  const advisories = new Map<string, SecurityAdvisory>();
  const tokens = new Set<string>();
  let pageToken: string | undefined;
  for (let page = 0; page < MAX_PAGES; page++) {
    const doc = await fetchJson<OsvPage>('https://api.osv.dev/v1/query', {
      timeoutMs,
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        package: { ecosystem: mapped, name },
        version,
        page_token: pageToken,
      }),
    });
    if (
      !doc ||
      typeof doc !== 'object' ||
      Array.isArray(doc) ||
      (doc.vulns !== undefined && !Array.isArray(doc.vulns))
    )
      throw new Error('Invalid OSV response');
    for (const vuln of doc.vulns ?? []) {
      const advisory = parseAdvisory(vuln, mapped, name);
      if (advisory) advisories.set(advisory.id, advisory);
    }
    // OSV may return only a continuation token when its query time budget runs out.
    pageToken = doc.next_page_token;
    if (pageToken === undefined) return { status: 'checked', advisories: [...advisories.values()] };
    if (typeof pageToken !== 'string' || !pageToken.trim() || tokens.has(pageToken))
      throw new Error('Invalid OSV pagination token');
    tokens.add(pageToken);
  }
  throw new Error('OSV pagination limit reached');
}

interface OsvVulnerability {
  id: string;
  summary?: string;
  details?: string;
  withdrawn?: string;
  database_specific?: { severity?: string };
  severity?: { type: string; score: string }[];
  affected?: {
    package?: { ecosystem?: string; name?: string };
    database_specific?: { severity?: string };
    severity?: { type: string; score: string }[];
    ranges?: { type: string; repo?: string; events: Record<string, string>[] }[];
  }[];
}

function canonicalName(ecosystem: string, name: string): string {
  if (ecosystem === 'PyPI') return name.toLowerCase().replace(/[-_.]+/g, '-');
  if (ecosystem === 'crates.io') return name.toLowerCase().replace(/_/g, '-');
  if (ecosystem === 'NuGet') return name.toLowerCase();
  return name;
}

function parseAdvisory(
  vuln: OsvVulnerability,
  ecosystem: string,
  name: string
): SecurityAdvisory | undefined {
  if (
    !vuln ||
    typeof vuln.id !== 'string' ||
    !vuln.id.trim() ||
    (vuln.summary != null && typeof vuln.summary !== 'string') ||
    (vuln.details != null && typeof vuln.details !== 'string') ||
    (vuln.withdrawn != null && typeof vuln.withdrawn !== 'string')
  )
    throw new Error('Invalid OSV advisory');
  if (vuln.withdrawn) return undefined;
  if (vuln.affected !== undefined && !Array.isArray(vuln.affected))
    throw new Error('Invalid OSV affected packages');
  const expected = canonicalName(ecosystem, name);
  const matching = (vuln.affected ?? []).filter((entry) => {
    if (
      !entry ||
      typeof entry !== 'object' ||
      typeof entry.package?.ecosystem !== 'string' ||
      typeof entry.package.name !== 'string'
    )
      throw new Error('Invalid OSV affected package');
    return (
      entry.package.ecosystem === ecosystem &&
      canonicalName(ecosystem, entry.package.name) === expected
    );
  });
  if (vuln.affected?.length && !matching.length) return undefined;
  const scores = [...(vuln.severity ?? []), ...matching.flatMap((entry) => entry.severity ?? [])];
  if (
    scores.some(
      (score) => !score || typeof score.type !== 'string' || typeof score.score !== 'string'
    )
  )
    throw new Error('Invalid OSV severity');
  const affected: NonNullable<SecurityAdvisory['affected']> = [];
  for (const entry of matching) {
    if (entry.ranges !== undefined && !Array.isArray(entry.ranges))
      throw new Error('Invalid OSV ranges');
    for (const range of entry.ranges ?? []) {
      if (
        !range ||
        typeof range.type !== 'string' ||
        !Array.isArray(range.events) ||
        (range.repo !== undefined && typeof range.repo !== 'string') ||
        range.events.some(
          (event) =>
            !event ||
            typeof event !== 'object' ||
            Array.isArray(event) ||
            Object.keys(event).length !== 1 ||
            Object.entries(event).some(
              ([key, value]) =>
                !['introduced', 'fixed', 'last_affected', 'limit'].includes(key) ||
                typeof value !== 'string'
            )
        )
      )
        throw new Error('Invalid OSV range');
      affected.push({
        type: range.type,
        ...(range.repo ? { repo: range.repo } : {}),
        events: range.events,
      });
    }
  }
  const severity =
    vuln.database_specific?.severity ??
    matching.find((entry) => entry.database_specific?.severity)?.database_specific?.severity;
  if (severity !== undefined && typeof severity !== 'string')
    throw new Error('Invalid OSV severity label');
  return {
    id: vuln.id,
    title: vuln.summary || vuln.details || vuln.id,
    url: `https://osv.dev/vulnerability/${encodeURIComponent(vuln.id)}`,
    ...(severity ? { severity } : {}),
    ...(scores.length ? { scores } : {}),
    ...(affected.length ? { affected } : {}),
  };
}
