import { type ActionSpec, type Command, runAction } from "#cli/commands/command.ts";
import { firstWord } from "#cli/options/parse.ts";
import type { KindActionsContribution } from "#core/host/extend.ts";

/**
 * A kind's command with the actions adapters add; the names of aireg's own stay its own. None
 * when aireg's do not apply here and no adapter adds one.
 */
export function withAdded(
  command: Command,
  added: readonly KindActionsContribution[],
  /** Why aireg's own actions do not apply here, when they do not. */
  without?: string,
): Command | undefined {
  const taken = new Set((command.actions ?? []).map(({ name }) => name));
  const own = without === undefined ? command : { actions: [], examples: [] };
  const loads = new Map((own.actions ?? []).map(({ name }) => [name, command.load]));
  const theirs: ActionSpec[] = [];
  for (const { actions, load } of added) {
    for (const action of actions) {
      if (taken.has(action.name)) continue;
      taken.add(action.name);
      loads.set(action.name, load);
      theirs.push(action);
    }
  }
  const [first] = theirs;
  if (first === undefined) return without === undefined ? command : undefined;
  const spec: Command = {
    ...command,
    summary: added.find((one) => one.summary !== undefined)?.summary ?? command.summary,
    usage: [`aireg ${command.name} [<action>] [options]`],
    examples: [...theirs.flatMap((one) => one.examples ?? []), ...(own.examples ?? [])],
    actions: [...theirs, ...(own.actions ?? [])],
    load: async () => ({
      async run(context) {
        const action = firstWord(context.argv, spec) ?? first.name;
        const load = loads.get(action);
        if (load !== undefined) return (await load()).run(context);
        // An address may hold a key, so it is not repeated.
        const typed = /[/?#@:]/.test(action) ? "<address>" : action;
        return runAction(spec, typed, {}, without);
      },
    }),
  };
  return spec;
}
