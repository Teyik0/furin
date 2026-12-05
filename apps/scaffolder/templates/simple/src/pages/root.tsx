import {
  defineRootRoute,
  type ErrorProps,
  HeadContent,
  type NotFoundProps,
  Scripts,
} from "@teyik0/furin";
import { Link } from "@teyik0/furin/link";
import "./globals.css";

function AppError({ error, reset }: ErrorProps) {
  return (
    <section className="w-full space-y-4" role="alert">
      <h1 className="font-semibold text-4xl text-white tracking-tight">Something went wrong</h1>
      <p className="text-lg text-slate-300">{error.message}</p>
      <p className="font-mono text-slate-400 text-sm">Error ID: {error.digest}</p>
      <button
        className="rounded-full border border-white/10 bg-white/10 px-4 py-2 font-medium text-white"
        onClick={reset}
        type="button"
      >
        Try again
      </button>
    </section>
  );
}

function AppNotFound({ error }: NotFoundProps) {
  return (
    <section className="w-full space-y-4">
      <h1 className="font-semibold text-4xl text-white tracking-tight">Page not found</h1>
      <p className="text-lg text-slate-300">
        {error.message ?? "The page you are looking for does not exist."}
      </p>
      <Link className="font-medium text-cyan-200 underline" to="/">
        Back to home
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
        <main className="mx-auto flex min-h-screen max-w-4xl items-center px-6 py-16">
          {children}
        </main>
        <Scripts />
      </body>
    </html>
  ));
