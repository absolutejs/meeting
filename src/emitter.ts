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
};

export const createEmitter = <EventMap>(
  events: readonly (keyof EventMap)[],
): Emitter<EventMap> => {
  const listeners = {} as {
    [K in keyof EventMap]: Map<Listener<EventMap[K]>, Listener<EventMap[K]>>;
  };
  for (const event of events) {
    listeners[event] = new Map();
  }

  return {
    emit: (event, payload) => {
      for (const handler of listeners[event].values()) void handler(payload);
    },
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
