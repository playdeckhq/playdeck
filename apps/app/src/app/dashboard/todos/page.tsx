import { redirect } from "next/navigation";

/** The to-do list is the second view of Needs you. The old address still opens it. */
export default function TodosMoved() {
  redirect("/dashboard/inbox?view=todos");
}
