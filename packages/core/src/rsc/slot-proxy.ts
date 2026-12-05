import { createElement, type ReactNode } from "react";
import { isProductionBuild } from "../shared/production-build.ts";
import { SLOT_MARKER } from "./symbols.ts";

// `never` parameters: comparing a slot's own props could make a typed route circular.
type CompositeSlot = ((...args: never) => unknown) | (abstract new (...args: never) => unknown);

/**
 * On the server every composite prop is a slot the client fills in, so a data
 * prop would be a function there (`isAdmin` always truthy). Only `children`
 * and render functions or components are accepted.
 */
export type CompositeProps<TProps> = {
  [K in keyof TProps]: K extends "children"
    ? ReactNode
    : Exclude<TProps[K], undefined> extends CompositeSlot
      ? TProps[K]
      : "Composite props are slots rendered on the client: pass data through the loader instead";
};

/**
 * Props handed to a composite component on the server: `children` and every
 * render prop become slot markers that the client fills in after decoding.
 */
export function createSlotProxy<TProps extends object>(): TProps {
  const cache = new Map<string, (...args: unknown[]) => ReactNode>();
  return new Proxy({} as TProps, {
    get(_target, property) {
      if (property === "then" || typeof property !== "string") {
        return;
      }
      if (property === "children") {
        return createElement(SLOT_MARKER, { args: [], name: property });
      }
      let slot = cache.get(property);
      if (slot === undefined) {
        slot = (...args: unknown[]) => createElement(SLOT_MARKER, { args, name: property });
        if (!isProductionBuild()) {
          // A truthiness check cannot be trapped, but string and number reads can.
          Object.defineProperty(slot, Symbol.toPrimitive, {
            value: () => {
              throw new TypeError(
                `[furin/rsc] Composite prop "${property}" is a slot rendered on the client, not data. Pass data through the loader instead.`
              );
            },
          });
        }
        cache.set(property, slot);
      }
      return slot;
    },
  });
}
