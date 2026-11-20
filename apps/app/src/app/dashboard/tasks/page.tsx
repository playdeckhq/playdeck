import { redirect } from "next/navigation";

/** The meetings a persona is arranging are the Calendar. This older list of the same meetings had no way in. */
export default function TasksMoved() {
  redirect("/dashboard/meetings");
}
