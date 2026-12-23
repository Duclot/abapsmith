/**
 * A server pin on another user's request is usable when the connected user
 * holds an open task in it. Offline: `cts` is an injected fake.
 */
import { describe, expect, it, vi } from "vitest";
import type { AbapConnection } from "../src/adt/connection.js";
import { SessionTransport } from "../src/adt/session-transport.js";
import type { TrHeader, TrRequest, TrRequirement, TrTask } from "../src/adt/transports.js";
import { preflightCorr } from "../src/adt/write.js";
import { AbapError } from "../src/adt/errors.js";
import { SafetyGate } from "../src/safety.js";

const conn = {} as AbapConnection;
const PIN = "A4HK900300";
const OTHER = "A4HK900400";
const target = { uri: "/sap/bc/adt/programs/programs/zmcp_p", name: "ZMCP_P", type: "PROG/P", devclass: "ZTM" };

const header = (trkorr: string, owner: string, status: TrHeader["status"] = "modifiable"): TrHeader => ({
  trkorr,
  kind: "workbench",
  kindRaw: "K",
  status,
  statusRaw: status === "released" ? "R" : "D",
  owner,
  description: "x",
});
const task = (owner: string, status: TrHeader["status"] = "modifiable"): TrTask => ({
  ...header("A4HK900301", owner, status),
  objects: [],
});
const request = (tasks: TrTask[], status: TrHeader["status"] = "modifiable"): TrRequest => ({
  ...header(PIN, "OTHERDEV", status),
  tasks,
  objects: [],
});

const setup = (show: () => Promise<TrRequest>, owner = "OTHERDEV", allow = ["*"]) => {
  const trShow = vi.fn(show);
  const trRequirement = vi.fn(
    async () =>
      ({
        uri: target.uri,
        operation: "U",
        devclass: "ZTM",
        candidates: [],
        locks: [],
        pinnedTo: PIN,
        pinnedOwner: owner,
        messages: [],
        checkFailed: false,
        raw: { result: "S", korrflag: "X", recording: "" },
        kind: "transport-required",
        mustSupplyCorrNr: true,
        serverWouldFabricate: false,
      }) as unknown as TrRequirement,
  );
  const mgr = new SessionTransport({
    allowTransports: allow,
    whoami: () => "DEVELOPER",
    cts: { trRequirement, trShow } as never,
  });
  return { mgr, trShow };
};

const preflight = (mgr: SessionTransport, allow: string[], op: "write" | "delete", corrNr?: string) =>
  preflightCorr(
    conn,
    { uri: target.uri, name: target.name, type: target.type, packageName: "ZTM", exists: true },
    {
      transport: mgr,
      gate: new SafetyGate({ readOnly: false, allowPackages: ["*"], allowTransports: allow }),
      ...(corrNr !== undefined ? { corrNr } : {}),
    } as never,
    "U",
    op,
  );

describe("server pin on another user's request", () => {
  it.each(["DEVELOPER", "developer"])("is used when %s holds an open task in it", async (taskOwner) => {
    const { mgr, trShow } = setup(async () => request([task("OTHERDEV"), task(taskOwner)]));
    const res = await mgr.resolve(conn, target, "U", { corrNr: PIN });
    expect(res).toMatchObject({ outcome: "transport", corrNr: PIN, source: "server-pin" });
    expect(trShow).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["no task of ours", [task("OTHERDEV")]],
    ["only a released task of ours", [task("DEVELOPER", "released")]],
  ])("is refused as pinned-elsewhere with %s", async (_label, tasks) => {
    const { mgr } = setup(async () => request(tasks));
    const res = await mgr.resolve(conn, target, "U");
    expect(res).toMatchObject({ outcome: "denied", denial: "pinned-elsewhere", code: "TRANSPORT_LOCKED" });
  });

  it.each(["released", "protected"] as const)("is refused when the request is %s", async (status) => {
    const { mgr } = setup(async () => request([task("DEVELOPER")], status));
    expect(await mgr.resolve(conn, target, "U")).toMatchObject({ outcome: "denied", denial: "corrnr-unusable" });
  });

  it("is never accepted when the request cannot be read", async () => {
    const broken = setup(async () => {
      throw new Error("CTS unreachable");
    });
    await expect(broken.mgr.resolve(conn, target, "U")).rejects.toThrow("CTS unreachable");

    const gone = setup(async () => {
      throw new AbapError("TRANSPORT_GONE", "gone");
    });
    expect(await gone.mgr.resolve(conn, target, "U")).toMatchObject({ outcome: "denied", code: "TRANSPORT_GONE" });
  });

  it("costs no extra read when the request is ours", async () => {
    const { mgr, trShow } = setup(async () => request([]), "DEVELOPER");
    expect(await mgr.resolve(conn, target, "U")).toMatchObject({ outcome: "transport", corrNr: PIN });
    expect(trShow).not.toHaveBeenCalled();
  });

  it("stays refused by a pinned allowlist that does not contain it", async () => {
    const { mgr } = setup(async () => request([task("DEVELOPER")]), "OTHERDEV", [OTHER]);
    await expect(preflight(mgr, [OTHER], "write")).rejects.toMatchObject({ code: "SAFETY_DENIED" });
  });

  it("writes but refuses a delete when the caller named a different request", async () => {
    const { mgr } = setup(async () => request([task("DEVELOPER")]));
    expect(await preflight(mgr, ["*"], "write", OTHER)).toMatchObject({ corrNr: PIN, overrodeCorrNr: OTHER });
    await expect(preflight(mgr, ["*"], "delete", OTHER)).rejects.toBeInstanceOf(AbapError);
  });
});

describe("caller-named request of another user", () => {
  it("does not count a released task", async () => {
    const { mgr } = setup(async () => request([task("DEVELOPER", "released")]));
    const res = await mgr.resolveForNewTransportable(conn, target, { corrNr: PIN });
    expect(res).toMatchObject({ outcome: "denied", denial: "corrnr-unusable" });
  });
});
