/**
 * Tests for @puddleworks/git-mirror.
 *
 * Run with the "Test it" command in README.md.
 *
 * @module
 */
import { assertEquals } from "jsr:@std/assert@1.0.19";
import { assertSpyCallArgs, stub } from "jsr:@std/testing@1.0.21/mock";
import {
  behaviour,
  type GlobalArgs,
  GlobalArgsSchema,
  model,
  ResultSchema,
  RunArgsSchema,
} from "./git_mirror.ts";

/** Values for the required inputs. */
const REQUIRED = { target: "example" };

/**
 * Placeholders that only need to pass the schema: these tests stub `run`.
 * Tests of the real behaviour call `run` with working settings of their own.
 */
const SETTINGS: GlobalArgs = {};

Deno.test("model type matches the app spec", () => {
  assertEquals(model.type, "@puddleworks/git-mirror");
});

Deno.test("run arguments are exactly the specification inputs", () => {
  assertEquals(Object.keys(RunArgsSchema.shape).sort(), [
    "authorEmail",
    "authorName",
    "branch",
    "exclude",
    "message",
    "paths",
    "publish",
    "source",
    "sourceRef",
    "target",
  ]);
});

Deno.test("run arguments apply the specification defaults", () => {
  assertEquals(RunArgsSchema.parse(REQUIRED), {
    ...REQUIRED,
    branch: "",
    publish: false,
    source: "",
    sourceRef: "HEAD",
    paths: "",
    exclude: "",
    authorName: "",
    authorEmail: "",
    message: "",
  });
});

Deno.test("run arguments require target", () => {
  assertEquals(
    RunArgsSchema.safeParse({ ...REQUIRED, target: undefined }).success,
    false,
  );
});

Deno.test("run arguments reject values of the wrong type", () => {
  const wrong: Array<[string, unknown]> = [
    ["target", 1],
    ["branch", 1],
    ["publish", "yes"],
    ["source", 1],
    ["sourceRef", 1],
    ["paths", 1],
    ["exclude", 1],
    ["authorName", 1],
    ["authorEmail", 1],
    ["message", 1],
  ];
  for (const [name, value] of wrong) {
    assertEquals(
      RunArgsSchema.safeParse({ ...REQUIRED, [name]: value }).success,
      false,
      name,
    );
  }
});

Deno.test("run writes one result resource with the arguments it ran with", async () => {
  using runStub = stub(behaviour, "run", () => Promise.resolve([]));
  const args = RunArgsSchema.parse(REQUIRED);
  const writes: Array<{ specName: string; data: Record<string, unknown> }> = [];
  const out = await model.methods.run.execute(args, {
    globalArgs: SETTINGS,
    writeResource: (specName, name, data) => {
      writes.push({ specName, data });
      return Promise.resolve({ name });
    },
  });
  assertEquals(out.dataHandles.length, 1);
  assertSpyCallArgs(runStub, 0, [args, SETTINGS]);
  assertEquals(writes.length, 1);
  assertEquals(writes[0].specName, "result");
  assertEquals(writes[0].data.args, args);
  assertEquals(ResultSchema.safeParse(writes[0].data).success, true);
});

// ---------------------------------------------------------------------------
// Tests of the real behaviour: real git against bare repos in a temp folder.
// `repoInfo` and `remoteUrl` are stubbed so `owner/name` points at a bare repo;
// the publish record lives in an in-memory store.
// ---------------------------------------------------------------------------

import {
  assert,
  assertMatch,
  assertNotEquals,
  assertRejects,
  assertStringIncludes,
} from "jsr:@std/assert@1.0.19";
import { parse as parseYaml } from "jsr:@std/yaml@1.0.10";
import {
  type Item,
  type PublishRecord,
  recordName,
  run,
  StatusArgsSchema,
  type Store,
  withStore,
} from "./git_mirror.ts";

const GIT_ENV = {
  GIT_AUTHOR_NAME: "Setup",
  GIT_AUTHOR_EMAIL: "setup@example.com",
  GIT_COMMITTER_NAME: "Setup",
  GIT_COMMITTER_EMAIL: "setup@example.com",
};

async function git(cwd: string, ...args: string[]): Promise<string> {
  const out = await new Deno.Command("git", {
    args: [
      "-c",
      "commit.gpgsign=false",
      "-c",
      "core.hooksPath=/dev/null",
      ...args,
    ],
    cwd,
    env: GIT_ENV,
    stdout: "piped",
    stderr: "piped",
  }).output();
  if (!out.success) {
    throw new Error(
      `git ${args.join(" ")}: ${new TextDecoder().decode(out.stderr)}`,
    );
  }
  return new TextDecoder().decode(out.stdout).trim();
}

async function writeFiles(dir: string, files: Record<string, string>) {
  for (const [path, content] of Object.entries(files)) {
    const full = `${dir}/${path}`;
    await Deno.mkdir(full.slice(0, full.lastIndexOf("/")), { recursive: true });
    await Deno.writeTextFile(full, content);
  }
}

