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

const without = { authorization: undefined };

describe("a request to aireg ui", () => {
  test("passes with its own host, a session, and for a call its own origin and JSON", () => {
    expect(refusal(request({}), bound)).toBeUndefined();
    expect(refusal(post({}), bound)).toBeUndefined();
    expect(refusal(post({ authorization: undefined, cookie }), bound)).toBeUndefined();
    expect(
      refusal(post({ host: "localhost:4000", origin: "http://localhost:4000" }), bound),
    ).toBeUndefined();
    expect(
      refusal(post({ "content-type": "application/json; charset=utf-8" }), bound),
    ).toBeUndefined();
    expect(refusal(post(without, "/session"), bound)).toBeUndefined();
    expect(refusal(request({ path: "/", headers: without }), bound)).toBeUndefined();
    expect(refusal(request({ path: "/health", headers: without }), bound)).toBeUndefined();
  });

  // Cookies ignore the port, so another server's session is not this one's.
  test.each<[string, Incoming, number]>([
    ["a rebound host name", request({ headers: { host: "evil.example:4000" } }), 421],
    ["another port", request({ headers: { host: "127.0.0.1:4001" } }), 421],
    ["no host", request({ path: "/", headers: { host: undefined } }), 421],
    ["no token", request({ headers: without }), 401],
    ["a wrong token", request({ headers: { authorization: "Bearer wrong" } }), 401],
    ["a forged session", request({ headers: { ...without, cookie: `${cookie}x` } }), 401],
    [
      "another port's session",
      request({
        headers: { ...without, cookie: `${cookieName(4001)}=${sessionValue(bound.token)}` },
      }),
      401,
    ],
    ["a call without a session", post(without), 401],
    ["a call from another origin", post({ origin: "https://evil.example" }), 403],
    ["a call with no origin", post({ origin: undefined }), 403],
    ["a cross-site fetch", request({ headers: { "sec-fetch-site": "cross-site" } }), 403],
    [
      "a session from another origin",
      post({ ...without, origin: "https://evil.example" }, "/session"),
      403,
    ],
    ["a form post", post({ "content-type": "application/x-www-form-urlencoded" }), 415],
    ["a text post", post({ "content-type": "text/plain" }), 415],
    ["a post to the page", request({ method: "POST", path: "/" }), 405],
    ["a read of the call path", request({ method: "GET", path: "/rpc" }), 405],
  ])("refuses %s", (_, incoming, status) => {
    expect(refusal(incoming, bound)?.status).toBe(status);
  });
});
