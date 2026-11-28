import { sourceLabel } from "@/lib/learned";

const DAY = new Intl.DateTimeFormat(undefined, { day: "numeric", month: "short" });

/** "21 Nov", or "" for a time that does not parse. */
export function dayOf(iso: string | null | undefined): string {
  if (!iso) return "";
  const when = new Date(iso);
  return Number.isNaN(when.getTime()) ? "" : DAY.format(when);
}

/** Where a fact came from: the owner's own words when they are known, and who said it when. */
export default function FactSource({
  source,
  excerpt,
  at,
}: {
  source: string;
  excerpt: string | null;
  at: string | null;
}) {
  const day = dayOf(at);
  return (
    <figure className="lrn-source">
      {excerpt && <blockquote>&ldquo;{excerpt}&rdquo;</blockquote>}
      <figcaption>
        {sourceLabel(source)}
        {day && (
          <>
            , <time dateTime={at ?? undefined}>{day}</time>
          </>
        )}
      </figcaption>
    </figure>
  );
}
