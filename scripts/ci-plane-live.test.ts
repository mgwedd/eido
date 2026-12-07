import { describe, expect, test } from "vitest"
import {
  BLOB_HASH,
  aclSnapshotLines,
  diffSnapshots,
  inferenceModes,
  judgeAcl,
  judgeDenied,
  judgeIsolationLog,
  judgeEgress,
  judgeLaunchd,
  judgeModes,
  judgePf,
  judgeUsers,
  parseAces,
  parseDscl,
  parseStat,
  planeIds,
  resultLine,
  restoredModes,
  type AccountFacts,
  type Ace,
} from "./ci-plane-live.ts"

const IDS = planeIds(451)
const rec = (text: string) => parseDscl(text)

function goodAccounts(): AccountFacts {
  return {
    user: {
      _eidogate: rec("UniqueID: 451\nPrimaryGroupID: 451"),
      _eidodata: rec("UniqueID: 452\nPrimaryGroupID: 452"),
      _eidoparse: rec("UniqueID: 454\nPrimaryGroupID: 454"),
    },
    groups: {
      _eidogate: rec("PrimaryGroupID: 451"),
      _eidodata: rec("PrimaryGroupID: 452"),
      _eidoparse: rec("PrimaryGroupID: 454"),
      _eidoipc: rec(
        "PrimaryGroupID: 453\nGroupMembership: _eidogate _eidodata"
      ),
    },
    admins: ["root", "runner"],
  }
}

const failed = (checks: { status: string }[]) =>
  checks.filter((c) => c.status === "FAIL").length

describe("planeIds", () => {
  test("gate, data, ipc and parser follow the first id", () => {
    expect(planeIds(451)).toEqual({
      gate: 451,
      data: 452,
      ipcGid: 453,
      parse: 454,
    })
  })
})

describe("parseDscl", () => {
  test("joins a value dscl moves to the next line", () => {
    const m = parseDscl(
      "GroupMembership:\n _eidogate _eidodata\nPrimaryGroupID: 453"
    )
    expect(m.get("GroupMembership")).toBe("_eidogate _eidodata")
    expect(m.get("PrimaryGroupID")).toBe("453")
  })
})

describe("judgeUsers", () => {
  test("accepts the split plane's accounts", () => {
    expect(failed(judgeUsers(goodAccounts(), IDS))).toBe(0)
  })

  test("fails a data user with the wrong uid", () => {
    const facts = goodAccounts()
    facts.user["_eidodata"] = rec("UniqueID: 501\nPrimaryGroupID: 452")
    const checks = judgeUsers(facts, IDS)
    expect(checks.find((c) => c.status === "FAIL")?.name).toBe("user _eidodata")
  })

  test("fails an ipc group that also holds the parser", () => {
    const facts = goodAccounts()
    facts.groups["_eidoipc"] = rec(
      "PrimaryGroupID: 453\nGroupMembership: _eidogate _eidodata _eidoparse"
    )
    const names = judgeUsers(facts, IDS)
      .filter((c) => c.status === "FAIL")
      .map((c) => c.name)
    expect(names).toEqual([
      "group _eidoipc members",
      "_eidoparse is in no gate or data group",
    ])
  })

  test("fails a service user that is an administrator", () => {
    const facts = goodAccounts()
    const checks = judgeUsers({ ...facts, admins: ["root", "_eidogate"] }, IDS)
    expect(checks.find((c) => c.status === "FAIL")?.detail).toBe(
      "in admin: _eidogate"
    )
  })
})

describe("judgeModes", () => {
  const want = [
    {
      path: "/p/run",
      owner: "_eidogate",
      group: "_eidoipc",
      mode: "750",
      type: "Directory" as const,
    },
  ]

  test("passes when owner, group, mode and type all match", () => {
    const got = parseStat("/p/run|_eidogate|_eidoipc|750|Directory")
    expect(judgeModes(want, got)[0]?.status).toBe("PASS")
  })

  test("fails a group-writable mode and names it", () => {
    const got = parseStat("/p/run|_eidogate|_eidoipc|770|Directory")
    expect(judgeModes(want, got)[0]).toEqual({
      name: "/p/run",
      status: "FAIL",
      detail: "mode 770, want 750",
    })
  })

  test("fails a path stat did not print", () => {
    expect(judgeModes(want, parseStat(""))[0]?.detail).toBe("missing")
  })

  test("ignores the group only where the expectation says so", () => {
    const sock = [
      { ...want[0]!, mode: "600", type: "Socket" as const, anyGroup: true },
    ]
    const got = parseStat("/p/run|_eidogate|staff|600|Socket")
    expect(judgeModes(sock, got)[0]?.status).toBe("PASS")
  })
})

