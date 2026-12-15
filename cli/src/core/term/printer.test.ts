import { describe, expect, test } from "vitest";
import { type CaptureOptions, capturedPrinter } from "#test/kit/printer.ts";

function capture(options: CaptureOptions) {
  const { printer, printed, errors } = capturedPrinter(options);
  return { printer, out: () => printed.join(""), err: () => errors.join("") };
}

describe("Printer", () => {
  test("strips terminal escapes from every diagnostic, where remote text arrives in messages", () => {
    const { printer, err } = capture({ verbose: true });
    const hostile = "zz\u001B]0;title\u0007\u001B]52;c;Zm9v\u0007\u001B[31mred\u202E";
    printer.error(`index.json lists ${hostile}.`);
    printer.warning(hostile);
    printer.hint(hostile);
    printer.field("trace", hostile);
    printer.step(hostile);
    printer.detail(hostile);
    expect(err()).toBe(
      "error: index.json lists zzred.\nwarning: zzred\nhint: zzred\n  trace: zzred\n· zzred\n  zzred\n",
    );
  });

  test("strips escapes from primary output, where manifest and registry text arrive, keeping its own styling", () => {
    const hostile = "zz\u001B]52;c;Zm9v\u0007\u001B[2J\u001B[8mhidden\u202E";
    const plain = capture({ color: "never" });
    plain.printer.info(`acme  ${hostile}`);
    plain.printer.success(hostile);
    plain.printer.note("next", hostile);
    expect(plain.out()).toBe("acme  zzhidden\n✓ zzhidden\n  next   zzhidden\n");

    const styled = capture({ color: "always" });
    styled.printer.info(`${styled.printer.style.bold("acme")} ${hostile}`);
    expect(styled.out()).toBe("\u001B[1macme\u001B[0m zzhidden\n");
  });
});
