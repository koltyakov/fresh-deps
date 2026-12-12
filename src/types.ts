import type { VersionScheme } from './schemes';

export type Ecosystem =
  | 'npm'
  | 'go'
  | 'python'
  | 'rust'
  | 'dotnet'
  | 'java'
  | 'php'
  | 'dart'
  | 'gradle'
  | 'ruby'
  | 'terraform'
  | 'elixir'
  | 'deno'
  | 'githubActions'
  | 'docker'
  | 'helm'
  | 'swift'
  | 'conan'
  | 'scala'
  | 'conda'
  | 'clojure'
  | 'ansible'
  | 'bazel'
  | 'vcpkg';

/** A dependency declaration found in a manifest, with its position in the document. */
export interface DependencyRef {
  /** Package name as it must be requested from the registry. */
  name: string;
  /** Version requirement used for comparison. */
  spec: string;
  /** Original declaration when its comparison requirement was rewritten. */
  specRaw?: string;
  /** GitHub repository for an npm commit pin, checked against its default branch. */
  githubRepository?: string;
  /** Explicit registry or channel selected by the manifest. */
  source?: string;
  /** A per-package source constraint takes precedence over a configured default index. */
  sourcePinned?: boolean;
  /** A declaration routed through another ecosystem, such as Conda's pip entries. */
  ecosystem?: Ecosystem;
  /** Source or syntax cannot be resolved without guessing. Never fetch this reference. */
  skipReason?: string;
  /** A uniquely resolved version read from a lockfile. */
  resolvedVersion?: string;
  baselineOrigin?: { lockfile: string; importer?: string; descriptor?: string };
  /** Why an optional lockfile selection could not be used. */
  baselineUnavailable?: string;
  revision?: string;
  variants?: string[];
  minimumStability?: 'dev' | 'alpha' | 'beta' | 'rc' | 'stable';
  preferStable?: boolean;
  runtime?: 'node' | 'python' | 'go' | 'terraform' | 'opentofu' | 'gradle' | 'dotnet';
  runtimeVersion?: string;
  versionScheme?: VersionScheme;
  /** An explicit vcpkg override must retain its declared versioning scheme. */
  vcpkgVersionField?: 'version' | 'version-semver' | 'version-date';
  /** Declarations such as SDK roll-forward ranges and Ansible role tags use semver. */
  semver?: boolean;
  allowPrerelease?: boolean;
  /** Zero-based line of the declaration, where the hint is anchored. */
  line: number;
  /** `dependencies`, `devDependencies`, `require`, `project.dependencies`, ... */
  section: string;
  /** Go modules flagged with `// indirect`. */
  indirect?: boolean;
  /** Original text when the name was rewritten (npm aliases). */
  alias?: string;
  /** Runtime selected by a supported GitHub Actions setup input. */
  actionRuntime?: 'node' | 'python' | 'go';
  /** Runtime matrix selectors, kept together as one declaration. */
  matrixVersions?: string[];
}

/**
 * Registry metadata, optionally extended by a lazy hover-detail lookup.
 */
export interface PackageMeta {
  description?: string;
  license?: string;
  /** Deprecation notice, when the registry marks the package as deprecated. */
  deprecated?: string;
  /** Whoever published the latest release. */
  publisher?: string;
  homepage?: string;
  repository?: string;
  documentation?: string;
  changelog?: string;
  /** Installed footprint of the latest release, in bytes. */
  unpackedSize?: number;
  fileCount?: number;
  /** When the latest version was published, ISO 8601. */
  latestPublishedAt?: string;
  runtimeRequirement?: string;
  compatibilityLevel?: number;
}

export interface RegistryVersions {
  githubDefaultBranch?: string;
  baseline?: string;
  revision?: string;
  /** Version tagged as latest by the registry, normalised for comparison. */
  latest?: string;
  /** Version exactly as the registry spells it, for display (Go `+incompatible`). */
  latestRaw?: string;
  /** Releases eligible for update suggestions, before user preference filtering. */
  all?: string[];
  /** The published list (or all when omitted) completely covers the selected source. */
  allComplete?: boolean;
  /** Unfiltered existence evidence, including yanked/retracted releases. */
  published?: string[];
  /** Comparison target in the declared source, before cross-path update discovery. */
  availabilityLatest?: string;
  /** Registry-specific requirement, such as a vcpkg minimum entry. */
  availabilitySpec?: string;
  source?: string;
  packageMissing?: boolean;
  /** Package path the versions came from, when it differs from the declared one
   *  (a Go module that moved to a /vN suffix). */
  path?: string;
  /** Each Go major can have its own module path. Keys are normalized versions. */
  goReleases?: Record<string, { path: string; raw: string; meta: PackageMeta }>;
  /** Whatever the lookup happened to learn about the package along the way. */
  meta?: PackageMeta;
  /** Runtime requirements keyed by release; absent metadata means unknown compatibility. */
  requirements?: Record<string, string[]>;
  error?: string;
}

export type UpdateKind = 'major' | 'minor' | 'patch' | 'prerelease';

export interface DependencyStatus {
  dep: DependencyRef;
  status:
    | 'available'
    | 'ahead'
    | 'version-missing'
    | 'range-missing'
    | 'package-missing'
    | 'unknown'
    | 'failed';
  source?: string;
  latest?: string;
  message: string;
}

export interface SecurityAdvisory {
  id: string;
  title: string;
  severity?: string;
  url?: string;
  fixedVersions?: string[];
  scores?: { type: string; score: string }[];
  affected?: { type: string; repo?: string; events: Record<string, string>[] }[];
}

export type AuditResponse =
  | { status: 'checked'; advisories: SecurityAdvisory[] }
  | { status: 'unsupported' }
  | { status: 'failed'; error: string };

export interface DependencyAudit {
  dep: DependencyRef;
  version?: string;
  baseline: boolean;
  target?: 'baseline' | 'candidate';
  provider?: 'registry' | 'osv';
  result: AuditResponse | { status: 'pending' | 'unchecked' };
}

export interface DependencyUpdate {
  source?: string;
  githubDefaultBranch?: string;
  dep: DependencyRef;
  /** Baseline the update is measured against (the floor of the declared range). */
  current: string;
  latest: string;
  /** Version as the registry spells it, when that differs from `latest`. */
  latestRaw?: string;
  kind: UpdateKind;
  /** True when `latest` still satisfies the declared range. */
  inRange: boolean;
  /** Newest newer release within the current major, before a major upgrade. */
  sameMajor?: string;
  /** Newest version satisfying the range, when `latest` does not. */
  satisfying?: string;
  /** Import path the update lives under, when the package moved (Go major versions). */
  alternatePath?: string;
  meta?: PackageMeta;
  compatible?: string;
  matrixUpdate?: { versions: string[]; newer?: string };
}

export interface ResolveOptions {
  includePrerelease: boolean;
  showSatisfyingUpdates: boolean;
  ignoreMajorUpdates?: boolean;
  /** Version arithmetic of the ecosystem the declaration came from. */
  scheme: VersionScheme;
}