describe("restoredModes", () => {
  test("names the restored files under the restore directory at their original paths", () => {
    const paths = restoredModes("/tmp/r", BLOB_HASH).map((m) => m.path)
    expect(paths).toEqual([
      "/tmp/r/Library/Application Support/Eido/backup/staging/eido-control.db",
      "/tmp/r/Library/Application Support/Eido/backup/staging/eido-data.db",
      "/tmp/r/Library/Application Support/Eido/data/blobs/ba",
      "/tmp/r/Library/Application Support/Eido/data/blobs/ba/ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
    ])
  })
})

const LS_SEARCH = ` 0: user:_eidogate allow search`
const LS_INHERIT = ` 1: user:_eidogate allow list,search,readattr,file_inherit,only_inherit`

describe("parseAces", () => {
  test("reads user ACEs, inherited ones, and skips the mode line", () => {
    const text = `drwx------+ 3 runner  staff  96 Jan  1 00:00 /x\n${LS_SEARCH}\n 1: user:_eidogate inherited allow read,write`
    expect(parseAces(text)).toEqual([
      {
        kind: "user",
        who: "_eidogate",
        inherited: false,
        verdict: "allow",
        rights: ["search"],
      },
      {
        kind: "user",
        who: "_eidogate",
        inherited: true,
        verdict: "allow",
        rights: ["read", "write"],
      },
    ])
  })
})

describe("judgeAcl", () => {
  const search = parseAces(LS_SEARCH)
  const inherit = parseAces(LS_INHERIT)
  const base = () => ({
    ancestors: new Map<string, Ace[]>([
      ["/h", search],
      ["/h/run", search],
    ]),
    supervisorDir: { path: "/h/run/supervisor", aces: [...search, ...inherit] },
  })

  test("accepts search up the chain and one inheriting ACE on the supervisor dir", () => {
    expect(failed(judgeAcl(base()))).toBe(0)
  })

  test("fails a duplicated inheriting ACE (a second apply must not add one)", () => {
    const facts = base()
    facts.supervisorDir.aces = [...search, ...inherit, ...inherit]
    const f = judgeAcl(facts).filter((c) => c.status === "FAIL")
    expect(f.map((c) => c.name)).toEqual(["acl /h/run/supervisor"])
    expect(f[0]?.detail).toContain("got 2")
  })

  test("fails an ancestor that inherits to its children", () => {
    const facts = base()
    facts.ancestors.set(
      "/h",
      parseAces(" 0: user:_eidogate allow search,file_inherit")
    )
    expect(judgeAcl(facts).find((c) => c.status === "FAIL")?.name).toBe(
      "acl /h"
    )
  })

  test("fails an ACE that names the data user", () => {
    const facts = base()
    facts.supervisorDir.aces.push(...parseAces(" 2: user:_eidodata allow read"))
    expect(judgeAcl(facts).find((c) => c.status === "FAIL")?.name).toBe(
      "acl names only _eidogate"
    )
  })

  test("fails a socket that did not inherit the gate's ACE", () => {
    const facts = {
      ...base(),
      socket: { path: "/h/run/supervisor/s.sock", aces: [] },
    }
    expect(judgeAcl(facts).find((c) => c.status === "FAIL")?.name).toBe(
      "acl /h/run/supervisor/s.sock"
    )
  })
})

