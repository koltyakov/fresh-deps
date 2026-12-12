import test, { type Mock, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { GoClient, matchesPrefixPatterns } from '../src/registries/go';
import { NpmClient } from '../src/registries/npm';
import npmrc = require('../src/npmrc');
import { PyPiClient } from '../src/registries/pypi';
import { MavenClient } from '../src/registries/maven';
import { NugetClient } from '../src/registries/nuget';
import { schemeFor } from '../src/schemes';
import { computeUpdate } from '../src/versions';
import { analyze } from '../src/analyzer';
import { AuditCache } from '../src/audit';
import { VersionCache } from '../src/cache';
import { auditCandidate } from '../src/candidateAudit';
import { createSettings } from './settings';

let network: Mock<typeof fetch>;

test.beforeEach((t) => {
  assert.ok('mock' in t);
  network = t.mock.method(globalThis, 'fetch', () => {
    assert.fail('unexpected network request');
  });
});

function goEnvironment(
  t: TestContext,
  privatePatterns: string | undefined,
  noProxyPatterns: string | undefined
) {
  for (const [key, value] of Object.entries({
    GOPRIVATE: privatePatterns,
    GONOPROXY: noProxyPatterns,
  })) {
    const previous = process.env[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
    t.after(() => {
      if (previous === undefined) delete process.env[key];
      else process.env[key] = previous;
    });
  }
}

const goClient = () =>
  new GoClient({
    proxyOverride: 'https://proxy.example',
    checkMajorVersions: true,
    timeoutMs: 1000,
  });

test('Go retains the current module release when a newer major path exists', async (t) => {
  goEnvironment(t, undefined, 'none');
  t.mock.method(globalThis, 'fetch', async (url: string) => {
    if (url.endsWith('/module/@latest')) return Response.json({ Version: 'v1.9.0' });
    if (url.endsWith('/module/v2/@latest')) return Response.json({ Version: 'v2.3.0' });
    return new Response('', { status: 404 });
  });
  const versions = await goClient().fetchLatest('example.com/module');
  const update = computeUpdate(
    { name: 'example.com/module', spec: 'v1.2.0', section: 'require', line: 0 },
    versions,
    { scheme: schemeFor('go'), includePrerelease: false, showSatisfyingUpdates: true }
  );
  assert.equal(update?.sameMajor, 'v1.9.0');
  assert.equal(update?.latestRaw, 'v2.3.0');
  assert.equal(update?.alternatePath, 'example.com/module/v2');
});

function goAuditRequest(
  t: TestContext,
  modulePath: string,
  releases: Record<string, { Version: string; Time?: string }>
) {
  goEnvironment(t, undefined, 'none');
  const queries: unknown[] = [];
  t.mock.method(globalThis, 'fetch', async (url: string, options: RequestInit) => {
    if (url === 'https://api.osv.dev/v1/query') {
      queries.push(JSON.parse(options.body as string));
      return Response.json({});
    }
    if (url.endsWith(`/${modulePath}/@v/v1.0.0.info`)) return Response.json({ Version: 'v1.0.0' });
    const path = new URL(url).pathname.slice(1).replace(/\/@latest$/, '');
    return releases[path] ? Response.json(releases[path]) : new Response(null, { status: 404 });
  });
  const req = {
    fsPath: '/project/go.mod',
    text: `require ${modulePath} v1.0.0`,
    settings: createSettings({
      includePrerelease: true,
      auditEnabled: true,
      auditProvider: 'osv',
      go: { proxy: 'https://proxy.golang.org', checkMajorVersions: true },
    }),
    cache: new VersionCache(60_000),
    auditCache: new AuditCache(),
    allowNetwork: true,
  };
  return { req, queries };
}

test('Go prerelease selection audits each release under its own module path', async (t) => {
  const { req, queries } = goAuditRequest(t, 'example.com/module', {
    'example.com/module': { Version: 'v1.9.0' },
    'example.com/module/v2': { Version: 'v2.0.0' },
  });
  const update = (await analyze(req))?.updates[0];
  assert.ok(update);
  assert.equal(update.latest, '2.0.0');
  assert.equal(update.latestRaw, 'v2.0.0');
  assert.equal(update.alternatePath, 'example.com/module/v2');
  assert.equal(update.sameMajor, 'v1.9.0');
  await auditCandidate(req.fsPath, 'go', update, update.latest, req.settings, req.auditCache);
  await auditCandidate(req.fsPath, 'go', update, update.sameMajor, req.settings, req.auditCache);
  assert.deepEqual(queries, [
    { package: { ecosystem: 'Go', name: 'example.com/module' }, version: '1.0.0' },
    { package: { ecosystem: 'Go', name: 'example.com/module/v2' }, version: '2.0.0' },
    { package: { ecosystem: 'Go', name: 'example.com/module' }, version: '1.9.0' },
  ]);
});

test('Go +incompatible tags stay on the original module path', async (t) => {
  const { req, queries } = goAuditRequest(t, 'example.com/legacy', {
    'example.com/legacy': { Version: 'v2.0.0+incompatible' },
  });
  const update = (await analyze(req))?.updates[0];
  assert.ok(update);
  assert.equal(update.latest, '2.0.0');
  assert.equal(update.latestRaw, 'v2.0.0+incompatible');
  assert.equal(update.alternatePath, undefined);
  await auditCandidate(req.fsPath, 'go', update, update.latest, req.settings, req.auditCache);
  assert.deepEqual(queries.at(-1), {
    package: { ecosystem: 'Go', name: 'example.com/legacy' },
    version: '2.0.0',
  });
});

test('Go keeps gopkg.in paths and release metadata when policy filters a newer prerelease', async (t) => {
  const { req, queries } = goAuditRequest(t, 'gopkg.in/demo.v1', {
    'gopkg.in/demo.v1': { Version: 'v1.0.0' },
    'gopkg.in/demo.v2': { Version: 'v2.1.0', Time: '2026-01-01T00:00:00Z' },
    'gopkg.in/demo.v3': { Version: 'v3.0.0-rc.1', Time: '2026-02-01T00:00:00Z' },
  });
  const preview = (await analyze(req))?.updates[0];
  assert.ok(preview);
  assert.equal(preview.latest, '3.0.0-rc.1');
  assert.equal(preview.alternatePath, 'gopkg.in/demo.v3');
  await auditCandidate(req.fsPath, 'go', preview, preview.latest, req.settings, req.auditCache);

  req.settings.prereleasePolicy = 'never';
  const stable = (await analyze({ ...req, allowNetwork: false }))?.updates[0];
  assert.ok(stable);
  assert.equal(stable.latest, '2.1.0');
  assert.equal(stable.latestRaw, 'v2.1.0');
  assert.equal(stable.alternatePath, 'gopkg.in/demo.v2');
  assert.equal(stable.meta?.latestPublishedAt, '2026-01-01T00:00:00Z');
  await auditCandidate(req.fsPath, 'go', stable, stable.latest, req.settings, req.auditCache);
  assert.deepEqual(queries, [
    { package: { ecosystem: 'Go', name: 'gopkg.in/demo.v1' }, version: '1.0.0' },
    { package: { ecosystem: 'Go', name: 'gopkg.in/demo.v3' }, version: '3.0.0-rc.1' },
    { package: { ecosystem: 'Go', name: 'gopkg.in/demo.v2' }, version: '2.1.0' },
  ]);
});

for (const failure of ['timeout', 'server error', 'missing'] as const) {
  test(`Go keeps the base release when optional major probes return ${failure}`, async (t) => {
    goEnvironment(t, undefined, 'none');
    t.mock.method(globalThis, 'fetch', async (url: string) => {
      if (url.endsWith('/module/@latest')) return Response.json({ Version: 'v1.9.0' });
      if (url.endsWith('/v2/@latest')) return new Response('', { status: 404 });
      if (failure === 'timeout') throw new DOMException('Timed out', 'TimeoutError');
      return new Response('', { status: failure === 'missing' ? 404 : 503 });
    });
    const versions = await goClient().fetchLatest('example.com/module');
    assert.equal(versions.error, undefined);
    assert.equal(versions.latestRaw, 'v1.9.0');
    const options = {
      scheme: schemeFor('go'),
      includePrerelease: false,
      showSatisfyingUpdates: true,
    };
    const dep = { name: 'example.com/module', spec: 'v1.9.0', section: 'require', line: 0 };
    assert.equal(computeUpdate(dep, versions, options), undefined);
    assert.equal(computeUpdate({ ...dep, spec: 'v1.8.0' }, versions, options)?.latestRaw, 'v1.9.0');
  });
}

test('Go keeps a discovered newer major when a later probe fails', async (t) => {
  goEnvironment(t, undefined, 'none');
  t.mock.method(globalThis, 'fetch', async (url: string) => {
    if (url.endsWith('/module/@latest')) return Response.json({ Version: 'v1.9.0' });
    if (url.endsWith('/v2/@latest')) return Response.json({ Version: 'v2.3.0' });
    throw new DOMException('Timed out', 'TimeoutError');
  });
  const versions = await goClient().fetchLatest('example.com/module');
  assert.equal(versions.latestRaw, 'v2.3.0');
  assert.equal(versions.path, 'example.com/module/v2');
  assert.equal(versions.availabilityLatest, '1.9.0');
});

test('Go still reports failures of the base module lookup', async (t) => {
  goEnvironment(t, undefined, 'none');
  t.mock.method(globalThis, 'fetch', async () => {
    throw new DOMException('Timed out', 'TimeoutError');
  });
  await assert.rejects(goClient().fetchLatest('example.com/module'), { name: 'TimeoutError' });
});

test('Go privacy patterns use path-prefix glob semantics', () => {
  for (const [pattern, name, expected] of [
    ['corp.example', 'corp.example/team/module', true],
    ['corp.example', 'corp.example.evil/module', false],
    ['*.example', 'corp.example/team/module', true],
    ['example.com/*/private', 'example.com/team/private/module', true],
    ['example.com/*/private', 'example.com/team/nested/private', false],
    ['example.com/**/private', 'example.com/team/nested/private', false],
    ['example.com/team?', 'example.com/team1/module', true],
    ['example.com/team?', 'example.com/team12/module', false],
    ['example.com/[a-c]team', 'example.com/bteam/module', true],
    ['example.com/[^a-c]team', 'example.com/dteam/module', true],
    ['example.com/[!a]team', 'example.com/ateam/module', true],
    ['example.com/te\\am', 'example.com/team/module', true],
    ['example.com/team/', 'example.com/team/module', true],
    [',bad[,example.com/team,', 'example.com/team/module', true],
    ['example.com/[z-a]', 'example.com/x/module', false],
    ['example.com/[^z-a]', 'example.com/x/module', true],
    ['example.com/[]', 'example.com/x/module', false],
    ['example.com/team\\', 'example.com/team/module', false],
    ['none', 'example.com/team/module', false],
    ['', 'example.com/team/module', false],
  ] satisfies [string, string, boolean][]) {
    assert.equal(matchesPrefixPatterns(pattern, name), expected, `${pattern}: ${name}`);
  }
});

for (const noProxy of [undefined, '']) {
  test(`Go blocks all private module requests with GONOPROXY ${String(noProxy)}`, async (t) => {
    goEnvironment(t, 'corp.example/*', noProxy);
    const client = goClient();
    assert.match(
      (await client.fetchLatest('corp.example/team/module')).error!,
      /skipped.*GOPRIVATE/
    );
    assert.equal(await client.fetchPublishDate('corp.example/team/module', '1.0.0'), undefined);
    assert.equal(network.mock.callCount(), 0);
  });
}

test('Go GONOPROXY overrides GOPRIVATE rather than adding to it', async (t) => {
  goEnvironment(t, 'private.example', 'excluded.example');
  const calls: string[] = [];
  t.mock.method(globalThis, 'fetch', async (url: string) => {
    calls.push(url);
    assert.ok(url.startsWith('https://proxy.example/private.example/module/'));
    return url.endsWith('/module/@latest')
      ? Response.json({ Version: 'v1.0.0' })
      : new Response('', { status: 404 });
  });
  const client = goClient();
  assert.equal((await client.fetchLatest('private.example/module')).latest, '1.0.0');
  assert.match((await client.fetchLatest('excluded.example/module')).error!, /GONOPROXY/);
  assert.equal(await client.fetchPublishDate('excluded.example/module', 'v1.0.0'), undefined);
  assert.equal(calls.length, 3);
});

test('Go GONOPROXY=none permits private latest, major and date requests', async (t) => {
  goEnvironment(t, 'private.example', 'none');
  const calls: string[] = [];
  t.mock.method(globalThis, 'fetch', async (url: string) => {
    calls.push(url);
    if (url.endsWith('.info')) return Response.json({ Time: '2026-01-01T00:00:00Z' });
    if (url.endsWith('/module/@latest')) return Response.json({ Version: 'v1.0.0' });
    return new Response('', { status: 404 });
  });
  const client = goClient();
  assert.equal((await client.fetchLatest('private.example/module')).latest, '1.0.0');
  assert.equal(
    await client.fetchPublishDate('private.example/module', '1.0.0'),
    '2026-01-01T00:00:00Z'
  );
  assert.equal(calls.length, 4);
});

test('Go checks privacy before each major-version probe', async (t) => {
  goEnvironment(t, 'gopkg.in/demo.v[3-9]', undefined);
  const calls: string[] = [];
  t.mock.method(globalThis, 'fetch', async (url: string) => {
    calls.push(url);
    assert.equal(url, 'https://proxy.example/gopkg.in/demo.v2/@latest');
    return Response.json({ Version: 'v2.0.0' });
  });
  assert.equal((await goClient().fetchLatest('gopkg.in/demo.v2')).latest, '2.0.0');
  assert.equal(calls.length, 1);
});

test('Go also excludes slash-major candidates via GONOPROXY', async (t) => {
  goEnvironment(t, undefined, 'example.com/module/v[2-9]');
  const fetch = t.mock.method(globalThis, 'fetch', async (url: string) => {
    assert.equal(url, 'https://proxy.example/example.com/module/@latest');
    return Response.json({ Version: 'v1.0.0' });
  });
  assert.equal((await goClient().fetchLatest('example.com/module')).latest, '1.0.0');
  assert.equal(fetch.mock.callCount(), 1);
});

test('npm auth keeps the scheme and longest registry prefix', () => {
  const config = new Map([
    ['//registry.example/:_authToken', 'host-token'],
    ['//registry.example/team/:_auth', 'dXNlcjpwYXNz'],
    ['//registry.example/team/special/:_authToken', 'scoped-token'],
    ['//registry.example/team/special/:_auth', 'ignored-basic'],
  ]);
  assert.equal(npmrc.authHeaderFor(config, 'https://registry.example/team'), 'Basic dXNlcjpwYXNz');
  assert.equal(
    npmrc.authHeaderFor(config, 'https://registry.example/team/special'),
    'Bearer scoped-token'
  );
  assert.equal(npmrc.authHeaderFor(config, 'https://registry.example/other'), 'Bearer host-token');
  assert.equal(npmrc.authHeaderFor(config, 'https://other.example/team'), undefined);
  assert.equal(npmrc.authHeaderFor(config, 'not a URL'), undefined);
});

for (const [key, value, header] of [
  ['_auth', 'dXNlcjpwYXNz', 'Basic dXNlcjpwYXNz'],
  ['_authToken', 'test-token', 'Bearer test-token'],
]) {
  test(`npm sends ${key} correctly on latest, full and publish-date requests`, async (t) => {
    t.mock.method(
      npmrc,
      'readNpmConfig',
      () => new Map([[`//registry.example/team/:${key}`, value]])
    );
    const fetch = t.mock.method(
      globalThis,
      'fetch',
      async (url: string, options: RequestInit & { headers: Record<string, string> }) => {
        assert.ok(url.startsWith('https://registry.example/team/package'));
        assert.equal(options.headers.authorization, header);
        return Response.json({
          version: '1.0.0',
          versions: { '1.0.0': {} },
          time: { '1.0.0': '2026-01-01' },
        });
      }
    );
    const client = new NpmClient({
      cwd: '/',
      registryOverride: 'https://registry.example/team',
      timeoutMs: 1000,
    });
    await client.fetchLatest('package');
    await client.fetchAll('package');
    await client.fetchPublishDates('package', ['1.0.0']);
    assert.equal(fetch.mock.callCount(), 4);
  });
}

for (const withVersions of [false, true]) {
  test(`PyPI excludes empty-string yanks with versions list ${withVersions}`, async (t) => {
    t.mock.method(globalThis, 'fetch', async () =>
      Response.json({
        ...(withVersions ? { versions: ['1.0', '2.0', '3.0', '4.0'] } : {}),
        files: [
          { filename: 'pkg-1.0.tar.gz', yanked: false },
          { filename: 'pkg-2.0.tar.gz', yanked: '' },
          { filename: 'pkg-3.0.tar.gz', yanked: '' },
          { filename: 'pkg-3.0-py3-none-any.whl' },
          { filename: 'pkg-4.0.tar.gz', yanked: true },
          { filename: 'pkg-4.0-py3-none-any.whl', yanked: 'broken' },
        ],
      })
    );
    const client = new PyPiClient({
      indexOverride: 'https://index.example/simple',
      timeoutMs: 1000,
    });
    const result = await client.fetchVersions('pkg');
    assert.deepEqual(result.all, ['1.0', '3.0']);
    assert.equal(result.latest, '3.0');
  });
}

for (const ecosystem of ['java', 'dotnet'] as const) {
  test(`${ecosystem} preserves prerelease-only versions for downstream selection`, async (t) => {
    const versions = ['2.0.0-beta.1', '2.0.0-rc.1'];
    t.mock.method(globalThis, 'fetch', async (url: string) => {
      if (ecosystem === 'java') {
        assert.ok(url.endsWith('/maven-metadata.xml'));
        return new Response(
          `<metadata><versions>${versions.map((v) => `<version>${v}</version>`).join('')}</versions></metadata>`
        );
      }
      if (url === 'https://nuget.example/v3/index.json') {
        return Response.json({
          resources: [
            { '@type': 'PackageBaseAddress/3.0.0', '@id': 'https://nuget.example/flat/' },
          ],
        });
      }
      assert.equal(url, 'https://nuget.example/flat/pkg/index.json');
      return Response.json({ versions });
    });
    const client =
      ecosystem === 'java'
        ? new MavenClient('https://maven.example', 1000)
        : new NugetClient('https://nuget.example/v3/index.json', 1000);
    const result = await client.fetchVersions(ecosystem === 'java' ? 'org.example:pkg' : 'Pkg');
    assert.deepEqual(result.all, versions);
    assert.equal(result.latest, undefined);
    assert.equal(result.allComplete, true);
    const scheme = schemeFor(ecosystem);
    assert.equal(scheme.max(result.all!, { includePrerelease: false }), undefined);
    assert.equal(scheme.max(result.all!, { includePrerelease: true }), '2.0.0-rc.1');
  });
}
