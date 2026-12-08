import {
  createClipboard,
  createHostClipboard,
  createRendererClipboardAdapter,
  decodePasteBytes,
  type ClipboardReadResult,
  type ClipboardService as CoreClipboardService,
  type RendererClipboardBoundary,
} from "@opentui/core"
import type { ClipboardContent, ClipboardService } from "./context/clipboard"

export type OwnedClipboardService = Required<ClipboardService> & Readonly<{ dispose(): Promise<void> }>

export function createTuiClipboard(renderer: RendererClipboardBoundary): OwnedClipboardService {
  const host = createHostClipboard()
  const wayland = process.env.WAYLAND_DISPLAY ? Bun.which("wl-copy") : null
  const paste = process.env.WAYLAND_DISPLAY ? Bun.which("wl-paste") : null
  return createClipboardAdapter(
    createClipboard({
      host:
        wayland || paste
          ? {
              ...host,
              async read(options): Promise<ClipboardReadResult> {
                const result = await host.read(options)
                if (result.status !== "unsupported" || !paste || options.selection === "primary") return result
                try {
                  const types = new TextDecoder()
                    .decode(await readWayland(paste, ["--list-types"], options.signal))
                    .trim()
                    .split(/\r?\n/)
                  const mime = options.preferredTypes.find((type) =>
                    types.some((offered) => offered.split(";")[0] === type),
                  )
                  if (!mime) return { status: "empty" }
                  const type = types.find((type) => type.split(";")[0] === mime)!
                  return {
                    status: "read",
                    representation: {
                      mimeType: mime,
                      bytes: await readWayland(paste, ["--no-newline", "--type", type], options.signal),
                    },
                  }
                } catch (error) {
                  return { status: "failed", error: error instanceof Error ? error : new Error(String(error)) }
                }
              },
              async writeText(text, options) {
                const result = await host.writeText(text, options)
                if (result.status !== "unsupported" || !wayland || options?.selection === "primary") return result
                try {
                  const process = Bun.spawn([wayland, "--type", "text/plain"], {
                    stdin: "pipe",
                    stdout: "ignore",
                    stderr: "pipe",
                  })
                  process.stdin.write(text)
                  process.stdin.end()
                  if ((await process.exited) === 0) return { status: "written" }
                  return { status: "failed", error: new Error(await new Response(process.stderr).text()) }
                } catch (error) {
                  return { status: "failed", error: error instanceof Error ? error : new Error(String(error)) }
                }
              },
            }
          : host,
      terminal: createRendererClipboardAdapter(renderer),
    }),
    !!wayland,
  )
}

async function readWayland(executable: string, args: string[], signal?: AbortSignal) {
  const child = Bun.spawn([executable, ...args], {
    stdin: "ignore",
    stdout: "pipe",
    stderr: "ignore",
    signal,
    timeout: 2000,
  })
  const chunks: Uint8Array[] = []
  let size = 0
  try {
    for await (const chunk of child.stdout) {
      size += chunk.length
      if (size > 8 * 1024 * 1024)
        throw new RangeError("Clipboard content exceeded configured read or image conversion limits")
      chunks.push(chunk)
    }
    const code = await child.exited
    if (signal?.aborted) throw signal.reason
    if (child.signalCode) throw new Error("Clipboard read timed out")
    if (code !== 0) throw new Error(`wl-paste exited with code ${code}`)
    return Buffer.concat(chunks, size)
  } finally {
    if (child.exitCode === null) child.kill()
    await child.exited
  }
}

export function createClipboardAdapter(
  clipboard: CoreClipboardService,
  allowRemoteHost = false,
): OwnedClipboardService {
  return {
    async read(): Promise<ClipboardContent | undefined> {
      const result = await clipboard.read({
        preferredTypes: ["image/png", "text/plain"],
        selection: "clipboard",
      })
      if (result.status !== "read") {
        if (result.status === "failed") throw result.error
        if (result.status === "timed-out") throw new Error("Clipboard read timed out")
        if (result.status === "unsupported") throw new Error("Clipboard read is not supported on this system")
        if (result.status === "limit-exceeded") {
          throw new RangeError("Clipboard content exceeded configured read or image conversion limits")
        }
        return undefined
      }

      if (result.representation.mimeType === "image/png") {
        return {
          data: Buffer.from(result.representation.bytes).toString("base64"),
          mime: result.representation.mimeType,
        }
      }
      if (result.representation.mimeType === "text/plain") {
        if (result.representation.bytes.length === 0) return undefined
        return {
          data: decodePasteBytes(result.representation.bytes),
          mime: result.representation.mimeType,
        }
      }
      throw new Error(`Unexpected clipboard MIME type: ${result.representation.mimeType}`)
    },
    async write(text) {
      // OpenTUI rejects NUL before any destination; host clipboard text cannot contain it.
      const result = await clipboard.writeText(text.replaceAll("\0", ""), {
        destination: "all-available",
        selection: "clipboard",
        ...(allowRemoteHost ? { allowRemoteHost: true } : {}),
      })
      if (result.host.status === "written" || result.terminal.status === "attempted") return
      if (result.host.status === "failed") throw result.host.error
      throw new Error(`Clipboard write failed (host: ${result.host.status}, terminal: ${result.terminal.status})`)
    },
    dispose() {
      return clipboard.dispose()
    },
  }
}
