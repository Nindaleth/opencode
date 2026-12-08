import { expect, test } from "bun:test"
import { chmod, mkdtemp, rm } from "node:fs/promises"
import path from "node:path"
import {
  createClipboard,
  type ClipboardReadOptions,
  type ClipboardReadResult,
  type ClipboardService as CoreClipboardService,
  type ClipboardWriteOptions,
  type ClipboardWriteResult,
  type HostClipboardService,
} from "@opentui/core"
import { createClipboardAdapter } from "../src/clipboard"

function coreClipboard(options: {
  read?: ClipboardReadResult
  write?: ClipboardWriteResult
  onRead?: (input: ClipboardReadOptions) => void
  onWrite?: (text: string, input: ClipboardWriteOptions) => void
}): CoreClipboardService {
  return {
    async read(input) {
      options.onRead?.(input)
      return options.read ?? { status: "empty" }
    },
    async writeText(text, input) {
      options.onWrite?.(text, input)
      return (
        options.write ?? {
          host: { status: "written" },
          terminal: { status: "not-attempted", capability: "unknown" },
        }
      )
    },
    async clear() {
      return {
        host: { status: "cleared" },
        terminal: { status: "not-attempted", capability: "unknown" },
      }
    },
    async dispose() {},
  }
}

test("adapts OpenTUI image and text reads", async () => {
  const requests: ClipboardReadOptions[] = []
  const image = createClipboardAdapter(
    coreClipboard({
      read: {
        status: "read",
        representation: { mimeType: "image/png", bytes: new Uint8Array([0, 1, 2, 255]) },
      },
      onRead: (input) => requests.push(input),
    }),
  )
  const text = "line 1\r\n\t世界"
  const plain = createClipboardAdapter(
    coreClipboard({
      read: {
        status: "read",
        representation: { mimeType: "text/plain", bytes: new TextEncoder().encode(text) },
      },
    }),
  )

  expect(await image.read()).toEqual({ data: "AAEC/w==", mime: "image/png" })
  expect(await plain.read()).toEqual({ data: text, mime: "text/plain" })
  expect(requests).toEqual([{ preferredTypes: ["image/png", "text/plain"], selection: "clipboard" }])
})

test("uses all available routes but skips the process host remotely", async () => {
  const writes = { host: 0, terminal: 0 }
  const host: HostClipboardService = {
    maxWriteBytes: 8 * 1024 * 1024,
    async read() {
      return { status: "empty" }
    },
    async writeText() {
      writes.host++
      return { status: "written" }
    },
    async clear() {
      return { status: "cleared" }
    },
    async dispose() {},
  }
  const clipboard = createClipboardAdapter(
    createClipboard({
      host,
      terminal: {
        remote: true,
        writeText() {
          writes.terminal++
          return { status: "attempted", capability: "supported" }
        },
        clear() {
          return { status: "attempted", capability: "supported" }
        },
      },
    }),
  )

  expect(await clipboard.write("hello")).toBeUndefined()
  expect(writes).toEqual({ host: 0, terminal: 1 })
})

test("removes NUL characters before writing", async () => {
  const writes: string[] = []
  const clipboard = createClipboardAdapter(
    coreClipboard({
      onWrite: (text) => writes.push(text),
    }),
  )

  expect(await clipboard.write("before\0after")).toBeUndefined()
  expect(await clipboard.write("clean")).toBeUndefined()
  expect(writes).toEqual(["beforeafter", "clean"])
})

test("rejects only when no clipboard route accepted the write", async () => {
  const writes: [string, ClipboardWriteOptions][] = []
  const failure = new Error("native clipboard failed")
  const fallback = createClipboardAdapter(
    coreClipboard({
      write: {
        host: { status: "written" },
        terminal: { status: "local-failure", capability: "supported" },
      },
    }),
  )
  const clipboard = createClipboardAdapter(
    coreClipboard({
      write: {
        host: { status: "failed", error: failure },
        terminal: { status: "local-failure", capability: "supported" },
      },
      onWrite: (text, input) => writes.push([text, input]),
    }),
  )

  expect(await fallback.write("hello")).toBeUndefined()
  expect(await clipboard.write("hello").then(undefined, (error) => error)).toBe(failure)
  expect(writes).toEqual([["hello", { destination: "all-available", selection: "clipboard" }]])
})

