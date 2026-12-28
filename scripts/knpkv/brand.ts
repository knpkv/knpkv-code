#!/usr/bin/env node
// Turns a throwaway checkout of this repository into knpkv Code: name, id, icon, links, updates off.
// build.sh runs it. The rules are in brandRules.ts; a rule that no longer fits T3's code stops the build.
import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as Command from "effect/cli/Command";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import sharp from "sharp";

import {
  EDITS,
  ICONS,
  KEPT_FILES,
  NAME_FILE,
  NAME_PATHS,
  NOT_SHIPPED,
  TRANSLATED_APPS,
  withAppName,
} from "./brandRules.ts";

class NotThrowawayCheckoutError extends Schema.TaggedError<NotThrowawayCheckoutError>()(
  "NotThrowawayCheckoutError",
  { root: Schema.String },
) {
  override get message(): string {
    return `${this.root} was not made by build.sh or has changes. Run build.sh, which makes its own checkout.`;
  }
}

class EditDoesNotFitError extends Schema.TaggedError<EditDoesNotFitError>()("EditDoesNotFitError", {
  file: Schema.String,
  from: Schema.String,
  found: Schema.Number,
}) {
  override get message(): string {
    return `${this.file}: expected this text once, found it ${this.found} times:\n${this.from}`;
  }
}

class KeptFileMissingError extends Schema.TaggedError<KeptFileMissingError>()(
  "KeptFileMissingError",
  { file: Schema.String },
) {
  override get message(): string {
    return `${this.file} is on the keep list but is not in the repository.`;
  }
}

class CommandFailedError extends Schema.TaggedError<CommandFailedError>()("CommandFailedError", {
  command: Schema.String,
  output: Schema.String,
}) {
  override get message(): string {
    return `${this.command} failed:\n${this.output}`;
  }
}

class PictureError extends Schema.TaggedError<PictureError>()("PictureError", {
  picture: Schema.String,
  cause: Schema.Defect(),
}) {
  override get message(): string {
    return `Could not scale ${this.picture}.`;
  }
}

class TranslationError extends Schema.TaggedError<TranslationError>()("TranslationError", {
  file: Schema.String,
  texts: Schema.Array(Schema.String),
}) {
  override get message(): string {
    return `${this.file}: no single translation for:\n${this.texts.join("\n")}`;
  }
}

const Catalog = Schema.fromJsonString(Schema.Record(Schema.String, Schema.Json));
type Catalog = typeof Catalog.Type;
const decodeCatalog = Schema.decodeEffect(Catalog);
const encodeCatalog = Schema.encodeEffect(Catalog);

const run = Effect.fn("brand.run")(function* (
  command: string,
  args: ReadonlyArray<string>,
  cwd: string,
) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const { output, exitCode } = yield* Effect.scoped(
    Effect.gen(function* () {
      const handle = yield* spawner.spawn(ChildProcess.make(command, args, { cwd }));
      const [output, exitCode] = yield* Effect.all(
        [Stream.mkString(Stream.decodeText(handle.all)), handle.exitCode],
        { concurrency: 2 },
      );
      return { output, exitCode };
    }),
  );
  if (exitCode !== 0) {
    return yield* new CommandFailedError({ command: [command, ...args].join(" "), output });
  }
  return output;
});

const applyEdits = Effect.fn("brand.applyEdits")(function* (root: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  for (const { file, from, to } of EDITS) {
    const target = path.join(root, file);
    const parts = (yield* fs.readFileString(target)).split(from);
    if (parts.length !== 2) {
      return yield* new EditDoesNotFitError({ file, from, found: parts.length - 1 });
    }
    yield* fs.writeFileString(target, parts.join(to));
  }
});

const replaceName = Effect.fn("brand.replaceName")(function* (root: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const listed = yield* run("git", ["ls-files", "-z", "--", ...NAME_PATHS], root);
  const files = listed.split("\0").filter((file) => NAME_FILE.test(file));
  for (const kept of KEPT_FILES) {
    if (!files.some((file) => file.startsWith(kept))) {
      return yield* new KeptFileMissingError({ file: kept });
    }
  }
  const changed = yield* Effect.forEach(
    files.filter(
      (file) => !NOT_SHIPPED.test(file) && !KEPT_FILES.some((kept) => file.startsWith(kept)),
    ),
    Effect.fnUntraced(function* (file) {
      const target = path.join(root, file);
      const before = yield* fs.readFileString(target);
      const after = withAppName(before);
      if (after === before) return 0;
      yield* fs.writeFileString(target, after);
      return 1;
    }),
    { concurrency: 16 },
  );
  return changed.reduce<number>((sum, one) => sum + one, 0);
});

const png = (source: string, size: number) =>
  Effect.tryPromise({
    try: () => sharp(source).resize(size, size, { kernel: "lanczos3" }).png().toBuffer(),
    catch: (cause) => new PictureError({ picture: source, cause }),
  });

