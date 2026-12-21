/**
 * @puddleworks/git-mirror — Publish selected files to another git repo
 *
 * For one target GitHub repo, report its branch's remote head, the repo's visibility and whether the head matches the last publish recorded for it; and, only when publish is true, copy selected paths from a source checkout's ref into that branch, refuse excluded files, commit, push only as a fast-forward and confirm the remote head.
 *
 * Output: Status (publish false): the repo, branch, visibility, the remote head
 * read with git ls-remote, the last recorded publish (source ref and SHA,
 * target SHA, time) and whether the head matches it, with one line of text per
 * fact; no answer when no publish is recorded for the repo, so the recipe says
 * No publish has been recorded for that repo. Publish (publish true): the files
 * added, changed and removed, the commit, and the remote head read back with
 * git ls-remote and whether it equals the commit; the publish is recorded in
 * swamp data, one record per target repo, with a credential-free remote URL,
 * once the read-back equals the pushed commit.
 *
 * Out of scope:
 * - Creating target repos (see #93)
 * - Full secret and history leak scanning (see #101)
 * - Force pushes of any kind, including --force-with-lease
 * - Rewriting history or copying history from the source
 *
 * Built by puddleworks-factory from the app spec `git-mirror`. A status run
 * (publish false, which is all the recipe ever runs) only reads: gh for the
 * visibility, git ls-remote for the head, and the stored publish record. A
 * publish never forces and never copies source history: the files come from
 * the source commit's blobs, and the new commit's only parent is the target
 * branch's head.
 *
 * @module
 */
import { z } from "npm:zod@4";
import { globToRegExp } from "jsr:@std/path@1.1.2";
import { AsyncLocalStorage } from "node:async_hooks";

/** Settings fixed once per model instance by the builder, not the person running it. */
export const GlobalArgsSchema = z.object({});
/** The settings, as the run method receives them. */
export type GlobalArgs = z.infer<typeof GlobalArgsSchema>;

/** Arguments for `run` — one per specification input. */
export const RunArgsSchema = z.object({
  target: z.string().min(1).describe("The target GitHub repo, owner/name."),
  branch: z.string().default("").describe(
    "The target branch. Empty means the branch of the last recorded publish, else the repo's default branch.",
  ),
  publish: z.boolean().default(false).describe(
    "Copy, commit and push. Only when true; never forced.",
  ),
  source: z.string().default("").describe(
    "Absolute path of the source checkout. Needed when publishing.",
  ),
  sourceRef: z.string().default("HEAD").describe(
    "The commit, branch or tag in the source to copy from; files come from this ref, never the working tree.",
  ),
  paths: z.string().default("").describe(
    "Comma-separated files or folders in the source to copy; from:to puts one under another path in the target. Needed when publishing.",
  ),
  exclude: z.string().default("").describe(
    "Comma-separated glob patterns, such as .env,*.pem,secrets/**. A file under a listed path that matches one is refused.",
  ),
  authorName: z.string().default("").describe(
    "The commit author's name. Empty means the author of sourceRef's commit.",
  ),
  authorEmail: z.string().default("").describe(
    "The commit author's email. Empty means the author of sourceRef's commit.",
  ),
  message: z.string().default("").describe(
    "The commit message. Empty means Publish PATHS from SHORTSHA.",
  ),
});
/** The inputs of one run. */
export type RunArgs = z.infer<typeof RunArgsSchema>;

/** Arguments for `status`, the read-only method the recipe calls: target and branch only, so it has no way to publish. */
export const StatusArgsSchema = RunArgsSchema.pick({
  target: true,
  branch: true,
});
/** The inputs of one status run. */
export type StatusArgs = z.infer<typeof StatusArgsSchema>;

/** One fact of the answer: its name, its value, and the line the recipe shows. */
export const ItemSchema = z.object({
  fact: z.string(),
  value: z.unknown(),
  text: z.string(),
});
/** One fact of the answer. */
export type Item = z.infer<typeof ItemSchema>;

/**
 * One run's result. Status (publish false): the repo, branch, visibility, the
 * remote head read with git ls-remote, the last recorded publish (source ref
 * and SHA, target SHA, time) and whether the head matches it, with one line of
 * text per fact; no answer when no publish is recorded for the repo, so the
 * recipe says No publish has been recorded for that repo. Publish (publish
 * true): the files added, changed and removed, the commit, and the remote head
 * read back with git ls-remote and whether it equals the commit; the publish is
 * recorded in swamp data, one record per target repo, with a credential-free
 * remote URL, once the read-back equals the pushed commit.
 */
