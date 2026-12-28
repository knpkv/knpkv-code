import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import { ico, moveTranslations } from "./brand.ts";
import { EDITS, withAppName } from "./brandRules.ts";

describe("knpkv Code brand", () => {
  // After a merge with a new T3 version this names every rule to fix, without a build.
  it.effect("fits every edit to the current source exactly once", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* path.fromFileUrl(new URL("../..", import.meta.url));
      const misfits = yield* Effect.filter(EDITS, ({ file, from }) =>
        Effect.map(
          fs.readFileString(path.join(root, file)),
          (text) => text.split(from).length !== 2,
        ),
      );
      assert.deepStrictEqual(misfits, []);
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it("replaces the name but keeps texts that other apps and old threads read", () => {
    assert.strictEqual(withAppName("Quit T3 Code"), "Quit knpkv Code");
    assert.strictEqual(withAppName("Managed by T3 Code · v1"), "Managed by knpkv Code · v1");
    for (const kept of [
      "An unofficial fork based on the T3 Code source code",
      "# Written by T3 Code: do not edit",
      "[T3 Code: the agent in T3 thread x]",
      `PREFIX = "T3 Code · "`,
    ]) {
      assert.strictEqual(withAppName(kept), kept);
    }
  });

  it("moves a translation to the key of the renamed text", () => {
    const { catalog, unclear } = moveTranslations({
      oldEnglish: { a: "Quit T3 Code", b: "Close", d: "Close" },
      newEnglish: { a2: "Quit knpkv Code", b: "Close", c: "New", d2: "Close" },
      translation: { a: "T3 Code beenden", b: "Schließen", d: "Zu" },
    });
    assert.deepStrictEqual(catalog, {
      a2: "knpkv Code beenden",
      b: "Schließen",
      c: "New",
      d2: "Zu",
    });
    assert.deepStrictEqual(unclear, ['"New"']);
  });

  it("reports a text whose translations differ", () => {
    const { unclear } = moveTranslations({
      oldEnglish: { a: "Open T3 Code", b: "Open T3 Code" },
      newEnglish: { a2: "Open knpkv Code" },
      translation: { a: "T3 Code öffnen", b: "T3 Code offen" },
    });
    assert.deepStrictEqual(unclear, ['"Open knpkv Code"']);
  });

  it("points every ICO entry at its picture", () => {
    const file = ico([
      { size: 16, bytes: new Uint8Array([1, 2]) },
      { size: 32, bytes: new Uint8Array([3, 4, 5]) },
    ]);
    const view = new DataView(file.buffer);
    assert.strictEqual(view.getUint16(4, true), 2);
    assert.deepStrictEqual([...file.subarray(view.getUint32(18, true), 40)], [1, 2]);
    assert.deepStrictEqual([...file.subarray(view.getUint32(34, true))], [3, 4, 5]);
  });
});
