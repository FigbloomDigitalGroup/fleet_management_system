"use client";

import { useEffect, useState } from "react";
import { FigbloomSettings, cachedFigbloomSettings, loadFigbloomSettings } from "../lib/figbloomPortal";

// The ERP portal's settings (lib/figbloomPortal.ts): the last ones seen at once (so the bar's space is there from the
// first paint), then the API's.
export function useFigbloomSettings(): FigbloomSettings | null {
  // the shell renders only in the browser (after the session check), so localStorage is there on the first render
  const [settings, setSettings] = useState<FigbloomSettings | null>(() => (typeof window === "undefined" ? null : cachedFigbloomSettings()));
  useEffect(() => {
    let cancelled = false;
    loadFigbloomSettings().then((s) => !cancelled && setSettings(s));
    return () => {
      cancelled = true;
    };
  }, []);
  return settings;
}