/** A working repo with one commit of `files`, authored as `author`. */
async function makeRepo(
  dir: string,
  files: Record<string, string>,
  author = { name: "Source Author", email: "source@example.com" },
): Promise<string> {
  await Deno.mkdir(dir, { recursive: true });
  await git(dir, "init", "-q", "-b", "main");
  await writeFiles(dir, files);
  await git(dir, "add", "-A");
  await new Deno.Command("git", {
    args: [
      "-c",
      "commit.gpgsign=false",
      "commit",
      "-q",
      "--no-verify",
      "-m",
      "source",
    ],
    cwd: dir,
    env: {
      GIT_AUTHOR_NAME: author.name,
      GIT_AUTHOR_EMAIL: author.email,
      GIT_COMMITTER_NAME: author.name,
      GIT_COMMITTER_EMAIL: author.email,
    },
  }).output();
  return await git(dir, "rev-parse", "HEAD");
}

/** A bare target repo whose `main` holds `files` (or no branch at all). */
async function makeTarget(
  root: string,
  name: string,
  files: Record<string, string> | null,
): Promise<string> {
  const bare = `${root}/${name}.git`;
  await git(root, "init", "-q", "--bare", "-b", "main", bare);
  if (files) {
    const work = `${root}/${name}-seed`;
    await makeRepo(work, files);
    await git(work, "push", "-q", bare, "HEAD:refs/heads/main");
  }
  return bare;
}

/** Adds one commit to the bare repo's branch from a scratch clone. */
async function pushCompeting(root: string, bare: string, branch = "main") {
  const work = await Deno.makeTempDir({ dir: root });
  await git(work, "clone", "-q", "-b", branch, bare, "c");
  await writeFiles(`${work}/c`, { "competing.txt": "someone else\n" });
  await git(`${work}/c`, "add", "-A");
  await git(`${work}/c`, "commit", "-q", "--no-verify", "-m", "competing");
  await git(`${work}/c`, "push", "-q", "origin", `HEAD:refs/heads/${branch}`);
}

async function head(bare: string, branch = "main"): Promise<string | null> {
  const out = await git(bare, "ls-remote", bare, `refs/heads/${branch}`);
  return out ? out.split("\t")[0] : null;
}

async function tree(
  bare: string,
  ref = "main",
): Promise<Record<string, string>> {
  const files: Record<string, string> = {};
  const list = await git(bare, "ls-tree", "-r", "--name-only", ref);
  for (const path of list.split("\n").filter(Boolean)) {
    files[path] = await git(bare, "show", `${ref}:${path}`);
  }
  return files;
}

class MemoryStore implements Store {
  records = new Map<string, PublishRecord>();
  writes = 0;
  read(name: string) {
    return Promise.resolve(this.records.get(name) ?? null);
  }
  write(name: string, record: PublishRecord) {
    this.writes++;
    this.records.set(name, record);
    return Promise.resolve();
  }
}

interface World {
  root: string;
  bares: Record<string, string>;
  store: MemoryStore;
  visibility: Record<string, string>;
  defaultBranch: Record<string, string>;
  [Symbol.asyncDispose](): Promise<void>;
}

/** Points each `owner/name` at a bare repo and gives it a visibility. */
async function world(
  targets: Record<string, Record<string, string> | null>,
): Promise<World> {
  const root = await Deno.realPath(
    await Deno.makeTempDir({ prefix: "git-mirror-test-" }),
  );
  const bares: Record<string, string> = {};
  const visibility: Record<string, string> = {};
  const defaultBranch: Record<string, string> = {};
  for (const [target, files] of Object.entries(targets)) {
    bares[target] = await makeTarget(root, target.replace("/", "--"), files);
    // One test repo reads as private, so the tests see both values.
    visibility[target] = target.endsWith("puddle-tooling") ? "private" : "public";
  }
  const urlStub = stub(behaviour, "remoteUrl", (t: string) => {
    if (!bares[t]) throw new Error(`no test repo for ${t}`);
    return bares[t];
  });
  const infoStub = stub(behaviour, "repoInfo", (t: string) => {
    if (!bares[t]) {
      return Promise.reject(
        new Error(
          `GraphQL: Could not resolve to a Repository with the name '${t}'.`,
        ),
      );
    }
    return Promise.resolve({
      visibility: visibility[t],
      defaultBranch: defaultBranch[t] ?? "main",
    });
  });
  return {
    root,
    bares,
    store: new MemoryStore(),
    visibility,
    defaultBranch,
    async [Symbol.asyncDispose]() {
      urlStub.restore();
      infoStub.restore();
      await Deno.remove(root, { recursive: true });
    },
  };
}

function args(over: Partial<ReturnType<typeof RunArgsSchema.parse>>) {
  return RunArgsSchema.parse({
    target: "puddle-works/git-mirror",
    ...over,
  });
}

async function runIn(
  w: World,
  over: Parameters<typeof args>[0],
): Promise<Item[]> {
  return await withStore(w.store, () => run(args(over), SETTINGS)) as Item[];
}

function fact(items: Item[], name: string): Item {
  const found = items.find((i) => i.fact === name);
  assert(found, `no ${name} in ${JSON.stringify(items)}`);
  return found;
}

const SOURCE_FILES = {
  "plugins/guardrails/index.ts": "export const x = 1;\n",
  "plugins/guardrails/README.md": "# guardrails\n",
  "plugins/guardrails-extra/more.ts": "more\n",
  "zsh/.zshrc": "export A=1\n",
  "other.txt": "not listed\n",
};

