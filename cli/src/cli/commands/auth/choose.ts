import { list, withoutCredentials } from "#adapter/text.ts";
import type { CommandContext } from "#cli/commands/command.ts";
import { needsInput } from "#cli/options/parse.ts";
import { defaultIo } from "#cli/prompt/ask.ts";
import { interaction, interactive } from "#cli/prompt/interaction.ts";
import { canceled } from "#cli/prompt/model.ts";
import { select } from "#cli/prompt/select.ts";
import { adapterFor, declaredLayout, loadAdapters } from "#core/adapter/load.ts";
import { expandLocation } from "#core/adapter/location.ts";
import { readManifest } from "#core/manifest/repository.ts";
import { roots } from "#core/store/paths.ts";

interface Place {
  /** A registry's name, or an adapter's id. */
  name: string;
  label: string;
  hint: string;
}

/**
 * Where an `auth login` that names nothing signs in: the only place there is, or the one picked.
 * With `--address` or `--adapter` only a name is missing, so there is nothing to pick.
 */
export async function chooseSignIn(
  context: CommandContext,
  pointed: boolean,
): Promise<string | undefined> {
  const places = pointed ? [] : await signInPlaces(context.cwd);
  const only = places[0];
  if (only !== undefined && places.length === 1) return only.name;
  const step = interaction(context.printer, defaultIo(), false);
  if (places.length === 0 || !interactive(step)) {
    throw needsInput(
      "auth login",
      "a registry name",
      places.length === 0
        ? "Name the registry: `aireg auth login <registry>`, and pass `--address <address>` for one you have not declared."
        : `Name ${list(
            places.map(({ name }) => name),
            "or",
          )}, such as \`aireg auth login ${only?.name}\`.`,
    );
  }
  const picked = await select(
    {
      message: "Where do you want to sign in?",
      style: context.printer.errStyle,
      options: places.map(({ name, label, hint }) => ({ value: name, label, hint })),
    },
    step.io,
  );
  return canceled(picked) ? undefined : picked;
}

async function signInPlaces(cwd: string): Promise<Place[]> {
  const { registries } = await readManifest(roots("user", cwd).manifest);
  const declared = await Promise.all(
    Object.entries(registries).map(async ([name, source]): Promise<Place | undefined> => {
      const location = expandLocation(source.location, cwd);
      // One that cannot be read now is left out here, and says why when it is named.
      const adapter = await adapterFor(
        location,
        source.adapter,
        declaredLayout(source.config),
      ).catch(() => undefined);
      if (adapter?.auth?.login === undefined) return undefined;
      return { name, label: name, hint: withoutCredentials(location) };
    }),
  );
  const { loaded } = await loadAdapters();
  const adapters = loaded.flatMap(({ id, displayName, auth }): Place[] =>
    auth?.address === undefined || Object.hasOwn(registries, id)
      ? []
      : [{ name: id, label: displayName, hint: withoutCredentials(auth.address) }],
  );
  return [...declared.filter((place) => place !== undefined), ...adapters];
}
