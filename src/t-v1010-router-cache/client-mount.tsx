"use client";

import { useEffect, useState } from "react";

export function ClientMountId({ id }: { id: string }) {
  const [mountId, setMountId] = useState("ssr");
  useEffect(() => {
    setMountId(`m-${Math.random().toString(36).slice(2, 10)}`);
  }, []);
  return <span id={`mount-${id}`}>{mountId}</span>;
}