/** An ICO file: a header, one 16 byte entry per picture, then the pictures as PNG. */
export function ico(
  pictures: ReadonlyArray<{ readonly size: number; readonly bytes: Uint8Array }>,
): Uint8Array {
  const headerLength = 6 + 16 * pictures.length;
  const file = new Uint8Array(
    pictures.reduce((length, { bytes }) => length + bytes.length, headerLength),
  );
  const view = new DataView(file.buffer);
  view.setUint16(2, 1, true);
  view.setUint16(4, pictures.length, true);
  let offset = headerLength;
  for (const [index, { size, bytes }] of pictures.entries()) {
    const entry = 6 + 16 * index;
    file[entry] = size;
    file[entry + 1] = size;
    view.setUint16(entry + 4, 1, true);
    view.setUint16(entry + 6, 32, true);
    view.setUint32(entry + 8, bytes.length, true);
    view.setUint32(entry + 12, offset, true);
    file.set(bytes, offset);
    offset += bytes.length;
  }
  return file;
}

const writeIcons = Effect.fn("brand.writeIcons")(function* (root: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  for (const { picture, size, targets } of ICONS) {
    const source = path.join(root, "scripts/knpkv/icons", `${picture}.png`);
    const bytes =
      typeof size === "number"
        ? yield* png(source, size)
        : ico(
            yield* Effect.forEach(size, (one) =>
              Effect.map(png(source, one), (bytes) => ({ size: one, bytes })),
            ),
          );
    for (const target of targets) yield* fs.writeFile(path.join(root, target), bytes);
  }
});

const readCatalogs = Effect.fn("brand.readCatalogs")(function* (root: string, app: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const directory = path.join(root, app, "src/i18n/translations");
  const names = (yield* fs.readDirectory(directory)).filter((name) => name.endsWith(".json"));
  return new Map(
    yield* Effect.forEach(names, (name) =>
      Effect.gen(function* () {
        const file = path.join(directory, name);
        return [file, yield* decodeCatalog(yield* fs.readFileString(file))] as const;
      }),
    ),
  );
});

/**
 * Moves the translations of renamed texts to their new keys. `gt generate` writes the new English
 * catalog from the renamed source; a renamed text takes the translation of the text it came from,
 * whose key is gone. A renamed translator hint gives a new key too, with the same text.
 */
export function moveTranslations(input: {
  readonly oldEnglish: Catalog;
  readonly newEnglish: Catalog;
  readonly translation: Catalog;
}): { readonly catalog: Catalog; readonly unclear: ReadonlyArray<string> } {
  const byNewEnglish = new Map<string, Set<string>>();
  for (const [key, english] of Object.entries(input.oldEnglish)) {
    const translated = input.translation[key];
    if (translated === undefined || key in input.newEnglish) continue;
    const renamed = withAppName(JSON.stringify(english));
    const known = byNewEnglish.get(renamed) ?? new Set();
    byNewEnglish.set(renamed, known.add(withAppName(JSON.stringify(translated))));
  }
  const unclear: Array<string> = [];
  const catalog = Object.fromEntries(
    Object.entries(input.newEnglish).map(([key, english]) => {
      const same = input.translation[key];
      if (same !== undefined) return [key, same];
      const text = JSON.stringify(english);
      const [first, ...others] = byNewEnglish.get(text) ?? [];
      if (first === undefined || others.length > 0) unclear.push(text);
      return [key, first === undefined ? english : (JSON.parse(first) as Schema.Json)];
    }),
  );
  return { catalog, unclear };
}

const renameTranslations = Effect.fn("brand.renameTranslations")(function* (
  root: string,
  app: string,
  before: ReadonlyMap<string, Catalog>,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  yield* run("node", ["node_modules/gt/bin/main.js", "generate"], path.join(root, app));
  const englishFile = path.join(root, app, "src/i18n/translations/en.json");
  const oldEnglish = before.get(englishFile) ?? {};
  const newEnglish = yield* decodeCatalog(yield* fs.readFileString(englishFile));
  for (const [file, translation] of before) {
    if (file === englishFile) continue;
    const { catalog, unclear } = moveTranslations({ oldEnglish, newEnglish, translation });
    if (unclear.length > 0) return yield* new TranslationError({ file, texts: unclear });
    yield* fs.writeFileString(file, yield* encodeCatalog(catalog));
  }
});

const brand = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = path.resolve(yield* path.fromFileUrl(new URL("../..", import.meta.url)));
  const gitDir = yield* run("git", ["rev-parse", "--absolute-git-dir"], root);
  const marked = yield* fs.exists(path.join(gitDir.trim(), "knpkv-build"));
  const changes = yield* run("git", ["status", "--porcelain"], root);
  if (!marked || changes.trim() !== "") {
    return yield* new NotThrowawayCheckoutError({ root });
  }

  const catalogs = yield* Effect.forEach(TRANSLATED_APPS, (app) =>
    Effect.map(readCatalogs(root, app), (before) => ({ app, before })),
  );
  yield* applyEdits(root);
  const renamed = yield* replaceName(root);
  yield* writeIcons(root);
  yield* Effect.forEach(catalogs, ({ app, before }) => renameTranslations(root, app, before), {
    concurrency: "unbounded",
    discard: true,
  });
  yield* Console.log(`${EDITS.length} edits, name replaced in ${renamed} files.`);
});

const command = Command.make("brand", {}, () => brand).pipe(
  Command.withDescription("Turn this throwaway checkout into knpkv Code."),
);

if (import.meta.main) {
  Command.run(command, { version: "0.0.0" }).pipe(
    Effect.provide(NodeServices.layer),
    NodeRuntime.runMain,
  );
}
