/** A name with the part that matches the search in bold. */
export function HighlightedName({
  name,
  query,
}: {
  name: string
  query: string
}) {
  const start = query ? name.toLowerCase().indexOf(query.toLowerCase()) : -1

  if (start === -1) {
    return name
  }

  const end = start + query.length
  return (
    <>
      {name.slice(0, start)}
      <strong className="font-semibold">{name.slice(start, end)}</strong>
      {name.slice(end)}
    </>
  )
}