export const ResultSchema = z.object({
  args: RunArgsSchema,
  items: z.array(ItemSchema),
  ranAt: z.iso.datetime(),
});
/** One run's result, as written to the result resource. */
export type Result = z.infer<typeof ResultSchema>;

/** The last publish recorded for one target repo. */
export const PublishRecordSchema = z.object({
  repo: z.string(),
  branch: z.string(),
  remoteUrl: z.string(),
  sourceName: z.string(),
  sourceRef: z.string(),
  sourceSha: z.string(),
  targetSha: z.string(),
  pushed: z.boolean(),
  publishedAt: z.iso.datetime(),
});
/** The last publish recorded for one target repo. */
export type PublishRecord = z.infer<typeof PublishRecordSchema>;

/** Where publish records are kept: the model's `publish` resource. */
export interface Store {
  /** The record of that name, or null when none was written. */
  read(name: string): Promise<PublishRecord | null>;
  /** Writes the record as the latest of that name. */
  write(name: string, record: PublishRecord): Promise<void>;
}

const NO_STORE: Store = {
  read: () => Promise.resolve(null),
  write: () => Promise.reject(new Error("No store to record the publish in.")),
};
// Each run's store travels with its own async context, so runs that overlap in
// one process never see each other's store.
const stores = new AsyncLocalStorage<Store>();

function currentStore(): Store {
  return stores.getStore() ?? NO_STORE;
}

/** Runs `fn` with `store` as the place publish records are read and written. */
export function withStore<T>(
  store: Store,
  fn: () => Promise<T>,
): Promise<T> {
  return stores.run(store, fn);
}

/** The name of a target repo's publish record: one per repo, lower case. */
export function recordName(target: string): string {
  return `publish-${target.toLowerCase().replace("/", "--")}`;
}

const TARGET = /^[A-Za-z0-9][A-Za-z0-9-]*\/[A-Za-z0-9._-]+$/;
const decoder = new TextDecoder();

/** Hides any user:password@ an error message might carry in a URL. */
function scrub(text: string): string {
  return text.replace(/(https?:\/\/)[^/\s@]+@/g, "$1").trim();
}

interface Ran {
  ok: boolean;
  out: string;
  err: string;
  bytes: Uint8Array;
}

async function exec(
  cmd: string,
  args: string[],
  opts: { cwd?: string; env?: Record<string, string>; stdin?: Uint8Array } = {},
): Promise<Ran> {
  // swamp-quality-ignore deno-command: running git and gh is the purpose of this extension; arguments are passed as an array, never through a shell
  const child = new Deno.Command(cmd, {
    args,
    cwd: opts.cwd,
    env: { GIT_TERMINAL_PROMPT: "0", GH_NO_UPDATE_NOTIFIER: "1", ...opts.env },
    stdin: opts.stdin ? "piped" : "null",
    stdout: "piped",
    stderr: "piped",
  }).spawn();
  if (opts.stdin) {
    const w = child.stdin.getWriter();
    await w.write(opts.stdin);
    await w.close();
  }
  const out = await child.output();
  return {
    ok: out.success,
    out: decoder.decode(out.stdout).trim(),
    err: scrub(decoder.decode(out.stderr)),
    bytes: out.stdout,
  };
}

/** git with no signing and no hooks, so a run commits the same everywhere. */
async function git(
  cwd: string,
  args: string[],
  env?: Record<string, string>,
): Promise<string> {
  const r = await exec("git", [
    "-c",
    "commit.gpgsign=false",
    "-c",
    "core.hooksPath=/dev/null",
    ...args,
  ], {
    cwd,
    env,
  });
  if (!r.ok) throw new Error(`git ${args[0]} failed: ${r.err}`);
  return r.out;
}

/** The repo's visibility (lower case) and default branch, from gh. */
async function repoInfo(
  target: string,
): Promise<{ visibility: string; defaultBranch: string }> {
  const r = await exec("gh", [
    "repo",
    "view",
    target,
    "--json",
    "visibility,defaultBranchRef",
  ]);
  if (!r.ok) throw new Error(`Can't read ${target}: ${r.err}`);
  const view = JSON.parse(r.out) as {
    visibility?: string;
    defaultBranchRef?: { name?: string } | null;
  };
  return {
    visibility: (view.visibility ?? "unknown").toLowerCase(),
    defaultBranch: view.defaultBranchRef?.name ?? "",
  };
}