describe("judgeAcl with the inference directory", () => {
  const gateSearch = parseAces(LS_SEARCH)
  const dataSearch = parseAces(" 2: user:_eidodata allow search")
  const dataInherit = parseAces(
    " 3: user:_eidodata allow list,add_file,search,file_inherit,only_inherit"
  )
  const dataSocket = parseAces(" 0: user:_eidodata inherited allow read,write")
  const base = () => ({
    ancestors: new Map<string, Ace[]>([
      ["/h", [...gateSearch, ...dataSearch]],
      ["/h/run", [...gateSearch, ...dataSearch]],
    ]),
    supervisorDir: {
      path: "/h/run/supervisor",
      aces: [...gateSearch, ...parseAces(LS_INHERIT)],
    },
    inference: {
      dir: { path: "/h/run/inference", aces: [...dataSearch, ...dataInherit] },
      socket: { path: "/h/run/inference/on-device.sock", aces: dataSocket },
    },
  })
  const failures = (facts: ReturnType<typeof base>) =>
    judgeAcl(facts)
      .filter((c) => c.status === "FAIL")
      .map((c) => c.name)

  test("accepts the data user's traversal entries and one inheriting entry", () => {
    expect(failures(base())).toEqual([])
  })

  test("without the inference directory, the data user on an ancestor still fails", () => {
    const { ancestors, supervisorDir } = base()
    expect(
      judgeAcl({ ancestors, supervisorDir })
        .filter((c) => c.status === "FAIL")
        .map((c) => c.name)
    ).toEqual(["acl names only _eidogate"])
  })

  test("fails an ancestor that gives the data user more than search", () => {
    const facts = base()
    facts.ancestors.set("/h", [
      ...gateSearch,
      ...parseAces(" 2: user:_eidodata allow search,file_inherit"),
    ])
    expect(failures(facts).sort()).toEqual([
      "acl /h data search",
      "acl names only _eidogate",
    ])
  })

  test("fails an ancestor the data user cannot traverse", () => {
    const facts = base()
    facts.ancestors.set("/h/run", gateSearch)
    expect(failures(facts)).toEqual(["acl /h/run data search"])
  })

  test("fails a duplicated inheriting entry", () => {
    const facts = base()
    facts.inference.dir.aces = [...dataSearch, ...dataInherit, ...dataInherit]
    expect(failures(facts)).toEqual(["acl /h/run/inference"])
  })

  test("fails the gate user named on the directory", () => {
    const facts = base()
    facts.inference.dir.aces.push(...gateSearch)
    expect(failures(facts)).toEqual([
      "acl /h/run/inference names only _eidodata",
    ])
  })

  test("fails the gate user's entry on the socket", () => {
    const facts = base()
    facts.inference.socket.aces = [
      ...dataSocket,
      ...parseAces(" 1: user:_eidogate allow read,write"),
    ]
    expect(failures(facts)).toEqual([
      "acl /h/run/inference names only _eidodata",
    ])
  })

  test("fails a socket the inheriting entry did not reach", () => {
    const facts = base()
    facts.inference.socket.aces = []
    expect(failures(facts)).toEqual(["acl /h/run/inference/on-device.sock"])
  })
})

describe("inferenceModes", () => {
  test("the directory is the owner's 0700 and the helper's socket 0600", () => {
    expect(
      inferenceModes("/s", "runner", "staff", true).map(
        (m) => `${m.path} ${m.owner}:${m.group} ${m.mode} ${m.type}`
      )
    ).toEqual([
      "/s/run/inference runner:staff 700 Directory",
      "/s/run/inference/on-device.sock runner:staff 600 Socket",
    ])
  })

  test("lists no socket before one exists", () => {
    expect(inferenceModes("/s", "runner", "staff", false)).toHaveLength(1)
  })
})

