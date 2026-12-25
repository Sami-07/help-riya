"use client";

import { useEffect } from "react";
import { saveTimeZone } from "@/lib/actions";

export function SaveTimeZone() {
  useEffect(() => {
    saveTimeZone(Intl.DateTimeFormat().resolvedOptions().timeZone).catch(
      (error: unknown) => {
        console.error("The time zone was not saved:", error);
      },
    );
  }, []);
  return null;
}
