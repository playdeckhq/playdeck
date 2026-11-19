import { redirect } from "next/navigation";

/**
 * The app connections moved to the Vault. Links saved under the old address still arrive, and
 * the query string comes along: a sign-in that started before the move ends here with its result.
 */
export default async function AccountsMoved({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const query = new URLSearchParams();
  for (const [key, value] of Object.entries(await searchParams)) {
    for (const item of Array.isArray(value) ? value : value === undefined ? [] : [value]) query.append(key, item);
  }
  const suffix = query.size > 0 ? `?${query.toString()}` : "";
  redirect(`/dashboard/vault${suffix}`);
}