/** The target repo's plain https URL: never with credentials, which git's own login supplies. */
function remoteUrl(target: string): string {
  return `https://github.com/${target}.git`;
}

/** The branch's head on the remote, read with git ls-remote, or null when the branch doesn't exist. */
async function lsRemote(url: string, branch: string): Promise<string | null> {
  const r = await exec("git", ["ls-remote", "--", url, `refs/heads/${branch}`]);
  if (!r.ok) throw new Error(`git ls-remote failed: ${r.err}`);
  const line = r.out.split("\n").find((l) =>
    l.endsWith(`\trefs/heads/${branch}`)
  );
  return line ? line.split("\t")[0] : null;
}

const short = (sha: string | null) => (sha ? sha.slice(0, 7) : "none");

/** One `from` or `from:to` entry of `paths`. */
interface Mapping {
  from: string;
  to: string;
}

function cleanPath(raw: string, what: string): string {
  const p = raw.trim().replace(/\/+$/, "");
  if (p.startsWith("/")) {
    throw new Error(`${what} "${raw}" must be relative to the repo.`);
  }
  const parts = p.split("/").filter((s) => s !== "" && s !== ".");
  if (parts.length === 0) {
    throw new Error(
      `${what} "${raw}" is the repo root; name a file or folder in it.`,
    );
  }
  if (parts.includes("..")) {
    throw new Error(`${what} "${raw}" may not use "..".`);
  }
  if (parts.some((s) => s.toLowerCase() === ".git")) {
    throw new Error(`${what} "${raw}" may not be inside .git.`);
  }
  return parts.join("/");
}

function parsePaths(paths: string): Mapping[] {
  const entries = paths.split(",").map((e) => e.trim()).filter(Boolean);
  if (entries.length === 0) {
    throw new Error("Publishing needs paths: the files or folders to copy.");
  }
  const maps = entries.map((e) => {
    const i = e.indexOf(":");
    const from = cleanPath(i < 0 ? e : e.slice(0, i), "The path");
    const to = i < 0 ? from : cleanPath(e.slice(i + 1), "The target path");
    return { from, to };
  });
  for (const a of maps) {
    for (const b of maps) {
      if (a !== b && (a.to === b.to || b.to.startsWith(`${a.to}/`))) {
        throw new Error(
          `The target paths ${a.to} and ${b.to} overlap; give each file one place.`,
        );
      }
    }
  }
  return maps;
}

/**
 * Whether a file matches one exclude glob. A pattern is tried against the
 * file's path and against every folder above it, so `secrets` or `.ssh`
 * refuses every file below such a folder, as in gitignore. It matches at any
 * depth (`secrets/**` also catches `zsh/secrets/key`), unless it starts with
 * `/`, which ties it to the repo root. Refusing too much is safer than too
 * little.
 */
function excluded(patterns: string[], path: string): boolean {
  const parts = path.split("/");
  const candidates: string[] = [];
  const anchored: string[] = [];
  for (let i = 0; i < parts.length; i++) {
    for (let j = i + 1; j <= parts.length; j++) {
      const c = parts.slice(i, j).join("/");
      candidates.push(c);
      if (i === 0) anchored.push(c);
    }
  }
  return patterns.some((p) => {
    const re = globToRegExp(p.replace(/^\//, "").replace(/\/+$/, ""), {
      globstar: true,
      extended: true,
    });
    return (p.startsWith("/") ? anchored : candidates).some((c) => re.test(c));
  });
}

interface SourceFile {
  mode: string;
  sha: string;
  from: string;
  to: string;
}

