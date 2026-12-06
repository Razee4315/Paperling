import { useState, useEffect, useRef, type Dispatch, type SetStateAction } from "react";

/**
 * useState whose value is loaded once from a persistence getter and written back
 * via a setter whenever it changes. Collapses the repeated
 *   const [x, setX] = useState(() => getX());
 *   useEffect(() => { persistX(x); }, [x]);
 * pattern into a single declaration.
 *
 * `load` runs once (state initializer). `persist` runs only when `value`
 * actually changes (skipping the redundant initial-mount writeback, including
 * under React StrictMode double-mounts). `persist` is expected to be a stable
 * module-level function.
 */
export function usePersistedState<T>(
  load: () => T,
  persist: (value: T) => void
): [T, Dispatch<SetStateAction<T>>] {
  const [value, setValue] = useState<T>(load);
  const lastPersistedRef = useRef<T>(value);
  useEffect(() => {
    if (Object.is(lastPersistedRef.current, value)) return;
    lastPersistedRef.current = value;
    persist(value);
  }, [value, persist]);
  return [value, setValue];
}