describe("judgePf", () => {
  const rules = [
    "pass out quick on lo0 inet proto tcp from any to 127.0.0.1 port = 18080 flags S/SA keep state user = 452",
    "pass out quick on lo0 inet proto tcp from any to 127.0.0.1 port = 18081 flags S/SA keep state user = 452",
    "block return out quick proto tcp from any to any user = 452 flags S/SA",
    "block return out quick proto udp from any to any user = 452",
    "block return quick proto tcp from any to any user = 454",
    "block return quick proto udp from any to any user = 454",
  ].join("\n")
  const ports = { egress: 18080, llama: 18081 }

  test("accepts the plane's rules", () => {
    expect(failed(judgePf(rules, IDS, ports))).toBe(0)
  })

  test("fails when the udp block for the data user is missing", () => {
    const without = rules
      .split("\n")
      .filter((l) => !l.includes("udp from any to any user = 452"))
      .join("\n")
    expect(
      judgePf(without, IDS, ports)
        .filter((c) => c.status === "FAIL")
        .map((c) => c.name)
    ).toEqual(["pf data user 452 udp is blocked"])
  })

  test("fails when the parser is allowed anything", () => {
    const widened = `${rules}\npass out quick proto tcp from any to any user = 454`
    expect(
      judgePf(widened, IDS, ports).find((c) => c.status === "FAIL")?.name
    ).toBe("pf parser 454 tcp is blocked")
  })

  test("fails an empty anchor on every rule", () => {
    expect(failed(judgePf("", IDS, ports))).toBe(5)
  })
})

describe("judgeEgress", () => {
  const rules = [
    "pass out quick proto tcp from any to <eido_egress> port = 443 flags S/SA keep state user = 451",
    "block return out quick proto tcp from any to any user = 451 flags S/SA",
    "block return out quick proto udp from any to any user = 451",
  ].join("\n")
  test("accepts the gate's table rule and its blocks", () => {
    expect(failed(judgeEgress(rules, 451))).toBe(0)
  })
  test("fails when the gate may reach any host", () => {
    expect(failed(judgeEgress("", 451))).toBe(3)
  })
})

describe("judgeLaunchd", () => {
  const loaded = {
    "com.eido.plane.pf": "state = running",
    "com.eido.plane.egress": "state = running",
    "com.eido.plane.gate": "username = root",
    "com.eido.plane.parser": "\tusername = _eidoparse\n",
    "com.eido.plane.core": "\tusername = _eidodata\n",
  }
  test("accepts five loaded labels with the right users", () => {
    expect(failed(judgeLaunchd(loaded))).toBe(0)
  })
  test("fails a missing label and a wrong user", () => {
    const names = judgeLaunchd({
      ...loaded,
      "com.eido.plane.egress": undefined,
      "com.eido.plane.core": "\tusername = root\n",
    })
      .filter((c) => c.status === "FAIL")
      .map((c) => c.name)
    expect(names).toEqual([
      "launchd com.eido.plane.egress",
      "launchd com.eido.plane.core",
    ])
  })
})

describe("diffSnapshots", () => {
  test("is empty for the same facts in another order", () => {
    expect(diffSnapshots("a 1\nb 2\n", "b 2\na 1\n")).toEqual([])
  })
  test("names a changed line on both sides", () => {
    expect(diffSnapshots("dir /x 700\n", "dir /x 755\n")).toEqual([
      "- dir /x 700",
      "+ dir /x 755",
    ])
  })
})

describe("aclSnapshotLines", () => {
  test("drops the timestamp and size, which change without the ACL changing", () => {
    const a = aclSnapshotLines(
      "/x",
      "drwx------+ 3 runner  staff  96 Jan  1 00:00 /x\n 0: user:_eidogate allow search\n"
    )
    const b = aclSnapshotLines(
      "/x",
      "drwx------+ 4 runner  staff 128 Feb  2 11:11 /x\n 0: user:_eidogate allow search\n"
    )
    expect(diffSnapshots(a.join("\n"), b.join("\n"))).toEqual([])
    expect(a).toEqual([
      "acl /x drwx------+ runner staff",
      "acl /x 0: user:_eidogate allow search",
    ])
  })
})

