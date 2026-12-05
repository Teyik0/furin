// biome-ignore-all lint/suspicious/noUnusedExpressions: compile-time assertions.
import { expect, test } from "bun:test";
import type { ComponentType, ReactNode } from "react";
import { createCompositeComponent } from "../../src/rsc.tsx";

function assertCompositePropTypes() {
  // @ts-expect-error a data prop is a slot on the server, so `isAdmin` would always be truthy
  createCompositeComponent<{ isAdmin: boolean }>(({ isAdmin }) => (isAdmin ? "secret" : "public"));
  // @ts-expect-error string props are slots on the server too
  createCompositeComponent<{ title: string }>(() => null);
  // @ts-expect-error inferred props are checked as well
  createCompositeComponent(({ count }: { count: number }) => count);
  // @ts-expect-error only children may be a ReactNode
  createCompositeComponent<{ header: ReactNode }>(() => null);

  createCompositeComponent(() => null);
  createCompositeComponent<{
    children?: ReactNode;
    footer: (label: string) => ReactNode;
    Icon: ComponentType<{ size: number }>;
    renderItem?: (id: string, index: number) => ReactNode;
  }>(({ children, footer, Icon, renderItem }) => [
    children,
    footer("label"),
    <Icon key="icon" size={1} />,
    renderItem?.("a", 0),
  ]);
}

test("composite props accept only children and slots", () => {
  expect(assertCompositePropTypes).toBeFunction();
});
