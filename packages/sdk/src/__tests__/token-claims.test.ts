import { describe, expect, it } from "vitest";
import { _authorizationClaims } from "../token-claims";

function b64url(value: object): string {
  return Buffer.from(JSON.stringify(value))
    .toString("base64")
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
}

function jwt(payload: object): string {
  return `${b64url({ alg: "RS256", typ: "JWT" })}.${b64url(payload)}.sig`;
}

const CLAIMS = {
  sub: "user_1",
  iss: "https://clerk.example",
  sid: "sess_1",
  org_id: "org_1",
  org_role: "org:member",
};

describe("_authorizationClaims", () => {
  it("matches two rotations of the same authorization", () => {
    const first = jwt({ ...CLAIMS, iat: 1000, exp: 1060, nbf: 995, jti: "a" });
    const second = jwt({ ...CLAIMS, iat: 1030, exp: 1090, nbf: 1025, jti: "b" });
    expect(_authorizationClaims(first)).toEqual(
      _authorizationClaims(second),
    );
  });

  it("is insensitive to claim ordering", () => {
    const ordered = jwt({ sub: "user_1", org_id: "org_1" });
    const reversed = jwt({ org_id: "org_1", sub: "user_1" });
    expect(_authorizationClaims(ordered)).toEqual(
      _authorizationClaims(reversed),
    );
  });

  it("differs when the subject changes", () => {
    expect(_authorizationClaims(jwt(CLAIMS))).not.toEqual(
      _authorizationClaims(jwt({ ...CLAIMS, sub: "user_2" })),
    );
  });

  it("differs when the org or role changes", () => {
    expect(_authorizationClaims(jwt(CLAIMS))).not.toEqual(
      _authorizationClaims(jwt({ ...CLAIMS, org_id: "org_2" })),
    );
    expect(_authorizationClaims(jwt(CLAIMS))).not.toEqual(
      _authorizationClaims(jwt({ ...CLAIMS, org_role: "org:admin" })),
    );
  });

  it("differs when a new session id is minted", () => {
    expect(_authorizationClaims(jwt(CLAIMS))).not.toEqual(
      _authorizationClaims(jwt({ ...CLAIMS, sid: "sess_2" })),
    );
  });

  it("compares nested claims structurally", () => {
    const a = jwt({ sub: "user_1", o: { id: "org_1", rol: "member" } });
    const b = jwt({ sub: "user_1", o: { rol: "member", id: "org_1" } });
    const c = jwt({ sub: "user_1", o: { id: "org_1", rol: "admin" } });
    expect(_authorizationClaims(a)).toEqual(
      _authorizationClaims(b),
    );
    expect(_authorizationClaims(a)).not.toEqual(
      _authorizationClaims(c),
    );
  });

  // Clerk v2 session tokens carry fva (factor verification age, minutes),
  // which ticks across pure rotations exactly like iat/exp. Two mints of the
  // same authorization must match even when the minute boundary moved.
  it("matches rotations of a Clerk v2-shaped token across an fva tick", () => {
    const v2 = {
      v: 2,
      sub: "user_1",
      sid: "sess_1",
      iss: "https://clerk.example",
      o: { id: "org_1", rol: "member", slg: "clinic-one" },
      pla: "u:free",
      fea: "o:assistant",
    };
    const first = jwt({ ...v2, fva: [7, -1], iat: 1000, exp: 1060 });
    const second = jwt({ ...v2, fva: [8, -1], iat: 1030, exp: 1090 });
    expect(_authorizationClaims(first)).toEqual(
      _authorizationClaims(second),
    );
    const roleChange = jwt({
      ...v2,
      o: { ...v2.o, rol: "admin" },
      fva: [8, -1],
      iat: 1030,
      exp: 1090,
    });
    expect(_authorizationClaims(first)).not.toEqual(
      _authorizationClaims(roleChange),
    );
  });

  it("rejects a payload with data after base64 padding", () => {
    expect(_authorizationClaims("x.AB=garbage.y")).toBeNull();
  });

  it("returns null for opaque tokens", () => {
    expect(_authorizationClaims("opaque-session-token")).toBeNull();
    expect(_authorizationClaims("a.b")).toBeNull();
    expect(_authorizationClaims(`x.${"!!!"}.y`)).toBeNull();
    expect(
      _authorizationClaims(`x.${b64url([1, 2, 3] as never)}.y`),
    ).toBeNull();
  });
});
