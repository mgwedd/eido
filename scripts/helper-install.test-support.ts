// A made-up stack for the installer tests: its settings file, and the stack commands it was asked for.
import {
  parseStackSettings,
  type StackSettings,
} from "../infra/stack/settings.ts"
import type { StackHere } from "./helper-install.ts"

export function stackHere(
  options: {
    /** What stack.env says; no file when absent. */
    settings?: string
    env?: StackHere["env"]
    /** The exit codes of the stack commands, in order; 0 after them. */
    codes?: number[]
    /** The disk is full: stack.env cannot be written. */
    full?: boolean
  } = {}
) {
  const home = "/Users/o"
  const path = `${home}/Library/Application Support/eido-dev/stack.env`
  let text = options.settings
  const ran: string[] = []
  const codes = [...(options.codes ?? [])]
  const deps: StackHere = {
    home,
    platform: "darwin",
    env: options.env ?? {},
    files: {
      read: (file) => (file === path ? text : undefined),
      stat: (file) =>
        file === path && text !== undefined
          ? { isFile: true, mode: 0o100600, size: text.length }
          : undefined,
      replace: (file, next) => {
        if (file !== path) throw new Error(`wrote ${file}`)
        if (options.full === true) throw new Error("no space left")
        text = next
      },
      ensurePrivateDir: () => undefined,
    },
    stack: (args) => {
      ran.push(args.join(" "))
      return codes.shift() ?? 0
    },
  }
  return {
    deps,
    ran,
    saved: (): StackSettings =>
      text === undefined ? {} : parseStackSettings(text),
  }
}
