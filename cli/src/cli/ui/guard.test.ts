import { describe, expect, test } from "vitest";
import { cookieName, type Incoming, refusal, sessionValue } from "./guard.ts";

const bound = { port: 4000, token: "a".repeat(43) };
const auth = `Bearer ${bound.token}`;
const cookie = `${cookieName(4000)}=${sessionValue(bound.token)}`;

function request(over: Partial<Incoming> & { headers?: Incoming["headers"] }): Incoming {
  return {
    method: "GET",
    path: "/events",
    ...over,
    headers: { host: "127.0.0.1:4000", authorization: auth, ...over.headers },
  };
}

const post = (headers: Incoming["headers"], path = "/rpc") =>
  request({
    method: "POST",
    path,
    headers: { origin: "http://127.0.0.1:4000", "content-type": "application/json", ...headers },
  });

describe("a request to aireg ui", () => {
  test("reads nothing without the token or the session it buys", () => {
    const without = { authorization: undefined };
    expect(refusal(request({ headers: without }), bound)?.status).toBe(401);
    expect(refusal(request({ headers: { authorization: "Bearer wrong" } }), bound)?.status).toBe(
      401,
    );
    expect(refusal(request({ headers: { ...without, cookie: `${cookie}x` } }), bound)?.status).toBe(
      401,
    );
    // Cookies ignore the port, so another server's session is not this one's.
    expect(
      refusal(
        request({
          headers: { ...without, cookie: `${cookieName(4001)}=${sessionValue(bound.token)}` },
        }),
        bound,
      )?.status,
    ).toBe(401);
    expect(refusal(post({ authorization: undefined }), bound)?.status).toBe(401);
  });

  test("refuses a call from another origin, even one holding the token", () => {
    expect(refusal(post({ origin: "https://evil.example" }), bound)?.status).toBe(403);
    expect(refusal(post({ origin: undefined }), bound)?.status).toBe(403);
    expect(refusal(post({ "sec-fetch-site": "cross-site" }), bound)?.status).toBe(403);
    expect(refusal(request({ headers: { "sec-fetch-site": "cross-site" } }), bound)?.status).toBe(
      403,
    );
  });

  test("takes a call only as JSON, which a form on another site cannot send", () => {
    expect(refusal(post({ "content-type": "text/plain" }), bound)?.status).toBe(415);
    expect(
      refusal(post({ "content-type": "application/x-www-form-urlencoded" }), bound)?.status,
    ).toBe(415);
    expect(
      refusal(post({ "content-type": "application/json; charset=utf-8" }), bound),
    ).toBeUndefined();
  });
});
