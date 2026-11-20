import { redirect } from "next/navigation";

/** Using the persona from other AI apps moved into Settings. The old address still opens it. */
export default function ConnectMoved() {
  redirect("/dashboard/settings/apps");
}
