import { createHash } from "node:crypto"
import type { DatabaseSync } from "node:sqlite"
import {
  ESTIMATE_BOUNDARY,
  packIdFor,
  packParts,
  packText,
  storeContextPack,
} from "../context/pack-store"
import type { ContextPack } from "../context/pack-store"
import { estimateTokens } from "../inference/budget"
import { plainContent } from "../inference/fence"

/**
 * The context pack of a request that is about no document: the legend and no member. Stored like
 * any pack, so the request's rejection log and sources name a real pack, and the same empty pack
 * always has the same id. With `store` false nothing is written.
 */
export async function emptyContextPack(
  db: DatabaseSync,
  charsPerToken: number,
  store = true
): Promise<ContextPack> {
  const blocks: ContextPack["blocks"] = []
  const packHash = createHash("sha256")
    .update(packText({ blocks }))
    .digest("hex")
  const pack: ContextPack = {
    id: packIdFor(packHash),
    blocks,
    members: [],
    tokenCount: estimateTokens(
      plainContent(packParts({ blocks }), ESTIMATE_BOUNDARY),
      charsPerToken
    ),
    droppedMembers: 0,
    packHash,
  }
  if (store) await storeContextPack(db, pack)
  return pack
}
