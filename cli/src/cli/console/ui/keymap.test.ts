import type { Key } from "ink";
import { describe, expect, test } from "vitest";
import type { AccountRow, ConsoleState } from "#core/console/model.ts";
import { globalCommandFor } from "./keymap.ts";

type Pressed = Partial<Record<"ctrl" | "return" | "rightArrow", boolean>>;

function key(pressed: Pressed = {}): Key {
  return {
    upArrow: false,
    downArrow: false,
    leftArrow: false,
    rightArrow: false,
    pageDown: false,
    pageUp: false,
    home: false,
    end: false,
    return: false,
    escape: false,
    ctrl: false,
    shift: false,
    tab: false,
    backspace: false,
    delete: false,
    meta: false,
    super: false,
    hyper: false,
    capsLock: false,
    numLock: false,
    ...pressed,
  };
}

const state = { accounts: [{ id: "acc_1" } as AccountRow] } as ConsoleState;
describe("globalCommandFor", () => {
  const global = (input: string, pressed?: Pressed, filtering = false) =>
    globalCommandFor(input, key(pressed), { state, filtering });

  test("quits on q and on ctrl-c", () => {
    expect(global("q")).toBe("quit");
    expect(global("c", { ctrl: true })).toBe("quit");
    expect(global("c")).toBeUndefined();
  });

  test("keeps only moving and changing view while the filter is open", () => {
    expect(global("j", {}, true)).toBe("move");
    expect(global("", { rightArrow: true }, true)).toBe("view");
    expect(global("q", {}, true)).toBeUndefined();
    expect(global("1", {}, true)).toBeUndefined();
  });
});
