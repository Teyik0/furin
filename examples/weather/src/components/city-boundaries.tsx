import type { ErrorProps, NotFoundProps } from "@teyik0/furin";
import { Link } from "@teyik0/furin/link";

/** `.notFound()` of a city page: the city has no forecast. */
export function CityNotFound({ error }: NotFoundProps) {
  return (
    <section className="space-y-4 rounded-2xl border border-white/10 bg-white/5 p-8">
      <h1 className="font-semibold text-3xl text-white tracking-tight">City not found</h1>
      <p className="text-zinc-300">{error.message}</p>
      <Link className="font-medium text-cyan-300 underline" to="/">
        Back to Paris
      </Link>
    </section>
  );
}

/** `.error()` of a city page: Open-Meteo failed. `reset()` runs the loader again. */
export function CityError({ error, reset }: ErrorProps) {
  return (
    <section className="space-y-4 rounded-2xl border border-white/10 bg-white/5 p-8" role="alert">
      <h1 className="font-semibold text-3xl text-white tracking-tight">Forecast unavailable</h1>
      <p className="text-zinc-300">{error.message}</p>
      <p className="font-mono text-sm text-zinc-500">Error ID: {error.digest}</p>
      <button
        className="rounded-xl bg-cyan-500 px-5 py-2.5 font-medium text-sm text-white hover:bg-cyan-400"
        onClick={reset}
        type="button"
      >
        Try again
      </button>
    </section>
  );
}

/** `.pending()` of a city page: shown during a client navigation that waits on Open-Meteo. */
export function CityPending() {
  return (
    <div aria-busy="true" className="space-y-8">
      <p className="text-zinc-400">Loading the forecast…</p>
      <div className="h-48 animate-pulse rounded-2xl border border-white/10 bg-white/5" />
      <div className="h-32 animate-pulse rounded-2xl border border-white/10 bg-white/5" />
    </div>
  );
}