Deno.test("AC1, AC2: status answers head, visibility and a match after a publish", async () => {
  await using w = await world({
    "puddle-works/git-mirror": { "keep.txt": "keep\n" },
    "puddle-works/puddle-tooling": { "keep.txt": "keep\n" },
  });
  const src = `${w.root}/src`;
  const sha = await makeRepo(src, SOURCE_FILES);
  for (
    const target of ["puddle-works/git-mirror", "puddle-works/puddle-tooling"]
  ) {
    await runIn(w, { target, publish: true, source: src, paths: "zsh" });
    const pushed = await head(w.bares[target]);
    const items = await runIn(w, { target });
    assertEquals(fact(items, "visibility").value, w.visibility[target]);
    assertStringIncludes(fact(items, "visibility").text, target);
    assertEquals(fact(items, "head").value, pushed);
    assertEquals(fact(items, "branch").value, "main");
    const last = fact(items, "lastPublish").value as PublishRecord;
    assertEquals(last.sourceRef, "HEAD");
    assertEquals(last.sourceSha, sha);
    assertEquals(last.targetSha, pushed);
    assertMatch(last.publishedAt, /^\d{4}-\d\d-\d\dT/);
    assertEquals(fact(items, "matches").value, true);
    assertStringIncludes(fact(items, "matches").text, "matches");
  }
  // Someone else moves one target: it no longer matches.
  await pushCompeting(w.root, w.bares["puddle-works/puddle-tooling"]);
  const moved = await runIn(w, { target: "puddle-works/puddle-tooling" });
  assertEquals(fact(moved, "matches").value, false);
  assertEquals(
    fact(moved, "head").value,
    await head(w.bares["puddle-works/puddle-tooling"]),
  );
});

Deno.test("AC3: no recorded publish gives no answer, and the recipe says so", async () => {
  await using w = await world({
    "puddle-works/git-mirror": { "keep.txt": "keep\n" },
  });
  assertEquals(await runIn(w, {}), []);
  const recipe = parseYaml(
    await Deno.readTextFile(
      new URL(
        "../../workflows/workflow-git-mirror-recipe.yaml",
        import.meta.url,
      ),
    ),
  ) as { tags: { puddlerouterRecipe: string } };
  const tag = JSON.parse(recipe.tags.puddlerouterRecipe);
  assertEquals(tag.empty, "No publish has been recorded for that repo.");
});

Deno.test("AC3: a record for another branch than the one asked gives no answer", async () => {
  await using w = await world({
    "puddle-works/git-mirror": { "keep.txt": "keep\n" },
  });
  const src = `${w.root}/src`;
  await makeRepo(src, SOURCE_FILES);
  await runIn(w, { publish: true, source: src, paths: "zsh" });
  assertEquals(await runIn(w, { branch: "other" }), []);
  assertNotEquals(await runIn(w, { branch: "main" }), []);
});

Deno.test("AC4: publish commits only the listed paths, mirrored, on top of the old head", async () => {
  await using w = await world({
    "puddle-works/git-mirror": {
      "keep.txt": "keep\n",
      "guardrails/old.ts": "deleted in the source\n",
      "guardrails/index.ts": "old\n",
    },
  });
  const before = await head(w.bares["puddle-works/git-mirror"]);
  const src = `${w.root}/src`;
  await makeRepo(src, SOURCE_FILES);
  const items = await runIn(w, {
    publish: true,
    source: src,
    paths: "plugins/guardrails:guardrails, zsh/.zshrc",
  });
  const bare = w.bares["puddle-works/git-mirror"];
  assertEquals(await tree(bare), {
    "keep.txt": "keep",
    "guardrails/index.ts": "export const x = 1;",
    "guardrails/README.md": "# guardrails",
    "zsh/.zshrc": "export A=1",
  });
  const after = await head(bare);
  assertEquals(await git(bare, "rev-parse", `${after}^`), before);
  assertEquals(await git(bare, "rev-list", "--count", after!), "2");
  assertEquals(
    await git(bare, "log", "-1", "--format=%an <%ae>|%cn <%ce>", after!),
    "Source Author <source@example.com>|Source Author <source@example.com>",
  );
  const copied = fact(items, "copied").value as {
    added: string[];
    changed: string[];
    removed: string[];
  };
  assertEquals(copied.added.sort(), ["guardrails/README.md", "zsh/.zshrc"]);
  assertEquals(copied.changed, ["guardrails/index.ts"]);
  assertEquals(copied.removed, ["guardrails/old.ts"]);
  assertEquals(fact(items, "commit").value, after);
});

Deno.test("AC4: the given author and message are used", async () => {
  await using w = await world({
    "puddle-works/git-mirror": { "keep.txt": "keep\n" },
  });
  const src = `${w.root}/src`;
  await makeRepo(src, SOURCE_FILES);
  await runIn(w, {
    publish: true,
    source: src,
    paths: "zsh",
    authorName: "Given Name",
    authorEmail: "given@example.com",
    message: "Mirror zsh",
  });
  const bare = w.bares["puddle-works/git-mirror"];
  assertEquals(
    await git(bare, "log", "-1", "--format=%an <%ae>|%s", "main"),
    "Given Name <given@example.com>|Mirror zsh",
  );
});

