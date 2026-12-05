import { defineRootRoute } from "@teyik0/furin";

export const route = defineRootRoute().layout(({ children }) => <main>{children}</main>);
