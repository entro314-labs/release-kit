#!/usr/bin/env node
/**
 * release-train — orchestrated releases for interdependent packages.
 *
 * Implements TRAIN.md's pipeline — discover → graph → detect changes → cascade → plan →
 * preflight → execute → report — plus `seed-tags`, which establishes baseline release tags.
 * Execution runs the release-kit beside this file once per package, in dependency order; a
 * package that shares its git repository with other members runs with `--package`.
 *
 *   train                    plan + preflight, confirm, release (--yes skips the prompt)
 *   train graph              print the derived dependency graph and topo order
 *   train --dry-run          full plan + whole-train preflight, execute nothing
 *   train --all              every member, not just changed ones
 *   train <id>...            these packages and their dependents
 *   train seed-tags          create baseline tags at each repo's HEAD (--dry-run to preview)
 *   train --offline          skip the train's own registry lookups and tag pushes; dry runs only
 *   train --config <path>    config elsewhere than ./train.config.json
 *
 * Reads train.config.json in the working directory. Config declares membership and
 * policy only; versions, dependencies and order are derived from the package manifests —
 * see TRAIN.md for why.
 *
 * A package's next version is derived, never guessed, from three sources in this order:
 *   1. The registry. A manifest version that is not published — a pending bump that was
 *      committed but never released, or a package that has never been published — is
 *      released **as-is**: the pending version is the release, nothing is skipped over.
 *      A manifest *behind* the registry is a preflight failure, not a guess.
 *   2. The commits since the package's last release tag, read by `release-kit next auto`
 *      in the package — the inference its release will use, not a copy of it.
 *   3. The cascade: a dependent of a releasing package joins with at least a patch.
 */

import { execFileSync, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  existsSync,
  readFileSync,
  readdirSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { basename, dirname, join, relative, resolve } from 'node:path'
import { createInterface } from 'node:readline/promises'
import { fileURLToPath, pathToFileURL } from 'node:url'

// ─────────────────────────────────────────────────────────────────────────────
// Small utilities
// ─────────────────────────────────────────────────────────────────────────────

function fail(message) {
  console.error(`train: ${message}`)
  process.exit(1)
}

function git(repoDir, args, { allowFailure = false } = {}) {
  try {
    return execFileSync('git', args, {
      cwd: repoDir,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    }).trim()
  } catch (err) {
    if (allowFailure) return null
    throw err
  }
}

function readJson(path) {
  return JSON.parse(readFileSync(path, 'utf8'))
}

// ─────────────────────────────────────────────────────────────────────────────
// Semver — the subset the train needs (release-kit owns full semver per package)
// ─────────────────────────────────────────────────────────────────────────────

export function parseSemver(version) {
  const match = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?$/.exec(version ?? '')
  if (!match) return null
  return { major: +match[1], minor: +match[2], patch: +match[3], prerelease: match[4] ?? null }
}

/**
 * Precedence per semver §11, the same ordering release.mjs `compareVersions` applies. It
 * has to be, because this decides which tag is a package's last release: ranking every
 * prerelease equal left `rc.9` and `rc.10` in `git tag` order, which is alphabetical.
 */
export function compareSemver(a, b) {
  const pa = parseSemver(a)
  const pb = parseSemver(b)
  if (!pa || !pb) return 0
  for (const key of ['major', 'minor', 'patch']) {
    if (pa[key] !== pb[key]) return pa[key] - pb[key]
  }
  if (!pa.prerelease && !pb.prerelease) return 0
  if (!pa.prerelease) return 1
  if (!pb.prerelease) return -1
  const x = pa.prerelease.split('.')
  const y = pb.prerelease.split('.')
  for (let i = 0; i < Math.max(x.length, y.length); i += 1) {
    const left = x[i]
    const right = y[i]
    if (left === undefined) return -1
    if (right === undefined) return 1
    if (left === right) continue
    const leftNumeric = /^\d+$/.test(left)
    const rightNumeric = /^\d+$/.test(right)
    if (leftNumeric && rightNumeric) return Number(left) - Number(right)
    // Numeric identifiers always have lower precedence than alphanumeric ones.
    if (leftNumeric !== rightNumeric) return leftNumeric ? -1 : 1
    return left < right ? -1 : 1
  }
  return 0
}

// ─────────────────────────────────────────────────────────────────────────────
// Configuration and argument parsing
// ─────────────────────────────────────────────────────────────────────────────

const CONFIG_KEYS = new Set(['$schema', 'packages', 'rangePolicy', 'registryWait', 'summaryFile'])
const RANGE_POLICIES = new Set(['caret', 'tilde', 'exact', 'preserve'])

export function loadConfig(configPath) {
  if (!existsSync(configPath)) fail(`no ${basename(configPath)} found at ${configPath}`)
  const config = readJson(configPath)
  const unknown = Object.keys(config).filter((key) => !CONFIG_KEYS.has(key))
  if (unknown.length)
    fail(`unknown config key${unknown.length > 1 ? 's' : ''}: ${unknown.join(', ')}`)
  if (!Array.isArray(config.packages) || config.packages.length === 0) {
    fail('config must declare a non-empty "packages" array')
  }
  const rangePolicy = config.rangePolicy ?? 'caret'
  if (!RANGE_POLICIES.has(rangePolicy))
    fail(`rangePolicy must be one of: ${[...RANGE_POLICIES].join(', ')}`)
  const registryWait = { timeout: 300, interval: 5, ...config.registryWait }
  for (const key of ['timeout', 'interval']) {
    if (typeof registryWait[key] !== 'number' || !(registryWait[key] > 0))
      fail(`registryWait.${key} must be a positive number of seconds`)
  }
  const extraWaitKeys = Object.keys(registryWait).filter((k) => k !== 'timeout' && k !== 'interval')
  if (extraWaitKeys.length) fail(`unknown registryWait key: ${extraWaitKeys.join(', ')}`)
  const summaryFile = config.summaryFile ?? null
  if (summaryFile !== null && typeof summaryFile !== 'string')
    fail('summaryFile must be a path or null')
  return { packages: config.packages, rangePolicy, registryWait, summaryFile }
}

const KNOWN_FLAGS = new Set([
  '--dry-run',
  '--yes',
  '-y',
  '--all',
  '--offline',
  '--config',
  '--summary',
  '--assistant',
  '--help',
  '-h',
])
const COMMANDS = new Set(['graph', 'seed-tags'])

function parseArgs(argv) {
  const args = {
    command: null,
    ids: [],
    dryRun: false,
    yes: false,
    all: false,
    offline: false,
    configPath: null,
    summaryPath: null,
    noAssistant: false, // --assistant none: the whole-train kill switch, forwarded to every run
    help: false,
  }
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === '--config') {
      args.configPath = argv[++i] ?? fail('--config needs a path')
    } else if (arg === '--summary') {
      args.summaryPath = argv[++i] ?? fail('--summary needs a path')
    } else if (arg === '--assistant') {
      // The train drafts nothing itself. "none" is forwarded to every release-kit run so
      // one flag silences every package; any other value would force a drafting tool onto
      // packages that never opted in, which stays impossible.
      const name = argv[++i] ?? fail('--assistant takes one value: none')
      if (name !== 'none') {
        fail(
          `--assistant ${name}: the train drafts nothing itself, so only "none" is accepted — it ` +
            `reaches every release-kit run as a kill switch. Configure a drafting tool per package, ` +
            `in its release.config.json`,
        )
      }
      args.noAssistant = true
    } else if (arg === '--dry-run') args.dryRun = true
    else if (arg === '--yes' || arg === '-y') args.yes = true
    else if (arg === '--all') args.all = true
    else if (arg === '--offline') args.offline = true
    else if (arg === '--help' || arg === '-h') args.help = true
    else if (arg.startsWith('-'))
      fail(`unknown flag ${arg} (known: ${[...KNOWN_FLAGS].join(', ')})`)
    else if (args.command === null && args.ids.length === 0 && COMMANDS.has(arg)) args.command = arg
    else args.ids.push(arg)
  }
  if (args.all && args.ids.length)
    fail('--all and explicit package ids conflict — pass one or the other')
  if (args.command === 'graph' && (args.all || args.ids.length))
    fail('graph takes no package ids or --all')
  // A release publishes and waits on the registry; neither is possible offline, and a
  // train that skipped them would release dependents onto versions nobody can install.
  if (args.offline && !args.dryRun && args.command === null)
    fail('--offline cannot release — it skips the registry a train publishes to. Add --dry-run')
  return args
}

