export interface MigrationHookInfo {
  fromVersion: number
  toVersion: number
}

type MigrationHook = (info: MigrationHookInfo) => void

const hooks: MigrationHook[] = []

/** Registers a synchronous data pass that should run after schema migrations. */
export function registerMigrationHook(hook: MigrationHook): void {
  hooks.push(hook)
}

/** Runs registered hooks; each hook is responsible for its own one-time guard. */
export function runMigrationHooks(info: MigrationHookInfo): void {
  for (const hook of hooks) hook(info)
}
