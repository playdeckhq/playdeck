import { redirect } from "next/navigation";

/** Published pages moved into Settings. The old address still opens them. */
export default function PagesMoved() {
  redirect("/dashboard/settings/pages");
}