/** Expand a membership entry to directories. Supports a single trailing `/*`. */
function expandEntry(rootDir, entry) {
  const spec = typeof entry === 'string' ? { path: entry } : entry
  if (!spec.path.includes('*')) return [spec]
  const starIndex = spec.path.indexOf('*')
  const parent = join(rootDir, spec.path.slice(0, starIndex))
  if (!existsSync(parent)) return []
  return readdirSync(parent)
    .filter((name) => !name.startsWith('.') && statSync(join(parent, name)).isDirectory())
    .map((name) =>
      Object.assign({}, spec, { path: join(relative(rootDir, parent), name), id: undefined }),
    )
}

// ─────────────────────────────────────────────────────────────────────────────
// Discovery — manifests and owning repos
// ─────────────────────────────────────────────────────────────────────────────

/** Read whichever manifest the directory carries: name, version, dependency maps. */
function readManifest(dir) {
  const pkgJson = join(dir, 'package.json')
  if (existsSync(pkgJson)) {
    const m = readJson(pkgJson)
    return {
      ecosystem: 'npm',
      manifestFile: 'package.json',
      name: m.name ?? null,
      version: m.version ?? null,
      deps: { ...m.dependencies, ...m.peerDependencies, ...m.optionalDependencies },
      devDeps: { ...m.devDependencies },
    }
  }
  const composer = join(dir, 'composer.json')
  if (existsSync(composer)) {
    const m = readJson(composer)
    return {
      ecosystem: 'php',
      manifestFile: 'composer.json',
      name: m.name ?? null,
      version: m.version ?? null,
      deps: { ...m.require },
      devDeps: { ...m['require-dev'] },
    }
  }
  const pyproject = join(dir, 'pyproject.toml')
  if (existsSync(pyproject)) {
    const text = readFileSync(pyproject, 'utf8')
    const name = /^name\s*=\s*"([^"]+)"/m.exec(text)?.[1] ?? null
    const version = /^version\s*=\s*"([^"]+)"/m.exec(text)?.[1] ?? null
    return {
      ecosystem: 'python',
      manifestFile: 'pyproject.toml',
      name,
      version,
      deps: {},
      devDeps: {},
    }
  }
  const goMod = join(dir, 'go.mod')
  if (existsSync(goMod)) {
    const name = /^module\s+(\S+)/m.exec(readFileSync(goMod, 'utf8'))?.[1] ?? null
    return { ecosystem: 'go', manifestFile: 'go.mod', name, version: null, deps: {}, devDeps: {} }
  }
  return null
}

/** Walk up from dir to the nearest .git, stopping at rootDir's parent. */
function findOwningRepo(rootDir, dir) {
  let current = resolve(dir)
  const stop = dirname(resolve(rootDir))
  while (current !== stop && current !== dirname(current)) {
    if (existsSync(join(current, '.git'))) return current
    current = dirname(current)
  }
  return null
}

export function discover(rootDir, config) {
  const members = []
  const problems = []
  for (const entry of config.packages.flatMap((e) => expandEntry(rootDir, e))) {
    const dir = join(rootDir, entry.path)
    if (!existsSync(dir)) {
      problems.push(`membership path does not exist: ${entry.path}`)
      continue
    }
    const manifest = readManifest(dir)
    if (!manifest) {
      problems.push(
        `no manifest (package.json / composer.json / pyproject.toml / go.mod) in ${entry.path}`,
      )
      continue
    }
    const repoDir = findOwningRepo(rootDir, dir)
    if (!repoDir) problems.push(`no owning git repository found for ${entry.path}`)
    const releaseConfigPath = join(dir, 'release.config.json')
    const releaseConfig = existsSync(releaseConfigPath) ? readJson(releaseConfigPath) : {}
    members.push({
      id: entry.id ?? manifest.name ?? basename(dir),
      path: entry.path,
      dir,
      repoDir,
      repoRelPath: repoDir ? relative(repoDir, dir) || '.' : null,
      publish: entry.publish !== false,
      branch: releaseConfig.branch === undefined ? 'main' : releaseConfig.branch,
      // The prefix release-kit will tag with, and so the one its history is read under;
      // null when the package's config leaves it to the default (see tagPatternFor).
      tagPrefix: releaseConfig.tagPrefix ?? null,
      requireGreen: releaseConfig.requireGreen === true,
      ...manifest,
    })
  }
  const seen = new Map()
  for (const member of members) {
    if (seen.has(member.id))
      problems.push(
        `duplicate package id "${member.id}" (${seen.get(member.id)} and ${member.path})`,
      )
    seen.set(member.id, member.path)
  }
  const composer = members.filter((m) => m.ecosystem === 'php')
  for (const member of composer) {
    for (const dep of composer) {
      if (
        member !== dep &&
        dep.name &&
        (Object.hasOwn(member.deps, dep.name) || Object.hasOwn(member.devDeps, dep.name))
      )
        problems.push(
          `${member.id}: internal Composer dependency ${dep.name} is unsupported. Release it and update composer.json and its lock separately.`,
        )
    }
  }
  return { members, problems }
}

// ─────────────────────────────────────────────────────────────────────────────
// Graph — internal edges, cycles, topological order
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Publish-order edges come from dependencies/peerDependencies/optionalDependencies whose
 * name matches another member. devDependencies never order publishes (they are not in the
 * published artifact) but still cascade — a devDep edge is tracked separately.
 */
export function buildGraph(members) {
  const npm = members.filter((m) => !m.ecosystem || m.ecosystem === 'npm')
  const byName = new Map(npm.filter((m) => m.name).map((m) => [m.name, m]))
  const orderEdges = new Map(members.map((m) => [m.id, []]))
  const devEdges = new Map(members.map((m) => [m.id, []]))
  for (const member of npm) {
    for (const [depName, range] of Object.entries(member.deps ?? {})) {
      const dep = byName.get(depName)
      if (dep && dep.id !== member.id) orderEdges.get(member.id).push({ dep: dep.id, range })
    }
    for (const [depName, range] of Object.entries(member.devDeps ?? {})) {
      const dep = byName.get(depName)
      if (dep && dep.id !== member.id) devEdges.get(member.id).push({ dep: dep.id, range })
    }
  }
  return { orderEdges, devEdges }
}

export function findCycles(orderEdges) {
  const cycles = []
  const done = new Set()
  const walk = (id, stack) => {
    if (done.has(id)) return
    const at = stack.indexOf(id)
    if (at !== -1) {
      cycles.push([...stack.slice(at), id])
      return
    }
    for (const edge of orderEdges.get(id) ?? []) walk(edge.dep, [...stack, id])
    done.add(id)
  }
  for (const id of orderEdges.keys()) walk(id, [])
  return cycles
}

