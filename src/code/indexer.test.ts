import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_CODE_EXTENSIONS, DEFAULT_IGNORE_PATTERNS } from "./config.js";
import { CodeIndexer } from "./indexer.js";
import type { CodeConfig } from "./types.js";

let stubbedHome = tmpdir();

vi.mock("node:os", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:os")>();
  return { ...actual, homedir: () => stubbedHome };
});

vi.mock("../logger.js", () => ({
  default: {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
    fatal: vi.fn(),
    trace: vi.fn(),
    child: vi.fn().mockReturnThis(),
  },
}));

const tempPaths: string[] = [];

const config: CodeConfig = {
  chunkSize: 2500,
  chunkOverlap: 300,
  enableASTChunking: true,
  supportedExtensions: DEFAULT_CODE_EXTENSIONS,
  ignorePatterns: DEFAULT_IGNORE_PATTERNS,
  batchSize: 100,
  defaultSearchLimit: 5,
  enableHybridSearch: false,
};

function collectionNameFor(value: string): string {
  const hash = createHash("md5").update(value).digest("hex");
  return `code_${hash.substring(0, 8)}`;
}

afterEach(async () => {
  for (const path of tempPaths.splice(0)) {
    await rm(path, { recursive: true, force: true });
  }
});

describe("CodeIndexer collection compatibility", () => {
  it("reports status through an existing remote-name alias", async () => {
    const repoPath = await mkdtemp(join(tmpdir(), "qdrant-mcp-indexer-"));
    tempPaths.push(repoPath);
    execFileSync("git", ["init"], { cwd: repoPath, stdio: "ignore" });
    execFileSync("git", ["remote", "add", "origin", "git@github.com:owner/repo.git"], {
      cwd: repoPath,
      stdio: "ignore",
    });

    const realRepoPath = await realpath(repoPath);
    const legacyCollection = collectionNameFor(realRepoPath);
    const remoteCollection = collectionNameFor("owner/repo");

    // The migration already ran: the remote name resolves as an alias of the legacy collection.
    const existingCollections = new Set([legacyCollection, remoteCollection]);
    const qdrant = {
      collectionExists: vi.fn(async (name: string) => existingCollections.has(name)),
      createCollectionAlias: vi.fn(),
      getPoint: vi.fn().mockResolvedValue(null),
      getCollectionInfo: vi.fn().mockResolvedValue({
        name: remoteCollection,
        vectorSize: 768,
        pointsCount: 4,
        distance: "Cosine",
        hybridEnabled: false,
      }),
    };
    const embeddings = {
      getDimensions: vi.fn(() => 768),
    };

    const indexer = new CodeIndexer(qdrant as any, embeddings as any, config);
    const status = await indexer.getIndexStatus(realRepoPath);

    expect(qdrant.collectionExists).toHaveBeenCalledWith(remoteCollection);
    expect(qdrant.createCollectionAlias).not.toHaveBeenCalled();
    expect(status).toMatchObject({
      isIndexed: true,
      status: "indexed",
      collectionName: remoteCollection,
      chunksCount: 4,
    });
  });
});