describe("judgeDenied", () => {
  const refused = {
    status: 1,
    stdout: "",
    stderr: "cat: x: Permission denied\n",
  }
  const ok = { status: 0, stdout: "", stderr: "" }

  test("passes a refusal whose control succeeds", () => {
    expect(judgeDenied("a", refused, ok).map((c) => c.status)).toEqual([
      "PASS",
      "PASS",
    ])
  })

  test("fails an action that succeeded", () => {
    expect(judgeDenied("a", ok, ok)[0]?.status).toBe("FAIL")
  })

  test("fails a refusal that is not a permission error, such as a missing file", () => {
    const missing = {
      status: 1,
      stdout: "",
      stderr: "cat: x: No such file or directory\n",
    }
    expect(judgeDenied("a", missing, ok)[0]?.status).toBe("FAIL")
  })

  test("passes a socket connect refused with EACCES and fails ENOENT", () => {
    const eacces = {
      status: 1,
      stdout: "",
      stderr: "connect EACCES /x/gate-control.sock\n",
    }
    const enoent = {
      status: 1,
      stdout: "",
      stderr: "connect ENOENT /x/gate-control.sock\n",
    }
    expect(judgeDenied("a", eacces, ok)[0]?.status).toBe("PASS")
    expect(judgeDenied("a", enoent, ok)[0]?.status).toBe("FAIL")
  })

  test("fails the control when the allowed user is refused too", () => {
    expect(judgeDenied("a", refused, refused)[1]?.status).toBe("FAIL")
  })
})

describe("resultLine", () => {
  test("is FAIL when any check failed and PASS otherwise", () => {
    const f = { name: "x", status: "FAIL" as const, detail: "" }
    const s = { name: "y", status: "SKIP" as const, detail: "" }
    expect(resultLine("p", [s, f])).toBe("RESULT p FAIL")
    expect(resultLine("p", [s])).toBe("RESULT p PASS")
  })
})

describe("judgeIsolationLog", () => {
  const writes = [
    "PASS keychain-add (SECURITY_EXIT_195)",
    "PASS keychain-add.control",
    "PASS keychain-modify (SECURITY_EXIT_195)",
    "PASS keychain-modify.control",
  ]
  const verdicts = (log: readonly string[], exit: number) =>
    judgeIsolationLog(log.join("\n"), exit).map((c) => `${c.status} ${c.name}`)

  test("passes every line through when both keychain write probes ran", () => {
    expect(verdicts(["PASS dns (ENOTFOUND)", ...writes], 0)).toEqual([
      "PASS dns",
      "PASS keychain-add",
      "PASS keychain-add.control",
      "PASS keychain-modify",
      "PASS keychain-modify.control",
    ])
  })

  test("keeps a keychain write timeout as a FAIL, even when its control passed", () => {
    const log = [
      "FAIL keychain-add: the probe did not run (error)",
      "PASS keychain-add.control",
      ...writes.slice(2),
    ]
    expect(verdicts(log, 1)).toEqual([
      "FAIL keychain-add",
      "PASS keychain-add.control",
      "PASS keychain-modify",
      "PASS keychain-modify.control",
    ])
  })

  test("keeps a keychain write that went through as a FAIL", () => {
    const log = [
      "FAIL keychain-modify: reached as data-plane user",
      ...writes.slice(0, 3),
    ]
    expect(verdicts(log, 1)).toContain("FAIL keychain-modify")
  })

  test("fails a keychain write probe that printed no line", () => {
    expect(
      verdicts(["PASS dns (ENOTFOUND)", ...writes.slice(0, 2)], 0)
    ).toEqual([
      "PASS dns",
      "PASS keychain-add",
      "PASS keychain-add.control",
      "FAIL keychain-modify",
    ])
  })

  test("does not take a control line for the probe itself", () => {
    expect(
      verdicts(["PASS keychain-add.control", "PASS keychain-modify.control"], 0)
    ).toEqual([
      "PASS keychain-add.control",
      "PASS keychain-modify.control",
      "FAIL keychain-add",
      "FAIL keychain-modify",
    ])
  })

  test("fails when the script exited non-zero without a FAIL line", () => {
    expect(verdicts(["PASS dns (ENOTFOUND)", ...writes], 2).at(-1)).toBe(
      "FAIL isolation"
    )
  })

  test("accepts a non-zero exit when a FAIL line explains it", () => {
    const log = ["FAIL dns: reached", ...writes]
    expect(verdicts(log, 1)).not.toContain("FAIL isolation")
  })

  test("fails when the script printed nothing", () => {
    expect(verdicts([], 0)).toContain("FAIL isolation")
  })
})