/** Every file under each mapping at the source commit, from git ls-tree. */
async function listFiles(
  source: string,
  sha: string,
  maps: Mapping[],
): Promise<SourceFile[]> {
  const files: SourceFile[] = [];
  for (const m of maps) {
    const raw = await git(source, [
      "ls-tree",
      "-r",
      "-z",
      "--full-tree",
      sha,
      "--",
      `:(literal)${m.from}`,
    ]);
    const entries = raw.split("\0").filter(Boolean);
    if (entries.length === 0) {
      throw new Error(`${m.from} is missing at ${short(sha)} in the source.`);
    }
    for (const entry of entries) {
      const [meta, path] = [
        entry.slice(0, entry.indexOf("\t")),
        entry.slice(entry.indexOf("\t") + 1),
      ];
      const [mode, type, blob] = meta.split(" ");
      if (type !== "blob") {
        throw new Error(
          `${path} is a ${type} (a submodule), which can't be copied.`,
        );
      }
      const rest = path === m.from ? "" : path.slice(m.from.length);
      files.push({ mode, sha: blob, from: path, to: `${m.to}${rest}` });
    }
  }
  return files;
}

/**
 * Copies exactly the listed blobs (no commits, no trees, so no history) from
 * the source into the temp repo with `git pack-objects` and `unpack-objects`.
 * Nothing is checked out, so no .gitattributes, filter or eol setting of
 * either repo can change a file.
 */
async function copyBlobs(source: string, work: string, shas: string[]) {
  const unique = [...new Set(shas)];
  const pack = await exec("git", ["pack-objects", "--stdout", "-q"], {
    cwd: source,
    stdin: new TextEncoder().encode(unique.map((s) => `${s}\n`).join("")),
  });
  if (!pack.ok) throw new Error(`git pack-objects failed: ${pack.err}`);
  const index = await exec("git", ["unpack-objects", "-q"], {
    cwd: work,
    stdin: pack.bytes,
  });
  if (!index.ok) throw new Error(`git unpack-objects failed: ${index.err}`);
}

function item(fact: string, value: unknown, text: string): Item {
  return { fact, value, text };
}

/**
 * The answer to "mirror status OWNER/NAME": read-only. No items when no publish
 * is recorded for the repo, or for the branch asked.
 */
export async function status(args: StatusArgs): Promise<Item[]> {
  if (!TARGET.test(args.target)) {
    throw new Error(`target must be owner/name, not "${args.target}".`);
  }
  const info = await behaviour.repoInfo(args.target);
  const record = await currentStore().read(recordName(args.target));
  const branch = args.branch || record?.branch || info.defaultBranch;
  if (!record || record.branch !== branch) return [];
  const head = await behaviour.lsRemote(
    behaviour.remoteUrl(args.target),
    branch,
  );
  const matches = head === record.targetSha;
  const what = record.pushed ? "published" : "recorded with nothing to push";
  return [
    item(
      "visibility",
      info.visibility,
      `${args.target} is ${info.visibility}.`,
    ),
    item("branch", branch, `Target branch: ${branch}.`),
    item(
      "head",
      head,
      head
        ? `Remote head (git ls-remote): ${short(head)}.`
        : `The branch ${branch} no longer exists on the remote.`,
    ),
    item(
      "lastPublish",
      record,
      `Last publish: ${record.sourceName} ${record.sourceRef} (${
        short(record.sourceSha)
      }) ${what} at ${short(record.targetSha)}, ${record.publishedAt}.`,
    ),
    item(
      "matches",
      matches,
      matches
        ? "The remote head matches the last publish."
        : `The remote head does not match the last publish (${
          short(record.targetSha)
        }).`,
    ),
  ];
}

