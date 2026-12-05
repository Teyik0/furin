/**
 * Creates the Vercel adapter in a process where `@vercel/functions` is not
 * installed, and prints the error a user would see.
 */
const { resolveSync } = Bun;
// Bun 1.4.4 does not run a plugin's onResolve for a package that resolves.
Bun.resolveSync = (specifier, from) => {
  if (specifier === "@vercel/functions") {
    throw new Error(`Cannot find package '${specifier}'`);
  }
  return resolveSync(specifier, from);
};

const { vercel } = await import("../../../src/adapter/vercel.ts");
try {
  vercel({});
} catch (error) {
  console.log(error instanceof Error ? error.message : String(error));
}
