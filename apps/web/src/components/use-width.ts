'use client';
import { type RefObject, useEffect, useRef, useState } from 'react';

/** Measures a container's width so SVG charts render at true pixel size (no stretched text). */
export const useWidth = <T extends HTMLElement>(initial = 640): [RefObject<T | null>, number] => {
  const ref = useRef<T>(null);
  const [width, setWidth] = useState(initial);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const ro = new ResizeObserver(([entry]) => {
      if (entry) setWidth(Math.max(280, Math.floor(entry.contentRect.width)));
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  return [ref, width];
};