Deno.test("AC4: the default message names the paths and the source commit", async () => {
  await using w = await world({
    "puddle-works/git-mirror": { "keep.txt": "keep\n" },
  });
  const src = `${w.root}/src`;
  const sha = await makeRepo(src, SOURCE_FILES);
  await runIn(w, { publish: true, source: src, paths: "zsh,other.txt" });
  assertEquals(
    await git(
      w.bares["puddle-works/git-mirror"],
      "log",
      "-1",
      "--format=%s",
      "main",
    ),
    `Publish zsh, other.txt from ${sha.slice(0, 7)}`,
  );
});

Deno.test("AC4: files come from sourceRef, not the working tree", async () => {
  await using w = await world({
    "puddle-works/git-mirror": { "keep.txt": "keep\n" },
  });
  const src = `${w.root}/src`;
  await makeRepo(src, SOURCE_FILES);
  await git(src, "tag", "v1");
  await writeFiles(src, { "zsh/.zshrc": "uncommitted\n" });
  await runIn(w, { publish: true, source: src, sourceRef: "v1", paths: "zsh" });
  assertEquals(
    (await tree(w.bares["puddle-works/git-mirror"]))["zsh/.zshrc"],
    "export A=1",
  );
});

async function excludedFileRefuses(exclude: string, file: string) {
  await using w = await world({
    "puddle-works/git-mirror": { "keep.txt": "keep\n" },
  });
  const src = `${w.root}/src`;
  await makeRepo(src, { ...SOURCE_FILES, [file]: "secret\n" });
  const before = await head(w.bares["puddle-works/git-mirror"]);
  const err = await assertRejects(
    () =>
      runIn(w, {
        publish: true,
        source: src,
        paths: "zsh,other.txt",
        exclude: `foo.txt, ${exclude}`,
      }),
  );
  assertStringIncludes((err as Error).message, file);
  assertStringIncludes(
    (err as Error).message,
    "Nothing was committed or pushed",
  );
  assertEquals(await head(w.bares["puddle-works/git-mirror"]), before);
  assertEquals(w.store.writes, 0);
}

Deno.test("AC4: an excluded file (.env) refuses the whole publish and pushes nothing", async () => {
  await excludedFileRefuses(".env", "zsh/.env");
});

Deno.test("AC4: an excluded file (secrets/**) refuses the whole publish and pushes nothing", async () => {
  await excludedFileRefuses("secrets/**", "zsh/secrets/key");
});

Deno.test("AC4: an excluded file (*.pem) refuses the whole publish and pushes nothing", async () => {
  await excludedFileRefuses("*.pem", "zsh/id.pem");
});

Deno.test("AC4: an exclude pattern is matched against the target path too", async () => {
  await using w = await world({
    "puddle-works/git-mirror": { "keep.txt": "keep\n" },
  });
  const src = `${w.root}/src`;
  await makeRepo(src, SOURCE_FILES);
  await assertRejects(
    () =>
      runIn(w, {
        publish: true,
        source: src,
        paths: "plugins/guardrails:public/guardrails",
        exclude: "public/**",
      }),
    Error,
    "public/guardrails/index.ts",
  );
});

Deno.test("AC5: after a publish, the head read back equals the pushed commit and is recorded", async () => {
  await using w = await world({
    "puddle-works/git-mirror": { "keep.txt": "keep\n" },
  });
  const src = `${w.root}/src`;
  const sha = await makeRepo(src, SOURCE_FILES);
  const items = await runIn(w, { publish: true, source: src, paths: "zsh" });
  const pushed = await head(w.bares["puddle-works/git-mirror"]);
  assertEquals(fact(items, "commit").value, pushed);
  assertEquals(fact(items, "readBack").value, pushed);
  assertEquals(fact(items, "equal").value, true);
  assertStringIncludes(fact(items, "readBack").text, "ls-remote");
  const record = w.store.records.get(
    recordName("puddle-works/git-mirror"),
  )!;
  assertEquals(record.targetSha, pushed);
  assertEquals(record.sourceSha, sha);
  assertEquals(record.branch, "main");
  assertEquals(record.pushed, true);
});

Deno.test("AC6: when the target moved before the push, nothing is pushed and it says so", async () => {
  await using w = await world({
    "puddle-works/git-mirror": { "keep.txt": "keep\n" },
  });
  const src = `${w.root}/src`;
  await makeRepo(src, SOURCE_FILES);
  const bare = w.bares["puddle-works/git-mirror"];
  const real = behaviour.lsRemote;
  let calls = 0;
  using _ls = stub(
    behaviour,
    "lsRemote",
    async (url: string, branch: string) => {
      const sha = await real(url, branch);
      if (++calls === 1) await pushCompeting(w.root, bare);
      return sha;
    },
  );
  const err = await assertRejects(() =>
    runIn(w, { publish: true, source: src, paths: "zsh" })
  );
  assertStringIncludes((err as Error).message, "Nothing was pushed");
  assertStringIncludes((err as Error).message, "fast-forward");
  assertEquals(Object.keys(await tree(bare)).sort(), [
    "competing.txt",
    "keep.txt",
  ]);
  assertEquals(w.store.writes, 0);
});

