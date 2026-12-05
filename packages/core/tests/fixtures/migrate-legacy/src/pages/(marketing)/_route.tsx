import { defineRoute } from "@teyik0/furin";

export const route = defineRoute("/(marketing)/_route").layout(({ children }) => <>{children}</>);
