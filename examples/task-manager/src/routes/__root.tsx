import {
  defineRootRoute,
  type ErrorProps,
  HeadContent,
  type NotFoundProps,
  Scripts,
} from "@teyik0/furin";
import { Link } from "@teyik0/furin/link";
import "./globals.css";

const ACTION_CLASS =
  "inline-flex items-center gap-2 rounded-xl bg-violet-600 px-5 py-3 font-semibold text-sm text-white transition-colors hover:bg-violet-500";

function AppError({ error, reset }: ErrorProps) {
  return (
    <section className="mx-auto max-w-5xl space-y-4 px-6 py-14" role="alert">
      <h1 className="font-semibold text-4xl tracking-tight">Something went wrong</h1>
      <p className="text-zinc-400">{error.message}</p>
      <p className="font-mono text-xs text-zinc-500">Error ID: {error.digest}</p>
      <button className={ACTION_CLASS} onClick={reset} type="button">
        Try again
      </button>
    </section>
  );
}

function AppNotFound({ error }: NotFoundProps) {
  return (
    <section className="mx-auto max-w-5xl space-y-4 px-6 py-14">
      <h1 className="font-semibold text-4xl tracking-tight">Page not found</h1>
      <p className="text-zinc-400">{error.message ?? "This page does not exist."}</p>
      <Link className={ACTION_CLASS} to="/">
        Back to boards
      </Link>
    </section>
  );
}

export const route = defineRootRoute()
  .config({ mode: "ssr" })
  .error(AppError)
  .notFound(AppNotFound)
  .layout(({ children }) => (
    <html lang="en">
      <head>
        <HeadContent />
      </head>
      <body>
        <div className="min-h-screen">{children}</div>
        <Scripts />
      </body>
    </html>
  ));
