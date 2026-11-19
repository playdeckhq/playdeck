import { redirect } from "next/navigation";

/** The product is not open yet, and the terms it will come with are not written. Until then the website's terms are the only ones there are, and they say so. */
export default function TermsMoved() {
  redirect("https://www.playdeck.co/terms");
}
