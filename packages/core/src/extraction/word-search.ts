// What `extractions.model` holds for a document that no model was shown: which word search looked
// through it (`signs.ts`), or set it aside as mail the owner sent.

/** The search as it is now. */
export const WORD_SEARCH = "word-search-2"

/**
 * The first search, which knew few wordings. The backfill has the recent documents it passed over
 * looked through once more; their next row names another reader, so it is once only.
 */
export const FIRST_WORD_SEARCH = "none"

/** SQL for whether extraction row `e` says only that the first search passed its document over. */
export const PASSED_OVER_BY_FIRST_SEARCH = `(e.status = 'processed_empty' AND e.model = '${FIRST_WORD_SEARCH}')`
