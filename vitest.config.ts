import { configDefaults, defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    // Local git worktrees hold full copies of the repo; never collect their tests.
    exclude: [...configDefaults.exclude, '.claude/**'],
  },
});
