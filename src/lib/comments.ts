export type Comment = { rect: [number, number, number, number]; text: string; drawn: boolean };

// The comments of a page, each with its replies and the replies to those. pdf.js annotations are untyped.
export function commentsOf(annotations: any[]): Comment[] {
  const notes = annotations.filter((a) => a.subtype === "Text");
  const replies = new Map<string, any[]>();
  for (const a of notes) if (a.inReplyTo) replies.set(a.inReplyTo, [...(replies.get(a.inReplyTo) ?? []), a]);
  return notes
    .filter((a) => !a.inReplyTo)
    .map((a) => {
      const thread = [a];
      for (let i = 0; i < thread.length; i++) thread.splice(i + 1, 0, ...(replies.get(thread[i].id) ?? []));
      const said = thread.filter((x) => x.contentsObj?.str.trim()).map((x) => [x.titleObj?.str, x.contentsObj.str.trim()].filter(Boolean).join("\n"));
      return { rect: a.rect, drawn: a.hasAppearance, text: said.join("\n\n") };
    })
    .filter((c) => c.text);
}
