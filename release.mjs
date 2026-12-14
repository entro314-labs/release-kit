#!/usr/bin/env node
/**
 * Drop-in atomic release for any JS/TS/Node project.
 *
 * Version bump → changelog roll → commit → annotated tag → push → registry publish →
 * GitHub release. It imports nothing but `node:*`, which is why the same file works
 * installed as a package, run through `npx`, or vendored into a project's `scripts/`.
 *
 *   pnpm add -D @entro314labs/release-kit    then "release": "release-kit"
 *   npx @entro314labs/release-kit            no install
 *   npx @entro314labs/release-kit --sync .   vendor it as scripts/release.mjs
 *
 *   release-kit                               release the version already in package.json
 *   release-kit 2.3.0                         release an explicit version
 *   release-kit minor                         bump from the current version
 *   release-kit prerelease --preid beta
 *   release-kit --dry-run                     print every step, execute nothing
 *   release-kit --help                        full flag list
 *
 * Two properties shape the design:
 *
 *  - Preflight accumulates. Every check runs and every failure is reported before it
 *    aborts once with the whole list, rather than stopping at the first problem.
 *  - Every step is idempotent. A run interrupted partway through (a publish timeout, a
 *    network failure) can be re-run: an already-written version, an existing tag at HEAD,
 *    an already-published version and an existing release are each detected and skipped.
 *    There is no cleanup step and no --resume flag. `auto` re-run that way finishes the
 *    unpublished release rather than reporting nothing to do, and once history has moved
 *    on past it, the version that does ship carries its commits — a tag is not a release,
 *    and work that never reached a registry is still unreleased.
 *
 * Configuration is optional. Defaults are the conventions (package.json version,
 * CHANGELOG.md, main branch, `v` tag prefix, npm publish); a release.config.json beside
 * package.json overrides only what differs. See CONFIG below.
 */

import { execFileSync, execSync } from 'node:child_process'
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { basename, dirname, join, relative, resolve, sep } from 'node:path'
import { createInterface } from 'node:readline/promises'
import { fileURLToPath } from 'node:url'

// ─────────────────────────────────────────────────────────────────────────────
// CONFIG
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Defaults, overridden per-key by release.config.json.
 *
 * Command and message strings expand four tokens: %v version, %t tag, %n package name,
 * %d npm dist-tag.
 *
 *   tagPrefix       string   prepended to the version to form the tag
 *   branch          string   the only branch a release may run from; null to allow any
 *   remote          string   git remote to push to
 *   changelog       string   changelog path; null to disable changelog handling
 *   versionFile     string|object|null  where the project's version lives. Detected from
 *                            the repository when unset; null when it versions by tag alone
 *   versionFiles    array    further files whose version is kept in sync; each is a path
 *                            or { path, pattern }. Written even where versionFile is null,
 *                            which is how a language with no version of its own — a Go
 *                            module — keeps one in source. When neither this nor
 *                            versionFile is configured, a second root manifest and a
 *                            conventional version constant already on the same version are
 *                            detected and kept in step
 *   publish         string|string[]  publish command, or several for a project that
 *                            releases to more than one registry. Detected from the version
 *                            sources when unset, and only where unambiguous; null to
 *                            publish nothing
 *   commitMessage   string   release commit subject
 *   releaseTitle    string   GitHub release title
 *   assets          string[] files attached to the GitHub release
 *   notesFile       string   write the resolved release notes here, for a build tool that
 *                            takes them as a file (goreleaser --release-notes, and similar)
 *   notes           string   where release notes come from: "auto" tries the changelog,
 *                            then an assistant, then the commits; or force one of
 *                            changelog / assistant / commits / github
 *   hiddenTypes     string[] commit types to leave out of the notes; empty means report all
 *   ignoreCommits   string[] regexes for commits that are bookkeeping rather than change:
 *                            release commits, merges, work-in-progress, autosquash markers
 *   versioning      string   how `auto` derives a bump: "conventional", or
 *                            always-patch / always-minor / always-major to never infer
 *   verify          string   command run during preflight — a project's own gate (tests,
 *                            build). Non-zero aborts before anything mutates, instead of a
 *                            prepublishOnly hook failing after the commit, tag and push
 *   requireGreen    boolean  refuse to release a HEAD that GitHub does not report green:
 *                            pushed, every check run and commit status finished, none of
 *                            them failed. See `checkHeadIsGreen`
 *   assistant       string|object  drafting CLI for commit messages and notes. A key of
 *                            ASSISTANTS, "auto" for the first available, or null. The
 *                            object form { tool, model, effort } also pins which model and
 *                            reasoning effort that CLI is invoked with.
 */
/**
 * The release pipeline, in the only order that is safe to run it. `steps` selects which of
 * these execute; it never reorders them — publishing before tagging, or pushing before
 * committing, is a mistake the tool should not let you express.
 *
 *   commit     commit a dirty working tree (opt-in; touches work that predates the release)
 *   version    write the version into the version source and versionFiles
 *   changelog  roll [Unreleased] into the version, or add drafted notes
 *   tag        annotated git tag carrying the release notes
 *   push       push the branch and the tag together
 *   publish    run the configured publish command(s), in order
 *   release    create the GitHub release
 *
 * `version` and `changelog` write files; those writes are persisted by a release commit
 * made automatically when either step runs.
 */
const STEPS = ['commit', 'version', 'changelog', 'tag', 'push', 'publish', 'release']

/**
 * All seven. `commit` no-ops on a clean tree; on a dirty tree it stages everything and
 * commits it, with a drafted message when an assistant is configured and a generated
 * `chore:` message naming the files otherwise. Opt out with `--skip commit` or a `steps`
 * config, which restores the refusal on a dirty tree.
 */
const DEFAULT_STEPS = [...STEPS]

const DEFAULTS = {
  steps: DEFAULT_STEPS,
  tagPrefix: 'v',
  branch: 'main',
  remote: 'origin',
  changelog: 'CHANGELOG.md',
  versionFile: undefined,
  versionFiles: [],
  publish: undefined,
  commitMessage: 'chore(release): %t',
  releaseTitle: '%t',
  assets: [],
  assistant: null,
  notesFile: null,
  versioning: 'conventional',
  notes: 'auto',
  hiddenTypes: [],
  ignoreCommits: [
    '^chore\\(release\\)',
    '^Merge (branch|pull request|remote)',
    '^wip\\b',
    '^(fixup|squash)!',
  ],
  verify: null,
  requireGreen: false,
  hooks: {},
}

/**
 * The points a project can hang its own commands on, in the order they run.
 *
 * `verify` already covers the one gate that matters most — the project's own tests, run
 * during preflight before anything mutates. What it cannot express is work that has to
 * happen *between* the release's own steps: regenerating a file derived from the version,
 * building an artefact the publish command expects to find, telling something downstream
 * that a release landed.
 *
 * They are command lines rather than callbacks because the config is JSON, and they take
 * the same `%v` `%t` `%n` `%d` tokens the publish command does. A non-zero exit aborts the
 * release exactly where it happened, which is the point of running them there.
 */
const HOOKS = ['beforeVersion', 'afterVersion', 'beforePublish', 'afterPublish', 'afterRelease']

/**
 * Prerelease identifiers that map to their own npm dist-tag. An identifier outside this
 * set has no safe home, so `distTagFor` refuses rather than letting a prerelease fall
 * through to `latest` and clobber the stable line.
 */
const KNOWN_CHANNELS = new Set(['alpha', 'beta', 'canary', 'next', 'nightly', 'rc'])

/**
 * How this script was invoked, so --help prints a command that actually works: the bin
 * name when it is installed as a package, `node <path>` when it is vendored as a file.
 */
const INVOCATION = process.argv[1]?.includes(`${sep}node_modules${sep}`)
  ? 'release-kit'
  : `node ${relative(process.cwd(), process.argv[1] ?? 'release.mjs') || 'release.mjs'}`

const USAGE = `
release-kit — tag, publish, and release a JS/TS/Node project.

  ${INVOCATION} [<version>|<bump>] [flags]

Target (optional; defaults to the version already in package.json):
  <x.y.z>              release this exact version
  auto                 infer the bump from the commits since the last tag
  patch minor major    bump from the current version
  prepatch preminor premajor prerelease
                       prerelease bump; needs --preid unless it can be inferred

Steps, in the fixed order they run. All seven run by default; "commit" no-ops on a
clean tree:
  ${STEPS.join('  ')}

Subcommands (they check, print or copy, and never start a release):
  next [<version>|<bump>]
                       print the version that target would release, and stop.
                       Only the version reaches stdout, so it substitutes:
                       VERSION=$(release-kit next auto)
  lint-commits [<range>]
                       check commit subjects against Conventional Commits
                       (default range: since the last tag)
  lint-commits --subject <text>
                       check one subject — a pull request title before it is squashed

Flags:
  --only <steps>       run only these steps, comma-separated
  --skip <steps>       run every step except these
  --commit             force the commit step on when a steps config removed it:
                       commit a dirty working tree with a
                       drafted Conventional Commits message instead of refusing to release
  --preid <id>         prerelease identifier (alpha, beta, rc, next, nightly, canary)
  --dist-tag <name>    override the npm dist-tag (default: derived from the version)
  --package            release the package in this directory, one of several in the
                       repository: its own tag (<name>@<version>), commits and publish
  --dry-run            print every step and execute nothing
  --yes, -y            skip the confirmation prompt
  --notes-file <path>  write the resolved release notes to a file for the next tool
  --notes <source>     where notes come from: auto, changelog, assistant, commits, github
  --assistant <name>   drafting CLI to use: auto, none, claude, codex
  --assistant-model <name>
                       model the assistant runs with (e.g. sonnet, opus)
  --assistant-effort <level>
                       reasoning effort the assistant runs with (low … max)
  --sync <dir>...      copy this script into other projects' scripts/ and exit
  --help, -h           show this

Config: release.config.json beside package.json overrides any of
  ${Object.keys(DEFAULTS).join(', ')}
`

// ─────────────────────────────────────────────────────────────────────────────
// OUTPUT
// ─────────────────────────────────────────────────────────────────────────────

const TTY = !!process.stdout.isTTY
const paint = (code, s) => (TTY ? `\u001B[${code}m${s}\u001B[0m` : s)
const bold = (s) => paint('1', s)
const dim = (s) => paint('2', s)
const green = (s) => paint('32', s)
const red = (s) => paint('31', s)
const yellow = (s) => paint('33', s)

let stepNumber = 0
const step = (title) => console.log(`\n${bold(`[${++stepNumber}] ${title}`)}`)
/**
 * `next` exists to be substituted into a shell command, so its stdout must carry the
 * version and nothing else. Everything the release would narrate still gets said — on
 * stderr, where a human reads it and `$(...)` does not.
 */
const PRINT_ONLY = process.argv[2] === 'next'
const say = (line) => {
  if (PRINT_ONLY) process.stderr.write(`${line}\n`)
  else console.log(line)
}

const ok = (message) => say(`  ${green('ok')}   ${message}`)
const warn = (message) => say(`  ${yellow('warn')} ${message}`)
const note = (message) => say(`  ${dim(message)}`)
const indent = (text) =>
  text
    .split('\n')
    .map((line) => `       ${line}`)
    .join('\n')

/**
 * Re-pad `git status --porcelain` entries so the two-column status code lines up. The
 * raw output is trimmed on capture, which strips the leading space off the first entry
 * only — ` M file` becomes `M file` while the rest keep theirs, misaligning the column.
 */
const formatStatus = (porcelain) =>
  porcelain
    .split('\n')
    .map((line) => {
      const entry = line.trim()
      const gap = entry.indexOf(' ')
      return gap === -1 ? entry : `${entry.slice(0, gap).padEnd(2)} ${entry.slice(gap + 1)}`
    })
    .join('\n')

function abort(message, title = 'RELEASE ABORTED') {
  // Through `say`: under `next`, stdout carries the version alone, and an abort captured by
  // `$(...)` would otherwise become the "version".
  say(`\n${red(bold(title))} — ${message}\n`)
  process.exit(1)
}

/**
 * A command failed after the release started mutating. The command has already printed its
 * own error to stderr, so say only what that does not: where it stopped, and that this is
 * resumable. Without this the process dies on an unhandled child-process error and buries
 * the real cause under a Node stack trace.
 */
function abortMidRelease(commandLine) {
  // A relative bump re-run as-is would count from the version this run already wrote, and
  // preflight refuses it; what finishes the release is the version itself, or no target.
  const rerun =
    target && target !== 'auto' && BUMPS.has(target)
      ? 're-run with no target (or `auto`)'
      : 're-run the same command'
  abort(
    `\`${commandLine}\` failed — see its output above.\n\n` +
      `  The release stopped partway through. Fix the cause and ${rerun}:\n` +
      '  the steps that already completed are detected and skipped.',
  )
}

// ─────────────────────────────────────────────────────────────────────────────
// COMMANDS
// ─────────────────────────────────────────────────────────────────────────────

