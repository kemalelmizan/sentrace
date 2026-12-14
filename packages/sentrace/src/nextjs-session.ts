"use client";
import { useEffect } from "react";
import { setUserFromSession } from "./nextjs-client.ts";
import type { SessionLike } from "./nextjs-shared.ts";

export interface SentraceSessionProps {
  session: SessionLike | null | undefined;
}

export function SentraceSession(props: SentraceSessionProps): null {
  const session = props ? props.session : undefined;
  useEffect(() => {
    setUserFromSession(session);
  }, [session]);
  return null;
}