/** Dependencies-first order. Deterministic: alphabetical among peers. */
export function topoSort(orderEdges) {
  const order = []
  const done = new Set()
  const visit = (id) => {
    if (done.has(id)) return
    done.add(id)
    for (const edge of [...(orderEdges.get(id) ?? [])].sort((a, b) => a.dep.localeCompare(b.dep)))
      visit(edge.dep)
    order.push(id)
  }
  for (const id of [...orderEdges.keys()].sort()) visit(id)
  return order
}

// ─────────────────────────────────────────────────────────────────────────────
// Tags and change detection
// ─────────────────────────────────────────────────────────────────────────────

function packageScope(member, count = 1) {
  return member.sharesRepo || count > 1 || (member.repoRelPath && member.repoRelPath !== '.')
}

/**
 * Tag scheme: the package's own `tagPrefix` when its release.config.json sets one;
 * otherwise `v` for a sole root member, and `<name>@` for nested or shared members
 * — the defaults release-kit itself tags with, standalone and under `--package`.
 */
export function tagPatternFor(member, repoMemberCount) {
  const prefix =
    member.tagPrefix ?? (packageScope(member, repoMemberCount) ? `${member.name}@` : 'v')
  return { prefix, glob: `${prefix}*` }
}

function lastReleaseTag(member, repoMemberCount) {
  if (!member.repoDir) return null
  const { prefix, glob } = tagPatternFor(member, repoMemberCount)
  // `--merged HEAD`, as release.mjs reads it: a tag made on another branch is not this
  // branch's last release, and the commits it would hide are still unreleased here.
  const tags = git(member.repoDir, ['tag', '--list', glob, '--merged', 'HEAD'], {
    allowFailure: true,
  })
  if (!tags) return null
  const versions = tags
    .split('\n')
    .map((tag) => ({ tag, version: tag.slice(prefix.length) }))
    .filter(({ version }) => parseSemver(version))
    .sort((a, b) => compareSemver(a.version, b.version))
  return versions.at(-1) ?? null
}

/** Full commit messages (subject + body) since the tag, newest first, for this path. */
function commitsSince(member, tag) {
  const range = tag ? `${tag}..HEAD` : 'HEAD'
  const pathArgs = member.repoRelPath === '.' ? [] : ['--', member.repoRelPath]
  const out = git(member.repoDir, ['log', '--format=%B%x1e', range, ...pathArgs], {
    allowFailure: true,
  })
  if (!out) return []
  return out
    .split('\u001E')
    .map((message) => message.trim())
    .filter(Boolean)
}

// ─────────────────────────────────────────────────────────────────────────────
// Registry — published versions, cached one lookup per package
// ─────────────────────────────────────────────────────────────────────────────

const registryCache = new Map()

/**
 * All published versions of an npm package. `[]` means "confirmed never published"
 * (E404); `null` means the lookup failed (network, auth) and nothing can be concluded.
 */
function publishedVersions(name) {
  if (registryCache.has(name)) return registryCache.get(name)
  let result
  try {
    const out = execFileSync('npm', ['view', name, 'versions', '--json'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 20_000,
    }).trim()
    const parsed = JSON.parse(out)
    result = Array.isArray(parsed) ? parsed : [parsed]
  } catch (err) {
    result = /E404|404 Not Found/.test(`${err.stderr ?? ''}${err.stdout ?? ''}`) ? [] : null
  }
  registryCache.set(name, result)
  return result
}

/**
 * How a manifest version relates to the registry. The pure half of pending-version
 * detection, so it is testable without a network.
 *
 *   current    — normal: the manifest version is the registry's latest
 *   pending    — the manifest version is not published (a committed-but-unreleased bump,
 *                or a first release); it should be released as-is, not skipped over
 *   behind     — the registry has a newer version than the manifest; releasing anything
 *                from this tree would regress, so it is a preflight failure
 *   unknown    — the lookup failed or was skipped (--offline)
 */
export function registryStatus(manifestVersion, versions) {
  if (versions === null || !manifestVersion) return { state: 'unknown', latest: null }
  const latest =
    versions
      .filter((v) => parseSemver(v) && !parseSemver(v).prerelease)
      .sort(compareSemver)
      .at(-1) ?? null
  if (!versions.includes(manifestVersion)) {
    if (latest && compareSemver(latest, manifestVersion) > 0) return { state: 'behind', latest }
    return { state: 'pending', latest }
  }
  if (latest && compareSemver(latest, manifestVersion) > 0) return { state: 'behind', latest }
  return { state: 'current', latest }
}

/** Gather registry status for every npm publishable member. Offline: everything unknown. */
function gatherRegistry(members, offline) {
  const registry = new Map()
  for (const member of members) {
    if (member.ecosystem !== 'npm' || !member.publish || !member.name) {
      registry.set(member.id, { state: 'unknown', latest: null, versions: null })
      continue
    }
    const versions = offline ? null : publishedVersions(member.name)
    registry.set(member.id, { ...registryStatus(member.version, versions), versions })
  }
  return registry
}

// ─────────────────────────────────────────────────────────────────────────────
// Plan — release set, bumps, range rewrites
// ─────────────────────────────────────────────────────────────────────────────

export function rewriteRange(policy, currentRange, newVersion) {
  if (currentRange.startsWith('workspace:')) return null // the package manager rewrites these at publish
  if (policy === 'preserve') {
    const operator = /^[\^~]/.exec(currentRange)?.[0] ?? ''
    return `${operator}${newVersion}`
  }
  if (policy === 'caret') return `^${newVersion}`
  if (policy === 'tilde') return `~${newVersion}`
  return newVersion
}

export function rangeSatisfies(range, version) {
  if (range.startsWith('workspace:')) return true
  const operator = /^[\^~]/.exec(range)?.[0] ?? ''
  const base = parseSemver(range.replace(/^[\^~]/, ''))
  const v = parseSemver(version)
  if (!base || !v) return false
  if (operator === '^') return v.major === base.major && compareSemver(version, range.slice(1)) >= 0
  if (operator === '~')
    return v.major === base.major && v.minor === base.minor && v.patch >= base.patch
  return compareSemver(version, range) === 0
}

/**
 * Decide the release set and each member's bump.
 *
 * Seeding, in priority order per member:
 *   1. Registry `pending` — an unpublished manifest version is released **as-is**;
 *      the member joins the set even with zero new commits.
 *   2. Explicit request / --all / commits since the last release tag — `auto` when there
 *      are commits for release-kit to read, else a patch.
 * Cascade then raises "not releasing" to patch, transitively, through both order and
 * dev edges. A pending member reached by cascade stays as-is: its unpublished version
 * is already the release.
 *
 * The version each bump lands on is `resolveNext(member, bump)`'s answer — release-kit's
 * `next`, run in the package (see `kitNext`) — asked once per member. An `as-is` member's
 * version is its manifest's, and a member with no manifest version (Go) gets none here:
 * only release-kit can read it, from the tags, at its turn.
 */
