"use client";

import { useEffect } from "react";
import { useRouter } from "next/navigation";

/** /dashboard/settings → defaults to the You tab. */
export default function SettingsRoot() {
  const router = useRouter();
  useEffect(() => {
    router.replace("/dashboard/settings/you");
  }, [router]);
  return null;
}