async function publish(args: RunArgs): Promise<Item[]> {
  if (!args.source) {
    throw new Error(
      "Publishing needs source: the absolute path of the source checkout.",
    );
  }
  if (!args.source.startsWith("/")) {
    throw new Error(`source must be an absolute path, not "${args.source}".`);
  }
  const maps = parsePaths(args.paths);
  const inside = await exec("git", ["rev-parse", "--show-toplevel"], {
    cwd: args.source,
  });
  if (
    !inside.ok ||
    (await Deno.realPath(inside.out)) !== (await Deno.realPath(args.source))
  ) {
    throw new Error(
      `source is not the top of a git checkout: ${
        args.source.split("/").pop()
      }.`,
    );
  }
  const resolved = await exec("git", [
    "rev-parse",
    "--verify",
    "--quiet",
    `${args.sourceRef}^{commit}`,
  ], {
    cwd: args.source,
  });
  if (!resolved.ok) {
    throw new Error(
      `sourceRef ${args.sourceRef} is not a commit in the source.`,
    );
  }
  const sourceSha = resolved.out;
  const files = await listFiles(args.source, sourceSha, maps);

  const patterns = args.exclude.split(",").map((p) => p.trim()).filter(Boolean);
  const refused = files.filter((f) =>
    excluded(patterns, f.from) || excluded(patterns, f.to)
  );
  if (refused.length > 0) {
    const list = [
      ...new Set(
        refused.map((f) => f.from === f.to ? f.from : `${f.from} (as ${f.to})`),
      ),
    ];
    throw new Error(
      `Refused: ${list.join(", ")} ${
        list.length === 1 ? "matches" : "match"
      } the exclude list. ` +
        "Nothing was committed or pushed.",
    );
  }

  const info = await behaviour.repoInfo(args.target);
  const record = await currentStore().read(recordName(args.target));
  const branch = args.branch || record?.branch || info.defaultBranch;
  if (!branch) {
    throw new Error(`${args.target} has no default branch: give branch.`);
  }
  const url = behaviour.remoteUrl(args.target);
  const sourceName = (await Deno.realPath(args.source)).split("/").pop() ??
    "source";

  const tmp = await Deno.makeTempDir({ prefix: "git-mirror-" });
  try {
    const work = `${tmp}/target`;
    await git(tmp, ["init", "-q", work]);
    const base = await behaviour.lsRemote(url, branch);
    if (base) {
      await git(work, [
        "fetch",
        "-q",
        "--depth=1",
        "--",
        url,
        `refs/heads/${branch}`,
      ]);
      const fetched = await git(work, ["rev-parse", "FETCH_HEAD"]);
      if (fetched !== base) {
        throw new Error(
          `Nothing was pushed: ${branch} on ${args.target} moved while it was read (${
            short(base)
          }, then ${
            short(fetched)
          }), so this would not be a fast-forward. Run it again.`,
        );
      }
    }

    // Build the new tree in the index only: the base's tree, minus each
    // listed target path (2A), plus every source file at its target path.
    await git(work, base ? ["read-tree", base] : ["read-tree", "--empty"]);
    const tos = maps.map((m) => `:(literal)${m.to}`);
    await git(work, [
      "rm",
      "-r",
      "-q",
      "--cached",
      "--ignore-unmatch",
      "--",
      ...tos,
    ]);
    await copyBlobs(args.source, work, files.map((f) => f.sha));
    const info = files.map((f) => `${f.mode} ${f.sha}\t${f.to}\0`).join("");
    const update = await exec("git", [
      "update-index",
      "--add",
      "-z",
      "--index-info",
    ], {
      cwd: work,
      stdin: new TextEncoder().encode(info),
    });
    if (!update.ok) throw new Error(`git update-index failed: ${update.err}`);
    const tree = await git(work, ["write-tree"]);
    const baseTree = base
      ? await git(work, ["rev-parse", `${base}^{tree}`])
      : null;
    const diff = await git(work, [
      "diff-tree",
      "-r",
      "--no-renames",
      "--name-status",
      "-z",
      baseTree ?? "4b825dc642cb6eb9a060e54bf8d69288fbee4904",
      tree,
      "--",
      ...tos,
    ]);
    const copied = {
      added: [] as string[],
      changed: [] as string[],
      removed: [] as string[],
    };
    const parts = diff.split("\0").filter(Boolean);
    for (let i = 0; i + 1 < parts.length; i += 2) {
      const kind = parts[i][0];
      (kind === "A"
        ? copied.added
        : kind === "D"
        ? copied.removed
        : copied.changed).push(parts[i + 1]);
    }
    const from = `${sourceName} ${args.sourceRef} (${short(sourceSha)})`;
    const copiedItem = item(
      "copied",
      copied,
      `From ${from}: ${copied.added.length} added, ${copied.changed.length} changed, ${copied.removed.length} removed.`,
    );

    let pushedSha: string | null = null;
    let commitItem: Item;
    if (tree === baseTree) {
      // 5A: nothing to commit (only possible on an existing branch).
      commitItem = item(
        "commit",
        null,
        `Nothing to publish: ${branch} on ${args.target} already holds these files at ${
          short(base)
        }. Nothing was pushed.`,
      );
    } else {
      const who = (await git(args.source, [
        "log",
        "-1",
        "--format=%an%x00%ae",
        sourceSha,
      ])).split("\0");
      const name = args.authorName || who[0];
      const email = args.authorEmail || who[1];
      const message = args.message ||
        `Publish ${maps.map((m) => m.from).join(", ")} from ${
          short(sourceSha)
        }`;
      // commit-tree runs no hooks; its only parent is the base head.
      pushedSha = await git(
        work,
        ["commit-tree", tree, ...(base ? ["-p", base] : []), "-m", message],
        {
          GIT_AUTHOR_NAME: name,
          GIT_AUTHOR_EMAIL: email,
          GIT_COMMITTER_NAME: name,
          GIT_COMMITTER_EMAIL: email,
        },
      );

      // The new commit's only parent is `base`, so the remote branch is an
      // ancestor of it only while the remote is still at `base`.
      const now = await behaviour.lsRemote(url, branch);
      if (now !== base) {
        throw new Error(
          `Nothing was pushed: ${branch} on ${args.target} is now at ${
            short(now)
          }, not ${short(base)}, so the push would not be a fast-forward.`,
        );
      }
      const push = await exec("git", [
        "-c",
        "core.hooksPath=/dev/null",
        "push",
        "-q",
        "--no-verify",
        "--",
        url,
        `${pushedSha}:refs/heads/${branch}`,
      ], { cwd: work });
      if (!push.ok) {
        throw new Error(
          `Nothing was pushed: the remote refused the push of ${
            short(pushedSha)
          } to ${branch} (not a fast-forward, or no access): ${push.err}`,
        );
      }
      commitItem = item(
        "commit",
        pushedSha,
        `Committed ${short(pushedSha)} to ${branch} on ${args.target}.`,
      );
    }

    const expected = pushedSha ?? base;
    const readBack = await behaviour.lsRemote(url, branch);
    const equal = readBack === expected;
    const readItem = item(
      "readBack",
      readBack,
      `Remote head read back with git ls-remote: ${short(readBack)}.`,
    );
    if (!equal) {
      throw new Error(
        `${
          pushedSha ? `Pushed ${short(pushedSha)}` : "Nothing was pushed"
        }, but ${branch} on ${args.target} reads back as ${
          short(readBack)
        }. The publish was not recorded.`,
      );
    }
    const rec: PublishRecord = {
      repo: args.target,
      branch,
      remoteUrl: remoteUrl(args.target),
      sourceName,
      sourceRef: args.sourceRef,
      sourceSha,
      targetSha: expected!,
      pushed: pushedSha !== null,
      publishedAt: new Date().toISOString(),
    };
    await currentStore().write(recordName(args.target), rec);
    return [
      copiedItem,
      commitItem,
      readItem,
      item(
        "equal",
        true,
        `It equals ${
          pushedSha
            ? "the pushed commit"
            : "the head this publish was checked against"
        }.`,
      ),
      item("recorded", rec, `Recorded this publish for ${args.target}.`),
    ];
  } finally {
    await Deno.remove(tmp, { recursive: true }).catch(() => {});
  }
}

