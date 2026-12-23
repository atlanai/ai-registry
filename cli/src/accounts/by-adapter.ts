import type { SignedInRegistry, SourceAdapter } from "#adapter/index.ts";
import { sanitizeName } from "#adapter/text.ts";
import { comparableLocation } from "#core/adapter/identity.ts";
import { adapterFor, adapterIds, loadAdapter } from "#core/adapter/load.ts";
import { expandLocation } from "#core/adapter/location.ts";
import type { Account } from "#core/config/model.ts";
import { RESERVED_KEYS } from "#core/fields.ts";
import type { Manifest, RegistrySource } from "#core/manifest/model.ts";

/** An adapter named in place of a registry, and the address it signs in at. */
export interface AdapterSignIn {
  adapter: SourceAdapter;
  location: string;
}

/** The installed adapter called `name`, when it signs in at an address of its own. */
export async function adapterSignIn(name: string): Promise<AdapterSignIn | undefined> {
  if (!(await adapterIds()).includes(name)) return undefined;
  const location = (await loadAdapter(name)).auth?.address;
  if (location === undefined) return undefined;
  return { adapter: await adapterFor(location, name), location };
}

/** What a sign-in that named only an adapter is declared as. */
export interface SignInDeclaration {
  alias: string;
  source: RegistrySource;
}

/**
 * The registry already declared for what was signed in to, whatever its name, since two would be
 * two accounts for one; otherwise a new one under the name the sign-in gave.
 */
export function declarationFor(
  { adapter, location }: AdapterSignIn,
  signedIn: SignedInRegistry | undefined,
  manifest: Manifest,
  accounts: readonly Account[],
): SignInDeclaration {
  const config = signedIn?.config ?? {};
  const source: RegistrySource = { location, adapter: adapter.id, config: { ...config } };
  const same = Object.entries(manifest.registries).filter(([, held]) => isSame(held, source));
  const signed = same.find(([alias]) => accounts.some(({ registry }) => registry === alias));
  const held = signed ?? same[0];
  if (held !== undefined) return { alias: held[0], source: held[1] };
  return { alias: freeName(signedIn?.name ?? adapter.id, manifest), source };
}

/** A held registry may set more, such as a channel, but never less than the sign-in names. */
function isSame(held: RegistrySource, source: RegistrySource): boolean {
  const theirs = comparableLocation(expandLocation(held.location, process.cwd()));
  if (theirs !== comparableLocation(source.location)) return false;
  const named = Object.entries(source.config);
  if (named.length === 0) return Object.keys(held.config).length === 0;
  return named.every(([key, value]) => held.config[key] === value);
}

/** The registry's own spelling where a manifest takes it; two that share a folder cannot both be. */
function freeName(wanted: string, manifest: Manifest): string {
  const name = /^[a-z0-9]([a-z0-9-]{0,62}[a-z0-9])?$/i.test(wanted) ? wanted : sanitizeName(wanted);
  const taken = new Set([...RESERVED_KEYS, ...Object.keys(manifest.registries)].map(sanitizeName));
  if (!taken.has(sanitizeName(name))) return name;
  for (let next = 2; ; next += 1) {
    if (!taken.has(sanitizeName(`${name}-${next}`))) return `${name}-${next}`;
  }
}
