// @vitest-environment happy-dom
import { act } from "react"
import { afterEach, expect, test } from "vitest"
import { cleanup, mount, slots } from "../test-utils"
import { Bubble, BubbleContent, BubbleGroup, BubbleReactions } from "./bubble"
import { HoverCard, HoverCardContent, HoverCardTrigger } from "./hover-card"
import {
  Item,
  ItemActions,
  ItemContent,
  ItemDescription,
  ItemFooter,
  ItemGroup,
  ItemHeader,
  ItemMedia,
  ItemSeparator,
  ItemTitle,
} from "./item"
import { Marker, MarkerContent, MarkerIcon } from "./marker"
import {
  Message,
  MessageAvatar,
  MessageContent,
  MessageFooter,
  MessageGroup,
  MessageHeader,
} from "./message"
import {
  MessageScroller,
  MessageScrollerButton,
  MessageScrollerContent,
  MessageScrollerItem,
  MessageScrollerProvider,
  MessageScrollerViewport,
} from "./message-scroller"
import {
  Trace,
  TraceCollapsible,
  TraceCollapsibleContent,
  TraceCollapsibleTrigger,
  TraceDescription,
  TraceIcon,
  TraceLine,
  TraceTitle,
} from "./trace"

afterEach(cleanup)

const slot = (name: string) => document.querySelector(`[data-slot="${name}"]`)

test("a message sits on its sender's side, and starts on the other person's", () => {
  mount(
    <MessageGroup>
      <Message align="end">
        <MessageContent>
          <Bubble align="end" variant="muted">
            <BubbleContent>Mine</BubbleContent>
          </Bubble>
        </MessageContent>
      </Message>
      <Message>
        <MessageAvatar>E</MessageAvatar>
        <MessageContent>
          <MessageHeader>Eido</MessageHeader>
          Theirs
          <MessageFooter>Now</MessageFooter>
        </MessageContent>
      </Message>
    </MessageGroup>
  )
  expect(
    [...document.querySelectorAll('[data-slot="message"]')].map((el) =>
      el.getAttribute("data-align")
    )
  ).toEqual(["end", "start"])
  expect(slot("bubble")?.getAttribute("data-variant")).toBe("muted")
})

test("a bubble can be the control it wraps, and carries its reactions on the side asked for", () => {
  mount(
    <BubbleGroup>
      <Bubble>
        <BubbleContent render={<button type="button" />}>Open</BubbleContent>
        <BubbleReactions side="top" align="start">
          👍
        </BubbleReactions>
      </Bubble>
    </BubbleGroup>
  )
  expect(slot("bubble-content")?.tagName).toBe("BUTTON")
  expect(slot("bubble-reactions")?.getAttribute("data-side")).toBe("top")
  expect(slot("bubble-reactions")?.getAttribute("data-align")).toBe("start")
})

test("a collapsible trace line shows and hides its detail from a real button", () => {
  mount(
    <Trace>
      <TraceCollapsible defaultOpen>
        <TraceCollapsibleTrigger>
          <TraceLine status="error">
            <TraceIcon>x</TraceIcon>
            <TraceTitle>Failed to read</TraceTitle>
            <TraceDescription>2s</TraceDescription>
          </TraceLine>
        </TraceCollapsibleTrigger>
        <TraceCollapsibleContent>The detail</TraceCollapsibleContent>
      </TraceCollapsible>
    </Trace>
  )
  const trigger = document.querySelector("button")
  expect(trigger?.getAttribute("aria-expanded")).toBe("true")
  expect(document.body.textContent).toContain("The detail")
  expect(slot("trace-line")?.getAttribute("data-status")).toBe("error")
  act(() => trigger?.click())
  expect(trigger?.getAttribute("aria-expanded")).toBe("false")
  expect(document.body.textContent).not.toContain("The detail")
})

test("an item renders as the link it is given, with its parts inside it", () => {
  mount(
    <ItemGroup>
      <Item variant="outline" size="sm" render={<a href="/ask" />}>
        <ItemHeader>Header</ItemHeader>
        <ItemMedia variant="icon">i</ItemMedia>
        <ItemContent>
          <ItemTitle>Title</ItemTitle>
          <ItemDescription>Description</ItemDescription>
        </ItemContent>
        <ItemActions>Go</ItemActions>
        <ItemFooter>Footer</ItemFooter>
      </Item>
      <ItemSeparator />
    </ItemGroup>
  )
  const link = document.querySelector('[role="list"] > a[href="/ask"]')
  expect(link?.getAttribute("data-slot")).toBe("item")
  expect(link?.textContent).toBe("HeaderiTitleDescriptionGoFooter")
})

test("a marker keeps its icon out of the accessible text and can be another element", () => {
  mount(
    <Marker variant="separator" render={<section />}>
      <MarkerIcon>*</MarkerIcon>
      <MarkerContent>Summary</MarkerContent>
    </Marker>
  )
  expect(slot("marker")?.tagName).toBe("SECTION")
  expect(slot("marker-icon")?.getAttribute("aria-hidden")).toBe("true")
})

test("an open hover card names its slot and shows its content outside the sentence", () => {
  const container = mount(
    <HoverCard defaultOpen>
      <HoverCardTrigger render={<button type="button" />}>M1</HoverCardTrigger>
      <HoverCardContent>Invoice</HoverCardContent>
    </HoverCard>
  )
  expect(slot("hover-card-content")?.textContent).toBe("Invoice")
  expect(container.textContent).toBe("M1")
})

test("the scroller is a focusable region around a log, with buttons for both ends", () => {
  mount(
    <MessageScrollerProvider autoScroll>
      <MessageScroller>
        <MessageScrollerViewport>
          <MessageScrollerContent aria-label="Conversation">
            <MessageScrollerItem messageId="q1" scrollAnchor>
              First
            </MessageScrollerItem>
          </MessageScrollerContent>
        </MessageScrollerViewport>
        <MessageScrollerButton direction="start" />
        <MessageScrollerButton />
      </MessageScroller>
    </MessageScrollerProvider>
  )
  expect(slot("message-scroller-viewport")?.getAttribute("tabindex")).toBe("0")
  expect(
    document.querySelector('[role="log"][aria-label="Conversation"]')
      ?.textContent
  ).toBe("First")
  expect(
    [...document.querySelectorAll("button")].map((b) => b.textContent)
  ).toEqual(["Scroll to start", "Scroll to end"])
  expect([...slots()]).toContain("message-scroller-item")
})