Deno.test("AC6: a push the remote refuses pushes nothing and says so", async () => {
  await using w = await world({
    "puddle-works/git-mirror": { "keep.txt": "keep\n" },
  });
  const src = `${w.root}/src`;
  await makeRepo(src, SOURCE_FILES);
  const bare = w.bares["puddle-works/git-mirror"];
  // The remote moves after the last check, which still sees the old head:
  // git itself refuses the non-fast-forward push.
  const real = behaviour.lsRemote;
  let calls = 0;
  let first: string | null = null;
  using _ls = stub(
    behaviour,
    "lsRemote",
    async (url: string, branch: string) => {
      calls++;
      if (calls === 1) return first = await real(url, branch);
      if (calls === 2) {
        await pushCompeting(w.root, bare);
        return first;
      }
      return await real(url, branch);
    },
  );
  const err = await assertRejects(() =>
    runIn(w, { publish: true, source: src, paths: "zsh" })
  );
  assertStringIncludes((err as Error).message, "Nothing was pushed");
  assertEquals(Object.keys(await tree(bare)).sort(), [
    "competing.txt",
    "keep.txt",
  ]);
  assertEquals(w.store.writes, 0);
});

Deno.test("4A: a branch that does not exist yet is created with one root commit", async () => {
  await using w = await world({ "puddle-works/git-mirror": null });
  const src = `${w.root}/src`;
  await makeRepo(src, SOURCE_FILES);
  const items = await runIn(w, {
    publish: true,
    source: src,
    paths: "zsh",
    branch: "main",
  });
  const bare = w.bares["puddle-works/git-mirror"];
  assertEquals(await git(bare, "rev-list", "--count", "main"), "1");
  assertEquals(await tree(bare), { "zsh/.zshrc": "export A=1" });
  assertEquals(fact(items, "equal").value, true);
});

Deno.test("5A: paths that already match push nothing but record the publish", async () => {
  await using w = await world({
    "puddle-works/git-mirror": {
      "keep.txt": "keep\n",
      "zsh/.zshrc": "export A=1\n",
    },
  });
  const src = `${w.root}/src`;
  await makeRepo(src, SOURCE_FILES);
  const bare = w.bares["puddle-works/git-mirror"];
  const before = await head(bare);
  const items = await runIn(w, { publish: true, source: src, paths: "zsh" });
  assertEquals(await head(bare), before);
  assertEquals(fact(items, "commit").value, null);
  assertStringIncludes(fact(items, "commit").text, "Nothing to publish");
  const record = w.store.records.get(
    recordName("puddle-works/git-mirror"),
  )!;
  assertEquals(record.targetSha, before);
  assertEquals(record.pushed, false);
  assertEquals(fact(await runIn(w, {}), "matches").value, true);
});

Deno.test("the recipe's status run changes nothing: no push, no record", async () => {
  await using w = await world({
    "puddle-works/git-mirror": { "keep.txt": "keep\n" },
  });
  const bare = w.bares["puddle-works/git-mirror"];
  const before = await git(bare, "for-each-ref");
  await runIn(w, {});
  assertEquals(await git(bare, "for-each-ref"), before);
  assertEquals(w.store.writes, 0);
});

Deno.test("the record has a credential-free URL and no absolute source path", async () => {
  await using w = await world({
    "puddle-works/git-mirror": { "keep.txt": "keep\n" },
  });
  const src = `${w.root}/dotfiles`;
  await makeRepo(src, SOURCE_FILES);
  await runIn(w, { publish: true, source: src, paths: "zsh" });
  const record = w.store.records.get(
    recordName("puddle-works/git-mirror"),
  )!;
  assertEquals(
    record.remoteUrl,
    "https://github.com/puddle-works/git-mirror.git",
  );
  assertEquals(record.sourceName, "dotfiles");
  assert(
    !JSON.stringify(record).includes(w.root),
    "the record holds the source's absolute path",
  );
});

Deno.test("remoteUrl is the plain https URL, with no credentials", () => {
  assertEquals(
    behaviour.remoteUrl("puddle-works/puddle-tooling"),
    "https://github.com/puddle-works/puddle-tooling.git",
  );
});

Deno.test("recordName is one name per repo, in lower case", () => {
  assertEquals(
    recordName("Example-Owner/Swamp-Dotfiles"),
    "publish-example-owner--swamp-dotfiles",
  );
});