describe("CodeIndexer alias-aware collection handling", () => {
  async function makeGitRepo(): Promise<{ repoPath: string; legacy: string; remote: string }> {
    const repoPath = await mkdtemp(join(tmpdir(), "qdrant-mcp-indexer-"));
    tempPaths.push(repoPath);
    execFileSync("git", ["init"], { cwd: repoPath, stdio: "ignore" });
    execFileSync("git", ["remote", "add", "origin", "git@github.com:owner/repo.git"], {
      cwd: repoPath,
      stdio: "ignore",
    });
    const realRepoPath = await realpath(repoPath);
    return {
      repoPath: realRepoPath,
      legacy: collectionNameFor(realRepoPath),
      remote: collectionNameFor("owner/repo"),
    };
  }

  function makeQdrant(collections: Set<string>, aliases: Map<string, string>) {
    return {
      collectionExists: vi.fn(async (name: string) => collections.has(name) || aliases.has(name)),
      createCollection: vi.fn(async (name: string) => {
        collections.add(name);
      }),
      deleteCollection: vi.fn(async (name: string) => {
        collections.delete(name);
      }),
      createCollectionAlias: vi.fn(async (aliasName: string, target: string) => {
        aliases.set(aliasName, target);
      }),
      deleteCollectionAlias: vi.fn(async (aliasName: string) => {
        aliases.delete(aliasName);
      }),
      getAliasTarget: vi.fn(async (name: string) => aliases.get(name) ?? null),
      addPoints: vi.fn(async () => {}),
      addPointsWithSparse: vi.fn(async () => {}),
      getPoint: vi.fn(async () => null),
      deletePointsByFilter: vi.fn(async () => {}),
      search: vi.fn(async () => []),
      hybridSearch: vi.fn(async () => []),
      getCollectionInfo: vi.fn(async (name: string) => ({
        name,
        vectorSize: 768,
        pointsCount: 4,
        distance: "Cosine",
        hybridEnabled: false,
      })),
    };
  }

  const embeddings = {
    getDimensions: vi.fn(() => 768),
    embed: vi.fn(async () => new Array(768).fill(0)),
    embedBatch: vi.fn(async (texts: string[]) => texts.map(() => new Array(768).fill(0))),
  };

  it("clearIndex deletes the collection behind the alias, not the alias name", async () => {
    const { repoPath, legacy, remote } = await makeGitRepo();
    const collections = new Set([legacy]);
    const aliases = new Map([[remote, legacy]]);
    const qdrant = makeQdrant(collections, aliases);

    const indexer = new CodeIndexer(qdrant as any, embeddings as any, config);
    await indexer.clearIndex(repoPath);

    expect(qdrant.deleteCollection).toHaveBeenCalledWith(legacy);
    expect(qdrant.deleteCollection).not.toHaveBeenCalledWith(remote);
    expect(qdrant.deleteCollectionAlias).toHaveBeenCalledWith(remote);
    expect(collections.has(legacy)).toBe(false);
    expect(aliases.has(remote)).toBe(false);
  });

  it("getIndexStatus does not write an alias", async () => {
    const { repoPath, legacy } = await makeGitRepo();
    const qdrant = makeQdrant(new Set([legacy]), new Map());

    const indexer = new CodeIndexer(qdrant as any, embeddings as any, config);
    const status = await indexer.getIndexStatus(repoPath);

    expect(qdrant.createCollectionAlias).not.toHaveBeenCalled();
    expect(status).toMatchObject({ isIndexed: true, collectionName: legacy });
  });

  it("searchCode does not write an alias", async () => {
    const { repoPath, legacy } = await makeGitRepo();
    const qdrant = makeQdrant(new Set([legacy]), new Map());

    const indexer = new CodeIndexer(qdrant as any, embeddings as any, config);
    await indexer.searchCode(repoPath, "anything");

    expect(qdrant.createCollectionAlias).not.toHaveBeenCalled();
  });

  it("indexCodebase migrates a legacy collection to the remote-based alias", async () => {
    const { repoPath, legacy, remote } = await makeGitRepo();
    const collections = new Set([legacy]);
    const aliases = new Map<string, string>();
    const qdrant = makeQdrant(collections, aliases);

    const indexer = new CodeIndexer(qdrant as any, embeddings as any, config);
    await indexer.indexCodebase(repoPath);

    expect(qdrant.createCollectionAlias).toHaveBeenCalledWith(remote, legacy);
    expect(aliases.get(remote)).toBe(legacy);
  });

  it("resolves to the remote name when neither collection exists yet", async () => {
    const { repoPath, remote } = await makeGitRepo();
    const qdrant = makeQdrant(new Set(), new Map());

    const indexer = new CodeIndexer(qdrant as any, embeddings as any, config);
    const status = await indexer.getIndexStatus(repoPath);

    expect(qdrant.createCollectionAlias).not.toHaveBeenCalled();
    expect(qdrant.collectionExists).toHaveBeenCalledWith(remote);
    expect(status).toMatchObject({ isIndexed: false });
  });

  it("falls back to the legacy name when creating the alias fails", async () => {
    const { repoPath, legacy } = await makeGitRepo();
    const qdrant = makeQdrant(new Set([legacy]), new Map());
    qdrant.createCollectionAlias.mockRejectedValue(new Error("alias rejected"));

    const indexer = new CodeIndexer(qdrant as any, embeddings as any, config);
    const stats = await indexer.indexCodebase(repoPath);

    expect(qdrant.createCollectionAlias).toHaveBeenCalled();
    expect(stats.status).toBe("completed");
  });

  it("keeps an existing target snapshot instead of overwriting it", async () => {
    const { repoPath, legacy, remote } = await makeGitRepo();
    stubbedHome = await mkdtemp(join(tmpdir(), "qdrant-mcp-home-"));
    tempPaths.push(stubbedHome);
    const snapshots = join(stubbedHome, ".qdrant-mcp", "snapshots");
    await mkdir(snapshots, { recursive: true });
    await writeFile(join(snapshots, `${legacy}.json`), '{"source":true}');
    await writeFile(join(snapshots, `${remote}.json`), '{"target":true}');

    const qdrant = makeQdrant(new Set([legacy]), new Map());
    const indexer = new CodeIndexer(qdrant as any, embeddings as any, config);
    await indexer.indexCodebase(repoPath);

    await expect(readFile(join(snapshots, `${remote}.json`), "utf8")).resolves.toBe(
      '{"target":true}'
    );
    stubbedHome = tmpdir();
  });

  it("warns but continues when the snapshot copy fails for a non-ENOENT reason", async () => {
    const { repoPath, legacy, remote } = await makeGitRepo();
    stubbedHome = await mkdtemp(join(tmpdir(), "qdrant-mcp-home-"));
    tempPaths.push(stubbedHome);
    const snapshots = join(stubbedHome, ".qdrant-mcp", "snapshots");
    await mkdir(snapshots, { recursive: true });
    // A directory where the source snapshot should be makes copyFile fail with EISDIR.
    await mkdir(join(snapshots, `${legacy}.json`), { recursive: true });

    const qdrant = makeQdrant(new Set([legacy]), new Map());
    const indexer = new CodeIndexer(qdrant as any, embeddings as any, config);
    const stats = await indexer.indexCodebase(repoPath);

    expect(stats.status).toBe("completed");
    expect(qdrant.createCollectionAlias).toHaveBeenCalledWith(remote, legacy);
    stubbedHome = tmpdir();
  });
});
