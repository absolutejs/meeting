/**
 * Tiny hand-rolled event emitter — a map of listeners per event plus a fan-out
 * `emit`. Deliberately not Node's `EventEmitter`: this runs in the browser too,
 * keeps zero deps, and stays fully typed against an event map (no `any`, no
 * `as never`). Used by the meeting core and the buffer source, and the shape the
 * platform adapters mirror.
 *
 * Construct with the exhaustive list of event names so each map exists up front;
 * the mapped type then guarantees `on`/`emit` are exhaustive over the map.
 */

export type Listener<T> = (payload: T) => void | Promise<void>;

// Use the runtime hook when available without importing a Node module into
// browser bundles. Capture at subscription, never from the transport callback.
const asyncHooks: typeof import("node:async_hooks") | undefined =
  typeof process === "undefined"
    ? undefined
    : process.getBuiltinModule?.("node:async_hooks");

export type Emitter<EventMap> = {
  on: <K extends keyof EventMap>(
    event: K,
    handler: Listener<EventMap[K]>,
  ) => () => void;
  emit: <K extends keyof EventMap>(event: K, payload: EventMap[K]) => void;
  has: (event: keyof EventMap) => boolean;
};

/**
 * A listener that throws or rejects never stops the others or whoever emitted.
 * Its error goes to `onError`; without one it is logged.
 */
export const createEmitter = <EventMap>(
  events: readonly (keyof EventMap)[],
  onError: (event: keyof EventMap, error: unknown) => void = (event, error) =>
    console.error(`A listener for "${String(event)}" failed:`, error),
  onHandled?: (event: keyof EventMap) => void,
): Emitter<EventMap> => {
  const listeners = {} as {
    [K in keyof EventMap]: Map<Listener<EventMap[K]>, Listener<EventMap[K]>>;
  };
  for (const event of events) {
    listeners[event] = new Map();
  }

  return {
    emit: (event, payload) => {
      for (const handler of listeners[event].values()) {
        try {
          const handled = handler(payload);
          if (handled instanceof Promise)
            void handled.then(
              () => onHandled?.(event),
              (error) => onError(event, error),
            );
          else onHandled?.(event);
        } catch (error) {
          onError(event, error);
        }
      }
    },
    has: (event) => listeners[event].size > 0,
    on: (event, handler) => {
      if (!listeners[event].has(handler)) {
        listeners[event].set(
          handler,
          asyncHooks?.AsyncResource.bind(handler) ?? handler,
        );
      }

      return () => {
        listeners[event].delete(handler);
      };
    },
  };
};