Deno.test("bad inputs fail the run before anything is pushed", async () => {
  await using w = await world({
    "puddle-works/git-mirror": { "keep.txt": "keep\n" },
  });
  const src = `${w.root}/src`;
  await makeRepo(src, SOURCE_FILES);
  const bare = w.bares["puddle-works/git-mirror"];
  const before = await head(bare);
  const cases: Array<[Parameters<typeof args>[0], string]> = [
    [{ target: "not-a-repo" }, "owner/name"],
    [{ target: "a/b/c" }, "owner/name"],
    [{ publish: true, paths: "zsh" }, "source"],
    [{ publish: true, source: src }, "paths"],
    [{ publish: true, source: "relative/dir", paths: "zsh" }, "absolute"],
    [{ publish: true, source: w.root, paths: "zsh" }, "git checkout"],
    [{ publish: true, source: src, paths: "../zsh" }, ".."],
    [{ publish: true, source: src, paths: "zsh:../x" }, ".."],
    [{ publish: true, source: src, paths: "." }, "root"],
    [{ publish: true, source: src, paths: "/etc" }, "relative"],
    [{ publish: true, source: src, paths: "zsh:.git/hooks" }, ".git"],
    [{ publish: true, source: src, paths: "zsh:a,other.txt:a/b" }, "overlap"],
    [{ publish: true, source: src, paths: "missing" }, "missing"],
    [
      { publish: true, source: src, sourceRef: "no-such-ref", paths: "zsh" },
      "no-such-ref",
    ],
  ];
  for (const [over, text] of cases) {
    await assertRejects(
      () => runIn(w, over),
      Error,
      text,
      JSON.stringify(over),
    );
  }
  assertEquals(await head(bare), before);
  assertEquals(w.store.writes, 0);
});

Deno.test("a repo gh can't read fails the run with gh's reason", async () => {
  await using w = await world({});
  await assertRejects(
    () => runIn(w, { target: "nobody/nothing" }),
    Error,
    "Could not resolve",
  );
});

Deno.test("recipe: both agreed phrases match and capture the repo", async () => {
  const recipe = parseYaml(
    await Deno.readTextFile(
      new URL(
        "../../workflows/workflow-git-mirror-recipe.yaml",
        import.meta.url,
      ),
    ),
  ) as { tags: { puddlerouterRecipe: string } };
  const tag = JSON.parse(recipe.tags.puddlerouterRecipe);
  const spec = JSON.parse(
    await Deno.readTextFile(
      new URL("../../spec/app-spec.json", import.meta.url),
    ),
  ) as {
    specification: { recipe: { examples: Array<{ phrase: string }> } };
    source: { version: number };
  };
  const phrases = spec.specification.recipe.examples.map((e) => e.phrase);
  assertEquals(phrases, [
    "mirror status puddle-works/git-mirror",
    "mirror status puddle-works/puddle-tooling",
  ]);
  assertEquals(tag.source.version, spec.source.version);
  const repoShape = /^[A-Za-z0-9-]+\/[\w.-]+$/;
  for (const phrase of phrases) {
    const repo = phrase.replace(/^mirror status /, "");
    const m = new RegExp(tag.pattern).exec(phrase);
    assert(m, phrase);
    assertEquals(m[1], repo);
    assertMatch(m[1], repoShape);
  }
  assertEquals(tag.each.line, "{text}");
  assertEquals(tag.template, "{lines}");
  assertEquals(tag.inputs, { target: { capture: 1, as: "repo" } });
  const step = (recipe as unknown as {
    jobs: Array<{ steps: Array<{ task: { methodName: string } }> }>;
  })
    .jobs[0].steps[0];
  assertEquals(step.task.methodName, "status");
});

Deno.test("the manifest says the extension writes, not that it only reads", async () => {
  const manifest = parseYaml(
    await Deno.readTextFile(new URL("../../manifest.yaml", import.meta.url)),
  ) as { labels: string[] };
  assert(manifest.labels.includes("effects-write"));
  assert(!manifest.labels.includes("effects-read"));
});

Deno.test("status takes only target and branch", () => {
  assertEquals(Object.keys(StatusArgsSchema.shape).sort(), [
    "branch",
    "target",
  ]);
  assertEquals(StatusArgsSchema.parse({ target: "a/b" }), {
    target: "a/b",
    branch: "",
  });
  assertEquals(Object.keys(model.methods).sort(), ["run", "status"]);
});

Deno.test("the status method answers as run does and writes only its result", async () => {
  await using w = await world({
    "puddle-works/git-mirror": { "keep.txt": "keep\n" },
  });
  const src = `${w.root}/src`;
  await makeRepo(src, SOURCE_FILES);
  await runIn(w, { publish: true, source: src, paths: "zsh" });
  const bare = w.bares["puddle-works/git-mirror"];
  const refs = await git(bare, "for-each-ref");
  const record = w.store.records.get(
    recordName("puddle-works/git-mirror"),
  )!;
  const writes: Array<{ specName: string; data: Record<string, unknown> }> = [];
  const out = await model.methods.status.execute({
    target: "puddle-works/git-mirror",
    branch: "",
  }, {
    globalArgs: SETTINGS,
    writeResource: (specName, name, data) => {
      writes.push({ specName, data });
      return Promise.resolve({ name });
    },
    readResource: (name) =>
      Promise.resolve(
        name === recordName("puddle-works/git-mirror")
          ? { ...record }
          : null,
      ),
  });
  assertEquals(out.dataHandles.length, 1);
  assertEquals(writes.map((x) => x.specName), ["result"]);
  assertEquals(ResultSchema.safeParse(writes[0].data).success, true);
  const items = writes[0].data.items as Item[];
  assertEquals(fact(items, "matches").value, true);
  assertEquals(items, await runIn(w, {}));
  assertEquals(await git(bare, "for-each-ref"), refs);
});

