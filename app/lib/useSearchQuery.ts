import { useEffect, useRef, useState } from "react";
import { useSearchParams } from "react-router";

/**
 * Text for a search box that is mirrored into a URL param.
 *
 * The box owns its value so typing is never held up by navigation; the URL
 * catches up once typing pauses (replacing history, not pushing). If the URL
 * changes from elsewhere — back/forward, a "Clear filters" button — the box
 * follows it.
 */
export function useSearchQuery(key = "q", delay = 250) {
  const [searchParams, setSearchParams] = useSearchParams();
  const urlValue = searchParams.get(key) ?? "";
  const [value, setValue] = useState(urlValue);
  // Last value this hook wrote to (or read from) the URL
  const synced = useRef(urlValue);

  useEffect(() => {
    if (urlValue !== synced.current) {
      synced.current = urlValue;
      setValue(urlValue);
    }
  }, [urlValue]);

  useEffect(() => {
    if (value === synced.current) return;
    const timer = setTimeout(() => {
      synced.current = value;
      setSearchParams(
        (prev) => {
          const next = new URLSearchParams(prev);
          if (value) next.set(key, value);
          else next.delete(key);
          return next;
        },
        { replace: true, preventScrollReset: true },
      );
    }, delay);
    return () => clearTimeout(timer);
  }, [value, key, delay, setSearchParams]);

  return [value, setValue] as const;
}
