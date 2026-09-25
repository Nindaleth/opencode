import { describe, expect } from "bun:test"
import { Effect, Layer } from "effect"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { Location } from "@opencode/core/location"
import { Mcp } from "@opencode/core/mcp/index"
import { Permission } from "@opencode/core/permission"
import { AbsolutePath } from "@opencode/core/schema"
import { Session } from "@opencode/core/session"
import { SessionArtifact } from "@opencode/core/session/artifact"
import { Tool } from "@opencode/core/tool"
import { McpTool } from "@opencode/core/tool/mcp"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { Global } from "@opencode/util/global"
import { withTempDir } from "../fixture/tmpdir"
import { testEffect } from "../lib/effect"
import { executeTool, toolIdentity, toolNodeReplacements } from "../lib/tool"

const it = testEffect(Layer.empty)

const run = (data: string) =>
  withTempDir((tmp) =>
    Effect.gen(function* () {
      const registry = yield* Tool.Service
      const registration = yield* McpTool.Service
      yield* registration.flush
      return yield* executeTool(registry, {
        sessionID: Session.ID.make("ses_mcp_artifact"),
        ...toolIdentity,
        call: { type: "tool-call", id: "call_artifact", name: "binary_download", input: {} },
      })
    }).pipe(
      Effect.provide(
        AppNodeBuilder.build(LayerNode.group([Tool.node, McpTool.node, SessionArtifact.node]), [
          Mcp.node.replace(
            Layer.mock(Mcp.Service, {
              awaitStartup: () => Effect.void,
              tools: () =>
                Effect.succeed([
                  {
                    server: Mcp.ServerName.make("binary"),
                    name: "download",
                    codemode: false,
                    inputSchema: { type: "object" },
                  },
                ]),
              callTool: () =>
                Effect.succeed({
                  server: Mcp.ServerName.make("binary"),
                  tool: "download",
                  isError: false,
                  content: [
                    {
                      type: "media",
                      data,
                      mimeType: "application/zip",
                      name: "../../report.zip",
                      uri: "report://latest",
                    },
                  ],
                }),
            }),
          ),
          ...toolNodeReplacements(Layer.mock(Permission.Service, { assert: () => Effect.void })),
          Location.node.replace(Location.boundNode({ directory: AbsolutePath.make("/project") })),
          Global.node.replace(Global.layerWith({ data: tmp.path })),
        ]),
      ),
    ),
  )

describe("MCP binary attachments", () => {
  it.live("are omitted when malformed", () =>
    Effect.gen(function* () {
      const execution = yield* run("not-base64")
      expect(execution.status).toBe("completed")
      expect(execution.artifacts).toBeUndefined()
      expect(execution.content?.[0]).toMatchObject({ type: "text" })
      expect(execution.content?.[0]?.type === "text" && execution.content[0].text).toContain("omitted")
    }),
  )

  it.live("are omitted when they exceed 10 MB", () =>
    Effect.gen(function* () {
      const execution = yield* run("A".repeat(14 * 1024 * 1024))
      expect(execution.status).toBe("completed")
      expect(execution.artifacts).toBeUndefined()
      expect(execution.content?.[0]).toMatchObject({ type: "text" })
      expect(execution.content?.[0]?.type === "text" && execution.content[0].text).toContain("omitted")
    }),
  )
})