/**
 * For one target GitHub repo, report its branch's remote head, the repo's visibility and whether the head matches the last publish recorded for it; and, only when publish is true, copy selected paths from a source checkout's ref into that branch, refuse excluded files, commit, push only as a fast-forward and confirm the remote head.
 *
 * Status returns no items when no publish is recorded for the repo (or for
 * the branch asked), so the recipe shows its empty answer. Every refusal
 * throws, saying nothing was pushed and why.
 */
export async function run(
  args: RunArgs,
  _settings: GlobalArgs,
): Promise<Item[]> {
  if (!TARGET.test(args.target)) {
    throw new Error(`target must be owner/name, not "${args.target}".`);
  }
  return args.publish ? await publish(args) : await status(args);
}

/** What the run method calls. Tests swap these to point a repo at a local one. */
export const behaviour = { run, repoInfo, remoteUrl, lsRemote };

interface MethodContext {
  globalArgs: GlobalArgs;
  writeResource: (
    specName: string,
    name: string,
    data: Record<string, unknown>,
  ) => Promise<{ name: string }>;
  readResource?: (name: string) => Promise<Record<string, unknown> | null>;
  logger?: Logger;
}

/** The part of swamp's method logger this extension uses. */
interface Logger {
  info(message: string, props?: Record<string, unknown>): void;
}

/** The commit a publish made, from its items, or null. */
function committed(items: Item[]): unknown {
  return items.find((i) => i.fact === "commit")?.value ?? null;
}

