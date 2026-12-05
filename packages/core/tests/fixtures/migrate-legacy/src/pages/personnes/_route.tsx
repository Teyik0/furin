import { defineRoute } from "@teyik0/furin";

export const route = defineRoute("/personnes/_route").layout(({ children }) => <>{children}</>);