export function planReleases({
  members,
  orderEdges,
  devEdges,
  changes,
  registry,
  requested,
  all,
  rangePolicy,
  resolveNext,
}) {
  const byId = new Map(members.map((m) => [m.id, m]))
  const bumps = new Map()
  const reasons = new Map()

  for (const member of members) {
    if (registry?.get(member.id)?.state === 'pending') {
      bumps.set(member.id, 'as-is')
      reasons.set(member.id, `${member.version} in manifest, not on the registry`)
    }
  }

  const seedIds = requested.length
    ? requested
    : members.filter((m) => (all ? true : changes.get(m.id)?.commits.length)).map((m) => m.id)
  for (const id of seedIds) {
    if (bumps.has(id)) continue // pending wins: the unpublished version is the release
    const change = changes.get(id)
    const messages = change?.commits ?? []
    bumps.set(id, messages.length ? 'auto' : 'patch')
    reasons.set(
      id,
      requested.length
        ? 'requested'
        : all
          ? '--all'
          : `${messages.length} commit${messages.length === 1 ? '' : 's'}`,
    )
  }

  const dependents = new Map(members.map((m) => [m.id, new Set()]))
  for (const [id, edges] of orderEdges) for (const e of edges) dependents.get(e.dep)?.add(id)
  for (const [id, edges] of devEdges) for (const e of edges) dependents.get(e.dep)?.add(id)

  const queue = [...bumps.keys()]
  while (queue.length) {
    const id = queue.shift()
    for (const dependent of dependents.get(id) ?? []) {
      if (!bumps.has(dependent)) {
        bumps.set(dependent, 'patch')
        reasons.set(dependent, `depends on ${id}`)
        queue.push(dependent)
      }
    }
  }

  const order = topoSort(orderEdges).filter((id) => bumps.has(id))
  const resolved = new Map(
    order.map((id) => {
      const member = byId.get(id)
      const bump = bumps.get(id)
      if (!member.version) return [id, { version: null, error: null }]
      if (bump === 'as-is') return [id, { version: member.version, error: null }]
      return [id, resolveNext(member, bump)]
    }),
  )
  return order.map((id) => {
    const member = byId.get(id)
    const { version: next, error } = resolved.get(id)
    const rewrites = (orderEdges.get(id) ?? [])
      .filter((edge) => bumps.has(edge.dep))
      .map((edge) => {
        const depNext = resolved.get(edge.dep).version
        return {
          dep: edge.dep,
          from: edge.range,
          to: depNext ? rewriteRange(rangePolicy, edge.range, depNext) : null,
        }
      })
      .filter((r) => r.to !== null || r.from.startsWith('workspace:'))
    return {
      id,
      member,
      bump: bumps.get(id),
      current: member.version,
      next,
      error,
      reason: reasons.get(id),
      rewrites,
    }
  })
}

// ─────────────────────────────────────────────────────────────────────────────
// Preflight — accumulate every failure, report once
// ─────────────────────────────────────────────────────────────────────────────

function preflight({
  members,
  plan,
  cycles,
  discoveryProblems,
  repoMemberCounts,
  changes,
  registry,
  offline,
  rootDir,
}) {
  const failures = [...discoveryProblems]
  const warnings = []
  if (offline)
    warnings.push(
      '--offline: registry checks skipped — pending versions, collisions and behind-registry states are not detected',
    )

  for (const cycle of cycles)
    failures.push(`dependency cycle: ${cycle.join(' → ')} — no release order exists`)

  const repos = new Map()
  for (const member of members) {
    if (member.repoDir && !repos.has(member.repoDir)) repos.set(member.repoDir, member)
  }
  const plannedRepoDirs = new Set(plan.map((item) => item.member.repoDir).filter(Boolean))

  for (const [repoDir, sample] of repos) {
    if (!plannedRepoDirs.has(repoDir)) continue
    const label = relative(rootDir, repoDir) || '.'
    const dirty = git(repoDir, ['status', '--porcelain'], { allowFailure: true })
    if (dirty) {
      const count = dirty.split('\n').length
      failures.push(
        `${label}: working tree not clean (${count} ${count === 1 ? 'entry' : 'entries'})`,
      )
    }
    const branch = git(repoDir, ['branch', '--show-current'], { allowFailure: true })
    if (sample.branch !== null) {
      if (!branch) failures.push(`${label}: detached HEAD`)
      else if (branch !== sample.branch)
        failures.push(`${label}: on branch "${branch}", releases run from "${sample.branch}"`)
    }
    const upstream = git(repoDir, ['rev-parse', '--abbrev-ref', '@{upstream}'], {
      allowFailure: true,
    })
    if (!upstream) {
      warnings.push(
        `${label}: no upstream tracking branch — cannot tell whether it is behind its remote`,
      )
    } else {
      const behind = git(repoDir, ['rev-list', '--count', `HEAD..${upstream}`], {
        allowFailure: true,
      })
      if (behind && +behind > 0)
        failures.push(`${label}: ${behind} commit(s) behind ${upstream} (as of the last fetch)`)
    }
  }

  for (const member of members) {
    const status = registry.get(member.id)
    if (status?.state === 'behind') {
      failures.push(
        `${member.id}: manifest says ${member.version} but the registry's latest is ${status.latest} — the tree is behind what was published; sync it before releasing`,
      )
    }
    if (
      !offline &&
      member.ecosystem === 'npm' &&
      member.publish &&
      status?.state === 'unknown' &&
      member.name
    ) {
      warnings.push(
        `${member.id}: registry lookup failed — pending/collision checks not performed for it`,
      )
    }
  }

  for (const item of plan) {
    const { member, next } = item
    // A member sharing its repository releases under --package, tagged `<name>@`; with no
    // name and no configured prefix release-kit would stop at this package's turn.
    if (packageScope(member) && !member.name && !member.tagPrefix) {
      failures.push(
        `${item.id}: uses --package but has no package name to tag with — set "tagPrefix" in its release.config.json`,
      )
    }
    // requireGreen refuses a HEAD CI has not passed. The train moves this member's HEAD
    // before its turn — its own deps commit, or an earlier member's release commit in the
    // same repository — so the refusal would come mid-train, after others released.
    const earlierInRepo = plan
      .slice(0, plan.indexOf(item))
      .some((other) => other.member.repoDir === member.repoDir)
    if (member.requireGreen && (item.rewrites.some((r) => r.to) || earlierInRepo)) {
      failures.push(
        `${item.id}: its release.config.json sets requireGreen, and the train commits to its repository before its turn — CI cannot have passed that commit; turn requireGreen off for train releases`,
      )
    }
    // Moving a range makes the lockfile that records it stale, and a frozen install in
    // that repository's CI then fails. The train refreshes it — with the tool that owns it.
    if (item.rewrites.some((r) => r.to)) {
      const lock = findLockfile(member)
      if (lock && !lock.tool) {
        failures.push(
          `${item.id}: ${lock.name} records the ranges the train rewrites, and the train cannot refresh it — use workspace: ranges or an npm/pnpm lockfile`,
        )
      } else if (lock && !toolAvailable(lock.tool)) {
        failures.push(
          `${item.id}: ${lock.name} has to be refreshed after its ranges move, and ${lock.tool} is not installed`,
        )
      }
    }
    // release-kit would not give this package a version — nothing it can release, or
    // nothing to bump from — and the train does not guess one in its place.
    if (item.error) {
      failures.push(`${item.id}: ${item.error}`)
      continue
    }
    if (!member.version) {
      warnings.push(
        `${item.id}: no manifest version (${member.ecosystem}); current version must come from its last release tag`,
      )
      continue
    }
    const change = changes.get(item.id)
    if (!change?.tag)
      warnings.push(
        `${item.id}: no release tag yet (cold start) — bump derived from the full history; consider seed-tags first`,
      )
    if (next) {
      const { prefix } = tagPatternFor(member, repoMemberCounts.get(member.repoDir) ?? 1)
      const nextTag = `${prefix}${next}`
      const existing = member.repoDir
        ? git(member.repoDir, ['tag', '--list', nextTag], { allowFailure: true })
        : ''
      if (existing && item.bump === 'as-is') {
        warnings.push(
          `${item.id}: tag ${nextTag} already exists — a failed publish; release-kit reuses it when it is at HEAD`,
        )
      } else if (existing) {
        failures.push(`${item.id}: tag ${nextTag} already exists`)
      }
      const status = registry.get(item.id)
      if (status?.versions?.includes(next) && item.bump !== 'as-is') {
        failures.push(`${item.id}: ${member.name}@${next} is already on the registry`)
      }
    }
    for (const rewrite of item.rewrites) {
      if (
        rewrite.to &&
        !rangeSatisfies(
          rewrite.to,
          plan.find((p) => p.id === rewrite.dep)?.next ??
            members.find((m) => m.id === rewrite.dep)?.version ??
            '',
        )
      ) {
        failures.push(
          `${item.id}: rewritten range ${rewrite.to} for ${rewrite.dep} does not match its planned version`,
        )
      }
    }
  }

  for (const member of members) {
    for (const [depName, range] of Object.entries(member.deps ?? {})) {
      if (range.startsWith('workspace:') && !members.some((m) => m.name === depName)) {
        failures.push(
          `${member.id}: workspace range for ${depName}, which is not a member of the train`,
        )
      }
    }
  }

  return { failures, warnings }
}