Deno.test("the status method gives no answer when no publish is recorded", async () => {
  await using _w = await world({
    "puddle-works/git-mirror": { "keep.txt": "keep\n" },
  });
  const writes: Array<Record<string, unknown>> = [];
  await model.methods.status.execute({
    target: "puddle-works/git-mirror",
    branch: "",
  }, {
    globalArgs: SETTINGS,
    writeResource: (_s, name, data) => {
      writes.push(data);
      return Promise.resolve({ name });
    },
    readResource: () => Promise.resolve(null),
  });
  assertEquals(writes[0].items, []);
});

Deno.test("AC4: files are the committed blobs, whatever .gitattributes says (export-ignore, export-subst)", async () => {
  await using w = await world({
    "puddle-works/git-mirror": { "pub/b": "old b\n" },
  });
  const src = `${w.root}/src`;
  await makeRepo(src, {
    ".gitattributes": "pub/b export-ignore\npub/c export-subst\n",
    "pub/a": "a\n",
    "pub/b": "b\n",
    "pub/c": "v=$Format:%h$\n",
  });
  await runIn(w, { publish: true, source: src, paths: "pub" });
  assertEquals(await tree(w.bares["puddle-works/git-mirror"]), {
    "pub/a": "a",
    "pub/b": "b",
    "pub/c": "v=$Format:%h$",
  });
});

Deno.test("AC4: executable bits and symlinks are kept", async () => {
  await using w = await world({
    "puddle-works/git-mirror": { "keep.txt": "keep\n" },
  });
  const src = `${w.root}/src`;
  await makeRepo(src, { "bin/run.sh": "#!/bin/sh\n" });
  await Deno.chmod(`${src}/bin/run.sh`, 0o755);
  await Deno.symlink("run.sh", `${src}/bin/link`);
  await git(src, "add", "-A");
  await git(src, "commit", "-q", "--no-verify", "-m", "modes");
  await runIn(w, { publish: true, source: src, paths: "bin" });
  const modes = await git(
    w.bares["puddle-works/git-mirror"],
    "ls-tree",
    "-r",
    "main",
    "bin",
  );
  assertStringIncludes(modes, "100755 blob");
  assertStringIncludes(modes, "120000 blob");
});

Deno.test("an exclude pattern starting with / matches only from the root", async () => {
  await using w = await world({
    "puddle-works/git-mirror": { "keep.txt": "keep\n" },
  });
  const src = `${w.root}/src`;
  await makeRepo(src, SOURCE_FILES);
  await runIn(w, {
    publish: true,
    source: src,
    paths: "plugins/guardrails",
    exclude: "/guardrails/**",
  });
  assert(
    (await tree(w.bares["puddle-works/git-mirror"]))[
      "plugins/guardrails/index.ts"
    ],
  );
});

Deno.test("an empty repo with no default branch needs branch", async () => {
  await using w = await world({ "puddle-works/git-mirror": null });
  const src = `${w.root}/src`;
  await makeRepo(src, SOURCE_FILES);
  w.defaultBranch["puddle-works/git-mirror"] = "";
  await assertRejects(
    () => runIn(w, { publish: true, source: src, paths: "zsh" }),
    Error,
    "give branch",
  );
  assertEquals(await head(w.bares["puddle-works/git-mirror"]), null);
});

async function folderPatternRefuses(exclude: string, file: string) {
  await using w = await world({
    "puddle-works/git-mirror": { "keep.txt": "keep\n" },
  });
  const src = `${w.root}/src`;
  await makeRepo(src, { ...SOURCE_FILES, [file]: "secret\n" });
  const before = await head(w.bares["puddle-works/git-mirror"]);
  await assertRejects(
    () => runIn(w, { publish: true, source: src, paths: "zsh", exclude }),
    Error,
    file,
  );
  assertEquals(await head(w.bares["puddle-works/git-mirror"]), before);
}

Deno.test("R2-F1: a folder pattern (secrets) refuses every file below that folder", async () => {
  await folderPatternRefuses("secrets", "zsh/secrets/key");
});

Deno.test("R2-F1: a folder pattern (.ssh) refuses every file below that folder", async () => {
  await folderPatternRefuses(".ssh", "zsh/.ssh/id_ed25519");
});

Deno.test("R2-F1: a folder pattern (zsh/private) refuses every file below that folder", async () => {
  await folderPatternRefuses("zsh/private", "zsh/private/a/b");
});

Deno.test("R2-F3: the target's .gitattributes can't change a copied blob", async () => {
  await using w = await world({
    "puddle-works/git-mirror": {
      ".gitattributes": "* text eol=crlf\n*.dat filter=nosuch\n",
      "keep.txt": "keep\n",
    },
  });
  const src = `${w.root}/src`;
  await makeRepo(src, {
    "zsh/a.txt": "line one\nline two\n",
    "zsh/b.dat": "data\r\n",
  });
  const srcTree = await git(src, "ls-tree", "-r", "HEAD", "zsh");
  await runIn(w, { publish: true, source: src, paths: "zsh" });
  assertEquals(
    await git(
      w.bares["puddle-works/git-mirror"],
      "ls-tree",
      "-r",
      "main",
      "zsh",
    ),
    srcTree,
  );
});