/** The model's `publish` resource as a Store; the handles of records written go in `handles`. */
function storeFrom(
  context: MethodContext,
  handles: Array<{ name: string }>,
): Store {
  return {
    read: async (name) => {
      const data = await context.readResource?.(name);
      const parsed = PublishRecordSchema.safeParse(data);
      return parsed.success ? parsed.data : null;
    },
    write: async (name, record) => {
      handles.push(await context.writeResource("publish", name, record));
    },
  };
}

/** The `@puddleworks/git-mirror` model: `run` (status, or a publish when asked) and the read-only `status`. */
export const model = {
  type: "@puddleworks/git-mirror",
  version: "2026.12.21.1",
  globalArguments: GlobalArgsSchema,
  upgrades: [
    {
      toVersion: "2026.12.21.1",
      description:
        "Spec version 3: the recipe's example phrases name public puddle-works " +
        "repos. The behaviour, inputs and records are unchanged. No data " +
        "migration required.",
      upgradeAttributes: (old: Record<string, unknown>) => old,
    },
  ],
  resources: {
    result: {
      description:
        "Status (publish false): the repo, branch, visibility, the remote head " +
        "read with git ls-remote, the last recorded publish (source ref and " +
        "SHA, target SHA, time) and whether the head matches it, with one line " +
        "of text per fact; no answer when no publish is recorded for the repo, " +
        "so the recipe says No publish has been recorded for that repo. Publish" +
        " (publish true): the files added, changed and removed, the commit, and" +
        " the remote head read back with git ls-remote and whether it equals " +
        "the commit; the publish is recorded in swamp data, one record per " +
        "target repo, with a credential-free remote URL, once the read-back " +
        "equals the pushed commit.",
      schema: ResultSchema,
      lifetime: "infinite" as const,
      garbageCollection: 20,
    },
    publish: {
      description:
        "The last publish recorded for one target repo (instance publish-OWNER--NAME): repo, branch, credential-free remote URL, the source checkout's folder name, source ref and SHA, target SHA, whether anything was pushed, and when.",
      schema: PublishRecordSchema,
      lifetime: "infinite" as const,
      garbageCollection: 20,
    },
  },
  methods: {
    run: {
      description:
        "For one target GitHub repo, report its branch's remote head, the repo's visibility and whether the head matches the last publish recorded for it; and, only when publish is true, copy selected paths from a source checkout's ref into that branch, refuse excluded files, commit, push only as a fast-forward and confirm the remote head.",
      arguments: RunArgsSchema,
      execute: async (args: RunArgs, context: MethodContext) => {
        context.logger?.info(
          "git-mirror run on {target} (branch {branch}, publish {publish})",
          {
            target: args.target,
            branch: args.branch || "(default)",
            publish: args.publish,
          },
        );
        const handles: Array<{ name: string }> = [];
        const items = await withStore(
          storeFrom(context, handles),
          () => behaviour.run(args, context.globalArgs),
        ) as Item[];
        context.logger?.info(
          "git-mirror run on {target} done: {count} facts, commit {commit}",
          {
            target: args.target,
            count: items.length,
            commit: committed(items),
          },
        );
        const result: Result = { args, items, ranAt: new Date().toISOString() };
        const handle = await context.writeResource("result", "result", result);
        return { dataHandles: [handle, ...handles] };
      },
    },
    status: {
      description:
        "Read-only: for one target GitHub repo, report its branch's remote head (git ls-remote), the repo's visibility and whether the head matches the last publish recorded for it. Takes only target and branch, never copies, commits or pushes, and writes only its result. The recipe calls this.",
      arguments: StatusArgsSchema,
      execute: async (args: StatusArgs, context: MethodContext) => {
        context.logger?.info(
          "git-mirror status of {target} (branch {branch})",
          {
            target: args.target,
            branch: args.branch || "(default)",
          },
        );
        const items = await withStore(
          storeFrom(context, []),
          () => status(args),
        );
        context.logger?.info(
          "git-mirror status of {target} done: {count} facts",
          {
            target: args.target,
            count: items.length,
          },
        );
        const full = RunArgsSchema.parse({
          target: args.target,
          branch: args.branch,
        });
        const result: Result = {
          args: full,
          items,
          ranAt: new Date().toISOString(),
        };
        const handle = await context.writeResource("result", "result", result);
        return { dataHandles: [handle] };
      },
    },
  },
};