/** Read-only command → trimmed stdout. Throws on a non-zero exit. Always executes. */
function read(command, args) {
  return execFileSync(command, args, {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim()
}

/**
 * Whether GitHub knows the key git signs with.
 *
 * Compares key material rather than fingerprints, so no extra process is spawned per key.
 *
 * @returns {boolean | null} null when it cannot be determined — gh missing, token without
 *   the scope to list signing keys, or no network. An unanswerable check is not a failure.
 */
function signingKeyRegistered(keyPath) {
  const local = readFileSync(keyPath, 'utf8').trim().split(/\s+/)[1]
  if (!local) return null
  const listed = tryRead('gh', ['api', 'user/ssh_signing_keys', '--jq', '.[].key'])
  if (listed === null) return null
  return listed.split('\n').some((key) => key.trim().split(/\s+/)[1] === local)
}

/** Read-only command → trimmed stdout, or null when it exits non-zero. */
function tryRead(command, args) {
  try {
    return read(command, args)
  } catch {
    return null
  }
}

/**
 * `owner/repo` of a GitHub remote, or null when the remote is not on GitHub.
 *
 * @param {string} remoteName
 */
function githubRepoOf(remoteName) {
  const url = tryRead('git', ['remote', 'get-url', remoteName])
  const match = url && /github\.com[:/]([^/\s]+)\/([^/\s]+?)(?:\.git)?\/?$/.exec(url)
  return match ? `${match[1]}/${match[2]}` : null
}

/**
 * Whether a read-only command exits zero. Separate from `tryRead` because a command can
 * succeed while printing nothing, and "no output" must not read as "failed".
 */
const succeeds = (command, args) => tryRead(command, args) !== null

// ─────────────────────────────────────────────────────────────────────────────
// ASSISTANTS — optional CLIs that draft prose (commit messages, release notes)
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Drafting tools, tried in this order when `assistant` is "auto". Each is a CLI that
 * reads a prompt on stdin and writes plain text to stdout. Supporting another harness is
 * one row here; nothing else in the file names a specific tool.
 */
const ASSISTANTS = {
  claude: {
    command: 'claude',
    args: ['-p'],
    probe: ['--version'],
    model: (m) => ['--model', m],
    effort: (e) => ['--effort', e],
  },
  codex: {
    command: 'codex',
    // A draft needs a bare model, but `codex exec` boots the user's whole session by
    // default — plugins (with their MCP servers, hooks and skills), memories, apps and a
    // notify program — several thousand tokens of context and seconds of startup that a
    // one-shot prose prompt never uses. All four features are stable flags; an unknown
    // flag on some future codex makes the draft fail closed into the deterministic
    // fallback, which is this tool's contract for every assistant failure.
    args: [
      'exec',
      '--skip-git-repo-check',
      '--sandbox',
      'read-only',
      '--disable',
      'plugins',
      '--disable',
      'hooks',
      '--disable',
      'memories',
      '--disable',
      'apps',
      '-c',
      'notify=[]',
    ],
    probe: ['--version'],
    model: (m) => ['-m', m],
    effort: (e) => ['-c', `model_reasoning_effort="${e}"`],
    // `codex exec` streams session scaffolding (MCP notices, hook logs) to stdout, so the
    // answer is only clean when written to a file with --output-last-message.
    outputFile: (path) => ['--output-last-message', path],
  },
}

/** How long a draft may take before the release gives up and falls back. */
const DRAFT_TIMEOUT_MS = 180_000

/**
 * Lines a drafting tool may append that must never reach a commit message or release
 * notes: attribution for the tool itself, and the markdown fences models wrap output in.
 */
function cleanDraft(text) {
  return text
    .replace(/^\s*```[a-z]*\s*\n?/i, '')
    .replace(/\n?```\s*$/, '')
    .split('\n')
    .filter(
      (line) =>
        !/^\s*co-authored-by:/i.test(line) &&
        !/^\s*(🤖\s*)?generated with/i.test(line) &&
        !/^\s*signed-off-by:\s*claude/i.test(line),
    )
    .join('\n')
    .trim()
}

/**
 * Release notes carry two artefacts a commit message does not: stray code fences around
 * part of the output, and a trailing paragraph explaining the model's reasoning. Keep the
 * document only up to its last heading or list item; prose after that is commentary.
 */
function cleanNotes(text) {
  const lines = cleanDraft(text)
    .split('\n')
    .filter((line) => !/^\s*```/.test(line))
  let end = lines.length
  while (end > 0) {
    const line = lines[end - 1]
    if (!line.trim()) {
      end -= 1
      continue
    }
    // A heading, a bullet, or an indented continuation of a bullet: the document proper.
    if (/^\s*[-*+] /.test(line) || /^#{1,6} /.test(line) || /^\s+\S/.test(line)) break
    end -= 1
  }
  return lines.slice(0, end).join('\n').trim() || null
}

/**
 * Run the selected assistant against a prompt.
 *
 * Every failure mode — not installed, not authenticated, timed out, empty answer — returns
 * null rather than throwing. Drafting is a convenience; a release must never be blocked
 * because a text generator was unavailable.
 *
 * @returns {string | null} the cleaned draft, or null when unavailable
 */
function runAssistant(prompt) {
  if (!assistant) return null

  const args = [...assistant.args]
  if (assistantModel && assistant.model) args.push(...assistant.model(assistantModel))
  if (assistantEffort && assistant.effort) args.push(...assistant.effort(assistantEffort))

  // Tools whose stdout carries session scaffolding hand back the answer through a file.
  const answerFile = assistant.outputFile
    ? join(mkdtempSync(join(tmpdir(), 'release-kit-')), 'answer.md')
    : null
  if (answerFile) args.push(...assistant.outputFile(answerFile))

  try {
    const stdout = execFileSync(assistant.command, args, {
      input: prompt,
      encoding: 'utf8',
      timeout: DRAFT_TIMEOUT_MS,
      stdio: ['pipe', 'pipe', 'ignore'],
      maxBuffer: 10 * 1024 * 1024,
    })
    const answer = answerFile
      ? existsSync(answerFile)
        ? readFileSync(answerFile, 'utf8')
        : ''
      : stdout
    return cleanDraft(answer) || null
  } catch {
    return null
  }
}

/**
 * The repository's release tags that are reachable from HEAD, highest version first.
 *
 * `git describe --tags --abbrev=0` answers a different question — "the nearest tag of any
 * kind" — and it is wrong in two ways that were both observed. A repository carrying tags
 * that are not releases gets one of those as its baseline: a single rolling `latest-beta`
 * marker, which tauri-release-kit maintains for its update channels, made a release abort
 * with "no releasable commits since latest-beta". And "nearest ancestor" is not "latest
 * release": a patch tagged on top of a later minor drags the baseline backwards.
 *
 * Only tags carrying the configured prefix and a parseable version count, and they are
 * ordered by semver precedence rather than by position in the history. `--merged HEAD`
 * keeps a tag made on another branch out of this branch's history, and degrades correctly
 * in a shallow clone: a tag whose commit was not fetched is simply not listed.
 *
 * @returns {{name: string, version: string}[]}
 */
function releaseTags(prefix = config.tagPrefix ?? '') {
  const listed = tryRead('git', ['tag', '--list', `${prefix}*`, '--merged', 'HEAD']) ?? ''
  return listed
    .split('\n')
    .map((name) => name.trim())
    .filter(Boolean)
    .map((name) => ({ name, version: name.slice(prefix.length) }))
    .filter(({ version }) => parseVersion(version))
    .sort((a, b) => compareVersions(b.version, a.version))
}

/**
 * The tag a release reads its history from.
 *
 * @param {{stable?: boolean, shipped?: boolean}} [options] `stable` when the version being
 *   released has no prerelease identifier, which rolls the release candidates leading to it
 *   up into it: their work is what is shipping now, and reading from the last candidate
 *   describes only the gap between the last two candidates. Promoting `2.0.0-rc.2` to
 *   `2.0.0` that way produced empty notes, because the one commit in range was the release
 *   chore. Releasing a candidate keeps the full ordering, so each candidate's notes say what
 *   changed in that candidate rather than repeating the whole cycle.
 *
 *   `shipped` skips tags whose version never reached the registry — see
 *   `absorbedReleaseTags` for why, and `versionShipped` for how that is established.
 * @returns {string | null}
 */
function lastReleaseTag({ stable = false, prefix, shipped = false } = {}) {
  const tags = releaseTags(prefix)
  const eligible = stable ? tags.filter(({ version }) => !parseVersion(version).pre.length) : tags
  if (!shipped) return eligible[0]?.name ?? null
  for (const tag of eligible) {
    const state = versionShipped(tag.version)
    if (state === true) return tag.name
    // Nothing could answer. Walking further asks the same unanswerable question about older
    // versions, and treating silence as "never published" would reach back to the first
    // commit in the repository — so this reads history exactly as it did before.
    if (state === null) break
  }
  // Either the registry went quiet, or no tag this project ever made is on it — a project
  // that tags and publishes by hand looks exactly like that. Neither is evidence that the
  // last release failed, so the newest tag stays the baseline.
  return eligible[0]?.name ?? null
}

/**
 * The tags this release is about to absorb: versions that were tagged, pushed and written
 * into the changelog, and then never published.
 *
 * Their commits are still unreleased work — the tag says otherwise, and that is what made
 * them disappear. `2.0.1` failed to publish, `2.0.2` read its history from the `v2.0.1` tag
 * and shipped notes covering one commit, and the ten commits `2.0.1` was made of are named
 * in no release anyone can install. Reading from the last *shipped* tag puts them back in
 * range, both for the notes and for the bump `auto` infers from them.
 *
 * @returns {{name: string, version: string}[]} newest first, empty in the ordinary case
 */
function absorbedReleaseTags({ stable = false } = {}) {
  const tags = releaseTags()
  const eligible = stable ? tags.filter(({ version }) => !parseVersion(version).pre.length) : tags
  const baseline = lastReleaseTag({ stable, shipped: true })
  const absorbed = []
  for (const tag of eligible) {
    if (tag.name === baseline) break
    if (versionShipped(tag.version) !== false) break
    absorbed.push(tag)
  }
  return absorbed
}

/** Commit subjects since the last release tag, with release and merge commits filtered out. */
function commitsSinceLastTag(options) {
  const ignored = (config.ignoreCommits ?? []).map((pattern) => new RegExp(pattern, 'i'))
  const lastTag = lastReleaseTag(options)
  const range = lastTag ? `${lastTag}..HEAD` : 'HEAD'
  // %B is the whole message: bodies carry BREAKING CHANGE and Release-As footers. A record
  // separator keeps multi-line messages parseable when splitting the log back apart.
  // %h first, then the author, then the message: the hash is what links each bullet back
  // to its commit, and the author is what says who is new here.
  const raw = tryRead('git', ['log', `--format=%h%x1f%an%x1f%ae%x1f%B%x1e`, range, ...SCOPE]) ?? ''
  const commits = raw
    .split('\u001E')
    .map((entry) => entry.trim())
    .filter(Boolean)
    .map((entry) => {
      const [hash, author = '', email = '', message = ''] = entry.split('\u001F')
      const [subject, ...rest] = message.split('\n')
      return {
        hash: hash.trim(),
        author: author.trim(),
        email: email.trim().toLowerCase(),
        subject: subject.trim(),
        body: rest.join('\n').trim(),
      }
    })
    // Bookkeeping rather than change: the previous release's own commit, merges that
    // duplicate the branch they bring in, and markers meant to be autosquashed away.
    .filter(({ subject }) => subject && !ignored.some((re) => re.test(subject)))
  const kept = withoutRevertedCommits(commits)
  return {
    lastTag,
    commits: kept,
    subjects: kept.map((c) => c.subject),
    contributors: newContributors(lastTag, kept),
  }
}

/**
 * The people whose first commit to this repository is in this release.
 *
 * git-cliff derives this from the forge's API, which needs a token, a network and a
 * forge. The repository already knows: an author absent from every commit before the
 * previous tag has not contributed before. That answer is exact, offline, and the same on
 * GitHub, GitLab and a bare remote — and it degrades with a shallow clone exactly as the
 * rest of the notes do, which is already warned about.
 *
 * The first release has no "before", so everyone would be new and the section would say
 * nothing; it is skipped there.
 *
 * @returns {string[]} display names, GitHub handles where the email carries one
 */
function newContributors(lastTag, commits) {
  if (!lastTag || !commits.length) return []
  const before = new Set(
    (tryRead('git', ['log', '--format=%ae', lastTag]) ?? '')
      .split('\n')
      .map((email) => email.trim().toLowerCase())
      .filter(Boolean),
  )
  const seen = new Map()
  for (const { author, email } of commits) {
    if (!email || before.has(email) || seen.has(email)) continue
    // A GitHub noreply address carries the account handle, which is what a reader can
    // actually follow; anything else falls back to the name on the commit.
    const handle = /^(?:\d+\+)?([^@]+)@users\.noreply\.github\.com$/.exec(email)?.[1]
    seen.set(email, handle ? `@${handle}` : author)
  }
  return [...seen.values()].filter(Boolean)
}

/**
 * Conventional Commit types and the changelog heading each lands under.
 *
 * Every type is reported. release-please and goreleaser hide `chore`, `ci`, `docs` and the
 * rest by default, on the view that a reader upgrading does not care — but a changelog is a
 * record, and silently omitting work makes it a partial one. A project that wants the
 * shorter version lists the types to drop in `hiddenTypes`.
 */
const CHANGELOG_SECTIONS = [
  { type: 'feat', section: 'Features' },
  { type: 'fix', section: 'Bug Fixes' },
  { type: 'perf', section: 'Performance Improvements' },
  { type: 'revert', section: 'Reverts' },
  { type: 'deps', section: 'Dependencies' },
  { type: 'docs', section: 'Documentation' },
  { type: 'refactor', section: 'Code Refactoring' },
  { type: 'build', section: 'Build System' },
  { type: 'ci', section: 'Continuous Integration' },
  { type: 'test', section: 'Tests' },
  { type: 'style', section: 'Styles' },
  { type: 'chore', section: 'Miscellaneous Chores' },
]

/**
 * The `Notes:` trailer in a commit body: the author's own wording for the release-notes
 * entry, which beats anything derived from the subject. `Notes: no-notes` keeps the commit
 * out of the notes altogether — a refactor that has to be a `fix:` for the version bump but
 * that no reader upgrading needs to hear about. GitHub Desktop runs its notes this way.
 *
 * The version bump is not affected either way: the trailer decides what is said about a
 * change, not whether it happened.
 *
 * @returns {{text: string|null, excluded: boolean}}
 */
function notesTrailer(body = '') {
  const text = /^Notes:[ \t]*(\S.*)$/im.exec(body)?.[1]?.trim() ?? null
  const excluded = !!text && /^no-notes$/i.test(text)
  return { text: excluded ? null : text, excluded }
}

/**
 * Parse a commit into the parts a release cares about.
 *
 * @returns {{type: string, scope: string|null, breaking: boolean, subject: string,
 *   releaseAs: string|null, notes: string|null, noNotes: boolean} | null} null when the
 *   subject is not Conventional Commits
 */
function parseCommit(subject, body = '', hash = '') {
  // Conventional Commits does not restrict the type to letters — `i18n:` and `a11y:` are
  // types people really use, and `[a-z]+` silently failed to parse them at all.
  const match = /^([a-z][a-z0-9-]*)(?:\(([^)]+)\))?(!)?: (.+)$/i.exec(subject)
  if (!match) return null
  const [, type, scope, bang, text] = match
  const shortHash = hash.slice(0, 7)
  // A breaking change is marked either by `!` in the header or a BREAKING CHANGE footer.
  const breaking = !!bang || /^BREAKING[ -]CHANGE:/m.test(body)
  // `Release-As: 1.2.3` in a commit body pins the next version, so the decision can live
  // in git history rather than on the command line.
  const releaseAs = /^Release-As:\s*v?(\S+)/im.exec(body)?.[1] ?? null
  // Issues this commit closes, so the notes can link them the way a reader expects.
  const closes = [...`${subject}\n${body}`.matchAll(CLOSES)].map((m) => m[1])
  // A BREAKING CHANGE footer usually explains the break far better than the subject does.
  const breakingNote =
    /^BREAKING[ -]CHANGE:\s*([\s\S]+?)(?=\n\n|$)/m.exec(body)?.[1]?.trim() ?? null
  const trailer = notesTrailer(body)
  return {
    type: type.toLowerCase(),
    scope: scope ?? null,
    breaking,
    subject: text,
    hash: shortHash,
    releaseAs,
    closes: [...new Set(closes)],
    breakingNote,
    notes: trailer.text,
    noNotes: trailer.excluded,
  }
}

/**
 * The bump implied by a set of commits, following release-please's default strategy:
 * a breaking change is major, a feature is minor, anything else is a patch.
 *
 * Below 1.0.0 that is usually wrong — a breaking change in a 0.x project conventionally
 * bumps the minor, not to 1.0.0 — so `preMajor` softens both by one level.
 *
 * @returns {{bump: string, breaking: string[], features: string[], releaseAs: string|null}}
 */
function inferBump(commits, currentVersion, strategy = 'conventional') {
  const parsed = commits.map((c) => parseCommit(c.subject, c.body, c.hash)).filter(Boolean)
  const releaseAs = parsed.find((c) => c.releaseAs)?.releaseAs ?? null
  const breaking = parsed.filter((c) => c.breaking).map((c) => c.subject)
  const features = parsed
    .filter((c) => !c.breaking && /^feat(ure)?$/.test(c.type))
    .map((c) => c.subject)

  if (strategy !== 'conventional') {
    return { bump: strategy.replace(/^always-/, ''), breaking, features, releaseAs }
  }

  const preMajor = currentVersion ? parseVersion(currentVersion)?.major === 0 : false
  let bump = 'patch'
  if (breaking.length) bump = preMajor ? 'minor' : 'major'
  else if (features.length) bump = 'minor'
  return { bump, breaking, features, releaseAs }
}

/**
 * Group commits into changelog sections, hiding the types that are not release notes.
 * Deterministic and offline: this is what a project gets without an assistant.
 *
 * @returns {string | null} markdown body, or null when nothing visible changed
 */
function changelogFromCommits(commits, links = null, hidden = [], contributors = []) {
  const parsed = commits
    .map((c) => parseCommit(c.subject, c.body, c.hash))
    .filter((c) => c && !c.noNotes)
  const lines = []

  /** One bullet: scope, text, a link to the commit, and any issues it closes. */
  const bullet = (commit, text) => {
    const scope = commit.scope ? `**${commit.scope}:** ` : ''
    const parts = []
    if (links && commit.hash) parts.push(`([${commit.hash}](${links.commit}/${commit.hash}))`)
    if (commit.closes.length) {
      const issues = commit.closes.map((n) => (links ? `[#${n}](${links.issue}/${n})` : `#${n}`))
      parts.push(`closes ${issues.join(', ')}`)
    }
    return `- ${scope}${text}${parts.length ? ` ${parts.join(', ')}` : ''}`
  }

  const breaking = parsed.filter((c) => c.breaking)
  if (breaking.length) {
    lines.push('### ⚠ BREAKING CHANGES', '')
    // The footer explains the break; the subject only says what changed. A `Notes:`
    // trailer beats both: it is the author's wording written for exactly this list.
    for (const c of breaking) lines.push(bullet(c, c.notes ?? c.breakingNote ?? c.subject))
    lines.push('')
  }

  const known = new Set(CHANGELOG_SECTIONS.map((s) => s.type))
  const hiddenTypes = new Set(hidden)
  // A dependency bump is conventionally written `chore(deps):` or `build(deps):` — the scope
  // carries the meaning, and it is what dependabot, renovate and this tool's own drafter
  // emit, because `deps:` is not in @commitlint/config-conventional's type-enum. Without
  // this those bumps sit in Miscellaneous Chores and Build System while the Dependencies
  // section stays empty. `fix(deps):` is left where it is: a fix is still a bug fix.
  const isDependency = (c) =>
    c.type === 'deps' || (c.scope === 'deps' && (c.type === 'chore' || c.type === 'build'))
  for (const { type, section } of CHANGELOG_SECTIONS) {
    if (hiddenTypes.has(type)) continue
    const inSection = parsed.filter((c) =>
      type === 'deps'
        ? isDependency(c)
        : !isDependency(c) && (c.type === type || (type === 'feat' && c.type === 'feature')),
    )
    if (!inSection.length) continue
    lines.push(`### ${section}`, '')
    for (const c of inSection) lines.push(bullet(c, c.notes ?? c.subject))
    lines.push('')
  }

  // A conventional type nobody anticipated — `security:`, `i18n:` — is still a change
  // someone made deliberately. Dropping it silently is how a security fix goes unmentioned.
  // The hidden types are excluded because hiding them is the point.
  const other = parsed.filter(
    (c) => !known.has(c.type) && c.type !== 'feature' && !hiddenTypes.has(c.type),
  )
  if (other.length) {
    lines.push('### Other Changes', '')
    for (const c of other) lines.push(bullet(c, c.notes ?? c.subject))
    lines.push('')
  }

  // Last, and only when there is something above it: a list of names is not release notes
  // on its own, and a release with no described changes should still say so.
  if (lines.length && contributors.length) {
    lines.push('### New Contributors', '')
    for (const name of contributors) lines.push(`- ${name} made their first contribution`)
    lines.push('')
  }

  return lines.length ? lines.join('\n').trim() : null
}

/**
 * Per-forge URL shapes and the words that close an issue, following
 * @semantic-release/release-notes-generator's hosts-config. The path segments genuinely
 * differ: Bitbucket uses /issue/ and /commits/ where GitHub uses /issues/ and /commit/.
 */
const HOSTS = {
  'github.com': {
    issue: 'issues',
    commit: 'commit',
    compare: 'compare/%f...%t',
    tag: 'releases/tag/%t',
  },
  'gitlab.com': { issue: 'issues', commit: 'commit', compare: 'compare/%f...%t', tag: '-/tags/%t' },
  // Bitbucket reverses the operands and separates them with two dots, and keeps tags under
  // /commits/tag/ rather than a releases page it does not have.
  'bitbucket.org': {
    issue: 'issue',
    commit: 'commits',
    compare: 'branches/compare/%t..%f',
    tag: 'commits/tag/%t',
  },
}
const DEFAULT_HOST = {
  issue: 'issues',
  commit: 'commit',
  compare: 'compare/%f...%t',
  tag: 'releases/tag/%t',
}

/** Words that mark an issue reference as closed by the commit. */
const CLOSES = /\b(?:close[sd]?|closing|fix(?:e[sd])?|fixing|resolve[sd]?|resolving)\s+#(\d+)/gi

/**
 * The repository behind `origin`, for building links.
 *
 * Handles both URL forms git uses: `https://host/owner/repo.git` and the SCP-like
 * `git@host:owner/repo.git`, which is not a URL and does not parse as one.
 *
 * @returns {{base: string, issue: string, commit: string} | null}
 */
function remoteLinks(remote) {
  const url = tryRead('git', ['remote', 'get-url', remote])
  if (!url) return null
  const scp = /^(?:[^@]+@)?([^:/]+):(.+?)(?:\.git)?$/.exec(url.replace(/^ssh:\/\//, ''))
  const web = /^[a-z+]+:\/\/(?:[^@]+@)?([^/]+)\/(.+?)(?:\.git)?$/i.exec(url)
  const [, host, path] = web ?? scp ?? []
  if (!host || !path) return null
  const shape = HOSTS[host.toLowerCase()] ?? DEFAULT_HOST
  const base = `https://${host}/${path}`
  return {
    base,
    issue: `${base}/${shape.issue}`,
    commit: `${base}/${shape.commit}`,
    compare: (from, to) => `${base}/${shape.compare.replace('%f', from).replace('%t', to)}`,
    tag: (name) => `${base}/${shape.tag.replace('%t', name)}`,
  }
}

/**
 * Drop commits that were reverted within the same release, and the reverts themselves —
 * neither belongs in notes describing what changed. A `git revert` records the reverted
 * hash in its body, which is what pairs them up.
 */
function withoutRevertedCommits(commits) {
  const reverted = new Set()
  for (const { body } of commits) {
    const match = /This reverts commit ([0-9a-f]{7,40})/i.exec(body ?? '')
    if (match) reverted.add(match[1].slice(0, 7))
  }
  if (!reverted.size) return commits
  return commits.filter(
    (c) => !reverted.has((c.hash ?? '').slice(0, 7)) && !/This reverts commit/i.test(c.body ?? ''),
  )
}

/**
 * Semver strings a drafted message names that the staged changes never touch. The prompt
 * forbids narrating versions, but a model can still read an unchanged `"version"` context
 * line and describe it as work — a draft once claimed "release v1.4.5" for a commit that
 * changed no version at all. Only added and removed lines are the change.
 */
function inventedVersions(message, changedLines) {
  const versions = message.match(/\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?/g) ?? []
  return [...new Set(versions)].filter((version) => !changedLines.includes(version))
}

/**
 * A repository URL reduced to what identifies the repository: `git+` and protocol
 * prefixes, the `git@host:` shorthand, a trailing `.git` and letter case all vary between
 * package.json and a git remote without meaning a different repo.
 */
function normalizeRepoUrl(url) {
  if (!url) return null
  return url
    .trim()
    .replace(/^git\+/, '')
    .replace(/^git@([^:]+):/, 'https://$1/')
    .replace(/^ssh:\/\/git@/, 'https://')
    .replace(/^git:\/\//, 'https://')
    .replace(/\.git$/, '')
    .replace(/\/+$/, '')
    .toLowerCase()
}

/**
 * A deterministic Conventional Commits message built from the staged file list — the
 * floor under the drafting assistant. A release is never blocked because a text
 * generator was unavailable or produced an unusable answer: the honest fallback is a
 * chore commit that names what it touches, with the full paths in the body.
 */
function fallbackCommitMessage(files) {
  const named = `chore: update ${files.map((file) => basename(file)).join(' and ')}`
  const subject =
    files.length > 0 && files.length <= 2 && named.length <= 72
      ? named
      : `chore: update ${files.length} files`
  const body = files.length > 2 ? files.map((file) => `- ${file}`).join('\n') : ''
  return body ? `${subject}\n\n${body}` : subject
}

/**
 * The types worth writing: every one has a changelog section of its own.
 *
 * Derived from CHANGELOG_SECTIONS rather than written out again, because the hand-kept
 * copy had already drifted — it omitted `deps`, so the drafter could never produce a
 * subject for the Dependencies section the changelog has always had.
 */
const CHANGELOG_TYPES = CHANGELOG_SECTIONS.map((s) => s.type)

/** The drafter's types plus `feature`, the alias `changelogFromCommits` folds into feat. */
const KNOWN_TYPES = new Set([...CHANGELOG_TYPES, 'feature'])

/**
 * The types this tool will write into somebody else's repository.
 *
 * Reading history is permissive on purpose — KNOWN_TYPES files whatever people wrote — but
 * drafting is not, because a drafted subject has to survive the repository's own commit-msg
 * hook. The near-universal gate is @commitlint/config-conventional, whose type-enum is
 * exactly CHANGELOG_TYPES minus `deps`, and a drafted `deps: update dev tooling` aborted a
 * release mid-commit with "type must be one of [build, chore, ci, ...]".
 *
 * Dependency work is still drafted and still reaches the Dependencies section: as
 * `chore(deps):`, the scope dependabot and renovate emit, which `changelogFromCommits`
 * routes there. Only the spelling the enum refuses is off the table.
 */
const WRITE_TYPES = CHANGELOG_TYPES.filter((type) => type !== 'deps')

/** The gate on a drafted subject — WRITE_TYPES, not KNOWN_TYPES. See WRITE_TYPES. */
const CONVENTIONAL_RE = new RegExp(`^(${WRITE_TYPES.join('|')})(\\([^)]+\\))?!?: .+`)

/**
 * Check commit subjects against the grammar the rest of this file reads.
 *
 * Two severities, because the two failures do not cost the same:
 *
 *  - A subject `parseCommit` cannot read is invisible. It contributes nothing to the
 *    inferred bump and never reaches the changelog, so the work simply disappears.
 *  - A type outside CHANGELOG_SECTIONS is merely unfiled: `changelogFromCommits` still
 *    prints it under "Other Changes". `security:` and `i18n:` warn rather than fail —
 *    refusing them would make this stricter than the tool it is meant to protect.
 *
 * Case is not one of the failures: `parseCommit` folds the type, so `Feat:` bumps and files
 * exactly as `feat:` does. The drafter is stricter about its own output than this is about
 * anybody's commits, and deliberately so.
 *
 * @param {{subject: string, hash?: string}[]} commits
 * @returns {{subject: string, hash: string, level: 'error'|'warn', reason: string}[]}
 */
function lintSubjects(commits) {
  const findings = []
  for (const { subject, hash = '' } of commits) {
    const parsed = parseCommit(subject)
    if (!parsed) {
      findings.push({
        subject,
        hash,
        level: 'error',
        reason: `not Conventional Commits — expected "<type>(<scope>): <description>" with type one of ${CHANGELOG_TYPES.join(', ')}`,
      })
    } else if (!KNOWN_TYPES.has(parsed.type)) {
      findings.push({
        subject,
        hash,
        level: 'warn',
        reason: `type "${parsed.type}" has no changelog section — it lands under "Other Changes"`,
      })
    }
  }
  return findings
}

/**
 * Draft a Conventional Commits message for the staged changes.
 *
 * @returns {string | null} a message whose subject is valid Conventional Commits, or null
 */
function draftCommitMessage() {
  const stat = tryRead('git', ['diff', '--cached', '--stat'])
  // Cap the diff: a large one wastes the context window and rarely improves the subject.
  const diff = tryRead('git', ['diff', '--cached', '--unified=1'])?.slice(0, 12_000)
  if (!stat) return null

  const prompt = [
    'Write a Conventional Commits message for these staged changes.',
    '',
    'Rules:',
    `- Subject: "<type>(<optional scope>): <description>" where type is one of ${WRITE_TYPES.join(', ')}.`,
    '- For a dependency update use the `deps` scope — `chore(deps): ...` — which the',
    '  changelog files under Dependencies.',
    '- Subject in the imperative mood, no trailing period, under 72 characters.',
    '- Add a body only if the change needs explanation; separate it with a blank line.',
    '- Output the raw commit message and nothing else: no markdown fences, no preamble.',
    '- Do NOT add Co-Authored-By, Signed-off-by, or any attribution or tool credit.',
    '- Describe only lines that are added or removed in the diff. Unchanged context lines',
    '  (including any version fields they show) are not part of this change.',
    '- Never mention version numbers, releases, or version bumps: the release tooling',
    '  handles versioning separately, and this commit is not the release.',
    '',
    'Files changed:',
    stat,
    '',
    'Diff:',
    diff ?? '(unavailable)',
  ].join('\n')

  const message = runAssistant(prompt)
  if (!message) return null
  const [subject] = message.split('\n')
  if (!CONVENTIONAL_RE.test(subject)) return null
  // The prompt forbids narrating versions; this is the deterministic backstop — the same
  // pattern as the citation check on drafted notes: validated, not trusted.
  const changedLines = (tryRead('git', ['diff', '--cached', '--unified=0']) ?? '')
    .split('\n')
    .filter((line) => /^[+-](?![+-])/.test(line))
    .join('\n')
  const invented = inventedVersions(message, changedLines)
  if (invented.length) {
    note(`draft rejected: it names ${invented.join(', ')}, which the staged changes never touch`)
    return null
  }
  return message
}

/**
 * Draft release notes from the commits since the last tag, in the changelog's own style.
 *
 * @returns {string | null} markdown body (no version heading), or null
 */
/**
 * Attach commit links to a drafted bullet's citation.
 *
 * The model is asked to end each bullet with the short hashes it covers. Models invent
 * plausible-looking hashes, so every citation is checked against the commits that actually
 * exist: real ones become links, invented ones are removed rather than published.
 *
 * @returns {string} the notes with citations resolved
 */
function linkCitedCommits(notes, commits, links) {
  const known = new Set(commits.map((c) => (c.hash ?? '').slice(0, 7)).filter(Boolean))
  return notes.replace(/\s*\(([0-9a-f]{7,40}(?:\s*,\s*[0-9a-f]{7,40})*)\)\s*$/gim, (_, cited) => {
    const real = [
      ...new Set(cited.split(/\s*,\s*/).map((h) => h.toLowerCase().slice(0, 7))),
    ].filter((h) => known.has(h))
    if (!real.length) return ''
    const rendered = links
      ? real.map((h) => `[${h}](${links.commit}/${h})`)
      : real.map((h) => `\`${h}\``)
    return ` (${rendered.join(', ')})`
  })
}

/**
 * The marker a drafting model puts on an entry it is not sure of — whether the change is
 * user-facing, or what it means for someone upgrading. The alternative is a confident guess
 * published as fact; a flagged entry is a question for the human cutting the release.
 */
const UNSURE = '[???]'

/**
 * Drafted entries the model flagged as unsure, as the lines it wrote them on. Drafts are
 * validated, not trusted: like an invented commit hash, a flagged entry must not reach a
 * tag, a changelog or a release page without someone having looked at it.
 *
 * @returns {string[]}
 */
function uncertainEntries(notes) {
  return (notes ?? '')
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.includes(UNSURE))
}

/** The notes with the marker removed, once a human has reviewed the flagged entries. */
const withoutUnsureMarkers = (notes) => notes.replaceAll(`${UNSURE} `, '').replaceAll(UNSURE, '')

/**
 * Draft release notes from the commit log.
 *
 * @returns {string | null} markdown body (no version heading), or null
 */
function draftReleaseNotes(version, commits, lastTag, links) {
  // `Notes: no-notes` is the author saying this commit is not news; the model never sees it.
  const listed = commits
    .map((c) => ({ ...c, trailer: notesTrailer(c.body) }))
    .filter((c) => !c.trailer.excluded)
  if (!listed.length) return null

  const prompt = [
    `Write release notes for version ${version}.`,
    '',
    'Rules:',
    '- Group the changes under Keep a Changelog headings (`### Added`, `### Changed`,',
    '  `### Fixed`, `### Removed`), including only the headings that apply.',
    '- One bullet per user-visible change. Merge related commits into a single bullet.',
    '- End every bullet with the short hashes it covers, in parentheses: `(abc1234)` or',
    '  `(abc1234, def5678)` when merged. Copy them exactly from the list below and invent',
    '  nothing — a hash that is not in the list will be removed.',
    '- Omit internal chores: CI, linting, formatting, version bumps and dependency bumps —',
    '  except a component that ships inside the product (a bundled runtime, a sidecar',
    '  binary, an embedded engine or database). Users run that code, so its update is a',
    '  user-visible change: name the component and the version it moved to.',
    '- For bug fixes, describe what works now, not what was broken.',
    '- If you cannot tell whether a change is user-facing, or what it means for someone',
    `  upgrading, start that bullet with ${UNSURE} — a person will resolve it. Do not guess.`,
    "- A commit with a `Notes:` line carries its author's wording for the entry: use that",
    '  text as written, changing it only to fit the heading or to merge it with related work.',
    '- Write for someone upgrading: say what changed for them, not which files moved.',
    '- Plain, factual language. No hype, no emoji, no concluding summary.',
    '- Output only the markdown body: no version heading, no code fences, no attribution.',
    '- Do NOT explain your reasoning or add any commentary before or after the notes.',
    '',
    `Commits since ${lastTag ?? 'the start of the project'}:`,
    ...listed.flatMap((c) => [
      `- ${(c.hash ?? '').slice(0, 7)} ${c.subject}`,
      ...(c.trailer.text ? [`  Notes: ${c.trailer.text}`] : []),
    ]),
  ].join('\n')

  const drafted = runAssistant(prompt)
  if (!drafted) return null
  const cleaned = cleanNotes(drafted)
  return cleaned ? linkCitedCommits(cleaned, listed, links) : null
}

/** One-line rendering of an argv, so a multi-line arg (release notes) stays readable. */
const formatCommand = (command, args) =>
  [
    command,
    ...args.map((arg) => {
      const flat = String(arg).replace(/\s+/g, ' ').trim()
      return flat.length > 60 ? `${flat.slice(0, 57)}...` : flat
    }),
  ].join(' ')

/** Mutating command. Printed instead of executed under --dry-run. */
function mutate(command, args, options = {}) {
  const line = formatCommand(command, args)
  if (dryRun) {
    console.log(`  ${yellow('would run:')} ${line}`)
    return
  }
  console.log(`  ${dim(`$ ${line}`)}`)
  try {
    execFileSync(command, args, { stdio: ['pipe', 'inherit', 'inherit'], ...options })
  } catch {
    abortMidRelease(line)
  }
}

/**
 * Lockfiles that record the releasing project's own version, and the command that brings
 * each back into step.
 *
 * A lockfile is not rewritten by pattern like a manifest is: `package-lock.json` carries
 * the version in two places, `uv.lock` carries it inside the `[[package]]` block for the
 * project among all its dependencies, and both formats change shape between tool versions.
 * The tool that owns the file is the only thing that can be trusted to edit it, so each
 * one is refreshed by running that tool.
 *
 * `manifest` scopes the refresh: a polyglot repository can hold a `uv.lock` for a Python
 * component that this release is not versioning, and regenerating it would put an
 * unrelated change in the release commit.
 *
 * pnpm and Cargo are deliberately absent. `pnpm-lock.yaml` records no root version, so it
 * never goes stale; `Cargo.lock` does, and is already kept in step as a version file with
 * a pattern scoped to the crate.
 */
const LOCKFILES = [
  {
    path: 'package-lock.json',
    manifest: 'package.json',
    command: ['npm', ['install', '--package-lock-only', '--ignore-scripts', '--silent']],
  },
  {
    path: 'npm-shrinkwrap.json',
    manifest: 'package.json',
    command: ['npm', ['install', '--package-lock-only', '--ignore-scripts', '--silent']],
  },
  { path: 'uv.lock', manifest: 'pyproject.toml', command: ['uv', ['lock', '--quiet']] },
]

/**
 * Bring every lockfile belonging to a manifest this release wrote back into step.
 *
 * A missing tool is a warning rather than an abort: the lockfile is left exactly as stale
 * as it already was, which is the behaviour without this step at all, and no release
 * should die because a lock tool is not installed on the machine cutting it.
 *
 * @param {string[]} written paths the version step wrote
 */
function refreshLockfiles(written) {
  const done = new Set()
  for (const { path, manifest, command } of LOCKFILES) {
    if (!existsSync(path) || !written.includes(manifest)) continue
    const [tool, args] = command
    // npm writes whichever of the two lockfiles the project has; running it twice is one
    // pointless install, not two different edits.
    if (!done.has(tool)) {
      if (!dryRun && !succeeds(tool, ['--version'])) {
        warn(`${path} records the version and ${tool} is not installed — leaving it stale`)
        continue
      }
      mutate(tool, args)
      done.add(tool)
    }
    staged.push(path)
  }
}

/**
 * Push the release commit and its tag as one transaction.
 *
 * Name each ref explicitly, even when push.followTags is enabled locally.
 * Atomicity keeps a rejected tag from leaving a branch-only release behind.
 *
 * Not every server implements the atomic capability, so a refusal on those grounds falls
 * back to the plain push. Nothing else does: a rejected non-fast-forward retried without
 * `--atomic` would push one ref and not the other, which is worse than failing.
 */
function pushBranchAndTag(branchRef) {
  const refs = [`refs/heads/${branchRef}:refs/heads/${branchRef}`]
  if (runs('tag')) refs.push(`refs/tags/${tag}:refs/tags/${tag}`)
  const args = ['push', '--no-follow-tags', config.remote, ...refs]
  const atomic = ['push', '--atomic', ...args.slice(1)]
  const line = formatCommand('git', atomic)
  if (dryRun) {
    console.log(`  ${yellow('would run:')} ${line}`)
    return
  }
  console.log(`  ${dim(`$ ${line}`)}`)
  try {
    execFileSync('git', atomic, { stdio: ['pipe', 'inherit', 'pipe'] })
    return
  } catch (err) {
    const stderr = `${err.stderr ?? ''}`
    process.stderr.write(stderr)
    // Only the capability refusal falls back. git's rejection of a ref also names atomic
    // ("atomic push failed"), and that one must stop here.
    if (!/does not support --atomic/i.test(stderr)) abortMidRelease(line)
  }
  warn(
    `${config.remote} does not support atomic pushes — sending the branch and tag in one ` +
      'call, but not as one transaction',
  )
  mutate('git', args)
}

/**
 * Mutating shell command, for configured strings like `publish` that are written as a
 * whole command line rather than an argv. Shell metacharacters are the author's to own.
 */
function mutateShell(commandLine) {
  if (dryRun) {
    console.log(`  ${yellow('would run:')} ${commandLine}`)
    return
  }
  console.log(`  ${dim(`$ ${commandLine}`)}`)
  try {
    execSync(commandLine, { stdio: 'inherit' })
  } catch {
    abortMidRelease(commandLine)
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// SEMVER  (the subset a release needs: parse, compare, increment)
// ─────────────────────────────────────────────────────────────────────────────

const SEMVER_RE = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9a-z.-]+))?(?:\+[0-9a-z.-]+)?$/i

/** @returns {{major: number, minor: number, patch: number, pre: string[]} | null} */
function parseVersion(version) {
  const match = SEMVER_RE.exec(version)
  if (!match) return null
  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
    pre: match[4] ? match[4].split('.') : [],
  }
}

/** Precedence comparison per semver §11. @returns negative, 0, or positive. */
function compareVersions(a, b) {
  const x = parseVersion(a)
  const y = parseVersion(b)
  for (const part of ['major', 'minor', 'patch']) {
    if (x[part] !== y[part]) return x[part] - y[part]
  }
  // A version with a prerelease has lower precedence than one without.
  if (x.pre.length === 0 && y.pre.length === 0) return 0
  if (x.pre.length === 0) return 1
  if (y.pre.length === 0) return -1

  for (let i = 0; i < Math.max(x.pre.length, y.pre.length); i += 1) {
    const left = x.pre[i]
    const right = y.pre[i]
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

/**
 * Increment a version, matching `semver.inc` for the bumps a release uses.
 *
 * A major/minor/patch bump off a prerelease releases that prerelease's base version when
 * the base already satisfies the bump (1.2.3-beta.1 + patch → 1.2.3), which is what makes
 * "promote the release candidate" a plain `patch`.
 *
 * @param {string} version
 * @param {'major'|'minor'|'patch'|'premajor'|'preminor'|'prepatch'|'prerelease'} bump
 * @param {string | null | undefined} preid
 */
function incrementVersion(version, bump, preid) {
  const { major, minor, patch, pre } = parseVersion(version)
  const base = (m, n, p) => `${m}.${n}.${p}`

  switch (bump) {
    case 'major':
      if (pre.length && minor === 0 && patch === 0) return base(major, 0, 0)
      return base(major + 1, 0, 0)
    case 'minor':
      if (pre.length && patch === 0) return base(major, minor, 0)
      return base(major, minor + 1, 0)
    case 'patch':
      if (pre.length) return base(major, minor, patch)
      return base(major, minor, patch + 1)
    case 'premajor':
      return `${base(major + 1, 0, 0)}-${preid}.0`
    case 'preminor':
      return `${base(major, minor + 1, 0)}-${preid}.0`
    case 'prepatch':
      return `${base(major, minor, patch + 1)}-${preid}.0`
    case 'prerelease': {
      if (pre.length && pre[0] === preid && /^\d+$/.test(pre.at(-1))) {
        const next = [...pre]
        next[next.length - 1] = String(Number(next.at(-1)) + 1)
        return `${base(major, minor, patch)}-${next.join('.')}`
      }
      // Switching channel, or coming from a stable version: start the channel at .0.
      if (pre.length) return `${base(major, minor, patch)}-${preid}.0`
      return `${base(major, minor, patch + 1)}-${preid}.0`
    }
    default:
      throw new Error(`unknown bump: ${bump}`)
  }
}

/** The prerelease identifier of a version, or null when it is stable. */
function preidOf(version) {
  const { pre } = parseVersion(version)
  if (!pre.length) return null
  return /^\d+$/.test(pre[0]) ? null : pre[0].toLowerCase()
}

/**
 * The npm dist-tag a version publishes under.
 *
 *   1.2.3          → latest
 *   1.2.3-beta.4   → beta            (any identifier in KNOWN_CHANNELS)
 *   1.2.3-17512…   → canary          (an all-numeric prerelease is a timestamp)
 *   1.2.3-lol.0    → throws          (never silently falls through to latest)
 */
function distTagFor(version, explicitTag) {
  if (explicitTag) return explicitTag
  const { pre } = parseVersion(version)
  if (!pre.length) return 'latest'
  const label = String(pre[0]).toLowerCase()
  if (/^\d+$/.test(label)) return 'canary'
  if (KNOWN_CHANNELS.has(label)) return label
  throw new Error(
    `prerelease identifier "${label}" maps to no known dist-tag ` +
      `(${[...KNOWN_CHANNELS].sort().join(', ')}). Publishing it as "latest" would ` +
      `clobber the stable line — pass --dist-tag <name> to choose one explicitly.`,
  )
}

// ─────────────────────────────────────────────────────────────────────────────
// CHANGELOG
// ─────────────────────────────────────────────────────────────────────────────

const escapeRe = (value) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

/**
 * The body of a changelog's section for one version, up to the next `##` heading or `---`
 * rule. Matches every common heading shape: `## [1.2.3] - 2026-08-17`, `## v1.2.3`,
 * `## 1.2.3 (2026-08-17)`.
 *
 * @returns {string | null} the section body, or null when there is no such section
 */
function changelogSection(text, version) {
  const heading = new RegExp(`^##\\s+\\[?v?${escapeRe(version)}\\]?(?![\\w.-])[^\\n]*$`, 'm')
  const match = heading.exec(text)
  if (!match) return null
  const rest = text.slice(match.index + match[0].length)
  const end = /^(?:## |---\s*$)/m.exec(rest)
  const body = (end ? rest.slice(0, end.index) : rest).trim()
  return body || null
}

/**
 * Version sections that sit above a newer one.
 *
 * Placement only keeps a changelog tidy going forward; a file already out of order stays
 * that way, and its disorder is invisible until a release lands somewhere surprising.
 *
 * @returns {string[]} the versions found out of order, newest-first order being expected
 */
function changelogOutOfOrder(text) {
  const versions = [...text.matchAll(/^## \[?v?(\d+\.\d+\.\d+(?:-[\w.]+)?)\]?/gm)].map((m) => m[1])
  return versions.filter((v, i) => i > 0 && compareVersions(versions[i - 1], v) < 0)
}

/**
 * The release candidates of a stable version that the changelog has sections for: for
 * `2.0.0`, the `2.0.0-rc.1` and `2.0.0-beta.3` headings.
 *
 * A stable release reads history from the last stable tag and generates its notes from
 * those commits, so wording someone edited into a candidate's section does not carry over.
 * The sections stay in the file; this is how the release notices they exist.
 *
 * @returns {string[]} the candidate versions, in file order
 */
function candidateSections(text, version) {
  const base = parseVersion(version)
  if (!base || base.pre.length) return []
  return [...text.matchAll(/^## \[?v?(\d+\.\d+\.\d+-[\w.]+)\]?/gm)]
    .map((m) => m[1])
    .filter((v) => {
      const parsed = parseVersion(v)
      return (
        parsed &&
        parsed.major === base.major &&
        parsed.minor === base.minor &&
        parsed.patch === base.patch
      )
    })
}

/** The `## ` heading offsets in a changelog, in file order. */
const sectionOffsets = (text) => [...text.matchAll(/^## .*$/gm)].map((m) => m.index)

/** True when the changelog already has a `## [version]` heading, empty body or not. */
const hasVersionHeading = (text, version) =>
  new RegExp(`^##\\s+\\[?v?${escapeRe(version)}\\]?(?![\\w.-])`, 'm').test(text)

/**
 * Place a version's section where it belongs: above the first section whose version is
 * lower, rather than wherever the file happens to start.
 *
 * Blindly inserting at the top is correct only while the file is already newest-first. A
 * changelog that drifts out of order once then stays that way, and every release makes it
 * worse — which is how a released version ends up sitting between two older ones.
 */
function insertChangelogSection(text, version, date, body) {
  const entry = `## [${version}] - ${date}\n\n${body}\n`
  const offsets = sectionOffsets(text)
  let comparable = false
  for (const offset of offsets) {
    const heading = /^## \[?v?([\d.]+(?:-[\w.]+)?)\]?/m.exec(
      text.slice(offset, text.indexOf('\n', offset)),
    )
    // Headings that carry no version — [Unreleased], and the date headings a changelog
    // that never adopted semver is made of — are not positions this can order against.
    if (!heading || !parseVersion(heading[1])) continue
    comparable = true
    if (compareVersions(version, heading[1]) > 0) {
      return `${text.slice(0, offset)}${entry}\n${text.slice(offset)}`
    }
  }
  // Falling out of the loop means every version section is newer, so the release belongs
  // at the foot. With nothing to compare against it belongs at the head instead: appending
  // to a date-headed changelog would file the release below its oldest entry. The head is
  // below [Unreleased], though, which stays the first section — a first release drafted into
  // a changelog holding only an empty [Unreleased] used to land above it.
  if (!comparable) {
    const unreleased = /^## \[?Unreleased\]?/i
    const first = offsets.find((offset) => !unreleased.test(text.slice(offset)))
    if (first !== undefined) return `${text.slice(0, first)}${entry}\n${text.slice(first)}`
  }
  const trimmed = text.trimEnd()
  return `${trimmed}\n\n${entry}`
}

/**
 * Write the link reference definitions a Keep a Changelog document's headings depend on.
 *
 * `## [1.2.3]` is a markdown link *reference*: without a matching `[1.2.3]: <url>` at the
 * foot of the file it renders as literal bracketed text. Sections were being written in
 * that shape and the definitions were never written at all, so every heading in every
 * changelog this tool has ever rolled is a dead reference.
 *
 * Every bracketed heading in the document gets one, not only the version being released,
 * so a changelog that never had them is repaired in one release rather than from here on.
 * Each version links to the diff since the version below it; the oldest links to its own
 * tag, having no predecessor to compare against. `[Unreleased]` compares the newest
 * version against `HEAD`.
 *
 * Definitions for labels that are not headings are left exactly where they are — those are
 * the author's own links, and this owns only what it can derive.
 *
 * @param {ReturnType<typeof remoteLinks>} links
 * @returns {string} the document with its definitions rewritten
 */
function withChangelogLinks(text, links, tagPrefix = '') {
  if (!links) return text
  const labels = [...text.matchAll(/^## \[([^\]]+)\]/gm)].map((m) => m[1])
  if (!labels.length) return text

  const versions = labels
    .filter((label) => parseVersion(label.replace(/^v/, '')))
    .sort((a, b) => compareVersions(b.replace(/^v/, ''), a.replace(/^v/, '')))
  const unreleased = labels.find((label) => /^unreleased$/i.test(label))

  const tagged = (label) => `${tagPrefix}${label.replace(/^v/, '')}`
  const definitions = []
  if (unreleased && versions.length) {
    definitions.push(`[${unreleased}]: ${links.compare(tagged(versions[0]), 'HEAD')}`)
  }
  versions.forEach((version, index) => {
    const previous = versions[index + 1]
    definitions.push(
      `[${version}]: ${
        previous ? links.compare(tagged(previous), tagged(version)) : links.tag(tagged(version))
      }`,
    )
  })
  if (!definitions.length) return text

  // Drop the existing definitions for the labels being rewritten, wherever they sit, so
  // running this twice produces the same document rather than a second copy.
  const managed = new Set([...(unreleased ? [unreleased] : []), ...versions])
  const body = text
    .split('\n')
    .filter((line) => {
      const label = /^\[([^\]]+)\]:\s/.exec(line)?.[1]
      return !(label && managed.has(label))
    })
    .join('\n')

  return `${body.trimEnd()}\n\n${definitions.join('\n')}\n`
}

/**
 * Promote `## [Unreleased]` to a released version and reopen an empty one above it.
 *
 * The section is lifted out and re-placed in version order, so a misplaced `[Unreleased]`
 * does not drag the new release into the middle of the file with it.
 *
 * @returns {string | null} the updated document, or null when there is nothing to roll
 */
function rollUnreleased(text, version, date) {
  // A heading for this version already exists — possibly with an empty body, which
  // `changelogSection` reports as absent. Rolling again would duplicate the heading.
  if (hasVersionHeading(text, version)) return null

  const heading = /^##\s+\[?Unreleased\]?[^\n]*$/im
  const match = heading.exec(text)
  if (!match) return null

  // An empty [Unreleased] has nothing to promote; rolling it produces an empty section.
  const after = text.slice(match.index + match[0].length)
  const next = /^## /m.exec(after)
  const body = (next ? after.slice(0, next.index) : after).trim()
  if (!body) return null

  // Remove the section wherever it sits, then place the release by version.
  const withoutUnreleased = text.slice(0, match.index) + (next ? after.slice(next.index) : '')
  const placed = insertChangelogSection(`${withoutUnreleased.trimEnd()}\n`, version, date, body)

  // A fresh [Unreleased] belongs above every release, whatever the file looked like before.
  const first = sectionOffsets(placed)[0] ?? placed.length
  return `${placed.slice(0, first)}## [Unreleased]\n\n${placed.slice(first)}`
}

// ─────────────────────────────────────────────────────────────────────────────
// JSON FILES
// ─────────────────────────────────────────────────────────────────────────────

const readJson = (path) => JSON.parse(readFileSync(path, 'utf8'))

/** The project's release.config.json, or {} when it has none. */
const readUserConfig = () =>
  existsSync('release.config.json') ? readJson('release.config.json') : {}

/**
 * Where a project keeps its version. The format is inferred from the file name, so the
 * common cases need nothing but a path:
 *
 *   *.json          the JSON `"version": "x.y.z"` field
 *   *.toml          the first `version = "x.y.z"` line — the `[package]` / `[project]`
 *                   table comes first in Cargo.toml and pyproject.toml
 *   anything else   the whole file is the version (a plain VERSION file)
 *
 * An explicit `pattern` overrides inference for formats not listed. Whatever the source,
 * it must capture the version in exactly one group, which is what gets replaced on write.
 */
const VERSION_PATTERNS = {
  json: /^\s*"version"\s*:\s*"([^"]*)"/m,
  toml: /^version\s*=\s*"([^"]*)"/m,
}

/** The project name in the same files, used for display and the registry lookup. */
const NAME_PATTERNS = {
  json: /^\s*"name"\s*:\s*"([^"]*)"/m,
  toml: /^name\s*=\s*"([^"]*)"/m,
}

/** @returns {string | null} the project name recorded beside the version */
function readNameFrom(entry) {
  const source = versionSource(entry)
  const kind = source.path.endsWith('.json')
    ? 'json'
    : source.path.endsWith('.toml')
      ? 'toml'
      : null
  if (!kind || !existsSync(source.path)) return null
  return NAME_PATTERNS[kind].exec(readFileSync(source.path, 'utf8'))?.[1] ?? null
}

/** Normalise a versionFile / versionFiles entry to { path, pattern }. */
const versionSource = (entry) => (typeof entry === 'string' ? { path: entry } : entry)

/**
 * Expand a path that may contain `*` segments into the paths that exist, in sorted order.
 *
 * A desktop app carries the same version in a per-platform config for every platform it
 * ships, and a Cargo workspace lists its members as `crates/*`. Writing those out one by
 * one is the config the glob replaces. `*` matches within a single path segment, which is
 * what both of those shapes need and is all Go's `filepath.Glob` — the shape changie's
 * `replacements` use — offers either.
 *
 * @returns {string[]} matching paths; a pattern with no `*` yields itself when it exists
 */
function expandPaths(pattern) {
  if (!pattern.includes('*')) return existsSync(pattern) ? [pattern] : []
  const absolute = pattern.startsWith('/')
  let current = [absolute ? '/' : '.']
  for (const segment of pattern.split('/').filter(Boolean)) {
    const next = []
    if (segment.includes('*')) {
      const shape = new RegExp(`^${segment.split('*').map(escapeRe).join('[^/]*')}$`)
      for (const dir of current) {
        let entries
        try {
          entries = readdirSync(dir).sort()
        } catch {
          continue
        }
        for (const entry of entries) if (shape.test(entry)) next.push(join(dir, entry))
      }
    } else {
      for (const dir of current) {
        const joined = join(dir, segment)
        if (existsSync(joined)) next.push(joined)
      }
    }
    current = next
  }
  return current
}

/**
 * crates.io's default ceiling on an uploaded `.crate`, in bytes: `10 * 1024 * 1024` in
 * crates.io's src/config/publish_limits.rs. The registry can raise it for one crate on
 * request, but a crate over it is otherwise refused at upload — after the tag and the push.
 */
const CRATES_IO_MAX_BYTES = 10 * 1024 * 1024

/**
 * The `cargo package` argv that builds exactly what a `cargo publish` command would upload,
 * so preflight can find a missing file or an oversized archive before anything is tagged.
 *
 * Deriving it from the publish command rather than guessing keeps the selection the same:
 * `-p`, `--workspace`, `--manifest-path`, `--features` and `--no-verify` mean the same thing
 * to both subcommands, so a workspace packages each crate it will publish. Only the flags
 * `cargo package` does not take are dropped (`--dry-run`, `--token`).
 *
 * `--locked` is added when the repository has a `Cargo.lock`: publishing verifies against
 * it, and a stale one is a failure better found now. Without a lockfile it would refuse
 * outright, and plenty of libraries do not commit one. `--allow-dirty` is added only when
 * the tree is dirty — preflight reports that on its own, or the commit step is about to
 * make it clean — so the package check still says something useful.
 *
 * A command that is not a plain `cargo publish …` (a pipeline, quoting, an env prefix) is
 * not taken apart: there is no reliable way to know what it uploads.
 *
 * @returns {string[] | null} args for `cargo`, or null when it cannot be derived
 */
function cargoPackageArgs(command, { dirty = false, lockfile = false } = {}) {
  if (!/^cargo\s+publish(?:\s|$)/.test(command.trim()) || /[;&|<>`$()'"\\]/.test(command)) {
    return null
  }
  const words = command.trim().split(/\s+/).slice(2)
  const args = ['package']
  for (let i = 0; i < words.length; i += 1) {
    const word = words[i]
    if (word === '--dry-run' || word === '-n' || word.startsWith('--token=')) continue
    if (word === '--token') {
      i += 1
      continue
    }
    args.push(word)
  }
  if (lockfile && !args.includes('--locked')) args.push('--locked')
  if (dirty && !args.includes('--allow-dirty')) args.push('--allow-dirty')
  return args
}

/**
 * The crates in a Cargo workspace whose version this bump owns: the members that inherit
 * it with `version.workspace = true`, which is how a workspace keeps its crates in step.
 *
 * A member pinning its own number is versioned separately and is left out, the same rule
 * the companion-manifest detection uses.
 *
 * @returns {string[]} crate names
 */
function workspaceCrates(manifestPath) {
  const text = readFileSync(manifestPath, 'utf8')
  const members = /^members\s*=\s*\[([\s\S]*?)\]/m.exec(text)?.[1]
  if (!members) return []
  const root = dirname(manifestPath)
  const names = []
  for (const entry of members.matchAll(/"([^"]+)"/g)) {
    for (const dir of expandPaths(join(root, entry[1]))) {
      const memberManifest = join(dir, 'Cargo.toml')
      if (!existsSync(memberManifest)) continue
      const member = readFileSync(memberManifest, 'utf8')
      if (!/^version(?:\.workspace)?\s*=\s*\{?\s*workspace\s*=\s*true/m.test(member)) continue
      const name = NAME_PATTERNS.toml.exec(member)?.[1]
      if (name) names.push(name)
    }
  }
  return names
}

/**
 * A lockfile records a version for every dependency — hundreds of them — so the first
 * `version = "…"` in the file belongs to whichever crate sorts first, not to this project.
 * Rewriting it corrupts an unrelated dependency, silently. Scope to the named package block.
 */
function cargoLockPattern(lockPath) {
  const sibling = join(dirname(lockPath), 'Cargo.toml')
  // A workspace root carries no `[package]` of its own; what it owns is every member that
  // inherits the version with `version.workspace = true`, and the lockfile records a
  // block for each of them.
  const crates = existsSync(sibling)
    ? [...new Set([readNameFrom({ path: sibling }), ...workspaceCrates(sibling)].filter(Boolean))]
    : []
  if (!crates.length) {
    throw new Error(
      `${lockPath} lists every dependency's version, so it needs to know which package is ` +
        `yours.\n  No Cargo.toml beside it naming a crate or a workspace member that ` +
        `inherits the version — give an explicit pattern:\n  { "path": "${lockPath}", ` +
        `"pattern": "name = \\"<crate>\\"\\nversion = \\"(.+)\\"" }`,
    )
  }
  const names = crates.map(escapeRe).join('|')
  return new RegExp(`\\[\\[package\\]\\]\\nname = "(?:${names})"\\nversion = "([^"]*)"`, 'g')
}

/** The regex for a source, or null when the whole file is the version. */
function patternFor({ path, pattern, all = false }) {
  if (pattern) return new RegExp(pattern, all ? 'mg' : 'm')
  if (basename(path) === 'Cargo.lock') return cargoLockPattern(path)
  if (path.endsWith('.json')) return VERSION_PATTERNS.json
  if (path.endsWith('.toml')) return VERSION_PATTERNS.toml
  return null
}

/** @returns {string | null} the version recorded in a source file */
function readVersionFrom(entry) {
  const source = versionSource(entry)
  return versionInText(source, readFileSync(source.path, 'utf8'))
}

/**
 * The version a source file's text carries, resolved the same way it will be written.
 *
 * Split from `readVersionFrom` so the text can come from somewhere other than the working
 * tree — `git show HEAD:<path>` — and still be read by the resolver the write uses.
 *
 * @returns {string | null}
 */
function versionInText(source, text) {
  const { kind, shape } = versionMode(source, text)
  if (kind === 'bare') return text.trim() || null
  if (kind === 'markers') {
    // The first line under a `version` marker is the one that carries the whole version;
    // a `major` or `date` marker carries only a piece of it.
    let scope = null
    for (const line of text.split('\n')) {
      const starting = MARKER_START.exec(line)?.[1]
      if (starting) {
        scope = starting
        continue
      }
      if (scope && MARKER_END.test(line)) {
        scope = null
        continue
      }
      const active = MARKER_INLINE.exec(line)?.[1] ?? scope
      if (active === 'version') {
        const found = MARKER_VERSION.exec(line)?.[0]
        if (found) return found
      }
    }
    return null
  }
  const match = shape.exec(text)
  return match ? match[1] : null
}

/**
 * Version markers: a comment naming the version, put on the line that carries it.
 *
 * A `pattern` can already reach any file, but writing one is a regex per file, and the
 * files that most want keeping in step — a README install line, a badge URL, a Dockerfile
 * tag, a Helm chart — are exactly the ones where a regex is fiddliest to get right and
 * easiest to get subtly wrong. release-please solved this with a marker comment on the
 * line instead, and the convention travels: the file says which of its numbers is the
 * version, so nothing outside it has to describe where that number sits.
 *
 *   npm i acme@1.2.3            <!-- x-release-kit-version -->
 *   FROM acme:1.2               # x-release-kit-minor
 *   Released 2026-08-20         <!-- x-release-kit-date -->
 *
 * A block form covers a run of lines, for a fenced example that should not carry a comment
 * on every line:
 *
 *   <!-- x-release-kit-start-version -->
 *   ```sh
 *   npm i acme@1.2.3
 *   ```
 *   <!-- x-release-kit-end -->
 */
// `version-date` comes first: the alternation is ordered, and `version` would otherwise
// match its prefix and leave the date alone.
const SCOPES = 'version-date|major|minor|patch|version|date'
const MARKER_INLINE = new RegExp(`x-release-kit-(${SCOPES})\\b`)
const MARKER_START = new RegExp(`x-release-kit-start-(${SCOPES})\\b`)
const MARKER_END = /x-release-kit-end\b/
const MARKER_VERSION = /\d+\.\d+\.\d+(?:-[0-9a-z.-]+)?(?:\+[0-9a-z.-]+)?/i
const MARKER_NUMBER = /\b\d+\b/
const MARKER_DATE = /\d{4}-\d{2}-\d{2}/

/** Whether a file opts into marker rewriting at all. */
const hasVersionMarkers = (text) => MARKER_INLINE.test(text) || MARKER_START.test(text)

/**
 * Rewrite the marked numbers in a file.
 *
 * A marker whose line carries nothing to replace is left alone rather than guessed at: a
 * heading above a block, or a comment on its own line, is a normal thing to find.
 *
 * @returns {string} the rewritten text
 */
function applyVersionMarkers(text, version, date) {
  const { major, minor, patch } = parseVersion(version)
  const replacements = {
    version: [MARKER_VERSION, version],
    major: [MARKER_NUMBER, String(major)],
    minor: [MARKER_NUMBER, String(minor)],
    patch: [MARKER_NUMBER, String(patch)],
    date: [MARKER_DATE, date],
  }
  // One line carrying both, which is the shape of an AppStream <release> tag.
  const versionAndDate = (line) => line.replace(MARKER_VERSION, version).replace(MARKER_DATE, date)
  let scope = null
  return text
    .split('\n')
    .map((line) => {
      const inline = MARKER_INLINE.exec(line)?.[1]
      const starting = MARKER_START.exec(line)?.[1]
      // A start marker opens a block; its own line is not rewritten, since the marker
      // comment is the whole content of it.
      if (starting) {
        scope = starting
        return line
      }
      if (scope && MARKER_END.test(line)) {
        scope = null
        return line
      }
      const active = inline ?? scope
      if (!active) return line
      if (active === 'version-date') return versionAndDate(line)
      const [shape, value] = replacements[active]
      return line.replace(shape, value)
    })
    .join('\n')
}

/**
 * Where a file keeps its version, most specific first: the `pattern` the entry was
 * configured with, the markers the file carries, the shape its extension implies, and —
 * for a plain `VERSION` file — being nothing but the version.
 *
 * Reading and writing both go through this, so they can never disagree about which of a
 * file's numbers is the version.
 *
 * @returns {{kind: 'pattern'|'markers'|'bare', shape: RegExp|null}}
 */
function versionMode(source, text) {
  if (source.pattern) return { kind: 'pattern', shape: patternFor(source) }
  if (hasVersionMarkers(text)) return { kind: 'markers', shape: null }
  const inferred = patternFor(source)
  return inferred ? { kind: 'pattern', shape: inferred } : { kind: 'bare', shape: null }
}

/**
 * Replace the version in a source file, touching nothing else: only the captured range is
 * rewritten, so formatting, key order and comments all survive.
 *
 * Four ways a file says where its version is, most specific first: the `pattern` it was
 * configured with, the markers it carries, the shape its extension implies, and — for a
 * plain `VERSION` file — being nothing but the version.
 *
 * @param {{dryRun?: boolean, date?: string}} [options] report the change without making
 *   it; the date written for a `x-release-kit-date` marker
 * @returns {boolean} whether the file needed changing
 */
function writeVersionInto(entry, version, { dryRun = false, date } = {}) {
  const source = versionSource(entry)
  const text = readFileSync(source.path, 'utf8')
  const { kind, shape } = versionMode(source, text)

  let updated
  if (kind === 'pattern') {
    if (!shape.test(text)) {
      if (source.optional) return false
      throw new Error(`${source.path} has no version matching ${shape}`)
    }
    shape.lastIndex = 0
    // A global pattern rewrites every match rather than the first: a Cargo.lock records
    // one block per crate, and a workspace bump owns all the members inheriting from it.
    updated = text.replace(shape, (match, captured) => {
      const at = match.indexOf(captured)
      return match.slice(0, at) + version + match.slice(at + captured.length)
    })
  } else if (kind === 'markers') {
    updated = applyVersionMarkers(text, version, date ?? new Date().toISOString().slice(0, 10))
  } else {
    // The last resort overwrites the file with the version, which is right for a VERSION
    // file and catastrophic for anything else. A file that is not already just a version
    // was listed by mistake, or wants a marker or a pattern — say so rather than shred it.
    const existing = text.trim()
    if (existing && !parseVersion(existing)) {
      throw new Error(
        `${source.path} is not a file containing only a version, and carries no ` +
          'x-release-kit-version marker.\n  Writing the version into it would replace ' +
          'everything else in it. Mark the line that holds the version, or give the entry ' +
          'a "pattern".',
      )
    }
    updated = `${version}\n`
  }

  if (updated === text) return false
  if (!dryRun) writeFileSync(source.path, updated)
  return true
}

// ─────────────────────────────────────────────────────────────────────────────
// ARGUMENTS
// ─────────────────────────────────────────────────────────────────────────────

// `next` is a modifier on the ordinary target resolution, not a mode of its own: it takes
// the same target argument and stops once the version is known.
const argv = process.argv.slice(PRINT_ONLY ? 3 : 2)
const BUMPS = new Set([
  'auto',
  'major',
  'minor',
  'patch',
  'premajor',
  'preminor',
  'prepatch',
  'prerelease',
])

const flag = (name) => argv.includes(name)
const option = (name) => {
  const index = argv.indexOf(name)
  return index === -1 ? undefined : argv[index + 1]
}

const dryRun = flag('--dry-run')
const assumeYes = flag('--yes') || flag('-y')
const onlySteps = option('--only')
const skippedSteps = option('--skip')
const explicitDistTag = option('--dist-tag')
const requestedPreid = option('--preid')
const autoCommit = flag('--commit')
const requestedNotesFile = option('--notes-file')
const requestedNotesSource = option('--notes')
const requestedAssistant = option('--assistant')
const requestedModel = option('--assistant-model')
const requestedEffort = option('--assistant-effort')

if (flag('--help') || flag('-h')) {
  console.log(USAGE)
  process.exit(0)
}

// --sync copies this file into other projects and exits; it touches no git state.
if (flag('--sync')) {
  // A URL's pathname is percent-encoded and keeps the leading slash before a Windows
  // drive letter, so a script installed under a directory with a space in its name — or
  // anywhere on Windows — was reported as "piped from stdin". fileURLToPath is the
  // inverse of what Node did to build import.meta.url.
  const self = fileURLToPath(import.meta.url)
  // Piped from stdin (`curl … | node -`) there is no file to copy: import.meta.url points
  // at a synthetic [eval] path. Say so instead of failing on a missing file.
  if (!existsSync(self)) {
    abort(
      '--sync copies this script from disk, and it was piped from stdin so there is no ' +
        'file to copy.\n  Run it from an installed copy instead: ' +
        'npx @entro314labs/release-kit --sync <dir>',
    )
  }
  const targets = argv.slice(argv.indexOf('--sync') + 1).filter((a) => !a.startsWith('-'))
  if (!targets.length) abort('--sync needs at least one project directory')

  const source = readFileSync(self, 'utf8')
  for (const target of targets) {
    const projectRoot = resolve(target)
    const destination = join(projectRoot, 'scripts', basename(self))
    if (destination === self) continue
    // Any directory can hold a vendored copy: a manifest is only needed to wire up a
    // script, which Rust, Python and Go projects do not have and do not need.
    if (!existsSync(projectRoot)) {
      warn(`${target}: no such directory — skipped`)
      continue
    }
    const current = existsSync(destination) ? readFileSync(destination, 'utf8') : null
    if (current === source) {
      note(`${target}: already up to date`)
      continue
    }
    if (!dryRun) {
      mkdirSync(join(projectRoot, 'scripts'), { recursive: true })
      writeFileSync(destination, source)
    }
    ok(`${target}: ${current === null ? 'installed' : 'updated'}${dryRun ? ' (dry run)' : ''}`)

    const manifestPath = join(projectRoot, 'package.json')
    if (existsSync(manifestPath)) {
      const scripts = readJson(manifestPath).scripts ?? {}
      if (!scripts.release) {
        warn(`${target}: add "release": "node scripts/${basename(self)}" to package.json`)
      }
    } else {
      note(`${target}: run it with \`node scripts/${basename(self)}\``)
    }
  }
  process.exit(0)
}

// lint-commits checks subjects and exits; like --sync it starts no release. It is handled
// before the positional parsing below because it takes a range, and a second positional is
// otherwise a mistake.
if (argv[0] === 'lint-commits') {
  const rest = argv.slice(1)
  const subjectAt = rest.indexOf('--subject')
  // This subcommand runs before `config` is bound, so it resolves its own.
  const lintConfig = { ...DEFAULTS, ...readUserConfig() }
  const ignored = lintConfig.ignoreCommits.map((pattern) => new RegExp(pattern, 'i'))

  let subjects
  let scope
  if (subjectAt !== -1) {
    // A squash merge takes its subject from the pull request title, which is therefore the
    // commit this repository will parse — and the one no commit-msg hook ever sees.
    const text = rest[subjectAt + 1]
    if (text === undefined) abort('--subject needs the text to check', 'COMMIT LINT FAILED')
    subjects = [{ hash: '', subject: text.trim() }]
    scope = null
  } else {
    if (!tryRead('git', ['rev-parse', '--show-toplevel'])) abort('not inside a git repository')
    const lastTag = lastReleaseTag({ prefix: lintConfig.tagPrefix ?? '' })
    const range =
      rest.find((arg) => !arg.startsWith('-')) ?? (lastTag ? `${lastTag}..HEAD` : 'HEAD')
    // Merges carry no prose of their own, and %s is enough: nothing here reads the body.
    const raw = tryRead('git', ['log', '--no-merges', '--format=%h%x1f%s', range])
    if (raw === null) {
      abort(
        `\`git log ${range}\` failed — is that a range in this repository?`,
        'COMMIT LINT FAILED',
      )
    }
    subjects = raw
      .split('\n')
      .filter(Boolean)
      .map((line) => {
        const [hash, subject = ''] = line.split('\u001F')
        return { hash: hash.trim(), subject: subject.trim() }
      })
      // The bookkeeping `commitsSinceLastTag` drops for the same reason: a release commit,
      // a merge or an autosquash marker is nobody's prose to fix.
      .filter(({ subject }) => subject && !ignored.some((re) => re.test(subject)))
    scope = range
  }

  const findings = lintSubjects(subjects)
  for (const { hash, subject, level, reason } of findings) {
    const label = level === 'error' ? red('error') : yellow('warn')
    console.log(`  ${label} ${hash ? `${dim(hash)} ` : ''}${subject}\n        ${dim(reason)}`)
  }
  const errors = findings.filter((f) => f.level === 'error').length
  if (errors) {
    abort(
      `${errors} subject${errors === 1 ? '' : 's'} the changelog and the version bump cannot read`,
      'COMMIT LINT FAILED',
    )
  }
  const counted = `${subjects.length} subject${subjects.length === 1 ? '' : 's'}`
  const unfiled = findings.length ? `, ${findings.length} unfiled` : ''
  ok(`${scope ? `${scope}: ` : ''}${counted} valid${unfiled}`)
  process.exit(0)
}

/**
 * Options that consume the argument after them. Without this list a positional target is
 * found by guessing, and `--only tag,push` gets read as the version to release.
 */
const VALUE_OPTIONS = new Set([
  '--only',
  '--skip',
  '--preid',
  '--dist-tag',
  '--notes',
  '--notes-file',
  '--assistant',
  '--assistant-model',
  '--assistant-effort',
])

/** Flags that take no value. With VALUE_OPTIONS, the whole vocabulary this file accepts. */
const BOOLEAN_FLAGS = new Set([
  '--dry-run',
  '--yes',
  '-y',
  '--commit',
  '--package',
  '--help',
  '-h',
  '--sync',
])

/** The version or bump target: the only argument that is neither a flag nor a flag's value. */
const positionals = []
for (let i = 0; i < argv.length; i += 1) {
  if (VALUE_OPTIONS.has(argv[i])) {
    i += 1
    continue
  }
  if (!argv[i].startsWith('-')) {
    positionals.push(argv[i])
    continue
  }
  // An unknown flag used to be dropped without a word, and `--auto` is the one people
  // reach for: it released whatever version package.json already carried, which is a
  // different release from the `auto` they asked for.
  if (!BOOLEAN_FLAGS.has(argv[i])) {
    const bare = argv[i].replace(/^-+/, '')
    const hint = BUMPS.has(bare)
      ? `\n  The target is positional: ${INVOCATION} ${bare}, not ${argv[i]}`
      : ''
    abort(`unknown flag: ${argv[i]}${hint}`)
  }
}
const target = positionals[0]
// A second positional is always a mistake, and silently ignoring it changes the release
// that runs — `release-kit auto assistant auto` must not quietly mean `release-kit auto`.
if (positionals.length > 1) {
  const extras = positionals.slice(1)
  const flagLike = extras.find((arg) => VALUE_OPTIONS.has(`--${arg}`))
  const hint = flagLike
    ? `\n  Flags are spelled with dashes: --${flagLike} ${extras[extras.indexOf(flagLike) + 1] ?? '<value>'}`
    : ''
  abort(`unexpected argument${extras.length > 1 ? 's' : ''}: ${extras.join(' ')}${hint}`)
}
// Only a pre* bump reads --preid. Anywhere else it was accepted and dropped, so
// `auto --preid beta` released a stable version to the `latest` dist-tag.
if (requestedPreid !== undefined && !target?.startsWith('pre')) {
  abort(
    `--preid only applies to prepatch, preminor, premajor and prerelease, not ${target ? `"${target}"` : 'a release with no target'}.\n` +
      `  For a ${requestedPreid} prerelease: release-kit prerelease --preid ${requestedPreid}`,
  )
}

// ─────────────────────────────────────────────────────────────────────────────
// SETUP
// ─────────────────────────────────────────────────────────────────────────────

const root = tryRead('git', ['rev-parse', '--show-toplevel'])
if (!root) abort('not inside a git repository')

/**
 * A release is scoped to the repository: the version, the tag and the push all belong to
 * one git history, so the package released is the one at the git root. `--package` scopes
 * it to the working directory instead — one package among several in the repository, as
 * release-train runs it. Its config, manifest, changelog, verify and publish are that
 * directory's; the commits it reads and the working tree it checks are limited to the
 * directory; and it tags `<name>@<version>` unless its config names a `tagPrefix`, so
 * packages sharing a history keep separate tags.
 */
const packageMode = flag('--package')

// Without --package, refuse a nested package rather than silently releasing the parent.
const localManifest = resolve('package.json')
const rootManifest = join(root, 'package.json')
if (!packageMode && existsSync(localManifest) && localManifest !== rootManifest) {
  abort(
    `${relative(root, localManifest)} is a nested package, but a release covers the whole ` +
      `repository.\n\n  Running here would release ${
        existsSync(rootManifest) ? readJson(rootManifest).name : 'the repository root'
      } instead.\n` +
      '  To release this package on its own — its own tag, commits, changelog and publish —\n' +
      '  run with --package (release-train does, for a repository holding several).',
  )
}
if (!packageMode) process.chdir(root)

/** The pathspec a package release limits `git log`, `git status` and `git add` to. */
const SCOPE = packageMode ? ['--', '.'] : []

const userConfig = readUserConfig()
const config = { ...DEFAULTS, ...userConfig }
const unknownKeys = Object.keys(config).filter((key) => !(key in DEFAULTS))
if (unknownKeys.length) abort(`release.config.json has unknown keys: ${unknownKeys.join(', ')}`)

/**
 * What each key has to hold. A known key with the wrong shape was accepted and then read as
 * if it were right: `"steps": "tag,push"` ran no step at all and still reported a release,
 * `"tagPrefix": null` tagged `null1.1.0`, and a string where an array belongs crashed with a
 * TypeError after the tag was pushed.
 */
const isString = (value) => typeof value === 'string'
const isStringOrNull = (value) => value === null || isString(value)
const isStringArray = (value) => Array.isArray(value) && value.every(isString)
const isObject = (value) => !!value && typeof value === 'object' && !Array.isArray(value)
const CONFIG_SHAPES = {
  steps: [isStringArray, 'an array of step names'],
  tagPrefix: [isString, 'a string'],
  branch: [isStringOrNull, 'a string, or null'],
  remote: [isString, 'a string'],
  changelog: [isStringOrNull, 'a string, or null'],
  versionFile: [
    (v) => v === undefined || isStringOrNull(v) || isObject(v),
    'a path, an object, or null',
  ],
  versionFiles: [
    (v) => Array.isArray(v) && v.every((f) => isString(f) || (isObject(f) && isString(f.path))),
    'an array of paths or { path, pattern } objects',
  ],
  publish: [
    (v) => v === undefined || isStringOrNull(v) || isStringArray(v),
    'a command, an array of commands, or null',
  ],
  commitMessage: [isString, 'a string'],
  releaseTitle: [isString, 'a string'],
  assets: [isStringArray, 'an array of paths'],
  assistant: [(v) => isStringOrNull(v) || isObject(v), 'a name, an object, or null'],
  notesFile: [isStringOrNull, 'a path, or null'],
  versioning: [
    (v) => ['conventional', 'always-patch', 'always-minor', 'always-major'].includes(v),
    'one of conventional, always-patch, always-minor, always-major',
  ],
  notes: [isString, 'a string'],
  hiddenTypes: [isStringArray, 'an array of commit types'],
  ignoreCommits: [isStringArray, 'an array of regexes'],
  verify: [isStringOrNull, 'a command, or null'],
  requireGreen: [(v) => typeof v === 'boolean', 'true or false'],
  hooks: [
    (v) => isObject(v) && Object.values(v).every((c) => isString(c) || isStringArray(c)),
    'an object of command strings or arrays of them',
  ],
}
const misshapen = Object.entries(CONFIG_SHAPES)
  .filter(([key, [valid]]) => !valid(config[key]))
  .map(([key, [, expected]]) => `  ${key} must be ${expected}, not ${JSON.stringify(config[key])}`)
if (misshapen.length)
  abort(`release.config.json has keys of the wrong type:\n${misshapen.join('\n')}`)
// A misspelled hook name is a hook that silently never runs, which is the failure mode
// this file refuses everywhere else it takes a name.
const unknownHooks = Object.keys(config.hooks ?? {}).filter((key) => !HOOKS.includes(key))
if (unknownHooks.length) {
  abort(
    `release.config.json has unknown hooks: ${unknownHooks.join(', ')}\n  Known: ${HOOKS.join(', ')}`,
  )
}

/**
 * The GitHub repository `remote` points at. Left to itself, gh picks a repository from the
 * checkout's remotes and prefers one named `upstream` — in a fork, the repository it was
 * forked from — so releases, release lookups and check runs would go there. A GH_REPO the
 * caller set wins.
 */
const githubRepo = process.env.GH_REPO || githubRepoOf(config.remote)
if (githubRepo) process.env.GH_REPO = githubRepo

/**
 * Which steps run: config provides the baseline, --only replaces it, --skip subtracts, and
 * --commit forces the step on when a steps config removed it. Unknown names are an
 * error rather than a silent no-op.
 */
const parseStepList = (value) =>
  value
    .split(',')
    .map((name) => name.trim())
    .filter(Boolean)

/**
 * The project's current version and name. Both normally come from package.json, but the
 * only Node-specific thing about a release is publishing: `versionFile` points at whatever
 * file this project keeps its version in, and `null` means the repository versions by git
 * tag alone and the version has to be passed explicitly.
 */
const manifest = existsSync('package.json') ? readJson('package.json') : null

/**
 * Files that identify a repository, most definitive first. The first one present is where
 * the version is read from and written to. `go.mod` is absent because Go modules carry no
 * version — the tag is the version.
 */
const MANIFESTS = ['package.json', 'pyproject.toml', 'Cargo.toml', 'VERSION']

/** Where this project keeps its version, when the config does not say. */
function detectVersionFile() {
  for (const candidate of MANIFESTS) if (existsSync(candidate)) return candidate
  return null
}

/**
 * Manifests that name an ecosystem, so a second one present means a second registry. A
 * bare VERSION file is deliberately not one: it names nothing, and a repository keeping an
 * unrelated VERSION beside its manifest should not be told the two disagree.
 */
const ECOSYSTEM_MANIFESTS = ['package.json', 'pyproject.toml', 'Cargo.toml']

/**
 * Some repositories release one source tree to two ecosystems at once — a Tauri plugin is
 * a crate and an npm package, a maturin project is a crate and a wheel — and carry the
 * version in both manifests. Those bump together with no config.
 *
 * The safety rule is that they must already agree. Two manifests on different versions are
 * two independent version lines, and dragging one to the other's number is a silent, wrong
 * release; say so and touch nothing instead.
 *
 * @returns {string[]} further files to keep in step with the primary version source
 */
function detectCompanionFiles(primaryPath, primaryVersion) {
  const companions = []
  // The lockfile pins the crate's own version, so a bump leaves it stale — whether
  // Cargo.toml is the version source or a manifest kept in step with one. A plain crate was
  // the case missed: `cargo publish` then refused the dirty lockfile, after the push.
  if (primaryPath === 'Cargo.toml' && existsSync('Cargo.lock')) companions.push('Cargo.lock')
  for (const candidate of ECOSYSTEM_MANIFESTS) {
    if (candidate === primaryPath || !existsSync(candidate)) continue
    const found = readVersionFrom({ path: candidate })
    if (found !== primaryVersion) {
      warn(
        `${candidate} is at ${found ?? 'no readable version'} while ${primaryPath} is at ` +
          `${primaryVersion}, so they are versioned separately — leaving ${candidate} alone.\n` +
          '       Add it to "versionFiles" in release.config.json to bump them together.',
      )
      continue
    }
    companions.push(candidate)
    // The lockfile pins the crate's own version too, so a bump leaves it stale.
    if (candidate === 'Cargo.toml' && existsSync('Cargo.lock')) companions.push('Cargo.lock')
  }
  return companions
}

/**
 * Where a language records no version of its own, a project that wants `--version` to work
 * keeps one in source instead: a Go module has only `go.mod`, which carries no version at
 * all, so the number lives in a `version.go` the tag is supposed to match.
 *
 * These mirror the tag rather than define it — `go get` resolves a tag, not a constant —
 * so they are detected as files to keep in step, never as the source of truth.
 *
 * A candidate is adopted only when it already carries the current version, the same rule
 * the companion manifests use. Here it does a second job: it rules out the `var Version =
 * "dev"` placeholder that a build replaces with -ldflags, which is not a version to bump
 * and is common enough that warning about it every release would be pure noise. Mismatches
 * are therefore skipped silently, unlike a manifest on its own version line.
 *
 * Anything outside this table is three lines of `versionFiles` config with a `pattern`;
 * this covers the convention that comes up without one.
 */
const VERSION_MIRRORS = [
  {
    // `const Version = "1.2.0"`, `var Version = "1.2.0"`, and the same inside a const
    // block or with an explicit `string` type.
    pattern: '^\\s*(?:const\\s+|var\\s+)?[Vv]ersion\\s*(?:string\\s*)?=\\s*"(.+)"',
    paths: ['version.go', 'internal/version/version.go', 'pkg/version/version.go'],
  },
]

/** @returns {{path: string, pattern: string}[]} source files already carrying `version` */
function detectVersionMirrors(version) {
  const found = []
  for (const { paths, pattern } of VERSION_MIRRORS) {
    for (const path of paths) {
      if (!existsSync(path)) continue
      if (readVersionFrom({ path, pattern }) === version) found.push({ path, pattern })
    }
  }
  return found
}

/**
 * The publish command implied by a project's manifest, but only where one ecosystem
 * obviously owns it. Python has several publishers (uv, twine, poetry, flit) and Go has
 * none, so those get nothing rather than a guess — publishing to the wrong registry is a
 * far worse failure than being asked to configure it.
 */
const PUBLISH_BY_MANIFEST = {
  'package.json': 'npm publish --tag %d',
  'Cargo.toml': 'cargo publish',
}

/**
 * A manifest that must not be published says so in itself. Detection honours that: a
 * private package or an unpublishable crate is one this repository releases by tag alone,
 * and detecting a command for it would attempt the one thing the manifest forbids.
 */
function detectablePublish(path) {
  if (basename(path) === 'package.json') return !readJson(path).private
  if (basename(path) === 'Cargo.toml') {
    const text = readFileSync(path, 'utf8')
    if (/^publish\s*=\s*false/m.test(text)) return false
    // A crate built only as a cdylib is a native extension module — what maturin and
    // napi-rs compile into a wheel or a .node — not a library anyone depends on from
    // crates.io. Its version travels with the package it is built into, which is why the
    // two match; publishing it to crates.io is the one thing nobody asked for.
    const crateTypes = /^crate-type\s*=\s*\[([^\]]*)\]/m.exec(text)?.[1]
    if (crateTypes?.includes('cdylib') && !crateTypes.includes('rlib')) return false
  }
  return true
}

// An explicit `versionFile: null` means "versions by tag" and must not be re-detected, so
// the distinction is between the key being absent and the key being set to null.
const configuredVersionFile = Object.hasOwn(userConfig, 'versionFile')
  ? userConfig.versionFile
  : detectVersionFile()
const versionFile = configuredVersionFile ? versionSource(configuredVersionFile) : null
// Only worth saying when it is not the conventional default.
if (
  !Object.hasOwn(userConfig, 'versionFile') &&
  versionFile &&
  versionFile.path !== 'package.json'
) {
  note(`version source: ${versionFile.path} (detected)`)
}

if (versionFile && !existsSync(versionFile.path)) {
  abort(`versionFile ${versionFile.path} does not exist`)
}

/**
 * Where a repository versions by tag alone — a Go module, a docs site — the latest tag is
 * the current version. Without this, `auto` and every bump have nothing to work from and
 * the version has to be typed out in full every time.
 */
function versionFromLastTag() {
  return releaseTags()[0]?.version ?? null
}

// A package's tags are `<name>@<version>`, the scheme release-train reads, unless its
// config names a prefix. Set before anything reads a tag.
if (packageMode && !Object.hasOwn(userConfig, 'tagPrefix')) {
  const name = manifest?.name ?? (versionFile ? readNameFrom(versionFile) : null)
  if (!name) {
    abort(
      '--package tags a release <name>@<version>, and no package name was found here.\n' +
        '  Set "tagPrefix" in this package\'s release.config.json.',
    )
  }
  config.tagPrefix = `${name}@`
}

const currentVersion = versionFile ? readVersionFrom(versionFile) : versionFromLastTag()
if (versionFile && !currentVersion) {
  abort(`could not read a version from ${versionFile.path}`)
}
if (currentVersion && !parseVersion(currentVersion)) {
  abort(`${versionFile.path} version "${currentVersion}" is not semver`)
}

/** Used for display, the registry lookup, and the %n token. */
const goModule = existsSync('go.mod')
  ? (/^module\s+(\S+)/m.exec(readFileSync('go.mod', 'utf8'))?.[1] ?? null)
  : null
const projectName =
  manifest?.name ??
  (versionFile ? readNameFrom(versionFile) : null) ??
  goModule ??
  basename(process.cwd())

/**
 * Manifests found beside the primary one that carry the same version. Detected only when
 * the project has said nothing about either key: a project that listed its own
 * `versionFiles` has already answered this question, and quietly appending to that answer
 * would release files it deliberately left out.
 */
const detecting =
  !!currentVersion &&
  !Object.hasOwn(userConfig, 'versionFile') &&
  !Object.hasOwn(userConfig, 'versionFiles')
const companionFiles = detecting
  ? [
      ...(versionFile ? detectCompanionFiles(versionFile.path, currentVersion) : []),
      ...detectVersionMirrors(currentVersion),
    ]
  : []
if (companionFiles.length) {
  config.versionFiles = companionFiles
  note(
    `also versioned in ${companionFiles.map((entry) => versionSource(entry).path).join(', ')} ` +
      '(detected)',
  )
}

/**
 * Every file the version is written into: the source of truth first, then the files kept
 * in step with it. A repository that versions by tag alone has no source of truth here and
 * may still have mirrors to write — a Go module's `version.go` is exactly that — so this
 * is what the version step works from, rather than `versionFile` being required.
 */
/**
 * Every file the version is written into, with `*` in a `versionFiles` path expanded to
 * the files it matches.
 *
 * A pattern matching nothing is an error rather than a quiet skip: it was written to keep
 * files in step, and silently keeping none of them in step is the failure it was meant to
 * prevent. `versionFile` is never globbed — the source of truth is one file, and a glob
 * that resolved to two would make which one wins an accident of directory order.
 */
const versionTargets = [
  ...(versionFile ? [versionSource(versionFile)] : []),
  ...config.versionFiles.map(versionSource).flatMap((source) => {
    if (!source.path.includes('*')) return [source]
    const matched = expandPaths(source.path)
    if (!matched.length) abort(`versionFiles pattern ${source.path} matched no files`)
    // A glob says "every file of this shape", and some of them legitimately carry no
    // version — a Tauri per-OS overlay holds only the keys it overrides. Being unable to
    // write one is expected here, unlike a path someone named on purpose.
    return matched.map((path) => Object.assign({}, source, { path, optional: true }))
  }),
]

// Same rule as versionFile: an explicit `publish: null` means "publish nothing" and is
// never re-detected. Unset means "work it out", and working it out can yield nothing.
if (!Object.hasOwn(userConfig, 'publish')) {
  // Preflight already reports "no publish command configured" when the step runs, so
  // there is nothing to say here — and `runs` is not resolved this early.
  //
  // Two manifests releasing in step means two registries: the npm command comes first
  // because it is the recoverable one — npm allows an unpublish for 72 hours, crates.io
  // never does — so a half-finished publish leaves the undoable half undone.
  const detected = [versionFile, ...companionFiles]
    .filter(Boolean)
    .map((entry) => versionSource(entry).path)
    .filter((path) => PUBLISH_BY_MANIFEST[basename(path)] && detectablePublish(path))
    .map((path) => PUBLISH_BY_MANIFEST[basename(path)])
  config.publish = detected.length ? detected : null
}

// Validate every name that was asked for, not just the ones that survive: a typo in
// --skip would otherwise delete nothing and silently run the step you meant to drop.
const requestedStepNames = [
  ...(onlySteps ? parseStepList(onlySteps) : []),
  ...(skippedSteps ? parseStepList(skippedSteps) : []),
  ...(Array.isArray(config.steps) ? config.steps : []),
]
const unknownSteps = [...new Set(requestedStepNames)].filter((name) => !STEPS.includes(name))
if (unknownSteps.length) {
  abort(`unknown step(s): ${unknownSteps.join(', ')}\n  Known steps: ${STEPS.join(', ')}`)
}

const steps = new Set(onlySteps ? parseStepList(onlySteps) : (config.steps ?? DEFAULT_STEPS))
if (skippedSteps) for (const name of parseStepList(skippedSteps)) steps.delete(name)
if (autoCommit) steps.add('commit')
const runs = (name) => steps.has(name)

/**
 * True when the commit step is off because a config `steps` list omits it — as opposed to
 * being switched off for this run with --skip or --only. Configs written before `commit`
 * became a default step omit it without ever having chosen to, so a dirty-tree refusal
 * caused by one deserves a hint that the flag-driven refusal does not: the flag user just
 * asked for exactly this.
 */
const commitExcludedByConfig =
  !runs('commit') &&
  !onlySteps &&
  !(skippedSteps && parseStepList(skippedSteps).includes('commit')) &&
  Array.isArray(config.steps) &&
  !config.steps.includes('commit')

/**
 * The drafting tool, resolved from --assistant then config. "auto" picks the first one
 * present on PATH; a named tool must be known and installed, otherwise it is an error
 * rather than a silent downgrade to no drafting.
 */
const assistantConfig =
  config.assistant && typeof config.assistant === 'object' ? config.assistant : {}
const assistantChoice =
  requestedAssistant ??
  (typeof config.assistant === 'string' ? config.assistant : assistantConfig.tool) ??
  'none'
const assistantModel = requestedModel ?? assistantConfig.model ?? null
const assistantEffort = requestedEffort ?? assistantConfig.effort ?? null
let assistantName = null
if (assistantChoice !== 'none' && assistantChoice !== null) {
  const candidates =
    assistantChoice === 'auto'
      ? Object.keys(ASSISTANTS)
      : [assistantChoice].filter((name) => {
          if (name in ASSISTANTS) return true
          abort(
            `unknown assistant "${name}" (known: ${Object.keys(ASSISTANTS).join(', ')}, auto, none)`,
          )
          return false
        })
  assistantName =
    candidates.find((name) => succeeds(ASSISTANTS[name].command, ASSISTANTS[name].probe)) ?? null
  if (!assistantName && assistantChoice !== 'auto') {
    abort(
      `assistant "${assistantChoice}" is configured but \`${ASSISTANTS[assistantChoice].command}\` is not on PATH`,
    )
  }
}
const assistant = assistantName ? ASSISTANTS[assistantName] : null

/**
 * Registries whose preflight can be run, keyed by the first word of the publish command.
 * Each declares how that CLI answers "who am I", "does this version already exist" and
 * "is this package there at all"; any may be null when the tool has no such notion. A
 * publish command outside this table (vsce, a shell pipeline) is run as written with no
 * preflight — it cannot be introspected, and guessing would invent failures.
 *
 * `exists` is what separates "that version was never published" from "the registry did not
 * answer". Both make the version lookup exit non-zero, and only the first one means the
 * release is unfinished — see `versionShipped`.
 */
const REGISTRIES = {
  npm: {
    whoami: ['whoami'],
    published: (name, v) => ['view', `${name}@${v}`, 'version'],
    exists: (name) => ['view', name, 'version'],
  },
  pnpm: {
    whoami: ['whoami'],
    published: (name, v) => ['view', `${name}@${v}`, 'version'],
    exists: (name) => ['view', name, 'version'],
  },
  bun: {
    whoami: ['pm', 'whoami'],
    published: (name, v) => ['pm', 'view', `${name}@${v}`, 'version'],
    exists: (name) => ['pm', 'view', name, 'version'],
  },
  // uv authenticates with a token from the environment rather than a logged-in session,
  // and skips duplicate uploads itself via --check-url, so there is no version lookup.
  uv: { env: ['UV_PUBLISH_TOKEN', 'UV_PUBLISH_PASSWORD'], login: 'set UV_PUBLISH_TOKEN' },
  // cargo has no "who am I": crates.io auth is a token, either in the environment or in
  // the credentials file `cargo login` writes. `cargo info` is the version lookup, and
  // exits non-zero for a version the index does not carry (cargo 1.82+).
  cargo: {
    env: ['CARGO_REGISTRY_TOKEN', 'CARGO_REGISTRIES_CRATES_IO_TOKEN'],
    credentials: [
      join(homedir(), '.cargo', 'credentials.toml'),
      join(homedir(), '.cargo', 'credentials'),
    ],
    login: 'run `cargo login`, or set CARGO_REGISTRY_TOKEN',
    published: (name, v) => ['info', `${name}@${v}`],
    exists: (name) => ['info', name],
  },
  // For Go the tag is the release; `go list` warms the module proxy and doubles as the
  // check for whether this version is already resolvable.
  go: {
    published: (name, v) => ['list', '-m', `${name}@${v}`],
    exists: (name) => ['list', '-m', `${name}@latest`],
  },
}

/**
 * Which manifest records the name a registry knows this project by, when it is not the one
 * `projectName` came from. They are not always the same string: a Tauri plugin publishes as
 * `@tauri-apps/plugin-x` on npm and `tauri-plugin-x` on crates.io, so looking the crate up
 * under its npm name would report every version as unpublished.
 */
const NAME_MANIFEST_BY_CLI = { cargo: 'Cargo.toml' }

function registryName(cli) {
  const manifest = NAME_MANIFEST_BY_CLI[cli]
  if (!manifest) return projectName
  const source = versionTargets.find((entry) => basename(entry.path) === manifest)
  return (source && readNameFrom(source)) ?? projectName
}

/**
 * `publish` is one command or several, because one source tree can own a package in more
 * than one ecosystem. They run in the configured order.
 */
const publishList = config.publish == null ? [] : [config.publish].flat()
if (publishList.some((entry) => typeof entry !== 'string')) {
  abort('publish must be a command string, an array of command strings, or null')
}

/**
 * One answer per version, per run: the lookups are network calls, and the same version is
 * asked about by the baseline walk and again by preflight.
 */
const shippedCache = new Map()

/**
 * Whether a version actually reached every registry this project publishes to.
 *
 * A tag is not a release. The tag and the push happen before the publish, so a publish that
 * fails — a failing prepublish gate, an expired npm session, a network drop — leaves the
 * version tagged, pushed and changelogged but absent from the registry. Nothing downstream
 * has it, and until this could be asked, nothing upstream knew.
 *
 * "Not there" and "could not ask" are the same exit code from every one of these CLIs, and
 * conflating them is dangerous in one direction only: reading an unreachable registry as
 * "nothing was ever published" would drag the notes baseline back through the whole
 * history. The bare-name lookup separates them — a package whose own name resolves is a
 * registry that answered.
 *
 * @param {string} v
 * @returns {boolean | null} null when nothing here can answer
 */
function versionShipped(v) {
  if (shippedCache.has(v)) return shippedCache.get(v)
  let answer = null
  for (const template of publishList) {
    const cli = template.trim().split(/\s+/)[0]
    const registry = REGISTRIES[cli]
    if (!registry?.published || !registry.exists) continue
    const name = registryName(cli)
    if (succeeds(cli, registry.published(name, v))) {
      answer ??= true
      continue
    }
    // One registry missing the version is enough: the release did not finish everywhere,
    // and the half that is missing is the half still owed to its consumers.
    if (succeeds(cli, registry.exists(name))) {
      answer = false
      break
    }
    answer = null
    break
  }
  shippedCache.set(v, answer)
  return answer
}

// A failed view can mean insufficient permissions, an outage or a missing
// release. Only an authenticated, complete listing establishes absence.
function githubReleaseExists(name, targetVersion) {
  if (succeeds('gh', ['release', 'view', name])) return true
  const tags = succeeds('gh', ['auth', 'status'])
    ? tryRead('gh', [
        'api',
        '--paginate',
        'repos/{owner}/{repo}/releases?per_page=100',
        '--jq',
        '.[].tag_name',
      ])
    : null
  if (tags === null) {
    abort(
      `Cannot verify GitHub release ${name}. Check authentication and release visibility. ` +
        `To finish the GitHub release after verifying the push and registry, run release-kit ${targetVersion}${packageMode ? ' --package' : ''}`,
    )
  }
  return tags.split('\n').includes(name)
}

/**
 * The release that was started and never finished: the newest tag, sitting at HEAD, whose
 * version never reached the registry.
 *
 * Re-running the same command is the documented way to recover from a release that died
 * partway through, and `auto` was the one target that could not: it resolves a version from
 * the commits since the last tag, finds none, and aborts with "nothing to release" — while
 * the thing left to do is the publish the previous run never got to.
 *
 * @returns {{name: string, version: string} | null}
 */
function unfinishedRelease() {
  const [newest] = releaseTags()
  if (!newest) return null
  const at = tryRead('git', ['rev-list', '-n', '1', `refs/tags/${newest.name}`])
  if (!at || at !== tryRead('git', ['rev-parse', 'HEAD'])) return null
  const shipped = versionShipped(newest.version)
  if (shipped === false) return { ...newest, missing: 'the registry' }
  // With no registry to ask — `publish: null`, or one that could not answer — the push is
  // the last step that leaves a mark to check. A tag at HEAD the remote does not have is a
  // release that died before or during the push.
  if (shipped === null && runs('push') && tagOnRemote(newest.name) === false) {
    return { ...newest, missing: config.remote }
  }
  if (
    target === 'auto' &&
    newest.version === currentVersion &&
    runs('release') &&
    !githubReleaseExists(newest.name, newest.version)
  ) {
    return { ...newest, missing: 'the GitHub release' }
  }
  return null
}

/**
 * Whether the remote has this tag: false only when it answered without it, null when it
 * could not be asked.
 *
 * @param {string} name
 * @returns {boolean | null}
 */
function tagOnRemote(name) {
  try {
    read('git', ['ls-remote', '--exit-code', '--tags', config.remote, `refs/tags/${name}`])
    return true
  } catch (err) {
    // --exit-code exits 2 for "no matching refs"; anything else is the remote not answering.
    return err.status === 2 ? false : null
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// RESOLVE THE TARGET VERSION
// ─────────────────────────────────────────────────────────────────────────────

say(
  bold(`${projectName} release`) +
    (dryRun ? `  ${yellow('(dry run — nothing will execute)')}` : ''),
)

/** What `auto` inferred, kept so preflight can show the reasoning. */
let autoBump = null

/** The tag of a previous release this run is finishing rather than starting. */
let resuming = null
/** What that release never reached: the registry, or the remote. */
let resumingMissing = null

/**
 * A release tagged at HEAD that never reached the registry, found while resolving a
 * relative bump. `auto` finishes such a release; a `patch`/`minor`/`major` cannot — it
 * would bump past it, tag a second version on the same commit, and leave the first one
 * unpublished for good. Preflight refuses it and names the command that finishes it.
 */
let unfinishedAtHead = null

/**
 * A release that died after the tag and before the publish is finished by re-running the
 * same command — but only while nothing new has happened. A commit or a working tree that
 * `--commit` is about to turn into one moves HEAD past the tag, and publishing then would
 * ship a tree the tag does not describe; that work belongs in the next version, which is
 * what the shipped-tag baseline makes sure it is released as.
 */
const wouldCommitMore = !!tryRead('git', ['status', '--porcelain', ...SCOPE]) && runs('commit')

let version
if (!target) {
  if (!currentVersion) {
    abort(
      'nothing to default to: this repository has no versionFile and no tag to read a ' +
        'version from.\n  Pass one explicitly: release-kit 1.2.3',
    )
  }
  version = currentVersion
} else if (target === 'auto') {
  if (!currentVersion) {
    abort(
      'auto has nothing to bump from: there is no versionFile and no tag to read a version ' +
        'from.\n  Pass the first version explicitly: release-kit 0.1.0',
    )
  }
  const pending = wouldCommitMore ? null : unfinishedRelease()
  if (pending) {
    ;({ name: resuming, version, missing: resumingMissing } = pending)
  } else {
    const { commits, lastTag } = commitsSinceLastTag({ shipped: true })
    if (!commits.length) {
      abort(
        `no releasable commits since ${lastTag ?? 'the start of the project'} — nothing to release`,
      )
    }
    autoBump = inferBump(commits, currentVersion, config.versioning)
    if (autoBump.releaseAs) {
      if (!parseVersion(autoBump.releaseAs)) {
        abort(`Release-As: ${autoBump.releaseAs} in a commit is not a semver version`)
      }
      version = autoBump.releaseAs
    } else {
      version = incrementVersion(
        currentVersion,
        autoBump.bump,
        requestedPreid ?? preidOf(currentVersion),
      )
    }
  }
} else if (BUMPS.has(target)) {
  if (!currentVersion) {
    abort(
      `a ${target} bump has nothing to bump from: no versionFile, and no tag to read a ` +
        'version from.\n  Pass the version explicitly instead.',
    )
  }
  const preid = requestedPreid ?? preidOf(currentVersion)
  if (target.startsWith('pre') && !preid) {
    abort(
      `a ${target} bump from a stable version needs --preid <${[...KNOWN_CHANNELS].sort().join('|')}>`,
    )
  }
  // The same question `auto` asks, with the opposite answer: `auto` finishes the release
  // it finds at HEAD, a named bump would skip past it. Recorded here, refused in preflight
  // with the rest.
  unfinishedAtHead = wouldCommitMore ? null : unfinishedRelease()
  version = incrementVersion(currentVersion, target, preid)
} else if (parseVersion(target)) {
  version = target
} else {
  abort(`"${target}" is neither a semver version nor a bump (${[...BUMPS].join(', ')})`)
}

const tag = `${config.tagPrefix}${version}`
if (PRINT_ONLY) {
  console.log(version)
  process.exit(0)
}

const isPrerelease = parseVersion(version).pre.length > 0
const bumping = versionTargets.length > 0 && version !== currentVersion && runs('version')

let distTag
try {
  distTag = distTagFor(version, explicitDistTag)
} catch (err) {
  abort(err.message)
}

const expandWith = (template, transform) =>
  template
    .replaceAll('%v', transform(version))
    .replaceAll('%t', transform(tag))
    .replaceAll('%n', transform(projectName))
    .replaceAll('%d', transform(distTag))

/** Expand tokens for a message or title, which never reaches a shell. */
const expand = (template) => expandWith(template, (value) => value)

/**
 * Expand tokens for the `publish` command line, which does reach a shell. The values are
 * single-quoted so a version or dist-tag carrying shell metacharacters (a crafted
 * package.json, a hand-typed `--tag`) is passed through as one literal argument.
 */
const shellQuote = (value) => `'${value.replaceAll("'", `'\\''`)}'`
const expandShell = (template) => expandWith(template, shellQuote)

/**
 * Run a lifecycle hook, if the project configured one.
 *
 * Anything a hook leaves modified is staged for the release commit. Preflight has already
 * established that the tree was clean (or that the `commit` step is committing all of it),
 * so a file that is dirty now was produced by this release and belongs in it — which is
 * what makes `afterVersion` useful for regenerating a file derived from the version.
 *
 * @param {string} name one of HOOKS
 */
function runHook(name) {
  const configured = config.hooks?.[name]
  if (!configured) return
  const commands = Array.isArray(configured) ? configured : [configured]
  step(`Hook ${name}`)
  for (const command of commands) mutateShell(expandShell(command))
  if (dryRun) return
  for (const path of dirtyPaths()) if (!staged.includes(path)) staged.push(path)
}

/**
 * Paths git reports as changed, whatever the change is.
 *
 * The status column cannot be sliced at a fixed offset: the capture is trimmed, which
 * strips the leading space off the first entry only, so ` M file` arrives as `M file`
 * while the rest keep theirs. Split on the gap after the code instead.
 */
function dirtyPaths() {
  return (
    (tryRead('git', ['status', '--porcelain', ...SCOPE]) ?? '')
      .split('\n')
      .map((line) => /^\s*\S{1,2}\s+(.+)$/.exec(line)?.[1]?.trim())
      .filter(Boolean)
      // A rename reads as "old -> new"; the new path is the one to stage.
      .map((path) => path.split(' -> ').at(-1))
      // Porcelain paths are relative to the repository root; everything they are compared
      // with and staged as is relative to the working directory, which --package moves.
      .map((path) => relative(process.cwd(), join(root, path)))
  )
}

/** Each publish command with the CLI it drives, that CLI's preflight row, and its name. */
const publishTargets = runs('publish')
  ? publishList.map((template) => {
      const command = expandShell(template)
      const cli = command.trim().split(/\s+/)[0]
      return { command, cli, registry: REGISTRIES[cli] ?? null, name: registryName(cli) }
    })
  : []

/** npm-family commands are the ones a `"private": true` package.json forbids. */
const NPM_CLIS = new Set(['npm', 'pnpm', 'bun'])

/**
 * CI publishing over OIDC ("trusted publishing") carries no token at all: `whoami` fails
 * while `publish` succeeds. Demanding a login there would abort a perfectly valid release.
 * GitHub Actions exposes the OIDC request variables; GitLab CI and CircleCI set
 * NPM_ID_TOKEN. See https://docs.npmjs.com/trusted-publishers
 */
const isTrustedPublishing =
  (process.env.GITHUB_ACTIONS === 'true' &&
    !!process.env.ACTIONS_ID_TOKEN_REQUEST_URL &&
    !!process.env.ACTIONS_ID_TOKEN_REQUEST_TOKEN) ||
  !!process.env.NPM_ID_TOKEN

console.log(
  `  ${dim(`${currentVersion ?? '(no version file)'} → ${version}   tag ${tag}   dist-tag ${distTag}`)}`,
)
console.log(`  ${dim(`steps: ${STEPS.filter(runs).join(' → ')}`)}`)

// ─────────────────────────────────────────────────────────────────────────────
// PREFLIGHT — every check runs, then it aborts once with all of the failures
// ─────────────────────────────────────────────────────────────────────────────

step('Preflight')

const problems = []
const fail = (message) => {
  console.log(`  ${red('fail')} ${message}`)
  problems.push(message)
}

if (autoBump) {
  const reason = autoBump.releaseAs
    ? `Release-As: ${autoBump.releaseAs} in a commit`
    : autoBump.breaking.length
      ? `${autoBump.breaking.length} breaking change(s)`
      : autoBump.features.length
        ? `${autoBump.features.length} feature(s), no breaking changes`
        : 'no features or breaking changes'
  ok(`auto: ${autoBump.bump} — ${reason}`)
  for (const subject of [...autoBump.breaking, ...autoBump.features].slice(0, 5)) {
    console.log(dim(`       ${subject}`))
  }
}

if (resuming) {
  ok(`finishing ${resuming}: it was tagged, but never reached ${resumingMissing}`)
}

if (unfinishedAtHead) {
  fail(
    `${unfinishedAtHead.name} is tagged at HEAD but never reached ${unfinishedAtHead.missing}, and a ` +
      `${target} bump would release ${version} from the same commit and leave it that way.\n` +
      `       Finish it instead: re-run with no target, or with auto.`,
  )
}

// A run that wrote the version and died before its release commit — a failing lockfile
// refresh, an afterVersion hook, a commit hook — leaves the bump on disk and nowhere
// else. The current version is then read from that file, and a relative bump counts from
// it: `minor` after a dead `minor` released 1.2.0 with 1.1.0 tagged nowhere, its changelog
// section documenting a version that never existed. Only a bump is affected; an explicit
// version, or none, releases what is on disk and the commit step carries it.
if (target && BUMPS.has(target) && versionFile && currentVersion) {
  const committed = tryRead('git', ['show', `HEAD:${versionFile.path}`])
  const headVersion = committed === null ? null : versionInText(versionFile, committed)
  if (headVersion && headVersion !== currentVersion) {
    fail(
      `${versionFile.path} says ${currentVersion} on disk but ${headVersion} at HEAD — an ` +
        `uncommitted version bump, which a ${target} bump would count from and skip past.\n` +
        `       Finish it with \`${INVOCATION} ${currentVersion}\`, or restore the file: ` +
        `git restore ${versionFile.path}`,
    )
  }
}

// A previous release that never shipped is not history — its commits are still owed to
// whoever installs this package, and they are in this release's range because of it. Say
// so: the changelog keeps the section that was written for that version, and a section
// naming a version no registry carries is worth a human deciding about.
const absorbed = absorbedReleaseTags({ stable: !isPrerelease }).filter(
  (entry) => entry.version !== version,
)
// Not when the run is being refused for exactly this: saying the commits ship in a
// version that will not be released contradicts the failure above it.
if (absorbed.length && !unfinishedAtHead) {
  const names = absorbed.map((entry) => entry.name).join(', ')
  const many = absorbed.length > 1
  const existingChangelog =
    config.changelog && existsSync(config.changelog) ? readFileSync(config.changelog, 'utf8') : null
  const documented = absorbed
    .filter((entry) => existingChangelog && changelogSection(existingChangelog, entry.version))
    .map((entry) => entry.version)
  const stale = documented.length
    ? `\n       ${config.changelog} still documents ${documented.join(', ')} — ${
        documented.length > 1 ? 'versions' : 'a version'
      } no registry carries. Fold ${
        documented.length > 1 ? 'those sections' : 'that section'
      } into ${version} by hand.`
    : ''
  warn(
    `${names} ${many ? 'were' : 'was'} tagged but never published, so ${version} ships ${
      many ? 'their' : 'its'
    } commits as well as its own.${stale}`,
  )
}

// Writing the version is the first mutating step, and it used to discover a file it
// could not write *while writing the others* — aborting with a raw stack trace after
// some of them had already changed. Every target is checked here instead.
if (bumping) {
  for (const source of versionTargets) {
    if (!existsSync(source.path)) {
      fail(`versionFiles entry ${source.path} does not exist`)
      continue
    }
    if (source.optional) continue
    const text = readFileSync(source.path, 'utf8')
    // Resolving the mode can itself refuse — a Cargo.lock with nothing beside it to say
    // which crate is yours — and the write step must not be where that is discovered.
    let mode
    try {
      mode = versionMode(source, text)
    } catch (err) {
      fail(err.message)
      continue
    }
    const { kind, shape } = mode
    if (kind === 'pattern' && !shape.test(text)) {
      fail(
        `${source.path} has no version for release-kit to replace.\n` +
          '       Remove it from versionFiles, mark the line with x-release-kit-version, ' +
          'or give the entry a "pattern".',
      )
    } else if (kind === 'bare' && text.trim() && !parseVersion(text.trim())) {
      // The whole-file mode is right for a VERSION file and catastrophic for anything
      // else. `writeVersionInto` refuses it too, but by then the files before it in the
      // list have already changed.
      fail(
        `${source.path} is not a file containing only a version, and carries no ` +
          'x-release-kit-version marker.\n       Writing the version into it would replace ' +
          'everything else in it. Mark the line that holds the version, or give the entry ' +
          'a "pattern".',
      )
    }
  }
}

// A configured list is never extended, so a Cargo.toml written without the Cargo.lock beside
// it leaves the lockfile on the old version. Publishing is where that breaks: `cargo publish`
// refuses a dirty tree, after the tag and the push. Say so before either.
if (bumping && publishTargets.some((target) => target.cli === 'cargo')) {
  const written = new Set(versionTargets.map((source) => source.path))
  for (const source of versionTargets) {
    if (basename(source.path) !== 'Cargo.toml') continue
    const lockPath = join(dirname(source.path), 'Cargo.lock')
    if (written.has(lockPath) || !existsSync(lockPath)) continue
    let recorded = null
    try {
      recorded = readVersionFrom({ path: lockPath })
    } catch {
      // A lockfile with nothing beside it to scope by: not this check's question.
    }
    if (recorded && recorded !== version) {
      fail(
        `${lockPath} records ${readNameFrom(source) ?? 'the crate'} ${recorded}, and nothing ` +
          `will bump it — \`cargo publish\` would refuse the stale lockfile after the push.\n` +
          `       Add "${lockPath}" to versionFiles in release.config.json.`,
      )
    }
  }
}

if (bumping && currentVersion && compareVersions(version, currentVersion) <= 0) {
  fail(`${version} is not greater than the current version ${currentVersion}`)
} else if (bumping && currentVersion) {
  ok(`version ${currentVersion} → ${version}`)
} else if (bumping) {
  // No manifest and no tag to read a version from, but files to write one into.
  ok(`writing ${version} into ${versionTargets.map((source) => source.path).join(', ')}`)
} else if (versionTargets.length && version !== currentVersion) {
  // The version step is off and the target is not what the files say. The tag would name
  // one version and the manifest — which is what `npm publish` sends and what the build
  // compiles in — another. There is no release in which those two are allowed to differ.
  const files = versionTargets.map((source) => source.path).join(', ')
  fail(
    `the version step is not selected, but ${version} is not the version in ${files}` +
      `${currentVersion ? ` (${currentVersion})` : ''}.\n` +
      '       The tag would say one version and the files another. Add "version" to the ' +
      'steps, or release the version already there.',
  )
} else if (versionFile) {
  ok(`releasing the version already in ${versionFile.path} (${version})`)
} else {
  ok(`releasing ${version} (no version file; the tag is the version)`)
}

const dirty = tryRead('git', ['status', '--porcelain', ...SCOPE])
if (dirty === null) fail('could not read git status')
else if (dirty && runs('commit')) {
  const entries = dirty.split('\n')
  ok(`working tree has ${entries.length} change(s) — will be committed first`)
  console.log(dim(indent(formatStatus(dirty))))
  if (!assistant) {
    note(
      'no assistant configured: the commit message will name the files — ' +
        '`--assistant auto` drafts a real one',
    )
  }
  // One commit gets one subject. A change set spanning several top-level directories is
  // usually several pieces of work, and no honest Conventional Commits subject covers it.
  const areas = new Set(
    entries.map(
      (entry) => entry.trim().split(/\s+/).slice(1).join(' ').replaceAll('"', '').split('/')[0],
    ),
  )
  if (areas.size > 2) {
    warn(
      `these span ${areas.size} top-level paths (${[...areas].slice(0, 4).join(', ')}${areas.size > 4 ? ', …' : ''}), ` +
        'which is usually more than one piece of work.\n' +
        '       One commit gets one subject: consider committing them yourself, then ' +
        'releasing with --skip commit.',
    )
  }
} else if (dirty) {
  const hint = commitExcludedByConfig
    ? '\n       The steps list in release.config.json omits `commit` (it may predate ' +
      'commit becoming\n       a default step). Add "commit" to it, or pass --commit ' +
      'to commit these now.'
    : ''
  fail(`working tree is not clean:\n${indent(formatStatus(dirty))}${hint}`)
} else ok('working tree clean')

if (assistant) {
  const detail = [
    assistantModel && `model ${assistantModel}`,
    assistantEffort && `effort ${assistantEffort}`,
  ]
    .filter(Boolean)
    .join(', ')
  ok(`assistant: ${assistantName}${detail ? ` (${detail})` : ''}`)
  if (assistantModel && !assistant.model)
    warn(`${assistantName} takes no model flag — --assistant-model ignored`)
  if (assistantEffort && !assistant.effort)
    warn(`${assistantName} takes no effort flag — --assistant-effort ignored`)
}

const branch = tryRead('git', ['rev-parse', '--abbrev-ref', 'HEAD'])
// A detached HEAD has no branch to push, and reports itself as the literal "HEAD", which
// would otherwise be compared against config.branch and pushed as a ref of that name.
const detached = branch === 'HEAD'
if (!branch) fail('could not read the current branch')
else if (detached) {
  fail('HEAD is detached — a release needs a branch to push. Check one out first.')
} else if (config.branch && branch !== config.branch) {
  fail(
    `on '${branch}', expected '${config.branch}'.\n` +
      `       Check out ${config.branch}, or set "branch" in release.config.json to ` +
      `"${branch}" (or null to release from any branch).`,
  )
} else ok(`on ${branch}`)

// A shallow clone (CI checkouts default to depth 1) is only a problem when it truncates
// the history the release actually reads. Whether it does is checked after the fetch
// below, where the answer is most accurate.
const shallow = tryRead('git', ['rev-parse', '--is-shallow-repository']) === 'true'

if (!succeeds('git', ['remote', 'get-url', config.remote])) {
  fail(
    `no '${config.remote}' remote configured.\n` +
      `       Add it: git remote add ${config.remote} <url> — or set "remote" in ` +
      'release.config.json to the one this repository pushes to.',
  )
} else {
  ok(`remote ${config.remote}`)
  // Fetch so the tag and behind-remote checks below see the real remote state.
  if (!succeeds('git', ['fetch', '--quiet', '--tags', config.remote])) {
    fail(`could not fetch from ${config.remote}`)
  } else if (branch && !detached) {
    const upstream = `${config.remote}/${branch}`
    if (!succeeds('git', ['rev-parse', '--verify', '--quiet', `refs/remotes/${upstream}`])) {
      note(`${upstream} does not exist yet — the push will create it`)
    } else {
      const behind = tryRead('git', ['rev-list', '--count', `HEAD..${upstream}`])
      if (behind === null) fail(`could not compare HEAD with ${upstream}`)
      else if (behind !== '0') fail(`${behind} commit(s) behind ${upstream} — pull first`)
      else ok(`up to date with ${upstream}`)
    }
  }
}

/**
 * Check run conclusions that mean the commit is not fit to release. `stale` is GitHub giving
 * up on a run that never finished, which is not a pass either.
 */
const RED_CONCLUSIONS = new Set(['failure', 'cancelled', 'timed_out', 'action_required', 'stale'])

/**
 * Whether GitHub reports the commit being released as green — the gate `requireGreen` opts
 * into, so a release cannot be cut from a commit CI failed on or has not finished with.
 *
 * Both of GitHub's check systems are read. Check runs are what Actions and GitHub Apps
 * report; commit statuses are the older API that external CI (Buildkite, Jenkins, older
 * integrations) still posts to. Reading only one would call a commit green while the other
 * system has it red. The combined status's own `state` is not used: it says `pending` for a
 * commit with no statuses at all, so the individual statuses are what count.
 *
 * Only `success` counts as a pass. `neutral` and `skipped` are not failures, but a commit
 * whose every check was skipped has not been verified by anything, and zero checks is the
 * same answer — both are refused rather than read as green.
 *
 * When this runs inside GitHub Actions, the job running it is itself an unfinished check run
 * on the same commit — the `workflow_run` recipe in the README releases exactly the commit
 * it runs on — and waiting for it would wait forever. Check runs belonging to the current
 * workflow run are therefore skipped; jobs in the same workflow are what `needs:` orders.
 *
 * `{owner}/{repo}` is filled in by gh from the checkout, the same way `gh release create`
 * resolves the repository the release step publishes to.
 */
function checkHeadIsGreen(sha) {
  const api = (path, jq) => tryRead('gh', ['api', '--paginate', path, '--jq', jq])
  const checkRuns = api(
    `repos/{owner}/{repo}/commits/${sha}/check-runs?per_page=100`,
    '.check_runs[] | [.name, .status, (.conclusion // ""), (.details_url // "")] | @tsv',
  )
  const statuses = api(
    `repos/{owner}/{repo}/commits/${sha}/status?per_page=100`,
    '.statuses[] | [.context, .state] | @tsv',
  )
  if (checkRuns === null || statuses === null) {
    fail(`requireGreen: could not read the checks on ${sha.slice(0, 8)} from GitHub (gh api)`)
    return
  }
  const ownRun =
    process.env.GITHUB_ACTIONS === 'true' && process.env.GITHUB_RUN_ID
      ? `/actions/runs/${process.env.GITHUB_RUN_ID}/`
      : null
  const rows = (text) =>
    text
      .split('\n')
      .filter((line) => line.trim())
      .map((line) => line.split('\t'))

  const red = []
  const waiting = []
  let passed = 0
  for (const [name, status, conclusion, url = ''] of rows(checkRuns)) {
    if (ownRun && url.includes(ownRun)) continue
    if (status !== 'completed') waiting.push(`${name} (${status})`)
    else if (RED_CONCLUSIONS.has(conclusion)) red.push(`${name} (${conclusion})`)
    else if (conclusion === 'success') passed += 1
  }
  for (const [context, state] of rows(statuses)) {
    if (state === 'failure' || state === 'error') red.push(`${context} (${state})`)
    else if (state === 'pending') waiting.push(`${context} (pending)`)
    else if (state === 'success') passed += 1
  }

  const at = `HEAD (${sha.slice(0, 8)})`
  if (red.length) {
    fail(`requireGreen: ${at} is not green — ${red.join(', ')}`)
  } else if (waiting.length) {
    fail(
      `requireGreen: checks on ${at} have not finished — ${waiting.join(', ')}.\n` +
        '       Wait for them to complete, then re-run.',
    )
  } else if (!passed) {
    fail(
      `requireGreen: no check has passed on ${at} — nothing has verified it.\n` +
        '       Push it and wait for CI, or turn requireGreen off for a repository without CI.',
    )
  } else {
    ok(`${at} is green (${passed} check${passed === 1 ? '' : 's'} passed)`)
  }
}

// Opt-in: the commit being released has to be one CI has seen and passed. That means it is
// on the remote — a local commit has no checks to read — and that what the commit step is
// about to add is not part of the release, since CI never saw that either.
if (config.requireGreen) {
  const upstream = branch && !detached ? `${config.remote}/${branch}` : null
  const sha = tryRead('git', ['rev-parse', 'HEAD'])
  const onRemote =
    upstream && succeeds('git', ['rev-parse', '--verify', '--quiet', `refs/remotes/${upstream}`])
  const ahead = onRemote ? tryRead('git', ['rev-list', '--count', `${upstream}..HEAD`]) : null
  if (dirty && runs('commit')) {
    fail(
      'requireGreen: the working tree would be committed and released without CI having ' +
        'run on it.\n       Commit and push it, wait for the checks, then release.',
    )
  }
  if (!succeeds('gh', ['--version']) || !succeeds('gh', ['auth', 'status'])) {
    fail('requireGreen reads the checks with `gh`, which is not installed or not authenticated')
  } else if (!onRemote) {
    fail(
      `requireGreen: ${upstream ?? 'this branch'} does not exist on ${config.remote}, so no ` +
        'check has run on HEAD. Push it and wait for CI.',
    )
  } else if (ahead !== '0') {
    fail(
      `requireGreen: HEAD is ${ahead ?? 'an unknown number of'} commit(s) ahead of ` +
        `${upstream}, so CI has not seen it. Push it and wait for the checks. \`git push --no-follow-tags ${config.remote} refs/heads/${branch}:refs/heads/${branch}\`, then release-kit ${version}${packageMode ? ' --package' : ''}.`,
    )
  } else if (sha) {
    checkHeadIsGreen(sha)
  }
}

// If the previous release tag is reachable from HEAD, a shallow clone hides nothing the
// release reads — notes and `auto` see the whole span. No reachable tag means the history
// is provably truncated: `auto` would infer the bump from a fraction of the commits, so
// that is a failure; commit-derived notes merely come out partial, so that is a warning.
let shallowHidesHistory = false
if (shallow) {
  const reachableTag = lastReleaseTag()
  shallowHidesHistory = !reachableTag
  if (reachableTag) {
    ok(
      `shallow clone, but history back to ${reachableTag} is visible — notes and auto are complete`,
    )
  } else if (autoBump) {
    fail(
      'shallow clone hides the history `auto` infers the bump from — no previous tag is ' +
        'reachable.\n       Fetch full history: fetch-depth: 0 in CI, or git fetch --unshallow.',
    )
  } else {
    warn(
      'shallow clone: no previous tag is reachable, so notes drafted from commits will ' +
        'describe only the visible history. Fetch full history (fetch-depth: 0, or ' +
        'git fetch --unshallow).',
    )
  }
}

// The registry's "Repository" link comes from the manifest, not from git — a mismatch
// ships a broken link with every publish, and npm only warns after the fact.
if (existsSync('package.json')) {
  const repoField = readJson('package.json').repository
  const declared = typeof repoField === 'string' ? repoField : repoField?.url
  const remoteUrl = tryRead('git', ['remote', 'get-url', config.remote])
  if (declared && remoteUrl && /:\/\/|@/.test(declared)) {
    if (normalizeRepoUrl(declared) !== normalizeRepoUrl(remoteUrl)) {
      warn(
        `package.json repository is ${declared}, but ${config.remote} is ${remoteUrl} — ` +
          'the registry will link the wrong repository',
      )
    } else if (!/^git\+.*\.git$/.test(declared)) {
      note(`npm normalizes repository.url on publish — \`npm pkg fix\` writes that form`)
    }
  }
}

// Signing is configured per repository and inherited, never managed here — git already
// owns that. But a signing setup that cannot produce a signature fails at the commit step,
// after the version has been written, so it is worth catching before anything mutates.
const signsSomething = ['commit', 'version', 'changelog', 'tag'].some(runs)
const signingKeys = ['commit.gpgsign', 'tag.gpgsign'].filter(
  (key) => tryRead('git', ['config', '--get', key]) === 'true',
)
if (signsSomething && signingKeys.length) {
  const format = tryRead('git', ['config', '--get', 'gpg.format']) || 'openpgp'
  const signingKey = tryRead('git', ['config', '--get', 'user.signingkey'])
  const keyPath = signingKey?.replace(/^~/, homedir())
  if (!signingKey) {
    fail(`${signingKeys.join(' and ')} enabled but user.signingkey is not set`)
  } else if (format === 'ssh' && /^[~/.]/.test(signingKey) && !existsSync(keyPath)) {
    fail(
      `signing key ${signingKey} does not exist.\n` +
        '       Point user.signingkey at a key that is present, or disable signing for this ' +
        'run with `git -c commit.gpgsign=false -c tag.gpgsign=false`.',
    )
  } else {
    ok(`signing commits and tags (${format})`)
    // git signs happily with a key GitHub has never seen, which is how a repository fills
    // up with commits that are locally valid and permanently "Unverified". Only GitHub can
    // answer this, and only when the token carries the scope to list signing keys — so an
    // unanswerable check stays silent rather than guessing.
    if (format === 'ssh' && keyPath && existsSync(keyPath) && runs('release')) {
      const registered = signingKeyRegistered(keyPath)
      if (registered === false) {
        warn(
          'this signing key is not registered with GitHub, so the commits will show as ' +
            'Unverified.\n       Add it: gh ssh-key add ' +
            `${signingKey} --type signing`,
        )
      } else if (registered === true) {
        ok('signing key is registered with GitHub')
      }
    }
  }
}

const head = tryRead('git', ['rev-parse', 'HEAD'])
const taggedCommit = tryRead('git', ['rev-list', '-n', '1', `refs/tags/${tag}`])
if (!runs('tag')) {
  note('tag step not selected')
} else if (taggedCommit && bumping) {
  fail(`tag ${tag} already exists — release a different version`)
} else if (taggedCommit && taggedCommit !== head) {
  fail(
    `tag ${tag} already exists at ${taggedCommit.slice(0, 8)}, not at HEAD.\n` +
      '       That version was released from another commit — release a new version.',
  )
} else if (taggedCommit) {
  ok(`tag ${tag} already exists at HEAD — will reuse it`)
} else {
  ok(`tag ${tag} is free`)
}

let releaseExists = false
if (!runs('release')) {
  note('release step not selected')
} else if (!succeeds('gh', ['--version'])) {
  fail('the GitHub CLI (`gh`) is not installed — https://cli.github.com')
} else if (!succeeds('gh', ['auth', 'status'])) {
  fail('`gh` is not authenticated — run `gh auth login`')
} else {
  const ghUser = tryRead('gh', ['api', 'user', '--jq', '.login']) || 'unknown user'
  ok(`gh authenticated (${ghUser})${githubRepo ? ` for ${githubRepo}` : ''}`)
  releaseExists = githubReleaseExists(tag, version)
  if (releaseExists) note(`a GitHub release for ${tag} already exists — will skip that step`)
}

/**
 * CLIs that publish over OIDC with no token of their own once the CI job can mint one:
 * npm, pnpm and bun exchange it with the registry themselves, and so does `uv publish`.
 * cargo does not — crates.io's trusted publishing goes through an action that turns the
 * OIDC token into a `CARGO_REGISTRY_TOKEN`, so for cargo the token check still stands.
 */
const OIDC_CLIS = new Set([...NPM_CLIS, 'uv'])

/**
 * The oldest npm CLI that publishes over OIDC. An older one finds no token and fails the
 * publish — after the tag and the push, since nothing before that step asks it anything.
 * https://docs.npmjs.com/trusted-publishers states the minimum; pnpm and bun implement the
 * exchange themselves and document no equivalent, so only npm is checked.
 */
const NPM_OIDC_MIN = '11.5.1'

/** Whether one publish CLI can publish at all: OIDC, a token, or a live session. */
function checkCredentials({ cli, registry, command }) {
  if (isTrustedPublishing && OIDC_CLIS.has(cli)) {
    ok(`${cli}: trusted publishing (OIDC) — no token needed`)
    if (cli === 'npm') {
      const npmVersion = tryRead('npm', ['--version'])
      if (!npmVersion || !parseVersion(npmVersion)) {
        warn(
          `npm: could not read its version — trusted publishing needs npm ${NPM_OIDC_MIN} or later`,
        )
      } else if (compareVersions(npmVersion, NPM_OIDC_MIN) < 0) {
        fail(
          `npm ${npmVersion} cannot publish with trusted publishing, which needs npm ` +
            `${NPM_OIDC_MIN} or later — the publish would fail after the tag and push.\n` +
            '       Update it before releasing: npm install -g npm@latest',
        )
      }
    }
    // Provenance is the other half of what OIDC makes possible: a signed attestation
    // tying the published artefact to the workflow and commit that produced it. It is
    // not added to the command here — npm generates it for a trusted publish on its own,
    // and forcing the flag fails outright for a private package or a registry that
    // cannot receive one. Saying so is what turns "available" into "used".
    if (NPM_CLIS.has(cli) && !/--provenance\b/.test(command ?? '')) {
      note(
        `${cli}: OIDC also allows a signed provenance attestation — add --provenance to ` +
          'the publish command if the registry accepts one and the package is public',
      )
    }
    return
  }
  if (registry.env) {
    // Token auth: there is no session to interrogate, only credentials to find.
    const found = registry.env.find((name) => process.env[name])
    if (found) {
      ok(`${cli} credentials found (${found})`)
      return
    }
    const file = registry.credentials?.find((path) => existsSync(path))
    if (file) ok(`${cli} credentials found (${file})`)
    else fail(`${cli} has no publish credentials — ${registry.login}`)
    return
  }
  if (registry.whoami) {
    const user = tryRead(cli, registry.whoami)
    if (user === null) {
      // npm replaced long-lived tokens with two-hour sessions in December 2025, so the
      // usual cause is an expired session rather than a missing login.
      fail(
        `${cli} is not authenticated — run \`${cli} login\`. ` +
          'npm logins are two-hour sessions, so an earlier one may have expired.',
      )
    } else ok(`${cli} authenticated (${user || 'unknown user'})`)
  }
}

/**
 * Package what `cargo publish` will upload, before the tag and the push rather than after.
 *
 * `cargo publish` packages and verifies as its first act, so a file left out by `include`
 * or `exclude`, a manifest crates.io rejects, a crate that does not build from its own
 * archive, or one over the upload limit is discovered only once the release is tagged and
 * pushed. This runs the same packaging now. It builds the crate, as publishing does, so it
 * costs a compile.
 *
 * It packages the tree as it is — the version is not bumped yet. The version number is the
 * one thing that differs from what will be uploaded, and it changes neither the file list,
 * the metadata, nor the size.
 */
function checkCratePackage(target) {
  const args = cargoPackageArgs(target.command, {
    dirty: !!dirty,
    lockfile: existsSync('Cargo.lock'),
  })
  if (!args) {
    note(`cargo: \`${target.command}\` is not a plain cargo publish — not packaging it first`)
    return
  }
  const started = Date.now()
  try {
    // A verify build prints every crate it compiles; Node's 1 MiB default would overflow.
    execFileSync('cargo', args, { stdio: 'pipe', encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 })
  } catch (err) {
    const tail = `${err.stdout ?? ''}${err.stderr ?? ''}`.trim().split('\n').slice(-12).join('\n')
    fail(`\`cargo ${args.join(' ')}\` failed — \`${target.command}\` would too:\n${indent(tail)}`)
    return
  }
  const metadata = tryRead('cargo', ['metadata', '--no-deps', '--format-version', '1'])
  let targetDir = null
  try {
    targetDir = metadata ? JSON.parse(metadata).target_directory : null
  } catch {
    targetDir = null
  }
  const packageDir = targetDir ? join(targetDir, 'package') : null
  // Only archives this run wrote: target/package keeps every earlier version too.
  const crates =
    packageDir && existsSync(packageDir)
      ? readdirSync(packageDir)
          .filter((name) => name.endsWith('.crate'))
          .map((name) => {
            const { size, mtimeMs } = statSync(join(packageDir, name))
            return { name, size, mtimeMs }
          })
          .filter(({ mtimeMs }) => mtimeMs >= started - 1000)
      : []
  if (!crates.length) {
    warn('cargo package passed, but no .crate it wrote was found to check against the size limit')
    return
  }
  const limitMb = (CRATES_IO_MAX_BYTES / 1024 / 1024).toFixed(0)
  for (const { name, size } of crates) {
    const mb = (size / 1024 / 1024).toFixed(1)
    if (size > CRATES_IO_MAX_BYTES) {
      fail(
        `${name} is ${mb} MiB, over crates.io's ${limitMb} MiB upload limit.\n` +
          '       Trim it with `include`/`exclude` in Cargo.toml (`cargo package --list` shows ' +
          'what goes in), or ask crates.io to raise the limit for this crate.',
      )
    } else {
      ok(`cargo package: ${name} (${mb} MiB)`)
    }
  }
}

/** Commands whose version is already on the registry, so the publish step skips them. */
const alreadyPublished = new Set()
if (!publishTargets.length) {
  note(runs('publish') ? 'no publish command configured' : 'publish step not selected')
} else if (manifest?.private && publishTargets.some((target) => NPM_CLIS.has(target.cli))) {
  fail(
    'package.json is private but an npm publish command is configured.\n' +
      '       Set "publish": null in release.config.json (or --skip publish) to release ' +
      'without publishing, or drop "private" from package.json to publish it.',
  )
} else {
  // One CLI can appear more than once; interrogating it twice says the same thing twice.
  const authenticated = new Set()
  for (const target of publishTargets) {
    ok(`publish: ${target.command}`)
    if (!target.registry) continue
    if (!authenticated.has(target.cli)) {
      authenticated.add(target.cli)
      checkCredentials(target)
    }
    if (
      target.registry.published &&
      succeeds(target.cli, target.registry.published(target.name, version))
    ) {
      alreadyPublished.add(target.command)
      note(`${target.name}@${version} is already published — will skip \`${target.command}\``)
    }
    if (target.cli === 'cargo' && !alreadyPublished.has(target.command)) checkCratePackage(target)
  }
}

/** Say so when the changelog is not newest-first, since placement cannot repair it. */
function reportChangelogOrder(text) {
  const misplaced = changelogOutOfOrder(text)
  if (misplaced.length) {
    warn(
      `${config.changelog} is not in newest-first order (${misplaced.slice(0, 3).join(', ')}` +
        `${misplaced.length > 3 ? ', …' : ''} sit above a newer version).\n` +
        '       New sections are placed correctly, but the existing order is left alone.',
    )
  }
}

/**
 * Where the notes come from. "auto" walks the list — a hand-written changelog section beats
 * anything generated — while an explicit source forces one, because asking for a thing and
 * being given something else is worse than being told the thing is unavailable.
 */
const NOTE_SOURCES = ['auto', 'changelog', 'assistant', 'commits', 'github']
const notesSource = requestedNotesSource ?? config.notes ?? 'auto'
if (!NOTE_SOURCES.includes(notesSource)) {
  abort(`unknown notes source "${notesSource}". Known: ${NOTE_SOURCES.join(', ')}`)
}
if (notesSource === 'assistant' && !assistant) {
  abort(
    'notes are set to come from an assistant, but none is available.\n' +
      '  Add --assistant auto, or set "assistant" in release.config.json.',
  )
}

let notes = null
let rolledChangelog = null
let draftedNotes = null

/**
 * True when --commit still has to create a commit. Notes drafted before that commit would
 * describe an incomplete release, so drafting waits until the working tree is committed.
 */
const notesDeferred = !!(dirty && runs('commit'))

/**
 * Set only when preflight found nothing to release with and left the drafting to the
 * post-commit step. Deferral has to be recorded rather than re-derived from `notesDeferred`
 * there: a dirty tree is what makes drafting possible to defer, not what makes it necessary.
 * A hand-written changelog section has already answered the question, and re-drafting over
 * it would discard the notes the confirmation prompt showed and append a second section for
 * the same version.
 */
let notesPending = false

/**
 * Entries the assistant flagged as unsure in the notes it drafted — see `uncertainEntries`.
 * Only a draft can carry them: hand-written and commit-derived notes are someone's words.
 */
let unsure = []

/**
 * Whether a person answers the confirmation prompt. Under --yes, or with no terminal to ask
 * on, nobody reviews anything before it is tagged and published.
 */
const confirming = !assumeYes && !dryRun && !!process.stdin.isTTY

/**
 * Notes for a version, in descending order of how much they can be trusted:
 * an assistant's prose when one is configured, otherwise the commits grouped by
 * Conventional Commit type. Only when neither yields anything does GitHub generate them.
 */
function draftNotesFor(v) {
  // A stable release absorbs the candidates that led to it: their commits are what it
  // ships, and reading from the last candidate leaves the notes describing the gap
  // between two candidates rather than the release.
  const { lastTag, subjects, commits, contributors } = commitsSinceLastTag({
    stable: !isPrerelease,
    shipped: true,
  })
  if (!commits.length) return null

  // Notes are built from Conventional Commits, so anything not written that way is simply
  // absent from them. A squash-merge takes its subject from the pull request title, which
  // is where this usually goes wrong — and silently, since the release still succeeds.
  const unconventional = commits.filter((c) => !parseCommit(c.subject, c.body, c.hash)).length
  if (unconventional) {
    warn(
      `${unconventional} of ${commits.length} commit(s) are not Conventional Commits, so they ` +
        'will not appear in the notes.',
    )
  }
  // An explicitly named source wins over the assistant being merely available.
  if (!assistant || notesSource === 'commits')
    return changelogFromCommits(
      commits,
      remoteLinks(config.remote),
      config.hiddenTypes,
      contributors,
    )
  if (shallowHidesHistory) {
    warn(
      `shallow clone: only ${subjects.length} commit(s) are visible, so the notes will ` +
        'describe part of the release. Check out with full history (fetch-depth: 0).',
    )
  }
  note(`drafting notes from ${subjects.length} commit(s) with ${assistantName}...`)
  const drafted = draftReleaseNotes(v, commits, lastTag, remoteLinks(config.remote))
  unsure = uncertainEntries(drafted)
  return (
    drafted ??
    changelogFromCommits(commits, remoteLinks(config.remote), config.hiddenTypes, contributors)
  )
}

/**
 * The flagged entries, listed for whoever has to resolve them. Non-interactively nobody can,
 * so preflight refuses; at the prompt the person answering is the review.
 */
const listUnsure = () => {
  const one = unsure.length === 1
  const what = `${unsure.length} drafted entr${one ? 'y' : 'ies'} ${UNSURE}`
  return `${assistantName} marked ${what} — it could not tell what ${one ? 'it means' : 'they mean'} for users:\n${indent(unsure.join('\n'))}`
}

/** What to do about flagged entries when nobody is at the prompt to review them. */
const handWritten = config.changelog
  ? `, or write the notes into [Unreleased] in ${config.changelog} with them resolved — a hand-written section wins over a draft`
  : ''
const UNSURE_FIX = `       Re-run without --yes in a terminal to review them at the prompt${handWritten}.`

const changelogText =
  config.changelog && existsSync(config.changelog) ? readFileSync(config.changelog, 'utf8') : null
if (changelogText) reportChangelogOrder(changelogText)

// `github` means write nothing and let GitHub generate from the commit log.
if (notesSource === 'github') {
  note('notes will be generated by GitHub')
} else if (notesSource === 'changelog' && !changelogText) {
  fail(
    `notes are set to come from ${config.changelog}, which does not exist.\n` +
      '       Create it with a section for this version, point "changelog" at the file ' +
      'that has one, or set "notes" to auto, commits, assistant or github.',
  )
} else {
  const wantsChangelog = notesSource === 'auto' || notesSource === 'changelog'

  // A section already written for this version is the most authoritative thing there is.
  if (wantsChangelog && changelogText) {
    notes = changelogSection(changelogText, version)
    if (notes) ok(`${config.changelog} has a ${version} section`)
  }

  // Otherwise promote [Unreleased], which is equally hand-written.
  if (!notes && wantsChangelog && changelogText) {
    rolledChangelog = rollUnreleased(changelogText, version, new Date().toISOString().slice(0, 10))
    if (rolledChangelog) {
      notes = changelogSection(rolledChangelog, version)
      ok(`${config.changelog}: [Unreleased] will become [${version}]`)
    }
  }

  // A retry after publishing has no new commits to draft from. Reuse the
  // reviewed annotation, excluding the signature on a signed tag.
  if (
    !notes &&
    taggedCommit &&
    taggedCommit === head &&
    runs('release') &&
    !releaseExists &&
    notesSource !== 'changelog'
  ) {
    const ref = `refs/tags/${tag}`
    if (tryRead('git', ['cat-file', '-t', ref]) === 'tag') {
      const annotation = read('git', ['for-each-ref', '--format=%(contents)', ref])
      const signature = read('git', ['for-each-ref', '--format=%(contents:signature)', ref])
      notes =
        signature && annotation.endsWith(signature)
          ? annotation.slice(0, -signature.length).trimEnd()
          : annotation
      if (notes) ok(`reusing release notes from ${tag}`)
    }
  }

  // Generate, either because nothing was written or because a source was named.
  if (!notes) {
    // Candidates' sections are not a source for the stable release: its notes come from all
    // the commits since the last stable tag. Say so while there is still time to write the
    // wording that should survive into [Unreleased] — nothing else would.
    const candidates =
      notesSource === 'auto' && changelogText ? candidateSections(changelogText, version) : []
    if (candidates.length) {
      warn(
        `${config.changelog} has sections for ${candidates.join(', ')}, but ${version} ` +
          'has none of its own, so its notes are generated from every commit since the last ' +
          'stable release.\n       Anything edited into those sections is not carried over. ' +
          `To release with it, write the ${version} notes into [Unreleased] and re-run.`,
      )
    }
    if (notesDeferred) {
      notesPending = true
      ok(`release notes will be ${assistant ? 'drafted' : 'generated'} after the commit`)
    } else {
      draftedNotes = draftNotesFor(version)
      if (unsure.length) {
        if (confirming) warn(`${listUnsure()}\n       They are shown again at the prompt.`)
        else fail(`${listUnsure()}\n${UNSURE_FIX}`)
      }
      if (draftedNotes) {
        notes = draftedNotes
        // An "ok" under the failure above would contradict it: these notes are refused.
        if (!unsure.length || confirming)
          ok(
            notesSource === 'commits' || !assistant
              ? 'release notes built from the commit log'
              : `release notes drafted by ${assistantName}`,
          )
      } else if (notesSource === 'auto') {
        warn(
          `no ${config.changelog ?? 'changelog'} section and nothing to draft from — GitHub will generate the notes`,
        )
      } else {
        fail(`notes are set to come from "${notesSource}", which produced nothing`)
      }
    }
  }
}

for (const asset of config.assets) {
  if (existsSync(asset)) ok(`asset ${asset}`)
  else fail(`asset ${asset} does not exist`)
}

// The notes file is written after the release commit, so one inside the repository that
// git does not ignore is left in the working tree and committed into the *next* release —
// a tool reading it from a path git ignores, or from outside the repository, is the
// intended use. `check-ignore` says no for a tracked file too, which is the same problem.
const notesFile = requestedNotesFile ?? config.notesFile
if (notesFile) {
  const inRepo = relative(root, resolve(notesFile))
  const underGit = inRepo === '.git' || inRepo.startsWith(`.git${sep}`)
  if (
    !inRepo.startsWith('..') &&
    !underGit &&
    !succeeds('git', ['check-ignore', '-q', '--', notesFile])
  ) {
    warn(
      `notesFile ${notesFile} is inside the repository and git does not ignore it, so it will be ` +
        'committed into the next release.\n       Write it outside the repository, or add it to .gitignore.',
    )
  }
}

/**
 * Whether drafted notes still have to be filed in the changelog. A named source (`commits`,
 * `assistant`) drafts even when the section exists — a resume, or one written by hand — and
 * filing it again would duplicate the heading and commit past a reused tag.
 */
const draftedSectionMissing = () =>
  !!config.changelog &&
  existsSync(config.changelog) &&
  !hasVersionHeading(readFileSync(config.changelog, 'utf8'), version)

// Reusing a tag is the resume path, and a resume writes nothing. If this run would still
// produce a commit, that commit moves HEAD past the tag and the release ends up tagged at
// the wrong revision — which is silent until someone checks out the tag, and worse for the
// working tree: `publish` sends what is on disk now, not what the tag describes.
const wouldCommit = [
  dirty && runs('commit') && 'the working tree',
  bumping && 'a version bump',
  // The roll is computed whenever [Unreleased] is populated, because the notes come from
  // it either way; it is only written — and only becomes a commit — when the step runs.
  rolledChangelog && runs('changelog') && 'a changelog entry',
  draftedNotes && runs('changelog') && draftedSectionMissing() && 'a drafted changelog section',
].filter(Boolean)
if (taggedCommit && runs('tag') && wouldCommit.length) {
  fail(
    `tag ${tag} already exists at HEAD, but this run would still commit ` +
      `${wouldCommit.join(' and ')}.\n` +
      '       That commit would leave the tag behind HEAD, and publish a tree it does not ' +
      'describe.\n       Release a new version, or use --only with the steps that remain.',
  )
}

// The project's own gate, run while nothing has mutated. Without this, a prepublishOnly
// hook is the gate — and it fails at the publish step, after the commit, tag and push.
if (config.verify) {
  note(`running verify: ${config.verify}`)
  try {
    // A test suite or a build can print far more than Node's 1 MiB default capture.
    execSync(config.verify, { stdio: 'pipe', encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 })
    ok(`verify passed: ${config.verify}`)
  } catch (err) {
    const tail = `${err.stdout ?? ''}${err.stderr ?? ''}`.trim().split('\n').slice(-12).join('\n')
    fail(`verify failed: ${config.verify}\n${indent(tail)}`)
  }
}

const preflightSummary = problems.length
  ? `${problems.length} preflight check(s) failed:\n  - ${problems.join('\n  - ')}`
  : null
if (preflightSummary) {
  if (!dryRun) abort(preflightSummary)
  console.log(
    `\n  ${yellow('dry run: the above would abort here — showing the remaining steps anyway')}`,
  )
}

// ─────────────────────────────────────────────────────────────────────────────
// CONFIRM
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Stage the working tree and draft its commit message before the confirmation prompt, so
 * what gets approved is the message that will actually be written. Staging is the first
 * mutation, and it is undone if the release is declined — `git add` touches only the index,
 * never the working tree, so restoring it is exact.
 */
let commitMessage = null
let didStage = false
if (dirty && runs('commit') && !dryRun) {
  step('Stage the working tree')
  mutate('git', ['add', '--all', ...SCOPE])
  didStage = true
  commitMessage = assistant ? draftCommitMessage() : null
  if (!commitMessage) {
    // No assistant, or its draft was unusable: never block on a text generator. The
    // deterministic floor is a chore commit that names what it touches.
    if (assistant) {
      note(`${assistantName} produced no usable message — falling back to a generated one`)
    }
    const files =
      tryRead('git', ['diff', '--cached', '--name-only'])?.split('\n').filter(Boolean) ?? []
    commitMessage = fallbackCommitMessage(files)
  }
  console.log(indent(commitMessage))
}

/** Ask a yes/no question on the terminal; anything but yes is no. */
async function ask(question) {
  const rl = createInterface({ input: process.stdin, output: process.stdout })
  let answer = ''
  try {
    answer = await rl.question(question)
  } catch {
    // Ctrl+C or Ctrl+D at the prompt rejects the question. That is a decline, not a
    // crash — without this it exits on an unhandled AbortError and a stack trace.
  } finally {
    rl.close()
  }
  return /^y(es)?$/i.test(answer.trim())
}

/**
 * Show the notes, with the entries the assistant was unsure of called out, and ask. A yes is
 * the review those entries were waiting for, so the marker comes off before anything is
 * written: `[???]` in a tag or on a release page helps nobody.
 */
async function confirmRelease(question) {
  if (notes) console.log(`\n${bold('Release notes')}\n${indent(notes)}`)
  if (unsure.length) {
    console.log(`\n${yellow(bold('Review these'))} — ${listUnsure()}`)
    console.log(dim('  Answering y releases them as shown, without the marker.'))
  }
  const yes = await ask(question)
  if (yes && unsure.length) {
    notes = withoutUnsureMarkers(notes)
    if (draftedNotes) draftedNotes = withoutUnsureMarkers(draftedNotes)
    unsure = []
  }
  return yes
}

if (confirming) {
  if (!(await confirmRelease(`\nRelease ${bold(tag)} of ${projectName}? [y/N] `))) {
    // Leave the index exactly as it was found.
    if (didStage) mutate('git', ['reset', '--quiet'])
    abort('cancelled')
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// RELEASE
// ─────────────────────────────────────────────────────────────────────────────

const staged = []

if (dirty && runs('commit')) {
  step('Commit the working tree')
  if (dryRun) console.log(`  ${yellow('would run:')} git commit -m <drafted at run time>`)
  else mutate('git', ['commit', '-m', commitMessage])

  // Now that the commit exists it is part of the release, so the notes can describe it.
  if (notesPending && !dryRun) {
    draftedNotes = draftNotesFor(version)
    if (draftedNotes) notes = draftedNotes
    // These notes were drafted after the prompt, so nobody has seen them. Flagged entries
    // get the review preflight would have given them; the commit just made stays, and a
    // re-run drafts from a clean tree — before the prompt, where they can be reviewed.
    if (unsure.length) {
      const committed =
        '       The working tree is committed; nothing else has changed. Re-running drafts the ' +
        'notes during preflight, before anything else happens.'
      if (!confirming) abort(`${listUnsure()}\n${UNSURE_FIX}\n${committed}`)
      if (!(await confirmRelease(`\nRelease ${bold(tag)} with these notes? [y/N] `))) {
        abort(`cancelled\n${committed}`)
      }
    }
  }
}

runHook('beforeVersion')

if (bumping) {
  step(`Write version ${version}`)
  const releaseDate = new Date().toISOString().slice(0, 10)
  for (const source of versionTargets) {
    if (!existsSync(source.path)) abort(`versionFiles entry ${source.path} does not exist`)
    if (writeVersionInto(source, version, { dryRun, date: releaseDate })) {
      staged.push(source.path)
      console.log(`  ${dryRun ? yellow('would write') : dim('wrote')} ${source.path}`)
    }
  }
  refreshLockfiles(versionTargets.map((source) => source.path))
}

// After the version is on disk and before the release commit, so a file the hook
// regenerates from the version rides in that commit rather than being left behind.
runHook('afterVersion')

/** The version headings a changelog carries are dead link references without these. */
const linked = (text) => withChangelogLinks(text, remoteLinks(config.remote), config.tagPrefix)

if (rolledChangelog && runs('changelog')) {
  step(`Roll ${config.changelog} to ${version}`)
  if (dryRun) console.log(`  ${yellow('would write')} ${config.changelog}`)
  else writeFileSync(config.changelog, linked(rolledChangelog))
  staged.push(config.changelog)
} else if (runs('changelog') && draftedNotes && draftedSectionMissing()) {
  step(`Add the drafted ${version} section to ${config.changelog}`)
  if (dryRun) console.log(`  ${yellow('would write')} ${config.changelog}`)
  else {
    writeFileSync(
      config.changelog,
      linked(
        insertChangelogSection(
          readFileSync(config.changelog, 'utf8'),
          version,
          new Date().toISOString().slice(0, 10),
          draftedNotes,
        ),
      ),
    )
  }
  staged.push(config.changelog)
}

if (staged.length) {
  step('Commit')
  mutate('git', ['add', '--', ...staged])
  mutate('git', ['commit', '-m', expand(config.commitMessage)])
}

/**
 * Hand the notes to whatever builds and publishes next. goreleaser, cargo-dist and similar
 * take release notes as a file and then own the GitHub release themselves.
 *
 * The notes are also in the annotated tag, but reading them back with `%(contents)` embeds
 * the signature when tags are signed — this writes the text itself, with no such trap.
 */
if (notesFile) {
  step(`Write release notes to ${notesFile}`)
  if (dryRun) console.log(`  ${yellow('would write')} ${notesFile}`)
  else writeFileSync(notesFile, `${notes ?? `${projectName} ${tag}`}\n`)
}

if (runs('tag') && !taggedCommit) {
  step(`Annotated tag ${tag}`)
  // The notes become the tag annotation too, so a CI release workflow can read them
  // straight off the tag instead of re-deriving them. --cleanup=verbatim is required:
  // git's default strips every line starting with '#', which would silently eat the
  // markdown headings out of the notes.
  mutate('git', [
    'tag',
    '-a',
    tag,
    '--cleanup=verbatim',
    '-m',
    `${notes ?? `${projectName} ${tag}`}\n`,
  ])
}

if (runs('push')) {
  step(`Push branch${runs('tag') ? ' and tag' : ''} to ${config.remote}`)
  pushBranchAndTag(branch ?? 'HEAD')
}

// After the tag is pushed and before anything is published: the point where an artefact
// the publish command expects to find has to exist.
if (publishTargets.length) runHook('beforePublish')

let publishedSomething = false
for (const target of publishTargets) {
  if (alreadyPublished.has(target.command)) continue
  step(
    `Publish ${target.name} (${target.cli}${NPM_CLIS.has(target.cli) ? `, dist-tag ${distTag}` : ''})`,
  )
  mutateShell(target.command)
  publishedSomething = true
}
// Only when something was actually published: a re-run that skipped every already-published
// target published nothing, and telling downstream otherwise is a lie it may act on.
if (publishedSomething) runHook('afterPublish')

/**
 * Whether a stable release above this version already exists, anywhere in the
 * repository — not only in this branch's history, since a patch on an older line is
 * cut from a branch the newer minor was never merged into.
 *
 * GitHub's "Latest" badge is what `releases/latest` resolves to, and `--latest`
 * forces it. A backport patch that took it would point every "download the latest
 * release" link at the older line.
 */
function supersededByExistingRelease() {
  const listed = tryRead('git', ['tag', '--list', `${config.tagPrefix}*`]) ?? ''
  return listed
    .split('\n')
    .map((name) => name.trim().slice(config.tagPrefix.length))
    .filter((v) => parseVersion(v) && !parseVersion(v).pre.length)
    .some((v) => compareVersions(v, version) > 0)
}

if (runs('release') && !releaseExists) {
  step(`GitHub release ${tag}`)
  const latest = !isPrerelease && !supersededByExistingRelease()
  if (!isPrerelease && !latest) {
    note(`a newer stable release is already tagged — ${tag} will not be marked Latest`)
  }
  const args = [
    'release',
    'create',
    tag,
    '--title',
    expand(config.releaseTitle),
    isPrerelease ? '--prerelease' : `--latest=${latest}`,
    // Notes arrive on stdin, so there is no temp file and nothing to escape.
    ...(notes ? ['--notes-file', '-'] : ['--generate-notes']),
    ...config.assets,
  ]
  mutate('gh', args, notes ? { input: `${notes}\n` } : {})
  runHook('afterRelease')
}

/**
 * Hand the result back to whatever is orchestrating this. GitHub Actions reads key=value
 * pairs from $GITHUB_OUTPUT, so a workflow can gate later steps on what actually happened
 * rather than re-deriving it from the repository.
 */
function emitOutputs() {
  const file = process.env.GITHUB_OUTPUT
  if (!file || dryRun) return
  const releaseUrl = runs('release')
    ? (tryRead('gh', ['release', 'view', tag, '--json', 'url', '--jq', '.url']) ?? '')
    : ''
  const outputs = {
    version,
    tag,
    name: projectName,
    'dist-tag': distTag,
    steps: STEPS.filter(runs).join(','),
    published: String(publishTargets.some((target) => !alreadyPublished.has(target.command))),
    'release-url': releaseUrl,
  }
  try {
    appendFileSync(
      file,
      `${Object.entries(outputs)
        .map(([key, value]) => `${key}=${value}`)
        .join('\n')}\n`,
    )
    note(`wrote ${Object.keys(outputs).length} outputs to $GITHUB_OUTPUT`)
  } catch (err) {
    // Outputs are a convenience; never fail a completed release over them — but a
    // workflow step waiting on them should learn why they never arrived.
    warn(`could not write outputs to $GITHUB_OUTPUT (${file}): ${err.message}`)
  }
}

emitOutputs()

// A dry run walks every step past a failed preflight so the whole picture is visible, but
// the release it rehearsed would have aborted — ending green and exit 0 said otherwise.
if (preflightSummary) {
  abort(
    `${preflightSummary}\n\n  Nothing was changed; the release would abort there.`,
    'DRY RUN FAILED',
  )
}

console.log(
  `\n${green(bold(dryRun ? 'Dry run complete — nothing was changed.' : `Released ${tag}`))}`,
)
if (dryRun) note('Run the same command without --dry-run to execute.')
