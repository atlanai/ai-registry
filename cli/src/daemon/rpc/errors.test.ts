import { describe, expect, test } from "vitest";
import { RpcErrorCode } from "./codes.ts";
import { rpcError } from "./errors.ts";

describe("rpcError", () => {
  test("does not leak an unclassified throw", () => {
    expect(rpcError(new Error("EACCES /secret"))).toMatchObject({
      code: RpcErrorCode.Internal,
      message: "The aireg daemon hit an unexpected error. Run `aireg logs --daemon` to see it.",
    });
  });
});