Deno.test("R2-F3: a global hooks path can't run on the commit", async () => {
  await using w = await world({
    "puddle-works/git-mirror": { "keep.txt": "keep\n" },
  });
  const src = `${w.root}/src`;
  await makeRepo(src, SOURCE_FILES);
  const hooks = `${w.root}/hooks`;
  await Deno.mkdir(hooks);
  for (const hook of ["pre-commit", "commit-msg", "pre-push"]) {
    await Deno.writeTextFile(`${hooks}/${hook}`, "#!/bin/sh\nexit 1\n", {
      mode: 0o755,
    });
  }
  Deno.env.set("GIT_CONFIG_COUNT", "1");
  Deno.env.set("GIT_CONFIG_KEY_0", "core.hooksPath");
  Deno.env.set("GIT_CONFIG_VALUE_0", hooks);
  try {
    const items = await runIn(w, { publish: true, source: src, paths: "zsh" });
    assertEquals(fact(items, "equal").value, true);
  } finally {
    Deno.env.delete("GIT_CONFIG_COUNT");
    Deno.env.delete("GIT_CONFIG_KEY_0");
    Deno.env.delete("GIT_CONFIG_VALUE_0");
  }
});

// ---------------------------------------------------------------------------
// Review round 1: CR1-F1 (each run keeps its own store) and CR1-F2 (logging).
// ---------------------------------------------------------------------------

function later<T>(ms: number, fn: () => Promise<T>): Promise<T> {
  return new Promise((resolve, reject) =>
    setTimeout(() => fn().then(resolve, reject), ms)
  );
}

Deno.test("CR1-F1: two runs at once each read their own store", async () => {
  await using w = await world({
    "puddle-works/git-mirror": { "keep.txt": "keep\n" },
  });
  const src = `${w.root}/src`;
  await makeRepo(src, SOURCE_FILES);
  await runIn(w, { publish: true, source: src, paths: "zsh" });
  const status = () => run(args({}), SETTINGS) as Promise<Item[]>;
  // The first run starts first and finishes first; the second is still
  // running with its own, empty, store when the first reads its record.
  const [first, second] = await Promise.all([
    withStore(w.store, () => later(10, status)),
    withStore(new MemoryStore(), () => later(400, status)),
  ]);
  assertEquals(fact(first, "matches").value, true);
  assertEquals(second, []);
});

interface Logged {
  level: string;
  message: string;
  props: Record<string, unknown>;
}

function recorder(logs: Logged[]) {
  const at = (level: string) => (message: string, props = {}) => {
    logs.push({ level, message, props });
  };
  return {
    debug: at("debug"),
    info: at("info"),
    warn: at("warn"),
    error: at("error"),
  };
}

Deno.test("CR1-F2: run logs at info when it starts and when it ends, never the source path", async () => {
  const source = "/private/source/checkout-path";
  using _runStub = stub(behaviour, "run", () =>
    Promise.resolve([
      { fact: "commit", value: "c0ffee1234", text: "Committed c0ffee1." },
    ]));
  const logs: Logged[] = [];
  await model.methods.run.execute(
    RunArgsSchema.parse({
      target: "puddle-works/puddle-tooling",
      branch: "main",
      publish: true,
      source,
      paths: "zsh",
    }),
    {
      globalArgs: SETTINGS,
      writeResource: (_s, name) => Promise.resolve({ name }),
      logger: recorder(logs),
    },
  );
  const info = logs.filter((l) => l.level === "info");
  assert(info.length >= 2, JSON.stringify(logs));
  assertEquals(info[0].props.target, "puddle-works/puddle-tooling");
  assertEquals(info[0].props.branch, "main");
  assertEquals(info.at(-1)!.props.target, "puddle-works/puddle-tooling");
  assertEquals(info.at(-1)!.props.commit, "c0ffee1234");
  assert(!JSON.stringify(logs).includes(source), JSON.stringify(logs));
});

Deno.test("CR1-F2: status logs at info when it starts and when it ends", async () => {
  await using _w = await world({
    "puddle-works/git-mirror": { "keep.txt": "keep\n" },
  });
  const logs: Logged[] = [];
  await model.methods.status.execute(
    StatusArgsSchema.parse({ target: "puddle-works/git-mirror" }),
    {
      globalArgs: SETTINGS,
      writeResource: (_s, name) => Promise.resolve({ name }),
      readResource: () => Promise.resolve(null),
      logger: recorder(logs),
    },
  );
  const info = logs.filter((l) => l.level === "info");
  assert(info.length >= 2, JSON.stringify(logs));
  assertEquals(info[0].props.target, "puddle-works/git-mirror");
  assertEquals(info.at(-1)!.props.target, "puddle-works/git-mirror");
});

Deno.test("the model's version is the manifest's, with an upgrade entry for it", async () => {
  const manifest = parseYaml(
    await Deno.readTextFile(new URL("../../manifest.yaml", import.meta.url)),
  ) as { version: string };
  assertEquals(model.version, manifest.version);
  const upgrades = (model as unknown as {
    upgrades?: Array<{ toVersion: string; description: string }>;
  }).upgrades ?? [];
  assertEquals(upgrades.at(-1)?.toVersion, manifest.version);
  assertEquals(manifest.version, "2026.12.21.1");
});
