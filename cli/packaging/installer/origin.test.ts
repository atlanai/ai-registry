import { describe, expect, test } from "vitest";
import { artifactBaseUrl, artifactsUrl, installerOrigin } from "./origin.ts";

// The origin reaches the rendered script inside double quotes, so anything that
// could close that quote or start a command has to be refused here.
describe("installer origin", () => {
  test("refuses an origin the script could not quote safely, or that is not plain https", () => {
    for (const origin of [
      'https://aireg.sh/a"b',
      "https://aireg.sh/a;b",
      "https://aireg.sh/$(id)",
      "https://aireg.sh/a`id`",
      "https://aireg.sh/?channel=stable",
      "https://aireg.sh/#top",
      "https://user@aireg.sh",
      "http://aireg.sh",
      "aireg.sh",
    ]) {
      expect(installerOrigin(origin), origin).toBeUndefined();
      expect(artifactsUrl(origin), origin).toBeUndefined();
      expect(artifactBaseUrl(origin, "1.2.3"), origin).toBeUndefined();
    }
  });
});
