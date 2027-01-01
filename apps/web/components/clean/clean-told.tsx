import { ProblemLine } from "@/components/trace-lines"

/** What a press came to. */
export interface Told {
  text: string
  /** It did not work. */
  failed?: boolean
}

export const NOTHING: Told = { text: "" }

export function ToldLine({ told }: { told: Told }) {
  return (
    <>
      <p role="status" className="text-sm empty:hidden">
        {told.failed === true ? "" : told.text}
      </p>
      {told.failed === true && <ProblemLine>{told.text}</ProblemLine>}
    </>
  )
}
