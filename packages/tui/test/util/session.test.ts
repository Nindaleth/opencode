import type { JobInfo, SessionMessageInfo } from "@opencode/client"
import { describe, expect, test } from "bun:test"
import { formatSessionCost, sessionFamily, ownedJobs, scriptLabel } from "../../src/util/session"

describe("util.session", () => {
  test("shows only the local cost when a session has no descendants", () => {
    expect(formatSessionCost({ id: "root", cost: 0.37 }, [{ id: "root", cost: 0.37 }])).toBe("$0.37")
  })

  test("counts direct and nested tasks, including zero-cost tasks", () => {
    const root = { id: "root", cost: 0.37 }
    expect(
      formatSessionCost(root, [
        root,
        { id: "child-a", parentID: "root", cost: 0.4 },
        { id: "child-b", parentID: "root", cost: 0.65 },
      ]),
    ).toBe("$1.42 ($0.37 + $1.05 by 2 tasks)")
    expect(
      formatSessionCost(root, [
        root,
        { id: "child-a", parentID: "root", cost: 0.4 },
        { id: "grandchild", parentID: "child-a", cost: 0.65 },
        { id: "child-b", parentID: "root", cost: 0 },
      ]),
    ).toBe("$1.42 ($0.37 + $1.05 by 3 tasks)")
  })

  test("shows a zero-cost task even when the parent has no spend", () => {
    const root = { id: "root", cost: 0 }
    expect(formatSessionCost(root, [root, { id: "child", parentID: "root", cost: 0 }])).toBe(
      "$0.00 ($0.00 + $0.00 by 1 task)",
    )
  })

  test("excludes unrelated sessions and ancestors when viewing a child", () => {
    const child = { id: "child", parentID: "root", cost: 0.2 }
    expect(
      formatSessionCost(child, [
        { id: "root", cost: 2 },
        child,
        { id: "grandchild", parentID: "child", cost: 0.3 },
        { id: "sibling", parentID: "root", cost: 4 },
        { id: "unrelated", cost: 8 },
      ]),
    ).toBe("$0.50 ($0.20 + $0.30 by 1 task)")
  })

  test("does not revisit repeated IDs or cycles", () => {
    const root = { id: "root", parentID: "child", cost: 0.37 }
    expect(
      formatSessionCost(root, [
        root,
        { id: "child", parentID: "root", cost: 0.4 },
        { id: "child", parentID: "root", cost: 0.4 },
      ]),
    ).toBe("$0.77 ($0.37 + $0.40 by 1 task)")
  })

  test("flattens nested subagents from any session in the family", () => {
    const sessions = [
      { id: "root" },
      { id: "child-a", parentID: "root" },
      { id: "grandchild-a", parentID: "child-a" },
      { id: "great-grandchild-a", parentID: "grandchild-a" },
      { id: "grandchild-a2", parentID: "child-a" },
      { id: "child-b", parentID: "root" },
      { id: "grandchild-b", parentID: "child-b" },
    ]

    expect(sessionFamily(sessions, "great-grandchild-a")).toEqual([
      { session: sessions[1], prefix: "" },
      { session: sessions[2], prefix: "├─ " },
      { session: sessions[3], prefix: "│  └─ " },
      { session: sessions[4], prefix: "└─ " },
      { session: sessions[5], prefix: "" },
      { session: sessions[6], prefix: "└─ " },
    ])
  })
})

test("ownedJobs follows a subagent job to its child when the child's parent is not loaded", () => {
  const parents: Record<string, string> = { child: "session" }
  const jobs: JobInfo[] = [
    { kind: "codemode", id: "cm_grandchild", sessionID: "grandchild", status: "running", time: { started: 1 } },
    {
      kind: "subagent",
      id: "sub_nested",
      sessionID: "child",
      childSessionID: "grandchild",
      agent: "general",
      description: "Nested",
      status: "running",
      time: { started: 1 },
    },
  ]
  expect(ownedJobs(jobs, "child", (id) => parents[id]).map((job) => job.id)).toEqual(["sub_nested"])
  expect(ownedJobs(jobs, "session", (id) => parents[id]).map((job) => job.id)).toEqual(["sub_nested"])
  expect(ownedJobs(jobs, "grandchild", (id) => parents[id]).map((job) => job.id)).toEqual([
    "cm_grandchild",
    "sub_nested",
  ])
})

test("scriptLabel names a script by its first line of code, then its title", () => {
  const job: JobInfo = { kind: "codemode", id: "cm_1", sessionID: "session", status: "running", time: { started: 1 } }
  const messages = [
    {
      id: "msg",
      type: "assistant",
      content: [
        {
          type: "tool",
          id: "part",
          name: "execute",
          state: { status: "completed", input: { code: "\n  // Build both\nawait 1" }, metadata: { jobID: "cm_1" } },
        },
      ],
    },
  ] as unknown as SessionMessageInfo[]
  expect(scriptLabel(messages, job)).toBe("// Build both")
  expect(scriptLabel([], { ...job, title: "Build" })).toBe("Build")
  expect(scriptLabel([], job)).toBe("Script")
})
