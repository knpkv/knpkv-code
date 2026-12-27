import { quoteGitPatchPath } from "@t3tools/shared/gitPatchPath";
import { structuredPatch } from "diff";

export interface TextFileChange {
  readonly changeKind: "change" | "rename-pure" | "rename-changed" | "new" | "deleted";
  readonly beforeMode?: string;
  readonly afterMode?: string;
  readonly oldPath: string;
  readonly path: string;
}

export interface TextFileTexts {
  readonly oldContents: string;
  readonly newContents: string;
  readonly binary: boolean;
}

export interface TextFilePatch {
  readonly section: string;
  readonly truncated: boolean;
  readonly abandoned: boolean;
  readonly edits: number;
}

/** Whole-file reads; oversized files incur both reads before diffing. */
const MAX_FILE_BYTES = 512 * 1024;

const PATCH_CONTEXT_LINES = 3;

/** Edit distance bounds quadratic work independently of machine speed. */
export const MAX_FILE_DIFF_EDITS = 2_000;

const MAX_FILE_DIFF_MILLIS = 2_000;

export const MAX_DIFF_SLICE_EDITS = 6_000;

export const MAX_DIFF_SLICE_BYTES = 256 * 1024;

/** Header-only entries can evade the byte and edit budgets. */
export const MAX_DIFF_SLICE_FILES = 300;

const NO_NEWLINE_MARKER = "\\ No newline at end of file";

function contentLines(contents: string): ReadonlyArray<string> {
  if (contents === "") return [];
  const lines = contents.split("\n");
  if (lines.at(-1) === "") lines.pop();
  return lines;
}

function isBinary(contents: string): boolean {
  return contents.includes("\u0000");
}

export const byteLength = (contents: string) => Buffer.byteLength(contents, "utf8");

/** Git anchors empty ranges at the preceding line, which may be zero. */
function hunkRange(start: number, lines: number): string {
  if (lines === 0) return `${start - 1},0`;
  return lines === 1 ? String(start) : `${start},${lines}`;
}

/** Modes default to regular files. Quote prefixed paths to preserve tabs/newlines. */
function patchHeader(change: TextFileChange): string {
  const oldSide = quoteGitPatchPath(`a/${change.oldPath}`);
  const newSide = quoteGitPatchPath(`b/${change.path}`);
  const lines = [`diff --git ${oldSide} ${newSide}`];
  if (change.changeKind === "new") lines.push(`new file mode ${change.afterMode ?? "100644"}`);
  if (change.changeKind === "deleted")
    lines.push(`deleted file mode ${change.beforeMode ?? "100644"}`);
  if (
    change.changeKind !== "new" &&
    change.changeKind !== "deleted" &&
    change.beforeMode !== undefined &&
    change.afterMode !== undefined &&
    change.beforeMode !== change.afterMode
  )
    lines.push(`old mode ${change.beforeMode}`, `new mode ${change.afterMode}`);
  if (change.changeKind === "rename-pure" || change.changeKind === "rename-changed") {
    // Pierre needs this header to keep the rename.
    lines.push(
      `similarity index ${change.changeKind === "rename-pure" ? 100 : 0}%`,
      `rename from ${quoteGitPatchPath(change.oldPath)}`,
      `rename to ${quoteGitPatchPath(change.path)}`,
    );
  }
  lines.push(
    `--- ${change.changeKind === "new" ? "/dev/null" : oldSide}`,
    `+++ ${change.changeKind === "deleted" ? "/dev/null" : newSide}`,
  );
  return lines.join("\n");
}

function replacementSection(header: string, texts: TextFileTexts): string {
  const oldLines = contentLines(texts.oldContents);
  const newLines = contentLines(texts.newContents);
  const noNewline = (contents: string, lines: ReadonlyArray<string>) =>
    lines.length > 0 && !contents.endsWith("\n") ? [NO_NEWLINE_MARKER] : [];
  return [
    header,
    `@@ -${hunkRange(1, oldLines.length)} +${hunkRange(1, newLines.length)} @@`,
    ...oldLines.map((line) => `-${line}`),
    ...noNewline(texts.oldContents, oldLines),
    ...newLines.map((line) => `+${line}`),
    ...noNewline(texts.newContents, newLines),
    "",
  ].join("\n");
}

export function textFilePatch(input: {
  readonly change: TextFileChange;
  readonly texts: TextFileTexts;
}): TextFilePatch {
  const header = patchHeader(input.change);
  const { oldContents, newContents } = input.texts;

  if (input.texts.binary || isBinary(oldContents) || isBinary(newContents)) {
    const oldSide = quoteGitPatchPath(`a/${input.change.oldPath}`);
    const newSide = quoteGitPatchPath(`b/${input.change.path}`);
    const binary = `Binary files ${oldSide} and ${newSide} differ`;
    return { section: `${header}\n${binary}\n`, truncated: true, abandoned: false, edits: 0 };
  }
  if (byteLength(oldContents) > MAX_FILE_BYTES || byteLength(newContents) > MAX_FILE_BYTES) {
    return { section: `${header}\n`, truncated: true, abandoned: false, edits: 0 };
  }

  const created = oldContents === "" && newContents !== "";
  const deleted = newContents === "" && oldContents !== "";
  if (created || deleted) {
    const contents = created ? newContents : oldContents;
    const lines = contentLines(contents);
    // Include per-line markers in the byte budget.
    if (byteLength(contents) + lines.length > MAX_FILE_BYTES) {
      return { section: `${header}\n`, truncated: true, abandoned: false, edits: lines.length };
    }
    const section = replacementSection(header, input.texts);
    if (byteLength(section) > MAX_FILE_BYTES) {
      return { section: `${header}\n`, truncated: true, abandoned: false, edits: lines.length };
    }
    return { section, truncated: false, abandoned: false, edits: lines.length };
  }

  const patch = structuredPatch(
    `a/${input.change.oldPath}`,
    `b/${input.change.path}`,
    oldContents,
    newContents,
    undefined,
    undefined,
    {
      context: PATCH_CONTEXT_LINES,
      maxEditLength: MAX_FILE_DIFF_EDITS,
      timeout: MAX_FILE_DIFF_MILLIS,
    },
  );
  // A full replacement could bury a small change that hit the edit limit.
  if (patch === undefined) {
    return {
      section: `${header}\n`,
      truncated: true,
      abandoned: true,
      edits: MAX_FILE_DIFF_EDITS,
    };
  }

  let edits = 0;
  const hunks = patch.hunks.map((hunk) => {
    for (const line of hunk.lines) {
      if (line.startsWith("+") || line.startsWith("-")) edits += 1;
    }
    return [
      `@@ -${hunkRange(hunk.oldStart, hunk.oldLines)} +${hunkRange(hunk.newStart, hunk.newLines)} @@`,
      ...hunk.lines,
    ].join("\n");
  });
  const section = hunks.length === 0 ? `${header}\n` : `${header}\n${hunks.join("\n")}\n`;
  // Long lines can exceed the byte budget even within the edit budget.
  if (byteLength(section) > MAX_FILE_BYTES) {
    return { section: `${header}\n`, truncated: true, abandoned: false, edits };
  }
  return { section, truncated: false, abandoned: false, edits };
}

export function unreadableTextFilePatch(change: TextFileChange): TextFilePatch {
  return { section: `${patchHeader(change)}\n`, truncated: true, abandoned: false, edits: 0 };
}
