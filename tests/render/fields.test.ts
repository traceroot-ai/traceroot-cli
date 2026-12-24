import { describe, expect, it } from "vitest";
import { fieldLines } from "../../src/render/fields.js";
import { createStyler } from "../../src/render/style.js";
import { withoutForcedColor } from "../helpers/plainColor.js";
import { StringSink } from "../helpers/stringSink.js";

withoutForcedColor();

describe("fieldLines", () => {
  it("aligns displayed labels and applies CLI styling after cleaning a field", () => {
    const styler = createStyler(new StringSink(), { FORCE_COLOR: "1" });
    const rows = fieldLines(
      [
        ["A\nB", "x"],
        ["ID", "\x1b[3mLIVE\x1b[0m", "bold"],
      ],
      styler,
    );
    expect(rows).toEqual([
      `${styler.bold("A B:")}  x`,
      `${styler.bold("ID:")}   ${styler.bold("LIVE")}`,
    ]);
  });

  it("aligns wide, ASCII, and combining labels by terminal cells", () => {
    const styler = createStyler(new StringSink());
    expect(
      fieldLines(
        [
          ["名", "value"],
          ["ID", "value"],
          ["E\u0301", "value"],
        ],
        styler,
      ),
    ).toEqual(["名:  value", "ID:  value", "E\u0301:   value"]);
  });

  it("aligns canonically equivalent labels without changing their spelling", () => {
    const decomposed = "\u1112\u1161\u11ab";
    const styler = createStyler(new StringSink());
    expect(
      fieldLines(
        [
          ["한", "one"],
          [decomposed, "two"],
          ["ID", "three"],
        ],
        styler,
      ),
    ).toEqual(["한:  one", `${decomposed}:  two`, "ID:  three"]);
  });

  it("uses the widest cleaned label to set the value column", () => {
    const styler = createStyler(new StringSink());
    expect(
      fieldLines(
        [
          ["\x1b[1m名前\x1b[0m", "one"],
          ["IDs", "two"],
        ],
        styler,
      ),
    ).toEqual(["名前:  one", "IDs:   two"]);
  });

  it("ends each label with a colon and starts every value two spaces after the longest label", () => {
    const styler = createStyler(new StringSink());
    expect(
      fieldLines(
        [
          ["Name", "a"],
          ["Dataset ID", "ds_1"],
        ],
        styler,
      ),
    ).toEqual(["Name:        a", "Dataset ID:  ds_1"]);
  });
});
