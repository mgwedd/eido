"use client"

import * as React from "react"
import type { GateCleanDetail } from "@eido/schemas"
import { cn } from "@eido/ui/lib/utils"
import type { TextNode } from "@/lib/clean/text"

type Shared = {
  text: string
  letters: string
  hides: (detail: GateCleanDetail) => boolean
  onTap: (detail: GateCleanDetail) => void
}

/** Plain words, each its own element so it can glide to its new place. */
const Words = React.memo(function Words({
  text,
  from,
  to,
}: {
  text: string
  from: number
  to: number
}) {
  return [...text.slice(from, to).matchAll(/\s+|\S+/gu)].map((match) => {
    const at = from + match.index
    return /^\s/u.test(match[0]) ? (
      match[0]
    ) : (
      <span key={at} data-at={at} className="inline-block">
        {match[0]}
      </span>
    )
  })
})

const CHIP =
  "rounded-md px-1 text-left align-baseline outline-none focus-visible:ring-3 focus-visible:ring-ring/50"

function StandIn({
  detail,
  letters,
  onTap,
}: Pick<Shared, "letters" | "onTap"> & { detail: GateCleanDetail }) {
  if (detail.kind === "secret")
    return (
      <span className="rounded-md bg-muted px-1 text-muted-foreground">
        password removed
      </span>
    )
  return (
    <button
      type="button"
      aria-pressed={true}
      aria-label={`${detail.type}, hidden. Show ${detail.value}`}
      onClick={() => {
        onTap(detail)
      }}
      className={cn(
        CHIP,
        "bg-primary text-primary-foreground motion-safe:animate-in motion-safe:zoom-in-90"
      )}
    >
      {detail.type}{" "}
      <span className="text-xs opacity-70">
        {letters}
        {detail.n}
      </span>
    </button>
  )
}

function Node({ node, ...shared }: Shared & { node: TextNode }) {
  const { text, letters, hides, onTap } = shared
  if (node.kind === "plain")
    return <Words text={text} from={node.from} to={node.to} />
  const { detail } = node
  if (hides(detail))
    return <StandIn detail={detail} letters={letters} onTap={onTap} />
  if (node.kind === "sentence")
    return (
      <span data-detail={detail.n}>
        <Nodes nodes={node.inside} {...shared} />
      </span>
    )
  return (
    <button
      type="button"
      data-detail={detail.n}
      aria-pressed={false}
      aria-label={`${detail.value}. Hide it`}
      onClick={() => {
        onTap(detail)
      }}
      className={cn(
        CHIP,
        "-mx-1 whitespace-pre-wrap underline decoration-muted-foreground/50 decoration-dotted underline-offset-4 hover:bg-muted"
      )}
    >
      {text.slice(node.from, node.to)}
    </button>
  )
}

function Nodes({ nodes, ...shared }: Shared & { nodes: readonly TextNode[] }) {
  return nodes.map((node) => <Node key={node.from} node={node} {...shared} />)
}

/** The owner's text with every detail in it a tap away from hidden or shown. */
export function CleanText({
  nodes,
  onWord,
  ...shared
}: Shared & {
  nodes: readonly TextNode[]
  /** A plain word was tapped, at this place in the text. */
  onWord: (at: number) => void
}) {
  return (
    <div
      // A pointer shortcut only. The field below hides any word from the keyboard.
      onClick={(event) => {
        const at =
          event.target instanceof Element
            ? event.target.closest("[data-at]")?.getAttribute("data-at")
            : undefined
        if (
          typeof at === "string" &&
          window.getSelection()?.isCollapsed !== false
        )
          onWord(Number(at))
      }}
      className="max-h-96 overflow-y-auto text-base leading-7 break-words whitespace-pre-wrap md:text-sm md:leading-7"
    >
      <Nodes nodes={nodes} {...shared} />
    </div>
  )
}