// ─────────────────────────────────────────────────────────────────────────────
// seed-tags — establish baseline release tags so change detection has a floor
// ─────────────────────────────────────────────────────────────────────────────

/**
 * For each member: tag the manifest version at the owning repo's HEAD, then push the tag.
 * Refuses per member, without touching it, when
 *   - the manifest version is not on the registry — the baseline would claim a release
 *     that never happened (pending versions are released by the train, not seeded), or
 *   - the manifest file itself has uncommitted changes — the version on disk may not be
 *     the version at HEAD, so the tag would point at the wrong commit, or
 *   - there is no manifest version at all (go, tag-only projects) — seed by hand.
 * Under --offline the registry cannot vouch for npm members, so npm members are skipped;
 * tags that are created are not pushed. --dry-run prints every action and does nothing.
 */
function seedTags({ members, repoMemberCounts, registry, dryRun, offline }) {
  const results = []
  for (const member of members) {
    const { id, repoDir, version } = member
    if (!repoDir) {
      results.push({ id, action: 'skip', detail: 'no owning git repository' })
      continue
    }
    if (!version) {
      results.push({
        id,
        action: 'skip',
        detail: `no manifest version (${member.ecosystem}) — seed by hand if the registry has releases`,
      })
      continue
    }
    const { prefix } = tagPatternFor(member, repoMemberCounts.get(repoDir) ?? 1)
    const tag = `${prefix}${version}`
    if (git(repoDir, ['tag', '--list', tag], { allowFailure: true })) {
      results.push({ id, action: 'ok', detail: `${tag} already exists` })
      continue
    }
    if (member.ecosystem === 'npm' && member.publish) {
      const status = registry.get(id)
      if (status?.state === 'pending') {
        results.push({
          id,
          action: 'refuse',
          detail: `${version} is not on the registry — a pending version is released by the train, not seeded`,
        })
        continue
      }
      if (status?.state === 'behind') {
        results.push({
          id,
          action: 'refuse',
          detail: `manifest ${version} is behind the registry (${status.latest}) — sync the tree first`,
        })
        continue
      }
      if (status?.state === 'unknown') {
        results.push({
          id,
          action: 'skip',
          detail: offline
            ? 'registry unverifiable under --offline'
            : 'registry lookup failed — cannot verify the version was released',
        })
        continue
      }
    }
    const manifestDirty = git(
      repoDir,
      [
        'status',
        '--porcelain',
        '--',
        join(member.repoRelPath === '.' ? '' : member.repoRelPath, member.manifestFile),
      ],
      {
        allowFailure: true,
      },
    )
    if (manifestDirty) {
      results.push({
        id,
        action: 'refuse',
        detail: `${member.manifestFile} has uncommitted changes — the version on disk may not match HEAD`,
      })
      continue
    }
    if (dryRun) {
      results.push({
        id,
        action: 'would-tag',
        detail: `${tag} at HEAD${offline ? '' : ', then push'}`,
      })
      continue
    }
    const tagged = git(
      repoDir,
      [
        'tag',
        '-a',
        tag,
        '-m',
        `Baseline for ${member.name ?? id} ${version} (seeded by release-train)`,
      ],
      { allowFailure: true },
    )
    if (tagged === null) {
      results.push({ id, action: 'error', detail: `git tag ${tag} failed` })
      continue
    }
    if (offline) {
      results.push({ id, action: 'tagged', detail: `${tag} created, not pushed (--offline)` })
      continue
    }
    const pushed = git(
      repoDir,
      ['push', '--no-follow-tags', 'origin', `refs/tags/${tag}:refs/tags/${tag}`],
      { allowFailure: true },
    )
    results.push(
      pushed === null
        ? { id, action: 'tagged', detail: `${tag} created; push failed — push it manually` }
        : { id, action: 'tagged', detail: `${tag} created and pushed` },
    )
  }
  return results
}

// ─────────────────────────────────────────────────────────────────────────────
// Train summary — deterministic report
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Markdown report of the whole train: every package with its version movement and why,
 * plus the dependency ripple — which changes pulled which dependents in. Deterministic
 * and buildable from the plan alone; per-package release notes stay per-package
 * (release-kit owns those). `mode` says whether the rows were planned or released.
 */
export function buildSummary(plan, { workspace, date, mode = 'planned' }) {
  const lines = [
    `# Release train — ${workspace}`,
    '',
    `_${date} · ${plan.length} package${plan.length === 1 ? '' : 's'} ${mode}, in dependency order_`,
    '',
  ]
  if (plan.length === 0) {
    lines.push(
      'Nothing to release: no member had commits since its last release tag or a pending unpublished version.',
    )
    return `${lines.join('\n')}\n`
  }
  lines.push('| # | Package | Version | Bump | Why |', '|---|---------|---------|------|-----|')
  for (const [index, item] of plan.entries()) {
    const version =
      item.bump === 'as-is'
        ? `${item.current} (as-is)`
        : item.current
          ? `${item.current} → ${item.next}`
          : '(from tag)'
    lines.push(`| ${index + 1} | ${item.id} | ${version} | ${item.bump} | ${item.reason} |`)
  }

  // Ripple: cascade reasons carry a parent pointer ("depends on <id>") — render each
  // seed with the transitive dependents it pulled in.
  const children = new Map()
  for (const item of plan) {
    const parent = /^depends on (.+)$/.exec(item.reason)?.[1]
    if (parent) {
      if (!children.has(parent)) children.set(parent, [])
      children.get(parent).push(item.id)
    }
  }
  const seeds = plan.filter((item) => !item.reason.startsWith('depends on '))
  const rippleLines = []
  const renderRipple = (id, depth) => {
    for (const child of children.get(id) ?? []) {
      rippleLines.push(`${'  '.repeat(depth)}- ${child}`)
      renderRipple(child, depth + 1)
    }
  }
  for (const seed of seeds) {
    if (!children.has(seed.id)) continue
    rippleLines.push(`- **${seed.id}** (${seed.reason}) pulled in:`)
    renderRipple(seed.id, 1)
  }
  if (rippleLines.length) lines.push('', '## Dependency ripple', '', ...rippleLines)

  const rewriteCount = plan.reduce((sum, item) => sum + item.rewrites.filter((r) => r.to).length, 0)
  if (rewriteCount)
    lines.push(
      '',
      `${rewriteCount} internal dependency range${rewriteCount === 1 ? '' : 's'} updated across the train.`,
    )
  return `${lines.join('\n')}\n`
}