test("rejects reads when no clipboard route is supported", async () => {
  const clipboard = createClipboardAdapter(coreClipboard({ read: { status: "unsupported" } }))

  await expect(clipboard.read()).rejects.toThrow("Clipboard read is not supported on this system")
})

test("Wayland clipboard was skipped for a container terminal without OSC 52", async () => {
  const directory = await mkdtemp("/tmp/opencode/clipboard-")
  try {
    await Bun.write(path.join(directory, "wl-copy"), '#!/bin/sh\ncat > "$OPENCODE_TEST_CLIPBOARD_FILE"\n')
    await chmod(path.join(directory, "wl-copy"), 0o755)
    const process = Bun.spawn(
      [
        "bun",
        "-e",
        `import { createTuiClipboard } from "./src/clipboard";
         const clipboard = createTuiClipboard({
           capabilities: { remote: true, osc52_support: "unknown" },
           copyToClipboardOSC52: () => true,
           clearClipboardOSC52: () => true,
         });
         await clipboard.write("selected while generating");
         await clipboard.dispose();`,
      ],
      {
        cwd: path.resolve(import.meta.dir, ".."),
        env: {
          ...Bun.env,
          WAYLAND_DISPLAY: "wayland-test",
          XDG_RUNTIME_DIR: directory,
          PATH: `${directory}:${Bun.env.PATH}`,
          OPENCODE_TEST_CLIPBOARD_FILE: path.join(directory, "selection"),
        },
        stdout: "pipe",
        stderr: "pipe",
      },
    )
    expect(await process.exited).toBe(0)
    expect(await Bun.file(path.join(directory, "selection")).text()).toBe("selected while generating")
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

test.each([
  ["text/plain", "line 1\n\tline 2\n\n"],
  ["text/plain;charset=utf-8", "utf-8 text\n"],
  ["image/png", "\x89PNG\r\n\x1a\n"],
])("pastes %s through Wayland when native reads are unsupported", async (mime, data) => {
  const directory = await mkdtemp("/tmp/opencode/clipboard-")
  try {
    await Bun.write(path.join(directory, "content"), Buffer.from(data, "latin1"))
    await Bun.write(
      path.join(directory, "wl-paste"),
      `#!/bin/sh
if [ "$1" = "--list-types" ]; then
  printf '%s\\n' "$OPENCODE_TEST_CLIPBOARD_TYPE"
  exit 0
fi
[ "$1" = "--no-newline" ] && [ "$2" = "--type" ] || exit 2
[ "$3" = "$OPENCODE_TEST_CLIPBOARD_TYPE" ] || exit 3
cat "$OPENCODE_TEST_CLIPBOARD_FILE"
`,
    )
    await chmod(path.join(directory, "wl-paste"), 0o755)
    const child = Bun.spawn(
      [
        "bun",
        "-e",
        `
      import { createTuiClipboard } from "./src/clipboard";
      const clipboard = createTuiClipboard({
        capabilities: { remote: true, osc52_support: "unknown" },
        copyToClipboardOSC52: () => true,
        clearClipboardOSC52: () => true,
      });
      try { console.log(JSON.stringify(await clipboard.read())); }
      finally { await clipboard.dispose(); }
    `,
      ],
      {
        cwd: path.resolve(import.meta.dir, ".."),
        env: {
          ...Bun.env,
          WAYLAND_DISPLAY: "wayland-test",
          XDG_RUNTIME_DIR: directory,
          PATH: `${directory}:${Bun.env.PATH}`,
          OPENCODE_TEST_CLIPBOARD_TYPE: mime,
          OPENCODE_TEST_CLIPBOARD_FILE: path.join(directory, "content"),
        },
        stdout: "pipe",
        stderr: "pipe",
      },
    )
    const output = await new Response(child.stdout).text()
    expect(await child.exited, await new Response(child.stderr).text()).toBe(0)
    expect(JSON.parse(output)).toEqual({
      mime: mime.split(";")[0],
      data: mime === "image/png" ? Buffer.from(data, "latin1").toString("base64") : data,
    })
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})
