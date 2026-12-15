import { describe, expect, test } from "vitest";
import { credentialOrigin } from "./origin.ts";

describe("credentialOrigin", () => {
  test("ignores user info, query and fragment, so none can move a token elsewhere", () => {
    expect(credentialOrigin("https://other.example@registry.acme.example/x?y#z")).toBe(
      "https://registry.acme.example",
    );
  });

  test("gives a folder no origin, so no sign-in ever applies to one", () => {
    for (const location of ["/srv/registry", "./registry", "~/registry", "file:///srv/registry"]) {
      expect(credentialOrigin(location), location).toBeUndefined();
    }
    expect(credentialOrigin("acme/platform")).toBeUndefined();
  });
});
