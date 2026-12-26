/** A name with the part that matches the search in bold. */
export function HighlightedName({
  name,
  query,
}: {
  name: string
  query: string
}) {
  // Matched in the name itself: lowercasing a copy can change its length, and
  // the offsets would no longer fit the original.
  const literal = query.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
  const match = query ? new RegExp(literal, "iu").exec(name) : null

  if (!match) {
    return name
  }

  const start = match.index
  const end = start + match[0].length
  return (
    <>
      {name.slice(0, start)}
      <strong className="font-semibold">{name.slice(start, end)}</strong>
      {name.slice(end)}
    </>
  )
}
