import { randomUUID } from "node:crypto";
import {
  chmodSync, closeSync, constants, fstatSync, linkSync, lstatSync, mkdirSync, openSync,
  readdirSync, readFileSync, renameSync, rmSync, writeFileSync,
} from "node:fs";
import { basename, dirname, join } from "node:path";
import { originalStem, type MemoryOriginal, type MemoryRow } from "./memory-model.ts";

function missing(error: unknown): boolean {
  return (error as NodeJS.ErrnoException).code === "ENOENT";
}

function stat(path: string) {
  return lstatSync(path, { throwIfNoEntry: false });
}

export function privateDirectory(path: string): void {
  mkdirSync(path, { recursive: true, mode: 0o700 });
  const info = lstatSync(path);
  if (!info.isDirectory()) throw new Error(`Freehand storage is not a directory at ${path}`);
  if ((info.mode & 0o777) !== 0o700) chmodSync(path, 0o700);
}

export function readOptional(path: string): string | undefined {
  try {
    const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const info = fstatSync(fd);
      if (!info.isFile() || info.nlink !== 1) throw new Error(`Freehand expected a regular, unshared file at ${path}`);
      return readFileSync(fd, "utf8");
    } finally {
      closeSync(fd);
    }
  } catch (error) {
    if (missing(error)) return undefined;
    throw error;
  }
}

export function atomicWrite(path: string, contents: string, mode = 0o600): void {
  const temporary = join(dirname(path), `.${randomUUID()}.tmp`);
  try {
    writeFileSync(temporary, contents, { flag: "wx", mode });
    renameSync(temporary, path);
  } finally {
    rmSync(temporary, { force: true });
  }
}

// Claim a batch before reading it. Appends to the public path during sync belong
// to the next batch. An interrupted sync leaves its claim for the next owner.
export function claimInbox(path: string) {
  const batch = `${path}.processing`;
  const current = stat(path);
  let claimed = !!stat(batch);
  if (!claimed && current && current.size > 0) {
    if (!current.isFile() || current.nlink !== 1) throw new Error(`Freehand expected a regular, unshared file at ${path}`);
    renameSync(path, batch);
    claimed = true;
  }
  if (!current || claimed) {
    try {
      writeFileSync(path, "", { flag: "wx", mode: 0o600 });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
  }
  if (!claimed) return;
  return { contents: readOptional(batch) ?? "", finish: () => rmSync(batch) };
}

/** Only displayable text and tool pairing metadata go into model-facing files. */
function readableOriginal(original: MemoryOriginal) {
  if (original.type !== "message") throw new Error("Expected an assistant or tool-result original");
  const { message } = original;
  if (message.role === "assistant") {
    const content = (message.content ?? []).flatMap<unknown>(block => {
      if (block.type === "text") return [{ type: "text", text: block.text }];
      if (block.type === "toolCall") return [{ type: "toolCall", id: block.id, name: block.name }];
      return [];
    });
    return { json: { id: original.id, message: { role: message.role, content } } };
  }
  if (message.role !== "toolResult") throw new Error("Expected an assistant or tool-result original");
  const content = (message.content ?? []).flatMap(block => block.type === "text" ? [{ type: "text", text: block.text }] : []);
  const { role, toolCallId, toolName, isError } = message;
  const text = content.map(block => block.text).join("\n");
  return {
    json: { id: original.id, message: { role, toolCallId, toolName, isError, content } },
    text: text.endsWith("\n") || !text ? text : `${text}\n`,
  };
}

function immutable(info: ReturnType<typeof stat>): boolean {
  // Windows exposes the read-only attribute as 0444 and refuses to rename over it.
  const readOnly = process.platform === "win32" ? 0o444 : 0o400;
  return !!info?.isFile() && (info.mode & 0o777) === readOnly;
}

function removeOriginal(path: string, entry: { isFile(): boolean; isSymbolicLink(): boolean } | undefined): void {
  if (entry?.isFile() || entry?.isSymbolicLink()) rmSync(path, { force: true });
}

export class OriginalStore {
  private readonly lastDirectory = new Map<string, string>();
  private readonly withdrawn = new Map<string, Set<string>>();

  publish(sessionDir: string, directory: string, targets: Iterable<{ row: MemoryRow; original?: MemoryOriginal }>, restricted: boolean): void {
    const path = join(directory, "originals");
    privateDirectory(path);
    const previous = this.lastDirectory.get(sessionDir);
    const canShare = previous !== undefined && previous !== path && stat(previous)?.isDirectory();
    const entries = new Map(readdirSync(path, { withFileTypes: true }).map(entry => [entry.name, entry]));
    const revoked = new Set<string>();
    for (const { original, row } of targets) {
      // Versions before v2 wrote the raw Pi entry, including fields omitted from current originals.
      try {
        const legacy = `${encodeURIComponent(row.id)}.json`;
        const entry = entries.get(legacy);
        if (entry) {
          removeOriginal(join(path, legacy), entry);
          entries.delete(legacy);
        }
        if (restricted) revoked.add(legacy);
      } catch (error) {
        if (!(error instanceof URIError)) throw error;
      }
      if (!original || !row.original) {
        if (row.role === "assistant" || row.role === "toolResult") {
          const stem = originalStem(row.id);
          for (const extension of row.role === "toolResult" ? ["json", "txt"] : ["json"]) {
            const name = `${stem}.${extension}`;
            removeOriginal(join(path, name), entries.get(name));
            if (restricted) revoked.add(name);
          }
        }
        continue;
      }
      let readable: ReturnType<typeof readableOriginal> | undefined;
      if (row.role === "toolResult" && !row.textPath) {
        const name = `${originalStem(row.id)}.txt`;
        removeOriginal(join(path, name), entries.get(name));
      }
      const files = [[row.original, "json"], [row.textPath, "text"]] as const;
      for (const [relative, type] of files) {
        if (!relative) continue;
        const name = basename(relative);
        const target = join(path, name);
        const entry = entries.get(name);
        entries.delete(name);
        if (entry?.isFile() && immutable(stat(target))) continue;
        if (!entry && canShare) {
          const from = join(previous, name);
          if (immutable(stat(from))) {
            try {
              linkSync(from, target);
              continue;
            } catch (error) {
              if (!missing(error) && !["EXDEV", "ENOTSUP", "EPERM"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error;
            }
          }
        }
        readable ??= readableOriginal(original);
        atomicWrite(target, type === "json" ? `${JSON.stringify(readable.json)}\n` : readable.text ?? "", 0o400);
      }
    }
    if (restricted) this.pruneOtherBranches(sessionDir, path, revoked);
    else this.withdrawn.delete(sessionDir);
    this.lastDirectory.set(sessionDir, path);
  }

  private pruneOtherBranches(sessionDir: string, active: string, revoked: Set<string>): void {
    const withdrawn = this.withdrawn.get(sessionDir);
    const newlyRevoked = new Set([...revoked].filter(name => !withdrawn?.has(name)));
    if (newlyRevoked.size) {
      for (const scope of readdirSync(sessionDir, { withFileTypes: true })) {
        if (!scope.isDirectory() || !/^[a-f0-9]{64}$/.test(scope.name)) continue;
        const originals = join(sessionDir, scope.name, "originals");
        if (originals === active || !stat(originals)?.isDirectory()) continue;
        for (const entry of readdirSync(originals, { withFileTypes: true })) {
          if (newlyRevoked.has(entry.name)) removeOriginal(join(originals, entry.name), entry);
        }
      }
    }
    this.withdrawn.set(sessionDir, revoked);
  }
}