// ─────────────────────────────────────────────────────────────────────────────
// Execute — release-kit once per package, dependencies first
// ─────────────────────────────────────────────────────────────────────────────

/**
 * The release-kit shipped beside this file. Not the one on PATH and not a copy vendored in
 * each package: a train is one release, and one release-kit version runs all of it.
 */
const RELEASE_KIT = join(dirname(fileURLToPath(import.meta.url)), 'release.mjs')

/**
 * The version release-kit would release from this package for `bump` — `release-kit next
 * <bump>` run in its directory, so the plan shows what the release will do rather than
 * what a copy of its inference guesses. `next` prints the version alone on stdout and
 * narrates on stderr; a refusal (no releasable commits, no version to bump from) comes
 * back as the error, for preflight to report against the package.
 *
 * @returns {{ version: string | null, error: string | null }}
 */
function kitNext(member, bump) {
  const args = ['next', bump]
  if (packageScope(member)) args.push('--package')
  const run = spawnSync(process.execPath, [RELEASE_KIT, ...args], {
    cwd: member.dir,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  if (run.status === 0) return { version: run.stdout.trim(), error: null }
  const stderr = (run.stderr ?? '').trim()
  const reason = /RELEASE ABORTED — ([\s\S]*)$/.exec(stderr)?.[1] ?? stderr.split('\n').at(-1)
  return { version: null, error: `release-kit next ${bump} refused: ${reason.trim()}` }
}

const DEPENDENCY_MAPS = ['dependencies', 'peerDependencies', 'optionalDependencies']

/**
 * Lockfiles that record dependency ranges, nearest first, with the command that brings one
 * back into step with its manifest. `tool: null` is a lockfile the train will not guess a
 * refresh for; preflight refuses it rather than committing it stale.
 */
const LOCKFILES = [
  {
    name: 'pnpm-lock.yaml',
    tool: 'pnpm',
    args: ['install', '--lockfile-only', '--ignore-scripts'],
  },
  {
    name: 'package-lock.json',
    tool: 'npm',
    args: ['install', '--package-lock-only', '--ignore-scripts'],
  },
  {
    name: 'npm-shrinkwrap.json',
    tool: 'npm',
    args: ['install', '--package-lock-only', '--ignore-scripts'],
  },
  { name: 'yarn.lock', tool: null },
  { name: 'bun.lock', tool: null },
  { name: 'bun.lockb', tool: null },
]

/** The lockfile governing a member: in its directory, or up to its repository root (a workspace). */
function findLockfile(member) {
  let { dir } = member
  for (;;) {
    const lock = LOCKFILES.find(({ name }) => existsSync(join(dir, name)))
    if (lock) return { ...lock, dir, path: join(dir, lock.name) }
    if (!member.repoDir || dir === member.repoDir || dir === dirname(dir)) return null
    dir = dirname(dir)
  }
}

function toolAvailable(tool) {
  return spawnSync(tool, ['--version'], { stdio: 'ignore', timeout: 20_000 }).status === 0
}

/**
 * A package.json with its internal ranges moved to the versions the train is releasing.
 * Every map that names the dependency is rewritten from its own current range, and
 * `workspace:` ranges are left to the package manager. Returns null when nothing changes —
 * the rewrite of a resumed train is already committed.
 *
 * @param {string} text  the manifest as read
 * @param {Map<string, string>} targets  dependency name → the version it releases
 * @param {string} policy  rangePolicy
 * @returns {{ text: string, changed: string[] } | null}
 */
export function rewriteManifest(text, targets, policy) {
  const manifest = JSON.parse(text)
  const changed = new Set()
  for (const key of DEPENDENCY_MAPS) {
    for (const [name, version] of targets) {
      const current = manifest[key]?.[name]
      if (current === undefined) continue
      const next = rewriteRange(policy, current, version)
      if (next === null || next === current) continue
      manifest[key][name] = next
      changed.add(`${name} ${next}`)
    }
  }
  if (!changed.size) return null
  const indent = /^\{\r?\n([ \t]+)"/.exec(text)?.[1] ?? '  '
  return { text: `${JSON.stringify(manifest, null, indent)}\n`, changed: [...changed] }
}

/**
 * The release-kit command line for one plan item. The version is always passed explicitly
 * — release-kit then releases exactly what the plan printed — except for a package with no
 * manifest version (Go), whose version only release-kit can read, from its tags.
 */
export function releaseArgs(item, { noAssistant = false } = {}) {
  const args = [item.next ?? 'auto', '--yes']
  // One member of several in its repository: release the directory, not the repository.
  if (packageScope(item.member)) args.push('--package')
  // `publish: false` in the train config: versioned, tagged and released, never published.
  if (!item.member.publish) args.push('--skip', 'publish')
  // `--assistant none` is the one assistant value forwarded: a whole-train kill switch.
  // Forcing a drafting tool onto packages that did not opt in stays impossible.
  if (noAssistant) args.push('--assistant', 'none')
  return args
}

const sleep = (seconds) =>
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, seconds * 1000)

/**
 * Poll until `name@version` is on the registry. A dependent released before its dependency
 * is visible fails its own install or publish, and registries replicate with a lag.
 */
function waitForRegistry(name, version, { timeout, interval }) {
  const deadline = Date.now() + timeout * 1000
  for (;;) {
    const found = spawnSync('npm', ['view', `${name}@${version}`, 'version'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 20_000,
    })
    if (found.status === 0) return true
    if (Date.now() + interval * 1000 > deadline) return false
    sleep(interval)
  }
}

// A shipped dependency leaves no commits to seed a second plan. Retain the
// reviewed versions and edges locally until every worker has returned success.
export function resumePlan(saved, members, registry) {
  const remaining = []
  for (const [index, item] of saved.items.entries()) {
    const member = members.find((m) => m.id === item.id)
    if (!member || ![item.current, item.next].includes(member.version))
      fail(`unexpected version for ${item.id} in interrupted train`)
    const published = member.ecosystem === 'npm' && member.publish && member.name
    const versions = registry.get(item.id)?.versions
    if (published && !versions) fail(`cannot verify registry for ${item.id} — retry online`)
    if (index < saved.completed) {
      if (member.version !== item.next || (published && !versions.includes(item.next)))
        fail(`waiting for ${item.id}@${item.next} — verify the previous release before retrying`)
      continue
    }
    const rewrites = item.rewrites.filter(({ dep, from, to }) => {
      const name = members.find((m) => m.id === dep)?.name
      const range = member.deps?.[name]
      if (range !== from && range !== to)
        fail(`${item.id}: dependency ${dep} changed since confirmation`)
      return range !== to
    })
    if (!item.next)
      fail(`${item.id}: reconcile the tag-only release manually before clearing the plan`)
    remaining.push({
      ...item,
      member,
      rewrites,
      current: member.version,
      bump: member.version === item.next ? 'as-is' : item.bump,
      reason: 'interrupted train',
    })
  }
  return remaining
}

function saveProgress(path, state) {
  writeFileSync(`${path}.tmp`, JSON.stringify(state), { mode: 0o600 })
  renameSync(`${path}.tmp`, path)
}

/**
 * Release the plan, in order. Each package: move its internal ranges onto the versions
 * just released and commit that, run release-kit, then — when a later package depends on
 * it — wait for the registry to show it. The first failure stops the train; everything
 * before it is fully released, and a re-run resumes (see TRAIN.md, Failure and resume).
 *
 * @returns {{ released: string[], failed: string | null, reason: string | null }}
 */
function executePlan(
  plan,
  { members, record, saved, rangePolicy, registryWait, noAssistant, env = process.env },
) {
  const released = []
  const nextById = new Map(saved.items.map((item) => [item.id, item.next]))
  const stop = (item, reason) => ({ released, failed: item.id, reason })

  for (const [index, item] of plan.entries()) {
    const { member } = item
    console.log(`\n━━ ${index + 1}/${plan.length} ${item.id} ${item.next ?? '(version from tag)'}`)

    const targets = new Map(
      item.rewrites
        .filter((r) => r.to)
        .map((r) => [members.find((m) => m.id === r.dep).name, nextById.get(r.dep)]),
    )
    if (targets.size) {
      const manifestPath = join(member.dir, member.manifestFile)
      const rewritten = rewriteManifest(readFileSync(manifestPath, 'utf8'), targets, rangePolicy)
      if (rewritten) {
        writeFileSync(manifestPath, rewritten.text)
        const paths = [member.manifestFile]
        const lock = findLockfile(member)
        if (lock?.tool) {
          // pnpm looks for its workspace by walking up past the repository, and a meta-
          // workspace root may carry a pnpm-workspace.yaml of its own. A lockfile with no
          // workspace file beside it is standalone: refresh that one, not a parent's.
          const args =
            lock.tool === 'pnpm' && !existsSync(join(lock.dir, 'pnpm-workspace.yaml'))
              ? [...lock.args, '--ignore-workspace']
              : lock.args
          const refresh = spawnSync(lock.tool, args, {
            cwd: lock.dir,
            env,
            encoding: 'utf8',
            stdio: ['ignore', 'pipe', 'pipe'],
          })
          if (refresh.status !== 0) {
            process.stderr.write(`${refresh.stdout}${refresh.stderr}`)
            git(member.dir, ['checkout', '--', member.manifestFile], { allowFailure: true })
            return stop(item, `\`${lock.tool} ${args.join(' ')}\` failed refreshing ${lock.name}`)
          }
          paths.push(relative(member.dir, lock.path))
        }
        const subject = `chore(deps): move ${rewritten.changed.join(', ')}`
        const committed =
          git(member.dir, ['add', '--', ...paths], { allowFailure: true }) !== null &&
          git(member.dir, ['commit', '-m', subject, '--', ...paths], {
            allowFailure: true,
          }) !== null
        if (!committed)
          return stop(item, `could not commit the range rewrite in ${member.manifestFile}`)
        record()
        console.log(`  ${subject}`)
      }
    }

    const run = spawnSync(process.execPath, [RELEASE_KIT, ...releaseArgs(item, { noAssistant })], {
      cwd: member.dir,
      env,
      stdio: 'inherit',
    })
    if (run.status !== 0) return stop(item, `release-kit exited with ${run.status ?? run.signal}`)
    released.push(item.id)
    saved.completed++
    record()

    const awaited = plan
      .slice(index + 1)
      .some((later) => later.rewrites.some((r) => r.dep === item.id))
    if (awaited && member.ecosystem === 'npm' && member.publish && member.name && item.next) {
      console.log(`  waiting for ${member.name}@${item.next} on the registry…`)
      if (!waitForRegistry(member.name, item.next, registryWait)) {
        return stop(
          item,
          `${member.name}@${item.next} was released but is not on the registry after ${registryWait.timeout}s`,
        )
      }
    }
  }
  return { released, failed: null, reason: null }
}

function printExecution(plan, { released, failed, reason }) {
  if (!failed) {
    console.log(
      `\nTrain released — ${released.length} package${released.length === 1 ? '' : 's'}: ${released.join(', ')}`,
    )
    return
  }
  const notStarted = plan
    .map((item) => item.id)
    .filter((id) => id !== failed && !released.includes(id))
  console.log(`\nTRAIN STOPPED at ${failed}: ${reason}`)
  if (released.length) console.log(`  released:    ${released.join(', ')}`)
  console.log(`  stopped:     ${failed}`)
  if (notStarted.length) console.log(`  not started: ${notStarted.join(', ')}`)
  console.log(
    '\n  Fix the cause and run the same command again: released packages are skipped, and the\n' +
      `  one that stopped is finished by release-kit from wherever it got to.`,
  )
}

// ─────────────────────────────────────────────────────────────────────────────
// Output
// ─────────────────────────────────────────────────────────────────────────────

function printGraph(members, orderEdges, order) {
  console.log(`train graph — ${members.length} members\n`)
  for (const id of order) {
    const edges = orderEdges.get(id) ?? []
    const deps = edges.map((e) => `${e.dep} (${e.range})`).join(', ')
    console.log(`  ${id}  ←  ${deps || '(no internal deps)'}`)
  }
  console.log('\nTopological order (dependencies first):')
  console.log(`  ${order.join(' → ')}`)
}

function printPlan(plan, { failures, warnings }) {
  if (plan.length === 0) {
    console.log(
      'Nothing to release: no member has commits since its last release tag or a pending unpublished version.',
    )
  } else {
    console.log(`Release plan — ${plan.length} package${plan.length === 1 ? '' : 's'}, in order:\n`)
    for (const [index, item] of plan.entries()) {
      const versionText =
        item.bump === 'as-is'
          ? `${item.current} (as-is)`
          : item.current
            ? `${item.current} → ${item.next}`
            : `(${item.member.ecosystem}: version from tag)`
      console.log(
        `  ${String(index + 1).padStart(2)}. ${item.id.padEnd(24)} ${item.bump.padEnd(6)} ${versionText.padEnd(20)} ${item.reason}`,
      )
      for (const rewrite of item.rewrites) {
        const target = rewrite.from.startsWith('workspace:')
          ? `${rewrite.from} (rewritten at publish)`
          : `${rewrite.from} → ${rewrite.to}`
        console.log(`        deps: ${rewrite.dep} ${target}`)
      }
    }
  }
  if (warnings.length) {
    console.log(`\nWarnings (${warnings.length}):`)
    for (const warning of warnings) console.log(`  warn  ${warning}`)
  }
  if (failures.length) {
    console.log(
      `\nPreflight failures (${failures.length}) — nothing would mutate until every one is fixed:`,
    )
    for (const failure of failures) console.log(`  FAIL  ${failure}`)
  } else {
    console.log('\nPreflight: ok')
  }
}

function printSeedResults(results, dryRun) {
  console.log(`seed-tags${dryRun ? ' (dry run)' : ''} — ${results.length} members\n`)
  for (const r of results) console.log(`  ${r.action.padEnd(10)} ${r.id.padEnd(24)} ${r.detail}`)
  const refusedOrErrored = results.filter(
    (r) => r.action === 'refuse' || r.action === 'error',
  ).length
  if (refusedOrErrored)
    console.log(`\n${refusedOrErrored} member(s) refused or failed — see above.`)
}

const HELP = `release-train — release interdependent packages in dependency order

  train                     plan, preflight, confirm, then release everything that changed
  train --yes               the same without the confirmation prompt (required without a terminal)
  train --dry-run           plan + whole-train preflight, execute nothing
  train --all               every member, not just the changed ones
  train <id>...             these packages and their dependents
  train graph               print the derived dependency graph and topo order
  train seed-tags           create baseline tags (add --dry-run to preview)
  train --summary <path>    write the train summary (markdown) here; overrides summaryFile
  train --assistant none    forward the kill switch to every release-kit run (the only value)
  train --offline           skip the train's own registry lookups and tag pushes; dry runs only
  train --config <path>     config file (default ./train.config.json)
`

// ─────────────────────────────────────────────────────────────────────────────
// Main
// ─────────────────────────────────────────────────────────────────────────────

async function main() {
  const args = parseArgs(process.argv.slice(2))
  if (args.help) {
    console.log(HELP)
    return
  }
  const configPath = args.configPath ?? join(process.cwd(), 'train.config.json')
  const config = loadConfig(configPath)
  const rootDir = dirname(resolve(configPath))
  const { members, problems } = discover(rootDir, config)
  const { orderEdges, devEdges } = buildGraph(members)
  const cycles = findCycles(orderEdges)
  const order = topoSort(orderEdges)

  if (args.command === 'graph') {
    printGraph(members, orderEdges, order)
    if (cycles.length) for (const cycle of cycles) console.log(`\nCYCLE: ${cycle.join(' → ')}`)
    if (problems.length) for (const problem of problems) console.log(`warn  ${problem}`)
    process.exitCode = cycles.length || problems.length ? 1 : 0
    return
  }

  const repoMemberCounts = new Map()
  for (const member of members) {
    if (member.repoDir)
      repoMemberCounts.set(member.repoDir, (repoMemberCounts.get(member.repoDir) ?? 0) + 1)
  }
  for (const member of members) member.sharesRepo = (repoMemberCounts.get(member.repoDir) ?? 0) > 1
  for (const member of members) {
    if (!member.repoDir || member.tagPrefix !== null || !packageScope(member)) continue
    if (!member.name) problems.push(`${member.id}: set tagPrefix for a nameless package`)
    if (
      !member.sharesRepo &&
      member.version &&
      !lastReleaseTag(member, 1) &&
      git(member.repoDir, ['tag', '--list', `v${member.version}`])
    )
      problems.push(
        `${member.id}: v${member.version} exists. Set tagPrefix explicitly to confirm the nested package's tag scheme.`,
      )
  }
  const registry = gatherRegistry(members, args.offline)

  if (args.command === 'seed-tags') {
    if (problems.length) fail(problems.join('\n'))
    const results = seedTags({
      members,
      repoMemberCounts,
      registry,
      dryRun: args.dryRun,
      offline: args.offline,
    })
    printSeedResults(results, args.dryRun)
    process.exitCode = results.some((r) => r.action === 'error') ? 1 : 0
    return
  }

  const changes = new Map()
  for (const member of members) {
    if (!member.repoDir) continue
    const last = lastReleaseTag(member, repoMemberCounts.get(member.repoDir))
    changes.set(member.id, { tag: last?.tag ?? null, commits: commitsSince(member, last?.tag) })
  }

  for (const id of args.ids)
    if (!members.some((m) => m.id === id)) fail(`unknown package id "${id}" — see train graph`)

  const owner = members.find((m) => m.repoDir)
  const key = createHash('sha256').update(resolve(configPath)).digest('hex').slice(0, 16)
  const checkpoint =
    owner &&
    join(git(owner.repoDir, ['rev-parse', '--absolute-git-dir']), `release-train-${key}.json`)
  const identity = JSON.stringify([
    config,
    args.ids,
    args.all,
    members.map((m) => [m.id, m.name, m.repoDir, m.tagPrefix, m.branch]),
  ])
  const heads = () =>
    Object.fromEntries(
      members
        .filter((m) => m.repoDir)
        .map((m) => [m.id, git(m.repoDir, ['rev-parse', 'HEAD'], { allowFailure: true })]),
    )
  const reviewedHeads = heads()
  const prior = checkpoint && existsSync(checkpoint) ? readJson(checkpoint) : null
  if (prior) {
    console.log(`Interrupted train: ${checkpoint}`)
    if (prior.identity !== identity)
      fail('configuration or selection changed — retry the original train command')
  }
  const plan = prior
    ? resumePlan(prior, members, registry)
    : planReleases({
        members,
        orderEdges,
        devEdges,
        changes,
        registry,
        requested: args.ids,
        all: args.all,
        rangePolicy: config.rangePolicy,
        resolveNext: kitNext,
      })
  if (prior) {
    for (const member of members) {
      const head = reviewedHeads[member.id]
      if (prior.heads[member.id] === head) continue
      const active = prior.items[prior.completed]
      const worker = members.find((m) => m.id === active?.id)
      const tag =
        worker && tagPatternFor(worker, repoMemberCounts.get(worker.repoDir)).prefix + active.next
      if (
        worker?.repoDir !== member.repoDir ||
        worker.version !== active.next ||
        git(member.repoDir, ['rev-parse', '--verify', `refs/tags/${tag}^{commit}`], {
          allowFailure: true,
        }) !== head
      )
        fail(`HEAD changed in ${member.path} — reconcile the interrupted train before continuing`)
    }
  }
  const result = preflight({
    members,
    plan,
    cycles,
    discoveryProblems: problems,
    repoMemberCounts,
    changes,
    registry,
    offline: args.offline,
    rootDir,
  })
  printPlan(plan, result)

  let execution = null
  if (!args.dryRun && !result.failures.length && prior && !plan.length) {
    if (existsSync(`${checkpoint}.lock`)) fail('another train is still executing')
    unlinkSync(checkpoint)
  }
  if (!args.dryRun && !result.failures.length && plan.length) {
    if (!args.yes) {
      if (!process.stdin.isTTY)
        fail('no terminal to confirm on — pass --yes to release the plan above')
      const readline = createInterface({ input: process.stdin, output: process.stdout })
      const answer = await readline.question(
        `\nRelease ${plan.length} package${plan.length === 1 ? '' : 's'} in this order? [y/N] `,
      )
      readline.close()
      if (!/^y(es)?$/i.test(answer.trim())) fail('aborted — nothing was released')
    }
    const saved = prior ?? {
      identity,
      completed: 0,
      items: plan.map(({ member: _member, ...item }) => item),
    }
    const record = () => {
      saved.heads = heads()
      saveProgress(checkpoint, saved)
    }
    const lock = `${checkpoint}.lock`
    writeFileSync(lock, String(process.pid), { flag: 'wx' })
    try {
      if (
        JSON.stringify(reviewedHeads) !== JSON.stringify(heads()) ||
        existsSync(checkpoint) !== !!prior ||
        (prior && readJson(checkpoint).completed !== prior.completed)
      )
        throw new Error('train progress changed — re-run preflight')
      record()
      execution = executePlan(plan, {
        record,
        members,
        saved,
        rangePolicy: config.rangePolicy,
        registryWait: config.registryWait,
        noAssistant: args.noAssistant,
      })
      if (!execution.failed) unlinkSync(checkpoint)
    } finally {
      unlinkSync(lock)
    }
    printExecution(plan, execution)
  }

  // Train summary: deterministic, built from the plan alone.
  const summaryPath = args.summaryPath ?? config.summaryFile
  if (summaryPath) {
    const date = new Date().toISOString().slice(0, 10)
    const shipped = execution ? plan.filter((item) => execution.released.includes(item.id)) : plan
    const summary = buildSummary(shipped, {
      workspace: basename(rootDir),
      date,
      mode: execution ? 'released' : args.dryRun ? 'planned (dry run)' : 'planned, not released',
    })
    writeFileSync(resolve(rootDir, summaryPath), summary)
    console.log(`\nTrain summary written to ${summaryPath}`)
  }

  process.exitCode = result.failures.length || execution?.failed ? 1 : 0
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main()
